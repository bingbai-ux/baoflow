import type { LineSelection } from '../contracts/operations'
import { reselect, selectionKey, stableStamp, type CartEntry, type Payment, type Shop } from './checkout'
import { isRecord, requestNumber, reviewFingerprint, validPayment, validSelection } from './draft'

// Offline and isolated repeat reviews use one cart. No artwork, personal details, forecasts,
// raw prices, payment credentials or authority are kept in the browser.
export type Basket = Readonly<{
  revision: number
  lines: readonly CartEntry[]
  payment: Payment
  pending: { requestId: string; fingerprint: string; selection: string; proof?: string; agreementTag?:string } | null
  accepted: readonly string[]
}>
export const emptyBasket: Basket = { revision: 0, lines: [], payment: 'transfer', pending: null, accepted: [] }
type Stored = Omit<Basket, 'lines'> & {
  owner: string
  lines: { selection: LineSelection; digest: string }[]
}
const conflict = '別の画面でカートが変わりました。読み直してから操作してください。'
const corrupt = '保存したカートを確認できません。変更せずに担当者へ確認してください。'
const storageError = 'カートを保存できません。この端末の保存設定と空き容量を確認してください。'
const digest = (v: unknown) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v)
export function storageMessage(e: unknown) {
  return e instanceof Error && [conflict, corrupt, storageError].includes(e.message) ? e.message : storageError
}
const ownerOf = (scope: Shop['scope']) => {
  if (scope.role!=='client' || !scope.clientId?.trim() || !scope.actorId?.trim()) throw Error(corrupt)
  return JSON.stringify([scope.clientId, scope.actorId])
}

// One read-write transaction covers both the version check and the replacement.
// IndexedDB serializes these across tabs, including two simultaneous first saves.
function exchange(owner: string, next?: Stored, active?: () => boolean, expected?:string): Promise<Stored | undefined> {
  return new Promise((resolve, reject) => {
    const start = indexedDB.open('bao-commerce-exercise-v1', 1)
    const failed = () => reject(Error(storageError))
    start.onupgradeneeded = () => start.result.createObjectStore('carts')
    start.onerror = start.onblocked = failed
    start.onsuccess = () => {
      const db = start.result
      try {
        const tx = db.transaction('carts', next ? 'readwrite' : 'readonly')
        const carts = tx.objectStore('carts')
        const get = carts.get(owner)
        tx.onabort = failed
        tx.oncomplete = () => resolve(get.result)
        get.onsuccess = () => {
          if (!next) return
          const old = get.result
          if (active && !active() || expected!==undefined && !unchanged(old,expected) ||
            (old === undefined ? next.revision !== 1 :
            old?.owner !== owner || old?.revision !== next.revision - 1)) {
            reject(Error(conflict))
            tx.abort()
          } else carts.put(next, owner)
        }
      } catch { failed() }
      finally { db.close() }
    }
  })
}

function unchanged(current:unknown,expected:string){
  try { return stableStamp([current])===expected } catch { return false }
}

function validPending(value:unknown){
  const keys=['requestId','fingerprint','selection']
  return (isRecord(value,keys) || (isRecord(value,[...keys,'proof']) ||
    isRecord(value,[...keys,'proof','agreementTag']) && digest(value.agreementTag)) && digest(value.proof)) &&
    requestNumber(value.requestId) && digest(value.fingerprint) && digest(value.selection)
}

async function saved(scope:Shop['scope']) {
  const owner = ownerOf(scope)
  const data = await exchange(owner)
  if (data === undefined) return
  if (!isRecord(data, ['owner','revision','lines','payment','pending','accepted']) || data.owner !== owner ||
      !Number.isSafeInteger(data.revision) || data.revision < 1 || !validPayment(data.payment) ||
      !Array.isArray(data.lines) || !Array.isArray(data.accepted) || !data.accepted.every(digest) ||
      data.pending !== null && (!data.lines.length || !validPending(data.pending))) throw Error(corrupt)
  for (const row of data.lines) {
    if (!isRecord(row, ['selection','digest']) || !validSelection(row.selection, scope.clientId) ||
        !digest(row.digest)) throw Error(corrupt)
  }
  return data
}

// The recorded portal uses an in-memory single-line cart. Inspect the old
// basket for conflicts without importing any of its lines or proof as input.
export async function portalCart(scope:Shop['scope']){
  const data=await saved(scope)
  return {revision:data?.revision??0,occupied:!!data?.lines.length,pending:!!data?.pending}
}

// Keep an identical line on another original order separate without writing
// that order's identifier to the device. The recipient still authorizes every read.
// Two arguments are for matching legacy pending records only. New reviews
// require an explicit version, even when the ordered goods are identical.
export function repeatSelection(sourceId:string,lines:readonly LineSelection[],...version:[]|[agreementTag:string]){
  if(!sourceId?.trim())throw Error(corrupt)
  if(version.length){
    if(!digest(version[0]))throw Error(corrupt)
    return reviewFingerprint({stamp:stableStamp(['reorder-v2',sourceId,version[0],selectionKey(lines)])})
  }
  return reviewFingerprint({stamp:stableStamp(['reorder',sourceId,selectionKey(lines)])})
}

// A pending number is local context, never authority to retrieve a receipt.
// No price book, product, or new order is needed for read-only recovery.
export async function heldReview(scope:Shop['scope']) {
  const data=await saved(scope)
  if(!data?.pending)return null
  const {pending,revision,accepted}=data
  const lines=data.lines.map(row=>row.selection)
  const matches=async(sourceId:string)=>data.payment==='transfer' && lines.length===1 &&
    pending.selection===await (pending.agreementTag===undefined?repeatSelection(sourceId,lines):
      repeatSelection(sourceId,lines,pending.agreementTag))
  return {pending,revision,accepted,matches,expected:stableStamp([data])}
}
export async function finishHeldReview(scope:Shop['scope'],held:NonNullable<Awaited<ReturnType<typeof heldReview>>>,
  active:()=>boolean){
  const owner=ownerOf(scope)
  await exchange(owner,{owner,lines:[],payment:'transfer',pending:null,revision:held.revision+1,
    accepted:[...held.accepted,held.pending.selection]},active,held.expected)
}

// Bind unsent lines too. D1 × 5,000 from another order can be shown as an
// occupied cart, but can never supply this order's quantity, even at the same price.
function lineDigest(line:Pick<CartEntry,'stamp'>,sourceId?:string){
  if(sourceId===undefined)return reviewFingerprint(line)
  if(!sourceId.trim())throw Error(corrupt)
  return reviewFingerprint({stamp:stableStamp(['reorder-line',sourceId,line.stamp])})
}

export async function readBasket(shop: Shop, choices: readonly Shop[],sourceId?:string): Promise<Basket> {
  const data=await saved(shop.scope)
  if(!data)return emptyBasket
  const lines = await Promise.all(data.lines.map(async row => {
    const current = reselect(shop, row.selection, choices)
    const same = current.state === 'line' && await lineDigest(current,sourceId) === row.digest
    // A stale line remains recoverable. It can only be removed or selected afresh.
    return { selection: row.selection, stamp: same ? current.stamp : '' }
  }))
  return { revision: data.revision, lines, payment: data.payment, pending: data.pending, accepted: data.accepted }
}

export async function saveBasket(shop: Shop, basket: Basket, active?:()=>boolean, sourceId?:string) {
  const owner = ownerOf(shop.scope)
  // A different cart context (including an ordinary checkout) cannot read
  // this line's stamp. Preserve its original binding when editing another
  // line instead of hashing the empty display marker as a new selection.
  const prior=basket.lines.some(line=>line.stamp==='')?await saved(shop.scope):undefined
  const lines=await Promise.all(basket.lines.map(async line=>{
    if(line.stamp!=='')return {selection:line.selection,digest:await lineDigest(line,sourceId)}
    if(!prior||prior.owner!==owner||prior.pending||basket.pending||prior.revision!==basket.revision-1)
      throw Error(conflict)
    const selected=stableStamp([line.selection])
    const found=prior.lines.filter(row=>unchanged(row.selection,selected))
    if(found.length!==1)throw Error(conflict)
    return found[0]
  }))
  await exchange(owner,{...basket,owner,lines},active,prior && stableStamp([prior]))
}

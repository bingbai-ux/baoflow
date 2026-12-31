import type { LineSelection } from '../contracts/operations'
import { reselect, type CartEntry, type Payment, type Shop } from './checkout'
import { isRecord, requestNumber, reviewFingerprint, validPayment, validSelection } from './draft'

// Only the offline sample enrolls in resume. No artwork, personal details, forecasts,
// raw prices, payment credentials or authority are kept in the browser.
export type Basket = Readonly<{
  revision: number
  lines: readonly CartEntry[]
  payment: Payment
  pending: { requestId: string; fingerprint: string; selection: string } | null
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
const ownerOf = (shop: Shop) => JSON.stringify([shop.scope.clientId, shop.scope.actorId])

// One read-write transaction covers both the version check and the replacement.
// IndexedDB serializes these across tabs, including two simultaneous first saves.
function exchange(owner: string, next?: Stored): Promise<Stored | undefined> {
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
          if (old === undefined ? next.revision !== 1 :
            old?.owner !== owner || old?.revision !== next.revision - 1) {
            reject(Error(conflict))
            tx.abort()
          } else carts.put(next, owner)
        }
      } catch { failed() }
      finally { db.close() }
    }
  })
}

export async function readBasket(shop: Shop, choices: readonly Shop[]): Promise<Basket> {
  const owner = ownerOf(shop)
  const data = await exchange(owner)
  if (data === undefined) return emptyBasket
  if (!isRecord(data, ['owner','revision','lines','payment','pending','accepted']) || data.owner !== owner ||
      !Number.isSafeInteger(data.revision) || data.revision < 1 || !validPayment(data.payment) ||
      !Array.isArray(data.lines) || !Array.isArray(data.accepted) || !data.accepted.every(digest) ||
      data.pending !== null && (!data.lines.length ||
        !isRecord(data.pending, ['requestId','fingerprint','selection']) || !requestNumber(data.pending.requestId) ||
        !digest(data.pending.fingerprint) || !digest(data.pending.selection))) throw Error(corrupt)
  const lines = await Promise.all(data.lines.map(async row => {
    if (!isRecord(row, ['selection','digest']) || !validSelection(row.selection, shop.scope.clientId) ||
        !digest(row.digest)) throw Error(corrupt)
    const current = reselect(shop, row.selection, choices)
    const same = current.state === 'line' && await reviewFingerprint(current) === row.digest
    // A stale line remains recoverable. It can only be removed or selected afresh.
    return { selection: row.selection, stamp: same ? current.stamp : '' }
  }))
  return { revision: data.revision, lines, payment: data.payment, pending: data.pending, accepted: data.accepted }
}

export async function saveBasket(shop: Shop, basket: Basket) {
  const owner = ownerOf(shop)
  const lines = await Promise.all(basket.lines.map(async line =>
    ({ selection: line.selection, digest: await reviewFingerprint(line) })))
  await exchange(owner, { ...basket, owner, lines })
}

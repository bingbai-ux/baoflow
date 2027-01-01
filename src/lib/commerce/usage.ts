import { fitsProduct, sameProduct, type CatalogOffer, type PackingKey } from '../contracts/catalog'
import type { ClientScope } from '../contracts/work'
import { specIssues, type QuantityUnit } from '../process/package-spec'
import { sameBuyer, stableStamp } from './checkout'
import { validQuantity } from '../process/offer-format'
import { isRecord, requestNumber } from './draft'
import { usageRate, type Period, type Usage } from './forecast'

type Subject = PackingKey & Readonly<{ clientId: string; unit: QuantityUnit }>
type Version = Readonly<{ evidenceId: string; revision: number; consentId: string; consentRevision: number }>

// Only this projection may enter replenishment. The entered rate is
// quantity / scale for one period, never a sale, shipment or site-specific fact.
export type UsageStatement = Subject & Version & Readonly<{
  source: 'declared-estimate'; scope: 'all-sites'; recordedAt: string
  period: Period; quantity: number; scale: number
}>

export type UsageContext = Readonly<{
  scope: ClientScope; offer: CatalogOffer; nowMs: number
  permission: Subject & Omit<Version,'revision'> & Readonly<{
    actorId: string; active: boolean; purpose: 'replenishment'; scope: 'all-sites'
    fromMs: number; untilMs: number
  }>
}>

type UsageCommand = Readonly<{ kind: 'share'; agreed: true; usage: Usage } | { kind: 'withdraw' }>
type Event = Readonly<{
  kind: 'share' | 'withdraw' | 'invalidated'; revision: number; consentRevision: number; recordedAt: string | null
}>
export type UsageView = Readonly<{
  expected: Version; current: UsageStatement | null; available: boolean; history: readonly Event[]
}>
export interface UsageExercise {
  read(): UsageView
  change(expected: Version, command: UsageCommand): UsageView
}

const validTime = (ms: number) => Number.isSafeInteger(ms) && ms >= 0 && Number.isFinite(new Date(ms).getTime())
const versions = ['evidenceId','revision','consentId','consentRevision'] as const
const stale = '補充への利用条件が変わりました。最新の内容を確認してください。'

type Master = Pick<CatalogOffer,'product'|'packing'>
function matchesUsageMaster({product,packing}:Master,p:UsageContext['permission'],basis:'approved'|'synthetic'){
  return requestNumber(p.evidenceId) && p.purpose==='replenishment' && p.scope==='all-sites' &&
    p.unit===product.unit && sameProduct(product,p) && !!packing && fitsProduct(product,packing) &&
    p.packingRevision===packing.packingRevision && product.standard===true &&
    !!product.catalogId?.trim() && !!product.material?.trim() && product.specification?.schema_version===1 &&
    !!product.specification.drawing && !specIssues(product.specification).length &&
    product.basis.kind===basis && !!product.basis.reference.trim() &&
    packing.basis.kind===basis && !!packing.basis.reference.trim()
}

// One synthetic, in-memory declaration, bound to a trusted reader. No caller
// supplies a company, timestamp, role, eligibility or approval in a command.
export function createUsageExercise(load: () => UsageContext | null): UsageExercise {
  const history: Event[] = []
  let current: UsageStatement | null = null
  let owner: string | undefined
  let lastConsent = 0, invalidThrough = 0, lastTime = -1
  let permissionKey: string | undefined
  let grant: Pick<UsageContext['permission'],'clientId'|'actorId'|'consentId'|'untilMs'> | undefined

  function invalidate(recordedAt: string | null) {
    if (!current) return
    history.push({ kind:'invalidated', recordedAt, consentRevision:current.consentRevision, revision:history.length+1 })
    current = null
  }

  function inspect() {
    const ctx = load()
    if (!ctx) throw Error('補充に使用できる担当者を確認してください。')
    const { scope, offer, permission:p, nowMs } = ctx
    if (scope.role !== 'client' || scope.actorId !== p.actorId || p.clientId !== scope.clientId ||
        ![p.clientId,p.actorId,p.consentId].every(requestNumber))
      throw Error('法人・担当者と補充への利用権限を確認してください。')

    // A confirmed stop survives another reader failing (e.g. packaging removed
    // at the same time). A stranger or an older grant cannot cancel this one.
    const clockValid = validTime(nowMs) && nowMs >= lastTime
    if (grant && grant.actorId === p.actorId && grant.clientId === p.clientId && grant.consentId === p.consentId &&
        Number.isSafeInteger(p.consentRevision) && p.consentRevision >= lastConsent) {
      const stopped = p.active !== true || (clockValid && validTime(p.untilMs) && nowMs >= p.untilMs)
      if (stopped || (clockValid && nowMs >= grant.untilMs) || p.consentRevision > lastConsent) {
        invalidThrough = Math.max(invalidThrough,stopped ? p.consentRevision : lastConsent)
        invalidate(clockValid ? new Date(nowMs).toISOString() : null)
      }
    }

    const { product, packing } = offer
    if (!matchesUsageMaster(offer,p,'synthetic'))
      throw Error('法人・担当者・対象商品と補充への利用範囲を確認してください。')
    const { clientId, sku, specRevision, packingRevision, unit, evidenceId, consentId, consentRevision } = p
    const subject: Subject = { clientId, sku, specRevision, packingRevision, unit }
    // A revision must keep its original contents, including dimensions,
    // drawing, units per carton, weight and the two source references.
    const key = stableStamp([subject,p.actorId,evidenceId,product,packing])
    const terms = JSON.stringify([consentId,p.fromMs,p.untilMs])
    if ((owner !== undefined && owner !== key) || !Number.isSafeInteger(consentRevision) ||
        consentRevision < 1 || consentRevision < lastConsent ||
        (consentRevision === lastConsent && terms !== permissionKey) ||
        !clockValid || ![p.fromMs,p.untilMs].every(validTime) || p.fromMs >= p.untilMs)
      throw Error(stale)
    owner = key
    grant = {actorId:p.actorId,clientId,consentId,untilMs:p.untilMs}
    lastConsent = consentRevision
    permissionKey = terms
    lastTime = nowMs
    const recordedAt = new Date(nowMs).toISOString()
    if (p.active !== true || nowMs >= p.untilMs) invalidThrough = Math.max(invalidThrough,consentRevision)
    const available = consentRevision > invalidThrough && nowMs >= p.fromMs
    if (current && (!available || current.consentRevision !== consentRevision)) invalidate(recordedAt)
    const expected = { evidenceId, consentId, consentRevision, revision:history.length }
    return { subject, expected, available, recordedAt }
  }
  function view({expected,available}:ReturnType<typeof inspect>): UsageView {
    // Do not hand out references to the server-side state or retain withdrawn amounts.
    return { expected, available, current:current && {...current}, history:history.map(event => ({...event})) }
  }
  return {
    read: () => view(inspect()),
    change(expected, command) {
      const state = inspect()
      if (!state.available || !isRecord(expected,[...versions]) ||
          versions.some(k => state.expected[k] !== expected[k])) throw Error(stale)
      const { recordedAt, subject } = state
      const revision = history.length + 1
      if (command?.kind === 'withdraw' && isRecord(command,['kind']) && current) {
        current = null
      } else if (command?.kind === 'share' && isRecord(command,['kind','agreed','usage']) &&
          command.agreed === true && isRecord(command.usage,['period','text']) &&
          typeof command.usage.text === 'string') {
        const rate = usageRate(command.usage)
        if (rate.state !== 'ready') throw Error('使用量が不明です。正の数を入力してください。')
        const { period } = command.usage
        const quantity = period === 'day' ? rate.count / 30 : rate.count
        current = { ...subject, ...state.expected, revision, source:'declared-estimate', scope:'all-sites',
          recordedAt, period, quantity, scale:rate.scale }
      } else throw Error('補充への利用には、現在の使用量と同意を確認してください。')
      history.push({ kind:command.kind, revision, consentRevision:expected.consentRevision, recordedAt })
      return view({...state,expected:{...state.expected,revision}})
    },
  }
}

// Server-side owners choose the single current record independently, including
// withdrawals. Return null for missing or ambiguous originals. Retire a signal
// on every replacement or withdrawal, even if the previous value is restored.
type Lookup = Subject & Readonly<{actorId:string}>
type Original<T> = Readonly<{record:T;invalidated:AbortSignal}>
type Declaration = Pick<UsageView,'available'|'expected'|'current'> & Readonly<{
  scope:ClientScope;master:Master
}>
export interface UsageOriginals {
  permission(key:Lookup):Promise<Original<UsageContext['permission']>|null>
  declaration(key:Lookup):Promise<Original<Declaration>|null>
  nowMs():number
}

function validStatement(row:UsageStatement,permission:UsageContext['permission'],now:number){
  const {quantity,scale,period,recordedAt}=row
  const recorded=Date.parse(recordedAt)
  const fields=['clientId','sku','specRevision','packingRevision','unit','consentId','consentRevision','evidenceId'] as const
  return isRecord(row,[...fields,'revision','source','scope','recordedAt','period','quantity','scale']) &&
    fields.every(k=>row[k]===permission[k]) && row.source==='declared-estimate' && row.scope==='all-sites' &&
    validQuantity(row.revision) && typeof recordedAt==='string' && validTime(recorded) &&
    (new Date(recorded).toISOString()===recordedAt || new Date(recorded).toISOString().replace('.000Z','Z')===recordedAt) &&
    permission.fromMs<=recorded && recorded<=now &&
    (period==='month'||period==='day') && validQuantity(quantity) &&
    [1,10,100,1000,10000,100000,1000000].includes(scale) && quantity<10_000_000_000*scale &&
    Number.isSafeInteger(quantity*(period==='day'?30:1)*12)
}

// The authenticated replenishment reader supplies the buyer and its own stock
// master. The customer's original retains its own master, not today's cart.
// Do not convert the rate here. Finance alone applies the 30-day convention.
export async function readUsageStatement(owner:ClientScope,offer:Master,source:UsageOriginals|null):
  Promise<Readonly<{statement:UsageStatement;invalidated:AbortSignal}>|null>{
  try{
    if(typeof window!=='undefined'||!source||owner.role!=='client'||!requestNumber(owner.actorId)||
      !requestNumber(owner.clientId)||!offer.packing)return null
    const {actorId,clientId}=owner
    const {sku,specRevision,unit}=offer.product
    const key=Object.freeze({actorId,clientId,sku,specRevision,unit,packingRevision:offer.packing.packingRevision})
    const basis=offer.product.basis.kind
    if(basis!=='approved'&&basis!=='synthetic')return null
    const master=stableStamp([offer.product,offer.packing])
    const signals:AbortSignal[]=[]
    const checks:(()=>boolean)[]=[]
    function retain<T>(entry:Original<T>|null){
      if(!entry||!(entry.invalidated instanceof AbortSignal)||entry.invalidated.aborted)return null
      const {invalidated}=entry
      const record=structuredClone(entry.record),stamp=stableStamp([record])
      signals.push(invalidated)
      checks.push(()=>entry.invalidated===invalidated&&!invalidated.aborted&&stableStamp([entry.record])===stamp)
      return record
    }
    let first:string|undefined,statement:UsageStatement|null=null
    let time=source.nowMs()
    if(!validTime(time))return null
    for(let pass=0;pass<2;pass++){
      const p=retain(await source.permission(key))
      const now=source.nowMs()
      if(!p||!validTime(now)||now<time||p.active!==true||p.actorId!==actorId||p.clientId!==clientId||
         !requestNumber(p.consentId)||!validQuantity(p.consentRevision)||!matchesUsageMaster(offer,p,basis)||
         !validTime(p.fromMs)||!validTime(p.untilMs)||now<p.fromMs||now>=p.untilMs||
         !checks.every(active=>active()))return null
      const row=retain(await source.declaration(key))
      time=source.nowMs()
      if(!row||!validTime(time)||time<now||time>=p.untilMs||!checks.every(active=>active())||
         !sameBuyer(row.scope,owner)||owner.actorId!==actorId||owner.clientId!==clientId||
         stableStamp([offer.product,offer.packing])!==master||stableStamp([row.master.product,row.master.packing])!==master||
         row.available!==true||!row.current||!validStatement(row.current,p,time)||
         !versions.every(k=>row.expected[k]===row.current![k]))return null
      const stamp=stableStamp([p,row.current])
      if(first!==undefined&&first!==stamp)return null
      first=stamp
      statement=row.current
    }
    const invalidated=AbortSignal.any(signals)
    return statement&&!invalidated.aborted?{statement:Object.freeze(statement),invalidated}:null
  }catch{return null}
}

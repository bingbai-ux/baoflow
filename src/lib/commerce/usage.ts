import { fitsProduct, sameProduct, type CatalogOffer, type PackingKey } from '../contracts/catalog'
import type { ClientScope } from '../contracts/work'
import { specIssues, type QuantityUnit } from '../process/package-spec'
import { sameBuyer, stableStamp } from './checkout'
import { validQuantity } from '../process/offer-format'
import { isRecord, requestNumber, reviewFingerprint } from './draft'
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
    // Optional on older grants. This is part of the same consent revision,
    // never an authorization inferred from the declaration or a cart.
    purchaseComparison?: 'quantity-and-storage'
    fromMs: number; untilMs: number
  }>
}>

export type UsageCommand = Readonly<{ kind: 'share'; agreed: true; usage: Usage } | { kind: 'withdraw' }>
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

type Projection = Pick<UsageView,'available'|'expected'|'current'>

// The issuer supplies the subject and timestamp. The command supplies only
// an explicit declaration or a withdrawal, never a calculated display rate.
function revise(subject:Subject,recordedAt:string,prior:Projection,expected:Version,command:UsageCommand):Projection{
  if(prior.available!==true||!isRecord(expected,[...versions])||
    versions.some(k=>prior.expected[k]!==expected[k]))throw Error(stale)
  const revision=prior.expected.revision+1
  if(!validQuantity(revision))throw Error(stale)
  const next={expected:{...prior.expected,revision},available:true}
  if(command?.kind==='withdraw'&&isRecord(command,['kind'])&&prior.current)
    return {...next,current:null}
  if(command?.kind!=='share'||!isRecord(command,['kind','agreed','usage'])||command.agreed!==true||
    !isRecord(command.usage,['period','text'])||typeof command.usage.text!=='string')
    throw Error('補充への利用には、現在の使用量と同意を確認してください。')
  const rate=usageRate(command.usage)
  if(rate.state!=='ready')throw Error('使用量が不明です。正の数を入力してください。')
  const {period}=command.usage
  const quantity=period==='day'?rate.count/30:rate.count
  return {...next,current:{...subject,...next.expected,source:'declared-estimate',scope:'all-sites',
    recordedAt,period,quantity,scale:rate.scale}}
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
    const terms = JSON.stringify([consentId,p.fromMs,p.untilMs,p.purchaseComparison])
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
      const next=revise(state.subject,state.recordedAt,{...state,current},expected,command)
      current=next.current
      history.push({kind:command.kind,revision:next.expected.revision,
        consentRevision:next.expected.consentRevision,recordedAt:state.recordedAt})
      return view({...state,expected:next.expected})
    },
  }
}

// Server-side owners choose the single current record independently, including
// withdrawals. Return null for missing or ambiguous originals. Retire a signal
// on every replacement or withdrawal, even if the previous value is restored.
type Lookup = Subject & Readonly<{actorId:string}>
type Original<T> = Readonly<{record:T;invalidated:AbortSignal}>
type Declaration = Projection & Readonly<{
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

export function activeUsagePermission(owner:Pick<ClientScope,'actorId'|'clientId'>,offer:Master,
  p:UsageContext['permission'],now:number,basis:'approved'|'synthetic'){
  return p.active===true&&p.actorId===owner.actorId&&p.clientId===owner.clientId&&
    requestNumber(p.consentId)&&validQuantity(p.consentRevision)&&matchesUsageMaster(offer,p,basis)&&
    validTime(p.fromMs)&&validTime(p.untilMs)&&now>=p.fromMs&&now<p.untilMs
}

// Validate the issuer's own empty revision or withdrawal as well as a
// populated declaration. A missing record is not an empty revision.
function inspectDeclaration(ctx:Omit<UsageContext,'offer'>&{offer:Master},prior:Declaration,
  basis:'approved'|'synthetic'):Projection{
  if(typeof window!=='undefined'||!ctx||prior?.available!==true)throw Error(stale)
  const {scope,offer,permission:p,nowMs}=ctx
  if(!sameBuyer(scope,prior.scope)||!requestNumber(scope.actorId)||!requestNumber(scope.clientId)||
    !validTime(nowMs)||!activeUsagePermission(scope,offer,p,nowMs,basis)||
    stableStamp([prior.master.product,prior.master.packing])!==stableStamp([offer.product,offer.packing]))
    throw Error(stale)
  const {evidenceId,consentId,consentRevision}=p
  const last=prior.expected
  if(!isRecord(last,[...versions])||!Number.isSafeInteger(last.revision)||last.revision<0||
    last.evidenceId!==evidenceId||last.consentId!==consentId||last.consentRevision!==consentRevision||
    (prior.current!==null&&(!prior.current||!validStatement(prior.current,p,nowMs)||
      prior.current.revision!==last.revision)))throw Error(stale)
  return structuredClone({expected:last,current:prior.current,available:true})
}

export function inspectUsageDeclaration(ctx:Omit<UsageContext,'offer'>&{offer:Master},prior:Declaration):Projection{
  return inspectDeclaration(ctx,prior,'approved')
}

/**
 * Server-only transition. The issuer must load the authenticated buyer,
 * immutable master, consent and current declaration in one transaction.
 * For a first declaration the issuer supplies its own empty revision 0.
 * Hold these originals through commit and compare-and-set on the entire
 * expected version for this buyer and master. Reject a lost race, retire
 * the old read signal and never retry on an unknown acknowledgement.
 * This pure function does not reserve, persist or authorize an order.
 */
export function changeUsageDeclaration(ctx:Omit<UsageContext,'offer'>&{offer:Master},
  prior:Declaration,expected:Version,command:UsageCommand):Projection{
  const checked=inspectUsageDeclaration(ctx,prior)
  const {clientId,sku,specRevision,packingRevision,unit}=ctx.permission
  return revise({clientId,sku,specRevision,packingRevision,unit},new Date(ctx.nowMs).toISOString(),checked,expected,command)
}

// The same declaration and grant must produce the same version for readers
// and editors. Stock commands additionally belong to the displayed item.
export function usageVersion(owner:ClientScope,master:string,permission:UsageContext['permission'],
  row:Projection,itemId?:string){
  return reviewFingerprint({stamp:stableStamp(['buyer-usage',owner,master,permission,row.expected,row.current,
    ...(itemId===undefined?[]:[itemId])])})
}

// Preserve the original period and decimal places, including trailing zeros.
export function declaredUsage(current:UsageStatement|null){
  if(!current)return null
  const places=String(current.scale).length-1
  const digits=String(current.quantity).padStart(places+1,'0')
  const text=places?digits.slice(0,-places)+'.'+digits.slice(-places):digits
  return {text,period:current.period}
}

async function readOriginals(owner:ClientScope,offer:Master,source:UsageOriginals|null,comparison:boolean){
  try{
    if(typeof window!=='undefined'||!source||owner.role!=='client'||!requestNumber(owner.actorId)||
      !requestNumber(owner.clientId)||!offer.packing)return null
    const {actorId,clientId}=owner
    const {sku,specRevision,unit}=offer.product
    const key=Object.freeze({actorId,clientId,sku,specRevision,unit,packingRevision:offer.packing.packingRevision})
    const basis=offer.product.basis.kind
    if(basis!=='approved'&&(comparison||basis!=='synthetic'))return null
    const master=stableStamp([offer.product,offer.packing])
    const signals:AbortSignal[]=[]
    const {permission,declaration,nowMs}=source
    const checks=[()=>source.permission===permission&&source.declaration===declaration&&source.nowMs===nowMs&&
      owner.actorId===actorId&&owner.clientId===clientId&&owner.role==='client'&&
      stableStamp([offer.product,offer.packing])===master]
    function retain<T>(entry:Original<T>|null){
      if(!entry||!(entry.invalidated instanceof AbortSignal)||entry.invalidated.aborted)return null
      const {invalidated}=entry
      const record=structuredClone(entry.record),stamp=stableStamp([record])
      signals.push(invalidated)
      checks.push(()=>entry.invalidated===invalidated&&!invalidated.aborted&&stableStamp([entry.record])===stamp)
      return record
    }
    let first:string|undefined,latest:{permission:UsageContext['permission'];row:Projection}|undefined
    let time=source.nowMs()
    if(!validTime(time))return null
    for(let pass=0;pass<2;pass++){
      const p=retain(await permission.call(source,key))
      const now=source.nowMs()
      if(!p||!validTime(now)||now<time||!activeUsagePermission(key,offer,p,now,basis)||
         comparison&&p.purchaseComparison!=='quantity-and-storage'||
         !checks.every(active=>active()))return null
      const record=retain(await declaration.call(source,key))
      time=source.nowMs()
      if(!record||!comparison&&!record.current||time<now||!checks.every(active=>active()))return null
      const row=inspectDeclaration({scope:owner,offer,permission:p,nowMs:time},record,basis)
      const stamp=stableStamp([p,row])
      if(first!==undefined&&first!==stamp)return null
      first=stamp
      latest={permission:p,row}
    }
    const invalidated=AbortSignal.any(signals)
    if(!latest||invalidated.aborted)return null
    const {untilMs}=latest.permission
    const valid=(at:number)=>validTime(at)&&at>=time&&at<untilMs
    return {...latest,master,invalidated,current:(now?:number)=>(now===undefined||valid(now))&&valid(nowMs.call(source))&&
      !invalidated.aborted&&checks.every(active=>active())}
  }catch{return null}
}

// The authenticated replenishment reader supplies the buyer and its own stock
// master. Finance alone applies the 30-day convention.
export async function readUsageStatement(owner:ClientScope,offer:Master,source:UsageOriginals|null):
  Promise<Readonly<{statement:UsageStatement;invalidated:AbortSignal}>|null>{
  const original=await readOriginals(owner,offer,source,false)
  return original?.row.current&&!original.invalidated.aborted
    ?{statement:Object.freeze(original.row.current),invalidated:original.invalidated}:null
}

// A read-only issuer offers neither a transaction nor a save capability.
// Keep both independent originals live until the final checkout inspection.
export async function readComparisonUsage(owner:ClientScope,offer:Master,source:UsageOriginals){
  const original=await readOriginals(owner,offer,source,true)
  if(!original)return null
  const {master,permission,row,current}=original
  const version=await usageVersion(owner,master,permission,row)
  if(!current())return null
  return {current,invalidated:original.invalidated,untilMs:permission.untilMs,
    view:{state:'read',unit:offer.product.unit,version,usage:declaredUsage(row.current)} as const}
}

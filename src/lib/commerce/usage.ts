import { fitsProduct, sameProduct, type CatalogOffer, type PackingKey } from '../contracts/catalog'
import type { ClientScope } from '../contracts/work'
import { specIssues, type QuantityUnit } from '../process/package-spec'
import { stableStamp } from './checkout'
import { isRecord, requestNumber } from './draft'
import { usageRate, type Period, type Usage } from './forecast'

type Subject = PackingKey & Readonly<{ clientId: string; unit: QuantityUnit }>
type Version = Readonly<{ evidenceId: string; revision: number; consentId: string; consentRevision: number }>

// Only this projection may enter the inventory exercise. The entered rate is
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
    if (!requestNumber(p.evidenceId) || p.purpose !== 'replenishment' || p.scope !== 'all-sites' || p.unit !== product.unit ||
        !sameProduct(product,p) || !packing || !fitsProduct(product,packing) ||
        p.packingRevision !== packing.packingRevision || product.standard !== true ||
        !product.catalogId?.trim() || !product.material?.trim() || product.specification?.schema_version !== 1 ||
        !product.specification.drawing || specIssues(product.specification).length ||
        product.basis.kind !== 'synthetic' || !product.basis.reference.trim() ||
        packing.basis.kind !== 'synthetic' || !packing.basis.reference.trim())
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

import { fitsProduct, sameProduct, type CatalogOffer, type PackingKey } from '../contracts/catalog'
import type { ClientScope } from '../contracts/work'
import type { QuantityUnit } from '../process/package-spec'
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
  kind: 'share' | 'withdraw' | 'invalidated'; revision: number; consentRevision: number; recordedAt: string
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

  function inspect() {
    const ctx = load()
    if (!ctx) throw Error('補充に使用できる担当者を確認してください。')
    const { scope, offer, permission:p, nowMs } = ctx
    const { product, packing } = offer
    if (scope.role !== 'client' || scope.actorId !== p.actorId || p.clientId !== scope.clientId ||
        ![p.clientId,p.actorId,p.consentId,p.evidenceId].every(requestNumber) ||
        p.purpose !== 'replenishment' || p.scope !== 'all-sites' || p.unit !== product.unit ||
        !sameProduct(product,p) || !packing || !fitsProduct(product,packing) ||
        p.packingRevision !== packing.packingRevision || product.standard !== true ||
        product.basis.kind !== 'synthetic' || !product.basis.reference.trim() ||
        packing.basis.kind !== 'synthetic' || !packing.basis.reference.trim())
      throw Error('法人・担当者・対象商品と補充への利用範囲を確認してください。')
    const { clientId, sku, specRevision, packingRevision, unit, evidenceId, consentId, consentRevision } = p
    const subject: Subject = { clientId, sku, specRevision, packingRevision, unit }
    const key = JSON.stringify([subject,p.actorId,evidenceId])
    const terms = JSON.stringify([consentId,p.fromMs,p.untilMs])
    if ((owner !== undefined && owner !== key) || !Number.isSafeInteger(consentRevision) ||
        consentRevision < 1 || consentRevision < lastConsent ||
        (consentRevision === lastConsent && terms !== permissionKey) ||
        ![nowMs,p.fromMs,p.untilMs].every(validTime) || p.fromMs >= p.untilMs || nowMs < lastTime)
      throw Error(stale)
    owner = key
    lastConsent = consentRevision
    permissionKey = terms
    lastTime = nowMs
    const recordedAt = new Date(nowMs).toISOString()
    if (p.active !== true || nowMs >= p.untilMs) invalidThrough = consentRevision
    const available = consentRevision > invalidThrough && nowMs >= p.fromMs
    if (current && (!available || current.consentRevision !== consentRevision)) {
      current = null
      history.push({ kind:'invalidated', recordedAt, consentRevision, revision:history.length+1 })
    }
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

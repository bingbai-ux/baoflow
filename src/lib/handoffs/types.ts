// Date-only values are calendar days in Japan. Instants include their UTC offset.
export const priorities = {
  critical: '品質・法令・資金・納期の懸念',
  approval: '次の工程に必要な確認',
  review: '確認・連絡',
  routine: '通常の作業',
} as const
export const bases = {
  production: '製造予定', logistics: '配送会社の報告', inspection: '検査・通関の予定',
  schedule: '工程と便の予定', client: 'お客様との調整',
} as const
export const subjects = {
  deal: '案件', product: '商品', order: '発注', lot: 'ロット', plan: '便', leg: '配送区間',
} as const
export type Party = 'us' | 'client' | 'factory' | 'carrier' | 'warehouse'
export type Priority = keyof typeof priorities
export type Basis = keyof typeof bases
export type Subject = keyof typeof subjects
export type NoticeStatus = 'draft' | 'accepted' | 'rejected' | 'unknown'
export interface Assignment {
  id: string
  party: Party
  owner: string | null
  ownerId?: string | null
  action: string
  dueAt: string
  priority: number
  noticeStatus?: NoticeStatus | null
}
export interface PriorityCriteria {
  reserveDays: number | null
  exposureYen: number | null
  contracted: boolean | null
}
export interface HandoffSummary {
  desiredOn: string | null
  firstForecastOn: string | null
  originalOn: string | null
  agreedOn: string | null
  etaOn: string | null
  etaFrom: string | null
  actualOn: string | null
  proposedOn: string | null
  updatedAt: string | null
  nextUpdateAt: string | null
  risk: boolean
  openCount: number
  next: Assignment | null
  planCount: number
  receivedCount: number
  partial: boolean
  // Staff only. A list receives the first item and the full count.
  awaitingPlan?: boolean
  dependentCount?: number
  criteria?: PriorityCriteria & { id: string; at: string; evidence?: string }
  criteriaClient?: string | null
  signalCount?: number
  signals?: import('./signals').ShippingSignal[]
  shippingUpdatedAt?: string | null
  dateIssue?: 'stale' | 'expired' | 'declined'
}
export interface DateEvent {
  id: string
  kind: 'forecast' | 'propose' | 'accept' | 'decline' | 'request'
  day: string | null
  from: string | null
  basis: Basis
  reason: string
  at: string
  nextAt: string | null
  // Internal-only. Never returned by the client projection.
  evidence?: string
}
export interface Task extends Assignment {
  openedAt: string
  respondedAt: string | null
  closedAt: string | null
  threadId: string
  dependsOn: string | null
  blocked: boolean
  subject: Subject
  subjectId: string
  importance: Priority
  outcome: 'complete' | 'transfer' | 'return' | null
  evidence: string | null
  response: string | null
}
export interface Notice {
  id: string
  kind: 'forecast' | 'propose' | 'accept' | 'decline' | 'task' | 'risk'
  party: Party
  status: NoticeStatus
  at: string
  confirmedAt: string | null
  supersededAt: string | null
}
export interface HandoffDetails {
  audience: 'staff' | 'customer'
  summary: HandoffSummary
  /** The date event last shown, including a rejection or a request change. */
  dateId: string | null
  publication?: { id:string; day:string; from:string|null; at:string; nextAt:string; basis:Basis;
    reason:string; beforeOn:string|null; beforeFrom:string|null }
  // These checks cover all live notices. Customers never receive these fields.
  lastChat?:Partial<Record<'client'|'factory'|'logistics'|'unknown',string>>
  unresolvedParties?: Party[]
  proposalNotice?: NoticeStatus|null
  dates: DateEvent[]
  moreDates: boolean
  tasks: Task[]
  recent: Task[]
  notices: Notice[]
  scopes: { subject: Subject; id: string; name: string }[]
  staff: { id: string; name: string }[]
  readonly: boolean
}
export interface TaskInput {
  party: Party
  ownerId: string | null
  action: string
  dueAt: string
  importance: Priority
}
export type RecordedReply = {
  confirmed: true; incoming: string; incomingVersion: string
} & ({ outgoing: string; outgoingVersion: string; revision: number } | { outgoing?: never })

export type HandoffInput =
  | ({ kind: 'priority'; previousId: string | null; clientId: string | null; evidence: string } & PriorityCriteria)
  | { kind: 'forecast' | 'propose'; dateId: string | null; day: string; from: string | null; basis: Basis; reason: string; nextAt: string; evidence: string; share: boolean }
  | { kind: 'accept' | 'decline'; dateId: string; day: string; reason: string; confirmed: boolean }
  | ({ kind: 'add'; subject: Subject; subjectId: string; dependsOn: string | null } & TaskInput)
  | ({ kind: 'transfer'; taskId: string; evidence: string; source?: RecordedReply } & TaskInput)
  | ({ kind: 'return'; taskId: string; evidence: string } & TaskInput)
  | { kind: 'respond'; taskId: string; evidence: string; source?: RecordedReply }
  | { kind: 'complete'; taskId: string; evidence: string }

export type HandoffResult<T> = { data: T; error: null } | { data: null; error: string }

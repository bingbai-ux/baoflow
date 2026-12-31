import { specIssues, type PackageSpec } from '../process/package-spec'
import type { Product } from '../contracts/catalog'
import type { JobRequest, LeadReader, StaffScope, LeadRef } from '../contracts/work'
import { AgentExercise, checkDraft, remainingLease, type DraftReader, type ExerciseModel } from './engine'
import { assess, requireConsent, type LeadEvent, type Opportunity, type Trigger } from './lead'

type Snapshot = Readonly<{record:Opportunity; product:Product}>
export type DraftInput = Readonly<{signal:Trigger; capacityMl:number; product:'cup'}>
export type SalesSource = LeadReader & DraftReader & {
  current:()=>Promise<Snapshot>
  now:()=>number
}
export type Review = Readonly<{
  decision:'recommend'|'hold'|'revise'; note:string
  checks: { facts:boolean; terms:boolean; rights:boolean; brand:boolean; manufacturing:boolean }
  scores: Record<'strategy'|'relevance'|'originality'|'clarity'|'action',number|null>
}>

// The model chooses a permitted intent, never supplies an amount, promise, URL,
// tool or verbatim copy from a web page. Only the approved phrase set can render.
const topics = {
  opening:{reason:'新しいお店で使うカップ',question:'開店日と、およそのご使用数を教えていただけますか。'},
  rebrand:{reason:'ロゴの変更に合わせたカップ',question:'新しいロゴの切替時期と、ご希望の印刷色を教えていただけますか。'},
  repeat:{reason:'カップの追加手配',question:'今の在庫がなくなりそうな時期と、前回からの変更点を教えていただけますか。'},
}
function draftInput(product:Product, record:Opportunity): DraftInput {
  const spec:PackageSpec=product.specification
  const capacityMl=spec?.fields?.capacity
  if (!Object.hasOwn(topics,record.signal) || product.basis?.kind!=='synthetic' ||
      !product.basis.reference?.trim() || !product.specRevision?.trim() || !product.sku?.trim() ||
      product.unit!=='個' || !product.standard || spec?.schema_version!==1 ||
      spec.template!=='cup' || typeof capacityMl!=='number' || !(capacityMl>0) || specIssues(spec).length)
    throw Error('参照できる紙カップの規格と相談の根拠を確認してください')
  return Object.freeze({signal:record.signal,capacityMl,product:'cup'})
}
function renderPlan(input:DraftInput,raw:unknown) {
  if (!raw || typeof raw!=='object'||Array.isArray(raw)||Object.keys(raw).length!==1 ||
      !Object.hasOwn(raw,'topic') || !('topic' in raw) || raw.topic!==input.signal)
    throw Error('許可された提案の範囲を超えています')
  const topic=topics[input.signal]
  return topic.reason+'について、'+input.capacityMl+'mlの紙カップを候補にご案内します。'+topic.question+
    '仕様と数量を伺ったうえで、お見積と納期を確認します。'
}

export function jobFor(event:LeadEvent,scope:StaffScope): JobRequest {
  return {kind:'draft',owner_id:scope.actorId,request_id:event.eventId,source_id:event.sourceId,revision:event.revision}
}

function fingerprint({record:r,product:p}:Snapshot) {
  // Internal comparison only. No copy of evidence, names or addresses in the audit.
  return JSON.stringify([r.ref,r.ownerId,r.reviewerId,r.evidenceVersion,r.evidence.contact_tag,r.brandVersion,
    r.signal,r.segment.purpose,p.sku,p.specRevision,p.basis.reference,p.specification.fields.capacity])
}
export type Draft = Readonly<{requestId:string; writerId:string; text:string; at:number; score:number|null}>
export type Assessment = Readonly<{requestId:string; checks:Review['checks']; reviewerId:string; at:number; decision:Review['decision']; note:string; scores:Review['scores']}>

/** One proposal or one bounded correction. This exercise has no send capability. */
export class SalesFlow {
  #current?: {stamp:string; event:LeadEvent; draft:Draft; job:JobRequest; attempt:number}
  readonly #history:Assessment[]=[]
  constructor(private readonly engine:AgentExercise, private readonly source:SalesSource,
    private readonly model:ExerciseModel<DraftInput>) {}
  get reviews(){return this.#history.slice()}

  async handoff(scope:StaffScope,requestId:string):Promise<LeadRef> {
    const current=this.#current
    const last=this.#history.at(-1)
    if (!current || !last || last.decision!=='recommend' || last.requestId!==requestId ||
        current.draft.requestId!==requestId || this.engine.stopped)
      throw Error('独立審査を通過した下書きを確認してください')
    const fresh=await this.source.current()
    await requireConsent(current.event,fresh.record,scope,this.source,this.source.now())
    draftInput(fresh.product,fresh.record)
    checkDraft(await this.source.lookup(current.job),current.job,current.attempt)
    if(this.engine.stopped || current.stamp!==fingerprint(fresh) || current!==this.#current)
      throw Error('審査後に内容が変わっています')
    return {...fresh.record.ref}
  }

  async prepare(event:LeadEvent,scope:StaffScope) {
    if (this.engine.stopped)throw Error('管理者が処理を停止しています')
    const reading=await this.source.current()
    const r=reading.record
    await requireConsent(event,r,scope,this.source,this.source.now())
    const input=draftInput(reading.product,r)
    const score=assess(r.ratings).points
    const stamp=fingerprint(reading)
    const job=jobFor(event,scope)
    const prior=this.#current
    if (prior?.draft.requestId===job.request_id) {
      if (prior.stamp!==stamp || prior.event.sourceId!==event.sourceId || prior.event.revision!==event.revision)
        throw Error('再照合する受付と内容が異なります')
      checkDraft(await this.source.lookup(job),job,prior.attempt,this.source.now())
      if (this.engine.stopped || prior!==this.#current) throw Error('下書きの処理が変わりました')
      return prior.draft
    }
    const correction=!!prior
    if (prior && (this.#history.length!==1 || this.#history[0].decision!=='revise' ||
        prior.event.lead.clientId!==event.lead.clientId || prior.event.sourceId!==event.sourceId ||
        event.revision<=prior.event.revision))
      throw Error('新しい版の修正依頼が必要です。担当者が引き取ってください')
    const lease=await this.source.lookup(job)
    const group=correction?'revision':'proposal'
    const text=await this.engine.run(job,lease,this.source.now(),
      [group+':client:'+r.ref.clientId,group+':contact:'+r.evidence.contact_tag],this.model,input,raw=>renderPlan(input,raw))
    const fresh=await this.source.current()
    await requireConsent(event,fresh.record,scope,this.source,this.source.now())
    draftInput(fresh.product,fresh.record)
    const active=await this.source.lookup(job)
    remainingLease(active,job,this.source.now())
    if (this.engine.stopped || fingerprint(fresh)!==stamp || !active || lease?.attempts!==active.attempts)
      throw Error('担当・受付・規格が変わりました。下書きは保留されました')
    const draft=Object.freeze({requestId:event.eventId,writerId:scope.actorId,text,score,at:this.source.now()})
    this.#current={stamp,event:structuredClone(event),draft,job,attempt:active.attempts}
    return draft
  }

  async review(scope:StaffScope,requestId:string,review:Review) {
    const current=this.#current
    if (!current || current.draft.requestId!==requestId || this.engine.stopped)
      throw Error('審査できる版がありません')
    const fresh=await this.source.current()
    await requireConsent(current.event,fresh.record,scope,this.source,this.source.now(),true)
    draftInput(fresh.product,fresh.record)
    checkDraft(await this.source.lookup(current.job),current.job,current.attempt)
    if (this.engine.stopped ||
        fingerprint(fresh)!==current.stamp || current!==this.#current)
      throw Error('下書きの完了と利用範囲を照合してください')
    if (!['hold','revise','recommend'].includes(review.decision) || !review.note?.trim() || review.note.length>300 ||
        (['strategy','relevance','originality','clarity','action'] as const).some(k=>{
          const n=review.scores?.[k]
          if (review.decision==='hold' && n===null)return false
          return typeof n!=='number'||!Number.isInteger(n)||n<1||n>5
        })) throw Error('審査項目と判断理由をすべて記入してください')
    const checks=(['facts','terms','rights','brand','manufacturing'] as const).every(k=>review.checks?.[k]===true)
    if (!checks && review.decision!=='hold') throw Error('必須条件に未確認があります。保留して担当者に戻してください')
    if (this.#history.some(row=>row.requestId===requestId) || this.#history.length>=2 || (this.#history.length===1 &&
        (this.#history[0].decision!=='revise'||review.decision==='revise')))
      throw Error('審査済み、または修正上限です。担当者が引き取ってください')
    const result=Object.freeze({requestId,checks:Object.freeze({...review.checks}),reviewerId:scope.actorId,at:this.source.now(),decision:review.decision,
      scores:Object.freeze({...review.scores}),note:review.note.trim()})
    this.#history.push(result)
    return result
  }
}

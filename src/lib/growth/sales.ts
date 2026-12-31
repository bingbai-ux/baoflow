import type { Product } from '../contracts/catalog'
import type { JobRequest, LeadReader, StaffScope, LeadRef } from '../contracts/work'
import { AgentExercise, checkDraft, remainingLease, requireTool, type DraftReader, type ExerciseModel } from './engine'
import { assess, canonicalId, requireConsent, type LeadEvent, type Opportunity, type Assignment } from './lead'
import { draftInput, renderPlan, type DraftInput } from './editorial'
import { requireReview, type Review } from './review'
import { stableRecord, type Assessment, type Binding, type Draft, type GrowthArchive, type Reservation } from './archive'

export type { DraftInput } from './editorial'
export type { Review } from './review'
export type { Draft, Assessment } from './archive'

type Snapshot = Readonly<{record:Opportunity; product:Product}>
export type SalesSource = LeadReader & DraftReader & {
  current:()=>Promise<Snapshot>
  now:()=>number
  archive:GrowthArchive|null // null is explicit for a single browser exercise
}

export function jobFor(event:LeadEvent,scope:StaffScope): JobRequest {
  return {kind:'draft',owner_id:scope.actorId,request_id:event.eventId,source_id:event.sourceId,revision:event.revision}
}

function fingerprint({record:r,product:p}:Snapshot) {
  // Compare in memory or by digest. Do not persist contact details or raw source text.
  return stableRecord([r,p])
}

type Current={binding:Binding; event:LeadEvent; draft:Draft; attempt:number}

function freezeReview(row:Assessment){
  return Object.freeze({...row,checks:Object.freeze({...row.checks}),scores:Object.freeze({...row.scores})})
}

/** One internal assignment, one independent review and at most one correction.
 * Both variants use the same engine and have no send, publish or pricing capability. */
export class SalesFlow {
  #current?: Current
  readonly #withdrawn=new Set<string>()
  readonly #history:Assessment[]=[]
  readonly #archive:GrowthArchive|null
  constructor(private readonly engine:AgentExercise, private readonly source:SalesSource,
    private readonly model:ExerciseModel<DraftInput>, private readonly assignment:Assignment='sales') {
    if(source.archive===undefined)throw Error('下書きの保存先が指定されていません')
    this.#archive=source.archive
  }
  get reviews(){return this.#history.slice()}

  async #read(event:LeadEvent,scope:StaffScope,review=false){
    if(this.engine.stopped)throw Error('管理者が処理を停止しています')
    requireTool(this.assignment,this.assignment==='sales'?'read-lead':'read-segment')
    const active=this.#current?.draft.requestId===event.eventId?this.#current:undefined
    const job=active?.binding.job??jobFor(event,scope)
    // An unrelated caller or a substituted event cannot cancel the owner's review.
    if(scope.role!==(review?'admin':'sales') || (active && (stableRecord(event)!==stableRecord(active.event) ||
       scope.actorId!==(review?active.binding.reviewerId:job.owner_id))))
      throw Error('受付と担当を照合してください')
    const data=structuredClone(await this.source.current())
    let input:DraftInput
    try{
      await requireConsent(event,data.record,scope,this.source,this.source.now(),review)
      input=draftInput(data.product,data.record,this.assignment,this.engine.policy.knowledge,this.source.now())
    }catch(error){
      if(active || (event.kind==='lead.review' && event.sourceId===data.record.ref.leadId &&
          event.revision===data.record.ref.version && stableRecord(event.lead)===stableRecord(data.record.ref) &&
          canonicalId(job.request_id) && canonicalId(scope.actorId)))await this.#withdraw(job)
      throw error
    }
    const stamp=fingerprint(data)
    if(active && active.binding.stamp!==stamp)await this.#withdraw(job)
    if(!active)await this.#archive?.observe(job,this.assignment,stamp)
    if(this.#withdrawn.has(job.request_id))
      throw Error('受付後に担当・内容が変わりました。審査時と内容が異なり、再審査まで保留です')
    return {record:data.record,input,stamp}
  }

  async #withdraw(job:JobRequest){
    if(this.#current?.draft.requestId===job.request_id)this.#withdrawn.add(job.request_id)
    await this.#archive?.observe(job,this.assignment,null)
  }

  async #confirm(event:LeadEvent,scope:StaffScope,stamp:string,review=false){
    const fresh=await this.#read(event,scope,review)
    if(this.engine.stopped || fresh.stamp!==stamp)throw Error('受付後に担当・内容が変わりました')
  }

  async #verify(current:Current,scope:StaffScope,review:boolean,replay=false) {
    await this.#confirm(current.event,scope,current.binding.stamp,review)
    const {job}=current.binding
    checkDraft(await this.source.lookup(job),job,current.attempt,replay?this.source.now():undefined)
    if(this.#archive){
      const stored=await this.#archive.read(current.binding)
      const latest=this.#history.find(r=>r.requestId===job.request_id)
      const prior=this.#history.find(r=>r.requestId!==job.request_id)
      if(stored?.assessment)requireReview(stored.assessment)
      if (!stored || stored.attempt!==current.attempt || stableRecord(stored.draft)!==stableRecord(current.draft) ||
          stored.previous!==(prior?.requestId??null) || stableRecord(stored.prior)!==stableRecord(prior??null) ||
          stableRecord(stored.assessment)!==stableRecord(latest??null))
        throw Error('受付と審査の最新の結果を照合してください')
    }
    // Queue and archive reads can overlap with a CRM opt-out, including at replay.
    await this.#confirm(current.event,scope,current.binding.stamp,review)
    if(current!==this.#current || this.engine.stopped)
      throw Error('受付後に担当・内容が変わりました')
  }

  async handoff(scope:StaffScope,requestId:string,use:Assignment=this.assignment):Promise<LeadRef> {
    scope=structuredClone(scope)
    const current=this.#current
    const last=this.#history.at(-1)
    if (use!==this.assignment || !current || !last || last.decision!=='recommend' || last.requestId!==requestId ||
        current.draft.requestId!==requestId || this.engine.stopped)
      throw Error('独立審査を通過した下書きを確認してください')
    await this.#verify(current,scope,false)
    return {...current.event.lead}
  }

  async prepare(event:LeadEvent,scope:StaffScope) {
    event=structuredClone(event)
    scope=structuredClone(scope)
    const {record:r,input,stamp}=await this.#read(event,scope)
    const score=assess(r.ratings).points
    const job=jobFor(event,scope)
    const prior=this.#current
    if (prior?.draft.requestId===job.request_id) {
      if (prior.binding.stamp!==stamp || prior.event.sourceId!==event.sourceId || prior.event.revision!==event.revision)
        throw Error('再照合する受付と内容が異なります')
      if(this.#history.at(-1)?.decision==='hold')throw Error('保留中の原稿は利用できません')
      await this.#verify(prior,scope,false,true)
      return prior.draft
    }
    const binding:Binding={job,policy:this.engine.policy,stamp,assignment:this.assignment,reviewerId:r.reviewerId}
    const archive=this.#archive
    const stored=await archive?.read(binding)
    if(stored){
      if(stored.assessment?.decision==='hold')throw Error('保留中の原稿は利用できません')
      if(prior || stored.draft.requestId!==job.request_id || stored.draft.writerId!==scope.actorId ||
         stored.draft.revision!==job.revision || stored.draft.assignment!==this.assignment ||
         stored.draft.text!==renderPlan(input,{topic:input.signal??input.purpose},!!stored.prior))
        throw Error('保全済みの原稿と版を照合してください')
      checkDraft(await this.source.lookup(job),job,stored.attempt)
      await this.#confirm(event,scope,stamp)
      const history=[stored.prior,stored.assessment].filter((row):row is Assessment=>!!row)
      for(const row of history)requireReview(row)
      if (stored.previous!==(stored.prior?.requestId??null) ||
          (stored.prior && (!canonicalId(stored.prior.requestId)||stored.previous===job.request_id||
           stored.prior.decision!=='revise'||stored.assessment?.decision==='revise')) ||
          (stored.assessment && stored.assessment.requestId!==job.request_id) ||
          history.some(row=>row.reviewerId!==r.reviewerId) || this.engine.stopped || this.#current)
        throw Error('保全済みの審査記録を照合してください')
      const draft=Object.freeze(stored.draft)
      this.#history.push(...history.map(freezeReview))
      this.#current={binding,event:structuredClone(event),draft,attempt:stored.attempt}
      return draft
    }
    const correction=!!prior
    if (prior && (this.#withdrawn.has(prior.draft.requestId) || this.#history.length!==1 ||
        this.#history[0].decision!=='revise' ||
        prior.event.lead.clientId!==event.lead.clientId || prior.event.sourceId!==event.sourceId ||
        prior.event.lead.contactId!==event.lead.contactId || prior.binding.reviewerId!==r.reviewerId ||
        prior.draft.writerId!==scope.actorId || event.revision<=prior.event.revision))
      throw Error('新しい版の修正依頼が必要です。担当者が引き取ってください')

    requireTool(this.assignment,'assign-draft')
    const lease=await this.source.lookup(job)
    remainingLease(lease,job,this.source.now())
    const entry:Reservation={...binding,attempt:lease!.attempts,clientId:r.ref.clientId,contactTag:r.evidence.contact_tag!,
      prior:prior?this.#history[0]:null}
    const group=correction?'revision':'proposal'
    if(archive)await archive.reserve(entry)
    try{
      await this.#confirm(event,scope,stamp)
      const text=await this.engine.run(job,lease,this.source.now(),
        [group+':client:'+r.ref.clientId,group+':contact:'+entry.contactTag],this.model,input,raw=>renderPlan(input,raw,correction))
      const active=await this.source.lookup(job)
      remainingLease(active,job,this.source.now())
      await this.#confirm(event,scope,stamp)
      if (this.engine.stopped || !active || entry.attempt!==active.attempts || prior!==this.#current)
        throw Error('担当・受付・規格が変わりました。下書きは保留されました')
      const draft=Object.freeze({requestId:event.eventId,writerId:scope.actorId,text,score,at:this.source.now(),
        assignment:this.assignment,revision:job.revision})
      if(archive){
        const charge=this.engine.history.find(row=>row.job.request_id===job.request_id && row.result==='received')
        if(!charge)throw Error('利用量が不明です')
        await archive.finish(entry,draft,charge.units)
        await this.#confirm(event,scope,stamp)
      }
      this.#current={binding,event:structuredClone(event),draft,attempt:active.attempts}
      return draft
    } catch(error) {
      if(archive)await archive.hold(entry)
      throw error
    }
  }

  async review(scope:StaffScope,requestId:string,review:Review) {
    scope=structuredClone(scope)
    review=structuredClone(review)
    const current=this.#current
    if (!current || current.draft.requestId!==requestId || this.engine.stopped)
      throw Error('審査できる版がありません')
    await this.#verify(current,scope,true)
    requireReview(review)
    if (this.#history.some(row=>row.requestId===requestId) || this.#history.length>=2 || (this.#history.length===1 &&
        (this.#history[0].decision!=='revise'||review.decision==='revise')))
      throw Error('審査済み、または修正上限です。担当者が引き取ってください')
    const result=Object.freeze({requestId,checks:Object.freeze({...review.checks}),reviewerId:scope.actorId,at:this.source.now(),decision:review.decision,
      scores:Object.freeze({...review.scores}),note:review.note.trim()})
    if(this.#archive){
      await this.#archive.assess(current.binding,result)
      await this.#confirm(current.event,scope,current.binding.stamp,true)
    }
    this.#history.push(result)
    return result
  }
}

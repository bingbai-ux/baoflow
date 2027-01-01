import type { Product } from '../contracts/catalog'
import type { JobRequest, LeadReader, StaffScope, LeadRef } from '../contracts/work'
import { dateInJapan } from '../leads/lead'
import { AgentExercise, checkDraft, remainingLease, requireTool, type DraftReader, type ExerciseModel } from './engine'
import { assess, canonicalId, requireAssignment, requireConsent, type LeadEvent, type Opportunity, type Assignment } from './lead'
import { draftInput, renderPlan, withinRights, type DraftInput } from './editorial'
import { conditions, requireReview, type Review } from './review'
import { companyBrief, type CompanyResearch } from './account'
import { creativeTicket } from './creative-receipt'
import type { CrmTarget } from './crm'
import type { salesClock } from './clock'
import { inOrder, receiptInOrder, stableRecord, validTime, type Assessment, type Binding, type Draft, type GrowthArchive, type ReviewerCheck, type Reservation, type Saved } from './archive'

export type { DraftInput } from './editorial'
export type { Review } from './review'
export type { Draft, Assessment } from './archive'

type Snapshot = Readonly<{record:Opportunity; product:Product}>
type BrandScope=Readonly<{clientId:string;brandId:string|null;guide:Opportunity['guide'];use:'sales'}>
export type SalesSource = LeadReader & DraftReader & {
  // A production campaign binds the physical draft to the campaign, never to a sales intake.
  readonly campaignId?:string
  readonly crmTarget?:CrmTarget
  readonly initialAssignment?:ReviewerCheck
  readonly reviewAssignment?:ReviewerCheck
  current:()=>Promise<Snapshot>
  // Optional for an existing CRM enquiry. Include these records and their
  // permissions in authorizationStamp whenever the source is present.
  research?:(clientId:string)=>CompanyResearch|null
  // Synchronous, staff-side observation of the live source. Every revocation
  // and regrant must change it, even if all visible fields return to normal.
  authorizationStamp:()=>string
  now:()=>number
  clock?:ReturnType<typeof salesClock>['clock']
  archive:GrowthArchive|null // null is explicit for a single browser exercise
}

export function jobFor(event:LeadEvent,scope:StaffScope): JobRequest {
  return {kind:'draft',owner_id:scope.actorId,request_id:event.eventId,source_id:event.sourceId,revision:event.revision}
}

function fingerprint({record:r,product:p}:Snapshot,company:ReturnType<typeof companyBrief>|null) {
  // Compare in memory or by digest. Do not persist contact details or raw source text.
  return stableRecord(company?[r,p,company]:[r,p])
}

type Current={binding:Binding; event:LeadEvent; draft:Draft; attempt:number}
// A comparison can finish reading the other campaign later. Recheck the
// same approved receipt, then its local authorization without another await.
export type CampaignCheck=Readonly<{reread:()=>Promise<void>;current:()=>void}>
class DayBoundary extends Error {}
class AuthorizationChanged extends Error {
  constructor(reason='利用許可または内容が変わりました。再審査まで保留です'){super(reason)}
}

const timeHold='原稿作成・独立審査・利用時刻の順序を確認してください。再審査まで保留です'

function freezeReview(row:Assessment){
  return Object.freeze({...row,checks:Object.freeze({...row.checks}),scores:Object.freeze({...row.scores})})
}

// Reading a receipt advances the observation time, never the recorded events.
function receiptVersion(row:Saved){
  return stableRecord({...row,times:{...row.times,read:undefined}})
}

/** One internal assignment, one independent review and at most one correction.
 * Both variants use the same engine and have no send, publish or pricing capability. */
export class SalesFlow {
  #current?: Current
  #reviewing?: Current
  readonly #withdrawn=new Set<string>()
  readonly #history:Assessment[]=[]
  readonly #archive:GrowthArchive|null
  readonly #campaignId?:string
  readonly #crm?:CrmTarget
  constructor(private readonly engine:AgentExercise, private readonly source:SalesSource,
    private readonly model:ExerciseModel<DraftInput>, private readonly assignment:Assignment='sales') {
    if(source.archive===undefined)throw Error('下書きの保存先が指定されていません')
    this.#campaignId=source.campaignId
    if(this.#campaignId!==undefined&&(assignment!=='marketing'||!canonicalId(this.#campaignId)))
      throw Error('集客の制作依頼を確認してください')
    this.#archive=source.archive
    this.#crm=source.crmTarget && structuredClone(source.crmTarget)
    if(this.#crm && this.#archive && (assignment!=='sales'||!this.#archive.forCrm))
      throw Error('営業の保存時に許諾を照合できません')
  }
  get campaignId(){return this.#campaignId}
  #job(event:LeadEvent,scope:StaffScope){
    if(this.source.campaignId!==this.#campaignId)throw new AuthorizationChanged()
    return this.#campaignId===undefined?jobFor(event,scope):creativeTicket(event,scope.actorId,this.#campaignId)
  }
  get reviews(){return this.#history.slice()}

  #decisions(scope:StaffScope){
    if(!this.#archive)throw Error('下書きの保存先が指定されていません')
    if(!this.#crm)return this.#archive
    if(!this.#archive.forCrm)throw Error('営業の保存時に許諾を照合できません')
    const decisions=this.#archive.forCrm(this.#crm,scope)
    return this.source.reviewAssignment?decisions.forReviewer(this.source.reviewAssignment):decisions
  }

  async inspectCompany(event:LeadEvent,scope:StaffScope){
    if(this.assignment!=='sales'||scope.role!=='sales')throw Error('営業担当の確認が必要です')
    const version=this.#authorization()
    const {company}=await this.#read(structuredClone(event),structuredClone(scope))
    if(!company||this.engine.stopped||this.#authorization()!==version)
      throw Error('現行の企業資料と利用許諾を照合してください')
    return company
  }

  async #read(event:LeadEvent,scope:StaffScope,review=false,now=()=>this.source.now()){
    if(this.engine.stopped)throw Error('管理者が処理を停止しています')
    requireTool(this.assignment,this.assignment==='sales'?'read-lead':'read-segment')
    const active=this.#current?.draft.requestId===event.eventId?this.#current:undefined
    let job=active?.binding.job??this.#job(event,scope)
    // An unrelated caller or a substituted event cannot cancel the owner's review.
    if(scope.role!==(review?'admin':'sales') || (active && (stableRecord(event)!==stableRecord(active.event) ||
       scope.actorId!==(review?active.binding.reviewerId:job.owner_id))))
      throw Error('受付と担当を照合してください')
    const data=structuredClone(await this.source.current())
    if(review && !active){
      // A reviewer reopens the owner's receipt under their own CRM identity.
      // Reject unrelated users before any withdrawal can affect the owner.
      requireAssignment(event,data.record,scope,true)
      job=this.#job(event,{actorId:data.record.ownerId,role:'sales'})
    }
    let input:DraftInput
    let company:ReturnType<typeof companyBrief>|null=null
    try{
      if(this.source.clock)await this.source.clock.read()
      await requireConsent(event,data.record,scope,this.source,now(),review)
      if(this.source.clock)await this.source.clock.read()
      input=draftInput(data.product,data.record,this.assignment,this.engine.policy.knowledge,now())
      const research=this.assignment==='sales'?this.source.research?.(data.record.ref.clientId):null
      if(research)company=companyBrief(data.record,data.product,research,now())
      if(data.record.signal==='new-product'&&!company)
        throw Error('新商品の企業資料と社内営業での利用目的を照合してください')
    }catch(error){
      if(active || (event.kind==='lead.review' && event.sourceId===data.record.ref.leadId &&
          event.revision===data.record.ref.version && stableRecord(event.lead)===stableRecord(data.record.ref) &&
          canonicalId(job.request_id) && canonicalId(scope.actorId)))await this.#withdraw(job)
      throw error
    }
    const stamp=fingerprint(data,company)
    if(active && active.binding.stamp!==stamp)await this.#withdraw(job)
    if(!active)await this.#archive?.observe(job,this.assignment,stamp)
    if(this.#withdrawn.has(job.request_id))
      throw Error('受付後に担当・内容が変わりました。審査時と内容が異なり、再審査まで保留です')
    return {record:data.record,input,stamp,company}
  }

  async #withdraw(job:JobRequest){
    if(this.#current?.draft.requestId===job.request_id)this.#withdrawn.add(job.request_id)
    await this.#archive?.observe(job,this.assignment,null)
  }

  async #saved(binding:Binding,finalScope?:StaffScope){
    const archive=finalScope?this.#decisions(finalScope):this.#archive
    const row=await archive?.read(binding)
    if(row && this.assignment==='sales' && (this.#crm||row.times||this.source.clock)){
      try{
        if(row.times)this.source.clock?.observe(row.times.read)
        if(!receiptInOrder(row)||!inOrder(row.draft,row.assessment,this.#decisionTime()))throw Error(timeHold)
      }catch{
        await this.#withdraw(binding.job)
        throw Error(timeHold)
      }
    }
    return row??null
  }

  async #confirm(event:LeadEvent,scope:StaffScope,stamp:string,review=false,now?:()=>number){
    const fresh=await this.#read(event,scope,review,now)
    if(this.engine.stopped || fresh.stamp!==stamp)throw Error('受付後に担当・内容が変わりました')
    return fresh.record.guide.validUntil
  }

  #match(current:Current,stored:Saved|null,submitted?:Assessment){
    const {job}=current.binding
    const latest=submitted??this.#history.find(r=>r.requestId===job.request_id)
    const prior=this.#history.find(r=>r.requestId!==job.request_id)
    if(stored?.assessment)requireReview(stored.assessment)
    if (!stored || stored.attempt!==current.attempt || stableRecord(stored.draft)!==stableRecord(current.draft) ||
        stored.previous!==(prior?.requestId??null) || stableRecord(stored.prior)!==stableRecord(prior??null) ||
        stableRecord(stored.assessment)!==stableRecord(latest??null))
      throw Error('受付と審査の最新の結果を照合してください')
  }

  #authorization(){
    if(this.source.campaignId!==this.#campaignId||
      (this.#campaignId!==undefined&&this.source.archive!==this.#archive))throw new AuthorizationChanged()
    const stamp=this.source.authorizationStamp?.()
    if(typeof stamp!=='string'||!stamp.trim())throw Error('利用許可の現行版を照合してください')
    return stamp
  }

  #decisionTime(){
    const hold='独立審査の時刻を照合できません。判定を保留します'
    let at
    try{at=this.source.now()}catch{throw new AuthorizationChanged(hold)}
    if(!validTime(at))throw new AuthorizationChanged(hold)
    return at
  }

  async #verify(current:Current,scope:StaffScope,review:boolean,
    {replay,now,submitted}:{replay?:boolean;now?:()=>number;submitted?:Assessment}={}) {
    const authorization=this.#authorization()
    await this.#confirm(current.event,scope,current.binding.stamp,review,now)
    const {job}=current.binding
    checkDraft(await this.source.lookup(job),job,current.attempt,replay?this.source.now():undefined)
    if(this.#archive)this.#match(current,await this.#saved(current.binding),submitted)
    // Queue and archive reads can overlap with a CRM opt-out, including at replay.
    const validUntil=await this.#confirm(current.event,scope,current.binding.stamp,review,now)
    if(this.#authorization()!==authorization){
      await this.#withdraw(job)
      throw new AuthorizationChanged()
    }
    if(current!==this.#current || this.engine.stopped)
      throw Error('受付後に担当・内容が変わりました')
    return {authorization,validUntil}
  }

  handoff(scope:StaffScope,requestId:string,use:Assignment=this.assignment):Promise<LeadRef> {
    return this.#release(scope,requestId,use,lead=>lead)
  }

  async campaign<T>(scope:StaffScope,requestId:string,decide:(lead:LeadRef,day:string)=>T,
    currentOnReply?:()=>boolean,capture?:(check:CampaignCheck)=>void):Promise<T>{
    scope=structuredClone(scope)
    const hold='独立審査の時刻と判定日を照合できません。集客の実績と提案を保留します'
    const start=this.#decisionTime()
    const day=dateInJapan(new Date(start))
    let previous=start
    // Both approval reads and the synchronous cost decision belong to one
    // business day. Elapsed milliseconds are normal, a rewind is not.
    const observe=(at:number,draft:Draft,review:Assessment)=>{
      if(!validTime(draft.at) || !validTime(review.at) ||
          draft.at>review.at || review.at>start || at<previous)
        throw Error(hold)
      if(at!==previous && dateInJapan(new Date(at))!==day)throw new DayBoundary(hold)
      previous=at
    }
    await this.#release(scope,requestId,'marketing',()=>undefined,observe)
    return this.#release(scope,requestId,'marketing',(lead,current)=>{
      if(capture){
        const receipt=this.#current!
        capture({current,reread:async()=>{
          current()
          await this.#verify(receipt,scope,false)
          current()
        }})
      }
      return decide(lead,day)
    },observe,currentOnReply)
  }

  async #release<T>(scope:StaffScope,requestId:string,use:Assignment,decide:(lead:LeadRef,check:()=>void)=>T,
    observe?:(at:number,draft:Draft,review:Assessment)=>void,currentOnReply?:()=>boolean):Promise<T> {
    scope=structuredClone(scope)
    const current=this.#current
    const last=this.#history.at(-1)
    if (use!==this.assignment || !current || !last || last.decision!=='recommend' || last.requestId!==requestId ||
        current.draft.requestId!==requestId || this.engine.stopped)
      throw Error('独立審査を通過した下書きを確認してください')
    // Check the same samples used by consent and rights, including either
    // side of a queue read. A separate poll could miss a single bad sample.
    // A date change cancels this decision, not the customer's permission.
    // Finish only the permission and withdrawal checks at the observed boundary.
    // Never pass that timestamp to a cost decision or a later attempt.
    let boundary:{at:number; reason:DayBoundary}|undefined
    const now=observe?()=>{
      if(boundary)return boundary.at
      const at=this.#decisionTime()
      try{observe(at,current.draft,last)}
      catch(error){
        if(!(error instanceof DayBoundary))throw error
        boundary={at,reason:error}
      }
      return at
    }:undefined
    const {authorization,validUntil}=await this.#verify(current,scope,false,{now})
    if(boundary)throw boundary.reason
    let previous=last.at
    const check=()=>{
      const at=this.#decisionTime()
      if(this.assignment==='sales'&&(!inOrder(current.draft,last,at)||at<previous))
        throw new AuthorizationChanged(timeHold)
      previous=at
      if(this.#authorization()!==authorization || !withinRights(validUntil,at))throw new AuthorizationChanged()
      if(current!==this.#current || this.engine.stopped || this.#withdrawn.has(requestId))
        throw Error('受付の最新状態を照合してください。引渡しは保留です')
      observe?.(at,current.draft,last)
    }
    // No await between checking the saved verdict, reading the live fee and
    // checking authorization. The archive serializes this with withdrawals.
    const release=(stored:Saved|null)=>{
      if(this.#archive)this.#match(current,stored)
      if(this.source.clock){
        if(!stored?.times)throw new AuthorizationChanged(timeHold)
        try{this.source.clock.observe(stored.times.read)}catch{throw new AuthorizationChanged(timeHold)}
      }
      check()
      try{
        const result=decide({...current.event.lead},check)
        if(result && typeof (result as {then?:unknown}).then==='function')
          throw Error('同じ時点で集客の根拠を照合してください')
        return result
      }finally{check()}
    }
    try{
      if(!this.#archive)return release(null)
      const result=await this.#decisions(scope).decide(current.binding,release)
      // A different reader can record a withdrawal before the writer's
      // acknowledgement reaches us. Re-read the receipt once, then check
      // local permission and terms without computing a second offer.
      this.#match(current,await this.#saved(current.binding))
      if(this.#crm)await this.#confirm(current.event,scope,current.binding.stamp)
      check()
      if(currentOnReply){
        try{
          if(currentOnReply()!==true)throw Error('費用・紹介条件の再照合まで保留です')
        }finally{check()}
      }
      return result
    }catch(error){
      // Only write after leaving the archive transaction, never recursively.
      if(error instanceof AuthorizationChanged)await this.#withdraw(current.binding.job)
      throw error
    }
  }

  #binding(job:JobRequest,stamp:string,record:Opportunity):Binding{
    return {job,policy:this.engine.policy,stamp,assignment:this.assignment,reviewerId:record.reviewerId,
      ...(this.#crm?{crmTarget:this.#crm}:{})}
  }

  async #checkedReceipt<T>(event:LeadEvent,scope:StaffScope,input:DraftInput,binding:Binding,stored:Saved,
    project:(history:Assessment[])=>T,historyAuthorization?:string){
    const {job}=binding
    if(this.#current || stored.draft.requestId!==job.request_id || stored.draft.writerId!==job.owner_id ||
       stored.draft.revision!==job.revision || stored.draft.assignment!==this.assignment ||
       stored.draft.text!==renderPlan(input,{topic:input.signal??input.purpose},!!stored.prior))
      throw Error('保全済みの原稿と版を照合してください')
    const first=(this.#crm||historyAuthorization) &&
      {authorization:historyAuthorization??this.#authorization(),version:receiptVersion(stored)}
    checkDraft(await this.source.lookup(job),job,stored.attempt)
    const validUntil=await this.#confirm(event,scope,binding.stamp,scope.role==='admin')
    if(first){
      // A second session can hand off, withdraw or review the same draft
      // during the job and permission checks. Never restore the older view.
      // The final receipt and the owner's CRM permission must be checked
      // together. A separate #9 writer need not change the local stamp.
      const latest=await this.#saved(binding,scope)
      if(!latest?.times || !stored.times || latest.times.read<stored.times.read ||
          receiptVersion(latest)!==first.version)
        throw Error('保存済みの原稿・審査・引渡しが変わりました。受付を開き直してください')
      const now=this.#decisionTime()
      if(historyAuthorization&&(!receiptInOrder(latest)||!inOrder(latest.draft,latest.assessment,now)||
          receiptVersion(stored)!==first.version))throw Error(timeHold)
      if(this.#authorization()!==first.authorization || !withinRights(validUntil,now) ||
         (historyAuthorization&&!withinRights(validUntil,latest.times.read))){
        await this.#withdraw(job)
        throw new AuthorizationChanged()
      }
    }
    const history=[stored.prior,stored.assessment].filter((row):row is Assessment=>!!row)
    for(const row of history)requireReview(row)
    if (stored.previous!==(stored.prior?.requestId??null) ||
        (stored.prior && (!canonicalId(stored.prior.requestId)||stored.previous===job.request_id||
         stored.prior.decision!=='revise'||stored.assessment?.decision==='revise')) ||
        (stored.assessment && stored.assessment.requestId!==job.request_id) ||
        history.some(row=>row.reviewerId!==binding.reviewerId) || this.engine.stopped || this.#current)
      throw Error('保全済みの審査記録を照合してください')
    return project(history)
  }

  #restore(event:LeadEvent,scope:StaffScope,input:DraftInput,binding:Binding,stored:Saved,creativeAuthorization?:string){
    if(this.#campaignId!==undefined&&(!creativeAuthorization||!receiptInOrder(stored)))throw Error(timeHold)
    return this.#checkedReceipt(event,scope,input,binding,stored,history=>{
      const draft=Object.freeze(stored.draft)
      this.#history.push(...history.map(freezeReview))
      this.#current={binding,event:structuredClone(event),draft,attempt:stored.attempt}
      return draft
    },creativeAuthorization)
  }

  // Fresh server-side owner read. Never open a draft on this flow or carry
  // an earlier revision's verdict across a change of purpose or guide.
  async #ownerReview(event:LeadEvent,scope:StaffScope,expected?:BrandScope){
    const restricted={canReuse:false,canContact:false,canOrder:false} as const
    const held={...restricted,state:'hold'} as const
    try{
      if(typeof window!=='undefined'||!this.#archive||this.#current||scope.role!=='sales')return held
      const selected=structuredClone(event),owner=structuredClone(scope)
      const authorization=this.#authorization()
      const {record,input,stamp}=await this.#read(selected,owner)
      if(expected&&(expected.use!==this.assignment||expected.clientId!==record.ref.clientId||
          expected.brandId!==record.evidence.brand_id||expected.guide.audience!==record.segment.purpose||
          stableRecord(record.guide)!==stableRecord(expected.guide)))return held
      const binding=this.#binding(this.#job(selected,owner),stamp,record)
      const stored=await this.#saved(binding)
      if(!stored?.assessment||!receiptInOrder(stored))return held
      return await this.#checkedReceipt(selected,owner,input,binding,stored,history=>{
        const verdict=history.at(-1)
        if(verdict?.requestId!==selected.eventId||scope.role!==owner.role||scope.actorId!==owner.actorId||
           stableRecord(event)!==stableRecord(selected))
          return held
        return {...restricted,state:'recorded',assignment:this.assignment,revision:selected.revision,
          recordedAt:stored.times?.recorded,receivedAt:stored.times?.handed,
          rightsUntil:record.guide.validUntil,brandVersion:record.brandVersion,
          decision:verdict.decision,unconfirmed:conditions.filter(([key])=>!verdict.checks[key]).map(([key])=>key)} as const
      },authorization)
    }catch{return held}
  }

  async brandReview(event:LeadEvent,scope:StaffScope,expected?:BrandScope){
    const result=await this.#ownerReview(event,scope,expected)
    if(result.state==='hold')return result
    const {state,assignment,revision,decision,unconfirmed,canReuse,canContact,canOrder}=result
    return {state,assignment,revision,decision,unconfirmed,canReuse,canContact,canOrder} as const
  }

  // The receipt records a decision and, separately, the first internal
  // handoff. A recommendation alone never proves acceptance by sales.
  async salesResult(event:LeadEvent,scope:StaffScope){
    if(!this.#crm||this.assignment!=='sales')return null
    const result=await this.#ownerReview(event,scope)
    if(result.state!=='recorded'||result.recordedAt==null||result.receivedAt===undefined)return null
    const {revision,brandVersion,decision,recordedAt,receivedAt,rightsUntil,unconfirmed}=result
    return {revision,brandVersion,decision,recordedAt,receivedAt,rightsUntil,unconfirmed} as const
  }

  // No generation, lease claim or owner impersonation on the read path.
  async reopen(event:LeadEvent,scope:StaffScope){
    if(!this.#archive||!this.#crm||this.#current)throw Error('営業の受付を開き直してください')
    event=structuredClone(event)
    scope=structuredClone(scope)
    const {record,input,stamp}=await this.#read(event,scope,scope.role==='admin')
    const job=jobFor(event,{actorId:record.ownerId,role:'sales'})
    const binding=this.#binding(job,stamp,record)
    const stored=await this.#saved(binding)
    if(!stored?.times)
      throw Error('社内引渡しと審査の保存記録を確認してください')
    const draft=await this.#restore(event,scope,input,binding,stored)
    return {text:draft.text,revision:draft.revision,handed:stored.times.handed!==null,decision:stored.assessment?.decision??null}
  }

  async prepare(event:LeadEvent,scope:StaffScope) {
    event=structuredClone(event)
    scope=structuredClone(scope)
    // Capture before the first await. A campaign can be withdrawn and
    // regranted while the saved draft is loading, even with identical text.
    const creativeAuthorization=this.#campaignId!==undefined&&!this.#current&&this.#archive
      ?this.#authorization():undefined
    const {record:r,input,stamp}=await this.#read(event,scope)
    const score=assess(r.ratings).points
    const job=this.#job(event,scope)
    const prior=this.#current
    if (prior?.draft.requestId===job.request_id) {
      if (prior.binding.stamp!==stamp || prior.event.sourceId!==event.sourceId || prior.event.revision!==event.revision)
        throw Error('再照合する受付と内容が異なります')
      if(this.#history.at(-1)?.decision==='hold')throw Error('保留中の原稿は利用できません')
      await this.#verify(prior,scope,false,{replay:true})
      return prior.draft
    }
    const binding=this.#binding(job,stamp,r)
    const archive=this.#archive
    const stored=await this.#saved(binding)
    if(stored){
      if(stored.assessment?.decision==='hold')throw Error('保留中の原稿は利用できません')
      return this.#restore(event,scope,input,binding,stored,creativeAuthorization)
    }
    const correction=!!prior
    if (prior && (this.#withdrawn.has(prior.draft.requestId) || this.#history.length!==1 ||
        this.#history[0].decision!=='revise' ||
        prior.event.lead.clientId!==event.lead.clientId || prior.event.sourceId!==event.sourceId ||
        prior.event.lead.contactId!==event.lead.contactId || prior.binding.reviewerId!==r.reviewerId ||
        prior.draft.writerId!==scope.actorId || event.revision<=prior.event.revision))
      throw Error('新しい版の修正依頼が必要です。担当者が引き取ってください')

    requireTool(this.assignment,'assign-draft')
    const pin=this.source.initialAssignment
    const initial=pin&&this.#crm&&archive?.forCrm?.(this.#crm,scope)
    if(pin&&typeof initial?.finishAssigned!=='function')throw Error('初回原稿の保存時に審査割当を確認できません')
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
      if(!validTime(draft.at)||draft.at<Date.parse(event.occurredAt))throw Error(timeHold)
      if(archive){
        const charge=this.engine.history.find(row=>row.job.request_id===job.request_id && row.result==='received')
        if(!charge)throw Error('利用量が不明です')
        if(initial&&pin)await initial.finishAssigned(entry,draft,charge.units,pin)
        else await archive.finish(entry,draft,charge.units)
        if(this.#crm)this.#match({binding,event,draft,attempt:entry.attempt},await this.#saved(binding))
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
    const {authorization,validUntil}=await this.#verify(current,scope,true)
    requireReview(review)
    if (this.#reviewing || this.#history.some(row=>row.requestId===requestId) || this.#history.length>=2 || (this.#history.length===1 &&
        (this.#history[0].decision!=='revise'||review.decision==='revise')))
      throw Error('審査済み、または修正上限です。担当者が引き取ってください')
    let previous=current.draft.at
    const check=()=>{
      const at=this.#decisionTime()
      if(!validTime(previous)||at<previous)throw new AuthorizationChanged(timeHold)
      previous=at
      if(this.#authorization()!==authorization || !withinRights(validUntil,at))throw new AuthorizationChanged()
      if(this.engine.stopped || this.#current!==current || this.#withdrawn.has(requestId))
        throw Error('審査を停止しました。担当と受付の現行版を確認してください')
      return at
    }
    this.#reviewing=current
    try{
      const result=freezeReview({requestId,reviewerId:scope.actorId,at:check(),note:review.note.trim(),
        decision:review.decision,checks:review.checks,scores:review.scores})
      if(this.#archive){
        await this.#decisions(scope).assess(current.binding,result)
        // Check the same completed attempt and saved decision after the
        // acknowledgement, with CRM permission on both sides of the reads.
        await this.#verify(current,scope,true,{submitted:result})
        check()
      }
      this.#history.push(result)
      return result
    }catch(error){
      if(error instanceof AuthorizationChanged)await this.#withdraw(current.binding.job)
      throw error
    }finally{this.#reviewing=undefined}
  }
}

import { staffForLeads } from '../leads/repository'
import { stableRecord } from './archive'
import { CrmReadError, type readCrmFields } from './crm'
import { createCompanyAccountTask, readCrmAccountTask } from './crm-account'
import type { CompanyEvidenceReader } from './company-sources'
import { readCrmReferral, readCrmReferralCases } from './crm-referral'
import { assignedCaseDraft, createSalesDesk, hold, matchesIntake,
  type DeskServices, type DeskReceipt, type DeskStatus, type DeskView } from './desk'
import { readSalesAccountTask, readSalesBrief, readSalesIntake, readSalesTask } from './intake'
import { canonicalId } from './lead'
import { bindAssignedPartnerHistory, createSalesPartner, type AssignedPartnerEvidence } from './partner-orders'
import { conditions, type Review } from './review'

// Supplied only by a server that already has an owner-bound #11 reader.
// A missing service or inconclusive match is not evidence of an empty inbox.
export type CaseDrafts=Omit<DeskServices,'claimed'> & {
  ownerDb:(actor:string)=>Promise<Parameters<typeof readCrmFields>[0]|null>
  companyEvidence?:Omit<CompanyEvidenceReader,'ownerDb'>|null
  partnerEvidence?:AssignedPartnerEvidence|null
}

export type CaseVersion=Readonly<{revision:number;draftVersion:string}>
type Action={kind:'open'|'status'|'draftTask'|'openReview'|'brandReview'|'salesResult'}|{kind:'review';version:CaseVersion;review:Review}|
  {kind:'handoff';version:CaseVersion}
const reserved={state:'reserved',next:'sales',canContact:false,canOrder:false} as const
const unresolved={...reserved,state:'hold',reason:'result-unknown'} as const
type ReservationStatus=typeof reserved|typeof unresolved
type BrandFact=NonNullable<Awaited<ReturnType<ReturnType<typeof createSalesDesk>['brandReview']>>>
type SalesFact=NonNullable<Awaited<ReturnType<ReturnType<typeof createSalesDesk>['salesResult']>>> &
  {dueOn:string|null}

function valid(v:CaseVersion){
  return v&&typeof v==='object'&&Object.keys(v).length===2&&Number.isSafeInteger(v.revision)&&v.revision>0&&
    typeof v.draftVersion==='string'&&/^[a-f0-9]{64}$/.test(v.draftVersion)
}

// No caller-controlled CRM fields, planner, role or receipt IDs.
export function createCaseInbox(services:CaseDrafts|Pick<CaseDrafts,'ownerDb'|'companyEvidence'|'partnerEvidence'>|null=null,identify:typeof staffForLeads=staffForLeads){
  if(typeof window!=='undefined')throw Error('案件受付はサーバー専用です')
  const drafts=services&&'resolve' in services?services:null
  async function intake(dealId:string){
    if(!canonicalId(dealId))return {status:'hold',reason:'mismatch',permission:null,canContact:false,canOrder:false} as const
    return readSalesIntake(dealId,identify)
  }

  // Both #9 readers recheck the owner on the second read. Refresh the login
  // and its connection between those reads without a #11 assignment.
  async function ownerRead<T>(dealId:string,read:(...args:Parameters<typeof readCrmAccountTask>)=>Promise<T>){
    const held=(reason:CrmReadError['reason']|'unassigned')=>
      ({status:'hold',reason,next:null,canContact:false,canOrder:false} as const)
    if(!canonicalId(dealId))return held('mismatch')
    if(!services)return held('unavailable')
    try{
      let session=await identify()
      if(!session||!canonicalId(session.actor))return held('unassigned')
      const actor=session.actor
      const connection=async()=>{
        const db=await services.ownerDb(actor)
        if(!db)throw new CrmReadError('unavailable')
        return db
      }
      const result=await read(await connection(),{role:'sales',actorId:actor},dealId,async()=>{
        session=await identify()
        if(session?.actor!==actor)throw new CrmReadError('mismatch')
        return connection()
      })
      if(session?.actor!==actor)return held('unassigned')
      return {result}
    }catch(error){
      return held(error instanceof CrmReadError?error.reason:'unavailable')
    }
  }

  // Only an unconfigured inbox may use the original CRM-only route. Keep
  // both evidence readers attached to this same authenticated case request.
  const configured=services&&'companyEvidence' in services
  const evidence=services?.companyEvidence
  const companyTask=services&&evidence?createCompanyAccountTask({
    ownerDb:actor=>services.companyEvidence===evidence?services.ownerDb(actor):Promise.resolve(null),
    declaration:scope=>evidence.declaration(scope),
    company:scope=>evidence.company(scope),
    get annualSpend(){return evidence.annualSpend},
  },identify):null
  async function accountTask(dealId:string){
    if(!services)return readSalesAccountTask(dealId,identify)
    if(configured||'companyEvidence' in services){
      const hold={status:'hold',canContact:false,canOrder:false,next:'担当と利用許可を確認する'} as const
      if(!companyTask||services.companyEvidence!==evidence)return hold
      const result=await companyTask(dealId)
      if(services.companyEvidence!==evidence||result.status!=='checked')return hold
      if(!result.declaration||!result.company||result.company.potentialJpy===null)return {...hold,next:result.next}
      return result
    }
    const checked=await ownerRead(dealId,readCrmAccountTask)
    if(!('result' in checked))return checked
    const {result}=checked
    if(result.brand==='different')return result
    const {status,brand,site,contact,ownerChanged,declaredAnnualJpy,next,canContact,canOrder}=result
    return {status,brand,site,contact,ownerChanged,declaredAnnualJpy,next,canContact,canOrder} as const
  }

  // The case's own provisional term only. No inferred allocation, payment,
  // partner identity or substitution of a sibling's newer revision.
  function referralPointer(item:Awaited<ReturnType<typeof readCrmReferral>>){
    const {source,selectedRevision,cancelledRevision,reason}=item
    const task={status:'hold',source,selectedRevision,cancelledRevision,
      canContact:false,canOrder:false,canPay:false} as const
    if(cancelledRevision!==null)return {...task,reason:'cancelled',next:null} as const
    return {...task,next:reason} as const
  }

  async function referralTask(dealId:string){
    const checked=await ownerRead(dealId,readCrmReferral)
    if(!('result' in checked))return {...checked,canPay:false} as const
    return referralPointer(checked.result)
  }

  // A registered candidate is not an award. Keep the sales connection and
  // all independent issuers pinned through the order and payment recheck.
  const partner=services?.partnerEvidence,ownerDb=services?.ownerDb
  const {history,postings,referral,review,payments,confirmedReorder}=partner??{}
  async function referralReview(dealId:string){
    const held={status:'hold',next:'担当と受注訂正・契約・配分の現行版を確認',
      canPay:false,canOrder:false,canContact:false} as const
    if(!services||!ownerDb||!partner||!canonicalId(dealId))return held
    let selected:ReturnType<typeof bindAssignedPartnerHistory>=null
    const current=()=>services.ownerDb===ownerDb&&services.partnerEvidence===partner&&
      partner.postings===postings&&partner.referral===referral&&
      partner.history===history&&partner.review===review&&partner.payments===payments&&
      partner.confirmedReorder===confirmedReorder&&(!selected||selected.current())
    let db:Awaited<ReturnType<typeof ownerDb>>=null
    let revision:number|undefined
    const read=createSalesPartner({
      async ownerDb(id){
        if(!current())return null
        db=await ownerDb.call(services,id)
        if(!db||!current())return null
        // Bind the same publication as the campaign only after the sales
        // login. An assigned workflow can still supply its guarded history.
        selected=bindAssignedPartnerHistory(db,id,partner)
        return selected&&current()?db:null
      },
      async history(actor,target){
        if(!db||!selected||!current()||target.dealId!==dealId)return null
        const registered=await readCrmReferral(db,actor,dealId)
        if(!current()||registered.selectedRevision===null||registered.cancelledRevision!==null||
          registered.leadVersion!==target.lead.version||registered.evidenceVersion!==target.evidenceVersion)return null
        revision??=registered.selectedRevision
        if(revision!==registered.selectedRevision)return null
        return selected.history(actor,target)
      },
      review:async(...args)=>selected&&current()?selected.source.review(...args):null,
      payments:async(...args)=>selected&&current()?selected.source.payments(...args):null,
      confirmedReorder:confirmedReorder&&(async key=>selected?.source.confirmedReorder&&current()?
        selected.source.confirmedReorder(key):null),
    },identify)
    const result=await read(dealId)
    return current()?result:held
  }

  async function referralCases(leadId:string){
    const checked=await ownerRead(leadId,readCrmReferralCases)
    if(!('result' in checked))return {...checked,canPay:false} as const
    return {status:'checked',canPay:false,canContact:false,canOrder:false,
      cases:checked.result.map(({dealId,item})=>({dealId,...referralPointer(item)}))} as const
  }

  function run(dealId:string,action:{kind:'status'}):Promise<DeskStatus>
  function run(dealId:string,action:{kind:'brandReview'}):Promise<BrandFact|ReturnType<typeof hold>>
  function run(dealId:string,action:{kind:'salesResult'}):Promise<SalesFact|ReturnType<typeof hold>>
  function run(dealId:string,action:{kind:'draftTask'}):Promise<DeskStatus|ReservationStatus>
  function run(dealId:string,action:{kind:'open'|'openReview'}):Promise<DeskView>
  function run(dealId:string,action:Extract<Action,{version:CaseVersion}>):Promise<DeskReceipt>
  async function run(dealId:string,action:Action):Promise<DeskView|DeskReceipt|ReservationStatus|BrandFact|SalesFact>{
    if(!canonicalId(dealId))return hold('input')
    try{action=structuredClone(action)}catch{return hold('input')}
    if('version' in action&&!valid(action.version))return hold('input')
    const reviewing=action.kind==='openReview'||action.kind==='review'
    try{
      const staff=await identify()
      if(!staff||!canonicalId(staff.actor))return hold('access')
      if(!drafts)return hold('unavailable')
      const actor=staff.actor
      const history=action.kind==='brandReview'||action.kind==='salesResult'
      let schedule:{dueOn:string|null}|undefined
      const assignment=drafts.reviewRequest?.bind(drafts)
      let owned:Awaited<ReturnType<typeof assignedCaseDraft>>=null,requestId:string
      if(reviewing){
        if(!assignment)return hold('unavailable')
        const request=await assignment(actor,dealId)
        if(typeof request!=='string'||!canonicalId(request))return hold('access')
        requestId=request
      }else{
        const db=await drafts.ownerDb(actor)
        if(!db)return hold('unavailable')
        const row=await assignedCaseDraft(db,dealId,actor)
        if(!row)return hold('verification')
        owned=row
        requestId=row.draft_id
      }
      // Reuse the first identity just once. Check the reviewer assignment
      // again on every fresh login. The desk checks the owner-bound receipt.
      let first=true
      const desk=createSalesDesk({
        reviewRequest:assignment,
        planner:drafts.planner,policy:drafts.policy,
        async resolve(request,caller){
          if(request!==requestId||caller!==actor)return null
          const task=await drafts.resolve(request,caller)
          if(!task)throw new CrmReadError('unavailable')
          // The host may refresh an assignment in place while current()
          // awaits the source. Keep the verified case, not that mutable alias.
          const target=structuredClone(task.target),event=structuredClone(task.event)
          const lead=target.lead
          if(owned&&!matchesIntake(owned,target))throw new CrmReadError('mismatch')
          if(target.dealId!==dealId||!canonicalId(target.requestId)||target.requestId===requestId||
            !Number.isSafeInteger(target.evidenceVersion)||target.evidenceVersion<1||
            event.eventId!==request||event.kind!=='lead.review'||event.sourceId!==lead.leadId||
            event.revision!==lead.version||stableRecord(event.lead)!==stableRecord(lead))throw new CrmReadError('mismatch')
          if(action.kind==='salesResult'&&!schedule){
            const current=await readSalesIntake(target,async()=>{
              const refreshed=await identify()
              return refreshed?.actor===actor?refreshed:null
            })
            if(current.status!=='checked'||current.permission!=='allowed')throw new CrmReadError('permission')
            schedule={dueOn:current.dueOn}
          }
          return {
            event,target,ownerDb:task.ownerDb,archive:task.archive,
            authorizationStamp:()=>task.authorizationStamp(),research:task.research?.bind(task),
            async current(){
              const data=await task.current()
              const assigned=reviewing?data.record.reviewerId:data.record.ownerId
              if(assigned!==actor||data.record.ownerId===data.record.reviewerId||stableRecord(task.target)!==stableRecord(target))
                throw new CrmReadError('mismatch')
              if(action.kind==='draftTask'||history){
                if(!assignment)throw new CrmReadError('unavailable')
                if(await assignment(data.record.reviewerId,dealId)!==requestId)throw new CrmReadError('mismatch')
              }
              return data
            },
          }
        },
      },async()=>{
        if(first){first=false;return staff}
        const refreshed=await identify()
        if(!refreshed||refreshed.actor!==actor)return null
        if(reviewing&&await assignment?.(actor,dealId)!==requestId)return null
        return refreshed
      },'version' in action?{expected:action.version.draftVersion}:
        action.kind==='status'||action.kind==='draftTask'||history?'status':'open')
      if(action.kind==='salesResult'){
        if(!owned)return hold('verification')
        const result=await desk.salesResult(owned)
        return result&&schedule?{...result,dueOn:schedule.dueOn}:hold('verification')
      }
      if(action.kind==='brandReview'){
        if(!owned)return hold('verification')
        return await desk.brandReview(owned)??hold('verification')
      }
      if(action.kind==='draftTask'&&(owned?.status==='running'||owned?.status==='review')){
        if(!await desk.reserved(owned))return hold('verification')
        return owned.status==='review'?{...unresolved}:{...reserved}
      }
      if(!('version' in action)){
        const result=await desk.execute({action:'open',requestId})
        if((action.kind==='status'||action.kind==='draftTask')&&'text' in result)return hold('verification')
        return result
      }
      return await desk.execute({action:action.kind,requestId,revision:action.version.revision,
        ...(action.kind==='review'?{review:action.review}:{})})
    }catch(error){
      return hold(error instanceof CrmReadError&&error.reason!=='unavailable'?'verification':'unavailable')
    }
  }
  // One internal action for the indicated role. Never suggest preparing
  // again on an uncertain result. Only an explicit open can return content.
  async function draftTask(dealId:string){
    const status=await run(dealId,{kind:'draftTask'})
    if(status.state==='hold'&&status.reason==='result-unknown')return {...status,action:'draftTask'} as const
    const actions={reserved:'draftTask',review:'openReview',ready:'open',handed:null} as const
    const action=status.state==='hold'?(status.next==='sales'?'brief':null):actions[status.state]
    return {...status,action} as const
  }
  return {
    intake,accountTask,referralTask,referralReview,referralCases,draftTask,
    // The reviewer may have typed private text. Use only the recorded
    // decision and structured checks. The next action grants no permission.
    async salesResult(dealId:string){
      const result=await run(dealId,{kind:'salesResult'})
      if(result.state!=='recorded')return result
      const {decision,unconfirmed,receivedAt}=result
      const missing=conditions.find(([key])=>unconfirmed.includes(key))
      const reason=decision==='recommend'?null:decision==='revise'?'独立審査で修正依頼':
        missing?`未確認の項目「${missing[1]}」`:'独立審査で保留'
      return {...result,reason,next:'sales',
        action:decision==='recommend'&&receivedAt===null?'open':'brief'} as const
    },
    async brandReview(dealId:string){
      const fact=await run(dealId,{kind:'brandReview'})
      return fact.state==='recorded'?fact:{state:'hold',canReuse:false,canContact:false,canOrder:false} as const
    },
    brief:(dealId:string)=>readSalesBrief(dealId,identify),
    next:(dealId:string)=>readSalesTask(dealId,identify),
    status:(dealId:string)=>run(dealId,{kind:'status'}),
    open:(dealId:string)=>run(dealId,{kind:'open'}),
    openReview:(dealId:string)=>run(dealId,{kind:'openReview'}),
    review:(dealId:string,version:CaseVersion,review:Review)=>run(dealId,{kind:'review',version,review}),
    handoff:(dealId:string,version:CaseVersion)=>run(dealId,{kind:'handoff',version}),
  }
}

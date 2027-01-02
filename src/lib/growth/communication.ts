// Staff-side read after an internal sales handoff. It can neither request
// delivery nor construct a link, message, reminder or attachment.
import { readHandoffDetails } from '../handoffs/load'
import { staffForLeads } from '../leads/repository'
import { talkStatus, type TalkReceipt } from '../process/talk-receipts'
import { stableRecord, validTime } from './archive'
import type { createCaseInbox } from './case-inbox'
import { readCrmFields, type CrmTarget } from './crm'
import { assignedCrmTarget } from './crm-account'
import { assignedCaseDraft, matchesIntake } from './desk'
import { withinRights } from './editorial'
import { requireActive } from './job-store'
import { canonicalId } from './lead'
import { createOperationsInbox } from './operations-inbox'

type Session=NonNullable<Awaited<ReturnType<typeof staffForLeads>>>
type Key=Readonly<{actorId:string;target:CrmTarget;draftId:string;receivedAt:number;brandVersion:string}>
type Audience=Readonly<{recipientId:string;attachments:readonly string[]} & (
  {party:'client';purpose:'growth';language:'ja'}|
  {party:'factory';purpose:'order';language:'zh';orderId:string}
)>
type Message=Readonly<{id:string;updatedAt:string}>
// #9 public.phase1_talk_receipts.id + revision. Only an accepted
// attempt has communication_id -> public.deal_communications.id.
type Attempt=Readonly<{id:string;revision:number;communication_id:string|null}>
// Private bao_talk.requests.id, receipt_id -> phase1_talk_receipts.id,
// provider_id unique. Staff cannot query bao_talk or infer delivery from
// a provider ID. There is no delivery-event table in #9: resultRef, state
// and at require the independent issuer's own record, never a local guess.
type Delivery=Readonly<{
  request:Readonly<{id:string;receipt_id:string;provider_id:string}>
  result:Readonly<{provider_id:string;resultRef:string;state:'delivered'|'undelivered';at:number}>
}>
// Reply id is the inbound deal_communications.id. inbound_mails.email_id
// identifies the received mail, NOT the outbound provider_id. #9 records
// no inbound-to-outbound mail FK. The private factory post identifies its
// link, but not a purchase order. Neither can be inferred from timestamps.
type Reply=Message & Readonly<{matchedBy:string} & (
  {channel:'email';receipt_id:string;inbound:{id:string;email_id:string}}|
  {channel:'link';linkId:string;postId?:string}
)>
type Evidence=Readonly<{
  key:Key;version:number;invalidated:AbortSignal;permission:'allowed'|'stopped'|'unknown'
  approved:Audience;recorded:Audience
  linkId:string|null;attempt:Attempt|null;manual:Message|null
  arrival:Delivery|null;reply:Reply|null;replyRevision?:number
}>

// Bind salesResult to the existing workflow.inbox under this same login.
// #9 has no draft-to-mail key, language manifest or delivery webhook.
// Only a private, independently approved scope and an exact attribution
// can supply them. Revoke on any change, even if the old values return.
export interface CommunicationReader{
  ownerDb(actor:string):Promise<Parameters<typeof readCrmFields>[0]|null>
  salesResult:ReturnType<typeof createCaseInbox>['salesResult']
  original(key:Key):Promise<Evidence|null>
}

const restrictions={canContact:false,canSend:false,canRetry:false,canOrder:false} as const
const noResend='再送せず受付・到達と相手の記録を確認'
// Keep only the fixed stop instruction, never another desk's private next action.
export function resendStop(review:{state:'hold'|'review';next:string}){
  return review.state==='hold'&&review.next===noResend?noResend:null
}
const same=(a:unknown,b:unknown)=>stableRecord(a)===stableRecord(b)
function check(ok:unknown):asserts ok{
  if(!ok)throw Error('案件の担当・引取版と連絡記録を照合してください')
}
function instant(value:string){
  check(typeof value==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)$/.test(value)&&
    new Date(value.slice(0,10)).toISOString().slice(0,10)===value.slice(0,10)&&validTime(Date.parse(value)))
  return Date.parse(value)
}

// Server-side sources only. Supply the result as AssignedSales.communication.
// Omit the issuer while unavailable: the independently attributed receipt
// can still be read, without producing a delivery assertion or a retry.
type Outbound=Omit<Evidence,'arrival'|'reply'|'replyRevision'>
// A separately maintained match, not a search for the latest inbound post.
// The match owner retains both editions and invalidates on withdrawal or
// reassignment. The inbound communication and mail are reread in history().
type Incoming=Readonly<{
  key:Key;attributionVersion:number;revision:number;invalidated:AbortSignal;reply:Reply
}>
export type CommunicationSources=Readonly<{
  attribution(key:Key):Promise<(Outbound & {reply?:Reply|null})|null>
  delivery?(key:Key,attempt:Attempt):Promise<(Delivery & {invalidated:AbortSignal})|null>
  incoming?(key:Key):Promise<Incoming|null>
}>
export function bindCommunicationRecords(source:CommunicationSources):CommunicationReader['original']{
  const {attribution,delivery,incoming}=source
  const separate='incoming' in source
  const bound=()=>check(typeof window==='undefined'&&source.attribution===attribution&&
    source.delivery===delivery&&source.incoming===incoming&&('incoming' in source)===separate&&
    (!separate||typeof incoming==='function'))
  return async key=>{
    bound()
    const record=await attribution.call(source,structuredClone(key))
    if(!record||!same(record.key,key)||record.permission!=='allowed')return null
    const {invalidated,attempt,approved,recorded,linkId}=record
    const stamp=stableRecord(record)
    const pins=[invalidated]
    const active=()=>{
      bound()
      requireActive(...pins)
      check(record.invalidated===invalidated&&stamp===stableRecord(record))
    }
    active()
    // A separate reader must never fall back to an inline reply. Existing
    // single-owner sources still supply an explicit reply or null.
    check((separate?record.reply==null:record.reply!==undefined)&&same(approved,recorded)&&
      Number.isSafeInteger(record.version)&&record.version>0&&canonicalId(approved.recipientId)&&
      (approved.party==='client'?approved.recipientId===key.target.lead.contactId:
        approved.party==='factory'&&canonicalId(approved.orderId)))
    if(attempt?.communication_id)check(canonicalId(attempt.id)&&canonicalId(attempt.communication_id)&&
      Number.isSafeInteger(attempt.revision)&&attempt.revision>0)
    if(linkId!==null)check(approved.party==='factory'&&canonicalId(linkId))
    let arrival:Delivery|null=null
    if(delivery&&attempt?.communication_id){
      const fact=await delivery.call(source,structuredClone(key),structuredClone(attempt))
      if(fact){
        pins.push(fact.invalidated)
        arrival={request:fact.request,result:fact.result}
      }
      active()
    }
    let reply=record.reply??null,replyRevision:number|undefined
    if(incoming&&(attempt?.communication_id||linkId!==null)){
      // Do not supply the expected receipt, link or inbound ID to the reader.
      const match=await incoming.call(source,structuredClone(key))
      if(match){
        pins.push(match.invalidated)
        check(same(match.key,key)&&match.attributionVersion===record.version&&
          Number.isSafeInteger(match.revision)&&match.revision>0&&match.reply?.matchedBy===key.actorId)
        reply=match.reply
        check(reply.channel==='email'?attempt?.communication_id&&reply.receipt_id===attempt.id:
          reply.channel==='link'&&linkId!==null&&reply.linkId===linkId)
        replyRevision=match.revision
      }
      active()
    }
    return {...record,arrival,reply,...(replyRevision===undefined?{}:{replyRevision}),
      invalidated:pins.length===1?invalidated:AbortSignal.any(pins)}
  }
}
function reference(value:string){
  return typeof value==='string'&&value.length>0&&value===value.trim()&&!/[\p{Cc}]/u.test(value)
}

// Private server readers. Dispatch is the issuer's retained receipt-to-provider
// reference, not a staff query against bao_talk. The provider knows only its
// own ID. A separate human match binds the exact inbound mail edition to the
// original receipt. Each reader revokes its signal on correction or removal.
type Version=Readonly<{revision:number;invalidated:AbortSignal}>
type ReceiptMatch=Version & Readonly<{key:Key;attributionVersion:number;attempt:Attempt}>
type FactoryOrderMatch=Version & Readonly<{
  key:Key;attributionVersion:number;matchedBy:string;factoryId:string;orderId:string
  linkId:string;communication_id:string;updatedAt:string
}>
export type CommunicationIssuers=Readonly<{
  attribution:CommunicationSources['attribution']
  // An order-specific issuer binds talk_links.id to the exact factory
  // post in deal_communications. It receives no expected IDs to echo.
  linkMatch?(key:Key):Promise<FactoryOrderMatch & {readonly postId?:string}|null>
  dispatch(key:Key):Promise<ReceiptMatch & {request:Delivery['request']}|null>
  outcome(providerId:string):Promise<Version & {result:Delivery['result']}|null>
  match(key:Key):Promise<ReceiptMatch & Readonly<{
    matchedBy:string;mail:{id:string;email_id:string;communication_id:string};updatedAt:string
  }>|null>
}>

// Server only. The independent order decision supplies the public message
// ID. Only an authorised holder of #9 bao_files.replies can resolve its
// unique message FK. Do not pass it the expected link or purchase order.
export type FactoryReplyRecords=Readonly<{
  order(key:Key):Promise<FactoryOrderMatch|null>
  post(key:Key,communicationId:string):Promise<Readonly<{
    id:string;link_id:string;deal_id:string;message:string|null;invalidated:AbortSignal
  }>|null>
}>

export function bindFactoryLinkMatch(records:FactoryReplyRecords):NonNullable<CommunicationIssuers['linkMatch']>{
  const {order,post}=records
  const current=()=>check(typeof window==='undefined'&&records.order===order&&records.post===post&&
    typeof order==='function'&&typeof post==='function')
  return async key=>{
    current()
    const decision=await order.call(records,structuredClone(key))
    current()
    if(decision===null)return null
    const {invalidated,communication_id,linkId,matchedBy,orderId,factoryId,attributionVersion,revision,updatedAt}=decision
    const stamp=stableRecord(decision)
    requireActive(invalidated)
    check(same(decision.key,key)&&matchedBy===key.actorId&&
      [matchedBy,key.target.dealId,orderId,factoryId,linkId,communication_id].every(canonicalId)&&
      [revision,attributionVersion].every(n=>Number.isSafeInteger(n)&&n>0))
    const row=await post.call(records,structuredClone(key),communication_id)
    current()
    requireActive(invalidated)
    check(decision.invalidated===invalidated&&stableRecord(decision)===stamp)
    if(row===null)return null
    requireActive(row.invalidated)
    check(canonicalId(row.id)&&row.deal_id===key.target.dealId&&row.link_id===linkId)
    if(row.message===null)return null
    check(row.message===communication_id)
    return {key:decision.key,matchedBy,orderId,factoryId,linkId,communication_id,updatedAt,
      attributionVersion,revision,postId:row.id,invalidated:AbortSignal.any([invalidated,row.invalidated])}
  }
}

type ReceiptSource=Pick<CommunicationIssuers,'attribution'|'linkMatch'> & {dispatch?:never;outcome?:never;match?:never}
export function bindIssuedCommunication(source:CommunicationIssuers|ReceiptSource):CommunicationReader['original']{
  const {attribution,dispatch,outcome,match,linkMatch}=source
  const links='linkMatch' in source
  // The link issuer is independent of the complete set of mail readers.
  // A partial binding, removal or failure must stop the consultation.
  const unregistered=()=>!('dispatch' in source||'outcome' in source||'match' in source)
  const receiptOnly=unregistered()
  const connected=typeof dispatch==='function'&&typeof outcome==='function'&&typeof match==='function'
  return async key=>{
    const guards:Array<()=>void>=[],signals:AbortSignal[]=[]
    const active=()=>{
      check(typeof window==='undefined'&&source.attribution===attribution&&source.dispatch===dispatch&&
        source.outcome===outcome&&source.match===match&&receiptOnly===unregistered()&&
        source.linkMatch===linkMatch&&links===('linkMatch' in source)&&(!links||typeof linkMatch==='function'))
      requireActive(...signals)
      for(const guard of guards)guard()
    }
    const pin=(row:Version)=>{
      const {invalidated}=row,stamp=stableRecord(row)
      check(Number.isSafeInteger(row.revision)&&row.revision>0)
      signals.push(invalidated)
      guards.push(()=>check(row.invalidated===invalidated&&stableRecord(row)===stamp))
      active()
    }
    active()
    check(receiptOnly||connected)
    const approved=await attribution.call(source,structuredClone(key))
    if(!approved)return null
    const {attempt,version,invalidated}=approved,stamp=stableRecord(approved)
    signals.push(invalidated)
    guards.push(()=>check(approved.invalidated===invalidated&&stableRecord(approved)===stamp))
    active()
    if(!connected){
      check(approved.reply==null&&(!('arrival' in approved)||approved.arrival===null)&&
        !('replyRevision' in approved)&&!('dispatchRevision' in approved)&&!('outcomeRevision' in approved))
    }
    const assigned=(row:ReceiptMatch)=>{
      pin(row)
      check(same(row.key,key)&&row.attributionVersion===version&&same(row.attempt,attempt))
    }
    let dispatchRevision:number|undefined,outcomeRevision:number|undefined
    const file=await bindCommunicationRecords({
      attribution:async()=>approved,
      async delivery(scope,receipt){
        active()
        if(!connected)return null
        const row=await dispatch.call(source,scope)
        if(row===null)return null
        assigned(row)
        const {request}=row
        check(canonicalId(request.id)&&request.receipt_id===receipt.id&&
          reference(request.provider_id)&&request.provider_id.length<=200)
        dispatchRevision=row.revision
        const event=await outcome.call(source,request.provider_id)
        if(event===null)return null
        pin(event)
        check(event.result.provider_id===request.provider_id)
        outcomeRevision=event.revision
        return {request,result:event.result,invalidated:event.invalidated}
      },
      async incoming(scope){
        active()
        let post:Incoming|null=null
        if(linkMatch&&approved.linkId!==null){
          const row=await linkMatch.call(source,structuredClone(scope))
          if(row!==null){
            pin(row)
            const audience=approved.approved
            check(audience.party==='factory'&&audience.orderId===row.orderId&&
              audience.recipientId===row.factoryId&&canonicalId(row.communication_id))
            // Pin the private request identity across both inbox reads.
            if(row.postId!==undefined)check(canonicalId(row.postId))
            post={key:row.key,revision:row.revision,attributionVersion:row.attributionVersion,invalidated:row.invalidated,
              reply:{channel:'link',linkId:row.linkId,id:row.communication_id,updatedAt:row.updatedAt,matchedBy:row.matchedBy,
                ...(row.postId===undefined?{}:{postId:row.postId})}}
          }
          active()
        }
        if(!connected||!attempt?.communication_id)return post
        const row=await match.call(source,scope)
        if(row===null)return post
        // One visible reply cannot stand in for two different sources.
        check(post===null)
        assigned(row)
        const {mail,updatedAt,matchedBy}=row
        return {key:row.key,revision:row.revision,attributionVersion:row.attributionVersion,invalidated:row.invalidated,
          reply:{channel:'email',receipt_id:row.attempt.id,id:mail.communication_id,updatedAt,matchedBy,
            inbound:{id:mail.id,email_id:mail.email_id}}}
      },
    })(key)
    if(!file)return null
    active()
    if(!connected)return file
    // Keep the independent editions through the inbox's final history read,
    // including a dispatch whose outcome has yet to be reported.
    return {...file,dispatchRevision,outcomeRevision,invalidated:AbortSignal.any(signals)}
  }
}

// The saved follow advances the lead. Only a separately retained match
// may identify the earlier handoff; today's brand is not its edition.
// Only the schedule issuer can select the factory correspondence. A
// matching draft by itself does not identify a purchase or a sent email.
type ScheduledOrder=Readonly<{
  orderId:string;factoryId:string;agreementRevision:string;specRevision:string
  attributionVersion:number;handoffSource:string|null;attempt:Attempt|null;linkId:string|null
}>
// A customer's company and contact are already pinned in key.target.lead.
// Only the schedule owner can associate that edition with one particular
// attempt. A shared destination or the newest receipt is not such a match.
type ScheduledClientMail=Readonly<{
  attributionVersion:number;attempt:Attempt;handoffSource:string|null
}>
export type ScheduledContact=Version & Readonly<{
  key:Key;scheduleId:string;rightsUntil:string;order?:ScheduledOrder;clientMail?:ScheduledClientMail
}>
type SavedContactReader=(target:CrmTarget)=>Promise<ScheduledContact|null>
async function scope(reader:CommunicationReader,actorId:string,dealId:string,
  saved:SavedContactReader|undefined,pins:AbortSignal[],scheduledOnly:boolean){
  const db=await reader.ownerDb(actorId)
  check(db)
  const target=await assignedCrmTarget(db,actorId,dealId)
  const {source}=await readCrmFields(db,{actorId,role:'sales'},target)
  const job=await assignedCaseDraft(db,dealId,actorId)
  if(scheduledOnly)check(!job)
  if(!job&&saved){
    const row=await saved(structuredClone(target))
    check(row&&canonicalId(row.scheduleId)&&Number.isSafeInteger(row.revision)&&row.revision>0)
    const {key,invalidated,rightsUntil,scheduleId,revision}=row
    check(key.actorId===actorId&&canonicalId(key.draftId)&&validTime(key.receivedAt)&&key.receivedAt<=Date.now()&&
      key.brandVersion.trim()&&withinRights(rightsUntil,Date.now())&&
      same(target,{...key.target,lead:{...key.target.lead,version:key.target.lead.version+1}}))
    pins.push(invalidated)
    requireActive(...pins)
    return {key,source,review:null,rightsUntil,scheduleId,revision,order:row.order,clientMail:row.clientMail}
  }
  check(job&&matchesIntake(job,target)&&job.status==='done'&&job.result_id===job.draft_id&&job.lease_until===null)
  const review=await reader.salesResult(dealId)
  check(review.state==='recorded'&&review.decision==='recommend'&&!review.unconfirmed.length&&
    review.revision===target.lead.version&&review.receivedAt!==null&&validTime(review.receivedAt)&&
    validTime(review.recordedAt)&&review.recordedAt<=review.receivedAt&&review.receivedAt<=Date.now()&&
    withinRights(review.rightsUntil,Date.now())&&review.brandVersion.trim())
  const key:Key={actorId,target,draftId:job.draft_id,receivedAt:review.receivedAt,brandVersion:review.brandVersion}
  return {key,source,review,rightsUntil:review.rightsUntil,attempt:job.attempts}
}

async function history(db:Session['db'],file:Evidence,saved?:Pick<ScheduledContact,'order'|'clientMail'>){
  const {key:{actorId,target:{lead,dealId},receivedAt},approved:a,attempt,arrival,reply,manual,linkId}=file
  const clientMail=saved?.clientMail
  const now=Date.now()
  check(file.permission==='allowed'&&Number.isSafeInteger(file.version)&&file.version>0&&
    same(a,file.recorded)&&canonicalId(a.recipientId)&&Array.isArray(a.attachments)&&a.attachments.length===0)
  // The current talk transport is text only. An order-specific factory
  // authorization is separate from a customer's sales consent.
  if(a.party==='factory'){
    check(clientMail===undefined&&a.purpose==='order'&&a.language==='zh'&&canonicalId(a.orderId))
    const order=await db.from('factory_purchase_orders')
      .select('id,deal_id,factory_id,status,agreement_revision:snapshot->>agreement_revision,spec_revision:snapshot->>spec_revision')
      .eq('id',a.orderId).eq('deal_id',dealId).maybeSingle()
    check(!order.error&&order.data?.id===a.orderId&&order.data.deal_id===dealId&&
      order.data.status==='ordered'&&order.data.factory_id===a.recipientId)
    if(saved){
      const pin=saved.order
      check(pin&&canonicalId(pin.agreementRevision)&&canonicalId(pin.specRevision)&&
        pin.agreementRevision===order.data.agreement_revision&&pin.specRevision===order.data.spec_revision&&
        pin.factoryId===a.recipientId&&pin.orderId===a.orderId&&pin.attributionVersion===file.version&&
        same(pin.attempt,attempt)&&pin.linkId===linkId&&
        (attempt?canonicalId(pin.handoffSource??''):pin.handoffSource===null&&linkId!==null))
      // A factory link can be reused for another order. After scheduling,
      // a public message alone must not count as this order's reply. Keep
      // the match edition and the private post ID from bindFactoryLinkMatch
      // inside both reads, never in the case projection.
      if(reply)check(Number.isSafeInteger(file.replyRevision)&&(file.replyRevision??0)>0&&
        (reply.channel!=='link'||canonicalId(reply.postId??'')))
    }
  }else{
    check(!saved?.order&&a.party==='client'&&a.purpose==='growth'&&a.language==='ja'&&a.recipientId===lead.contactId)
    if(saved){
      if(!attempt)check(clientMail===undefined)
      else{
        check(clientMail&&clientMail.attributionVersion===file.version&&same(clientMail.attempt,attempt)&&
          (clientMail.handoffSource===null||canonicalId(clientMail.handoffSource)))
        if(reply)check(Number.isSafeInteger(file.replyRevision)&&(file.replyRevision??0)>0)
      }
    }
  }
  const receipts=await talkStatus(db,dealId)
  check(receipts)
  const latest=receipts.find(r=>r.party===a.party&&r.factoryId===(a.party==='factory'?a.recipientId:null))
  let submission:TalkReceipt['state']|null=null
  let factorySource:string|null=null
  let acceptedAt:number|null=null,link:'created'|'expired'|'cancelled'|null=null
  let linkFrom=0,expiresAt=0
  if(linkId!==null){
    check(a.party==='factory'&&canonicalId(linkId))
    const {data:r,error}=await db.from('talk_links').select('id,deal_id,factory_id,created_at,created_by,expires_at,status')
      .eq('deal_id',dealId).eq('id',linkId).maybeSingle()
    check(!error&&r?.id===linkId&&r.deal_id===dealId&&r.factory_id===a.recipientId&&r.created_by===actorId&&
      instant(r.created_at)>=receivedAt&&instant(r.created_at)<=now&&instant(r.expires_at)>instant(r.created_at)&&
      (r.status==='active'||r.status==='cancelled'))
    linkFrom=instant(r.created_at)
    expiresAt=instant(r.expires_at)
    link=r.status==='cancelled'?'cancelled':expiresAt<=now?'expired':'created'
  }
  if(attempt!==null){
    check(canonicalId(attempt.id)&&Number.isSafeInteger(attempt.revision)&&attempt.revision>0&&
      latest&&latest.revision>=attempt.revision&&
      instant(latest.at)>=receivedAt&&instant(latest.at)<=now)
    // #9 writes the accepted outgoing message and receipt at the same
    // instant. Read both through the staff login and the exact FK. This
    // establishes the sender, never a provider result or a matched reply.
    const fields=`id,deal_id,revision,party,factory_id,status,created_at,created_by,finished_at,communication_id,handoff_source,
        outgoing:deal_communications!communication_id(id,deal_id,author_user_id,author_role,channel,occurred_at)`
    // Read the current company and contact through the receipt's own deal FK.
    // The contact can be reassigned without changing the ID kept on the deal.
    const clientFields=`${fields},customer:deals!deal_id(id,client_id,contact_id,sales_user_id,archived_at,person:client_contacts!contact_id(id,client_id))` as const
    const table=db.from('phase1_talk_receipts')
    const {data:r,error}=a.party==='client'?
      await table.select(clientFields).eq('deal_id',dealId).eq('id',attempt.id).maybeSingle():
      await table.select(fields).eq('deal_id',dealId).eq('id',attempt.id).maybeSingle()
    check(!error&&r?.id===attempt.id&&r.deal_id===dealId&&r.created_by===actorId&&r.revision===attempt.revision&&
      (!saved?.order||r.handoff_source===saved.order.handoffSource)&&
      r.communication_id===attempt.communication_id&&r.party===a.party&&r.factory_id===latest.factoryId&&
      instant(r.created_at)>=receivedAt&&
      (r.status==='attempting'?r.finished_at===null:instant(r.finished_at)>=instant(r.created_at)&&instant(r.finished_at)<=now))
    if(clientMail)check(r.handoff_source===clientMail.handoffSource)
    if(a.party==='client')check('customer' in r&&same(r.customer,{
      id:dealId,client_id:lead.clientId,contact_id:lead.contactId,sales_user_id:actorId,archived_at:null,
      person:{id:lead.contactId,client_id:lead.clientId},
    }))
    // talk_status returns only the newest receipt for this destination.
    // Another accepted email cannot replace the exact attributed message.
    // Keep a later unresolved attempt on hold, including during a reread.
    if(latest.revision===r.revision)check(r.status===latest.state&&instant(r.created_at)===instant(latest.at))
    else check(r.status==='accepted'&&latest.state==='accepted'&&instant(r.finished_at)<=instant(latest.at))
    submission=r.status
    if(r.status==='accepted'){
      check(canonicalId(r.communication_id)&&manual?.id!==r.communication_id&&
        same(r.outgoing,{id:r.communication_id,deal_id:dealId,author_user_id:actorId,
          author_role:'staff',channel:'email',occurred_at:r.finished_at}))
      // #9 links a task only by explicit choice. A null source leaves the
      // independently attributed order and receipt above as the sole evidence.
      // Never substitute another task, a client proposal or the latest notice.
      if(a.party==='factory'&&r.handoff_source!==null){
        check(canonicalId(r.handoff_source))
        const read=await db.rpc('phase1_handoff_details',{p_deal_id:dealId,p_audience:'staff',p_before:null})
        const details=!read.error&&readHandoffDetails(read.data,'staff')
        check(details&&!details.readonly&&details.summary.criteriaClient===lead.clientId)
        // Closed tasks outside the last 20 cannot be confirmed. A factory
        // task has no internal owner; created_by and the case verify the sender.
        const rows=[...details.tasks,...details.recent].filter(t=>t.id===r.handoff_source)
        check(rows.length===1&&rows[0].party==='factory'&&rows[0].ownerId===null&&
          rows[0].subject==='order'&&rows[0].subjectId===a.orderId)
        factorySource=r.handoff_source
      }
      acceptedAt=instant(r.finished_at)
    }else check(r.communication_id===null&&r.outgoing===null)
  }else check(!latest||(instant(latest.at)<receivedAt&&latest.state==='accepted'))
  if(arrival!==null){
    const {request,result}=arrival
    check(attempt&&acceptedAt!==null&&canonicalId(request.id)&&request.receipt_id===attempt.id&&
      reference(request.provider_id)&&request.provider_id.length<=200&&result.provider_id===request.provider_id&&
      reference(result.resultRef)&&['delivered','undelivered'].includes(result.state)&&
      validTime(result.at)&&result.at>=acceptedAt&&result.at<=now)
  }
  if(reply!==null)check(reply.matchedBy===actorId&&reply.id!==manual?.id&&reply.id!==attempt?.communication_id)
  for(const item of [manual,reply]){
    if(item===null)continue
    check(canonicalId(item.id))
    const {data:r,error}=await db.from('deal_communications')
      .select('id,deal_id,author_user_id,author_role,channel,occurred_at,updated_at,delivery:phase1_talk_receipts!communication_id(id)')
      .eq('deal_id',dealId).eq('id',item.id).maybeSingle()
    check(!error&&r?.id===item.id&&r.deal_id===dealId&&r.updated_at===item.updatedAt&&
      instant(r.occurred_at)>=receivedAt&&instant(r.occurred_at)<=now&&instant(r.updated_at)<=now&&
      (r.delivery===null||Array.isArray(r.delivery)&&r.delivery.length===0))
    if(item===manual)check(r.author_user_id===actorId&&(r.author_role==='staff'||r.author_role===a.party)&&
      ['phone','meeting','wechat','email'].includes(r.channel))
    else{
      check(reply&&item===reply&&r.author_user_id===null&&r.author_role===a.party&&r.channel===reply.channel)
      if(reply.channel==='email'){
        const {inbound}=reply
        check(attempt&&acceptedAt!==null&&reply.receipt_id===attempt.id&&instant(r.occurred_at)>=acceptedAt&&
          canonicalId(inbound.id)&&reference(inbound.email_id))
        const {data:mail,error}=await db.from('inbound_mails')
          .select('id,email_id,deal_id,party,communication_id,received_at')
          .eq('deal_id',dealId).eq('party',a.party).eq('communication_id',item.id).maybeSingle()
        check(!error&&mail?.id===inbound.id&&mail.email_id===inbound.email_id&&mail.deal_id===dealId&&
          mail.party===a.party&&mail.communication_id===item.id&&
          instant(mail.received_at)>=acceptedAt&&instant(mail.received_at)<=now)
      }else check(reply.channel==='link'&&a.party==='factory'&&link==='created'&&linkId!==null&&reply.linkId===linkId&&
        instant(r.occurred_at)>=linkFrom&&instant(r.occurred_at)<expiresAt)
    }
  }
  return {expiresAt,latestRevision:latest?.revision,factorySource,record:{link,submission,arrival:arrival?.result.state??null,
    reply:reply?'matched':null,manual:manual?'recorded':null}} as const
}

// Only server-read CRM editions may constrain this lookup. Never accept
// an actor, draft, recipient, receipt or consent flag from a case command.
export type CommunicationEdition=Readonly<{leadVersion:number;evidenceVersion:number}>

export type CommunicationGuard=Readonly<{current:()=>boolean;reread:()=>Promise<boolean>}>
type Handoff=NonNullable<Awaited<ReturnType<typeof scope>>['review']>
type Observation={
  handoff:Handoff;retain?:(guard:CommunicationGuard)=>void
  // A follow-up may only refer to the very same draft. Keep the edition
  // inside the server's version check, never in the visible history.
  follow?:{key:Key;pin:(guard:CommunicationGuard,edition:string)=>void}
}
export type RecordedObservation={
  // Null means the owner verified a handoff, but no saved schedule.
  // This must select the current review, never a previous follow.
  scheduleId:string|null;handoffId:string;retain:(guard:CommunicationGuard)=>void
}

export function createCommunicationInbox(reader:CommunicationReader|null=null,identify=staffForLeads,
  saved?:SavedContactReader){
  const hold={...restrictions,state:'hold',history:null,next:'担当・利用許可・連絡記録を再確認'} as const
  async function review(dealId:string,expected?:CommunicationEdition,observe?:Observation|RecordedObservation){
    const receipt=observe&&'scheduleId' in observe?observe:undefined
    const scheduled=!!receipt&&receipt.scheduleId!==null
    if(typeof window!=='undefined'||!reader||!canonicalId(dealId)||scheduled&&!saved)return hold
    try{
      const source=reader,original=reader.original
      const first=await identify()
      check(first&&canonicalId(first.actor))
      const actor=first.actor
      // The schedule route is read-only. Never use it as an unsent
      // concession, a current draft or an instruction to the case inbox.
      const grants:AbortSignal[]=[]
      const activeDraft=observe&&'handoff' in observe?observe:undefined
      const readScope=()=>scope(source,actor,dealId,activeDraft||receipt&&!scheduled?undefined:saved,grants,scheduled)
      const start=structuredClone(await readScope())
      if(expected)check(start.source.version===expected.leadVersion&&
        start.source.evidenceVersion===expected.evidenceVersion)
      if(receipt)check(start.key.draftId===receipt.handoffId&&
        (scheduled?!start.review&&start.scheduleId===receipt.scheduleId:!!start.review))
      if(activeDraft)check(same(activeDraft.handoff,start.review))
      if(activeDraft?.follow)check(same(activeDraft.follow.key,start.key))
      const file=await reader.original(structuredClone(start.key))
      check(file&&same(file.key,start.key))
      const {invalidated}=file
      requireActive(invalidated)
      const version=stableRecord(file)
      const savedMatch=start.review===null?start:undefined
      const initial=await history(first.db,file,savedMatch)
      const login=async()=>{
        const session=await identify()
        check(session?.actor===actor)
        return session
      }
      const operations=await createOperationsInbox({},login).next(dealId)
      // A deliberate pause for human review may retain the history. A
      // changed assignment or a failed session read must hide it instead.
      check(operations.status!=='hold'||operations.reason==='stopped')
      const current=initial.record
      // The outer case inbox rechecks operations after computing its sales
      // candidate. Keep the independent records live through that last read.
      const pins=[{row:file,signal:invalidated}]
      let valid=true
      const active=()=>valid&&source.original===original&&grants.every(signal=>!signal.aborted)&&
        pins.every(({row,signal})=>row.invalidated===signal&&!signal.aborted&&
        stableRecord(row)===version)&&withinRights(start.rightsUntil,Date.now())&&
        (current.link!=='created'||initial.expiresAt>Date.now())
      async function reread(){
        try{
          check(active())
          // A retained read can run after a change of owner or consent.
          // Reopen the exact assignment before accessing the private source.
          await login()
          check(same(start,await readScope())&&active())
          const latest=await source.original(structuredClone(start.key))
          check(latest&&stableRecord(latest)===version)
          const signal=latest.invalidated
          requireActive(signal)
          pins.push({row:latest,signal})
          const final=await history((await login()).db,latest,savedMatch)
          check(same(initial,final)&&same(start,await readScope()))
          await login()
          check(active())
          return true
        }catch{valid=false;return false}
      }
      check(await reread())
      observe?.retain?.({current:active,reread})
      if(operations.status!=='hold'&&Object.values(current).every(value=>value===null))
        activeDraft?.follow?.pin({current:active,reread},version)
      check(active())
      const stopped=current.submission==='attempting'||current.submission==='unknown'||current.submission==='rejected'||
        current.arrival==='undelivered'||current.submission==='accepted'&&!current.arrival||
        current.link==='expired'||current.link==='cancelled'
      if(stopped)return {...hold,history:current,next:noResend} as const
      return {...restrictions,state:operations.status==='hold'?'hold':'review',history:current,
        next:operations.next?.action??(operations.status==='hold'?hold.next:'案件の連絡履歴を確認')} as const
    }catch{return hold}
  }
  async function guidance(dealId:string,handoff:Handoff,retain?:Observation['retain']){
    const result=await review(dealId,undefined,{handoff,retain})
    const {history}=result
    if(!history)return null
    const {submission,arrival,reply,manual,link}=history
    const facts=['社内引取済み']
    if(link)facts.push(({created:'リンク作成済み',expired:'リンク期限切れ',cancelled:'リンク取消済み'})[link])
    if(submission)facts.push(({attempting:'受付処理中',accepted:'送信受付済み',rejected:'受付拒否',unknown:'受付結果不明'})[submission])
    facts.push(arrival==='delivered'?'到達確認済み':arrival==='undelivered'?'未達':'送信・到達は未確認')
    if(manual)facts.push('手動記録あり')
    if(reply)facts.push('返信照合済み')
    const action=resendStop(result)??(reply?'案件の返信を確認してください':'案件の連絡記録を確認してください')
    return {note:facts.join('。'),action}
  }
  return {review,guidance}
}

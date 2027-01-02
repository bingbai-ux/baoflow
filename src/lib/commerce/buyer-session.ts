// Private server composition. The host lends its existing dedicated #9
// connection, already tied to this login. There is no DB URL, role change,
// principal setter, retry or request-supplied SQL in either purchase path.
import type { ClientScope } from '../contracts/work'
import { sameBuyer, stableStamp } from './checkout'
import { pinInitialCheckout } from './checkout-binding'
import { bindOwnerCheckout, checkoutBuyerSql } from './checkout-originals'
import { createCheckoutPublications, type InitialCheckoutSources } from './checkout-publications'
import { createConfirmedReorderReader, type ConfirmedReorderQuery, type ConfirmedReorderResolver,
  type ConfirmedReorderSources } from './confirmed-reorders'
import type { CheckoutSession } from './customer-checkout'
import type { BuyerDemandSources } from './purchase-comparison'
import { isRecord, requestNumber } from './draft'
import type { IssuedReceipt } from './history'
import { initialConfirmationSql, type InitialPublicationAuthority } from './checkout-issuer'
import { portalConfirmationSql } from './portal-issuer'
import { createOwnerPortalAction, createPortalOwnerSource, portalBuyerSql, portalOrderSql,
  type PortalPublicationRecords, type PortalPublications } from './portal-originals'

type Sql=Parameters<Parameters<PortalPublications['ownerDb']>[1]>[0]
type PortalClient=Awaited<ReturnType<Parameters<typeof createOwnerPortalAction>[0]>>
type InitialRecords=Omit<InitialCheckoutSources,'ownerDb'|'now'|'custody'|'recovery'>
type Identity=ClientScope & {profileVersion:string;backend:number;started:string}
type Appointment=NonNullable<Awaited<ReturnType<ConfirmedReorderResolver>>>
// The server lends this buyer's login only for the consented appointment.
// Neither a staff login nor a completed order establishes that consent.
export type BuyerReorderResolver=(query:ConfirmedReorderQuery)=>Promise<Readonly<Omit<Appointment,'source'>&{
  source:Pick<ConfirmedReorderSources,'selfOrder'|'readIssued'|'agreedLine'>;consent:AbortSignal
}>|null>

// begin opens READ COMMITTED with the verified application principal.
// Hold the login and all issuer locks through the actual end of commit.
// Invalidate on withdrawal, even a temporary one. A rolled back or missing
// COMMIT acknowledgement must reject. discard retires an uncertain lease.
export interface BuyerConnection extends Sql {
  readonly invalidated:AbortSignal
  now():number
  begin():Promise<void>
  commit():Promise<void>
  // Initial writes only. After any wait, call verify synchronously once
  // immediately before COMMIT. Never submit if it throws. Keep the login
  // and all publication locks through completion, including a lost reply.
  commitInitial?(verify:()=>void):Promise<void>
  rollback():Promise<void>
  discard():void
}

// The buyer is never taken from a query parameter or from the SQL role.
// Compare the profile version and the physical transaction at both ends.
export const buyerSessionSql=`select p.id as "actorId",p.client_id as "clientId",p.role::text as role,
  p.xmin::text as "profileVersion",pg_backend_pid() as backend,transaction_timestamp()::text as started
  from public.profiles p where p.id=auth.uid() and p.role='client'
  and p.client_id=public.my_client_id() and current_setting('transaction_isolation')='read committed' limit 2`

// #9 has already locked this case and buyer profile. Lock the matching
// company last, on the same connection. No company or contact data leaves.
export const initialBuyerLockSql=`select p.id as "actorId",c.id as "clientId",
  p.xmin::text as "profileVersion",c.xmin::text as "companyVersion"
  from public.profiles p join public.clients c on c.id=p.client_id
  where p.id=auth.uid() and p.role='client' and c.id=public.my_client_id()
    and p.id=$1 and c.id=$2 for share of c`

// The #9 command is retained after the target leaves quoting. The purchase
// command itself locks and requires a quoting target, so never invoke it for
// this read. Only the private host can read the issued part, never the draft.
export const issuedReceiptSql=`select c.actor as "actorId",s.client_id as "clientId",c.deal_id as "sourceId",
    t.id as "dealId",c.id as "requestId",c.result#>>'{issued,status}' as status,c.result#>>'{issued,proof}' as proof
  from bao_spec.commands c
  join public.profiles p on p.id=c.actor and p.role='client'
  join public.deals s on s.id=c.deal_id and s.client_id=p.client_id
  join public.deals t on t.id=$4 and t.client_id=s.client_id and t.id<>s.id
  join public.factory_purchase_orders o on o.deal_id=s.id and o.status='ordered' and o.id=$5
  join public.order_agreements a on a.deal_id=s.id and a.status='agreed' and a.id=$6
  where c.action='purchase_confirmation' and s.id=$1 and p.client_id=$2 and p.id=$3
    and p.id=auth.uid() and p.client_id=public.my_client_id() and public.fulfillment_scope(o.id)='client'
    and s.archived_at is null and t.archived_at is null and s.simple_status='delivered'
    and t.simple_status in ('quoting','delivered') and current_setting('transaction_isolation')='read committed'
    and a.snapshot->>'settlement'='portal' and a.snapshot->>'revision'=$7 and o.snapshot->>'agreement_revision'=$7
    and o.snapshot->>'variant_id'=$8 and o.snapshot->>'spec_revision'=$9 and o.source_quote_id=$10
    and jsonb_array_length(a.snapshot->'lines')=1 and a.snapshot#>>'{lines,0,quote_id}'=o.source_quote_id::text
    and a.snapshot#>>'{lines,0,quantity}'=o.quantity::text
    and a.snapshot#>>'{lines,0,quantity_unit}'=o.snapshot->>'quantity_unit'
    and a.snapshot#>>'{lines,0,price_revision}'<>''
    and c.payload->>'edition'~'^[a-f0-9]{64}$'
    and c.payload-'draft'=jsonb_build_object('actorId',p.id,'clientId',s.client_id,'sourceId',s.id,
      'dealId',t.id,'orderId',o.id,'agreementId',a.id,'edition',c.payload->>'edition')
    and c.id::text=c.result#>>'{issued,requestId}'
    and bao_spec.purchase_pair_matches(c.payload->'draft',c.result->'issued',p.id,s.client_id,s.id,t.id,
      o.snapshot->>'spec_revision',a.snapshot#>>'{lines,0,price_revision}',o.snapshot->>'quantity_unit')
    and ((c.result#>>'{issued,status}'='cancelled' and c.result->>'cancelledAt' is not null)
      or (c.result#>>'{issued,status}'='accepted' and not (c.result ? 'cancelledAt')
        and not exists(select from bao_spec.commands w where w.action='withdraw_purchase_inspection'
          and w.payload->>'orderId'=o.id::text)))
  limit 2`

// Bind the original subject, not a new destination or a current sales quote.
// The issuer must invalidate on any change (including a brief withdrawal)
// and keep the publication current through the end of the buyer transaction.
type ReceiptPublication=Readonly<{subject:PortalPublicationRecords['destination']['subject'];invalidated:AbortSignal}>

function check(ok:unknown):asserts ok{if(!ok)throw Error('ログイン中の本人と会社を再確認してください')}
const busy=new WeakSet<BuyerConnection>(),retired=new WeakSet<BuyerConnection>()

export function createBuyerTransactions(db:CheckoutSession,connection:BuyerConnection){
  const signal=connection.invalidated
  let current:Sql|undefined,bound:ClientScope|undefined,last=-Infinity
  const live=()=>!retired.has(connection)&&signal instanceof AbortSignal&&connection.invalidated===signal&&!signal.aborted
  const owns=(sql:Sql)=>!!current&&sql===current&&live()
  const now=()=>{
    const time=connection.now()
    check(Number.isSafeInteger(time)&&time>=last)
    return last=time
  }
  const ownerDb=async<T>(owner:ClientScope,run:(sql:Sql)=>Promise<T>,validate:()=>void,confirmed?:()=>void)=>{
    confirmed?.()
    check(typeof window==='undefined'&&live()&&!busy.has(connection)&&owner.role==='client'&&
      requestNumber(owner.actorId)&&requestNumber(owner.clientId)&&(!bound||sameBuyer(bound,owner)))
    const buyer=Object.freeze({...owner})
    const login=async()=>{
      const {data,error}=await db.auth.getUser()
      check(live()&&!error&&data.user?.id===buyer.actorId&&sameBuyer(buyer,owner))
      confirmed?.()
    }
    const identity=async()=>{
      const {rows}=await connection.query<Identity>(buyerSessionSql)
      const row=rows[0]
      check(live()&&rows.length===1&&sameBuyer(buyer,row)&&typeof row.profileVersion==='string'&&
        /^\d+$/.test(row.profileVersion)&&Number.isSafeInteger(row.backend)&&row.backend>0&&
        typeof row.started==='string'&&row.started.length)
      return stableStamp([row])
    }
    busy.add(connection)
    let stage:'idle'|'begin'|'open'|'commit'='idle'
    try{
      await login()
      stage='begin'
      await connection.begin()
      stage='open'
      const first=await identity()
      const initialCommit=connection.commitInitial
      bound=buyer
      let origin:string|undefined,initial=false,inFlight=false,failed=false,orderRead=false
      let slot:string|undefined
      let changed:{text:string;params:unknown[];snapshot:string}|undefined
      const sql:Sql={async query<T>(text:string,values?:unknown[]){
        try{
          check(owns(sql)&&!failed&&!inFlight&&Array.isArray(values))
          inFlight=true
          const params=structuredClone(values)
          const [id,target,action,edition]=params
          // Confirmed history may read only the approval then its order,
          // once each. The common buyer and case checks below still apply.
          if(confirmed){
            confirmed()
            check(!orderRead&&text===(origin?portalOrderSql:portalBuyerSql))
            orderRead=!!origin
          }
          if(text===initialConfirmationSql){
            check(initial&&origin&&params.length===4&&isRecord(id,['issuerId','inspectionEdition','actorId','clientId','dealId'])&&
              id.actorId===buyer.actorId&&id.clientId===buyer.clientId&&id.dealId===origin)
            const identity=stableStamp([id])
            const [,,expected,next]=params
            const read=target==='read',lookup=target==='receipt'
            check((!slot||slot===identity)&&(
              read&&expected===null&&next===null||lookup&&!slot&&!!expected&&next===null||
              !changed&&slot===identity&&!!next&&typeof initialCommit==='function'&&
                (target==='save'&&expected===null||target==='cancel'&&!!expected)))
            const result=await connection.query<T>(text,params)
            check(owns(sql))
            if(read)slot=identity
            else if(!lookup)changed={text,params:[id,'read',null,null],snapshot:stableStamp(result.rows)}
            inFlight=false
            return result
          }
          check(requestNumber(id)&&(!origin||id===origin))
          if(text===portalConfirmationSql){
            check(!initial&&origin===id&&params.length===6&&requestNumber(target)&&target!==id&&
              (action==='read'||!changed&&(action==='save'||action==='cancel')&&
              typeof edition==='string'&&/^[a-f0-9]{64}$/.test(edition)))
          }else{
            check(params.length===3&&target===buyer.clientId&&action===buyer.actorId&&
              (text===checkoutBuyerSql||text===portalBuyerSql||text===portalOrderSql&&origin===id)&&
              (!origin||initial===(text===checkoutBuyerSql)))
            origin=id
            initial=text===checkoutBuyerSql
          }
          const reply=await connection.query<T>(text,params)
          check(owns(sql))
          confirmed?.()
          if(text===portalConfirmationSql&&action!=='read'){
            changed={text,params:[id,target,'read',edition,null,null],snapshot:stableStamp(reply.rows)}
          }
          inFlight=false
          return reply
        }catch(error){failed=true;throw error}
      }}
      current=sql
      const result=await run(sql)
      current=undefined
      check(!failed&&!inFlight&&origin&&(!confirmed||orderRead))
      await login()
      // Read the stored pair again under the same #9 lock, including a
      // cancellation. Initial and delivered editions have separate keys.
      if(changed){
        const {rows}=await connection.query(changed.text,changed.params)
        check(stableStamp(rows)===changed.snapshot)
      }
      check(first===await identity())
      let checked=false
      const verify=()=>{
        check(!checked&&stage==='open'&&live()&&sameBuyer(buyer,owner))
        confirmed?.()
        validate()
        check(live()&&sameBuyer(buyer,owner))
        checked=true
        stage='commit'
      }
      if(changed?.text===initialConfirmationSql){
        check(initialCommit&&connection.commitInitial===initialCommit)
        await initialCommit.call(connection,verify)
        stage='commit'
        check(checked)
      }else{
        verify()
        await connection.commit()
      }
      check(live())
      return result
    }catch(error){
      current=undefined
      if(stage==='open'){
        try{await connection.rollback();stage='idle'}catch{stage='begin'}
      }
      // COMMIT may already have taken effect. Never retry or roll it back.
      if(stage!=='idle'){
        retired.add(connection)
        connection.discard()
      }
      throw error
    }finally{busy.delete(connection)}
  }
  return {ownerDb,now,owns}
}

// Providers keep their own typed operations private. They may use this
// lease only while owns(sql) is true. Never give them a raw query runner.
export function bindBuyerSession(db:PortalClient,connection:BuyerConnection){
  const tx=createBuyerTransactions(db,connection)
  const login=connection.invalidated
  return {
    owns:tx.owns,
    // This returns an issuer for the server, not a customer or staff action.
    // Keep its query outside the SQL handle exposed to order providers.
    issuedReceipt(publication:ReceiptPublication|null):ConfirmedReorderSources['readIssued']|null{
      try{
        if(typeof window!=='undefined'||!publication||!(publication.invalidated instanceof AbortSignal)||
          publication.invalidated.aborted||login.aborted||connection.invalidated!==login||retired.has(connection))return null
        const {invalidated}=publication,subject=structuredClone(publication.subject)
        const {assignment,orderId,agreementId,agreementRevision,variantId,specRevision,quoteId}=subject
        const {actorId,clientId,sourceId,dealId}=assignment
        const params=[sourceId,clientId,actorId,dealId,orderId,agreementId,agreementRevision,variantId,specRevision,quoteId]
        if(sourceId===dealId||![sourceId,clientId,actorId,dealId,orderId,agreementId,variantId,quoteId].every(requestNumber)||
          ![agreementRevision,specRevision].every(value=>typeof value==='string'&&value.trim()&&value===value.trim()))return null
        const stamp=stableStamp([subject]),signal=AbortSignal.any([login,invalidated])
        const current=()=>check(!signal.aborted&&publication.invalidated===invalidated&&
          connection.invalidated===login&&stableStamp([publication.subject])===stamp)
        return async(owner,from,to)=>{
          try{
            current()
            check(sameBuyer(owner,{role:'client',actorId,clientId})&&from===sourceId&&to===dealId)
            const row=await tx.ownerDb(owner,async sql=>{
              current()
              const {rows}=await sql.query<Omit<typeof assignment,'dealId'>&Pick<typeof subject,'agreementId'|'agreementRevision'>>(
                portalBuyerSql,[sourceId,clientId,actorId])
              const approval=rows[0]
              check(tx.owns(sql)&&rows.length===1&&approval.actorId===actorId&&approval.clientId===clientId&&
                approval.sourceId===sourceId&&approval.agreementId===agreementId&&approval.agreementRevision===agreementRevision)
              current()
              const issued=await connection.query<IssuedReceipt>(issuedReceiptSql,[...params])
              const record=issued.rows[0]
              check(tx.owns(sql)&&issued.rows.length===1&&isRecord(record,['actorId','clientId','sourceId','dealId','requestId','status','proof'])&&
                record.actorId===actorId&&record.clientId===clientId&&record.sourceId===sourceId&&record.dealId===dealId&&
                requestNumber(record.requestId)&&(record.status==='accepted'||record.status==='cancelled')&&
                typeof record.proof==='string'&&/^[a-f0-9]{64}$/.test(record.proof))
              return Object.freeze({...record})
            },current)
            current()
            return {record:{count:1,rows:[row]},invalidated:signal}
          }catch{return null}
        }
      }catch{return null}
    },
    // Give the desks only the existing pair reader. No supplied ownerDb,
    // purchase command or buyer connection crosses this boundary.
    confirmedReorder(resolve:BuyerReorderResolver|null){
      return createConfirmedReorderReader(resolve&&(async query=>{
        if(login.aborted||connection.invalidated!==login||retired.has(connection))return null
        const grant=await resolve(query)
        if(!grant)return null
        const {subject,buyer,repeat,source,consent,invalidated}=grant
        if(!(consent instanceof AbortSignal)||!(invalidated instanceof AbortSignal))return null
        const {selfOrder,readIssued,agreedLine}=source
        const stamp=stableStamp([subject,buyer,repeat])
        const signal=AbortSignal.any([login,consent,invalidated])
        const current=()=>check(!signal.aborted&&grant.consent===consent&&grant.invalidated===invalidated&&
          grant.source===source&&source.selfOrder===selfOrder&&source.readIssued===readIssued&&source.agreedLine===agreedLine&&
          stamp===stableStamp([grant.subject,grant.buyer,grant.repeat]))
        current()
        const records:ConfirmedReorderSources={
          async ownerDb(owner,run,validate){
            const result=await tx.ownerDb(owner,run,validate,current)
            current()
            return result
          },
          selfOrder(...args){current();return selfOrder.apply(source,args)},
          readIssued(...args){current();return readIssued.apply(source,args)},
          agreedLine(...args){current();return agreedLine.apply(source,args)},
        }
        return {subject,buyer,repeat,source:records,invalidated:signal}
      }))
    },
    // One displayed checkout per server binding. The displayed identity
    // can only narrow the signed-in buyer, never select an account. Only
    // the host supplies the records and the independent issuing authority.
    initial(dealId:string,displayedActor:string,displayedCompany:string,records:InitialRecords,
      authority:InitialPublicationAuthority|null,demand?:BuyerDemandSources){
      const ownerDb:PortalPublications['ownerDb']=(owner,run,validate)=>{
        check(owner.actorId===displayedActor&&owner.clientId===displayedCompany)
        return tx.ownerDb(owner,run,validate)
      }
      const host=authority?pinInitialCheckout(records,authority,{now:tx.now,ownerDb,
        async ownerEdition(sql,owner){
          check(tx.owns(sql)&&typeof connection.commitInitial==='function')
          const {rows}=await connection.query<Pick<Identity,'actorId'|'clientId'|'profileVersion'> &
            {companyVersion:string}>(initialBuyerLockSql,[owner.actorId,owner.clientId])
          const row=rows[0]
          check(tx.owns(sql)&&rows.length===1&&row.actorId===owner.actorId&&row.clientId===owner.clientId&&
            [row.profileVersion,row.companyVersion].every(v=>typeof v==='string'&&/^\d+$/.test(v)))
          return stableStamp([row.profileVersion,row.companyVersion])
        },
      }):createCheckoutPublications({...records,now:tx.now,ownerDb,custody:undefined,recovery:undefined,
        // Still check the login, company, current case and publication.
        // A stored review without today's proof owner cannot show a price.
        async purchase(sql,owner,id){
          const page=await records.purchase(sql,owner,id)
          if(!page)return null
          return {...page,rows:page.rows.map(row=>{
            check(row.review===null||stableStamp([row.review.assignment])===stableStamp([row.assignment]))
            return {...row,review:null}
          })}
        },
      })
      return bindOwnerCheckout(db,dealId,host,demand)
    },
    checkout(dealId:string,sources:Omit<InitialCheckoutSources,'ownerDb'|'now'>|null,demand?:BuyerDemandSources){
      return bindOwnerCheckout(db,dealId,sources?createCheckoutPublications({...sources,...tx}):null,demand)
    },
    reorder(sources:Pick<PortalPublications,'current'>|null){
      return createOwnerPortalAction(async()=>db,sources?createPortalOwnerSource({...sources,...tx}):null)
    },
  }
}

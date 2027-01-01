// Private server composition. The host lends its existing dedicated #9
// connection, already tied to this login. There is no DB URL, role change,
// principal setter, retry or request-supplied SQL in either purchase path.
import type { ClientScope } from '../contracts/work'
import { sameBuyer, stableStamp } from './checkout'
import { pinInitialCheckout } from './checkout-binding'
import { bindOwnerCheckout, checkoutBuyerSql } from './checkout-originals'
import { createCheckoutPublications, type InitialCheckoutSources } from './checkout-publications'
import type { CheckoutSession } from './customer-checkout'
import type { BuyerDemandSources } from './purchase-comparison'
import { isRecord, requestNumber } from './draft'
import { initialConfirmationSql, type InitialPublicationAuthority } from './checkout-issuer'
import { portalConfirmationSql } from './portal-issuer'
import { createOwnerPortalAction, createPortalOwnerSource, portalBuyerSql, portalOrderSql,
  type PortalPublications } from './portal-originals'

type Sql=Parameters<Parameters<PortalPublications['ownerDb']>[1]>[0]
type PortalClient=Awaited<ReturnType<Parameters<typeof createOwnerPortalAction>[0]>>
type InitialRecords=Omit<InitialCheckoutSources,'ownerDb'|'now'|'custody'|'recovery'>
type Identity=ClientScope & {profileVersion:string;backend:number;started:string}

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
  const ownerDb:PortalPublications['ownerDb']=async(owner,run,validate)=>{
    check(typeof window==='undefined'&&live()&&!busy.has(connection)&&owner.role==='client'&&
      requestNumber(owner.actorId)&&requestNumber(owner.clientId)&&(!bound||sameBuyer(bound,owner)))
    const buyer=Object.freeze({...owner})
    const login=async()=>{
      const {data,error}=await db.auth.getUser()
      check(live()&&!error&&data.user?.id===buyer.actorId&&sameBuyer(buyer,owner))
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
      let origin:string|undefined,initial=false,inFlight=false,failed=false
      let slot:string|undefined
      let changed:{text:string;params:unknown[];snapshot:string}|undefined
      const sql:Sql={async query<T>(text:string,values?:unknown[]){
        try{
          check(owns(sql)&&!failed&&!inFlight&&Array.isArray(values))
          inFlight=true
          const params=structuredClone(values)
          const [id,target,action,edition]=params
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
      check(!failed&&!inFlight&&origin)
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
  return {
    owns:tx.owns,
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
      }):createCheckoutPublications({...records,now:tx.now,ownerDb,custody:undefined,recovery:undefined})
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

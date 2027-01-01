// Opt-in exercise only. The owner component resolves the authenticated
// administrator, current invoice and recorded receipts itself. No webhook,
// keys or real provider connections are configured here.
import {lstatSync,readFileSync,writeFileSync,unlinkSync} from 'node:fs'
import {issuerPath} from './hq-portal-issuer.mjs'
import {SettlementCheck as OwnerCheck} from '../src/lib/finance/settlement-check.tsx'
import {CollectionObservations} from '../src/lib/finance/collections.ts'
import {stableSnapshot} from '../src/lib/finance/check.ts'
import {paidAttempt,reported} from '../src/lib/finance/exercise.ts'
import {bindCollectionBank} from '../src/lib/finance/issued-collections.ts'
import {depositExample,incomeExample} from './hq-deposit.mjs'

const path=()=>issuerPath()+'-collections'
function sample(){
  const file=path(),stat=lstatSync(file)
  if(!stat.isFile()||stat.nlink!==1||stat.uid!==process.getuid?.()||(stat.mode&0o077)||stat.size>100000)
    throw Error('Private invoice sample required')
  return readFileSync(file,'utf8')
}

export async function withCollectionScreen({key,request,report},inspect){
  if(report.packet_id!==key.invoiceId||report.amount_jpy!==request.expectedJpy||
    report.status!=='confirmed'||request.order.dealId!==key.dealId||request.method!=='checkout')
    throw Error('Expected one assigned synthetic invoice')
  const endpoint={companyId:key.companyId,connectionId:'checkout',approvalRevision:1,merchantId:'demo'}
  const grant={...endpoint,approved:true,fromMs:request.openedMs-1,untilMs:request.expiresMs+86400000}
  const file=path()
  for(const status of ['missing','withdrawn','mismatch','booked','current']){
    // The separate checkout example has a fee. Its bank record is not
    // calculated from these events or used to populate their amounts.
    const corrected=status==='current'
    const attempt=corrected?request:{...request,requestId:'trial-credit-'+key.invoiceId}
    const events=[]
    const history=(corrected?[[0,0],[200,50],[250,75]]:[[0,0]]).map(([refundJpy,disputedJpy],i)=>{
      const revision=i+1
      const fact=paidAttempt(attempt,corrected?{version:revision,refundJpy,disputedJpy,
        bankNetJpy:attempt.expectedJpy-refundJpy-disputedJpy}:
        {providerId:'trial-checkout-'+key.invoiceId,merchantFeeJpy:42,bankNetJpy:5531})
      const event={eventId:reported(fact).eventId,fact}
      events.push(event)
      return {revision,entries:[{request:attempt,checkout:{...endpoint,providerId:fact.providerId,latest:fact,events:[event]}}]}
    })
    const original={key,revision:history.length,requestIds:[attempt.requestId],history}
    const deliveries=[events.at(-1).eventId,...events.map(e=>e.eventId)]
    const receipts=events.map(event=>({...endpoint,invoiceId:key.invoiceId,...event}))
    const input=JSON.stringify({status,original,grant,deliveries,receipts,report:{id:report.id,paid_on:report.paid_on}})
    writeFileSync(file,input,{flag:'wx',mode:0o600})
    try{await inspect(status)}finally{
      if(sample()!==input)throw Error('The isolated payment history changed')
      unlinkSync(file)
    }
  }
}

// The simulated verifier can resolve only exact local deliveries. Real
// transport verification and approval remain with the external owner.
function exercise(){
  const guard=new AbortController(),{signal:invalidated}=guard
  let body,fixture
  const current=()=>{
    if(!body||sample()!==body)guard.abort()
    return !invalidated.aborted
  }
  const same=(a,b)=>stableSnapshot(a)===stableSnapshot(b)
  const provider={
    nowMs:Date.now,
    async payments(key,asOf){
      body=sample()
      fixture=JSON.parse(body)
      const {original,status}=fixture
      if(!same(key,original.key)||status==='missing')return null
      const observations=new CollectionObservations(original.history[0].entries[0].request.order)
      return {key,asOf,revision:original.revision,requestIds:original.requestIds,observations,invalidated,
        history:original.history.map(row=>({revision:row.revision,
          entries:row.entries.map(({request,checkout})=>({request,checkout}))}))}
    },
    async approval(id){
      return current()&&id===fixture.grant.connectionId?{value:fixture.grant,invalidated}:null
    },
    async inbox(key,id){
      return current()&&same(key,fixture.original.key)&&id===fixture.grant.connectionId?
        {deliveries:fixture.deliveries,invalidated}:null
    },
    async verify(grant,delivery){
      if(!current()||!same(grant,fixture.grant))return null
      const matched=fixture.receipts.filter(e=>e.eventId===delivery)
      return matched.length===1?matched[0]:null
    },
  }
  const bank={async statements(key,asOf){
    if(!current())return null
    const {status,original,report}=JSON.parse(sample())
    if(!same(key,original.key))return null
    const {actorId,companyId,agreementId,clientId,dealId,seq,...invoiceKey}=key
    const ref={agreementId,clientId,dealId,seq}
    if(status==='current'){
      // Independently specified adjustment history. The case has no
      // matching accounting record, so no amount may be shown as banked.
      const [requestId]=original.requestIds
      const providerId='TEST-'+requestId
      const history=[[0,0,5573],[200,50,5323],[250,75,5248]].map(([refundJpy,disputedJpy,bankNetJpy],i)=>{
        const revision=i+1
        const fact={...ref,method:'checkout',providerId,requestId,version:revision,currency:'JPY',paidJpy:5573,
          capturedMs:Date.parse(report.paid_on+'T00:00:00+09:00')+10,refundJpy,disputedJpy,merchantFeeJpy:0,bankNetJpy}
        return {revision,entries:[{requestId,match:{statementId:'trial-settlement-'+invoiceKey.invoiceId,
          reportId:report.id,reviewer:{role:'admin',actorId:'trial-reviewer'},fact}}]}
      })
      return {key,asOf,revision:3,invalidated,account:null,history}
    }
    const scope={ref,actorId,companyId,invoiceKey,asOf}
    const closedThrough=new Date(Date.parse(asOf.slice(0,7)+'-01')-86400000).toISOString().slice(0,10)
    const statement=depositExample(scope,true)
    const {ledger,closing}=incomeExample(scope,{officeId:'exercise-office',fundingId:'trial-funding',closedThrough},report,true)
    if(status==='withdrawn')statement.invalidated=AbortSignal.abort()
    if(status==='mismatch')statement.credits[0].statementId='another-payout'
    const records=bindCollectionBank({
      bank:{credits:async()=>current()?statement:null},
      accounting:{journals:async()=>current()?ledger:null},
      closing,
    })
    const issued=await records.statements(key,asOf)
    return issued&&current()?{...issued,invalidated:AbortSignal.any([issued.invalidated,invalidated])}:null
  }}
  return {provider,bank}
}

export async function SettlementCheck({db,dealId}){
  return OwnerCheck({db,dealId,owners:exercise()})
}

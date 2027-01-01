// Opt-in exercise only. The owner component resolves the authenticated
// administrator, current invoice and recorded receipts itself. No webhook,
// keys or real provider connections are configured here.
import {existsSync,lstatSync,readFileSync,writeFileSync,unlinkSync} from 'node:fs'
import {issuerPath} from './hq-portal-issuer.mjs'
import {SettlementCheck as OwnerCheck} from '../src/lib/finance/settlement-check.tsx'
import {CollectionObservations} from '../src/lib/finance/collections.ts'
import {stableSnapshot} from '../src/lib/finance/check.ts'
import {paidAttempt,reported} from '../src/lib/finance/exercise.ts'
import {todayInJapan} from '../src/lib/process/stages.ts'
import {depositExample,incomeExample} from './hq-deposit.mjs'

// Select the reader without opening any invoice before the assignment
// check. Only one private publication may be active for this exercise.
const path=unposted=>issuerPath()+(unposted?'-collections-unposted':'-collections')
function sample(unposted){
  if(existsSync(path(!unposted)))throw Error('Ambiguous invoice examples')
  const file=path(unposted),stat=lstatSync(file)
  if(!stat.isFile()||stat.nlink!==1||stat.uid!==process.getuid?.()||(stat.mode&0o077)||stat.size>100000)
    throw Error('Private invoice sample required')
  return readFileSync(file,'utf8')
}

// Issue the independent bank and accounting examples once, before a
// request. A later read cannot restamp them with its own day or invoice.
async function publish(key,asOf,report,requestId,status){
  const {actorId,companyId,agreementId,clientId,dealId,seq,...invoiceKey}=key
  const ref={agreementId,clientId,dealId,seq}
  if(status==='current'){
    // There is no approved journal for this history.
    const providerId='TEST-'+requestId
    const history=[[0,0,5573],[200,50,5323],[250,75,5248]].map(([refundJpy,disputedJpy,bankNetJpy],i)=>{
      const revision=i+1
      const fact={...ref,method:'checkout',providerId,requestId,version:revision,currency:'JPY',paidJpy:5573,
        capturedMs:Date.parse(report.paid_on+'T00:00:00+09:00')+10,refundJpy,disputedJpy,merchantFeeJpy:0,bankNetJpy}
      return {revision,entries:[{requestId,match:{statementId:'trial-settlement-'+invoiceKey.invoiceId,
        reportId:report.id,reviewer:{role:'admin',actorId:'trial-reviewer'},fact}}]}
    })
    return {statements:{key,asOf,revision:3,account:null,history,invalidated:false}}
  }
  const scope={ref,actorId,companyId,invoiceKey,asOf}
  const closedThrough=new Date(Date.parse(asOf.slice(0,7)+'-01')-86400000).toISOString().slice(0,10)
  const statement=depositExample(scope,true)
  const {ledger,closing}=incomeExample(scope,{officeId:'exercise-office',fundingId:'trial-funding',closedThrough},report,true)
  if(status==='withdrawn')statement.invalidated=AbortSignal.abort()
  if(status==='mismatch')statement.credits[0].statementId='another-payout'
  // Only the withdrawal state travels with each publication. The server
  // also monitors the lifetime of the whole private sample.
  const snapshot=row=>({...row,invalidated:row.invalidated.aborted})
  return {credits:snapshot(statement),journals:snapshot(ledger),approvals:snapshot(await closing.approvals()),
    periods:snapshot(await closing.periods()),corrections:snapshot(await closing.corrections())}
}

export async function withCollectionScreen({key,request,report},inspect){
  if(report.packet_id!==key.invoiceId||report.amount_jpy!==request.expectedJpy||
    report.status!=='confirmed'||request.order.dealId!==key.dealId||request.method!=='checkout')
    throw Error('Expected one assigned synthetic invoice')
  const endpoint={companyId:key.companyId,connectionId:'checkout',approvalRevision:1,merchantId:'demo'}
  const grant={...endpoint,approved:true,fromMs:request.openedMs-1,untilMs:request.expiresMs+86400000}
  const asOf=todayInJapan()
  for(const status of ['missing','withdrawn','mismatch','booked','current']){
    // The separate checkout example has a fee. Its bank record is not
    // calculated from these events or used to populate their amounts.
    const corrected=status==='current'
    const attempt=corrected?request:{...request,requestId:'trial-credit-'+key.invoiceId}
    const file=path(corrected)
    const records=await publish(key,asOf,report,attempt.requestId,status)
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
    const input=JSON.stringify({status,asOf,original,grant,deliveries,receipts,records})
    if(existsSync(path(!corrected)))throw Error('Ambiguous invoice examples')
    writeFileSync(file,input,{flag:'wx',mode:0o600})
    try{await inspect(status)}finally{
      if(sample(corrected)!==input)throw Error('The isolated payment history changed')
      unlinkSync(file)
    }
  }
}

// The simulated verifier can resolve only exact local deliveries. Real
// transport verification and approval remain with the external owner.
function exercise(){
  const unposted=existsSync(path(true))
  const guard=new AbortController(),{signal:invalidated}=guard
  let body,fixture
  const current=()=>{
    if(!body||sample(unposted)!==body)guard.abort()
    return !invalidated.aborted
  }
  const same=(a,b)=>stableSnapshot(a)===stableSnapshot(b)
  const provider={
    nowMs:Date.now,
    async payments(key,asOf){
      body=sample(unposted)
      fixture=JSON.parse(body)
      const {original,status}=fixture
      if(!same(key,original.key)||asOf!==fixture.asOf||(status==='current')!==unposted||
        !['withdrawn','mismatch','booked','current'].includes(status))return null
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
  const read=name=>async(key,asOf)=>{
    if(!current())return null
    const row=fixture.records?.[name]
    if(!row||typeof row.invalidated!=='boolean'||row.asOf!==asOf||!same(key,row.key))return null
    return {...row,invalidated:row.invalidated?AbortSignal.abort():invalidated}
  }
  if(unposted)return {provider,bank:{statements:read('statements')}}
  return {provider,bank:{credits:read('credits')},accounting:{journals:read('journals')},
    closing:{approvals:read('approvals'),periods:read('periods'),corrections:read('corrections')}}
}

export async function SettlementCheck({db,dealId}){
  return OwnerCheck({db,dealId,owners:exercise()})
}

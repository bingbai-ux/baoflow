// Opt-in exercise only. The owner component resolves the authenticated
// administrator, current invoice and recorded receipts itself. No webhook,
// keys or real provider connections are configured here.
import {lstatSync,readFileSync,writeFileSync,unlinkSync} from 'node:fs'
import {issuerPath} from './hq-portal-issuer.mjs'
import {SettlementCheck as OwnerCheck} from '../src/lib/finance/settlement-check.tsx'
import {CollectionObservations} from '../src/lib/finance/collections.ts'
import {stableSnapshot} from '../src/lib/finance/check.ts'
import {paidAttempt,confirmed,reported} from '../src/lib/finance/exercise.ts'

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
  const events=[]
  const history=[[0,0],[200,50],[250,75]].map(([refundJpy,disputedJpy],i)=>{
    const revision=i+1
    const fact=paidAttempt(request,{version:revision,refundJpy,disputedJpy,
      bankNetJpy:request.expectedJpy-refundJpy-disputedJpy})
    const event={eventId:reported(fact).eventId,fact}
    events.push(event)
    return {revision,entries:[{request,bank:{...confirmed(fact),reportId:report.id},
      checkout:{...endpoint,providerId:fact.providerId,latest:fact,events:[event]}}]}
  })
  const original={key,revision:3,requestIds:[request.requestId],account:null,history}
  const grant={...endpoint,approved:true,fromMs:request.openedMs-1,untilMs:request.expiresMs+86400000}
  const deliveries=[events[2].eventId,...events.map(e=>e.eventId)]
  const receipts=events.map(event=>({...endpoint,invoiceId:key.invoiceId,...event}))
  const file=path()
  for(const status of ['missing','withdrawn','current']){
    const input=JSON.stringify({status,original,grant,deliveries,receipts})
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
  // Two different ports fed by the same isolated example. No authenticated
  // statement or ledger entry is inferred from a simulated bank match.
  const bank={async statements(key,asOf){
    if(!current())return null
    const {status,original}=JSON.parse(sample())
    if(!same(key,original.key))return null
    const controller=new AbortController()
    if(status==='withdrawn')controller.abort()
    return {key,asOf,revision:original.revision,invalidated:controller.signal,account:null,
      history:original.history.map(row=>({revision:row.revision,entries:row.entries.map(({request,bank})=>({
        requestId:request.requestId,match:bank,
      }))}))}
  }}
  return {provider,bank}
}

export async function SettlementCheck({db,dealId}){
  return OwnerCheck({db,dealId,owners:exercise()})
}

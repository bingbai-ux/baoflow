import { CollectionObservations, mockSources, prepareCollection, type CollectionReader, type CollectionRevision } from '../../src/lib/finance/collections'
import { confirmed, exerciseRecords, paidAttempt, reported } from '../../src/lib/finance/exercise'
import { buyer, exerciseNow, order100 as order, sales } from './standard-cup'

export const settlementExamples={
  normal:'着金待ちから再照合',dispute:'異議申し立て',reversed:'返金',overpaid:'過入金',
  short:'前受金の不足',multiple:'複数の保留',error:'読取エラー',
}
type Example=keyof typeof settlementExamples
const openedMs=Date.parse(exerciseNow)
const reviewer={role:'admin',actorId:'exercise-reviewer'} as const
const {clientId,dealId,agreementId,seq}=order
const assignment={clientId,dealId,agreementId,seq,actorId:reviewer.actorId,revision:1}

function record(example:Example,revision:number):CollectionRevision{
  if(example==='normal'||example==='error'){
    const phase=revision===1?'pending':revision===2?'mismatch':'settled'
    return {revision,...exerciseRecords(order,buyer,phase,openedMs,42)}
  }
  const bank=example==='overpaid'||example==='short'||example==='multiple'
  const request=prepareCollection(buyer,order,order,[],mockSources(),{
    method:bank?'bank':'checkout',requestId:'DEMO-ADV',openedMs,expiresMs:openedMs+3600000,
  })
  // The third revision no longer mentions any exception. There is no resolution record.
  const multiple=example==='multiple' && revision<3
  const paidJpy=example==='short'?1000:example==='overpaid'||multiple?1500:request.expectedJpy
  const disputedJpy=example==='dispute'||multiple?200:0
  const refundJpy=example==='reversed'||multiple?400:0
  const merchantFeeJpy=bank?0:42
  const bankNetJpy=paidJpy-refundJpy-disputedJpy-merchantFeeJpy-(multiple&&revision===1?1:0)
  const paid=paidAttempt(request,{paidJpy,disputedJpy,refundJpy,merchantFeeJpy,bankNetJpy,version:revision})
  const sources=bank?mockSources([],[],[confirmed(paid)]):mockSources([reported(paid)],[paid],[confirmed(paid)])
  return {revision,requests:[request],sources}
}

// Each exercise has an independent, fixed order history. Changing the reviewer
// or opening an existing revision again never initializes a new order.
export function settlementReader(example:Example,delay=0,restricted?:string):CollectionReader {
  const records=[1,2,3].map(revision=>record(example,revision))
  let reads=0
  return {
    access:()=>({actor:restricted==='denied'?sales:reviewer,
      assignment:restricted==='unassigned'||(restricted==='revoked'&&reads>1)?null:assignment}),
    observations:new CollectionObservations(order),
    history:()=>records.slice(0,reads),
    async read(){
      reads=Math.min(reads+1,records.length)
      const revision=reads
      if(revision>1 && delay)await new Promise(resolve=>setTimeout(resolve,delay))
      if(example==='error' && revision===2)throw Error('合成例の読取失敗')
      return records[revision-1]
    },
  }
}

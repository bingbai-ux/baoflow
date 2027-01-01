import assert from 'node:assert/strict'
import test from 'node:test'
import {createClient} from '@supabase/supabase-js'
import {createCaseOutcome,type CaseOutcomeReader} from '../src/lib/growth/case-outcome'
import {director,facts,id} from './fixtures/growth'
import {buyer,lead,order100,paperCup,priceBook,sales} from './fixtures/standard-cup'

const period={from:'2027-01-01',through:'2027-01-31'}
const {dealId,agreementId,seq}=facts.ref
function example(){
  const target={lead,dealId,requestId:id(62),evidenceVersion:1}
  const order={...order100,source:'record' as const}
  const sale={...facts,order,link:{...facts.link,referral_check:null,term_revision:null},allocations:[],
    referralReview:undefined,referralAuthority:undefined,bookedJpy:2433,returnedNetJpy:100}
  const item={outcome:sale,target,recipient:null,contracts:null,expenses:null,
    purchase:{buyer,product:{sku:paperCup.sku,specRevision:paperCup.specRevision},ref:facts.ref,from:null}}
  const assigned=new AbortController(),current=new AbortController()
  const history={acquisition:facts.ref,cases:[item],invalidated:current.signal}
  const line={quote_id:priceBook.tiers[0].quoteId,price_revision:priceBook.priceRevision,
    quantity:100,quantity_unit:'個',unit_jpy:25.33,net_jpy:2533}
  const bill={id:agreementId,seq,deal_id:dealId,revision:id(66),lines:[line],subtotal:2533,tax:254,total:2787}
  const statement={directorId:director.actorId,ownerId:sales.actorId,ref:{...facts.ref},period:{...period},
    invoiceRevision:id(66),revision:3,operationRevision:22,invalidated:assigned.signal,
    lines:[{...line,bookedJpy:2433 as number|null,costJpy:1800 as number|null,returnedNetJpy:100}]}
  const costs={kind:'reconcile',complete:'yes',actual:'1710',additional:'110',storage:'20',evidence:'private'}
  const entries=Array.from({length:22},(_,i)=>{
    const revision=22-i
    const minutes=revision===1?90:revision===2?5:revision===21?30:null
    const kind=revision===22?'reconcile':minutes===null?'reply':'work'
    return {revision,id:id(200+revision),kind,day:revision===22?'2027-01-08':'2027-01-06',minutes,
      prior:revision===21?1:null,replaced:revision===1?21:null,
      fields:kind==='reconcile'?costs:{kind},evidence:'private'}
  })
  const ledger={revision:22,day:'2027-02-02',firstDay:'2027-01-04',minutes:35 as number|null,
    readOnly:false,legacy:false,complete:true,costs}
  const control={role:'admin',actor:director.actorId,owner:sales.actorId as string,permission:'allowed',revision:3,
    channel:'assisted',atEnd:()=>{},pages:[] as (number|null)[],logins:0}
  // Only the installed query builder runs. Both the director's and the
  // sales owner's source responses are local synthetic projections.
  const db=createClient('https://example.invalid','synthetic',{accessToken:async()=>null,global:{async fetch(input,init){
    const url=new URL(String(input))
    if(url.pathname.endsWith('/profiles')){
      assert.equal(url.searchParams.get('id'),'eq.'+control.actor)
      return Response.json({role:control.role})
    }
    if(url.pathname.endsWith('/order_agreements')){
      assert.equal(url.searchParams.get('deal_id'),'eq.'+dealId)
      assert.equal(url.searchParams.get('status'),'eq.agreed')
      assert.doesNotMatch(url.searchParams.get('select')!,/bank|token|email|\*|\bsnapshot(,|$)/)
      return Response.json([bill])
    }
    assert.equal(url.pathname,'/rest/v1/rpc/phase1_operation_case')
    const {p_deal,p_before}=JSON.parse(String(init?.body))
    assert.equal(p_deal,dealId)
    control.pages.push(p_before)
    return Response.json({...ledger,history:entries.filter(row=>p_before===null||row.revision<p_before).slice(0,20)})
  }}})
  const service:CaseOutcomeReader={
    async statement(){return statement},
    async revision(){return control.revision},
    async ownerDb(owner){return owner===control.owner?{async query<T>(sql:string,args:(string|number)[]){
      if(sql.includes('as "intakeOn"')){
        assert.deepEqual(args.slice(0,4),[sales.actorId,'sales',target.requestId,dealId])
        return {rows:[{owner,permission:control.permission,intakeOwner:owner,intakeOn:'2027-01-04',
          evidenceVersion:1,recordedAt:'2027-01-04T00:00:00Z',agreed:true,agreementId,seq,wonOn:facts.wonOn} as T]}
      }
      assert.deepEqual(args.slice(0,2),[dealId,sales.actorId])
      if(sql.includes('select l.source,ld.channel'))return {rows:[{source:'referral',channel:control.channel} as T]}
      return {rows:[{lead,requestId:target.requestId,evidenceVersion:1} as T]}
    }}:null},
    async history(){return history},
    async agreement(){return {...order100,source:'record'}},
  }
  const read=createCaseOutcome(service,async()=>{
    if(++control.logins===2)control.atEnd()
    return {actor:control.actor,db}
  })
  return {run:(range=period)=>read(dealId,range),statement,sale,history,control,current,assigned,entries,bill,ledger}
}

test('管理者本人の同じ案件・期間。返品済み売上と訂正済み実働を一度だけ照合し、内訳を再控除しない',async()=>{
  const d=example()
  const prior=JSON.stringify([d.statement,d.history,d.entries,d.bill])
  const result=await d.run()
  assert.deepEqual(result,{status:'read',period,state:'recognized',orderedGrossJpy:2787,returnedNetJpy:100,
    bookedJpy:2433,grossProfitJpy:633,acquired:'referral',channel:'assisted',minutes:35,humanSeconds:null,
    actualJpy:1710,includedAdditionalJpy:110,includedStorageJpy:20,canContact:false,canOrder:false,
    canPay:false,proposalJpy:null,next:null})
  assert.deepEqual(d.control.pages,[null,3,null])
  assert.deepEqual(await d.run(),result)
  assert.equal(JSON.stringify([d.statement,d.history,d.entries,d.bill]),prior)
  assert.doesNotMatch(JSON.stringify(result),/private|10000000-|20000000-/)
})

test('期間外の実働、未計測の経費、原価、計上、経路をゼロや失注にしない',async()=>{
  const d=example()
  d.control.channel='self'
  d.statement.period.through='2027-01-05'
  const out=await d.run(d.statement.period)
  assert.equal(out.status,'partial')
  assert.deepEqual([out.channel,out.minutes,out.actualJpy,out.includedAdditionalJpy],['unknown',null,null,null])
  d.statement.period.through=period.through
  Object.assign(d.ledger.costs,{additional:null})
  Object.assign(d.sale,{costJpy:null})
  d.statement.lines[0].costJpy=null
  const some=await d.run()
  assert.equal(some.status,'partial')
  assert.deepEqual([some.minutes,some.bookedJpy,some.grossProfitJpy,some.includedAdditionalJpy],[35,2433,null,null])
  Object.assign(d.sale,{state:'open',bookedJpy:null})
  d.statement.lines[0].bookedJpy=null
  const waiting=await d.run()
  assert.equal(waiting.status,'partial')
  assert.deepEqual([waiting.state,waiting.bookedJpy,waiting.grossProfitJpy],['open',null,null])
})

test('2明細の計上を別々に確認。確認済みの追加費用0円と作業取消後の未計測を区別',async()=>{
  const d=example()
  const left={...d.bill.lines[0],quantity:50,unit_jpy:30,net_jpy:1500}
  const right={...left,quote_id:id(90),price_revision:id(91),unit_jpy:20.66,net_jpy:1033}
  d.bill.lines=[left,right]
  d.statement.lines=[{...left,bookedJpy:1400,costJpy:900,returnedNetJpy:100},
    {...right,bookedJpy:1033,costJpy:900,returnedNetJpy:0}]
  Object.assign(d.ledger.costs,{additional:'0',storage:'0'})
  const both=await d.run()
  assert.equal(both.status,'read')
  assert.deepEqual([both.bookedJpy,both.grossProfitJpy,both.includedAdditionalJpy],[2433,633,0])
  d.statement.lines.reverse()
  assert.equal((await d.run()).status,'hold')
  d.statement.lines.reverse()
  d.entries[1].minutes=0
  Object.assign(d.entries.at(-2)!,{kind:'reply',fields:{kind:'reply'},minutes:null})
  d.ledger.minutes=null
  d.ledger.complete=false
  const corrected=await d.run()
  assert.equal(corrected.status,'partial')
  assert.deepEqual([corrected.minutes,corrected.actualJpy,corrected.includedAdditionalJpy],[null,null,null])
})

test('別人、権限移管、旧版、同額で別明細、重複、訂正や欠落を検出したら結果を渡さない',async()=>{
  const changes:Record<string,(d:ReturnType<typeof example>)=>void>={
    sales:d=>d.control.role='sales',transfer:d=>d.control.owner=id(80),stop:d=>d.control.permission='stopped',
    actor:d=>d.control.atEnd=()=>{d.control.actor=id(81)},role:d=>d.control.atEnd=()=>{d.control.role='sales'},
    director:d=>d.statement.directorId=id(77),company:d=>d.statement.ref.clientId=id(76),
    period:d=>d.statement.period.through='2027-01-29',version:d=>d.statement.invoiceRevision=id(78),
    day:d=>d.statement.period.through='2027-02-30',quote:d=>d.bill.lines[0].quote_id=id(90),
    quantity:d=>d.bill.lines[0].quantity=101,duplicate:d=>d.statement.lines.push({...d.statement.lines[0]}),
    returned:d=>d.statement.lines[0].returnedNetJpy=200,missing:d=>d.entries.pop(),
    correction:d=>d.entries.at(-1)!.replaced=null,work:d=>d.ledger.minutes=125,
    sameAmount:d=>d.control.atEnd=()=>{d.bill.lines[0].price_revision=id(79)},
    ledger:d=>d.control.atEnd=()=>{d.ledger.revision++},history:d=>d.history.cases.push(d.history.cases[0]),
    stale:d=>d.control.atEnd=()=>{d.control.revision++},withdrawn:d=>d.control.atEnd=()=>d.current.abort(),
    restored:d=>d.control.atEnd=()=>d.assigned.abort(),
  }
  for(const [name,change] of Object.entries(changes)){
    const d=example()
    change(d)
    const result=await d.run()
    assert.equal(result.status,'hold',name)
    assert.ok(!('bookedJpy' in result)&&!('minutes' in result),name)
  }
})

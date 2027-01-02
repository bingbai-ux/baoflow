import assert from 'node:assert/strict'
import {test} from 'node:test'
import {readCupFactoryFit,type ReadCupFactoryEvidence} from '../src/lib/product/quality-quote'
import {cupReplyExample} from './fixtures/product-reply'
import {buyer,paperCup,priceBook,sales} from './fixtures/standard-cup'

const id=(n:number)=>'30000000-0000-4000-8000-'+String(n).padStart(12,'0')
const {dealId,productId,variantId,reply,line,selected}=cupReplyExample
const {quoteId,factoryId}=selected
const {specRevision,specification}=paperCup
const key={dealId,productId,variantId,quoteId,factoryId,specRevision,
  companyId:buyer.clientId,priceRevision:priceBook.priceRevision,quantity:100}
const target={key,unit:'個' as const,invitationId:id(1),confirmationId:id(2),confirmationRevision:id(3),
  factoryReview:5,siteReview:4}
const certificate={status:'verified' as const,revision:2,issuedOn:'2020-01-01',validThrough:'2099-12-31'}
const auditRef={id:id(4),revision:2,sha256:'a'.repeat(64)}
type Assessment=NonNullable<Awaited<ReturnType<ReadCupFactoryEvidence>>>[number]
// An independently retained assessment. Never copy the current lookup into it.
const dossier:Assessment={target,audit:{...certificate,...auditRef,fit:'confirmed'},
  equipment:{...certificate,audit:auditRef,id:id(5),equipmentId:id(6),sha256:'b'.repeat(64)},
  correction:{outcome:'closed',audit:auditRef,id:id(7),revision:1,sha256:'c'.repeat(64),issuedOn:'2020-03-01',status:'verified'}}

function fixture(){
  const quantities=[100,200]
  const answer={...line,supply_terms:{...line.supply_terms,valid_until:'2099-12-31'}}
  const quote={...reply,status:'drafting',source_type:'rfq_response',factory_unit_price_usd:line.unit_price_usd,
    line:answer,invitation:target.invitationId}
  const user={id:sales.actorId,role:'sales'}
  const deal={id:dealId,sales_user_id:String(user.id),client_id:buyer.clientId,archived_at:null}
  const variant={id:variantId,product_id:productId,spec_revision:specRevision,quantity_unit:'個',
    requested_quantities:quantities,specification}
  const state={latestId:id(2),revision:id(3),current:true,stale:false,items:[{variant_id:variantId,
    spec_revision:specRevision,quantity_unit:'個',quantities,specification,diagram:cupReplyExample.master.diagram}]}
  const marks={all:{decision:'cleared',revision:4},cup:{decision:'approved',revision:5,
    through:'2099-12-31',capacity:1200,unit:'個'}}
  const query=(value:unknown)=>({select(){return this},eq(){return this},count:1,error:null,get data(){return [value]}})
  const rows={profiles:user,deals:deal,deal_quotes:quote,deal_product_variants:variant}
  const db={
    auth:{getUser:async()=>({data:{user},error:null})},
    from:(table:keyof typeof rows)=>query(rows[table]),
    rpc:(name:string)=>{
      if(name==='phase1_confirmation_state')return {data:state,error:null}
      if(name==='phase1_factory_choices')return query({id:quote.factory_id,marks})
      throw Error('unexpected query')
    },
  } as unknown as Parameters<typeof readCupFactoryFit>[0]
  const check=(read?:ReadCupFactoryEvidence)=>readCupFactoryFit(db,{id:dealId,quote:quoteId},read)
  return {check,quote,deal,marks}
}

test('見積時の担当・数量・工場回答・評価版と独立した監査・設備・是正完了が一致した場合だけ比較可',async()=>{
  const {check,quote,deal,marks}=fixture()
  let reads=0
  const read:ReadCupFactoryEvidence=async subject=>{
    reads++
    assert.deepEqual(subject,{actorId:sales.actorId,target})
    return [dossier]
  }
  assert.deepEqual(await check(read),{state:'matched',quoteId,priceRevision:key.priceRevision,unit:'個',quantity:100,
    priceComparison:true,manufacture:false,purchase:false,publish:false})
  assert.equal(reads,2)
  const original=async()=>[dossier]
  quote.quantity=quote.line.quantity=200
  assert.equal((await check(original)).priceComparison,false)
  quote.quantity=quote.line.quantity=100
  quote.factory_id=id(9)
  assert.equal((await check(original)).priceComparison,false)
  quote.factory_id=factoryId
  marks.cup.revision++
  assert.equal((await check(original)).priceComparison,false)
  marks.cup.revision--
  deal.sales_user_id=id(10)
  assert.equal((await check(read)).priceComparison,false)
  assert.equal(reads,2)
})

test('資料不足・期限切れ・是正未了・全体停止と照会中の評価変更を区別する',async()=>{
  const {check,marks}=fixture()
  const stopped=(reason:string)=>({state:'held',reason,priceComparison:false,manufacture:false,purchase:false,publish:false})
  assert.deepEqual(await check(),stopped('unknown'))
  assert.deepEqual(await check(async()=>[{...dossier,correction:null}]),stopped('unknown'))
  assert.deepEqual(await check(async()=>[{...dossier,correction:'open'}]),stopped('correction'))
  assert.deepEqual(await check(async()=>[{...dossier,equipment:{...dossier.equipment,validThrough:'2020-02-01'}}]),stopped('expired'))
  assert.deepEqual(await check(async()=>[{...dossier,audit:{...dossier.audit,status:'revoked'}}]),stopped('revoked'))
  marks.all.decision='hold'
  assert.deepEqual(await check(async()=>[dossier]),stopped('suspended'))
  marks.all.decision='cleared'
  assert.deepEqual(await check(async()=>{marks.cup.revision++;return [dossier]}),stopped('changed'))
})

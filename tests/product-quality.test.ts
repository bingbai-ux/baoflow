import assert from 'node:assert/strict'
import test from 'node:test'
import type { SupabaseClient } from '@supabase/supabase-js'
import { readPurchaseQuality, type CupQualitySource, type ReadQualityOriginals } from '../src/lib/product/quality'
import { readCupFactoryFit } from '../src/lib/product/quality-quote'
import { cupReplyExample } from './fixtures/product-reply'
import { paperCup } from './fixtures/standard-cup'

const uid=(n:number)=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0')
const id=uid(1),order=uid(2),factory=uid(3),client=uid(4),actor=uid(5),lot=uid(6)
const variant=uid(7),spec=uid(8),agreement=uid(9),quote=uid(10),rejected=uid(11),approved=uid(12)
const key={id,order}
const purchase={dealId:id,orderId:order,factoryId:factory,quoteId:quote,agreementRevision:agreement,
  variantId:variant,specRevision:spec,unit:'個' as const,quantity:100}

function fixture(affected=100,three=false){
  const version=three?1:2
  const target={purchase:{...purchase},lot:{id:lot,quantity:100,submissionId:approved,version}}
  const finding={submissionId:rejected,version:1,quantity:affected,scope:'all' as const,affected}
  const document={id:uid(13),revision:1,sha256:'a'.repeat(64)}
  const correction={kind:'correction' as const,...document,status:'verified' as const,issuedOn:'2026-01-01',
    target,finding,quantity:affected}
  const retest={...correction,kind:'reinspection' as const,id:uid(14),sha256:'b'.repeat(64),issuedOn:'2026-01-02',
    correction:document,approval:{submissionId:approved,version:2,quantity:100}}
  const originals:ReadQualityOriginals=async()=>[correction,retest]
  const po={id:order,deal_id:id,factory_id:factory,quantity:100,units:100,unit:'個',variant,revision:spec,
    agreement,source_quote_id:quote,kind:'cup',status:'ordered',inspection:false,sample:false}
  const qc={approved_quantity:100,
    submissions:[{id:approved,order_id:order,version,quantity:100},{id:rejected,order_id:order,version:1,quantity:affected}],
    reviews:[{order_id:order,submission_id:approved,decision:'approved',rejection_scope:'all'},
      {order_id:order,submission_id:rejected,decision:'rejected',rejection_scope:'all'}]}
  // Three consignments with a customer defect only, or two with an
  // additional factory QC rejection and an outstanding second delivery.
  if(three){qc.submissions.pop();qc.reviews.pop()}
  const rows=(three?[20,30,40]:[20,30]).map(n=>{
    const quantity=three?(n===40?20:40):50
    const defective=three?(n===20?1:0):3
    const checks=[
      {id:uid(n+2),accepted:quantity-defective,defective,resolves:null,received_on:'2026-01-04'},
      {id:uid(n+3),accepted:defective,defective:0,resolves:uid(n+2),received_on:'2026-01-05'},
    ].slice(0,n===20?2:1)
    return {id:uid(n),deal_id:id,client_id:client,order_id:order,factory_id:factory,unit:'個',quantity,
      load:{lot_id:lot},releases:[{id:uid(n+1),revision:1,submission_id:approved}],checks,
      receipts:checks.map(c=>({id:c.id,quantity:c.accepted,received_on:c.received_on}))}
  })
  const plans=rows.map(({id,quantity,checks,releases})=>({
    id,lot_id:lot,quantity,clearance_id:releases[0].id,revision:1,accepted:checks.reduce((n,c)=>n+c.accepted,0),
    inspections:checks.map(c=>({accepted:c.accepted,defective:c.defective,received_on:c.received_on,
      evidence:'private',recheck:c.resolves!==null})),
    open:checks.length===2||!checks[0].defective?[]:[{...checks[0],evidence:'private'}],
  }))
  const queue={actor:'staff',order:{id:order,deal_id:id,quantity:100,unit:'個',spec_revision:spec,
    qc_current:true,qc_version:version,submission_id:approved,approved:100,production:true,inspection_required:false,
    food:null,plans,lots:[{id:lot,physical_check:'private',remaining:0,quantity:100}]}}
  const profile={id:actor,role:'sales'}
  const deal={id,sales_user_id:actor,client_id:client,archived_at:null}
  const tables:Record<string,unknown[]>={profiles:[profile],deals:[deal],factory_purchase_orders:[po],
    fulfillment_lots:[{id:lot,order_id:order,deal_id:id,unit:'個',quantity:100,submission_id:approved}],
    shipment_plans:rows,
    phase1_factory_choices:[{id:factory,marks:{cup:{decision:'approved',revision:1,through:'2099-01-01',capacity:100,unit:'個'}}}]}
  function query(name:string){
    const data=structuredClone(tables[name])
    return {data,count:data.length,error:null,select(){return this},eq(){return this},order(){return this},returns(){return this}}
  }
  const confirmation={}
  const db={auth:{getUser:async()=>({data:{user:{id:actor}}})},from:query,
    rpc:(name:string)=>name==='factory_qc_context'?{data:qc}:name==='fulfillment_context_v1'?{data:queue}:
      name==='phase1_confirmation_state'?{data:confirmation}:query(name),
  } as unknown as SupabaseClient
  return {db,originals,deal,profile,target,retest,correction,rows,confirmation,tables,po,queue}
}

test('担当発注の是正→再検査→分便。工場の原本照合と顧客の再検収を区別する',async()=>{
  const {db,originals,correction}=fixture()
  const result=await readPurchaseQuality(db,key,originals)
  assert.equal(result.state,'read')
  assert.deepEqual(result.corrections,[{lotId:lot,rejectedVersion:1,quantity:100,correction:'matched',
    reinspection:'matched',approvalVersion:2}])
  assert.deepEqual(result.shipments.map(s=>[s.planId,s.lotId,s.releaseVersion,s.linkedRejections,s.accepted,s.rechecked,s.open]),
    [[uid(20),lot,2,[1],50,3,0],[uid(30),lot,2,[1],47,0,3]])
  assert.deepEqual(result.received,{open:3,hadDefects:true})
  assert.equal(result.followUp.correction,'unverified')
  assert.ok(!result.manufacture&&!result.purchase&&!result.ship)
  assert.doesNotMatch(JSON.stringify(result),/private|sha256/)
  for(const read of [null,async()=>[correction]]){
    const pending=await readPurchaseQuality(db,key,read)
    assert.equal(pending.state,'read')
    assert.ok(pending.shipments.every(s=>s.linkedRejections.length===0))
  }
  const partial=fixture(40)
  const checked=await readPurchaseQuality(partial.db,key,partial.originals)
  assert.equal(checked.state,'read')
  assert.equal(checked.originals?.reinspection,'matched')
  assert.ok(checked.shipments.every(s=>s.linkedRejections.length===0))
})

function deliveryIncident(target:ReturnType<typeof fixture>['target']){
  const edition=(n:number,digit:string)=>({id:uid(n),revision:1,sha256:digit.repeat(64)})
  const incident={target,planId:uid(20),clearanceId:uid(21),defectId:uid(22),recheckId:uid(23),quantity:1,
    cause:edition(50,'c'),status:'verified' as const}
  const correction=edition(51,'a'),reinspection=edition(52,'b')
  const fix={...incident,...correction,kind:'delivery_correction' as const,issuedOn:'2026-01-04'}
  const retest={...incident,...reinspection,kind:'delivery_reinspection' as const,correction,issuedOn:'2026-01-05'}
  const prevent={...incident,...edition(53,'d'),kind:'delivery_prevention' as const,
    correction,reinspection,issuedOn:'2026-01-06'}
  return {fix,retest,prevent,incident,correction,reinspection}
}

test('3便の不良1個を顧客が再検収した後も、同じ原因・是正・再検査と再発防止の原本を別々に照合する',async()=>{
  const {db,target}=fixture(100,true)
  const {fix,retest,prevent,incident,correction,reinspection}=deliveryIncident(target)
  const inspect=async(...records:NonNullable<Awaited<ReturnType<ReadQualityOriginals>>>)=>{
    const result=await readPurchaseQuality(db,key,async()=>records)
    assert.equal(result.state,'read')
    assert.deepEqual(result.received,{open:0,hadDefects:true})
    assert.deepEqual(result.shipments.map(s=>[s.accepted,s.rechecked]),[[40,1],[40,0],[20,0]])
    assert.ok(result.shipments.slice(1).every(s=>s.prevention==='no_recorded_issue'))
    assert.ok(!result.manufacture&&!result.purchase&&!result.ship)
    assert.doesNotMatch(JSON.stringify(result),/private|sha256/)
    return result
  }
  assert.equal((await inspect()).followUp.correction,'unverified')
  const legacy=await inspect({...fix,cause:undefined})
  assert.equal(legacy.followUp.correction,'linked')
  assert.equal(legacy.shipments[0].factoryReinspection,'unverified')
  assert.match(legacy.next,/再検査/)
  const tested=await inspect(retest,fix)
  assert.equal(tested.shipments[0].factoryReinspection,'linked')
  assert.equal(tested.followUp.prevention,'unverified')
  assert.match(tested.next,/再発防止/)
  assert.equal((await inspect(prevent,fix)).followUp.prevention,'unverified')
  assert.equal((await inspect(fix,{...retest,status:'revoked'},prevent)).followUp.prevention,'unverified')
  const complete=await inspect(prevent,fix,retest)
  assert.equal(complete.shipments[0].prevention,'linked')
  assert.equal(complete.followUp.prevention,'linked')
  for(const patch of [{planId:uid(30)},{recheckId:uid(32)},{quantity:2},{cause:{...incident.cause,revision:2}},
    {target:{...target,lot:{...target.lot,id:uid(55)}}},{target:{...target,purchase:{...purchase,orderId:uid(56)}}},
    {correction:{...correction,revision:2}},{reinspection:{...reinspection,revision:2}},{sha256:retest.sha256}])
    assert.equal((await readPurchaseQuality(db,key,async()=>[fix,retest,{...prevent,...patch}])).state,'held')
})

test('別担当・別発注・規格や検品版の差替え・別便の再検収・欠測は照会を保留',async()=>{
  for(const change of [
    (f:ReturnType<typeof fixture>)=>{f.deal.sales_user_id=uid(70)},
    (f:ReturnType<typeof fixture>)=>{f.profile.role='admin'},
  ]){
    const f=fixture()
    change(f)
    let called=false
    const result=await readPurchaseQuality(f.db,key,async()=>{called=true;return []})
    assert.equal(result.state,'held')
    assert.equal(called,false)
  }
  type Edit=(f:ReturnType<typeof fixture>)=>void
  const changes:Edit[]=[
    f=>{f.target.purchase.orderId=uid(81)}, f=>{f.rows[0].order_id=uid(81)},
    f=>{f.target.purchase.specRevision=uid(82)}, f=>{f.retest.approval.version=1},
    f=>{f.rows[0].releases[0].submission_id=rejected}, f=>{f.rows[1].load.lot_id=uid(83)},
    f=>{f.rows[0].checks[1].resolves=f.rows[1].checks[0].id}, f=>{f.rows[1].receipts=[]},
  ]
  for(const change of changes){
    const f=fixture()
    change(f)
    assert.equal((await readPurchaseQuality(f.db,key,f.originals)).state,'held')
  }
  const f=fixture()
  let read=0
  const changed=await readPurchaseQuality(f.db,key,async request=>{
    if(++read===2)f.rows[0].checks[1].id=f.rows[0].receipts[1].id=uid(84)
    return f.originals(request)
  })
  assert.equal(read,2)
  assert.equal(changed.state,'held')
})

function orderedCup(){
  const base=fixture(100,true)
  const {target,confirmation,tables,po}=base
  const {fix,retest,prevent}=deliveryIncident(target)
  const {line,productId,master}=cupReplyExample
  const {specification}=paperCup
  const invitation=uid(101),confirmationId=uid(102),priceRevision=uid(103),equipmentId=uid(104)
  const answer={...line,variant_id:variant,spec_revision:spec,supply_terms:{...line.supply_terms,valid_until:'2099-01-01'}}
  tables.deal_quotes=[{id:quote,deal_id:id,factory_id:factory,variant_id:variant,status:'approved',quantity:100,
    source_type:'rfq_response',quantity_unit:'個',moq:100,spec_revision:spec,price_revision:priceRevision,
    factory_unit_price_usd:answer.unit_price_usd,invitation,line:answer}]
  tables.deal_product_variants=[{id:variant,product_id:productId,spec_revision:spec,quantity_unit:'個',
    requested_quantities:[100],specification}]
  Object.assign(po,{diagram:master.diagram})
  Object.assign(confirmation,{latestId:confirmationId,revision:agreement,current:true,stale:false,items:[
    {variant_id:variant,spec_revision:spec,quantity_unit:'個',quantities:[100],specification,diagram:master.diagram}]})
  const mark={decision:'approved',revision:2,through:'2099-01-01',capacity:100,unit:'個'}
  tables.phase1_factory_choices=[{id:factory,marks:{cup:mark}}]
  // Synthetic originals maintained separately from the arguments of either lookup.
  const certificate={revision:1,status:'verified' as const,issuedOn:'2025-10-01',validThrough:'2099-01-01'}
  const audit={id:uid(105),revision:1,sha256:'e'.repeat(64)}
  const proof={...certificate,id:uid(106),sha256:'f'.repeat(64),equipmentId}
  const chosen={target:{unit:'個' as const,invitationId:invitation,confirmationId,confirmationRevision:agreement,
    factoryReview:2,siteReview:null,key:{dealId:id,factoryId:factory,companyId:client,productId,variantId:variant,
      quoteId:quote,priceRevision,quantity:100,specRevision:spec}},
    audit:{...certificate,...audit,fit:'confirmed' as const},equipment:{...proof,audit},
    correction:{status:'verified' as const,outcome:'closed' as const,id:uid(107),revision:1,
      sha256:'9'.repeat(64),audit,issuedOn:'2025-11-01'}}
  const archive={orderId:order,reviewId:uid(108),factoryId:factory,revision:2,kind:'cup' as const,
    unit:'個' as const,decision:'approved' as const,selected:structuredClone(chosen)}
  const equipment={...proof,kind:'equipment' as const,auditId:audit.id,target}
  return {...base,archive,chosen,equipment,mark,answer,equipmentId,fix,retest,prevent}
}

test('見積時の審査から発注時の割当・実使用設備・3便の再検査まで。工場・版の変更は再承認',async()=>{
  const {db,deal,archive,chosen,equipment,mark,answer,equipmentId,fix,retest,prevent}=orderedCup()
  let reads=0
  const source:CupQualitySource={
    async allocated(request){
      reads++
      assert.deepEqual(request,{actorId:actor,dealId:id,orderId:order})
      return [archive]
    },
    async current(request){
      assert.deepEqual(request,{actorId:actor,target:chosen.target})
      return [chosen]
    },
  }
  const offer=()=>readCupFactoryFit(db,{id,quote},source.current)
  assert.equal((await offer()).priceComparison,true)
  answer.supply_terms.valid_until='2025-12-31'
  assert.equal((await offer()).priceComparison,false)
  const complete:ReadQualityOriginals=async()=>[fix,retest,prevent,equipment]
  const check=async(originals:ReadQualityOriginals=complete,read:CupQualitySource=source)=>{
    const result=await readPurchaseQuality(db,key,originals,read)
    assert.equal(result.state,'read')
    assert.ok(!result.manufacture&&!result.ship&&!result.purchase)
    assert.doesNotMatch(JSON.stringify(result),/sha256|private|reviewId/)
    assert.ok(result.factoryTrace)
    return result.factoryTrace
  }
  const linked=await check()
  assert.equal(linked.state,'linked')
  assert.deepEqual(linked.shipments.map(p=>[p.planId,p.lotId,p.state]),
    [20,30,40].map(n=>[uid(n),lot,'linked']))
  const pending=await check(async()=>[equipment,fix,retest])
  assert.equal(pending.state,'unknown')
  assert.deepEqual(pending.shipments.map(p=>p.state),['unknown','linked','linked'])
  assert.equal((await check(async()=>[fix,retest,prevent])).state,'unknown')
  assert.equal((await check(complete,{...source,allocated:async()=>null})).state,'unknown')
  for(const different of [{factoryId:uid(109)},{orderId:uid(110)},{revision:1}])
    assert.equal((await check(complete,{...source,allocated:async()=>[{...archive,...different}]})).state,'reapproval_required')
  chosen.correction.revision++
  assert.equal((await check()).state,'reapproval_required')
  chosen.correction.revision--
  mark.revision++
  assert.equal((await check()).state,'reapproval_required')
  mark.revision--
  equipment.equipmentId=uid(111)
  assert.equal((await check()).state,'reapproval_required')
  equipment.equipmentId=equipmentId
  let calls=0
  const changed=await readPurchaseQuality(db,key,complete,{...source,
    allocated:async()=>[{...archive,reviewId:uid(200+(calls++))}]})
  assert.equal(changed.state,'held')
  deal.sales_user_id=uid(112)
  const before=reads
  assert.equal((await readPurchaseQuality(db,key,complete,source)).state,'held')
  assert.equal(before,reads)
})

test('工場停止後の再承認は元発注と現行審査、全ロットの検品版が揃った時だけ再照合できる',async()=>{
  const {db,archive,chosen,equipment,mark,answer,fix,retest,prevent,target,tables,queue,rows}=orderedCup()
  const second=uid(120)
  target.lot.quantity=40
  const other={...target,lot:{...target.lot,id:second,quantity:60}}
  const lots=[target.lot,other.lot]
  tables.fulfillment_lots=lots.map(l=>({id:l.id,order_id:order,deal_id:id,unit:'個',quantity:l.quantity,
    submission_id:l.submissionId}))
  queue.order.lots=lots.map(l=>({id:l.id,physical_check:'private',remaining:0,quantity:l.quantity}))
  for(const i of [1,2])rows[i].load.lot_id=queue.order.plans[i].lot_id=second
  const originals=[fix,retest,prevent,equipment,{...equipment,target:other}]
  const untouched=structuredClone({archive,originals,rows})
  const site={decision:'hold',revision:3}
  const current=structuredClone(chosen)
  const source:CupQualitySource={allocated:async()=>[archive],current:async()=>[current]}
  async function check(read=source){
    const result=await readPurchaseQuality(db,key,async()=>originals,read)
    assert.equal(result.state,'read')
    assert.ok(!result.manufacture&&!result.purchase&&!result.ship&&result.factoryTrace)
    assert.deepEqual(result.shipments.map(s=>[s.lotId,s.accepted,s.rechecked]),[[lot,40,1],[second,40,0],[second,20,0]])
    assert.equal(result.followUp.prevention,'linked')
    assert.doesNotMatch(JSON.stringify(result),/private|sha256|reviewId/)
    return result.factoryTrace
  }
  const offer=()=>readCupFactoryFit(db,{id,quote},source.current)
  assert.equal((await offer()).priceComparison,true)
  const before=await check()
  assert.equal(before.state,'linked')
  tables.phase1_factory_choices=[{id:factory,marks:{cup:mark,all:site}}]
  assert.equal((await offer()).priceComparison,false)
  assert.deepEqual((await check()).lots,[lot,second].map(lotId=>({lotId,state:'reapproval_required'})))
  site.decision='cleared'
  site.revision=4
  mark.revision=5
  assert.equal((await offer()).priceComparison,false)
  Object.assign(current.target,{factoryReview:5,siteReview:4})
  const audit={id:uid(121),revision:1,sha256:'1'.repeat(64)}
  current.audit={...chosen.audit,...audit}
  current.equipment={...chosen.equipment,audit,id:uid(126),sha256:'3'.repeat(64)}
  current.correction={...chosen.correction,audit,id:uid(127),sha256:'4'.repeat(64)}
  assert.equal((await offer()).priceComparison,true)
  assert.equal((await check()).state,'reapproval_required')
  type Record=NonNullable<Awaited<ReturnType<NonNullable<CupQualitySource['reapproval']>>>>[number]
  const decision:Record={id:uid(122),revision:1,sha256:'2'.repeat(64),issuedOn:'2026-01-07',validThrough:'2099-01-01',
    status:'verified',decision:'approved',original:structuredClone(archive),current:structuredClone(current),
    lots:structuredClone([...lots].reverse())}
  const reviewed:CupQualitySource={...source,async reapproval(request){
    assert.deepEqual(request,{actorId:actor,dealId:id,orderId:order})
    return [decision]
  }}
  for(const patch of [{lots:[lots[0]]},{lots:[lots[0],lots[0]]},{lots:[lots[0],{...lots[1],submissionId:uid(124)}]},
    {original:{...archive,reviewId:uid(125)}},{current:chosen},{status:'revoked'},{decision:'pending'},
    {validThrough:'2026-01-08'}] satisfies Partial<Record>[]){
    assert.equal((await check({...source,reapproval:async()=>[{...decision,...patch}]})).state,'reapproval_required')
  }
  answer.supply_terms.valid_until='2025-12-31'
  assert.equal((await offer()).priceComparison,false)
  assert.deepEqual(await check(reviewed),before)
  assert.deepEqual(await check(reviewed),before)
  assert.equal((await check({...reviewed,allocated:async()=>[]})).state,'unknown')
  let reads=0
  const changed=await readPurchaseQuality(db,key,async()=>originals,{...source,
    reapproval:async()=>[{...decision,id:uid(130+reads++)}]})
  assert.equal(changed.state,'held')
  assert.deepEqual({archive,originals,rows},untouched)
})

import assert from 'node:assert/strict'
import test from 'node:test'
import type { SupabaseClient } from '@supabase/supabase-js'
import { readPurchaseQuality, type ReadQualityOriginals } from '../src/lib/product/quality'

const uid=(n:number)=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0')
const id=uid(1),order=uid(2),factory=uid(3),client=uid(4),actor=uid(5),lot=uid(6)
const variant=uid(7),spec=uid(8),agreement=uid(9),quote=uid(10),rejected=uid(11),approved=uid(12)
const key={id,order}
const purchase={dealId:id,orderId:order,factoryId:factory,quoteId:quote,agreementRevision:agreement,
  variantId:variant,specRevision:spec,unit:'個' as const,quantity:100}

function fixture(affected=100){
  const target={purchase:{...purchase},lot:{id:lot,quantity:100,submissionId:approved,version:2}}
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
    submissions:[{id:approved,order_id:order,version:2,quantity:100},{id:rejected,order_id:order,version:1,quantity:affected}],
    reviews:[{order_id:order,submission_id:approved,decision:'approved',rejection_scope:'all'},
      {order_id:order,submission_id:rejected,decision:'rejected',rejection_scope:'all'}]}
  // Same lot and defective quantity, only the first consignment was rechecked.
  const rows=[20,30].map(n=>{
    const checks=[
      {id:uid(n+2),accepted:47,defective:3,resolves:null,received_on:'2026-01-04'},
      {id:uid(n+3),accepted:3,defective:0,resolves:uid(n+2),received_on:'2026-01-05'},
    ].slice(0,n===20?2:1)
    return {id:uid(n),deal_id:id,client_id:client,order_id:order,factory_id:factory,unit:'個',quantity:50,
      load:{lot_id:lot},releases:[{id:uid(n+1),revision:1,submission_id:approved}],checks,
      receipts:checks.map(c=>({id:c.id,quantity:c.accepted,received_on:c.received_on}))}
  })
  const plans=rows.map(({id,checks,releases})=>({
    id,lot_id:lot,quantity:50,clearance_id:releases[0].id,revision:1,accepted:checks.length===2?50:47,
    inspections:checks.map(c=>({accepted:c.accepted,defective:c.defective,received_on:c.received_on,
      evidence:'private',recheck:c.resolves!==null})),
    open:checks.length===2?[]:[{id:checks[0].id,defective:3,received_on:'2026-01-04',evidence:'private'}],
  }))
  const queue={actor:'staff',order:{id:order,deal_id:id,quantity:100,unit:'個',spec_revision:spec,
    qc_current:true,qc_version:2,submission_id:approved,approved:100,production:true,inspection_required:false,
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
  const db={auth:{getUser:async()=>({data:{user:{id:actor}}})},from:query,
    rpc:(name:string)=>name==='factory_qc_context'?{data:qc}:name==='fulfillment_context_v1'?{data:queue}:query(name),
  } as unknown as SupabaseClient
  return {db,originals,deal,profile,target,retest,correction,rows}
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

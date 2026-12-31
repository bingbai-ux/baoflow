import assert from 'node:assert/strict'
import test from 'node:test'
import { randomUUID } from 'node:crypto'
import { compareTier, confirmCheckout, reviewCart, selectLine, type Shop } from '../src/lib/commerce/checkout'
import { draftReceiver, reviewFingerprint, type CheckedDraft } from '../src/lib/commerce/draft'
import { deliveryEstimate } from '../src/lib/commerce/forecast'
import type { StorageTariff } from '../src/lib/commerce/storage'
import { sampleShop } from './fixtures/commerce'
import { storageShop } from './fixtures/commerce-storage'

const planId='monthly-3'
const method={planId,payment:'transfer'} as const
const target=5000
const dealId=randomUUID()
type Example=ReturnType<typeof storageShop>
const change=(shop:Example,fields:Partial<StorageTariff>):Example=>({...shop,storage:{...shop.storage,...fields}})
function line(shop:Shop) {
  const result=selectLine(shop,target,planId)
  assert.equal(result.state,'line')
  return result
}
async function confirmation(shop:Shop) {
  const entry=line(shop)
  const summary=reviewCart(shop,[entry],method.payment)
  assert.equal(summary.state,'summary')
  const next=confirmCheckout(shop,[entry],method.payment,summary.stamp,randomUUID())
  assert.equal(next.state,'review')
  const args=[next.intent,{payment:method.payment,fingerprint:await reviewFingerprint(summary)}] as const
  return {entry,summary,args}
}

// A staged in-memory transaction. Only publish the draft after all checks return.
function memoryReceiver(shop:Shop,afterStage:()=>void=()=>{},clock:(()=>number)|null=()=>shop.nowMs){
  const rows:CheckedDraft[]=[]
  const state={shop,staged:0}
  const receiver=draftReceiver(async operation=>{
    const pending:CheckedDraft[]=[]
    const {scope}=shop
    const result=await operation({
      factoryNow:clock??undefined,
      current:async()=>({scope,assignment:{actorId:scope.actorId,clientId:scope.clientId,dealId},
        deal:{id:dealId,client_id:scope.clientId,simple_status:'quoting',archived_at:null},
        choices:[structuredClone(state.shop)]}),
      byRequest:async id=>rows.find(row=>row.requestId===id)??null,
      bySelection:async(deal,key)=>rows.find(row=>row.dealId===deal && row.selectionKey===key)??null,
      save:async draft=>{state.staged++;pending.push(draft);afterStage()},
    })
    rows.push(...pending)
    return result
  })
  return {receiver,rows,state}
}

test('月初の箱総容積とパレット平置き面積を区別し、保管・出庫・送料・税を各々で照合する',async()=>{
  for(const basis of ['m3','pallet'] as const){
    const shop=storageShop(basis)
    const {entry,summary,args}=await confirmation(shop)
    const {fees}=entry
    const estimate=fees.estimate
    assert.ok(estimate)
    // Independent geometry. 230×230×330 mm, 4×3 boxes per layer, at most 2 layers.
    assert.deepEqual([estimate.kind,estimate.basis,estimate.cartonsPerPosition],['estimate',basis,24])
    assert.deepEqual(estimate.months.map(m=>[m.opening,m.released,m.remaining,m.cubicMetres,m.positions,m.freePositions,m.floorM2]),[
      [50,17,33,0.87285,3,1,2.97],[33,17,16,0.576081,2,1,1.98],[16,16,0,0.279312,1,1,0.99],
    ])
    // 2,000 yen/m³, each month rounded up then subject to a 600 yen minimum.
    // Alternatively 900 yen per occupied position. Both use the same dispatch schedule.
    const charges=basis==='m3'?[1746,1153,600]:[2700,1800,900]
    assert.deepEqual(estimate.months.map(m=>m.storage),charges)
    assert.deepEqual(fees.schedule.map(m=>m.storage),charges)
    assert.deepEqual([fees.storage,fees.monthly,fees.inbound,fees.dispatch,fees.work,fees.shipping,
      fees.net,fees.tax,fees.gross,summary.goods,summary.fee,summary.total],
      basis==='m3'?[3499,3499/3,300,900,1000,2400,8099,809,8908,132000,0,140908]:
        [5400,1800,300,900,1000,2400,10000,1000,11000,132000,0,143000])
    assert.equal(compareTier(shop,target,method).total,summary.total)
    const {receiver,rows}=memoryReceiver(shop)
    const receipt=await receiver.accept(...args)
    assert.equal(receipt.state,'review')
    assert.deepEqual(await receiver.accept(...args),receipt)
    assert.deepEqual(await receiver.status(args[0].requestId),receipt)
    assert.equal(rows.length,1)
    assert.doesNotMatch(JSON.stringify([fees,args,receipt,rows]),/demo-storage|dedicated-|storage-1|warehouseCost/)
  }
})

test('無料期間・独立した月額最低料金・積載上限・月末一括出庫は明示した条件だけで計算する',()=>{
  const shop=storageShop('m3')
  const free=change(shop,{freeMonths:1})
  assert.deepEqual(line(free).fees.schedule.map(row=>row.storage),[0,1153,600])
  assert.equal(line(free).fees.inbound,300)
  assert.equal(line(change(shop,{minimumJpy:0,unitJpy:0})).fees.storage,0)
  assert.equal(line(change(shop,{minimumJpy:0})).fees.storage,3458)
  const roomy={allocatedPositions:[6,4,2]}
  for(const limit of [{maxLayers:1},{usableHeightMm:659},{payloadGrams:16560}]){
    const measured=line(change(shop,{...roomy,...limit})).fees.estimate!
    assert.equal(measured.cartonsPerPosition,12)
    assert.deepEqual(measured.months.map(m=>m.positions),[5,3,2])
  }
  const last=change(shop,{dispatch:'last',allocatedPositions:[3,3,3]})
  const fees=line({...last,plans:[{...shop.plans[0],dispatch:'last'}]}).fees
  assert.deepEqual(fees.schedule.map(m=>[m.opening,m.released,m.storage]),[[50,0,1746],[50,0,1746],[50,50,1746]])
  assert.equal(fees.dispatches,1)
})

test('期限、数量、保管枠・場所・契約と梱包を照合し、未対応や不明なら箱単価にも戻さない',()=>{
  const shop=storageShop('m3')
  const t=shop.storage
  const bad:unknown[]=[
    {kind:'warehouse-cost'},{locationId:'elsewhere'},{revision:'old'},{allocationId:'shared'},{clientId:'another'},
    {priceRevision:'old'},{planId:'other'},{planRevision:'old'},{basis:'pallet'},{basis:'square-metre'},
    {packing:{...t.packing,unitsPerCarton:101}},{packing:{...t.packing,packingRevision:'old'}},
    {packing:{...t.packing,outerMm:{...t.packing.outerMm,height:331}}},{packing:{...t.packing,grossGrams:1000}},
    {firstMonth:'2027-13'},{firstMonth:'2027-01'},{validFromMs:shop.nowMs+1},{validUntilMs:shop.nowMs},
    {validUntilMs:t.validUntilMs-1},{charging:'daily'},{rounding:'floor'},{minimumScope:'contract'},
    {minimumScope:undefined},{layout:'mixed'},{warehouseCost:20},{unitJpy:null},{unitJpy:-1},{minimumJpy:NaN},
    {unitJpy:Number.MAX_SAFE_INTEGER,minimumJpy:1000},{freeMonths:undefined},{freeMonths:-1},{maxLayers:0},
    {payloadGrams:1379},{usableHeightMm:329},{lengthMm:100},{widthMm:100},{allocatedPositions:[2,3,2]},
    {allocatedPositions:[4,1,2]},{allocatedPositions:[4,3]},{allocatedPositions:[4,undefined,2]},
  ]
  for(const patch of bad){
    const invalid=change(shop,patch as Partial<StorageTariff>)
    const result=compareTier({...invalid,rates:sampleShop.rates},target,method)
    assert.deepEqual([result.storage,result.total],[null,null],JSON.stringify(patch))
  }
  const plan=shop.plans[0]
  assert.equal(deliveryEstimate(50,plan,sampleShop.rates),null)
  assert.equal(selectLine({...shop,storage:null,rates:sampleShop.rates},target,planId).state,'quote')
  assert.equal(selectLine({...shop,plans:[{...plan,storage:undefined}]},target,planId).state,'quote')
  assert.equal(compareTier({...shop,storage:null},target,{...method,planId:null}).total,132000)
  assert.equal(compareTier(sampleShop,target,{...method,planId:'DEMO-3-monthly'}).total,143594)
})

function rebind(shop:Example,fields:Partial<StorageTariff>):Example {
  const updated=change(shop,fields)
  const {basis,locationId,allocationId,revision}=updated.storage
  return {...updated,plans:[{...updated.plans[0],storage:{basis,locationId,allocationId,revision}}]}
}

test('同額でも契約・保管枠・根拠が変われば旧確認を拒否し、仮保存後の変更は全件取り消す',async()=>{
  const shop=storageShop('pallet')
  const {entry,summary,args}=await confirmation(shop)
  for(const patch of [
    {revision:'r2'},{locationId:'new-place'},{allocationId:'other'},
    {validUntilMs:shop.storage.validUntilMs+1},{minimumJpy:610},{payloadGrams:41999},
    {maxLayers:3,payloadGrams:33120},{allocatedPositions:[3,3,2]},
  ]){
    const changed=rebind(shop,patch)
    const fresh=line(changed)
    assert.equal(fresh.fees.gross,entry.fees.gross)
    assert.equal(reviewCart(changed,[entry],method.payment).state,'quote')
    assert.equal(confirmCheckout(changed,[fresh],method.payment,summary.stamp,randomUUID()).state,'quote')
    const stale=memoryReceiver(changed)
    assert.equal((await stale.receiver.accept(...args)).state,'quote')
    assert.equal(stale.state.staged,0)
    const staged=memoryReceiver(shop,()=>{staged.state.shop=changed})
    assert.equal((await staged.receiver.accept(...args)).state,'quote')
    assert.equal(staged.state.staged,1)
    assert.equal(staged.rows.length,0)
    assert.equal(await staged.receiver.status(args[0].requestId),null)
  }
  for(const time of [null,()=>NaN,()=>shop.nowMs-1]){
    const {receiver,rows}=memoryReceiver(shop,undefined,time)
    assert.equal((await receiver.accept(...args)).state,'quote')
    assert.equal(rows.length,0)
  }
  let now=shop.nowMs
  const expired=memoryReceiver(shop,()=>{now=shop.storage.validUntilMs},()=>now)
  assert.equal((await expired.receiver.accept(...args)).state,'quote')
  assert.equal(expired.rows.length,0)
})

test('2明細の専用保管枠が重なるときは合算を保留し、独立した明細枠だけを合算する',async()=>{
  const shop=storageShop('m3')
  const other={...shop,design:{...shop.design!,id:randomUUID()}}
  const combined=(next:Example)=>reviewCart(shop,[line(shop),line(next)],method.payment,[shop,next])
  assert.equal(combined(other).state,'quote') // each fits three of four positions, both would require six
  const separate=combined(rebind(other,{allocationId:'dedicated-2'}))
  assert.equal(separate.state,'summary')
  assert.equal(separate.total,281816)
  const shared={...other,storage:{...other.storage,minimumScope:'contract'}} as unknown as Shop
  assert.equal(selectLine(shared,target,planId).state,'quote')
})

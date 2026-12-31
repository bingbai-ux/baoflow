import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buyer, carton, cupOffer } from './fixtures/standard-cup'
import { bill, plan, statement, terms } from './fixtures/finance-warehouse'
import { lotA, lotB, lotExample } from './fixtures/finance-lots'
import { reviewStockLot, type LotSource } from '../src/lib/finance/lots'
import { stockReview } from '../src/lib/finance/stock'
import { forecastReplenishment, reviewWarehouseBill } from '../src/lib/finance/warehouse'

const review=(source:LotSource|null,key=lotA)=>reviewStockLot(buyer,cupOffer,key,()=>source)
function expectHold(source:LotSource,reason?:string){
  const result=review(source)
  assert.equal(result.status,'held')
  assert.equal(result.available,null)
  assert.equal(result.consumed,null)
  if(reason)assert.equal(result.reason,reason)
}

test('全件の実棚と分納2回を照合。別ロット・取消は指定ロットの利用可能数に混ぜない',()=>{
  const current=lotExample(),copy=structuredClone(current)
  const {stock,reservations,dispatches,counted}=current.balance
  const total=stockReview(buyer,stock,reservations,dispatches,counted)
  const first=review(current),second=review(current,lotB)
  assert.deepEqual(first,{status:'reviewed',lotId:'lot-A',unit:'個',counted:30,onHand:30,reserved:20,
    received:130,dispatched:110,returned:10,available:10,consumed:null})
  assert.deepEqual(second,{status:'reviewed',lotId:'lot-B',unit:'個',counted:70,onHand:70,reserved:0,
    received:70,dispatched:0,returned:0,available:70,consumed:null})
  assert.equal(first.available+second.available,total.available)
  assert.deepEqual(review(current),first)
  assert.deepEqual(current,copy)
  assert.throws(()=>forecastReplenishment(buyer,cupOffer,current.balance,{...plan,history:[]}),/実消費/)
})

test('既存月報の90個・開封済み2箱・407円を維持。月報だけではロット未照合',()=>{
  const current=lotExample('one')
  const monthly=reviewWarehouseBill({role:'admin',actorId:'operator'},cupOffer,terms,statement,bill)
  assert.deepEqual([monthly.units,monthly.cartons,monthly.fees.total],[90,2,407])
  const result=review(current)
  assert.equal(result.status,'reviewed')
  assert.deepEqual([result.onHand,result.returned,result.available],[monthly.units,0,70])
  expectHold({...current,report:null},'unmatched')
  assert.equal(review(current,lotB).status,'held')
})

test('毎回原本を再読。読取不能・取消・旧版と、ロット根拠の欠落を区別',()=>{
  const current=lotExample()
  let reads=0
  const read:Parameters<typeof reviewStockLot>[3]=(actor,key)=>{
    assert.deepEqual(actor,buyer)
    assert.deepEqual(key,lotA)
    reads++
    if(reads===1)return current
    if(reads===2)throw new Error('private')
    return {...current,report:{...current.report,verified:false}}
  }
  const run=()=>reviewStockLot(buyer,cupOffer,lotA,read)
  assert.equal(run().status,'reviewed')
  assert.deepEqual(run(),{status:'held',reason:'read',available:null,consumed:null})
  assert.deepEqual(run(),{status:'held',reason:'unmatched',available:null,consumed:null})
  assert.equal(reads,3)
  assert.equal(review(null).status,'held')
  const {report}=current
  expectHold({...current,report:{...report,fromFirstReceipt:false}},'unmatched')
  expectHold({...current,report:{...report,stockUpdatedAt:'2025-12-01T00:00:00Z'}},'conflict')
  for(const part of ['counts','reservations','movements'] as const){
    const incomplete=lotExample()
    Reflect.deleteProperty(incomplete.report[part][0],'lotId')
    expectHold(incomplete,'unmatched')
  }
})

test('担当・所有者・SKU・単位・商品版・梱包版・場所の不一致、別ロットの確保や出庫は保留',()=>{
  const current=lotExample()
  expectHold({...current,scope:{...buyer,actorId:'other'}},'scope')
  assert.equal(reviewStockLot({...buyer,clientId:'other'},cupOffer,lotA,()=>current).status,'held')
  assert.equal(reviewStockLot(buyer,{...cupOffer,packing:{...carton,unitsPerCarton:20}},lotA,()=>current).status,'held')
  for(const key of Object.keys(lotA)){
    const foreign=lotExample()
    Object.assign(foreign.report.movements[1],{[key]:key==='lotId'?lotB.lotId:'other'})
    expectHold(foreign)
  }
  current.report.reservations[2].lotId=lotB.lotId
  expectHold(current,'conflict')
})

test('確保中の依頼だけを別ロットへ移しても、全体の確保数20個のみでは通さない',()=>{
  const current=lotExample()
  current.report.reservations[0].lotId=lotB.lotId
  expectHold(current,'conflict')
  const unknown=lotExample()
  Reflect.deleteProperty(unknown.report.counts[0],'reserved')
  expectHold(unknown,'unmatched')
})

test('全体で足りても指定ロットで確保数不足、途中欠品、実棚差異なら保留。利用可能0個と区別',()=>{
  const current=lotExample()
  for(const quantity of [30,31]){
    current.balance.stock.reserved_quantity=quantity
    current.balance.reservations[0].quantity=quantity
    current.report.reservations[0].quantity=quantity
    current.report.counts[0].reserved=quantity
    if(quantity===30)assert.equal(review(current).available,0)
    else expectHold(current,'shortage')
  }
  const late=lotExample()
  late.movements[4]={...late.movements[4],occurred_on:'2025-12-10',created_at:'2025-12-10T08:00:00Z'}
  expectHold(late,'shortage')
  const mismatch=lotExample()
  mismatch.report.counts[0].counted++
  mismatch.report.counts[1].counted--
  expectHold(mismatch,'count')
  const total=lotExample()
  total.balance.stock.quantity_on_hand++
  expectHold(total,'count')
})

test('依頼・出庫・原本取引・証拠番号の重複、明細不足、数量不一致、未確認調整を拒否',()=>{
  const current=lotExample()
  const {balance,movements,report}=current
  expectHold({...current,balance:{...balance,reservations:[...balance.reservations,balance.reservations[0]]}})
  expectHold({...current,balance:{...balance,dispatches:[...balance.dispatches,balance.dispatches[0]]}})
  expectHold({...current,movements:[...movements,movements[1]]})
  expectHold({...current,report:{...report,reservations:report.reservations.slice(1)}})
  expectHold({...current,report:{...report,movements:report.movements.slice(1)}},'unmatched')
  expectHold({...current,movements:movements.slice(1)})
  expectHold({...current,movements:[{...movements[0],tx_type:'adjust'},...movements.slice(1)]})
  expectHold({...current,movements:[{...movements[0],quantity_unit:null},...movements.slice(1)]})
  const repeated=lotExample()
  repeated.report.movements[3].evidenceId=repeated.report.movements[0].evidenceId
  expectHold(repeated,'conflict')
  const changed=lotExample()
  changed.report.movements[1].quantity++
  expectHold(changed,'conflict')
})

test('返品は元の出庫と同じロットで再入庫確認が必要。元出庫前、未検品、累積超過は戻さない',()=>{
  for(const patch of [{dispatchId:'absent'},{lotId:lotB.lotId},{restocked:false}]){
    const current=lotExample()
    Object.assign(current.report.movements[4],patch)
    expectHold(current,'return')
  }
  const early=lotExample()
  early.movements[0]={...early.movements[0],occurred_on:'2025-12-17',created_at:'2025-12-17T08:00:00Z'}
  expectHold(early,'return')
  const relabelled=lotExample()
  Object.assign(relabelled.report.movements[4],{kind:'receipt'})
  expectHold(relabelled,'conflict')
  const current=lotExample()
  const {report,movements}=current
  const extra={...movements[0],id:'return-2',quantity_delta:21,created_at:'2025-12-20T09:00:00Z'}
  const proof={...report.movements[4],transactionId:extra.id,evidenceId:'back-2',quantity:21}
  expectHold({...current,movements:[...movements,extra],report:{...report,movements:[...report.movements,proof]}},'return')
})

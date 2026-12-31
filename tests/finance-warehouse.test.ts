import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { buyer, carton, cupOffer, order100, paperCup, sales } from './fixtures/standard-cup'
import { loadStock, recordSuggestion } from './fixtures/finance-stock'
import { stockRace } from './fixtures/finance-warehouse-race'
import { officer } from './fixtures/finance'
import type { Dispatch, Reservation, Stock } from '../src/lib/contracts/operations'
import { arrival, balance, bill, plan, statement, terms } from './fixtures/finance-warehouse'
import { forecastReplenishment, reviewWarehouseBill, type Forecast, type WarehouseMonth } from '../src/lib/finance/warehouse'
import { accountingReview, mockAccounting } from '../src/lib/finance/accounting'
import { stockReview } from '../src/lib/finance/stock'

const {holding,stock}=balance
const {clientId,locationId,unit}=holding,{dealId}=order100,{input}=bill
const [use]=plan.history

// Shipments use the database's CURRENT_DATE. The forecast also checks the
// stock instant against midnight UTC. Advance past both dates of the same
// snapshot, never past an arbitrary dispatch that might be future-dated.
const afterSnapshot=(updatedAt:string,dbDay:string)=>
  new Date(Math.max(Date.parse(updatedAt),Date.parse(dbDay))+86400000).toISOString().slice(0,10)

test('既存DBの入庫、同時引当、取消、分納。二度の出荷処理で実数を再減算しない',async t=>{
  const db=new PGlite()
  try{
    await loadStock(db)
    const record={client_id:clientId,deal_id:dealId,unit,item_name:paperCup.name,first_quantity:100,first_cartons:1}
    const item=(await db.query<{id:string}>("select create_inventory_item_atomic($1::jsonb)->>'itemId' id",[record])).rows[0].id
    const request=async(quantity:number)=>{
      const key=randomUUID()
      const send=()=>db.query<{result:{requestNo:string;replayed?:boolean}}>(
        'select phase1_request_shipment($1,$2::jsonb) as result',
        [key,{client_id:clientId,destination_name:locationId,items:[{item_id:item,quantity}]}])
      const first=(await send()).rows[0].result
      assert.equal((await send()).rows[0].result.replayed,true)
      const query=await db.query<{id:string;lines:string[][]}>(
        'select r.id,jsonb_agg(jsonb_build_array(l.id,l.item_id,l.quantity)) lines from shipment_requests r '+
        'join shipment_request_items l on l.request_id=r.id where request_no=$1 group by r.id',[first.requestNo])
      return query.rows[0]
    }
    const one=await request(80),two=await request(80)
    const confirm=(r:typeof one)=>db.query('select phase1_confirm_shipment($1,$2::jsonb)',[r.id,JSON.stringify(r.lines)])
    const ship=(r:typeof one)=>db.query('select ship_shipment_request_atomic($1)',[r.id])
    const held=async()=>(await db.query<{n:number}>('select bao_warehouse.reserved($1)::int as n',[item])).rows[0].n
    const pair=await Promise.allSettled([confirm(one),confirm(two)])
    assert.equal(pair.filter(t=>t.status==='fulfilled').length,1)
    const rejected=pair.find(t=>t.status==='rejected')
    assert.ok(rejected)
    assert.match(rejected.reason.message,/在庫が不足/)
    const [accepted,pending]=pair[0].status==='fulfilled'?[one,two]:[two,one]
    assert.equal(await held(),80)
    await assert.rejects(db.query('select record_inventory_transaction_atomic($1::jsonb)',
      [{item_id:item,tx_type:'outbound',quantity:21}]),/出荷承認済み/)
    await db.query("update shipment_requests set status='cancelled' where id=$1",[accepted.id])
    assert.equal(await held(),0)
    await confirm(pending)
    await Promise.all([ship(pending),ship(pending)])
    const third=await request(10)
    await confirm(third)
    await ship(third)
    const reservations=(await db.query<Reservation>(
      `select r.id "requestId",r.client_id "clientId",l.item_id "itemId",l.quantity,i.unit,
       case r.status when 'cancelled' then 'released' when 'shipped' then 'shipped' else 'held' end state
       from shipment_requests r join shipment_request_items l on l.request_id=r.id
       join inventory_items i on i.id=l.item_id where i.id=$1`,[item])).rows
    const dispatches=(await db.query<Dispatch>(
      `select t.id,t.item_id,t.quantity_delta,t.quantity_unit,t.occurred_on::text,r.client_id "clientId",r.id "requestId"
       from inventory_transactions t join shipment_requests r on t.note='出荷依頼 '||r.request_no
       where t.item_id=$1 and t.tx_type='outbound'`,[item])).rows
    const {dbDay,...current}=(await db.query<Stock & {dbDay:string}>(
      `select id,deal_id,client_id,unit,quantity_on_hand,cartons_on_hand,cartons_verified,
       to_char(updated_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as updated_at,
       to_char(updated_at,'YYYY-MM-DD') as "dbDay",
       bao_warehouse.reserved(id)::int as reserved_quantity from inventory_items where id=$1`,[item])).rows[0]
    const summary=stockReview(buyer,current,reservations,dispatches,10)
    assert.deepEqual(summary,{unit,reserved:0,available:10,onHand:10,consumed:null,dispatched:90,discrepancy:0,cartons:null})
    assert.equal(dispatches.length,2)
    assert.equal(reservations.length,3)
    const nextDay=afterSnapshot(current.updated_at,dbDay)
    if(dbDay!==current.updated_at.slice(0,10))
      t.diagnostic(`更新日 UTC ${current.updated_at.slice(0,10)}、DB ${dbDay}、出庫日 ${dispatches.map(d=>d.occurred_on).join('・')}、基準日 ${nextDay}`)
    assert.throws(()=>forecastReplenishment(buyer,cupOffer,{master:balance.master,holding:{...holding,itemId:item},stock:current,reservations,dispatches,counted:10},
      {...plan,itemId:item,asOf:nextDay,history:[]}),/実消費/)
  } finally { await db.close() }
})

test('年末の在庫更新日がUTCとDBで異なっても、基準日以降の出庫を拒否し、前日までの出庫から実消費を作らない',()=>{
  const shipment:Reservation={...balance.reservations[0],requestId:'year-end',state:'shipped',quantity:10}
  for(const [updated_at,dbDay,expected] of [
    ['2026-12-31T14:59:59.999Z','2026-12-31','2027-01-01'],
    ['2026-12-31T15:00:00.000Z','2027-01-01','2027-01-02'],
    ['2027-01-01T00:01:00.000Z','2026-12-31','2027-01-02'],
  ]){
    const asOf=afterSnapshot(updated_at,dbDay)
    assert.equal(asOf,expected)
    const run=(occurred_on:string)=>forecastReplenishment(buyer,cupOffer,{
      ...balance,stock:{...stock,updated_at},reservations:[...balance.reservations,shipment],
      dispatches:[{id:'out',item_id:stock.id,clientId,requestId:shipment.requestId,
        quantity_delta:-shipment.quantity,quantity_unit:unit,occurred_on}],
    },{...plan,asOf,history:[]})
    assert.throws(()=>run(dbDay),/実消費/)
    assert.throws(()=>run(asOf),/基準日より新しい在庫や出庫/)
    assert.throws(()=>run('2027-01-03'),/基準日より新しい在庫や出庫/)
  }
})

test('確定月報の実測箱数で保管・入出庫と税を照合し、会計上の同じ取引を検出する',()=>{
  const review=reviewWarehouseBill(officer,cupOffer,terms,statement,bill)
  assert.equal(review.units,90)
  assert.equal(review.volumeM3,0.034914)
  assert.deepEqual(review.fees,{storage:250,inbound:50,outbound:70,subtotal:370,tax:37,total:407})
  const map={companyId:'demo',officeId:'demo-office',partyId:clientId,dealId,partner:'demo',project:'cup',
    department:'operations',account:'storage',taxCategory:'verified',bankCompanyId:'demo',closedThrough:'2025-12-31'}
  const source={companyId:'demo',kind:'storage' as const,sourceId:'invoice-A',revision:1,partyId:review.clientId,
    dealId,originalId:statement.evidenceId,bankReference:null,postedOn:input.issue_date,
    amount:{currency:'JPY' as const,minor:review.fees.total},carryingJpy:407,settledJpy:407,feeJpy:0,
    state:'matched' as const,action:'propose' as const,replaces:null}
  const first=accountingReview(officer,source,map,mockAccounting(map.officeId,[]),[])
  assert.equal(first.state,'draft')
  const receipt={...first.candidate,externalId:'existing-storage'}
  assert.equal(accountingReview(officer,source,map,mockAccounting(map.officeId,[receipt]),[]).state,'matched')
  // The previous attempt is known, its response is missing. Only a receipt
  // for that attempt can reconcile it, even if another invoice number is used.
  const history=[{attempt:first.candidate,result:'unknown' as const}]
  const retry=(entries:typeof receipt[],sourceId=source.sourceId,checked=review)=>{
    const amount=checked.fees.total
    return accountingReview(officer,{...source,sourceId,partyId:checked.clientId,
      amount:{currency:'JPY',minor:amount},carryingJpy:amount,settledJpy:amount},
    map,mockAccounting(map.officeId,entries),history)
  }
  assert.equal(retry([]).state,'review')
  assert.equal(retry([receipt],'new-invoice-number').state,'review')
  assert.equal(retry([receipt,{...receipt,externalId:'duplicate'}]).state,'review')
  assert.throws(()=>reviewWarehouseBill(officer,cupOffer,terms,{...statement,evidenceId:''},bill),/請求根拠/)
  assert.throws(()=>reviewWarehouseBill(officer,cupOffer,terms,statement,{...bill,input:{...input,basis:''}}),/請求根拠/)
  assert.throws(()=>reviewWarehouseBill({...officer,actorId:''},cupOffer,terms,statement,bill),/管理者/)
  const incorrect={...cupOffer,packing:{...carton,unitsPerCarton:200}}
  assert.equal(incorrect.packing.packingRevision,terms.master.packing.packingRevision)
  assert.throws(()=>reviewWarehouseBill(officer,incorrect,terms,statement,bill),/梱包/)
  const restored=reviewWarehouseBill(officer,cupOffer,terms,statement,bill)
  const closing=statement.movements.reduce((n,row)=>n+row.quantity_delta,statement.openingUnits)
  assert.deepEqual([closing,restored.units,restored.cartons,restored.fees.total],[90,90,2,407])
  assert.deepEqual(retry([receipt],source.sourceId,restored),{state:'matched',externalId:receipt.externalId})
  assert.throws(()=>reviewWarehouseBill(sales,cupOffer,terms,statement,bill),/管理者/)
  for(const patch of [{countedCartons:1},{verified:false},{locationId:'other'},{clientId:'x'},
    {contractRevision:'old'},{closingUnits:95},{packingRevision:'other'},{evidenceId:'x'},
    {movements:[...statement.movements,statement.movements[1]]}]){
    assert.throws(()=>reviewWarehouseBill(officer,cupOffer,terms,{...statement,...patch},bill))
  }
  assert.throws(()=>reviewWarehouseBill(officer,{...cupOffer,packing:null},terms,statement,bill))
  for(const packing of [{...carton,unitsPerCarton:200},{...carton,basis:{...carton.basis,reference:'changed'}}])
    assert.throws(()=>reviewWarehouseBill(officer,{...cupOffer,packing},terms,statement,bill),/梱包/)
  assert.throws(()=>reviewWarehouseBill(officer,cupOffer,{...terms,taxRate:0},statement,bill))
})

for(const created_at of ['2026-02-31T00:00:00Z','2026-01-05T24:00:00Z','2026-01-05','2026-01-05T00:00:00']){
  test('倉庫月報の直接照合は不正な請求作成時刻を拒否 '+created_at,()=>{
    assert.throws(()=>reviewWarehouseBill(officer,cupOffer,terms,statement,{...bill,created_at}),/基準日時と時差/)
  })
}

test('倉庫月報の直接照合は請求作成と同時の出庫を含め、1マイクロ秒後の記録があれば保留',()=>{
  const [inbound,first,last]=statement.movements
  const review=(created_at:string)=>reviewWarehouseBill(officer,cupOffer,terms,
    {...statement,movements:[inbound,first,{...last,created_at}]},
    {...bill,created_at:'2026-01-05T00:00:00.123456Z'})
  const same=review('2026-01-05T09:00:00.123456+09:00')
  assert.deepEqual([same.units,same.fees.total],[90,407])
  assert.throws(()=>review('2026-01-05T09:00:00.123457+09:00'),/月報の入出庫/)
})

test('倉庫月報の直接照合は同日に1マイクロ秒先に入庫したときだけ残90個を認める',()=>{
  const [inbound,first,last]=statement.movements
  const review=(created_at:string)=>reviewWarehouseBill(officer,cupOffer,terms,{...statement,movements:[
    {...first,created_at:'2025-12-05T09:00:00.123456Z'},
    {...inbound,occurred_on:first.occurred_on,created_at},last,
  ]},bill)
  assert.throws(()=>review('2025-12-05T18:00:00.123456+09:00'),/同日の入出庫順/)
  const earlier=review('2025-12-05T18:00:00.123455+09:00')
  assert.deepEqual([earlier.units,earlier.fees.total],[90,407])
  assert.throws(()=>review('2025-12-05T18:00:00.123457+09:00'),/順序と残数/)
})

test('倉庫月報を入出庫日と記録順に戻す。月中の不足と同日順が不明な実績は保留',()=>{
  const review=(movements:WarehouseMonth['movements'])=>
    reviewWarehouseBill(officer,cupOffer,terms,{...statement,movements},bill)
  const [inbound,first,last]=statement.movements
  assert.equal(review([last,first,inbound]).fees.total,407)
  assert.throws(()=>review([{...inbound,occurred_on:'2025-12-25'},first,last]),/順序と残数/)
  const sameDay={...inbound,occurred_on:first.occurred_on}
  assert.throws(()=>review([{...sameDay,created_at:'2025-12-05T09:00:01Z'},first,last]),/順序と残数/)
  assert.throws(()=>review([{...sameDay,created_at:first.created_at},first,last]),/同日の入出庫順/)
  assert.throws(()=>review([{...sameDay,created_at:'not-a-time'},first,last]),/月報/)
  assert.equal(review([first,{...sameDay,created_at:'2025-12-05T08:59:59Z'},last]).fees.total,407)
})

const forecast=(patch:Partial<Forecast>={})=>forecastReplenishment(buyer,cupOffer,balance,{...plan,...patch})
test('確保後の残数、納期の余裕、発注単位、確定入荷と遅延、使用増を反映する',()=>{
  const base=forecast()
  assert.equal(base.available,80)
  assert.equal(base.reorderBy,'2027-01-05')
  assert.equal(base.stockoutOn,'2027-01-13')
  assert.equal(base.action,'propose')
  assert.equal(base.quantity,100)
  const incoming=forecast({arrivals:[arrival]})
  assert.equal(incoming.stockoutOn,null)
  assert.equal(incoming.action,'watch')
  const tentative=forecast({arrivals:[{...arrival,confidence:'tentative'}]})
  assert.equal(tentative.quantity,100)
  assert.equal(tentative.tentative,100)
  assert.equal(tentative.action,'review')
  const late=forecast({arrivals:[{...arrival,eta:'2027-01-15'}]})
  assert.equal(late.stockoutOn,'2027-01-13')
  assert.equal(late.quantity,25*2)
  const spike=forecast({history:[{...use,quantity:140}]})
  assert.equal(spike.stockoutOn,'2027-01-09')
  assert.equal(spike.action,'review')
  const none=forecast({history:[{...use,quantity:0}]})
  assert.equal(none.stockoutOn,null)
  assert.equal(none.quantity,0)
})

test('棚卸差異、別顧客、期間の重複、将来の消費混入、許諾停止、過去の入荷予定を拒否',()=>{
  for(const patch of [{itemId:'other'},{consentActive:false},{consentId:'foreign'},
    {history:[]},{history:[use,use]},{history:[{...use,through:'2027-01-05'}]},
    {history:[{...use,through:'2027-01-03'}]},{history:[{...use,clientId:'x'}]},
    {arrivals:[arrival,arrival]},{arrivals:[{...arrival,eta:'2027-01-04'}]},
    {arrivals:[{...arrival,locationId:'x'}]},{safetyUnits:-1},{minimumUnits:0},{multiple:0}]){
    assert.throws(()=>forecast(patch))
  }
  assert.throws(()=>forecastReplenishment({...buyer,clientId:'other'},cupOffer,balance,plan))
  assert.throws(()=>forecastReplenishment(buyer,cupOffer,{...balance,counted:99},plan))
  assert.throws(()=>forecastReplenishment(buyer,cupOffer,{...balance,
    stock:{...stock,updated_at:'2027-01-05T00:00:01Z'}},plan),/基準日/)
})

test('実棚・実消費・入荷の各拠点と商品・梱包版が一致しなければ補充を提案しない',()=>{
  assert.throws(()=>forecast({locationId:'store-B',arrivals:[]}),/棚卸の保管場所/)
  for(const changed of [{locationId:'store-B'},{sku:'other'},{specRevision:'old'},{packingRevision:'old'}]){
    assert.throws(()=>forecastReplenishment(buyer,cupOffer,{...balance,holding:{...holding,...changed}},plan),/棚卸/)
    assert.throws(()=>forecast({history:[{...use,...changed}]}),/消費実績/)
    assert.throws(()=>forecast({arrivals:[{...arrival,...changed}]}),/入荷予定/)
  }
})

test('合成の時系列検証で前週だけから翌週を予測し、欠品の見逃し・過大提案も残す',()=>{
  // The initial balance is the same for each independent 7-day evaluation.
  const weeks=[70,84,56,70]
  const date=(n:number)=>new Date(Date.parse(use.from)+86400000*n).toISOString().slice(0,10)
  const scores=weeks.slice(0,-1).map((quantity,k)=>{
    const asOf=date((k+1)*7)
    const record={...use,quantity,from:date(k*7),through:date(k*7+6)}
    const result=forecast({asOf,history:[record]})
    const estimate=result.total*7/result.days
    const actual=weeks[k+1]
    const expectedShort=!!result.stockoutOn && result.stockoutOn<date((k+2)*7)
    const actualShort=actual>result.available
    return {error:Math.abs(actual-estimate),missed:actualShort&&!expectedShort,
      extra:!actualShort&&expectedShort}
  })
  assert.deepEqual(scores,[{error:14,missed:true,extra:false},{error:28,missed:false,extra:true},
    {error:14,missed:false,extra:false}])
})

test('補充の同時提案、受取確認、再起動、再計算と解消。旧版と他社は進めない',async()=>{
  const folder=await mkdtemp(join(tmpdir(),'bao-replenish-'))
  let db=new PGlite(folder)
  try {
    await db.exec(await readFile('tests/fixtures/finance-exercise.sql','utf8'))
    const base=forecast()
    const result=await Promise.all([recordSuggestion(db,buyer,base),recordSuggestion(db,buyer,base)])
    assert.equal(result.filter(r=>r.opened).length,1)
    assert.equal((await recordSuggestion(db,buyer,base,true)).acknowledged,true)
    await db.close()
    db=new PGlite(folder)
    assert.equal((await recordSuggestion(db,buyer,base)).opened,false)
    await assert.rejects(recordSuggestion(db,{...buyer,clientId:'other'},base),/顧客/)
    await assert.rejects(recordSuggestion(db,buyer,{...base,quantity:1}),/最新版/)
    await assert.rejects(recordSuggestion(db,buyer,{...base,revision:2,locationId:'store-B'}),/保管場所/)
    await assert.rejects(recordSuggestion(db,buyer,{...base,revision:2,packingRevision:'old'}),/梱包版/)
    assert.equal((await db.query<{n:number}>('select count(*)::int n from finance_exercise.suggestion')).rows[0].n,1)
    const next=forecast({revision:2,minimumUnits:125})
    assert.deepEqual(await recordSuggestion(db,buyer,next),{opened:false,acknowledged:true,action:'propose'})
    await assert.rejects(recordSuggestion(db,buyer,base,true),/最新版/)
    const resolved=forecast({revision:3,arrivals:[arrival]})
    assert.deepEqual(await recordSuggestion(db,buyer,resolved),{opened:false,acknowledged:false,action:'watch'})
    assert.equal((await recordSuggestion(db,buyer,{...base,revision:4})).opened,true)
  } finally {
    await db.close()
    await rm(folder,{recursive:true,force:true})
  }
})


test('別接続用の引当・取消・重複出荷シナリオをPGliteで順次再現する',async()=>{
  const db=new PGlite()
  try{
    await loadStock(db)
    const run=async(sql:string)=>(await db.exec(sql)).flatMap(r=>r.rows)
      .map(row=>Object.values(row as Record<string,unknown>).join('|')).join('\n')
    await stockRace(run,run,async(a,b)=>[await run(a),await run(b)])
  }finally{await db.close()}
})

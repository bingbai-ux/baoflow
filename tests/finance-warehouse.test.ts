import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { buyer, carton, cupOffer, exerciseNow, order100, paperCup, sales } from './fixtures/standard-cup'
import { loadStock, recordSuggestion } from './fixtures/finance-stock'
import { officer } from './fixtures/finance'
import type { Dispatch, Reservation, Stock } from '../src/lib/contracts/operations'
import { storageInvoiceAmounts, type StorageInvoiceInput } from '../src/lib/utils/storage-invoice'
import { forecastReplenishment, reviewWarehouseBill, type Arrival, type Balance,
  type Forecast, type WarehouseMonth } from '../src/lib/finance/warehouse'
import { accountingReview, mockAccounting } from '../src/lib/finance/accounting'
import { type Consumption, stockReview } from '../src/lib/finance/stock'

const {clientId}=buyer,{dealId}=order100,{sku,specRevision,unit}=paperCup,{packingRevision}=carton
const itemId='case-item-A',locationId='store-A',holding={clientId,itemId,locationId,sku,specRevision,packingRevision,unit}
const stock:Stock={id:itemId,deal_id:dealId,client_id:clientId,quantity_on_hand:100,reserved_quantity:20,
  updated_at:exerciseNow,unit,cartons_on_hand:1,cartons_verified:true}
const hold:Reservation={clientId,itemId,unit,state:'held',requestId:'packing',quantity:20}
const balance:Balance={stock,reservations:[hold],counted:100,dispatches:[]}
const use:Consumption={clientId,itemId,unit,consentId:'customer-consent',source:'pos',evidenceId:'usage-week',
  quantity:70,from:'2026-12-29',through:'2027-01-04'}
const arrival:Arrival={itemId,clientId,unit,locationId,orderId:'incoming',quantity:100,eta:'2027-01-10',confidence:'confirmed'}
const plan:Forecast={...holding,asOf:'2027-01-05',revision:1,consentId:use.consentId,consentActive:true,
  history:[use],arrivals:[],leadDays:{approval:1,artwork:0,production:2,inspection:0,freight:1,customs:1,local:1,buffer:1},
  safetyUnits:10,coverDays:10,warningDays:1,minimumUnits:50,multiple:25}

test('既存DBの入庫、同時引当、取消、分納。二度の出荷処理で実数を再減算しない',async()=>{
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
    const current=(await db.query<Stock>(
      `select id,deal_id,client_id,unit,quantity_on_hand,cartons_on_hand,cartons_verified,
       to_char(updated_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as updated_at,
       bao_warehouse.reserved(id)::int as reserved_quantity from inventory_items where id=$1`,[item])).rows[0]
    const summary=stockReview(buyer,current,reservations,dispatches,10)
    assert.deepEqual(summary,{unit,reserved:0,available:10,onHand:10,consumed:null,dispatched:90,discrepancy:0,cartons:null})
    assert.equal(dispatches.length,2)
    assert.equal(reservations.length,3)
    const nextDay=new Date(Date.parse(current.updated_at)+86400000).toISOString().slice(0,10)
    assert.throws(()=>forecastReplenishment(buyer,cupOffer,{stock:current,reservations,dispatches,counted:10},
      {...plan,itemId:item,asOf:nextDay,history:[]}),/実消費/)
  } finally { await db.close() }
})

test('確定月報の実測箱数で保管・入出庫と税を照合し、会計上の同じ取引を検出する',()=>{
  const month='2025-12'
  const terms={clientId,month,method:'end_of_month' as const,revision:'storage-v3',taxRate:10,
    monthly_rate:125,in_rate:50,out_rate:35,holding}
  const movement={item_id:itemId,quantity_unit:unit}
  const statement:WarehouseMonth={...holding,month,verified:true,contractRevision:terms.revision,
    evidenceId:'warehouse-ledger-12',openingUnits:0,closingUnits:90,countedCartons:2,
    movements:[
      {...movement,id:'arrival',tx_type:'inbound',quantity_delta:200,occurred_on:'2025-12-03'},
      {...movement,id:'shipment-1',tx_type:'outbound',quantity_delta:-80,occurred_on:'2025-12-05'},
      {...movement,id:'shipment-2',tx_type:'outbound',quantity_delta:-30,occurred_on:'2025-12-19'},
    ]}
  // Two open cartons verified by the warehouse, even though ceil(90/100) is one.
  const input:StorageInvoiceInput={month,method:terms.method,issue_date:'2026-01-05',due_date:'2026-01-31',
    cartons:2,in_count:1,out_count:2,monthly_rate:125,in_rate:50,out_rate:35,tax_rate:10,confirmed:true,
    recipient:'storage@example.invalid',payment_details:'DEMO',basis:statement.evidenceId}
  const bill={version:1,input,client:{id:clientId,name:'demo'},issuer:{name:'BAO demo'},
    currency:'JPY',created_at:'2026-01-05T00:00:00Z',...storageInvoiceAmounts(input)}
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
  const first=accountingReview(officer,source,map,mockAccounting(map.officeId,[]))
  assert.equal(first.state,'draft')
  const receipt={...first.candidate,externalId:'existing-storage'}
  assert.equal(accountingReview(officer,source,map,mockAccounting(map.officeId,[receipt])).state,'matched')
  assert.throws(()=>reviewWarehouseBill(sales,cupOffer,terms,statement,bill),/管理者/)
  for(const patch of [{countedCartons:1},{verified:false},{locationId:'other'},{clientId:'x'},
    {contractRevision:'old'},{closingUnits:95},{packingRevision:'other'},{evidenceId:'x'},
    {movements:[...statement.movements,statement.movements[1]]}]){
    assert.throws(()=>reviewWarehouseBill(officer,cupOffer,terms,{...statement,...patch},bill))
  }
  assert.throws(()=>reviewWarehouseBill(officer,{...cupOffer,packing:null},terms,statement,bill))
  assert.throws(()=>reviewWarehouseBill(officer,cupOffer,{...terms,taxRate:0},statement,bill))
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

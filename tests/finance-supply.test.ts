import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buyer, exerciseNow, order100, paperCup, sales } from './fixtures/standard-cup'
import type { Dispatch, Reservation, Stock } from '../src/lib/contracts/operations'
import { stockReview, storageReview, type Consumption, type StorageTerms } from '../src/lib/finance/stock'
import { accountingReview, mockAccounting, type Mapping, type Source } from '../src/lib/finance/accounting'
import { storageInvoiceAmounts, type StorageInvoiceInput,
  type StorageInvoiceSnapshot } from '../src/lib/utils/storage-invoice'

const actor={role:'admin',actorId:'reviewer'} as const
const {clientId}=buyer
const {dealId}=order100
const itemId='cup-A',unit=paperCup.unit
const received:Stock={id:itemId,unit,client_id:clientId,deal_id:dealId,quantity_on_hand:100,
  cartons_on_hand:1,cartons_verified:true,reserved_quantity:0,updated_at:exerciseNow}
const hold:Reservation={clientId,itemId,unit,requestId:'out-A',quantity:40,state:'held'}
const next:Reservation={...hold,requestId:'out-B',quantity:20}
const shipped:Reservation={...hold,state:'shipped'}
const movement:Dispatch={clientId,requestId:hold.requestId,id:'movement-1',item_id:itemId,
  quantity_delta:-40,quantity_unit:unit,occurred_on:'2027-01-05'}
const remainder:Stock={...received,quantity_on_hand:60,reserved_quantity:20,cartons_verified:false}
const usage:Consumption={clientId,itemId,unit,quantity:12,from:'2027-01-05',through:'2027-01-05',
  source:'pos',consentId:'permission-A',evidenceId:'usage-A'}

const month='2025-12'
const contract:StorageTerms={clientId,month,method:'mid_month_avg',revision:'v2',monthly_rate:125.99,in_rate:0,out_rate:35}
const basis={clientId,month,cartons:0.5,in_count:1,out_count:1,revision:'v2',verified:true}
const input:StorageInvoiceInput={month,method:contract.method,issue_date:'2026-01-05',due_date:'2026-01-31',
  cartons:basis.cartons,in_count:basis.in_count,out_count:basis.out_count,monthly_rate:125.99,in_rate:0,out_rate:35,
  confirmed:true,tax_rate:10,recipient:'storage@example.invalid',payment_details:'DEMO',basis:'DEMO-ledger-12'}
const bill:StorageInvoiceSnapshot={version:1,input,client:{id:clientId,name:'DEMO'},issuer:{name:'BAO (demo)'},
  currency:'JPY',created_at:'2026-01-05T00:00:00Z',...storageInvoiceAmounts(input)}

const map:Mapping={companyId:'company-1',officeId:'office-1',partyId:clientId,dealId,partner:'party-A',
  project:'project-A',department:'demo',account:'mock-account',taxCategory:'reviewed',
  bankCompanyId:'company-1',closedThrough:'2025-12-31'}
const source:Source={companyId:map.companyId,kind:'storage',sourceId:'storage-12',revision:1,partyId:clientId,
  dealId,originalId:'invoice-12',bankReference:null,postedOn:input.issue_date,amount:{currency:'JPY',minor:bill.total},
  carryingJpy:bill.total,settledJpy:bill.total,feeJpy:0,state:'matched',action:'propose',replaces:null}
const noEntries=mockAccounting(map.officeId,[])

test('既存台帳の入庫、予約2件、一部出庫、片方の取消を反映し再減算しない',()=>{
  assert.equal(stockReview(buyer,received,[],[]).available,100)
  assert.equal(stockReview(buyer,{...received,reserved_quantity:60},[hold,next],[]).available,40)
  const partial=stockReview(buyer,remainder,[shipped,next,next],[movement,movement])
  assert.deepEqual(partial,{onHand:60,reserved:20,dispatched:40,available:40,discrepancy:null,
    consumed:null,unit,cartons:null})
  const release=stockReview(buyer,{...remainder,reserved_quantity:0},
    [shipped,{...next,state:'released'}],[movement])
  assert.equal(release.available,60)
  const split=stockReview(buyer,remainder,[shipped,next],[{...movement,quantity_delta:-30},
    {...movement,id:'movement-2',quantity_delta:-10}])
  assert.deepEqual(split,partial)
})

test('他顧客、単位違い、欠品、差替え、引当と実績の未照合を拒否。棚卸差異は保留',()=>{
  const review=(change:Partial<Dispatch>)=>stockReview(buyer,remainder,[shipped,next],[{...movement,...change}])
  for(const change of [{quantity_delta:0},{quantity_delta:-41},{item_id:'B'},{clientId:'other'},
    {quantity_unit:'箱'},{requestId:'wrong'},{occurred_on:'2027-02-29'}]) assert.throws(()=>review(change))
  assert.throws(()=>stockReview({...buyer,clientId:'other'},received,[],[]))
  assert.throws(()=>stockReview(buyer,{...received,quantity_on_hand:10,reserved_quantity:40},[hold],[]))
  assert.throws(()=>stockReview(buyer,remainder,[shipped,next],[movement,{...movement,quantity_delta:-2}]))
  assert.throws(()=>stockReview(buyer,remainder,[shipped,next,{...next,state:'released'}],[movement]))
  assert.throws(()=>stockReview(buyer,remainder,[shipped,{...next,clientId:'other'}],[movement]))
  assert.throws(()=>stockReview(buyer,remainder,[shipped,next],[]))
  assert.throws(()=>stockReview(buyer,received,[],[movement]))
  const count=stockReview(buyer,remainder,[shipped,next],[movement],59)
  assert.equal(count.available,null)
  assert.equal(count.discrepancy,-1)
})

test('出庫40個、実消費12個、消費不明、確認済み0個を区別し無許諾データを使わない',()=>{
  const review=(u?:Consumption)=>stockReview(buyer,remainder,[shipped,next],[movement],60,u)
  assert.equal(review().consumed,null)
  const declared=review({...usage,source:'declared'})
  assert.equal(declared.consumed,null)
  assert.equal(declared.reported,12)
  const actual=review(usage)
  assert.equal(actual.consumed,12)
  assert.equal(actual.dispatched,40)
  assert.equal(actual.available,40)
  assert.equal(review({...usage,quantity:0}).consumed,0)
  for(const change of [{unit:'箱'},{consentId:''},{through:'2026-01-05'},{quantity:-1},{clientId:'other'}])
    assert.throws(()=>review({...usage,...change}))
})

test('既存計算の月平均・行別端数・税・単価0円を保持、保管明細をMF側と再照合',()=>{
  const {fees}=storageReview(actor,contract,bill,basis)
  assert.deepEqual(fees,{storage:62,inbound:0,outbound:35,subtotal:97,tax:9,total:106})
  assert.equal(fees.total,source.amount.minor)
  const draft=accountingReview(actor,source,map,noEntries,[])
  assert.equal(draft.state,'draft')
  const entry={...draft.candidate,externalId:'journal-1'}
  const synced=mockAccounting(map.officeId,[entry])
  const interrupted=[{attempt:draft.candidate,result:'unknown' as const}]
  assert.equal(accountingReview(actor,source,map,noEntries,interrupted).state,'review')
  assert.deepEqual(accountingReview(actor,source,map,synced,interrupted),{state:'matched',externalId:entry.externalId})
  const conflict=mockAccounting(map.officeId,[{...entry,content:'changed'}])
  assert.equal(accountingReview(actor,source,map,conflict,[]).state,'review')
})

for(const created_at of ['2026-02-31T00:00:00Z','2026-01-05T24:00:00Z','2026-01-05','2026-01-05T00:00:00']){
  test('保管料の直接照合は不正な請求作成時刻を拒否 '+created_at,()=>{
    assert.throws(()=>storageReview(actor,contract,{...bill,created_at},basis),/作成日時と時差/)
  })
}

test('保管料の直接照合は同じ時刻のUTCと日本時間で月平均・端数・税を維持',()=>{
  for(const created_at of ['2026-01-05T00:00:00.123456Z','2026-01-05T09:00:00.123456+09:00'])
    assert.deepEqual(storageReview(actor,contract,{...bill,created_at},basis).fees,
      {storage:62,inbound:0,outbound:35,subtotal:97,tax:9,total:106})
})

test('料金未確認・月違い・顧客違い・実績不足・金額差・権限不足を請求候補にしない',()=>{
  for(const change of [{monthly_rate:0},{in_rate:null},{out_rate:null},{revision:'v3'},{clientId:'other'}])
    assert.throws(()=>storageReview(actor,{...contract,...change},bill,basis))
  for(const change of [{verified:false},{month:'2026-02'},{cartons:0},{clientId:'other'}])
    assert.throws(()=>storageReview(actor,contract,bill,{...basis,...change}))
  assert.throws(()=>storageReview(actor,contract,{...bill,total:bill.total+1},basis))
  assert.throws(()=>storageReview(sales,contract,bill,basis))
})

test('会計の法人・取引先・締め・権限と既存版を照合、訂正と取消を原本に紐付ける',()=>{
  for(const change of [{closedThrough:source.postedOn},{bankCompanyId:'other'},{companyId:'other'},
    {partner:''},{partyId:'other'},{department:''},{taxCategory:''},{dealId:'other'}])
    assert.throws(()=>accountingReview(actor,source,{...map,...change},noEntries,[]))
  assert.throws(()=>accountingReview(sales,source,map,noEntries,[]))
  assert.throws(()=>accountingReview(actor,{...source,state:'estimated'},map,noEntries,[]))
  assert.throws(()=>accountingReview(actor,source,map,mockAccounting('other-office',[]),[]))
  const original=accountingReview(actor,source,map,noEntries,[])
  assert.equal(original.state,'draft')
  const first={...original.candidate,externalId:'entry-1'}
  const existing=mockAccounting(map.officeId,[first])
  const correction={...source,action:'correct' as const,revision:2,replaces:first.externalId,originalId:'new-invoice'}
  assert.equal(accountingReview(actor,correction,map,noEntries,[]).state,'review')
  const adjusted=accountingReview(actor,correction,map,existing,[{attempt:first,result:'accepted'}])
  assert.equal(adjusted.state,'draft')
  const revised=mockAccounting(map.officeId,[first,{...adjusted.candidate,externalId:'entry-2'}])
  assert.equal(accountingReview(actor,source,map,revised,[]).state,'review')
  const cancellation={...correction,action:'cancel' as const,revision:3}
  assert.equal(accountingReview(actor,cancellation,map,revised,[]).state,'review')
  assert.equal(accountingReview(actor,{...cancellation,replaces:'entry-2'},map,revised,[]).state,'draft')
})

test('一致する仕訳があっても別に未解決の受付や使い回した外部番号があれば保留',()=>{
  const draft=accountingReview(actor,source,map,mockAccounting(map.officeId,[]),[])
  assert.equal(draft.state,'draft')
  const first={...draft.candidate,externalId:'conflict-A'}
  const sync=mockAccounting(map.officeId,[first])
  assert.equal(accountingReview(actor,source,map,sync,[
    {attempt:{...draft.candidate,content:'changed'},result:'unknown'},
  ]).state,'review')
  const correction={...source,revision:2,action:'correct' as const,replaces:first.externalId}
  const revised=accountingReview(actor,correction,map,sync,[])
  assert.equal(revised.state,'draft')
  const conflict=mockAccounting(map.officeId,[first,{...revised.candidate,externalId:first.externalId}])
  assert.equal(accountingReview(actor,correction,map,conflict,[]).state,'review')
})

function priorFor(row:Source){
  const result=accountingReview(actor,row,map,noEntries,[])
  assert.equal(result.state,'draft')
  return {attempt:result.candidate,result:'unknown'} as const
}

const moved={...map,officeId:'office-2'}
const blank=mockAccounting(moved.officeId,[])
test('会計事業者を替えても同じ法人の同期不明・失敗・受付済みを再提案しない',()=>{
  const {attempt}=priorFor(source)
  for(const result of ['unknown','failed','accepted'] as const){
    const prior=[{attempt,result}]
    for(const row of [source,{...source,revision:2,originalId:'revised-proof'},
      {...source,sourceId:'renumbered-storage'}]){
      assert.equal(accountingReview(actor,row,moved,blank,prior).state,'review')
    }
    const old=mockAccounting(map.officeId,[{...attempt,externalId:'first'}])
    assert.deepEqual(accountingReview(actor,source,map,old,prior),{state:'matched',externalId:'first'})
    const replacement=accountingReview(actor,{...source,action:'correct',revision:2,replaces:'first'},map,old,prior)
    assert.equal(replacement.state,'draft')
  }
})

test('入出金の受付を付け替えても同じ法人の同じ明細は会計事業者を跨いで保留',()=>{
  const cash:Source={...source,kind:'customer-receipt',bankReference:'statement-1',state:'reconciled'}
  const prior=[priorFor(cash)]
  const alias={...cash,sourceId:'alias',originalId:'other-proof'}
  assert.equal(accountingReview(actor,alias,moved,blank,prior).state,'review')
  assert.equal(accountingReview(actor,alias,map,noEntries,prior).state,'review')
  assert.equal(accountingReview(actor,{...cash,bankReference:'changed'},moved,blank,prior).state,'review')
})

test('別法人の同番号・同一法人の別取引・同じ請求への別の分割入金は混同しない',()=>{
  const cash:Source={...source,kind:'customer-receipt',bankReference:'statement-1',state:'reconciled'}
  const prior=[priorFor(source),priorFor(cash)]
  const other={...moved,companyId:'company-2',bankCompanyId:'company-2'}
  for(const row of [cash,source]){
    assert.equal(accountingReview(actor,{...row,companyId:other.companyId},other,blank,prior).state,'draft')
  }
  for(const row of [{...source,sourceId:'storage-1',originalId:'invoice-1'},
    {...cash,sourceId:'balance',bankReference:'statement-2'}]){
    assert.equal(accountingReview(actor,row,moved,blank,prior).state,'draft')
    assert.equal(accountingReview(actor,row,map,noEntries,prior).state,'draft')
  }
  assert.equal(accountingReview(actor,cash,moved,blank,[priorFor(source)]).state,'draft')
})

test('事業者の変更と不明な履歴は新しい事業者に照会する前に保留',()=>{
  const {attempt}=priorFor(source)
  const never={officeId:moved.officeId,find:()=>assert.fail('変更先への照会を止める')}
  for(const previous of [attempt,{...attempt,officeId:moved.officeId},{...attempt,origin:'invalid'},
    {...attempt,key:'unknown'},{...attempt,content:'[]'},{...attempt,bankReference:'unexpected'}]){
    assert.equal(accountingReview(actor,source,moved,never,[{attempt:previous,result:'unknown'}]).state,'review')
  }
})

test('受付履歴は読取済み0件と未取得を区別し、不明時は会計先に照会しない',()=>{
  let calls=0
  const mf={officeId:map.officeId,find:()=>{calls++;return []}}
  const read=(...args:unknown[])=>Reflect.apply(accountingReview,undefined,[actor,source,map,mf,...args])
  assert.equal(read().state,'review')
  for(const missing of [undefined,null,false,{length:0},'failed']){
    assert.equal(read(missing).state,'review')
  }
  assert.equal(calls,0)
  assert.equal(accountingReview(actor,source,map,mf,[]).state,'draft')
  assert.equal(calls,1)
})

test('不完全な受付・読取途中の失敗では元記録との対応を確定しない',()=>{
  const prior=priorFor(source)
  const other=priorFor({...source,sourceId:'other',originalId:'other-invoice'})
  const unreadable=[prior]
  Object.defineProperty(unreadable,0,{get(){throw Error('unavailable')}})
  const damaged=JSON.parse(other.attempt.content)
  damaged[5]=-1
  let calls=0
  const mf={officeId:map.officeId,find:()=>{calls++;return []}}
  for(const history of [unreadable,[null],[undefined],[{}],new Array(1),[{...prior,attempt:null}],
    [{...other,result:'conflict'}],[{attempt:other.attempt}],
    [other,{...other,attempt:{...other.attempt,differenceJpy:NaN}}],
    [other,{...other,attempt:{...other.attempt,content:JSON.stringify(damaged)}}]]){
    assert.equal(Reflect.apply(accountingReview,undefined,[actor,source,map,mf,history]).state,'review')
  }
  assert.equal(calls,0)
})

test('会計側の取得失敗・読めない明細を未登録と扱わない',()=>{
  const first=priorFor(source)
  const entry={...first.attempt,externalId:'first'}
  const correction={...source,revision:2,action:'correct' as const,replaces:entry.externalId}
  for(const find of [()=>{throw Error('offline')},()=>null,()=>[null],()=>new Array(1),
    ()=>[{...entry,content:'unreadable'}]]){
    for(const row of [source,correction])
      assert.equal(Reflect.apply(accountingReview,undefined,[actor,row,map,{officeId:map.officeId,find},[]]).state,'review')
  }
})

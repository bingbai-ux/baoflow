// Joint #18 / #19 rehearsal only. Use the actual Commerce declaration as the
// notification, then independently reopen its source at forecast and save time.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { PGlite } from '@electric-sql/pglite'
import commerce from '../src/lib/commerce/usage.ts'
import finance from '../src/lib/finance/usage.ts'
import shops from './fixtures/commerce.ts'
import grants from './fixtures/commerce-usage.ts'
import warehouse from './fixtures/finance-warehouse.ts'
import usage from './fixtures/finance-usage.ts'
import stock from './fixtures/finance-stock.ts'

const {sampleShop,sampleChoices} = shops
const {sampleUsageContext,sampleUsageDirectory} = grants
const {balance,arrival} = warehouse
const {declaredPlan,sampleForecast,sampleAuthority} = usage
const {recordSuggestion,withdrawEstimate} = stock
const {scope,offer,permission,nowMs} = sampleUsageContext(sampleShop)

function share(book,period,text) {
  const {current} = book.change(book.read().expected,{kind:'share',agreed:true,usage:{period,text}})
  assert.ok(current)
  return current
}

function unknown(result) {
  assert.deepEqual([result.state,result.confidence,result.source,result.action],['unknown','unknown',null,'review'])
  assert.deepEqual([result.stockoutOn,result.reorderBy,result.quantity],[null,null,null])
  assert.ok(!('projection' in result))
}

test('購入で申告した日10個と月300個は同じペースでも別の版。撤回は他の同意や販売・出庫の記録に波及しない',()=>{
  const directory = sampleUsageDirectory()
  const book = directory(sampleShop)
  const other = directory(sampleChoices[2])
  assert.ok(book && other)
  assert.notEqual(book,other)
  const read = ()=>book.read().current
  const readOther = ()=>other.read().current
  unknown(sampleForecast(null,read))
  const day = share(book,'day','10')
  const separate = share(other,'day','10')
  assert.deepEqual([separate.clientId,separate.sku],[day.clientId,day.sku])
  for(const field of ['specRevision','packingRevision','consentId','evidenceId'])
    assert.notEqual(separate[field],day[field])
  unknown(sampleForecast(separate,readOther))
  unknown(sampleForecast(day,readOther))

  const daily = sampleForecast(day,read)
  const month = share(book,'month','300')
  unknown(sampleForecast(day,read))
  const monthly = sampleForecast(month,read)
  for(const [result,revision,days,total] of [[daily,1,1,10],[monthly,2,30,300]]) {
    assert.deepEqual([result.state,result.source,result.confidence,result.action],
      ['forecast','declared-estimate','reported','review'])
    assert.deepEqual([result.projection.origin.revision,result.projection.days,result.projection.total],[revision,days,total])
    assert.deepEqual([result.projection.available,result.stockoutOn,result.reorderBy,result.quantity],
      [80,'2027-01-13','2027-01-05',100])
  }
  book.change(book.read().expected,{kind:'withdraw'})
  for (const notice of [null,day,month,separate]) unknown(sampleForecast(notice,read))
  assert.deepEqual(readOther(),separate)
  const actual = sampleForecast('pos'), proxy = sampleForecast('dispatch')
  assert.deepEqual([actual.source,actual.confidence,actual.action,actual.projection.total],['pos','observed','propose',70])
  assert.deepEqual([proxy.source,proxy.confidence,proxy.action,proxy.projection.total],['dispatch-estimate','proxy','review',84])
  unknown(sampleForecast(month,read))
})

test('同じ法人・商品・仕様・荷姿・申告版でも、在庫側が確認した同意番号だけを使う',()=>{
  const original = commerce.createUsageExercise(()=>sampleUsageContext(sampleShop))
  const other = commerce.createUsageExercise(()=>{
    const source = sampleUsageContext(sampleShop)
    return {...source,permission:{...source.permission,consentId:'10000000-0000-4000-8000-000000000901'}}
  })
  const accepted = share(original,'day','10')
  const separate = share(other,'day','10')
  assert.notEqual(separate.consentId,accepted.consentId)
  assert.deepEqual({...separate,consentId:accepted.consentId},accepted)
  const read = ()=>original.read().current
  const otherRead = ()=>other.read().current
  assert.equal(sampleForecast(accepted,read).state,'forecast')
  unknown(sampleForecast(accepted,otherRead))
  unknown(sampleForecast(separate,read))
  unknown(sampleForecast(separate,otherRead))
  original.change(original.read().expected,{kind:'withdraw'})
  assert.deepEqual(otherRead(),separate)
  unknown(sampleForecast(accepted,read))
  unknown(sampleForecast(separate,otherRead))
})

test('既発注の遅延中に購入側が更新・撤回。通知の重複や遅着で在庫の提案を復活させない',async()=>{
  const book = commerce.createUsageExercise(()=>sampleUsageContext(sampleShop))
  const read = ()=>book.read().current
  assert.deepEqual(balance.master,{product:offer.product,packing:offer.packing})
  const independent = sampleAuthority(null)
  for(const key of Object.keys(permission)) assert.equal(independent[key],permission[key],key)
  // Inventory plan revisions and customer statement revisions are separate.
  const schedule = (revision,eta)=>({...declaredPlan,revision,arrivals:[{...arrival,eta}]})
  const latest = plan=>({offer,balance,plan,authority:sampleAuthority(read()),nowMs})
  const prepare = (notice,plan)=>{
    const result = finance.estimateUsage(scope,offer,balance,plan,notice,latest(plan).authority,nowMs)
    assert.equal(result.state,'forecast')
    assert.equal(result.confidence,'reported')
    return result.projection
  }
  const db = new PGlite()
  try {
    await db.exec(await readFile(new URL('./fixtures/finance-exercise.sql',import.meta.url),'utf8'))
    const rows = async()=>(await db.query('select projection,acknowledged_by,blocked_through,withdrawn_origin from finance_exercise.suggestion')).rows
    const save = (value,plan)=>recordSuggestion(db,scope,value,false,()=>latest(plan))
    const day = share(book,'day','10')
    const onTime = schedule(10,arrival.eta)
    const covered = prepare(day,onTime)
    assert.deepEqual([covered.quantity,covered.stockoutOn,covered.action],[0,null,'watch'])
    assert.equal((await save(covered,onTime)).opened,false)

    // Revise the source after enqueueing, before the locked re-read. The rate
    // is unchanged, so a numeric comparison alone would accept the stale work.
    const delayed = schedule(11,'2027-01-15')
    const queued = save(prepare(day,delayed),delayed)
    const month = share(book,'month','300')
    await assert.rejects(queued,/使用量の原本と許諾/)
    assert.deepEqual((await rows()).map(row=>row.projection),[covered])
    const gap = prepare(month,delayed)
    assert.deepEqual([gap.available,gap.quantity,gap.action,gap.stockoutOn],[80,50,'review','2027-01-13'])
    const copies = await Promise.all([save(gap,delayed),save(gap,delayed)])
    assert.equal(copies.filter(row=>row.opened).length,1)
    const later = schedule(12,'2027-01-20')
    const wider = prepare(month,later)
    assert.equal(wider.quantity,100)
    assert.equal((await save(wider,later)).opened,false)
    assert.deepEqual((await rows()).map(row=>row.projection),[wider])

    const next = schedule(13,'2027-01-21')
    const pending = prepare(month,next)
    const stopping = save(pending,next)
    const revoked = book.change(book.read().expected,{kind:'withdraw'})
    assert.equal(revoked.current,null)
    await assert.rejects(stopping,/使用量の原本と許諾/)
    unknown(sampleForecast(month,read))
    const {evidenceId,consentId,consentRevision,revision} = revoked.expected
    assert.equal(revision,month.revision+1)
    await withdrawEstimate(db,scope,later,{...latest(later).authority,evidenceRevision:revision})
    await assert.rejects(save(wider,later),/利用停止/)
    await assert.rejects(save(pending,next),/利用停止/)
    assert.deepEqual(await rows(),[{projection:null,acknowledged_by:null,blocked_through:12,
      withdrawn_origin:{source:'declared-estimate',evidenceId,consentId,consentRevision,revision,grantStopped:false}}])

    // A fresh customer declaration can resume review. Old events stay stale,
    // including when the new statement reports exactly the same monthly rate.
    const again = share(book,'month','300')
    assert.equal(again.revision,4)
    unknown(sampleForecast(month,read))
    const fresh = schedule(14,'2027-01-21')
    const upcoming = prepare(again,fresh)
    assert.equal((await save(upcoming,fresh)).opened,true)
    assert.equal((await save(upcoming,fresh)).opened,false)
    await assert.rejects(save(pending,next),/最新版|利用停止/)
    assert.deepEqual((await rows()).map(row=>row.projection),[upcoming])
  } finally {
    await db.close()
  }
})

test('新しい同意も改めて申告するまでは不明。許諾と申告の両方を別に読み直す',()=>{
  const context=structuredClone(sampleUsageContext(sampleShop))
  const book=commerce.createUsageExercise(()=>context)
  const read=()=>book.read().current
  const grant=()=>context.permission
  const forecast=notice=>sampleForecast(notice,read,'none',grant)
  const old=share(book,'month','360')
  assert.equal(forecast(old).state,'forecast')
  context.permission.active=false
  unknown(forecast(old))
  // Inventory alone observed the stop. No intervening customer page or
  // extra read() may be needed to prevent reuse of the withdrawn grant.
  context.permission.active=true
  unknown(forecast(old))
  assert.equal(read(),null)
  assert.equal(book.read().available,false)
  context.permission.consentRevision++
  assert.equal(book.read().available,true)
  assert.equal(read(),null)
  unknown(forecast(old))
  const reported=share(book,'month','420')
  assert.deepEqual([reported.consentRevision,reported.revision,reported.quantity],[2,3,420])
  unknown(forecast(old))
  unknown(sampleForecast(reported,read))
  unknown(sampleForecast(reported,read,'none',()=>null))
  unknown(sampleForecast(reported,read,'none',()=>{throw Error('許諾を読めません')}))
  unknown(sampleForecast(reported,()=>old,'none',grant))
  const result=forecast(reported)
  assert.deepEqual([result.state,result.confidence],['forecast','reported'])
  assert.equal(result.projection.origin.consentRevision,2)
  const other=sampleUsageContext(sampleChoices[2])
  unknown(sampleForecast(reported,read,'none',()=>({...other.permission,consentRevision:2})))
  context.permission.active=false
  unknown(forecast(reported))
  assert.equal(read(),null)
})

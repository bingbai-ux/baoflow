import { test } from 'node:test'
import assert from 'node:assert/strict'
import { PGlite } from '@electric-sql/pglite'
import { readFile } from 'node:fs/promises'
import { buyer, carton, cupOffer, paperCup } from './fixtures/standard-cup'
import { balance, plan, arrival } from './fixtures/finance-warehouse'
import { assumedPlan, declaration, declaredPlan, dispatch, now, observed, sampleAuthority, sampleForecast,
  shipped, type UsagePermission } from './fixtures/finance-usage'
import { estimateUsage, reviewReplenishmentInputs, type UsageStatement } from '../src/lib/finance/usage'
import { forecastReplenishment } from '../src/lib/finance/warehouse'
import { recordSuggestion, withdrawEstimate } from './fixtures/finance-stock'

const permit=sampleAuthority(declaration)
const reported=(s:UsageStatement)=>estimateUsage(buyer,cupOffer,balance,declaredPlan,s,sampleAuthority(s),now)
function unknown(value:ReturnType<typeof estimateUsage>){
  assert.equal(value.state,'unknown')
  assert.deepEqual([value.confidence,value.stockoutOn,value.reorderBy,value.quantity],['unknown',null,null,null])
  assert.ok(!('projection' in value))
}

test('販売記録、申告、出庫推定を分離し、同じ出庫を実消費に入れず、申告値の月割りは最後まで丸めない',()=>{
  const actual=sampleForecast('pos')
  const entered=sampleForecast(declaration,()=>structuredClone(declaration))
  const proxy=sampleForecast('dispatch')
  assert.equal(actual.state,'forecast')
  assert.equal(entered.state,'forecast')
  assert.equal(proxy.state,'forecast')
  assert.deepEqual([actual.confidence,actual.action,actual.projection.total],['observed','propose',70])
  assert.deepEqual([entered.confidence,entered.action,entered.projection.total],['reported','review',300])
  assert.deepEqual([proxy.confidence,proxy.action,proxy.projection.total],['proxy','review',84])
  assert.equal(proxy.stockoutOn,'2027-01-11')
  assert.deepEqual([entered.stockoutOn,entered.reorderBy,entered.quantity],['2027-01-13','2027-01-05',100])
  assert.equal(reported({...declaration,period:'day',quantity:10}).stockoutOn,entered.stockoutOn)
  assert.equal(reported({...declaration,quantity:300000001,scale:1000000}).stockoutOn,'2027-01-12')
  assert.equal(reported({...declaration,quantity:299999999,scale:1000000}).stockoutOn,'2027-01-13')
  assert.throws(()=>forecastReplenishment(buyer,cupOffer,balance,
    {...plan,history:[{...plan.history[0],source:'declared'}]}),/消費実績/)
})

test('補充に足りない記録を区別。使用実績ゼロ・工程ゼロ日・入荷予定なしは欠測にしない',()=>{
  const read=(p:typeof plan,b=balance)=>estimateUsage(buyer,cupOffer,b,p,observed,sampleAuthority(observed,observed),now)
  const held=(result:ReturnType<typeof read>,reason:RegExp)=>{
    unknown(result)
    assert.equal(result.state,'unknown')
    assert.match(result.reason,reason)
    return result.reason
  }
  for(const [key,label] of [['history',/使用量/],['leadDays',/所要日数/],['arrivals',/入荷予定/]] as const){
    const incomplete=structuredClone(plan)
    Reflect.deleteProperty(incomplete,key)
    held(read(incomplete),label)
  }
  const incomplete=structuredClone(plan)
  Reflect.deleteProperty(incomplete.leadDays,'freight')
  const missing=held(read({...incomplete,history:[],arrivals:[{...arrival,eta:'2027-01-04'}]}),
    /使用量.*所要日数（輸送）.*受取記録.*新しい到着日/)
  const needs=reviewReplenishmentInputs({source:'pos',balance,
    plan:{...incomplete,history:[],arrivals:[{...arrival,eta:'2027-01-04'}]}})
  assert.equal(needs.reason,missing)
  assert.deepEqual(needs.missingInputs,{counted:false,history:true,leadDays:['freight'],arrivals:'overdue'})
  assert.doesNotMatch(missing,/承認|入稿|製造|実棚/)
  const noCount=structuredClone(balance)
  Reflect.deleteProperty(noCount,'counted')
  held(read(plan,noCount),/実棚/)
  for(const change of [{clientId:'foreign'},{specRevision:'old'},{eta:'2027-02-30'},{quantity:0}]){
    const reason=held(read({...plan,arrivals:[{...arrival,...change}]}),/入荷予定/)
    assert.doesNotMatch(reason,/foreign|incoming|old|所要日数/)
  }
  const zero={...observed,quantity:0}
  const recordedZero={...plan,history:[{...plan.history[0],quantity:0}]}
  assert.deepEqual(reviewReplenishmentInputs({source:'pos',balance,plan:recordedZero}),
    {missingInputs:{counted:false,history:false,leadDays:[],arrivals:null},reason:null})
  const result=estimateUsage(buyer,cupOffer,balance,recordedZero,
    zero,sampleAuthority(zero,observed),now)
  assert.equal(result.state,'forecast')
  assert.deepEqual([result.projection.total,result.projection.lead,result.quantity,result.action],[0,7,0,'watch'])
  assert.equal(read(plan).action,'propose')
})

test('未入力、撤回、別会社・別拠点、旧版、根拠変更や期限切れでは保存した予測値を返さない',()=>{
  unknown(sampleForecast(null))
  const review=(a:typeof permit,time=now)=>estimateUsage(buyer,cupOffer,balance,declaredPlan,declaration,a,time)
  for(const patch of [{active:false},{purpose:'other' as 'replenishment'},{record:null},{allSitesPool:false},
    {actorId:'another'},{clientId:'other'},{itemId:'another'},{locationId:'other'},{packingRevision:'other'},
    {consentId:'other'},{consentRevision:2},{fromMs:now+1},{untilMs:now},
    {record:{...declaration,revision:2}},{record:{...declaration,quantity:200}}])unknown(review({...permit,...patch}))
  unknown(review(permit,now+86400000))
  for(const patch of [{quantity:0},{quantity:-1},{scale:0},{scale:3},{scale:10000000},{revision:0},
    {recordedAt:'2027-01-05T00:00:01Z'},{recordedAt:'2026-12-25T00:00:00Z'},{specRevision:'other'}])
    unknown(reported({...declaration,...patch}))
  unknown(estimateUsage(buyer,cupOffer,balance,{...declaredPlan,consentActive:false},declaration,permit,now))
  unknown(estimateUsage(buyer,cupOffer,balance,{...declaredPlan,history:plan.history},declaration,permit,now))
  unknown(estimateUsage(buyer,cupOffer,balance,plan,observed,sampleAuthority(null,observed),now))
  unknown(estimateUsage(buyer,cupOffer,balance,{...plan,history:[{...plan.history[0],quantity:71}]},
    observed,sampleAuthority(observed,observed),now))
})

test('同意の原本と一致しても、期間終了前の集計や全拠点に拠点指定のある申告は不明',()=>{
  for(const recordedAt of ['2026-12-02T00:00:00Z','2027-01-04T23:59:59Z']){
    const earlyActual={...observed,recordedAt}
    const earlyDispatch={...dispatch,recordedAt}
    unknown(estimateUsage(buyer,cupOffer,balance,plan,earlyActual,sampleAuthority(earlyActual,observed),now))
    unknown(estimateUsage(buyer,cupOffer,shipped,assumedPlan,earlyDispatch,sampleAuthority(earlyDispatch,dispatch),now))
  }
  for(const field of [{itemId:'another'},{locationId:'another'},{siteId:'other'},{actorId:'private'}]){
    const input={...declaration,...field}
    unknown(reported(input))
    unknown(sampleForecast(input,()=>structuredClone(input)))
  }
  const changed={...declaration,quantity:900}
  unknown(sampleForecast(declaration))
  unknown(sampleForecast(declaration,()=>{throw Error('synthetic unavailable')}))
  unknown(sampleForecast(changed))
  unknown(sampleForecast(changed,()=>declaration))
  unknown(sampleForecast(declaration,()=>null))
  assert.equal(sampleForecast(changed,()=>structuredClone(changed)).state,'forecast')
  unknown(sampleForecast(null,()=>changed))
  let current:UsageStatement|null=structuredClone(declaration)
  const reread=()=>current
  assert.equal(sampleForecast(declaration,reread).state,'forecast')
  current={...declaration,revision:2,quantity:500}
  unknown(sampleForecast(declaration,reread))
  assert.equal(sampleForecast(current,reread).state,'forecast')
  current=null
  unknown(sampleForecast(declaration,reread))
})

test('在庫側だけで停止・期限到達を確認しても購入側に反映し、同じ許諾版の申告は復活しない',()=>{
  for(const stopped of [{...permit,active:false},{...permit,untilMs:now}]){
    let permission:UsagePermission=permit
    let current:UsageStatement|null=structuredClone(declaration)
    let reads=0
    const read=()=>{
      reads++
      // The purchase-side reader clears its declaration upon seeing the stop.
      if(permission.active===false || permission.untilMs<=now)current=null
      return current
    }
    const forecast=(s:UsageStatement)=>sampleForecast(s,read,'none',()=>permission)
    assert.equal(forecast(declaration).state,'forecast')
    permission=stopped
    unknown(forecast(declaration))
    assert.equal(current,null)
    assert.equal(reads,2)
    permission=permit
    current=structuredClone(declaration) // Simulate a stale replica after withdrawal.
    unknown(forecast(declaration))
    permission={...permit,consentRevision:2}
    unknown(forecast(declaration))
    for(const revision of [1,2]){
      current={...declaration,consentRevision:2,revision}
      unknown(forecast(current))
    }
    current={...declaration,consentRevision:2,revision:3}
    assert.equal(forecast(current).state,'forecast')
    permission=stopped
    const before=reads
    unknown(forecast(declaration))
    assert.equal(reads,before)
    permission={...permit,consentRevision:2}
    assert.equal(forecast(current).state,'forecast')
  }
})

test('許諾の読取失敗や別法人・別担当の入力は撤回にせず、停止確定後の原本読取失敗では旧版を拒否する',()=>{
  let permission:UsagePermission|null=permit
  let failed=false,reads=0
  const read=()=>{
    reads++
    if(failed)throw Error('使用量の原本を取得できない')
    return declaration
  }
  const forecast=(s:UsageStatement=declaration)=>sampleForecast(s,read,'none',()=>permission)
  assert.equal(forecast().state,'forecast')
  for(const change of [{actorId:'別担当'},{clientId:'別法人'},{consentId:'別の許諾'},{evidenceId:'別の申告'},
    {packingRevision:'別の箱'},{consentRevision:0}]){
    permission={...permit,...change,active:false}
    unknown(forecast())
  }
  permission={...permit,active:false}
  unknown(forecast({...declaration,clientId:'別法人'}))
  permission=null
  unknown(forecast())
  unknown(sampleForecast(declaration,read,'none',()=>{throw Error('読取失敗')}))
  assert.equal(reads,1)
  permission=permit
  failed=true
  unknown(forecast())
  failed=false
  assert.equal(forecast().state,'forecast')
  permission={...permit,active:false}
  failed=true
  const result=forecast()
  assert.equal(result.state,'unknown')
  assert.match(result.reason,/停止.*失敗/)
  failed=false
  permission=permit
  unknown(forecast())
  assert.equal(sampleForecast(declaration,()=>declaration).state,'forecast')
})

test('再同意後は購入側の現行許諾と新申告だけを使い、同じ申告量でも旧予測を復活させない',()=>{
  let current:UsageStatement|null=structuredClone(declaration)
  let permission:UsagePermission|null=permit
  let reads=0
  const read=()=>{reads++;return current}
  const forecast=(notice:UsageStatement)=>sampleForecast(notice,read,'none',()=>permission)
  assert.equal(forecast(declaration).state,'forecast')
  // Revocation can arrive before the old declaration is removed from a cache.
  for(const changed of [null,{...permit,active:false},{...permit,actorId:'foreign'},{...permit,untilMs:now},
    {...permit,scope:'stock-item' as const},{...permit,fromMs:now+1},{...permit,specRevision:'another'}]){
    permission=changed
    unknown(forecast(declaration))
  }
  unknown(sampleForecast(declaration,read,'none',()=>{throw Error('missing grant')}))
  assert.equal(reads,3) // initial read, explicit stop and expiry at the boundary
  permission={...permit,consentRevision:2}
  const fresh={...declaration,consentRevision:2,revision:3}
  unknown(forecast(declaration))
  unknown(forecast(fresh))
  current=null
  unknown(forecast(fresh))
  current=fresh
  unknown(sampleForecast(fresh,read))
  const resumed=forecast(fresh)
  assert.equal(resumed.state,'forecast')
  assert.deepEqual([resumed.projection.origin.consentRevision,resumed.revision,resumed.confidence,
    resumed.quantity,resumed.action],[2,3,'reported',100,'review'])
  unknown(forecast(declaration))
  // Withdrawing just the statement still requires a new record under that grant.
  current=null
  unknown(forecast(fresh))
  current={...fresh,revision:5}
  unknown(forecast(fresh))
  assert.equal(forecast(current).state,'forecast')
  permission={...permission,evidenceId:'unassigned'}
  current={...current,evidenceId:'unassigned'}
  unknown(forecast(current))
})

test('梱包版の文字が同じでも実棚の原本と異なる入数、外寸、重量や出典では予測しない',()=>{
  for(const offer of [
    {...cupOffer,packing:{...carton,unitsPerCarton:200}},
    {...cupOffer,packing:{...carton,outerMm:{...carton.outerMm,height:320}}},
    {...cupOffer,packing:{...carton,grossGrams:1}},
    {...cupOffer,packing:{...carton,basis:{...carton.basis,reference:'changed'}}},
    {...cupOffer,product:{...paperCup,basis:{...paperCup.basis,reference:'changed'}}},
  ]){
    unknown(estimateUsage(buyer,offer,balance,declaredPlan,declaration,permit,now))
    assert.throws(()=>forecastReplenishment(buyer,offer,balance,plan),/梱包/)
  }
})

test('出庫の仮定・期間・原記録・返品や移動の除外が不明なら推定しない',()=>{
  for(const patch of [{complete:false},{transfersExcluded:false},{returnsExcluded:false},{assumption:null},
    {ids:['unknown']},{ids:[]},{quantity:80},{through:'2027-01-03'},{from:'2027-01-04'}]){
    const changed={...dispatch,...patch} as unknown as typeof dispatch
    unknown(estimateUsage(buyer,cupOffer,shipped,assumedPlan,changed,sampleAuthority(changed,dispatch),now))
  }
  unknown(estimateUsage(buyer,cupOffer,balance,assumedPlan,dispatch,sampleAuthority(dispatch,dispatch),now))
  unknown(estimateUsage(buyer,cupOffer,shipped,plan,dispatch,sampleAuthority(dispatch,dispatch),now))
})

test('全拠点の使用量で入荷予定を更新し、遅延が続いても同じ不足の案内を重複させない',async()=>{
  const db=new PGlite()
  try{
    await db.exec(await readFile('tests/fixtures/finance-exercise.sql','utf8'))
    let current:typeof plan=declaredPlan
    const record=(projection:Parameters<typeof recordSuggestion>[2],acknowledge=false)=>
      recordSuggestion(db,buyer,projection,acknowledge,()=>({offer:cupOffer,balance,plan:current,authority:permit,nowMs:now}))
    const forecast=(revision:number,eta:string)=>{
      current={...declaredPlan,revision,arrivals:[{...arrival,eta}]}
      const result=estimateUsage(buyer,cupOffer,balance,current,
        declaration,permit,now)
      assert.equal(result.state,'forecast')
      return result.projection
    }
    const expected=forecast(1,'2027-01-10')
    assert.equal(expected.stockoutOn,null)
    assert.equal((await record(expected)).opened,false)
    const delayed=forecast(2,'2027-01-15')
    const pair=await Promise.all([record(delayed),record(delayed)])
    assert.equal(pair.filter(s=>s.opened).length,1)
    assert.deepEqual([delayed.stockoutOn,delayed.reorderBy,delayed.quantity,delayed.action],
      ['2027-01-13','2027-01-05',50,'review'])
    const later=forecast(3,'2027-01-20')
    assert.ok(later.quantity>delayed.quantity)
    assert.equal((await record(later)).opened,false)
    await assert.rejects(record(delayed),/最新版/)
    await assert.rejects(record(later,true),/最新の提案/)
    assert.equal((await record(forecast(4,'2027-01-10'))).action,'watch')
    const latest=forecast(5,'2027-01-16')
    assert.equal((await record(latest)).opened,true)
    const latestPlan={...declaredPlan,revision:5}
    const withdrawn={...permit,record:null}
    await assert.rejects(withdrawEstimate(db,buyer,latestPlan,permit),/現在の利用停止/)
    await assert.rejects(withdrawEstimate(db,buyer,declaredPlan,withdrawn),/最新の提案/)
    await assert.rejects(withdrawEstimate(db,{...buyer,actorId:'foreign'},latestPlan,withdrawn),/現在の利用停止/)
    await withdrawEstimate(db,buyer,latestPlan,withdrawn)
    await withdrawEstimate(db,buyer,latestPlan,withdrawn)
    await assert.rejects(record(latest),/利用停止/)
    assert.deepEqual((await db.query('select projection,blocked_through from finance_exercise.suggestion')).rows,
      [{projection:null,blocked_through:5}])
  } finally {await db.close()}
})

test('利用停止は既に計算した次の版、原本の差替え、古い許諾での保存を拒否し、新規申告のみ再開する',async()=>{
  const db=new PGlite()
  try{
    await db.exec(await readFile('tests/fixtures/finance-exercise.sql','utf8'))
    const prepare=(revision:number,authority=permit)=>{
      const current={...declaredPlan,revision}
      const result=estimateUsage(buyer,cupOffer,balance,current,authority.record,authority,now)
      assert.equal(result.state,'forecast')
      return {value:result.projection,read:()=>({offer:cupOffer,balance,plan:current,authority,nowMs:now})}
    }
    const first=prepare(5),late=prepare(6)
    const save=(prepared:typeof first)=>recordSuggestion(db,buyer,prepared.value,false,prepared.read)
    await assert.rejects(recordSuggestion(db,buyer,first.value),/原本/)
    await save(first)
    const stopped={...permit,active:false,record:null}
    for(const patch of [{active:false},{record:null},{untilMs:now},
      {record:{...declaration,revision:2}},{record:{...declaration,quantity:301}}]){
      await assert.rejects(recordSuggestion(db,buyer,late.value,false,
        ()=>({...late.read(),authority:{...permit,...patch}})),/原本/)
    }
    await withdrawEstimate(db,buyer,first.read().plan,stopped)
    await assert.rejects(save(late),/利用停止/)
    await assert.rejects(save(prepare(7,{...permit,record:{...declaration,revision:3}})),/利用停止/)
    assert.deepEqual((await db.query('select projection,acknowledged_by from finance_exercise.suggestion')).rows,
      [{projection:null,acknowledged_by:null}])
    const renewed={...permit,consentRevision:2,record:{...declaration,consentRevision:2,revision:3}}
    assert.equal((await save(prepare(8,renewed))).opened,true)
    await assert.rejects(withdrawEstimate(db,buyer,{...declaredPlan,revision:9},stopped),/利用停止/)
    await withdrawEstimate(db,buyer,{...declaredPlan,revision:8},{...renewed,record:null,evidenceRevision:4})
    await assert.rejects(save(prepare(9,renewed)),/利用停止/)
    const sharedAgain={...renewed,record:{...renewed.record,revision:5}}
    assert.equal((await save(prepare(10,sharedAgain))).opened,true)
    await assert.rejects(save(prepare(11,renewed)),/利用停止|最新版/)
    assert.equal((await db.query<{projection:{revision:number}}>(
      'select projection from finance_exercise.suggestion')).rows[0].projection.revision,10)
    await withdrawEstimate(db,buyer,{...declaredPlan,revision:9},{...renewed,active:false,record:null})
    assert.deepEqual((await db.query('select projection,blocked_through from finance_exercise.suggestion')).rows,
      [{projection:null,blocked_through:10}])
  }finally{await db.close()}
})

test('販売実績でも許諾を読み直し、担当外の確認と取消後の旧提案へのアクセスを拒否する',async()=>{
  const db=new PGlite()
  try{
    await db.exec(await readFile('tests/fixtures/finance-exercise.sql','utf8'))
    const grant=sampleAuthority(observed,observed)
    const proposal=estimateUsage(buyer,cupOffer,balance,plan,observed,grant,now)
    assert.equal(proposal.state,'forecast')
    const read=()=>({offer:cupOffer,balance,plan,authority:grant,nowMs:now})
    const value=proposal.projection
    await assert.rejects(recordSuggestion(db,buyer,value),/原本/)
    await recordSuggestion(db,buyer,value,false,read)
    await assert.rejects(recordSuggestion(db,{...buyer,actorId:'another'},value,true,read),/原本/)
    await assert.rejects(recordSuggestion(db,buyer,value,true,()=>({...read(),nowMs:grant.untilMs})),/原本/)
    assert.equal((await recordSuggestion(db,buyer,value,true,read)).acknowledged,true)
    const stop={...grant,active:false,record:null}
    await assert.rejects(withdrawEstimate(db,{...buyer,actorId:'another'},plan,stop),/利用停止/)
    await withdrawEstimate(db,buyer,plan,stop)
    await assert.rejects(recordSuggestion(db,buyer,value,true,read),/利用停止/)
    await assert.rejects(recordSuggestion(db,buyer,{...value,revision:2},false,read),/利用停止/)
    const row=(await db.query<{projection:unknown;acknowledged_by:unknown;withdrawn_origin:unknown}>(
      'select projection,acknowledged_by,withdrawn_origin from finance_exercise.suggestion')).rows[0]
    assert.deepEqual(row,{projection:null,acknowledged_by:null,withdrawn_origin:{
      evidenceId:observed.evidenceId,revision:observed.revision,consentId:grant.consentId,
      consentRevision:grant.consentRevision,source:'pos',grantStopped:true}})
  }finally{await db.close()}
})

test('取消イベントの版で未保存の旧申告を遮断し、新たな共有後は古い取消を受け付けない',async()=>{
  const db=new PGlite()
  try{
    await db.exec(await readFile('tests/fixtures/finance-exercise.sql','utf8'))
    const prepare=(revision:number,planVersion:number)=>{
      const record={...declaration,quantity:300+revision,revision}
      const current={...declaredPlan,revision:planVersion}
      const authority=sampleAuthority(record)
      const result=estimateUsage(buyer,cupOffer,balance,current,record,authority,now)
      assert.equal(result.state,'forecast')
      return ()=>recordSuggestion(db,buyer,result.projection,false,
        ()=>({offer:cupOffer,balance,plan:current,authority,nowMs:now}))
    }
    const first=prepare(1,5),queued=prepare(2,6),fresh=prepare(4,7)
    await first()
    const stop={...permit,record:null,evidenceRevision:3}
    await withdrawEstimate(db,buyer,declaredPlan,stop)
    await withdrawEstimate(db,buyer,declaredPlan,stop)
    await assert.rejects(queued(),/利用停止/)
    assert.deepEqual((await db.query('select projection,blocked_through from finance_exercise.suggestion')).rows,
      [{projection:null,blocked_through:5}])
    assert.equal((await fresh()).opened,true)
    await assert.rejects(withdrawEstimate(db,buyer,{...declaredPlan,revision:9},stop),/履歴/)
    assert.equal((await fresh()).opened,false)
    await withdrawEstimate(db,buyer,{...declaredPlan,revision:7},{...permit,record:null})
    await assert.rejects(prepare(5,8)(),/利用停止/)
  }finally{await db.close()}
})

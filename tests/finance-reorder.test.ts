import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import type { ClientScope } from '../src/lib/contracts/work'
import { forecastReplenishment } from '../src/lib/finance/warehouse'
import { approvedDraft, reviewReorder, type DraftDecision, type ReorderSource } from '../src/lib/finance/reorder'
import { arrival, balance, plan } from './fixtures/finance-warehouse'
import { buyer, cupOffer, exerciseNow, order100, paperCup, priceBook, sales } from './fixtures/standard-cup'
import { recordSuggestion, withdrawEstimate } from './fixtures/finance-stock'
import { observed, sampleAuthority } from './fixtures/finance-usage'
import { estimateUsage } from '../src/lib/finance/usage'
import { openReorder, readReorder, storeReorder } from './fixtures/finance-reorder'

const {itemId}=plan
const dayMs=86400000, start=Date.parse(exerciseNow)
const day=(n:number)=>new Date(start+n*dayMs).toISOString().slice(0,10)
const permission={actorId:buyer.actorId,clientId:buyer.clientId,itemId,revision:1,
  active:true,until:'2027-01-12T00:00:00Z'}
const source:ReorderSource={
  order:order100,ref:{agreementId:order100.agreementId,dealId:order100.dealId,clientId:buyer.clientId,seq:order100.seq},
  line:{sku:plan.sku,specRevision:plan.specRevision,packingRevision:plan.packingRevision,unit:paperCup.unit,
    quantity:100,priceRevision:'original-price',design:null,delivery:{kind:'bulk',addressId:'customer-address'}},
  offer:cupOffer,balance,plan,permission,stopped:false,ordersVerified:true,
}
const requestId='10000000-0000-4000-8000-000000000091'
const otherId='10000000-0000-4000-8000-000000000092'
const projection=forecastReplenishment(buyer,cupOffer,balance,plan)
const clock=()=>start+1000
const setSource=(db:PGlite,row:ReorderSource)=>db.query(
  'insert into finance_exercise.repeat_source values ($1,$2,$3) on conflict(client_id,item_id) do update set snapshot=excluded.snapshot',
  [buyer.clientId,itemId,JSON.stringify(row)])
const count=async(db:PGlite)=>(await db.query<{n:number}>('select count(*)::int n from finance_exercise.repeat_draft')).rows[0].n
const readUsage=()=>sampleAuthority(observed,observed)
async function publish(db:PGlite,revision:number,consentRevision=1,acknowledge=false){
  const record={...observed,revision,consentRevision}
  const authority={...sampleAuthority(record,record),consentRevision}
  const current={...plan,revision}
  const result=estimateUsage(buyer,cupOffer,balance,current,record,authority,clock())
  assert.equal(result.state,'forecast')
  const saved=await recordSuggestion(db,buyer,result.projection,acknowledge,
    ()=>({offer:cupOffer,balance,plan:current,authority,nowMs:clock()}))
  if(acknowledge)assert.equal(saved.acknowledged,true)
  return authority
}
async function setup(db:PGlite) {
  await db.exec(await readFile('tests/fixtures/finance-exercise.sql','utf8'))
  await publish(db,plan.revision)
  await setSource(db,source)
  const review=await openReorder(db,buyer,itemId,clock,readUsage)
  const confirm:DraftDecision={kind:'approve-draft',requestId,reviewKey:review.reviewKey}
  return {review,confirm}
}

test('本人の再確認で注文全件の照合と入荷予定なしを区別。旧提案では欠測や受取遅れを埋めない',()=>{
  const review=(s:ReorderSource)=>reviewReorder(buyer,itemId,s,projection,clock())
  const before=structuredClone(source)
  const expected=review(source)
  assert.throws(()=>review({...source,ordersVerified:false}),/注文済みの入荷予定/)
  const incomplete=structuredClone(source)
  Reflect.deleteProperty(incomplete.plan.leadDays,'production')
  Reflect.deleteProperty(incomplete.plan,'arrivals')
  assert.throws(()=>review(incomplete),/所要日数（製造）.*入荷予定/)
  const late={...source,plan:{...plan,arrivals:[{...arrival,eta:day(-1)}]}}
  assert.throws(()=>review(late),/受取記録/)
  assert.throws(()=>reviewReorder({...buyer,actorId:'another'},itemId,late,projection,clock()),/再注文の担当/)
  assert.deepEqual(review(source),expected)
  assert.deepEqual(source,before)
})

test('注文済みの入荷遅延と消費増を判明日から反映し、7日以内の欠品を毎朝予測する',()=>{
  // A single episode. Each day closes AFTER that day's prediction. Unmet demand
  // is recorded separately and can never be fed back as actual consumption.
  const history=Array<number>(7).fill(10)
  const demand=[10,20,20,20,20]
  const rows=[]
  let free=80,short=0
  for(const [n,requested] of demand.entries()){
    const asOf=day(n)
    const known={...arrival,eta:n===0?day(5):day(11)}
    const counted=free+balance.stock.reserved_quantity
    const forecast=forecastReplenishment(buyer,cupOffer,{...balance,counted,
      stock:{...balance.stock,quantity_on_hand:counted,cartons_verified:false,updated_at:asOf+'T00:00:00Z'}},
    {...plan,asOf,revision:n+1,arrivals:[known],history:history.slice(-7).map((quantity,i)=>({
      ...plan.history[0],from:day(n-7+i),through:day(n-7+i),quantity,evidenceId:'day-'+(n-7+i),
    }))})
    const consumed=Math.min(free,requested)
    rows.push([asOf,forecast.total,forecast.stockoutOn,forecast.action])
    if(consumed<requested)short=requested-consumed
    free-=consumed
    history.push(consumed)
  }
  assert.deepEqual(rows,[
    [day(0),70,null,'watch'],[day(1),70,day(8),'review'],[day(2),80,day(6),'review'],
    [day(3),90,day(5),'review'],[day(4),100,day(4),'review'],
  ])
  assert.equal(short,10)
  assert.equal(rows.filter(([asOf,,on])=>!on || Date.parse(String(on))-Date.parse(String(asOf))>=7*dayMs).length,2)
})

test('受取確認のみ、別法人、担当外、営業、失効権限、停止と未確認の注文では下書きを作らない',async()=>{
  const db=new PGlite()
  try{
    const {review,confirm}=await setup(db)
    assert.equal(review.quantity,100)
    assert.equal(review.grossJpy,2787)
    assert.equal(review.expiresAt,start+dayMs)
    await publish(db,plan.revision,1,true)
    assert.equal(await count(db),0)
    for(const kind of ['acknowledge','decline'] as const)
      await assert.rejects(storeReorder(db,buyer,itemId,{...confirm,kind},clock,readUsage),/承認/)
    for(const stranger of [{...buyer,clientId:'other'},{...buyer,actorId:otherId},sales as unknown as ClientScope]){
      await assert.rejects(openReorder(db,stranger,itemId,clock,readUsage))
      await assert.rejects(storeReorder(db,stranger,itemId,confirm,clock,readUsage))
      await assert.rejects(readReorder(db,stranger,itemId,requestId,clock,readUsage))
    }
    await assert.rejects(storeReorder(db,buyer,itemId,confirm,()=>start-1,readUsage),/期限/)
    await assert.rejects(storeReorder(db,buyer,itemId,confirm,()=>start+dayMs,readUsage),/期限/)
    for(const change of [{permission:{...permission,active:false}},{permission:{...permission,until:exerciseNow}},
      {permission:{...permission,actorId:otherId}},{permission:{...permission,itemId:'other'}},
      {ordersVerified:false},{stopped:true},{plan:{...plan,consentActive:false}}]){
      await setSource(db,{...source,...change})
      await assert.rejects(storeReorder(db,buyer,itemId,confirm,clock,readUsage))
    }
    assert.equal(await count(db),0)
  }finally{await db.close()}
})

test('価格と仕様、納品先、原契約、消費の根拠、入荷の変化や提案の更新で旧承認を無効にする',async()=>{
  const db=new PGlite()
  try{
    const {confirm}=await setup(db)
    const changedPrice={...priceBook,tiers:priceBook.tiers.map(t=>({...t,grossJpy:t.grossJpy!+1}))}
    for(const change of [
      {offer:{...cupOffer,price:changedPrice}},
      {offer:{...cupOffer,price:{...priceBook,expiresAt:exerciseNow}}},
      {offer:{...cupOffer,price:null}},
      {permission:{...permission,revision:2}},
      {line:{...source.line,delivery:{kind:'bulk' as const,addressId:'another-address'}}},
      {line:{...source.line,specRevision:'another-spec'}},
      {line:{...source.line,packingRevision:'another-package'}},
      {order:{...order100,seq:2}},
      {order:null},
      {plan:{...plan,history:[{...plan.history[0],evidenceId:'changed'}]}},
      {plan:{...plan,arrivals:[arrival]}},
      {plan:{...plan,arrivals:[{...arrival,confidence:'tentative' as const}]}},
      {plan:{...plan,history:[{...plan.history[0],quantity:140}]}},
    ]){
      await setSource(db,{...source,...change})
      await assert.rejects(storeReorder(db,buyer,itemId,confirm,clock,readUsage))
    }
    await setSource(db,source)
    await publish(db,2)
    await assert.rejects(storeReorder(db,buyer,itemId,confirm,clock,readUsage),/提案/)
    assert.equal(await count(db),0)
  }finally{await db.close()}
})

test('倉庫の原本・入数・担当を再照合。受取確認と同じ受付の復旧だけでは下書きを増やさない',async()=>{
  const db=new PGlite()
  try{
    const {review,confirm}=await setup(db)
    await publish(db,plan.revision,1,true)
    const submit=()=>storeReorder(db,buyer,itemId,confirm,clock,readUsage)
    const receipt=(id=requestId)=>readReorder(db,buyer,itemId,id,clock,readUsage)
    const wrongPack={...source,offer:{...cupOffer,
      packing:{...balance.master.packing,unitsPerCarton:200}}}
    const unassigned={...source,permission:{...permission,actorId:''}}
    const evidence=async()=>{
      const {rows}=await db.query<{snapshot:ReorderSource;acknowledged_by:string;projection:typeof projection}>(
        'select snapshot,acknowledged_by,projection from finance_exercise.repeat_source '+
        'join finance_exercise.suggestion using(client_id,item_id) where client_id=$1 and item_id=$2',
        [buyer.clientId,itemId])
      assert.equal(rows.length,1)
      const {snapshot,acknowledged_by,projection:saved}=rows[0]
      assert.equal(acknowledged_by,buyer.actorId)
      assert.deepEqual(snapshot,source)
      const {stock,reservations,counted,master}=snapshot.balance
      const reserved=reservations.filter(r=>r.state==='held').reduce((n,r)=>n+r.quantity,0)
      assert.deepEqual([counted,stock.quantity_on_hand,reserved,stock.reserved_quantity],[100,100,20,20])
      assert.equal(saved.available,stock.quantity_on_hand-reserved)
      assert.deepEqual([saved.available,saved.total,saved.quantity],[80,70,100])
      assert.equal(saved.origin?.evidenceId,observed.evidenceId)
      assert.equal(snapshot.offer.packing?.unitsPerCarton,master.packing.unitsPerCarton)
      assert.equal(master.packing.unitsPerCarton,100)
    }
    await evidence()
    assert.deepEqual(await receipt(),{state:'review'})
    const missingRecord=()=>sampleAuthority(null,observed)
    await assert.rejects(storeReorder(db,buyer,itemId,confirm,clock),/販売記録と許諾の原本/)
    await assert.rejects(storeReorder(db,buyer,itemId,confirm,clock,missingRecord),/補充提案、販売記録/)
    assert.equal(await count(db),0)
    for(const [invalid,reason] of [[{...source,order:null},/承認済みの注文版/],
      [wrongPack,/補充提案、販売記録/],[unassigned,/再注文の担当/]] as const){
      await setSource(db,invalid)
      await assert.rejects(submit(),reason)
      assert.equal(await count(db),0)
      await setSource(db,source)
      assert.deepEqual(await openReorder(db,buyer,itemId,clock,readUsage),review)
    }
    const accepted=await submit()
    assert.equal(accepted.state,'new')
    assert.equal(await count(db),1)
    // After an interrupted reply the persisted draft is still protected.
    await assert.rejects(readReorder(db,buyer,itemId,requestId,clock),/販売記録と許諾の原本/)
    await assert.rejects(readReorder(db,buyer,itemId,requestId,clock,missingRecord),/補充提案、販売記録/)
    await setSource(db,wrongPack)
    await assert.rejects(receipt(),/補充提案、販売記録/)
    await setSource(db,unassigned)
    await assert.rejects(receipt(),/再注文の担当/)
    await setSource(db,source)
    assert.deepEqual(await receipt(),{state:'draft',...accepted.draft})
    assert.deepEqual(await submit(),{state:'existing',draft:accepted.draft})
    await assert.rejects(storeReorder(db,buyer,itemId,{...confirm,requestId:otherId},clock,readUsage),/受付番号/)
    assert.deepEqual(await receipt(otherId),{state:'review'})
    const stored=await db.query('select request_id,approver_id,decision,reviewed,draft from finance_exercise.repeat_draft')
    assert.deepEqual(stored.rows,[{request_id:requestId,approver_id:buyer.actorId,decision:confirm,
      reviewed:review,draft:accepted.draft}])
    await evidence()
  }finally{await db.close()}
})

test('顧客の明示承認から同時に1下書き。応答消失後の再起動は読取だけ。別番号でも増えない',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'bao-repeat-'))
  let db=new PGlite(dir)
  try{
    const {confirm}=await setup(db)
    assert.deepEqual(await readReorder(db,buyer,itemId,requestId,clock,readUsage),{state:'review'})
    assert.equal(await count(db),0)
    const submit=()=>storeReorder(db,buyer,itemId,confirm,clock,readUsage)
    const results=await Promise.all([submit(),submit()])
    assert.deepEqual(results.map(r=>r.state).sort(),['existing','new'])
    assert.equal(await count(db),1)
    await db.close()
    db=new PGlite(dir)
    const recovered=await readReorder(db,buyer,itemId,requestId,()=>start+dayMs,readUsage)
    assert.equal(recovered.state,'draft')
    assert.deepEqual(recovered.intent,{clientId:buyer.clientId,requestId,dealId:null,
      lines:[{...source.line,priceRevision:priceBook.priceRevision,quantity:100}]})
    assert.equal(recovered.next,'sales-review')
    await assert.rejects(storeReorder(db,buyer,itemId,{...confirm,requestId:otherId},clock,readUsage),/下書き/)
    await assert.rejects(storeReorder(db,buyer,itemId,{...confirm,reviewKey:'changed'},clock,readUsage),/承認/)
    await setSource(db,{...source,permission:{...permission,active:false}})
    await assert.rejects(readReorder(db,buyer,itemId,requestId,clock,readUsage))
    await setSource(db,{...source,plan:{...plan,revision:2}})
    const current=await publish(db,2)
    await assert.rejects(readReorder(db,buyer,itemId,requestId,clock,()=>current),/再計算/)
    const fresh=await openReorder(db,buyer,itemId,clock,()=>current)
    await assert.rejects(storeReorder(db,buyer,itemId,{...confirm,requestId:otherId,reviewKey:fresh.reviewKey},clock,()=>current),/下書き/)
    assert.equal(await count(db),1)
  }finally{await db.close();await rm(dir,{recursive:true,force:true})}
})

test('同意撤回時に補充用の消費履歴だけを消し、再同意しても旧下書きへのアクセスは戻らない',async()=>{
  const db=new PGlite()
  try{
    const {confirm}=await setup(db)
    const retrieve=()=>readReorder(db,buyer,itemId,requestId,clock,readUsage)
    const drafts=async()=>(await db.query('select * from finance_exercise.repeat_draft')).rows
    await storeReorder(db,buyer,itemId,confirm,clock,readUsage)
    const original=await drafts()
    assert.equal(original.length,1)
    assert.equal((await retrieve()).state,'draft')
    const authority=await publish(db,2)
    await withdrawEstimate(db,buyer,{...plan,revision:2},{...authority,active:false,record:null,evidenceRevision:3})
    await assert.rejects(retrieve(),/提案の正本/)
    const copy=(await db.query<{snapshot:ReorderSource}>('select snapshot from finance_exercise.repeat_source')).rows[0]
    assert.deepEqual(copy.snapshot,{...source,plan:{...plan,history:[],consentActive:false}})
    await publish(db,4,2)
    await assert.rejects(retrieve(),/許諾/)
    await setSource(db,{...source,plan:{...plan,revision:4}})
    await assert.rejects(retrieve(),/利用停止前/)
    await assert.rejects(readReorder(db,{...buyer,actorId:'another'},itemId,requestId,clock,readUsage),/担当/)
    assert.deepEqual(await drafts(),original)
  }finally{await db.close()}
})

test('現行の販売記録からは明示承認で下書き1件。許諾を再読できない場合は表示・保存・履歴参照を拒否',async()=>{
  const db=new PGlite()
  try{
    await db.exec(await readFile('tests/fixtures/finance-exercise.sql','utf8'))
    const grant=sampleAuthority(observed,observed)
    const projected=estimateUsage(buyer,cupOffer,balance,plan,observed,grant,clock())
    assert.equal(projected.state,'forecast')
    await recordSuggestion(db,buyer,projected.projection,false,
      ()=>({offer:cupOffer,balance,plan,authority:grant,nowMs:clock()}))
    await setSource(db,source)
    const allowed=()=>grant
    const stopped=()=>({...grant,active:false,record:null})
    await assert.rejects(openReorder(db,buyer,itemId,clock),/許諾/)
    const review=await openReorder(db,buyer,itemId,clock,allowed)
    const confirm:DraftDecision={kind:'approve-draft',requestId,reviewKey:review.reviewKey}
    await assert.rejects(storeReorder(db,buyer,itemId,confirm,clock,stopped),/許諾/)
    assert.equal(await count(db),0)
    assert.equal((await storeReorder(db,buyer,itemId,confirm,clock,allowed)).state,'new')
    assert.equal((await readReorder(db,buyer,itemId,requestId,clock,allowed)).state,'draft')
    for(const read of [undefined,()=>null,stopped,()=>({...grant,actorId:'foreign'}),
      ()=>({...grant,record:null}),()=>({...grant,record:{...observed,revision:2}}),
      ()=>({...grant,record:{...observed,evidenceId:'different'},evidenceId:'different'}),
      ()=>({...grant,consentRevision:2,record:{...observed,consentRevision:2}}),
      ()=>({...grant,untilMs:clock()})]){
      await assert.rejects(openReorder(db,buyer,itemId,clock,read),/許諾/)
      await assert.rejects(storeReorder(db,buyer,itemId,confirm,clock,read),/許諾/)
      await assert.rejects(readReorder(db,buyer,itemId,requestId,clock,read),/許諾/)
    }
    await assert.rejects(readReorder(db,buyer,itemId,requestId,()=>start+dayMs,
      ()=>({...grant,untilMs:start+dayMs})),/許諾/)
    assert.equal(await count(db),1)
  }finally{await db.close()}
})

async function legacy(db:PGlite){
  await db.exec(await readFile('tests/fixtures/finance-exercise.sql','utf8'))
  await recordSuggestion(db,buyer,projection)
  await setSource(db,source)
  // Reconstruct an approval issued before the origin was retained.
  const {reviewKey}=reviewReorder(buyer,itemId,source,projection,clock())
  return {kind:'approve-draft',requestId,reviewKey} as const
}

test('旧提案は出所のない数量を現行の許諾に結び直さない。撤回の受付は残す',async()=>{
  const db=new PGlite()
  try{
    const confirm=await legacy(db)
    const stopped={...sampleAuthority(null,observed),active:false}
    for(const read of [undefined,()=>null,()=>stopped,readUsage]){
      await assert.rejects(openReorder(db,buyer,itemId,clock,read),/再計算/)
      await assert.rejects(storeReorder(db,buyer,itemId,confirm,clock,read),/再計算/)
      await assert.rejects(readReorder(db,buyer,itemId,requestId,clock,read),/再計算/)
    }
    await assert.rejects(recordSuggestion(db,buyer,projection,true),/再計算/)
    await assert.rejects(recordSuggestion(db,buyer,{...projection,revision:2}),/再計算/)
    await assert.rejects(withdrawEstimate(db,{...buyer,actorId:'foreign'},plan,
      {...stopped,actorId:'foreign'}),/旧提案/)
    await withdrawEstimate(db,buyer,plan,stopped)
    await assert.rejects(storeReorder(db,buyer,itemId,confirm,clock),/正本/)
    await assert.rejects(recordSuggestion(db,buyer,{...projection,revision:4}),/利用停止/)
    assert.equal(await count(db),0)
  }finally{await db.close()}
})

test('旧形式の承認済み下書きは再計算後も再表示・再利用せず、元記録を残す',async()=>{
  const db=new PGlite()
  try{
    const decision=await legacy(db)
    const {review,draft}=approvedDraft(buyer,itemId,source,projection,clock(),decision)
    await db.query('insert into finance_exercise.repeat_draft values ($1,$2,$3,$4,$5,$6,$7,$8)',
      [buyer.clientId,itemId,requestId,buyer.actorId,new Date(clock()).toISOString(),
        JSON.stringify(decision),JSON.stringify(review),JSON.stringify(draft)])
    const old=async()=>(await db.query('select * from finance_exercise.repeat_draft')).rows
    const before=await old()
    assert.equal(before.length,1)
    for(const read of [undefined,()=>null,()=>({...readUsage(),active:false}),readUsage])
      await assert.rejects(readReorder(db,buyer,itemId,requestId,clock,read),/再計算/)
    const authority=await publish(db,2)
    await setSource(db,{...source,plan:{...plan,revision:2}})
    const fresh=await openReorder(db,buyer,itemId,clock,()=>authority)
    assert.equal(fresh.quantity,review.quantity)
    assert.notEqual(fresh.reviewKey,review.reviewKey)
    await assert.rejects(storeReorder(db,buyer,itemId,decision,clock,()=>authority),/承認/)
    await assert.rejects(readReorder(db,buyer,itemId,requestId,clock,()=>authority),/再計算/)
    assert.deepEqual(await old(),before)
  }finally{await db.close()}
})

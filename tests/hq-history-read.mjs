// Isolated comparison from a visible order to an unsubmitted quote or a
// draft. The offline HTML has no connection to the database. The test joins
// its committed checkout evidence to the private recipient exactly once.
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {PGlite} from '@electric-sql/pglite'
import portal from '../src/lib/portal/customer-workspace.ts'
import history from '../src/lib/commerce/history.ts'
import drafts from '../src/lib/commerce/draft.ts'
import checkout from '../src/lib/commerce/checkout.ts'
import standard from './fixtures/standard-cup.ts'
import cases from './fixtures/commerce-db.ts'
import sample from './fixtures/commerce-history.ts'
import {prepareHistory} from './previews/hq-history-data.mjs'

const {order100,buyer}=standard
const {clientId,dealId}=order100

// Reuse the actual portal list query. The account, DB identity, calendar,
// shipping and paging transport are fixtures, not login or live RLS evidence.
async function setup(db){
  await cases.prepareCase(db)
  const file=new URL('../supabase/migrations/036_portal_extensions.sql',import.meta.url)
  const sql=await readFile(file,'utf8')
  const list=sql.match(/create or replace function public\.portal_my_deals\(\)[\s\S]*?\$\$;/g)
  assert.equal(list?.length,1)
  await db.exec(`
    alter table deals add column deal_code text,add column deal_name text,
      add column desired_delivery_date date,add column last_activity_at timestamptz;
    create function my_client_id() returns uuid language sql stable as $$
      select client_id from exercise_access where actor_id='${buyer.actorId}'
    $$;
    ${list[0]}
  `)
  await db.query(`insert into deals(id,client_id,deal_code,simple_status,archived_at) values
    ($1,$2,'CUP','delivered',null),
    (gen_random_uuid(),gen_random_uuid(),'OTHER','delivered',null),
    (gen_random_uuid(),$2,'ARCHIVED','delivered',now())`,[dealId,clientId])
}

async function workspace(tx){
  const {rows:[{visible}]}=await tx.query('select public.portal_my_deals() as visible')
  assert.deepEqual(visible.map(d=>d.id).sort(),[dealId,cases.caseId].sort())
  const account={section:'account',id:'account',company_id:clientId,ordinal:0,
    payload:{id:buyer.actorId,profileId:buyer.actorId,role:'client',company:'DEMO',orders:[],dateMode:'unavailable'}}
  const data=[account,...visible.map((d,i)=>({section:'deal',id:'deal:'+d.id,company_id:clientId,ordinal:i+1,
    payload:{...d,document:null}}))]
  const result=await portal.customerWorkspace({rpc(name,params,options){
    assert.deepEqual([name,params,options],['phase1_customer_workspace',{p_dates:true},{count:'exact'}])
    return {order(){return this},range(start,end){
      return {data:data.slice(start,end+1),count:data.length,error:null}
    }}
  }})
  assert.equal(result.deals.find(d=>d.id===dealId)?.deal_code,'CUP')
  return result
}

export async function historyFixture(t,expired){
  const db=new PGlite()
  t.after(()=>db.close())
  await setup(db)
  const {sourceId,sources,state,counts}=sample.historyFixture()
  const {line,expiredAt}=prepareHistory()
  assert.deepEqual(state.order,order100)
  assert.deepEqual(state.signed.line,line)
  if(expired)sample.setDeadline(state,expiredAt)
  const originals=async()=>structuredClone([state.order,state.basis,state.signed,
    (await db.query('select * from deals order by id')).rows])
  const before=await originals()
  const saved=async()=>(await db.query('select draft from exercise_review')).rows
  // Switch only the synthetic viewer. Neither the assignment nor its
  // database permissions are edited when testing a denied handoff.
  let scope=buyer
  // All recipient reads share the same local SQL transaction as the case.
  const transact=run=>db.transaction(tx=>{
    const bound=cases.caseTransaction({transaction:op=>op(tx)},{scope,catalog:()=>state.choices,factoryNow:()=>state.now})
    return bound(caseTx=>run({...caseTx,...sources,workspace(){
      counts.workspace++
      return workspace(tx)
    }}))
  })
  const view=await history.reviewHistory(transact,sourceId)
  assert.deepEqual(await saved(),[])
  if(expired)assert.deepEqual(view,{state:'quote',reason:'有効な価格を再確認してください',
    reference:{designRevision:'D1',quantity:100}})
  else{
    assert.equal(view.state,'ready')
    assert.deepEqual(view.line,line)
    assert.equal(view.totalJpy,2787)
  }
  const verifyDraft=async receipt=>{
    assert.equal(receipt.dealId,cases.caseId)
    const {fingerprint}=receipt
    const entries=await saved()
    assert.equal(entries.length,1)
    const {draft}=entries[0]
    assert.deepEqual([draft.state,draft.dealId,draft.requestId,draft.lines,draft.fingerprint],
      ['checked',cases.caseId,receipt.requestId,[line],fingerprint])
    assert.doesNotMatch(JSON.stringify(draft),/agreementId|offerId|invoice|reservation|payment_conditions|grossJpy/)
    return entries
  }
  return {view,saved,counts,verifyDraft,expire:()=>sample.setDeadline(state,expiredAt),
    freshView:()=>history.reviewHistory(transact,sourceId),
    unassignedViewer:()=>{scope={...buyer,actorId:'10000000-0000-4000-8000-000000000141'}},
    verifyOriginal:async()=>assert.deepEqual(await originals(),before)}
}

export async function openCase(t,expired){
  const {view,saved,counts,verifyDraft,verifyOriginal}=await historyFixture(t,expired)
  return async(page,trace)=>{
    if(expired){
      assert.equal(trace.reserved,undefined)
      const text=await page.locator('main').innerText()
      assert.ok(text.includes('デザイン '+view.reference.designRevision))
      assert.match(text,/希望数量\s*100個/)
      assert.doesNotMatch(text,/2,787|¥|確認を完了/)
      assert.deepEqual(await saved(),[])
    }else{
      const {pending,payment,lines}=trace.reserved
      assert.equal(lines.length,1)
      assert.deepEqual(lines[0].selection,view.line)
      assert.equal(payment,'transfer')
      const intent={clientId,dealId:null,requestId:pending.requestId,lines:[lines[0].selection]}
      const fingerprint=pending.fingerprint
      assert.equal(pending.selection,await drafts.reviewFingerprint({stamp:checkout.selectionKey(intent.lines)}))
      assert.deepEqual(trace.accepted,[pending.selection])
      const receipt=await view.accept(intent,{payment,fingerprint})
      assert.deepEqual(receipt,{state:'review',dealId:cases.caseId,requestId:pending.requestId,fingerprint})
      const entries=await verifyDraft(receipt)
      assert.deepEqual(await view.status(pending.requestId),receipt)
      assert.deepEqual(await saved(),entries)
    }
    await verifyOriginal()
    for(const key of ['workspace','basis','agreement','agreedLine','supply'])assert.equal(counts[key],expired?1:5)
    return {reads:{...counts},confirmedDrafts:(await saved()).length,lookups:expired?0:1,
      orderApprovals:0,originalUnchanged:true}
  }
}

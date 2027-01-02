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
const peerId='10000000-0000-4000-8000-000000000151'
const peerKeys={dealId:peerId,agreementId:'10000000-0000-4000-8000-000000000152',
  offerId:'10000000-0000-4000-8000-000000000153'}

async function setup(db,paired){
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
  if(paired)await db.query(`insert into deals(id,client_id,deal_code,simple_status,archived_at) values
    ($1,$2,'SECOND','delivered',null)`,[peerId,clientId])
}

// The list SQL does not include a shipment or a calendar. Only the portal
// rehearsal adds a synthetic, fully inspected plan to the workspace input.
// Let #9 derive both the customer-facing action and the public dates.
function inspectedDelivery(visible,{quantity,unit},today){
  const pending={desiredOn:null,firstForecastOn:null,originalOn:null,agreedOn:null,
    etaOn:null,etaFrom:null,actualOn:null,proposedOn:null,updatedAt:null,nextUpdateAt:null,
    risk:false,openCount:0,next:null,partial:false,planCount:0,receivedCount:0}
  const dates={[cases.caseId]:pending,[dealId]:{...pending,actualOn:today,planCount:1,receivedCount:1}}
  const plan={id:'10000000-0000-4000-8000-000000000144',shipping_ref:'便A',updated:standard.exerciseNow,
    quantity,delivered:true,accepted:quantity,held:0,history:[],next:null,document:false}
  const order={case_id:dealId,id:'10000000-0000-4000-8000-000000000143',actor:'client',
    item_name:standard.paperCup.name,unit,quantity,proof:null,plans:[plan]}
  // Presentation metadata missing from the two minimal exercise rows.
  visible.find(d=>d.id===dealId).deal_name=order.item_name
  Object.assign(visible.find(d=>d.id===cases.caseId),{deal_code:'NEXT',deal_name:'紙カップの追加見積'})
  for(const deal of visible)deal.last_activity_at=standard.exerciseNow
  const orders=[order]
  const peer=visible.find(d=>d.id===peerId)
  if(peer){
    assert.equal(peer.deal_code,'SECOND')
    peer.deal_name=order.item_name
    dates[peerId]={...dates[dealId]}
    orders.push({...order,case_id:peerId,id:'10000000-0000-4000-8000-000000000154',
      plans:[{...plan,id:'10000000-0000-4000-8000-000000000155',shipping_ref:'便B'}]})
  }
  return {orders,dateMode:'inline',dates}
}

async function workspace(tx,delivery,paired){
  const {rows:[{visible}]}=await tx.query('select public.portal_my_deals() as visible')
  assert.deepEqual(visible.map(d=>d.id).sort(),[dealId,cases.caseId,...(paired?[peerId]:[])].sort())
  const account={section:'account',id:'account',company_id:clientId,ordinal:0,
    payload:{id:buyer.actorId,profileId:buyer.actorId,role:'client',company:'DEMO',
      ...delivery(visible)}}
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

// The same lines and price can belong to another order or a new signed revision.
function signedVersion(state,keys){
  const order=structuredClone({...state.order,...keys})
  const basis=structuredClone({...state.basis,ref:{...state.basis.ref,...keys}})
  const signed=structuredClone({...state.signed,ref:{...state.signed.ref,...keys}})
  const {clientId,dealId,agreementId,seq}=order
  return {originals:[order,basis,signed],readers:{
    async basis(scope,id){
      assert.deepEqual([scope,id],[buyer,dealId])
      return structuredClone(basis)
    },
    async agreement(scope,ref){
      assert.deepEqual([scope,ref],[buyer,{clientId,dealId,agreementId,seq}])
      return structuredClone(order)
    },
    async agreedLine(scope,ref){
      assert.deepEqual([scope,ref],[buyer,signed.ref])
      return structuredClone(signed)
    },
  }}
}

async function historyCase(t,expired,withPortal,paired=false){
  const db=new PGlite()
  t.after(()=>db.close())
  await setup(db,paired)
  const {sourceId,sources,state,counts}=sample.historyFixture()
  const {line,expiredAt}=prepareHistory()
  assert.deepEqual(state.order,order100)
  assert.deepEqual(state.signed.line,line)
  if(expired)sample.setDeadline(state,expiredAt)
  const peer=paired?signedVersion(state,peerKeys):null
  const next=signedVersion(state,{agreementId:'10000000-0000-4000-8000-000000000154',seq:order100.seq+1})
  let published=false
  const originals=async()=>structuredClone([state.order,state.basis,state.signed,peer?.originals,next.originals,
    (await db.query('select * from deals order by id')).rows,
    (await db.query('select * from exercise_access order by actor_id')).rows])
  const before=await originals()
  const saved=async()=>(await db.query('select draft from exercise_review')).rows
  // Switch only the synthetic viewer. Neither the assignment nor its
  // database permissions are edited when testing a denied handoff.
  let scope=buyer
  const today=new Date(state.now).toLocaleDateString('sv-SE',{timeZone:'Asia/Tokyo'})
  let incomplete=false
  const delivery=visible=>{
    if(!withPortal)return {orders:[],dateMode:'unavailable'}
    const result=inspectedDelivery(visible,line,today)
    if(incomplete)result.dates[dealId].receivedCount=0
    return result
  }
  // Disturb only the current readers. Never edit the original, signed line
  // or stored assignment. Expiring a quote cannot restore rights or fees.
  let newer=false,withdrawn=false,missingFee=false
  const catalog=()=>!withdrawn&&!missingFee?state.choices:state.choices.map(shop=>{
    if(shop.design?.id!==line.design.id)return shop
    return {...shop,design:withdrawn?{...shop.design,rights:'pending'}:shop.design,
      rates:missingFee?{...shop.rates,direct:null}:shop.rates}
  })
  const agreement=async(viewer,ref)=>{
    const order=await sources.agreement(viewer,ref)
    return newer?{...order,seq:order.seq+1}:order
  }
  // All recipient reads share the same local SQL transaction as the case.
  const transact=run=>db.transaction(tx=>{
    const bound=cases.caseTransaction({transaction:op=>op(tx)},{scope,catalog,factoryNow:()=>state.now})
    return bound(caseTx=>run({...caseTx,...sources,agreement,...(published?next.readers:{}),async workspace(){
      counts.workspace++
      if(withPortal && (scope.actorId!==buyer.actorId || scope.clientId!==buyer.clientId))return null
      return workspace(tx,delivery,paired)
    }}))
  })
  const shared={transact,sourceId,saved,verifyOriginal:async()=>assert.deepEqual(await originals(),before),
    expire:()=>sample.setDeadline(state,expiredAt),
    unassignedViewer:()=>{scope={...scope,actorId:'10000000-0000-4000-8000-000000000141'}}}
  if(!withPortal)return {...shared,counts,line}
  const props=()=>transact(async tx=>{
    const current=await tx.current()
    assert.ok(current,'顧客の担当を確認できません')
    const {actorId,companyId,company,items,requests,inbound,outbound,deals,dates}=await tx.workspace()
    assert.deepEqual([actorId,companyId],[current.scope.actorId,current.scope.clientId])
    assert.equal(dates.error,null)
    return {actorId,companyId,clientName:company,items,requests,inbound,outbound,deals,dates,today,asOf:state.now}
  })
  const sibling=peer?{sourceId:peerId,transact:run=>transact(tx=>run({...tx,...peer.readers}))}:null
  return {...shared,buyer,workspace:props,sibling,
    restoreViewer:()=>{scope={...scope,actorId:buyer.actorId}},
    changeCompany:()=>{scope={...scope,clientId:'10000000-0000-4000-8000-000000000142'}},
    restoreCompany:()=>{scope={...scope,clientId:buyer.clientId}},
    changeAgreement:()=>{newer=true},restoreAgreement:()=>{newer=false},
    publishAgreement:()=>{published=true},
    withholdReceipt:()=>{incomplete=true},restoreReceipt:()=>{incomplete=false},
    withdrawRights:()=>{withdrawn=true},removeFee:()=>{missingFee=true}}
}

export async function portalFixture(t,expired=false,paired=false){
  return historyCase(t,expired,true,paired)
}

export async function historyFixture(t,expired){
  const {transact,sourceId,saved,verifyOriginal,expire,unassignedViewer,counts,line}=await historyCase(t,expired,false)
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
  return {view,saved,counts,verifyDraft,expire,unassignedViewer,verifyOriginal,
    freshView:()=>history.reviewHistory(transact,sourceId)}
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

import assert from 'node:assert/strict'
import test from 'node:test'
import { createClient } from '@supabase/supabase-js'
import type { Transaction } from '../src/lib/growth/crm-save'
import { connectAssignedSales, createAssignedSalesCase } from '../src/lib/growth/sales-owner'
import { createPartnerDesk } from '../src/lib/growth/partner'
import { createOperationsInbox } from '../src/lib/growth/operations-inbox'
import { caseOperationSource } from '../src/lib/growth/case-operations'
import { bindSalesOperation, createCaseNext, readCaseSalesRecord, type CaseOperationSource, type SalesOperationSource } from '../src/lib/growth/operations-sales'
import { id, mockPlanner, pilot, reviewer } from './fixtures/growth'
import { exerciseNow, lead, sales } from './fixtures/standard-cup'

const owner=sales.actorId,dealId=id(320),dueOn='2027-02-04',nextAction='元の案件で紙カップの数量を確認'
const target={dealId,lead:{...lead,version:3},requestId:id(321),evidenceVersion:1}
const assignment={ownerId:owner,target,requestId:id(322),reviewerId:reviewer.actorId}
// Pinned #9 request for the synthetic handoff; never selected by the caller.
const scheduleId='c613deb3-d65b-8575-aaf8-271eedf6a2ad'
const version=4
const assigned={...assignment,requestId:id(323),target:{...target,lead:{...lead,version}}}

const candidate={request_id:id(340),lead_id:lead.leadId,deal_id:dealId,owner_id:owner as string,
  action:'candidate',version:5,term_revision:1}
const cancel={...candidate,request_id:id(341),action:'cancel_candidate',version:6}

// Synthetic projections only. No actual account, writer or queue.
function example(){
  const live=new AbortController()
  const grants:AbortController[]=[]
  const state={role:'sales',terms:null as number|null,selected:null as number|null,events:[] as (typeof candidate)[],
    eventReads:0,observe:()=>{},company:lead.clientId as string,owner:owner as string,actor:owner as string,unresolved:false,stop:false,history:true,
    dealId,current:false,receipt:true,attempts:0,jobId:'41',opening:target.requestId,revision:version,cases:1,available:true,
    handed:true,proof:true,scheduleId:scheduleId as string|null,scheduled:dueOn,evidenceVersion:1,readSchedule:false,afterSchedule:()=>{},
    duringIntake:()=>{},
    reads:0,snapshots:0,origins:0,channel:'assisted',source:'web',linked:lead.leadId as string,changed:()=>{},unexpected:[] as string[]}
  const client=createClient('https://operations.invalid','synthetic',{
    accessToken:async()=>null,global:{async fetch(input){
      const url=new URL(String(input)),table=url.pathname.split('/').pop()!,params=url.searchParams
      const decision=state.stop?'stopped':'allowed'
      if(table==='phase1_handoff_details'){
        if(++state.snapshots===2)state.changed()
        return Response.json({audience:'staff',readonly:false,dates:[],moreDates:false,dateId:null,
          unresolvedParties:state.unresolved?['client']:[],tasks:[],recent:[],staff:[],scopes:[],notices:[],
          lastChat:{},proposalNotice:null,summary:{desiredOn:null,firstForecastOn:null,originalOn:null,
            agreedOn:null,etaOn:null,etaFrom:null,actualOn:null,proposedOn:null,updatedAt:exerciseNow,
            nextUpdateAt:null,risk:false,partial:false,planCount:0,receivedCount:0,criteriaClient:lead.clientId,
            openCount:0,next:null}})
      }
      if(table==='phase1_followup_review'||table==='factory_purchase_orders')
        return Response.json([],{headers:{'Content-Range':'*/0'}})
      if(table==='phase1_lead_growth'){
        state.duringIntake()
        return Response.json(decision)
      }
      // A POST RPC with maybeSingle returns the one row, unlike a table GET.
      if(table==='sales_lead_companies_v1')return Response.json({id:lead.clientId})
      if(table==='phase1_lead_evidence')return Response.json({leadVersion:state.revision,revision:state.evidenceVersion,
        contacts:[{id:lead.contactId,tag:'合成連絡先'}],decision,history:[{revision:1,stopped:false,
          data:{contact_id:lead.contactId,contact_tag:'合成連絡先',brand_id:null,address_id:null}}]})
      if(table==='sales_lead_events'&&!params.get('deal_id')){
        return params.has('action')?Response.json([{request_id:state.opening,version:1,actor_id:owner,
          action:'open',created_at:exerciseNow,deal_id:null},{action:'start',version:2,created_at:exerciseNow,deal_id:null}],
          {headers:{'Content-Range':'0-1/2'}}):Response.json([{owner_id:owner,version:state.revision}],{headers:{'Content-Range':'0-0/'+state.revision}})
      }
      if(table==='sales_lead_events'&&params.get('action')==='in.(candidate,cancel_candidate)'){
        assert.equal(params.get('lead_id'),'eq.'+lead.leadId)
        assert.equal(params.get('deal_id'),'eq.'+dealId)
        assert.equal(params.get('order'),'version.desc')
        assert.equal(params.get('limit'),'2')
        assert.doesNotMatch(params.get('select')!,/note|next_action|rate|cost|contact|payment/)
        state.eventReads++
        state.observe()
        return Response.json(state.events)
      }
      if(table==='sales_lead_deals'&&params.get('select')==='lead_id,channel,term_revision')state.origins++
      const rows:Record<string,unknown>={
        profiles:{role:state.role},sales_lead_deals:{term_revision:state.terms,lead_id:state.linked,channel:state.channel,linked_by:owner,linked_at:exerciseNow},
        sales_leads:{version:state.revision,created_by:owner,created_at:exerciseNow,qualified_at:exerciseNow},
        sales_lead_events:{version:3,actor_id:owner,action:'project',created_at:exerciseNow},
        sales_lead_queue:{owner_id:state.owner,source:state.source,client_id:lead.clientId,version:state.revision,phase:'deal',
          due_on:dueOn,case_count:state.cases,company_key:'社外秘・合成会社名'},
        deals:{id:dealId,brand_id:null,client_id:state.company,contact_id:lead.contactId,sales_user_id:owner,
          updated_at:exerciseNow,archived_at:null},
        sales_lead_cases:{archived:false,mismatched:false,missing_evidence:false,quoted:false,agreed:false,
          linked_at:exerciseNow,term_revision:state.selected,referral_check:state.selected?'waiting':null},
      }
      if(!rows[table])state.unexpected.push(table)
      return Response.json([rows[table]])
    }},
  })
  const db={
    async query<T>(sql:string,args:unknown[]=[]){
      const one=(row:unknown)=>({rows:[structuredClone(row)] as T[]})
      if(sql.includes('k.payload as assignment')){
        assert.deepEqual(args,[owner,dealId])
        if(state.owner!==owner||state.dealId!==dealId)return {rows:[]}
        if(sql.includes("k.result->>'followId'")){
          assert.match(sql,/j\.request_id=k\.id.*j\.owner_id=auth\.uid\(\)/)
          assert.match(sql,/"withdrawn":false/)
          assert.match(sql,/jsonb_typeof\(j.sales_archive->'handed'\)='number'/)
          assert.match(sql,/btrim\(k.result->>'deliveryEvidence'\)<>''/)
          return state.handed&&state.proof?one({assignment,registered:true}):{rows:[]}
        }
        return state.current?one({assignment:state.revision===3?assignment:assigned,registered:true}):{rows:[]}
      }
      if(sql.includes('j.request_id::text as handoff')){
        assert.deepEqual(args,[assignment.requestId,assignment,dealId,owner,reviewer.actorId])
        assert.match(sql,/j\.owner_id=auth\.uid\(\)/)
        assert.match(sql,/"withdrawn":false/)
        assert.doesNotMatch(sql,/for update|save_sales_lead|insert into|update bao/i)
        return state.handed?one({handoff:assignment.requestId,schedule:state.scheduleId}):{rows:[]}
      }
      if(sql.includes('bao_evidence.pin_sales_scope'))return one({id:assigned.requestId})
      if(sql.includes('from public.profiles reviewer'))return one({ok:true})
      if(sql.includes('as live from bao_jobs.work')){
        assert.deepEqual(args,[owner,assigned.requestId,lead.leadId,version])
        return state.receipt?one({id:state.jobId,owner_id:owner,kind:'draft',request_id:assigned.requestId,
          source_id:lead.leadId,revision:version,status:'queued',attempts:state.attempts,lease_until:null,result_id:null,
          started:null,finished:Date.parse(exerciseNow),live:null}):{rows:[]}
      }
      if(sql.includes('as lead, o.request_id'))return one({...target,lead:{...lead,version:state.revision}})
      if(sql.includes('from sales_lead_queue q'))return state.opening===args[2]&&state.revision===args[7]
        ?one({owner:state.owner,evidenceVersion:1,recordedAt:exerciseNow,permission:state.stop?'stopped':'allowed',
          agreed:false}):{rows:[]}
      if(sql.includes('select e.next_action,e.due_on::text')){
        assert.deepEqual(args.slice(1,4),[owner,lead.leadId,version])
        state.readSchedule=true
        return state.history?one({next_action:nextAction,due_on:state.scheduled}):{rows:[]}
      }
      state.unexpected.push('SQL')
      throw Error('対象外の操作')
    },
    transaction<T>(run:(tx:Transaction)=>Promise<T>){return run(db)},
  }
  const forbidden=async():Promise<never>=>{state.unexpected.push('受付・原稿');throw Error('照会専用')}
  const source={db,policy:pilot,planner:mockPlanner,current(){
    const grant=new AbortController()
    grants.push(grant)
    return AbortSignal.any([live.signal,grant.signal])
  },budget:forbidden,
    evidence:forbidden,expense:forbidden,delivery:forbidden}
  const resolve:SalesOperationSource=async(staff,selected)=>{
    state.reads++
    assert.deepEqual([staff.actor,selected],[owner,dealId])
    if(!state.available)return null
    return source
  }
  const login=async()=>{
    if(state.readSchedule)state.afterSchedule()
    return {actor:state.actor,db:client}
  }
  return {state,live,grants,source,resolve,login,registration:()=>createPartnerDesk(null,login)(dealId),read:()=>createOperationsInbox({sales:bindSalesOperation(resolve)},login).next(dealId),
    receipts:()=>createAssignedSalesCase(async(staff,id)=>{
      const issued=await resolve(staff,id)
      return issued&&{...issued,delivery:null}
    },login)({action:'receipts',dealId}),
    lookup:()=>createAssignedSalesCase(resolve,login)({action:'lookup',dealId}),
    ordinary:()=>createOperationsInbox({},login).next(dealId),
    page:(route:'assigned'|'ordinary'|'bound',selected:string=dealId)=>createCaseNext(
      route==='ordinary'?null:route==='assigned'?resolve:
        connectAssignedSales({...source,dealId,ownerId:owner,delivery:null}).runtime,
      login,{includeOrigin:true})(selected),
    assigned:()=>createCaseNext(resolve,login)(dealId),directory:()=>createCaseNext(null,login)(dealId)}
}

test('営業受付 | 引取と予定の保存を別々に確認。記録権・送信照会なしで同じ受付だけを再読',async()=>{
  const f=example()
  const handoff={state:'saved',requestId:assignment.requestId}
  Object.assign(f.state,{current:true,revision:3,scheduleId:null})
  assert.deepEqual(await f.receipts(),{state:'receipts',handoff,schedule:{state:'unknown',requestId:null}})
  const reopen=()=>readCaseSalesRecord(dealId,()=>f.resolve,f.login)
  const facts={leadId:lead.leadId,handoff,history:null,canContact:false,canOrder:false,canSend:false,canRetry:false}
  assert.deepEqual(await reopen(),{...facts,state:'receipts',leadVersion:3,dueOn:null,schedule:{state:'unknown',requestId:null},
    action:'引取は確認済みです。予定を作り直さず、元の相談で保存結果を確認してください'})
  f.state.evidenceVersion++
  assert.deepEqual(await reopen(),{state:'hold',action:null})
  f.state.evidenceVersion--
  assert.equal(f.state.readSchedule,false)
  // The reply was lost. Only the existing event and owner records advance.
  Object.assign(f.state,{current:false,revision:4,scheduleId})
  const saved={state:'receipts',handoff,schedule:{state:'saved',requestId:scheduleId}}
  assert.deepEqual(await reopen(),{...facts,...saved,state:'recorded',leadVersion:4,dueOn})
  assert.deepEqual(await f.receipts(),saved)
  assert.equal(f.state.readSchedule,true)
  assert.deepEqual(await f.receipts(),saved)
  assert.deepEqual(f.state.unexpected,[])
})

test('営業受付 | 照会先決定直後または最後の本人照合で明示された担当・案件が消えたら保留',async()=>{
  for(const at of ['opening','final'] as const)
  for(const scheduled of [true,false])for(const missing of ['ownerId','dealId',null] as const){
    const f=example()
    Object.assign(f.source,{ownerId:owner,dealId})
    if(!scheduled)Object.assign(f.state,{current:true,revision:3,scheduleId:null})
    let checked=false
    const result=await readCaseSalesRecord(dealId,()=>f.resolve,async()=>{
      const session=await f.login()
      if(!checked&&f.state.reads===1&&f.grants.length===(at==='opening'?0:2)){
        checked=true
        if(missing)Reflect.deleteProperty(f.source,missing)
      }
      return session
    })
    assert.ok(checked)
    if(missing){
      assert.deepEqual(result,{state:'hold',action:null})
      if(at==='opening'){
        assert.equal(f.grants.length,0)
        assert.equal(f.state.readSchedule,false)
      }
    }else{
      assert.ok(result.state!=='hold')
      assert.equal(result.state,scheduled?'recorded':'receipts')
      assert.equal(result.dueOn,scheduled?dueOn:null)
    }
    assert.deepEqual(f.state.unexpected,[])
  }
})

test('受付番号 | 別の受付、許諾停止、移管、取消や履歴欠損で旧番号を返さない',async()=>{
  type Setup=(f:ReturnType<typeof example>)=>void
  const changes:Setup[]=[f=>{f.state.scheduleId=id(345)},f=>{f.state.history=false},f=>{f.state.proof=false},
    f=>{f.state.handed=false},f=>{f.state.scheduled='2027-02-05'},f=>{f.state.actor=id(350)},
    f=>{f.state.afterSchedule=()=>{f.state.owner=id(350)}},f=>{f.state.afterSchedule=()=>{f.state.stop=true}},
    f=>{f.state.afterSchedule=()=>f.live.abort()},f=>{f.state.afterSchedule=()=>{f.state.evidenceVersion++}}]
  for(const change of changes){
    const f=example()
    change(f)
    assert.deepEqual(await f.receipts(),{state:'hold',action:null})
    assert.deepEqual(f.state.unexpected,[])
  }
})

test('営業受付 | 再接続で元の引取と予定を照合し、撤回・移管・再同意・別期日は非開示',async()=>{
  const f=example()
  const recorded={state:'recorded',nextAction,dueOn}
  assert.deepEqual(await f.lookup(),recorded)
  assert.deepEqual(await f.lookup(),recorded)
  assert.deepEqual(f.state.unexpected,[])
  type Setup=(f:ReturnType<typeof example>)=>void
  const changes:Setup[]=[f=>{f.state.handed=false},f=>{f.state.proof=false},f=>{f.state.history=false},
    f=>{f.state.owner=id(326)},f=>{f.state.evidenceVersion++},f=>{f.state.scheduled='2027-02-05'},
    f=>{f.state.afterSchedule=()=>f.live.abort()}]
  for(const change of changes){
    const sample=example()
    change(sample)
    assert.deepEqual(await sample.lookup(),{state:'hold',action:null})
    assert.deepEqual(sample.state.unexpected,[])
  }
})

test('営業が保存した次の対応を元の相談と期限で再照会。重複受付なし、未解決の引継ぎを優先',async()=>{
  const f=example()
  assert.equal((await f.ordinary()).status,'clear')
  const expected={status:'review',canContact:false,canSend:false,canOrder:false,reminder:null,next:{
    party:'us',path:'/leads/'+lead.leadId,action:nextAction,reason:'営業担当が記録した次の対応',dueOn,zone:'Asia/Tokyo'}}
  assert.deepEqual(await f.read(),expected)
  assert.deepEqual(await f.read(),expected)
  f.state.unresolved=true
  const held=await f.read()
  assert.equal(held.status,'hold')
  assert.equal(held.next?.reason,'送信結果不明')
  assert.equal(f.state.reads,2)
  assert.deepEqual(f.state.unexpected,[])
})

test('担当外・別案件・元履歴欠測・照会中の停止と移管では対応や期限を開示しない',async()=>{
  type Setup=(f:ReturnType<typeof example>)=>void
  const changes:Setup[]=[f=>{f.state.actor=id(324)},f=>{f.state.dealId=id(325)},f=>{f.state.history=false},
    f=>{f.state.stop=true},f=>{f.state.owner=id(326)},f=>{f.state.changed=()=>{f.state.owner=id(326)}},
    f=>{f.state.changed=()=>{f.state.stop=true}},f=>{f.state.changed=()=>f.live.abort()}]
  for(const change of changes){
    const f=example()
    change(f)
    const result=await f.read()
    assert.equal(result.status,'hold')
    assert.equal(result.next,null)
    assert.deepEqual(f.state.unexpected,[])
  }
})

const guidance={status:'review',canContact:false,canSend:false,canOrder:false,reminder:null}
const link={party:'us',path:'/leads/'+lead.leadId}

test('営業本人も現行受付を優先。受付記録が欠けても前回の予定に戻らない',async()=>{
  const f=example()
  f.state.current=true
  assert.deepEqual(await f.read(),{...guidance,next:{...link,reason:'原稿の準備中',
    action:'同じ受付の状況を確認してください'}})
  f.state.receipt=false
  const result=await f.read()
  assert.equal(result.status,'hold')
  assert.equal(result.next,null)
  assert.equal(f.state.readSchedule,false)
  assert.deepEqual(f.state.unexpected,[])
})

test('現行受付の結果不明 | 同一任命と許諾が続く本人だけ元の相談へ。運営未決を優先し、再作成しない',async()=>{
  const interrupted=()=>{
    const f=example()
    // A requeued ticket without an assigned recovery reader has an unknown result.
    f.state.current=true
    f.state.attempts=1
    return f
  }
  const f=interrupted()
  assert.deepEqual(await f.page('assigned'),{...guidance,status:'hold',reason:'stopped',
    section:{kind:'sales',source:'web',channel:'assisted'},
    next:{...link,reason:'結果が未確認です',action:'再作成せず元の受付を確認してください'}})
  assert.equal(f.state.readSchedule,false)
  assert.deepEqual(f.state.unexpected,[])
  const blocked=interrupted()
  blocked.state.unresolved=true
  assert.equal((await blocked.page('assigned')).next?.reason,'送信結果不明')
  assert.equal(blocked.state.reads,0)
  const missing=interrupted()
  assert.equal((await missing.page('bound')).next,null)
  missing.state.receipt=false
  assert.equal((await missing.page('assigned')).next,null)
  const changes:((fixture:ReturnType<typeof interrupted>)=>void)[]=[
    x=>x.live.abort(),x=>{x.state.owner=id(326)},x=>{x.state.company=id(327)},x=>{x.state.stop=true},
    x=>{x.state.jobId='42'},x=>{x.state.receipt=false},x=>{x.state.revision++},
  ]
  for(const change of changes){
    const x=interrupted()
    x.state.changed=()=>change(x)
    const result=await x.page('assigned')
    assert.equal(x.state.snapshots,2)
    assert.equal(result.status,'hold')
    assert.equal(result.next,null)
    assert.notEqual(result.section?.kind,'sales')
    assert.deepEqual(x.state.unexpected,[])
  }
})

test('前回の予定と相談の許可を照合中に新しい受付ができたら、本人・案件とも再照会まで保留',async()=>{
  for(const route of ['read','assigned'] as const){
    const f=example()
    f.state.duringIntake=()=>{if(f.state.readSchedule)f.state.current=true}
    const result=await f[route]()
    assert.equal(f.state.current,true)
    assert.equal(result.status,'hold')
    assert.equal(result.next,null)
    assert.deepEqual(f.state.unexpected,[])
  }
})

test('案件の主操作は1つ。引継ぎ優先、解消後だけ同じ受付の予定を示し、自由記述は渡さない',async()=>{
  const f=example()
  f.state.unresolved=true
  assert.equal((await f.assigned()).next?.reason,'送信結果不明')
  assert.equal(f.state.reads,0)
  f.state.unresolved=false
  assert.deepEqual(await f.assigned(),{...guidance,next:{...link,reason:'営業担当が記録した次の対応',
    action:'相談に記録した次の対応を確認',dueOn,zone:'Asia/Tokyo'}})
  f.state.current=true
  assert.deepEqual(await f.assigned(),{...guidance,next:{...link,reason:'原稿の準備中',
    action:'同じ受付の状況を確認してください'}})
  f.state.receipt=false
  assert.equal((await f.assigned()).next,null)
  assert.deepEqual(f.state.unexpected,[])
})

test('予定の保存応答不明から案件を再照会。元の引取と予定の番号、担当と期日を回答まで照合',async()=>{
  const saved=example()
  assert.equal((await saved.receipts()).state,'receipts')
  const result=await saved.page('assigned')
  assert.equal(result.next?.dueOn,dueOn)
  assert.deepEqual(await saved.page('assigned'),result)
  assert.doesNotMatch(JSON.stringify(result),/requestId|数量|schedule|handoff/)
  type Setup=(sample:ReturnType<typeof example>)=>void
  const changes:Setup[]=[
    f=>{f.state.scheduleId=id(349)},f=>{f.state.scheduled='2027-02-05'},
    f=>{f.state.changed=()=>{f.state.scheduleId=null}},f=>{f.state.changed=()=>{f.state.history=false}},
    f=>{f.state.changed=()=>{f.state.scheduled='2027-02-05'}},f=>{f.state.changed=()=>{f.state.evidenceVersion++}},
    f=>{f.state.afterSchedule=()=>f.grants[0].abort()},
    f=>{f.state.changed=()=>{f.state.afterSchedule=()=>f.grants.at(-1)!.abort()}},
    f=>{Object.assign(f.source,{ownerId:id(345)})},f=>{Object.assign(f.source,{dealId:id(346)})},
  ]
  for(const change of changes){
    const sample=example()
    change(sample)
    const held=await sample.page('assigned')
    assert.equal(held.status,'hold')
    assert.equal(held.next,null)
    assert.deepEqual(sample.state.unexpected,[])
  }
})

test('通常の本人照会は社名・連絡先・受付番号や出所不明の期日を渡さず、専用照会失敗時には代用しない',async()=>{
  const f=example()
  assert.deepEqual(await f.directory(),{...guidance,next:{...link,reason:'相談記録',action:'法人番号を確認する'}})
  assert.equal(f.state.reads,0)
  f.state.available=false
  assert.equal((await f.assigned()).status,'hold')
  f.state.cases=2
  assert.equal((await f.directory()).status,'hold')
  assert.deepEqual(f.state.unexpected,[])
})

test('照会中の停止・移管・版や受付の変更は旧予定を保留。処理中に別の受付に切り替えない',async()=>{
  type State=ReturnType<typeof example>['state']
  const changes:((s:State)=>void)[]=[s=>{s.owner=id(326)},s=>{s.actor=id(327)},s=>{s.stop=true},
    s=>{s.revision++},s=>{s.opening=id(328)}]
  for(const route of ['directory','assigned','current'] as const){
    const own=route==='current'?[(s:State)=>{s.jobId='42'}]:
      route==='assigned'?[(s:State)=>{s.current=true}]:[]
    for(const change of [...changes,...own]){
      const f=example()
      f.state.current=route==='current'
      f.state.changed=()=>change(f.state)
      const result=await (route==='directory'?f.directory():f.assigned())
      assert.equal(f.state.snapshots,2,route)
      assert.equal(result.status,'hold',route)
      assert.equal(result.next,null,route)
      assert.deepEqual(f.state.unexpected,[])
    }
  }
})

test('案件詳細 | 営業と運営の片方だけ。通常の本人確認では既存の経路と相談リンクを保つ',async()=>{
  const f=example()
  const section={kind:'sales',source:'web',channel:'assisted'}
  assert.deepEqual(await f.page('ordinary'),{...guidance,section,
    next:{...link,action:'法人番号を確認する',reason:'相談記録'}})
  assert.deepEqual([f.state.reads,f.state.origins],[0,2])
  f.state.unresolved=true
  const handoff=await f.page('assigned')
  assert.equal(handoff.next?.reason,'送信結果不明')
  assert.equal('section' in handoff,false)
  assert.deepEqual([f.state.reads,f.state.origins],[0,2])
  f.state.unresolved=false
  assert.deepEqual(await f.page('assigned'),{...guidance,section,next:{...link,
    action:'相談に記録した次の対応を確認',reason:'営業担当が記録した次の対応',dueOn,zone:'Asia/Tokyo'}})
  assert.equal((await f.page('bound')).next,null)
  f.state.current=true
  assert.deepEqual(await f.page('bound'),{...guidance,section,next:{...link,
    action:'同じ受付の状況を確認してください',reason:'原稿の準備中'}})
  assert.deepEqual(f.state.unexpected,[])
})

test('案件の任命元 | 本人の照会ごとに一経路だけを選び、専任の不明・失効時は通常作業を表示しない',async()=>{
  const f=example()
  let logins=0,appointments=0
  const login=async()=>{logins++;return f.login()}
  const page=(assignment:CaseOperationSource|null)=>createCaseNext(null,login,{includeOrigin:true,assignment})(dealId)
  assert.equal(caseOperationSource,null)
  const ordinary=await page(caseOperationSource)
  assert.equal(ordinary.next?.action,'法人番号を確認する')
  const baseline=logins,initialReads=f.state.snapshots
  const select:CaseOperationSource=(actor,deal)=>{
    assert.deepEqual([actor,deal],[owner,dealId])
    return ++appointments===1?'ordinary':f.resolve
  }
  assert.deepEqual(await page(select),ordinary)
  assert.equal(logins,baseline*2)
  assert.equal((await page(select)).next?.dueOn,dueOn)
  assert.deepEqual([appointments,f.state.reads,f.state.snapshots-initialReads],[2,1,4])
  f.state.available=false
  assert.equal((await page(select)).next,null)
  assert.equal(appointments,3)
  f.state.available=true
  f.state.changed=()=>f.live.abort()
  f.state.snapshots=0
  assert.equal((await page(select)).next,null)
  const before=f.state.snapshots
  for(const unavailable of [()=>null,()=>undefined,()=>{throw Error('任命を照合できません')}]){
    const held=await page(unavailable)
    assert.ok(held.status==='hold'&&!held.next&&!held.section)
  }
  assert.equal(f.state.snapshots,before)
  assert.deepEqual(f.state.unexpected,[])
})

test('通常の案件詳細 | 同じ担当本人にだけ連絡停止を示し、予定・経路・原稿は渡さない',async()=>{
  const f=example()
  f.state.stop=true
  assert.deepEqual(await f.page('ordinary'),{...guidance,status:'hold',reason:'stopped',
    next:null,section:{kind:'contact-stopped'}})
  assert.equal(f.state.reads,0)
  assert.notEqual((await f.page('ordinary',id(351))).section?.kind,'contact-stopped')
  type State=ReturnType<typeof example>['state']
  const changes:((s:State)=>void)[]=[s=>s.role='admin',s=>s.owner=id(352),s=>s.company=id(353),
    s=>{s.changed=()=>s.owner=id(354)},s=>{s.changed=()=>s.revision++},s=>{s.changed=()=>s.stop=false}]
  for(const change of changes){
    const other=example()
    other.state.stop=true
    change(other.state)
    const result=await other.page('ordinary')
    assert.equal(result.status,'hold')
    assert.equal(result.next,null)
    assert.notEqual(result.section?.kind,'contact-stopped')
    assert.deepEqual(other.state.unexpected,[])
  }
})

test('案件詳細 | 本人・相談・版・経路の交替と停止後は旧リンク、日付、経路を一緒に伏せる',async()=>{
  type State=ReturnType<typeof example>['state']
  const changes:((s:State)=>void)[]=[s=>{s.actor=id(326)},s=>{s.owner=id(327)},s=>{s.revision++},
    s=>{s.linked=id(328)},s=>{s.channel='self'},s=>{s.source='agency'},s=>{s.stop=true}]
  for(const route of ['ordinary','assigned'] as const){
    for(const change of changes){
      const f=example()
      f.state.changed=()=>change(f.state)
      const result=await f.page(route)
      assert.equal(result.status,'hold')
      assert.equal(result.next,null)
      assert.notEqual(result.section?.kind,'sales')
      assert.deepEqual(f.state.unexpected,[])
    }
  }
})

test('紹介・営業代行 | 選択した案件だけの条件版を登録から取消まで確認し、相談のリンクと操作を一つに保つ',async()=>{
  const f=example(),s=f.state
  s.source='agency'
  assert.equal((await f.page('ordinary')).next?.reason,'相談記録')
  // The directory cannot select a single reminder across siblings. This
  // case's own explicit referral marker remains identifiable.
  Object.assign(s,{revision:5,terms:1,selected:1,events:[candidate],cases:2})
  const section={kind:'sales',source:'agency',channel:'assisted'}
  const before=await f.registration()
  assert.equal(before.status,'registered')
  assert.deepEqual(before.referral,{revision:1,check:'waiting'})
  assert.equal(before.cancelledRevision,null)
  assert.deepEqual(await f.page('ordinary'),{...guidance,section,next:{...link,
    reason:'紹介条件 第1版の候補を登録済み',action:'相談記録の「紹介・営業代行」で条件を確認'}})
  Object.assign(s,{revision:6,terms:null,selected:null,events:[cancel,candidate]})
  const after=await f.registration()
  assert.equal(after.status,'registered')
  assert.equal(after.referral,null)
  assert.equal(after.cancelledRevision,1)
  assert.deepEqual(await f.page('ordinary'),{...guidance,section,next:{...link,
    reason:'紹介条件 第1版の候補を取消済み',action:'相談記録の「商談の履歴」で取消内容を確認'}})
  assert.deepEqual(s.unexpected,[])
})

test('紹介候補 | 役割・担当・許諾、相談版、案件や取消元の不一致で旧案内を保留',async()=>{
  type State=ReturnType<typeof example>['state']
  const changes:((s:State)=>void)[]=[
    s=>s.role='admin',s=>s.owner=id(343),s=>s.stop=true,s=>s.selected=2,
    s=>s.events=[{...candidate,deal_id:id(345)}],s=>s.events=[{...candidate,term_revision:2}],
    s=>Object.assign(s,{terms:null,selected:null,events:[cancel]}),
    s=>{s.observe=()=>s.stop=true},s=>{s.changed=()=>s.owner=id(346)},
    s=>{s.changed=()=>s.events=[{...candidate,request_id:id(347)}]},
    s=>{s.changed=()=>Object.assign(s,{revision:7,terms:null,selected:null,events:[cancel,candidate]})},
  ]
  for(const change of changes){
    const f=example(),s=f.state
    Object.assign(s,{source:'referral',terms:1,selected:1,revision:6,events:[candidate]})
    change(s)
    const page=await f.page('ordinary')
    assert.equal(page.status,'hold')
    assert.equal(page.next,null)
    assert.notEqual(page.section?.kind,'sales')
    if(s.role!=='sales'||s.owner!==owner&&s.snapshots<2)assert.equal(s.eventReads,0)
    assert.deepEqual(s.unexpected,[])
  }
})

test('紹介候補 | 運営の送信結果不明・専用の営業受付と未確認結果を優先。紹介履歴を取得しない',async()=>{
  const f=example(),s=f.state
  Object.assign(s,{source:'referral',terms:1,selected:1,events:[candidate],unresolved:true})
  assert.equal((await f.page('ordinary')).next?.reason,'送信結果不明')
  s.unresolved=false
  s.current=true
  assert.equal((await f.page('assigned')).next?.reason,'原稿の準備中')
  s.receipt=false
  assert.equal((await f.page('assigned')).next,null)
  assert.equal(s.eventReads,0)
  assert.deepEqual(s.unexpected,[])
})

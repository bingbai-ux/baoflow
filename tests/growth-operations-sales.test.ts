import assert from 'node:assert/strict'
import test from 'node:test'
import { createClient } from '@supabase/supabase-js'
import type { Transaction } from '../src/lib/growth/crm-save'
import { connectAssignedSales } from '../src/lib/growth/sales-owner'
import { createOperationsInbox } from '../src/lib/growth/operations-inbox'
import { bindSalesOperation, createCaseNext, type SalesOperationSource } from '../src/lib/growth/operations-sales'
import { id, mockPlanner, pilot, reviewer } from './fixtures/growth'
import { exerciseNow, lead, sales } from './fixtures/standard-cup'

const owner=sales.actorId,dealId=id(320),dueOn='2027-02-04',nextAction='元の案件で紙カップの数量を確認'
const target={dealId,lead:{...lead,version:3},requestId:id(321),evidenceVersion:1}
const assignment={ownerId:owner,target,requestId:id(322),reviewerId:reviewer.actorId}
const version=4
const assigned={...assignment,requestId:id(323),target:{...target,lead:{...lead,version}}}

// Synthetic projections only. No actual account, writer or queue.
function example(){
  const live=new AbortController()
  const state={owner:owner as string,actor:owner as string,unresolved:false,stop:false,history:true,
    dealId,current:false,receipt:true,jobId:'41',opening:target.requestId,revision:version,cases:1,available:true,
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
      if(table==='phase1_lead_growth')return Response.json(decision)
      // A POST RPC with maybeSingle returns the one row, unlike a table GET.
      if(table==='sales_lead_companies_v1')return Response.json({id:lead.clientId})
      if(table==='phase1_lead_evidence')return Response.json({leadVersion:state.revision,revision:1,
        contacts:[{id:lead.contactId,tag:'合成連絡先'}],decision,history:[{revision:1,stopped:false,
          data:{contact_id:lead.contactId,contact_tag:'合成連絡先',brand_id:null,address_id:null}}]})
      if(table==='sales_lead_events'&&!params.get('deal_id')){
        return params.has('action')?Response.json([{request_id:state.opening,version:1,actor_id:owner,
          action:'open',created_at:exerciseNow,deal_id:null},{action:'start',version:2,created_at:exerciseNow,deal_id:null}],
          {headers:{'Content-Range':'0-1/2'}}):Response.json([{owner_id:owner,version:state.revision}],{headers:{'Content-Range':'0-0/'+state.revision}})
      }
      if(table==='sales_lead_deals'&&params.get('select')==='lead_id,channel')state.origins++
      const rows:Record<string,unknown>={
        profiles:{role:'sales'},sales_lead_deals:{lead_id:state.linked,channel:state.channel,linked_by:owner,linked_at:exerciseNow},
        sales_leads:{version:state.revision,created_by:owner,created_at:exerciseNow,qualified_at:exerciseNow},
        sales_lead_events:{version:3,actor_id:owner,action:'project',created_at:exerciseNow},
        sales_lead_queue:{owner_id:state.owner,source:state.source,client_id:lead.clientId,version:state.revision,phase:'deal',
          due_on:dueOn,case_count:state.cases,company_key:'社外秘・合成会社名'},
        deals:{id:dealId,brand_id:null,client_id:lead.clientId,contact_id:lead.contactId,sales_user_id:owner,
          updated_at:exerciseNow,archived_at:null},
        sales_lead_cases:{archived:false,mismatched:false,missing_evidence:false,quoted:false,agreed:false,
          linked_at:exerciseNow,term_revision:null,referral_check:null},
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
        if(sql.includes("k.result->>'followId'"))return one({assignment,registered:true})
        return state.current?one({assignment:assigned,registered:true}):{rows:[]}
      }
      if(sql.includes('bao_evidence.pin_sales_scope'))return one({id:assigned.requestId})
      if(sql.includes('from public.profiles reviewer'))return one({ok:true})
      if(sql.includes('as live from bao_jobs.work')){
        assert.deepEqual(args,[owner,assigned.requestId,lead.leadId,version])
        return state.receipt?one({id:state.jobId,owner_id:owner,kind:'draft',request_id:assigned.requestId,
          source_id:lead.leadId,revision:version,status:'queued',attempts:0,lease_until:null,result_id:null,
          started:null,finished:Date.parse(exerciseNow),live:null}):{rows:[]}
      }
      if(sql.includes('as lead, o.request_id'))return one({...target,lead:{...lead,version:state.revision}})
      if(sql.includes('from sales_lead_queue q'))return state.opening===args[2]&&state.revision===args[7]
        ?one({owner:state.owner,evidenceVersion:1,recordedAt:exerciseNow,permission:state.stop?'stopped':'allowed',
          agreed:false}):{rows:[]}
      if(sql.includes('select e.next_action,e.due_on::text')){
        assert.deepEqual(args.slice(1,4),[owner,lead.leadId,version])
        return state.history?one({next_action:nextAction,due_on:dueOn}):{rows:[]}
      }
      state.unexpected.push('SQL')
      throw Error('対象外の操作')
    },
    transaction<T>(run:(tx:Transaction)=>Promise<T>){return run(db)},
  }
  const forbidden=async():Promise<never>=>{state.unexpected.push('受付・原稿');throw Error('照会専用')}
  const source={db,policy:pilot,planner:mockPlanner,current:()=>live.signal,budget:forbidden,
    evidence:forbidden,expense:forbidden,delivery:forbidden}
  const resolve:SalesOperationSource=async(staff,selected)=>{
    state.reads++
    assert.deepEqual([staff.actor,selected],[owner,dealId])
    if(!state.available)return null
    return source
  }
  const login=async()=>({actor:state.actor,db:client})
  return {state,live,read:()=>createOperationsInbox({sales:bindSalesOperation(resolve)},login).next(dealId),
    ordinary:()=>createOperationsInbox({},login).next(dealId),
    page:(route:'assigned'|'ordinary'|'bound')=>createCaseNext(
      route==='ordinary'?null:route==='assigned'?resolve:
        connectAssignedSales({...source,dealId,ownerId:owner,delivery:null}).runtime,
      login,{includeOrigin:true})(dealId),
    assigned:()=>createCaseNext(resolve,login)(dealId),directory:()=>createCaseNext(null,login)(dealId)}
}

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

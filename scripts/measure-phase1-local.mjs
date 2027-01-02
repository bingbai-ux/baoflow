// #9: a real, disposable local stack and an authenticated synthetic workload.
// #11 owns mock traffic and its candidate queue. No target or credential arguments are accepted.
import assert from 'node:assert/strict'
import {execFileSync,spawnSync} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {readFileSync,realpathSync,existsSync} from 'node:fs'
import {performance} from 'node:perf_hooks'
import {createClient} from '@supabase/supabase-js'
import {startSandbox,testEnv} from './local-supabase-stack.mjs'
import {inspectStack} from './run-local-supabase-e2e.mjs'
import {checkedTarget} from './local-supabase-target.cjs'

const flags=process.argv.slice(2)
if(flags[0]!=='--isolated'||flags.slice(1).some(x=>!['--database-only','--smoke','--session-profile','--session-load','--job-recovery','--mixed-load','--query-profile','--portal-load','--four-workers'].includes(x))){
  throw Error('Use --isolated [--database-only] [--smoke] [--session-load | --session-profile | --job-recovery | --mixed-load [--four-workers] | --query-profile | --portal-load]. No target arguments are allowed.')
}
const screens=!flags.includes('--database-only'),mixed=flags.includes('--mixed-load')
const replicas=flags.includes('--four-workers')
if(replicas&&!mixed)throw Error('Use --four-workers only with --mixed-load')
if(mixed&&!screens)throw Error('The mixed workload needs the application server')
const portal=flags.includes('--portal-load')
if(portal&&(!screens||mixed))throw Error('The customer portal workload needs its own application server')
const profile=flags.includes('--session-profile'),sessions=profile||flags.includes('--session-load'),jobs=flags.includes('--job-recovery')
const queryProfile=flags.includes('--query-profile')
if(queryProfile&&(screens||sessions||jobs))throw Error('Run --query-profile with --database-only')
if(profile&&flags.includes('--session-load'))throw Error('Choose one session workload')
if((sessions||jobs)&&(screens||sessions&&jobs))throw Error('Run each DB workload independently using --database-only')
if(jobs&&!existsSync('scripts/perf/jobs/candidate.sql'))throw Error('The recovery test requires the isolated #11 integration checkout')
const rounds=flags.includes('--smoke')?2:10
const sha=execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim()
if(screens&&(['.next','.env','.env.local','.env.production','.env.production.local'].some(f=>existsSync(f))||
   execFileSync('git',['status','--porcelain','--untracked-files=no'],{encoding:'utf8'}).length)){
  throw Error('Use a clean, disposable checkout with no prior build or environment files.')
}
const stack=startSandbox()
async function run(){
  const {project,status}=inspectStack(realpathSync(stack.workdir))
  if(!/^bao-check-[0-9a-f]{12}$/.test(project))throw Error('Disposable local stack required')
  const env={...testEnv,BAO_TEST_PROJECT:project,LOCAL_SUPABASE_URL:status.API_URL,NEXT_PUBLIC_SUPABASE_URL:status.API_URL,
    NEXT_PUBLIC_SUPABASE_ANON_KEY:status.ANON_KEY,SUPABASE_SERVICE_ROLE_KEY:status.SERVICE_ROLE_KEY,
    RESEND_API_KEY:'local-capture-only-no-provider-key',NEXT_PUBLIC_APP_URL:'http://127.0.0.1:3200'}
  const {url}=checkedTarget(env)
  const network={start:null}
  const db=key=>createClient(url,key,{auth:{autoRefreshToken:false,persistSession:false},global:{fetch:(input,init={})=>{
    if(new URL(typeof input==='string'?input:input.url??input).origin!==url)throw Error('Non-local REST request')
    const done=network.start?.()
    const timer=AbortSignal.timeout(10000)
    return fetch(input,{...init,signal:init.signal?AbortSignal.any([timer,init.signal]):timer,redirect:'error'}).then(
      res=>{done?.(null);return res},error=>{done?.(error);throw error})
  }}})
  const admin=db(status.SERVICE_ROLE_KEY)
  const firstClient=randomUUID()
  function sql(body){
    const r=spawnSync('docker',['--context',testEnv.DOCKER_CONTEXT,'exec','-i','supabase_db_'+project,
      'psql','-XqAt','-v','ON_ERROR_STOP=1','-U','postgres','-d','postgres'],
      {input:body,encoding:'utf8',env:testEnv,timeout:45000})
    if(r.status!==0){
      const cause=r.stderr?.match(/^ERROR:  (.*)$/m)?.[1]?.slice(0,180)??'no local response'
      throw Error('Local workload SQL failed: '+cause.replace(/[A-Za-z0-9_.-]{28,}/g,'[omitted]'))
    }
    return r.stdout.trim()
  }
  async function ok(p){
    const {data,error}=await p
    if(error)throw Error('Local fixture error '+(error.code||error.name)+' '+(String(error.message).match(/^HANDOFF_[A-Z_]+/)?.[0]||''))
    return data
  }
  async function actor(role,extra={}){
    const email='phase-'+randomUUID()+'@example.test',password=randomUUID()+randomUUID()
    const id=(await ok(admin.auth.admin.createUser({email,password,email_confirm:true}))).user.id
    await ok(admin.from('profiles').update({role,display_name:'試験担当',...extra}).eq('id',id).select('id').single())
    const client=db(status.ANON_KEY)
    const {session}=await ok(client.auth.signInWithPassword({email,password}))
    if(session?.user.id!==id||!/^[0-9a-f-]{36}$/.test(id))throw Error('No local session')
    return {client,session,id}
  }
  const report=(name,values)=>console.log(name,JSON.stringify(values))
  const percentiles=values=>{
    assert.ok(values.length&&values.every(v=>Number.isFinite(v)&&v>=0))
    const list=[...values].sort((a,b)=>a-b)
    const percentile=p=>Number(list[Math.ceil(p*list.length)-1].toFixed(1))
    return {n:list.length,p50:percentile(.50),p95:percentile(.95)}
  }
  const staff=await actor('sales')
  if(jobs){
    // Recovery checks use one synthetic case. Do not run benchmarks, seed the
    // performance cohort, start the app or provision external workers here.
    const {verifyJobs}=await import('./verify-phase1-jobs.mjs')
    await ok(admin.from('clients').insert({id:firstClient,company_name:'Synthetic job recovery'}))
    const buyer=await actor('client',{client_id:firstClient})
    const colleague=await actor('sales')
    const deal=randomUUID()
    await ok(admin.from('deals').insert({id:deal,client_id:firstClient,sales_user_id:staff.id,
      deal_name:'Synthetic recovery',deal_code:'QA-QUEUE',waiting_on:'client'}))
    const cases=await ok(staff.client.from('deals').select('id,client_id').eq('id',deal))
    assert.deepEqual(cases,[{id:deal,client_id:firstClient}])
    report('recoveryFixture',{sha,deals:1,staff:2,buyers:1})
    return verifyJobs({env,sql,report,workdir:stack.workdir,staff,buyer,colleague,cases,ok})
  }
  const seed=readFileSync('tests/fixtures/phase1-load.sql','utf8')
  const counts=sql(seed.replaceAll('__ACTOR__',staff.id).replaceAll('__CLIENT__',firstClient))
  assert.equal(counts,'100|200|400|1200|60|80|20')
  report('cohort',{sha,rounds,screens,deals:100,products:200,variants:400,quotes:1200,tasks:60,forecasts:80,legacyDocuments:20})
  const buyer=await actor('client',{client_id:firstClient})
  const cases=await ok(staff.client.from('deals').select('id,deal_code,client_id').order('deal_code'))
  const ids=cases.map(d=>d.id)
  assert.equal(new Set(ids).size,100)
  const own=cases.filter(d=>d.client_id===firstClient).map(d=>d.id)
  assert.equal(own.length,5)
  const summary=(client,group=ids)=>client.rpc('phase1_handoff_summaries',{p_deal_ids:group})
  for(const client of [buyer.client,db(status.ANON_KEY)])assert.ok((await summary(client)).error)
  const customer=await ok(buyer.client.rpc('phase1_customer_dates',{p_deal_ids:ids}))
  assert.deepEqual(Object.keys(customer).sort(),own.sort())
  assert.ok(!/INTERNAL|ownerId|action|evidence|signals/.test(JSON.stringify(customer)))
  const finance=(client,group)=>client.rpc('phase1_shared_finance',{p_deal_ids:group})
  const legacy=ids.filter((_,i)=>(i+1)%5===0)
  for(const actor of [buyer.client,db(status.ANON_KEY)])assert.ok((await finance(actor,legacy)).error)
  for(const group of [[],[null],Array(201).fill(legacy[0])])assert.ok((await finance(staff.client,group)).error)
  const combined=await ok(finance(staff.client,ids))
  assert.deepEqual(Object.keys(combined).sort(),[...legacy].sort())
  for(const id of legacy){
    const old=await ok(staff.client.rpc('staff_client_finance_summary',{p_deal_id:id}))
    assert.deepEqual(combined[id],old.filter(r=>r.status==='active').map(r=>({
      document_type:r.document_type,status:r.status,decision:r.decision,current_price:r.current_price,
      upfront_jpy:r.upfront_jpy,payment_totals:{net_jpy:r.payment_totals.net_jpy},
    })))
  }
  report('assert',{sharedSummaries:legacy.length,invalidBatches:3,accessDenied:2})
  const baseline=await ok(summary(staff.client))
  assert.equal(Object.keys(baseline).length,100)
  assert.equal(Object.values(baseline).filter(row=>row.openCount).length,60)
  assert.equal(Object.values(baseline).filter(row=>row.etaOn).length,80)
  // Measure the production read path, with caller role and RLS. Emit aggregate
  // timings and page counts only, never rows, JWTs, request strings or plans.
  for(const size of [1,10,100]){
    const part=ids.slice(0,size)
    const rows=[]
    for(let i=0;i<rounds;i++){
      const t=performance.now()
      const data=await ok(summary(staff.client,part))
      rows.push(performance.now()-t)
      assert.equal(Object.keys(data).length,size)
      for(const id of part)assert.deepEqual(data[id],baseline[id])
    }
    const query=`begin read only;set local role authenticated;
      set local request.jwt.claims='{"role":"authenticated","sub":"${staff.id}"}';
      explain(analyze, buffers, format json) select public.phase1_handoff_summaries(array['${part.join("','")}']::uuid[]);
      rollback;`
    const [plan]=JSON.parse(sql(query))
    report('handoffs',{size,ms:percentiles(rows),execMs:plan['Execution Time'],hits:plan.Plan['Shared Hit Blocks'],reads:plan.Plan['Shared Read Blocks']})
  }
  const writeTimes=[]
  for(const deal of ids.slice(0,rounds)){
    const command={p_deal_id:deal,p_request_id:randomUUID(),p_input:{
      kind:'add',subject:'deal',subjectId:deal,party:'us',ownerId:staff.id,action:'梱包の内訳を確認',
      importance:'review',dueAt:new Date(Date.now()+86400000).toISOString(),dependsOn:null,
    }}
    const t=performance.now()
    await ok(staff.client.rpc('phase1_handoff_apply',command))
    writeTimes.push(performance.now()-t)
    await ok(staff.client.rpc('phase1_handoff_apply',command))
    const after=(await ok(summary(staff.client,[deal])))[deal]
    assert.equal(after.openCount,baseline[deal].openCount+1)
  }
  report('commit',{ms:percentiles(writeTimes),retried:rounds,duplicates:0})
  // Independent staff-only evidence for 100 cases and 400 inbound
  // records. Eligibility is explicit; no messages or money leave the stack.
  const day=sql("select (now() at time zone 'Asia/Tokyo')::date")
  const seeded=sql(`begin;
    insert into public.deal_communications(deal_id,author_role,channel,body)
      select id,'client','email','INTERNAL-OPS-'||g from public.deals cross join generate_series(1,4) g;
    set local role authenticated;
    set local request.jwt.claim.sub='${staff.id}';
    do $$ declare d uuid; begin for d in select id from public.deals loop
      perform public.phase1_record_operation(d,gen_random_uuid(),0,jsonb_build_object(
        'kind','work','evidence','INTERNAL-ACTIVITY','day','${day}','category','regular','minutes','8'));
    end loop; end $$;
    select count(*) from public.deal_communications where body like 'INTERNAL-OPS-%';commit;`)
  assert.equal(seeded,'400')
  const getReport=client=>client.rpc('phase1_operations_report',{p_from:day,p_through:day})
  for(const other of [buyer.client,db(status.ANON_KEY)])assert.ok((await getReport(other)).error)
  const reports=[]
  for(let n=0;n<rounds;n++){
    const t=performance.now()
    const metrics=await ok(getReport(staff.client))
    reports.push(performance.now()-t)
    assert.equal(metrics.incoming.length,400)
    assert.equal(metrics.work[0].minutes,800)
    assert.equal(metrics.work[0].actions,100)
    assert.ok(!JSON.stringify(metrics).includes('INTERNAL-'))
  }
  report('operations',{ms:percentiles(reports),work:100,messages:400,denied:2})
  if(queryProfile){
    const {measureQueries}=await import('./measure-phase1-queries.mjs')
    await measureQueries({env,staff,buyer,sql,ok,report,rounds,percentiles})
  }
  if(sessions){
    const {measureSessions}=await import('./measure-phase1-sessions.mjs')
    await measureSessions({env,actor,cases,smoke:rounds===2,report,percentiles,sql,network,profile})
  }
  if(screens){
    const {measureBrowser}=await import('./measure-phase1-browser.mjs')
    await measureBrowser({env,staff,buyer,actor,rounds,report,percentiles,portal:portal?{sql,firstClient}:null,mixed:mixed?{cases,sql,ok,replicas}:null})
  }
}
try{
  await run()
}finally{
  stack.close()
  console.log('CLEANUP closed the disposable local stack')
}

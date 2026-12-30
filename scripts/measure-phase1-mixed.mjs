// Run only through measure-phase1-local.mjs --isolated --mixed-load.
// Real local login, HTML through Next, explicit warehouse grants and internal
// writes. This is not a browser paint or a performance test of an external API.
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {setTimeout as wait} from 'node:timers/promises'
import {checkedTarget} from './local-supabase-target.cjs'

const delay = async ms => { if(ms>0)await wait(ms) }
const pad = n => String(n).padStart(2,'0')
const kinds=['sales','client','factory','client','carrier','client','warehouse','client','client','client']
const paths={client:'/portal?tab=deals',factory:'/factory',carrier:'/logistics/shipments',warehouse:'/logistics'}
const sample=(xs,percentiles)=>xs.length?percentiles(xs):null
function failureCode(response,origin){
  const status=String(response.status)
  if(response.status<300||response.status>=400)return status
  try{
    const to=new URL(response.headers.get('location')||'/',origin)
    if(to.origin!==origin)return status+'_unexpected'
    if(['/login','/portal/login','/factory/login','/logistics/login'].includes(to.pathname))return status+'_login'
    if(['/','/portal','/factory','/logistics'].includes(to.pathname))return status+'_home'
  }catch{return status+'_malformed'}
  return status+'_other'
}

// Check server-rendered content and serialized client props. Never record raw
// responses, headers, auth data, identifiers or rows in the measurement log.
function validate(text,user){
  const {role,company,display,expected}=user
  const seen=re=>[...new Set(text.match(re)||[])].sort()
  const checks=[]
  if(!text.includes('</html>')||text.includes('data-dgst')||text.includes('role="alert"'))checks.push('render')
  if(role!=='sales' && /INTERNAL-|MIXED-ACTION-|staff_client_finance_summary|factory_unit_price_usd/.test(text))
    checks.push('staffOnly')
  const cases=seen(/PAPER-\d{3}\b/g)
  if(cases.some(code=>!expected.includes(code)))checks.push('foreignCase')
  if(cases.length<expected.length)checks.push('missingCase')
  // Even when inventory is the visible tab, all five verified customer
  // calendars are present in the server payload. Count them, not just cards.
  if(role==='client'&&((text.match(/firstForecastOn/g)||[]).length!==expected.length||
     text.includes('一部の納期・引き継ぎを取得できません')||text.includes('日程を読み込めない案件')))checks.push('calendar')
  const inventory=seen(/STOCK-PROBE-\d{2}\b/g)
  const factories=seen(/MAKER-PROBE-\d{2}\b/g)
  if(inventory.some(item=>!['client','warehouse'].includes(role)||item!==`STOCK-PROBE-${company}`))
    checks.push('foreignStock')
  if(factories.some(label=>role!=='factory'||label!==`MAKER-PROBE-${company}`))checks.push('foreignFactory')
  if(['warehouse','client'].includes(role)&&inventory.length!==1)checks.push('missingStock')
  if(role==='factory'&&factories.length!==1)checks.push('missingFactory')
  if(role==='carrier'&&(!text.includes('担当便の配送・検査')||!text.includes('対象の発送計画はありません')))checks.push('carrier')
  if(['client','factory','warehouse'].includes(role)){
    const labels=seen(/MIXED-VIEWER-\d{4}\b/g)
    if(labels.some(label=>label!==display))checks.push('wrongIdentity')
    if(!labels.length)checks.push('missingIdentity')
  }
  return checks
}

function resources(server){
  return new Promise((resolve,reject)=>{
    const kind='phase1-local-resources'
    const cleanup=()=>{server.off('message',read);clearTimeout(timeout)}
    const read=msg=>{if(msg?.kind===kind){cleanup();resolve(msg)}}
    const timeout=setTimeout(()=>{cleanup();reject(Error('Local resource probe unavailable'))},5000)
    server.on('message',read)
    server.send({kind})
  })
}

export async function measureMixed({env,origin,actor,cookie,cases,sql,ok,events,server,report,percentiles,smoke}){
  if(checkedTarget(env).url!=='http://127.0.0.1:56081'||origin!=='http://127.0.0.1:3200'||
    !/^bao-check-[0-9a-f]{12}$/.test(env.BAO_TEST_PROJECT))throw Error('Disposable local stack required')
  const count=smoke?100:1000
  const companies=[...new Set(cases.map(d=>d.client_id))]
  assert.equal(companies.length,20)
  for(const id of companies)assert.match(id,/^[0-9a-f-]{36}$/)
  const warehouse=randomUUID(),carrier=randomUUID()
  const makers=companies.map(()=>randomUUID())
  const stock=companies.map((id,i)=>`('${id}','STOCK-PROBE-${pad(i)}')`)
  const factories=makers.map((id,i)=>`('${id}','MAKER-PROBE-${pad(i)}',true)`)
  sql(`begin;
    insert into public.logistics_partners(id,partner_kind,company_name)
      values('${warehouse}','warehouse','Local warehouse'),('${carrier}','shipping','Local carrier');
    insert into public.inventory_items(client_id,item_name) values ${stock.join(',')};
    insert into public.factories(id,factory_name,basic_info_completed) values ${factories.join(',')};
    commit;`)
  const admin=await actor('admin')
  const users=[],ids=new Set()
  const through=sql("select (now() at time zone 'Asia/Tokyo')::date+1")
  const start=performance.now()
  let nextLogin=0
  for(let i=0;i<count;i++){
    // Same limit as the dedicated session test. No login retries or bypass.
    if(i>=100)await delay(nextLogin-performance.now())
    nextLogin=performance.now()+1650
    const role=kinds[i%10],group=Math.floor(i/10)
    const idx=(group+i%10)%companies.length
    const display='MIXED-VIEWER-'+String(i).padStart(4,'0')
    const binding=role==='client'?{client_id:companies[idx]}:role==='factory'?{factory_id:makers[idx]}:
      role==='carrier'?{logistics_partner_id:carrier}:role==='warehouse'?{logistics_partner_id:warehouse}:{}
    const account=await actor(['carrier','warehouse'].includes(role)?'logistics':role,{...binding,display_name:display})
    if(ids.has(account.id)||!account.session.expires_at)throw Error('Invalid local identity')
    ids.add(account.id)
    if(role==='warehouse'){
      const request=randomUUID()
      const permission=await ok(admin.client.rpc('phase1_warehouse_access',{p_request:request,p_input:{
        decision:'allow',operatorId:account.id,operator:[display,account.session.user.email],
        partnerId:warehouse,partner:'Local warehouse',clientId:companies[idx],client:'試験カフェ '+pad(idx+1),
        previous:null,through,confirmed:true,reason:'Isolated synthetic warehouse assignment',
      }}))
      if(permission!==request)throw Error('Local assignment mismatch')
    }
    const rows=role==='sales'?cases:role==='client'?cases.filter(x=>x.client_id===companies[idx]):[]
    const path=role==='sales'?(group%2?'/':'/deals'):paths[role]
    users.push({account,role,display,path,company:pad(idx),expected:rows.map(d=>d.deal_code)})
    if(users.length%100===0)report('mixedSetup',{actors:users.length,elapsed:Math.round((performance.now()-start)/1000)})
  }
  if(users.some(x=>x.account.session.expires_at<Date.now()/1000+600))throw Error('Local session lifetime too short')
  report('mixedPlan',{users:users.length,staff:count/10,clients:count*6/10,factory:count/10,warehouse:count/10,
    carrier:count/10,companies:20,ordersForCarrier:0,stock:20,paceMs:40,peakIsUnpaced:true})

  const counters=()=>JSON.parse(sql(`select json_build_object('reads',blks_read,'hits',blks_hit,
    'deadlocks',deadlocks,'tmp',temp_bytes,'connections',numbackends) from pg_stat_database where datname=current_database()`))
  const failures=[]
  let writes=0
  async function stage(kind,size,pace,cap=size){
    const before=counters(),offset=events.length,begin=await resources(server)
    const waits=[],outside=[],pool=[]
    const times=[],headers=[],sizes=[],saves=[],errors={},checks={},byRole={}
    let active=0,peak=0,confirmed=0
    const add=(map,key)=>{map[key]=(map[key]||0)+1}
    // The real app handles GETs; during the sustained run independently
    // authenticated staff also add a private task and submit the same id
    // twice. They must produce one original and one replay, in either order.
    async function change(user,i){
      const deal=cases[(i/10)%cases.length].id,request=randomUUID()
      const command={p_deal_id:deal,p_request_id:request,p_input:{
        kind:'add',subject:'deal',subjectId:deal,party:'us',ownerId:user.account.id,
        action:'MIXED-ACTION-'+request,importance:'review',dueAt:new Date(Date.now()+86400000).toISOString(),dependsOn:null,
      }}
      const t=performance.now()
      const result=await Promise.all([1,2].map(()=>ok(user.account.client.rpc('phase1_handoff_apply',command))))
      if(!result.every(row=>row?.ok===true)||result.filter(r=>r.replayed===true).length!==1||
        result.filter(r=>r.replayed===false).length!==1)throw Error('Duplicate acceptance')
      saves.push(performance.now()-t)
      confirmed++
    }
    let stopped=false
    const start=performance.now()
    await Promise.all(Array.from({length:size},async(_,i)=>{
      const u=users[i%users.length]
      await delay(start+pace*i-performance.now())
      const ready=performance.now()
      // Optional admission experiment outside the app. Record time spent in
      // this queue in the end-to-end figure, never as a faster user response.
      if(active>=cap)await new Promise(resume=>pool.push(resume))
      if(stopped){pool.shift()?.();return}
      waits.push(performance.now()-ready)
      active++
      peak=Math.max(peak,active)
      const sent=performance.now()
      // Never expose session cookies to another origin, including redirects.
      const fetchHTML=async()=>{
        const response=await fetch(origin+u.path,{redirect:'manual',signal:AbortSignal.timeout(20000),
          headers:{cookie:'sb-127-auth-token='+cookie(u.account.session).value}})
        headers.push(performance.now()-sent)
        const html=await response.text()
        const elapsed=performance.now()-ready
        outside.push(performance.now()-sent)
        times.push(elapsed)
        ;(byRole[u.role]??=[]).push(elapsed)
        if(response.status!==200){add(errors,failureCode(response,origin));return}
        sizes.push(Buffer.byteLength(html)/1024)
        for(const key of validate(html,u)){
          add(checks,key)
          if(/^(foreign|wrong|staffOnly)/.test(key))stopped=true
        }
      }
      try{
        const work=[fetchHTML()]
        if(kind==='sustained'&&u.role==='sales')work.push(change(u,i))
        const done=await Promise.allSettled(work)
        if(done[0].status==='rejected')add(errors,done[0].reason?.name==='TimeoutError'?'timeout':'transport')
        if(done[1]?.status==='rejected')add(errors,'write')
      }finally{active--;pool.shift()?.()}
    }))
    const duration=performance.now()-start,end=await resources(server),after=counters()
    const calls=events.slice(offset)
    const rest={}
    for(const e of calls)(rest[e.category]??=[]).push(e.ms)
    report('mixedResources',{kind,size,cpuMs:Math.round((end.cpuMicroseconds-begin.cpuMicroseconds)/1000),
      elapsedMs:Math.round(duration),rssMiB:Math.round(end.rss/1048576),peakMiB:Math.round(end.peakKiB/1024),
      admission:cap,wait:sample(waits,percentiles),outside:sample(outside,percentiles)})
    if(end.replicas){
      // Keep the separate distributions. A mean of per-worker percentiles
      // would not represent the latency experienced by any given user.
      const calls=end.replicas.map(r=>r.transport?.identity?.count??0)
      if(calls.length!==4||kind==='burst'&&size>=100&&calls.some(n=>n===0))throw Error('Expected four serving workers')
      report('mixedReplicas',{kind,size,calls,workers:end.replicas})
    } else report('mixedRuntime',{kind,size,loop:end.delay,busy:end.utilization,undici:end.transport})
    report('mixedRest',{kind,size,breakdown:Object.fromEntries(Object.entries(rest).map(([k,t])=>[k,percentiles(t)]))})
    // A hidden tab may still render a valid shell if its date read was
    // rejected before any HTTP call. Check the actual read count as well.
    const expected=role=>Array.from({length:size},(_,i)=>users[i%users.length]).filter(u=>u.role===role).length
    for(const [api,role] of [['phase1_handoff_summaries','sales'],['phase1_customer_workspace','client']]){
      const missing=expected(role)-(rest[api]?.length??0)
      if(missing)checks[api+'_difference']=missing
    }
    if(rest.phase1_customer_dates?.length)checks.unexpectedCalendarRead=rest.phase1_customer_dates.length
    const restErrors=calls.filter(e=>!e.status||e.status>=400)
    const breakdown={}
    for(const e of restErrors)add(breakdown,e.category+'_'+e.status)
    const stats=Object.fromEntries(Object.entries(byRole).map(([k,v])=>[k,percentiles(v)]))
    const transportFailed=(end.replicas??[end]).some(worker=>Object.values(worker.transport).some(row=>row.failed>0))
    const verdict=transportFailed||Object.keys(errors).length||Object.keys(checks).length||restErrors.length||
      times.length!==size||active!==0||after.deadlocks!==before.deadlocks||stopped
    report('mixedStage',{kind,size,peak,pace,wallMs:Math.round(duration),actors:Math.min(size,users.length),
      html:sample(times,percentiles),headers:sample(headers,percentiles),kb:sample(sizes,percentiles),
      completedWrites:confirmed,savePair:sample(saves,percentiles),checks,errors})
    report('mixedRole',{kind,size,...stats})
    report('mixedDb',{kind,size,calls:calls.length,failed:breakdown,ms:sample(calls.map(e=>e.ms),percentiles),
      reads:after.reads-before.reads,hits:after.hits-before.hits,temp:after.tmp-before.tmp,connections:after.connections,
      deadlocks:after.deadlocks-before.deadlocks})
    if(confirmed){
      writes+=confirmed
      const ledger=sql(`select count(*),count(distinct action),count(distinct id) from bao_handoffs.tasks
        where action like 'MIXED-ACTION-%'`)
      if(ledger!==[writes,writes,writes].join('|'))throw Error('Internal write count mismatch')
    }
    if(verdict)failures.push({kind,size})
    if(stopped||errors.write)throw Error('Local role, content or save check failed; stopping')
    return !verdict
  }
  // Keep this out of the timed page trials. Use each account's own local
  // session, validating each identity against the user and current profile.
  if(smoke&&!failures.length){
    for(const cap of [16,count]){
      const auth=[],roles=[],total=[],start=performance.now()
      let cursor=0
      const validateActor=async()=>{
        while(cursor<count){
          const {account,role}=users[cursor++]
          const t=performance.now()
          const result=await account.client.auth.getUser()
          if(result.error||result.data.user?.id!==account.id)throw Error('Direct local identity failed')
          const mid=performance.now()
          const row=await ok(account.client.from('profiles').select('role').eq('id',account.id).single())
          if(row.role!==(['warehouse','carrier'].includes(role)?'logistics':role))throw Error('Direct profile mismatch')
          const end=performance.now()
          auth.push(mid-t);roles.push(end-mid);total.push(end-start)
        }
      }
      await Promise.all(Array.from({length:cap},validateActor))
      assert.equal(total.length,count)
      report('mixedDirect',{cap,auth:percentiles(auth),roles:percentiles(roles),includingWait:percentiles(total)})
    }
  }
  // Stop growth on an error; assess recovery with the same signed-in cohort.
  const sizes=smoke?[10,100]:[10,100,500,1000]
  if(await stage('warmup',10,200)){
    for(const size of sizes)if(!await stage('paced',size,40))break
    if(!failures.length)await stage('sustained',count*2,40)
    if(smoke&&!failures.length){
      for(const cap of [8,16,32,32,16,8])if(!await stage('limit'+cap,100,0,cap))break
    }
    if(!failures.length)for(const size of sizes)if(!await stage('burst',size,0))break
    if(!failures.length)await stage('repeat',count,0)
    // 100 separate logins, 5 and 10 concurrent pages each, no extra users.
    // Expose failures cheaply before a full run with 1,000 distinct logins.
    if(smoke&&!failures.length){
      for(const n of [500,1000]){
        if(!await stage('multiTabLimited',n,0,32))break
        if(!await stage('multiTab',n,0))break
      }
    }
  }
  await stage('recovery',10,0)
  report('mixedDone',{writes,failures})
  assert.equal(failures.length,0,'Mixed role load failed')
}

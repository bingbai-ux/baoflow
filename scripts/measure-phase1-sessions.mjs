// Synthetic authenticated sessions only. The caller creates the network,
// resets the DB and supplies a local-only client, never a remote endpoint.
import assert from 'node:assert/strict'
import {setTimeout as wait} from 'node:timers/promises'
import {performance} from 'node:perf_hooks'
import {checkedTarget} from './local-supabase-target.cjs'

export async function measureSessions({env,actor,cases,smoke,report,percentiles,sql}){
  const {url}=checkedTarget(env)
  if(url!=='http://127.0.0.1:56081'||!/^bao-check-[a-f0-9]{12}$/.test(env.BAO_TEST_PROJECT))
    throw Error('Authenticated workload needs an isolated local stack')
  const target=smoke?100:1000
  const companies=[...new Set(cases.map(d=>d.client_id))]
  assert.equal(companies.length,20)
  const sessions=[],identities=new Set()
  const start=performance.now()
  // The disposable auth server permits 200 sign-ins / five minutes.
  // Provision those identities ahead of the measured reads, preserving
  // that limit and never retrying an auth rejection as another user.
  let nextLogin=0
  for(let index=0;index<target;index++){
    if(index>=100)await wait(Math.max(0,nextLogin-performance.now()))
    nextLogin=performance.now()+1650
    const internal=index%10===0
    const company=companies[(index+Math.floor(index/10))%companies.length]
    const account=await actor(internal?'sales':'client',internal?{}:{client_id:company})
    if(identities.has(account.id)||!account.session.expires_at)throw Error('Invalid session cohort')
    identities.add(account.id)
    const own=cases.filter(x=>x.client_id===company).map(x=>x.id)
    assert.equal(own.length,5)
    const query=internal?[cases[(index/10)%cases.length].id]:[...own,cases.find(x=>x.client_id!==company).id]
    sessions.push({...account,internal,query,expected:internal?query:own})
    if(!(sessions.length%100))report('identities',{count:sessions.length,elapsedSeconds:Math.round((performance.now()-start)/1000)})
  }
  if(sessions.some(x=>x.session.expires_at<Date.now()/1000+300))throw Error('Insufficient session lifetime')
  const snapshot=()=>JSON.parse(sql("select json_build_object('connections',numbackends,'hits',blks_hit,'reads',blks_read,'deadlocks',deadlocks,'tmpBytes',temp_bytes,'max',current_setting('max_connections')::int) from pg_stat_database where datname=current_database()"))
  const db0=snapshot()
  report('loadSetup',{users:identities.size,staff:target/10,client:target-target/10,companies:companies.length,
    maxConnections:db0.max,node:process.version,preparedSeconds:Math.round((performance.now()-start)/1000)})
  let left=0
  async function stage(kind,count,spacing){
    const times=[],staffTimes=[],buyerTimes=[],errors={}
    let peak=0,requests=0,deniedRows=0,invalid=0
    const start=performance.now()
    await Promise.all(Array.from({length:count},async(_,i)=>{
      if(spacing)await wait(Math.max(0,start+i*spacing-performance.now()))
      const {internal,client,query,expected}=sessions[i%target]
      left++
      requests++
      peak=Math.max(peak,left)
      const t=performance.now()
      try{
        const {data,error,status}=await client.rpc(internal?'phase1_handoff_summaries':'phase1_customer_dates',{p_deal_ids:query})
        if(error||status!==200){
          const label=String(status??0)
          errors[label]=(errors[label]??0)+1
          return
        }
        if(!data||Array.isArray(data)||Object.keys(data).length!==expected.length||
           expected.some(key=>!data[key])||(!internal&&/INTERNAL|ownerId|action|evidence|signals|criteria|dependentCount|exposureYen|contracted|reserveDays/.test(JSON.stringify(data)))){
          invalid++
          return
        }
        if(!internal)deniedRows++
      }catch{
        errors.transport=(errors.transport??0)+1
      }finally{
        const duration=performance.now()-t
        times.push(duration)
        ;(internal?staffTimes:buyerTimes).push(duration)
        left--
      }
    }))
    const elapsed=performance.now()-start
    report('traffic',{kind,requests,actors:Math.min(count,target),peak,ms:percentiles(times),wallMs:Math.round(elapsed),
      perSecond:Math.round(1000*requests/elapsed),errors,deniedRows,invalid})
    report('trafficRole',{kind,staff:percentiles(staffTimes),customer:percentiles(buyerTimes)})
    assert.equal(invalid,0,'Wrong company, visibility or missing expected data')
    assert.equal(left,0)
    assert.equal(requests,count)
    return Object.values(errors).reduce((sum,n)=>sum+n,0)
  }
  let failures=0
  for(const n of [10,100,500,1000].filter(n=>n<=target)){
    const errors=await stage('burst',n,0)
    failures+=errors
    if(errors>n*.05)break
  }
  if(!failures){
    failures+=await stage('sustained',smoke?100:2000,smoke?10:15)
    failures+=await stage('repeat',target,0)
  }
  const recovery=await stage('recovery',10,0)
  const db1=snapshot()
  report('loadDB',{idleBefore:db0.connections,idleAfter:db1.connections,readIncrease:db1.reads-db0.reads,
    hitIncrease:db1.hits-db0.hits,deadlocks:db1.deadlocks-db0.deadlocks,tempBytesIncrease:db1.tmpBytes-db0.tmpBytes,
    failures,recovery})
  assert.equal(db1.deadlocks,db0.deadlocks)
  assert.equal(recovery,0)
  assert.equal(failures,0)
}

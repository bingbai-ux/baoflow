// Synthetic aggregate shapes for the offline reader. No app, database or load.
import assert from 'node:assert/strict'
import {test} from 'node:test'
import {compareTrials} from '../scripts/hq-queue-report.mjs'

function example(workers=1,seed=1,change=()=>{}){
  const result=[]
  function emit(label,fields){
    if(change(label,fields)!==false)result.push('mixed'+label+' '+JSON.stringify(fields))
  }
  emit('Capacity',{workers,slots:32/workers})
  emit('Startup',{spawnToLoginMs:seed})
  for(let actors=100;actors<=1000;actors+=100)emit('Setup',{actors})
  emit('Plan',{users:1000,staff:100,clients:600,factory:100,warehouse:100,carrier:100,companies:20,ordersForCarrier:0,
    stock:20,paceMs:40,peakIsUnpaced:true,admissionOrder:'ABBA',driverCaps:{A:1000,B:32},recoveryAfterEach:10,fetchTimeoutMs:20000})
  function step(kind,n,pace,round){
    const arm='ABBA'[round-1],trialCap=arm==='A'?1000:arm==='B'?32:undefined
    const tag={kind,size:n,round,arm,trialCap}
    const sample=(size=n,p95=20)=>({n:size,p50:1,p95})
    const admission=kind==='burst'&&arm?trialCap:n
    const scheduled=arm==='B'&&kind==='burst'?10+seed:20+seed
    emit('Queue',{...tag,pages:n,reads:n,handoffs:n/10,waited:n/10,
      perPage:Object.fromEntries(['wait','work','both','other','queued','resume'].map(key=>[key,sample()]))})
    emit('Timeline',{...tag,linked:n,body:sample(n,2),server:sample(),localWindow:sample(n,9),beforeFirst:sample(n,4),
      earlyStart:sample(),lateStart:sample(n,3),afterLast:sample(n,7),clientMinusServer:{...sample(),negative:0},
      scheduledToEnd:{...sample(n,scheduled),over20s:0,max:50}})
    emit('Resources',{...tag,admission,wait:sample(n,2),outside:sample(n,5)})
    const calls=n+n/10
    const undici={identity:{count:n,failed:0},profile:{count:n,failed:0},data:{count:calls,failed:0}}
    if(workers===1)emit('Runtime',{...tag,undici})
    else {
      const split=n===1000
      const quarter={identity:{count:250,failed:0},profile:{count:250,failed:0},data:{count:275,failed:0}}
      emit('Replicas',{...tag,calls:split?[250,250,250,250]:[n,0,0,0],
        workers:(split?Array(4).fill(quarter):[undici,{},{},{}]).map(transport=>({transport}))})
    }
    emit('Rest',{...tag,breakdown:{phase1_customer_workspace:sample(n*6/10),
      phase1_handoff_summaries:sample(n/10),other:sample(4*n/10)}})
    emit('Stage',{...tag,pace,actors:Math.min(n,1000),admission,peak:admission,
      ...(kind==='recovery'?{after:'burst',afterSize:1000}:{}),checks:{},errors:{},headers:sample(n,4),html:sample(n,8),
      kb:sample(n,40),completedWrites:kind==='sustained'?200:0,savePair:kind==='sustained'?sample(200):null})
    emit('Role',{...tag,sales:sample(n/10),client:sample(6*n/10),factory:sample(n/10),carrier:sample(n/10),warehouse:sample(n/10)})
    emit('Db',{...tag,calls,failed:{},deadlocks:0})
  }
  step('firstRoutes',10,200)
  step('warmup',10,200)
  for(const n of [10,100,500,1000])step('paced',n,40)
  step('sustained',2000,40)
  for(const n of [10,100,500])step('burst',n,0)
  for(let r=1;r<=4;r++){
    step('burst',1000,0,r)
    step('recovery',10,0,r)
  }
  emit('Done',{writes:200,failures:[],admissionComplete:true})
  return [...result,'CLEANUP closed the disposable local stack'].join('\n')
}

test('report the two scheduled starts and all four burst diagnostics without changing the trial identity',()=>{
  const raw=example(1,1,(label,v)=>{
    if(label==='Timeline'&&v.kind==='firstRoutes')v.scheduledToEnd.p95=31
    if(label==='Timeline'&&v.kind==='warmup')v.scheduledToEnd.p95=7 // paced, can start early
    if(label==='Stage'&&v.kind==='burst'&&v.round)v.kb.p95+=v.round
  })
  const {trials:[trial]}=compareTrials([raw])
  assert.deepEqual([trial.firstRoutes,trial.warmup],[31,7])
  assert.deepEqual(trial.bursts.map(b=>[b.beforeFirst,b.localWindow,b.afterLast,b.htmlKiB,b.headers,b.lateStart]),
    [1,2,3,4].map(i=>[4,9,7,40+i,4,3]))
  assert.throws(()=>compareTrials([raw,example(4,2),example(4,3),example(1,1)]))
})

test('reject impossible nested times at either percentile, without adding percentiles or comparing clocks',()=>{
  for(const [label,key,outer] of [
    ['Timeline','beforeFirst',20],['Timeline','localWindow',20],['Timeline','afterLast',20],
    ['Timeline','lateStart',11],['Stage','html',11],['Resources','wait',8],['Resources','outside',8],
    ['Stage','headers',5],['Timeline','body',5],
    ...['wait','work','both','other','queued','resume'].map(key=>['Queue',key,20]),
  ])for(const p of ['p50','p95']){
    const raw=example(1,1,(name,v)=>{
      if(name!==label||v.kind!=='burst'||v.round!==2)return
      const field=label==='Queue'?v.perPage[key]:v[key]
      field[p]=p==='p50'?2:outer+1
    })
    assert.throws(()=>compareTrials([raw]),label+'.'+key+'.'+p)
  }
})

test('fixed order: partial, repeated and wrong capacity runs cannot justify review',()=>{
  const logs=[1,4,4,1].map((workers,i)=>example(workers,i+1))
  assert.equal(compareTrials(logs.slice(0,3)).decision,'incomplete')
  assert.equal(compareTrials(logs).decision,'review-only')
  const [a,b,c,d]=logs
  const spaced=c.replaceAll('":','": ')
  const single=example(4,9,(k,v)=>{
    if(k!=='Replicas'||v.kind!=='burst'||v.size!==1000)return
    v.calls=[1000,0,0,0]
    v.workers=[{transport:{identity:{count:1000,failed:0},profile:{count:1000,failed:0},
      data:{count:1100,failed:0}}},{transport:{}},{transport:{}},{transport:{}}]
  })
  for(const bad of [[],[a,c,spaced,d],[a,b,single,d],[a,c,b,a],[a,b,a,d],[a,b,b+'\n',d],[a,b,c,d,b],[a.split('CLEANUP')[0]]])
    assert.throws(()=>compareTrials(bad))
})

test('scheduled completion must improve on both sides and both immediate checks must not worsen',()=>{
  const other=[example(4,2),example(4,3),example(1,4)]
  for(const round of [2,3])for(const kind of ['burst','recovery']){
    const first=example(1,1,(label,v)=>{
      if(label==='Timeline'&&v.round===round&&v.kind===kind)v.scheduledToEnd.p95=kind==='burst'?21:22
    })
    assert.equal(compareTrials([first,...other]).decision,'hold')
  }
})

test('reject excesses, late replies, missing counts, incomplete saves or mismatched roles',()=>{
  for(const [label,mutate] of [
    ['Queue',v=>{v.reads++}],['Queue',v=>{delete v.perPage.resume}],['Queue',v=>{v.pages--}],
    ['Resources',v=>{if(v.kind==='recovery')v.outside.p95=100}],
    ['Resources',v=>{if(v.kind==='burst')v.outside.p95=100}],['Timeline',v=>{delete v.clientMinusServer.p95}],
    ['Queue',v=>{v.handoffs++}],['Timeline',v=>{v.scheduledToEnd.over20s=1}],['Timeline',v=>{v.linked--}],
    ['Stage',v=>{v.errors={timeout:1}}],['Role',v=>{v.client.n++}],['Db',v=>{v.deadlocks=1}],
    ['Runtime',v=>{v.undici.data.failed++}],['Resources',v=>{v.wait.n--}],['Rest',v=>{v.breakdown.other.n--}],
    ['Done',v=>{v.writes--}],['Done',()=>false],
  ])assert.throws(()=>compareTrials([example(1,1,(k,v)=>k===label?mutate(v):true)]),label)
})

// Read only the aggregate counters of the predeclared 1,000-user trial.
// Never start the stack, emit an identifier or copy raw event text to a report.
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {fileURLToPath} from 'node:url'

const order=[1,4,4,1]
const arms='ABBA'
const rows=[
  ['firstRoutes',10,200],['warmup',10,200],
  ...[10,100,500,1000].map(n=>['paced',n,40]),['sustained',2000,40],
  ...[10,100,500].map(n=>['burst',n,0]),
  ...Array.from(arms,(arm,i)=>[['burst',1000,0,arm,i+1],['recovery',10,0,arm,i+1]]).flat(),
]
const total=(list,f)=>list.reduce((sum,v)=>sum+f(v),0)
const count=n=>Number.isSafeInteger(n)&&n>=0
function sample(row,n){
  assert.ok(n>0 && row.n===n && Number.isFinite(row.p50) && row.p50>=0 &&
    Number.isFinite(row.p95) && row.p95>=row.p50)
  return row.p95
}

// Only compare nested intervals on the same clock and the same pages.
function contains(outer,...parts){
  for(const inner of parts)assert.ok(inner.p50<=outer.p50&&inner.p95<=outer.p95)
}

// One interval per process. These are timer samples across a whole stage,
// not per-page timings, CPU load or an adjustment to the acceptance rule.
function eventLoop(delay,busy){
  assert.ok(Number.isFinite(busy)&&busy>=0&&busy<=100)
  // The observer emits null when a process did not record a single
  // timer tick. Keep that explicit absence separate from missing fields.
  if(delay===null)return {p95:null,max:null,busy,unmeasured:true}
  assert.ok(Number.isFinite(delay?.p95)&&delay.p95>=0&&Number.isFinite(delay.max)&&delay.max>=delay.p95)
  return {p95:delay.p95,max:delay.max,busy}
}

// These measurements cover a complete 1,000-page burst. CPU is cumulative
// process time (sum across child workers), not the latency of any one page.
// No per-worker percentile can be averaged into a combined percentile.
function burstResources(parts,resources,stage,end){
  const {cpuMs,elapsedMs}=resources
  assert.ok(count(cpuMs)&&count(elapsedMs)&&elapsedMs>0&&elapsedMs===stage.wallMs)
  const transport=parts.map(part=>{
    assert.deepEqual(Object.keys(part).sort(),['data','identity','profile'])
    assert.equal(part.identity.count,part.profile.count)
    const row={}
    for(const name of ['identity','profile','data']){
      const {count:n,p95}=part[name]
      assert.ok(n>0&&Number.isFinite(p95)&&p95>=0)
      row[name]={count:n,p95}
    }
    return row
  })
  return {medianMs:end.p50,cpuMs,elapsedMs,transport}
}

export function queueTrial(raw,workers){
  assert.ok(order.includes(workers))
  const lines=raw.trimEnd().split(/\r?\n/)
  assert.equal(lines.at(-1),'CLEANUP closed the disposable local stack')
  const input=lines.filter(l=>l.startsWith('mixed'))
  let position=0
  function next(label){
    const prefix='mixed'+label+' ',line=input[position++]
    if(!line?.startsWith(prefix))throw Error('missing or unordered '+label)
    return JSON.parse(line.slice(prefix.length))
  }
  assert.deepEqual(next('Capacity'),{workers,slots:32/workers})
  const startup=next('Startup').spawnToLoginMs
  assert.ok(Number.isFinite(startup)&&startup>0)
  for(let i=1;i<=10;i++)assert.equal(next('Setup').actors,i*100)
  assert.deepEqual(next('Plan'),{users:1000,staff:100,clients:600,factory:100,warehouse:100,carrier:100,
    companies:20,ordersForCarrier:0,stock:20,paceMs:40,peakIsUnpaced:true,admissionOrder:arms,
    driverCaps:{A:1000,B:32},recoveryAfterEach:10,fetchTimeoutMs:20000})
  const all=rows.map(([kind,n,pace,arm,round])=>{
    const q=next('Queue'),timeline=next('Timeline'),resources=next('Resources')
    const runtime=next(workers===4?'Replicas':'Runtime'),rest=next('Rest')
    const stage=next('Stage'),role=next('Role'),db=next('Db')
    const trialCap=arm==='B'?32:arm?1000:undefined
    const cap=kind==='burst'&&arm?trialCap:n
    for(const v of [q,timeline,resources,runtime,rest,stage,role,db]){
      assert.deepEqual([v.kind,v.size,v.arm,v.round,v.trialCap],[kind,n,arm,round,trialCap])
    }
    assert.deepEqual([stage.admission,resources.admission,stage.actors,stage.pace],[cap,cap,Math.min(n,1000),pace])
    assert.ok(count(stage.peak)&&stage.peak>0&&stage.peak<=cap&&(pace>0||stage.peak===cap))
    if(kind==='recovery')assert.deepEqual([stage.after,stage.afterSize],['burst',1000])
    assert.deepEqual([stage.checks,stage.errors,db.failed,db.deadlocks],[{},{},{},0])
    assert.equal(stage.completedWrites,kind==='sustained'?200:0)
    if(kind==='sustained')sample(stage.savePair,200)
    else assert.equal(stage.savePair,null)
    for(const key of ['sales','client','factory','warehouse','carrier'])sample(role[key],key==='client'?6*n/10:n/10)
    assert.equal(timeline.linked,n)
    for(const v of [stage.html,stage.headers,stage.kb,timeline.server,timeline.earlyStart,timeline.lateStart,
      timeline.body,timeline.localWindow,timeline.afterLast,timeline.beforeFirst,timeline.scheduledToEnd,
      resources.wait,resources.outside])sample(v,n)
    const delta=timeline.clientMinusServer
    assert.ok(delta.n===n&&Number.isFinite(delta.p50)&&Number.isFinite(delta.p95)&&delta.p50<=delta.p95&&
      count(delta.negative)&&delta.negative<=n)
    const end=timeline.scheduledToEnd
    assert.ok(Number.isFinite(end.max)&&end.max>=end.p95&&end.max<=20000&&end.over20s===0)
    contains(end,timeline.lateStart)
    if(pace===0)contains(end,stage.html) // A paced request can be ready before its planned start.
    contains(stage.html,resources.wait,resources.outside)
    contains(resources.outside,stage.headers,timeline.body)
    contains(timeline.server,timeline.beforeFirst,timeline.localWindow,timeline.afterLast)
    const parts=workers===4?runtime.workers.map(w=>w.transport):[runtime.undici]
    assert.equal(parts.length,workers)
    for(const part of parts)for(const v of Object.values(part))assert.ok(count(v.count)&&v.failed===0)
    for(const key of ['identity','profile','data'])
      assert.equal(total(parts,p=>p[key]?.count??0),key==='data'?db.calls:n)
    if(workers===4){
      assert.deepEqual(runtime.calls,parts.map(p=>p.identity?.count??0))
      if(arm&&kind==='burst')assert.ok(runtime.calls.every(num=>num>0))
    }
    let timers,resourcesByProcess
    if(kind==='burst'&&arm){
      resourcesByProcess=burstResources(parts,resources,stage,end)
      timers=workers===4?runtime.workers.map(w=>eventLoop(w.delay,w.utilization)):[eventLoop(runtime.loop,runtime.busy)]
    }
    const breakdown=rest.breakdown
    assert.equal(breakdown.phase1_customer_workspace.n,n*6/10)
    assert.equal(breakdown.phase1_handoff_summaries.n,n/10)
    assert.equal(total(Object.values(breakdown),v=>{assert.ok(count(v.n));return v.n}),db.calls)
    assert.ok(q.pages===n&&q.handoffs===n/10&&count(q.reads)&&q.reads>=n&&q.reads+q.handoffs===db.calls)
    assert.ok(count(q.waited)&&q.waited<=n)
    const timing={}
    for(const key of ['wait','work','both','other','queued','resume']){
      timing[key]=sample(q.perPage[key],n)
      contains(timeline.server,q.perPage[key])
    }
    return {n,kind,arm,round,reads:q.reads,handoffs:q.handoffs,waited:q.waited,
      scheduled:end.p95,max:end.max,sendWait:resources.wait.p95,outside:resources.outside.p95,html:stage.html.p95,body:timeline.body.p95,
      beforeFirst:timeline.beforeFirst.p95,localWindow:timeline.localWindow.p95,afterLast:timeline.afterLast.p95,
      htmlKiB:stage.kb.p95,headers:stage.headers.p95,lateStart:timeline.lateStart.p95,
      server:timeline.server.p95,...timing,timers,resourcesByProcess,save:stage.savePair?.p95}
  })
  assert.deepEqual(next('Done'),{writes:200,failures:[],admissionComplete:true})
  assert.equal(input.length,position)
  const pages=total(all,r=>r.n),reads=total(all,r=>r.reads),handoffs=total(all,r=>r.handoffs)
  assert.deepEqual([pages,handoffs],[8280,828])
  // The smaller simultaneous waves describe the shape of the delay only.
  // Do not count a paced wave or recovery group as an unpaced comparison.
  const smallerBursts=all.filter(r=>r.kind==='burst'&&r.n<1000)
    .map(({n,scheduled,beforeFirst})=>({n,scheduled,beforeFirst}))
  assert.deepEqual(smallerBursts.map(r=>r.n),[10,100,500])
  const pairs=all.slice(-8)
  const bursts=[0,2,4,6].map(i=>({...pairs[i],recovery:pairs[i+1].scheduled}))
  const [a,b,c,d]=bursts
  const improves=b.scheduled<a.scheduled&&c.scheduled<d.scheduled
  const recovers=b.recovery<=a.recovery&&c.recovery<=d.recovery
  return {workers,startup,pages,reads,handoffs,calls:reads+handoffs,writes:200,
    firstRoutes:all[0].scheduled,warmup:all[1].scheduled,smallerBursts,
    paced:all[5].scheduled,sustained:all[6].scheduled,save:all[6].save,bursts,improves,recovers}
}

export function compareTrials(logs){
  assert.ok(logs.length>0&&logs.length<=4)
  const trials=logs.map((text,i)=>queueTrial(text,order[i]))
  // Compare the normalized burst measurements, not the surrounding text or
  // startup metadata. Independent fresh stacks and chronology are separate checks.
  // Extra diagnostics must not turn a repeat of the original measurements into a distinct trial.
  const extra=new Set(['beforeFirst','localWindow','afterLast','htmlKiB','headers','lateStart','timers','resourcesByProcess'])
  assert.equal(new Set(trials.map(t=>JSON.stringify(t.bursts,(key,v)=>extra.has(key)?undefined:v))).size,logs.length)
  const decision=trials.length!==4?'incomplete':trials.every(t=>t.improves&&t.recovers)?'review-only':'hold'
  return {decision,trials}
}

if(process.argv[1]===fileURLToPath(import.meta.url)){
  try{
    const files=process.argv.slice(2)
    assert.ok(files.length>=1&&files.length<=4)
    console.log(JSON.stringify(compareTrials(files.map(f=>readFileSync(f,'utf8')))))
  }catch{
    console.error('STOP: check the isolated logs, order, coverage, timings and cleanup. No comparison published.')
    process.exitCode=1
  }
}

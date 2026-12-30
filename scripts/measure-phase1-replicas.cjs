// Optional disposable experiment: the same build, loopback port, origin,
// authentication and data checks as the single server. Never re-route a
// caller's cookie to a new host. No process is restarted if a worker fails.
const cluster=require('node:cluster')
const {resolve}=require('node:path')
const {url}=require('./local-supabase-target.cjs').checkedTarget(process.env)
if(!process.send || !cluster.isPrimary || url!=='http://127.0.0.1:56081' ||
  process.env.BAO_TEST_MIXED!=='1'||process.env.NEXT_PUBLIC_APP_URL!=='http://127.0.0.1:3200'||
  !/^bao-check-[0-9a-f]{12}$/.test(process.env.BAO_TEST_PROJECT))throw Error('Isolated worker test required')

const workers=new Set(), ready=new Set(), results=new Map()
const limit=4
const metric='phase1-local-resources'
let stopping=false,requested=false
function stop(code){
  if(stopping)return
  stopping=true
  if(!workers.size)process.exit(code)
  for(const worker of workers)worker.process.kill('SIGTERM')
  const timer=setTimeout(()=>{
    for(const worker of workers)worker.process.kill('SIGKILL')
  },5500)
  timer.unref()
  cluster.on('exit',()=>{if(!workers.size)process.exit(code)})
}
function submit(){
  const all=Array.from(results.values())
  if(all.length!==limit)return
  const sum=key=>all.reduce((n,r)=>n+r[key],0)
  const utilization=all.reduce((n,r)=>n+r.utilization,0)/limit
  const message={kind:metric,cpuMicroseconds:sum('cpuMicroseconds'),rss:sum('rss'),peakKiB:sum('peakKiB'),
    utilization,replicas:all.map(r=>({delay:r.delay,transport:r.transport,utilization:r.utilization}))}
  results.clear()
  requested=false
  if(process.connected)process.send(message)
}

process.on('SIGTERM',()=>stop(0))
process.on('SIGINT',()=>stop(1))
process.on('disconnect',()=>stop(1))
process.on('message',entry=>{
  if(stopping||entry?.kind!==metric)return
  if(requested||ready.size!==limit)return stop(1)
  requested=true
  for(const worker of workers)worker.send({kind:metric})
})

cluster.schedulingPolicy=cluster.SCHED_RR
cluster.setupPrimary({
  exec:resolve('node_modules/next/dist/bin/next'),
  args:['start','--hostname','127.0.0.1','--port','3200'],
  execArgv:['--require',resolve('scripts/measure-phase1-observe.cjs')],
})
cluster.on('exit',worker=>{
  workers.delete(worker)
  if(!stopping)stop(1)
})
for(let i=0;i<limit;i++){
  const worker=cluster.fork()
  workers.add(worker)
  worker.on('listening',s=>{
    if(stopping)return
    if(s.address!=='127.0.0.1'||s.port!==3200)return stop(1)
    ready.add(worker)
    if(ready.size===limit&&process.connected)process.send({kind:'phase1-local-ready',size:limit})
  })
  worker.on('message',entry=>{
    if(stopping||!process.connected)return
    if(entry?.kind==='phase1-local-rest')process.send(entry)
    if(entry?.kind!==metric)return
    if(!requested||results.has(worker))return stop(1)
    results.set(worker,entry)
    submit()
  })
}

// Test-only preload. Send endpoint labels and durations to our parent, never
// query strings, cookies, headers, request bodies, response rows or credentials.
const {url}=require('./local-supabase-target.cjs').checkedTarget(process.env)
if (url!=='http://127.0.0.1:56081'||process.env.NEXT_PUBLIC_APP_URL!=='http://127.0.0.1:3200')
  throw Error('Disposable performance fixture required')
require('./local-mailpit-fetch.cjs')
const call=globalThis.fetch
globalThis.fetch=async (input,init)=>{
  const target=new URL(typeof input==='string'?input:input.url??input)
  if(target.origin!==url||!process.send)return call(input,init)
  const match=target.pathname.match(/^\/rest\/v1\/(?:rpc\/)?([a-z_0-9]+)$/)
  const category=match?.[1]??(target.pathname.startsWith('/auth/v1/')?'auth':'other')
  const start=performance.now()
  let status=0
  try{
    const res=await call(input,init)
    status=res.status
    return res
  }finally{
    if(process.connected)process.send({kind:'phase1-local-rest',category,status,ms:performance.now()-start})
  }
}

// The middleware can issue its own HTTP requests outside the instrumented
// app fetch. Observe their combined transport without reading any payloads.
const {monitorEventLoopDelay}=require('node:perf_hooks')
const {subscribe}=require('node:diagnostics_channel')
const starts=new WeakMap()
const lag=monitorEventLoopDelay({resolution:10})
const knownCodes=new Set(['ECONNRESET','EPIPE','UND_ERR_SOCKET','UND_ERR_CONNECT_TIMEOUT','UND_ERR_HEADERS_TIMEOUT',
  'ETIMEDOUT','ECONNREFUSED','ENOBUFS','EADDRNOTAVAIL','EMFILE','ABORT_ERR','UND_ERR_ABORTED'])
let times={},failures={},previous=performance.eventLoopUtilization()
if(process.send&&process.env.BAO_TEST_MIXED==='1'){
  lag.enable()
  subscribe('undici:request:create',({request})=>{
    if(String(request.origin)!==url||typeof request.path!=='string')return
    const path=request.path.split('?',1)[0]
    const group=path==='/auth/v1/user'?'identity':path==='/rest/v1/profiles'?'profile':'data'
    starts.set(request,{group,at:performance.now()})
  })
  const finish=(request,failed)=>{
    const mark=starts.get(request)
    if(!mark)return
    starts.delete(request)
    const {group,at}=mark
    ;(times[group]??=[]).push(performance.now()-at)
    if(failed){
      const reasons=(failures[group]??={})
      reasons[failed]=(reasons[failed]??0)+1
    }
  }
  subscribe('undici:request:headers',({request,response})=>finish(request,response.statusCode>=400?String(response.statusCode):null))
  subscribe('undici:request:error',({request,error})=>finish(request,knownCodes.has(error?.code)?error.code:'transport'))
}

// Only aggregate resource use of our own local app server. This hook is
// outside the application and cannot be enabled by an incoming HTTP request.
if(process.send)process.on('message',message=>{
  if(message?.kind!=='phase1-local-resources'||!process.connected)return
  const cpu=process.cpuUsage()
  const elapsed=performance.eventLoopUtilization(previous)
  previous=performance.eventLoopUtilization()
  const delay=lag.count?{p95:Math.round(lag.percentile(95)/1e5)/10,max:Math.round(lag.max/1e5)/10}:null
  lag.reset()
  const transport={}
  for(const [group,durations] of Object.entries(times)){
    durations.sort((a,b)=>a-b)
    transport[group]={count:durations.length,failed:Object.values(failures[group]??{}).reduce((n,k)=>n+k,0),
      reasons:failures[group]??{},
      p95:Math.round(durations[Math.ceil(durations.length*0.95)-1]*10)/10}
  }
  times={};failures={}
  process.send({kind:'phase1-local-resources',cpuMicroseconds:cpu.user+cpu.system,
    delay,transport,utilization:Math.round(elapsed.utilization*1000)/10,
    rss:process.memoryUsage().rss,peakKiB:process.resourceUsage().maxRSS})
})

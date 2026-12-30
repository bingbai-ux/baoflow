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

// Only aggregate resource use of our own local app server. This hook is
// outside the application and cannot be enabled by an incoming HTTP request.
if(process.send)process.on('message',message=>{
  if(message?.kind!=='phase1-local-resources'||!process.connected)return
  const cpu=process.cpuUsage()
  process.send({kind:'phase1-local-resources',cpuMicroseconds:cpu.user+cpu.system,
    rss:process.memoryUsage().rss,peakKiB:process.resourceUsage().maxRSS})
})

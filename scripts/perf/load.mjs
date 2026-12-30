import {performance} from 'node:perf_hooks'
import {setTimeout as wait} from 'node:timers/promises'
const id='00000000-0000-4000-8000-000000000001'
const paths=['/deals','/clients','/deals','/','/deals/'+id+'/quote-builder','/deals','/clients','/inventory','/','/deals/'+id]
const base='http://127.0.0.1:3000'
const distinct=process.env.DISTINCT_SALES==='1'
const sampleUsers=async()=>Number(await (await fetch('http://127.0.0.1:4555/sample-users')).text())
if(distinct) await sampleUsers()
let round=0
for (const n of [10,100,500,1000,1000,10]){
 round++
 let failures=0,peak=0,active=0
 const errors={}
 const stages=[]
 const queue=[]
 const bytes=[]
 const p95=values=>values.length?values.sort((a,b)=>a-b)[Math.ceil(values.length*.95)-1]:null
 const fail=kind=>{failures++;errors[kind]=(errors[kind]||0)+1}
 const start=performance.now()
 const ms=await Promise.all(Array.from({length:n},async(_,i)=>{
  if(!process.env.BURST) await wait(i*Math.min(40,60000/n))
  const index=(process.env.BURST?10000:0)+round*1000+i
  const user=distinct?'10000000-0000-4000-8000-'+String(index).padStart(12,'0'):id
  const token=distinct?'sample-'+index+'-sales':'local-'+i+'-sales'
  const cookie='sb-127-auth-token=base64-'+Buffer.from(JSON.stringify({access_token:token,refresh_token:'mock',expires_at:2e9,user:{id:user}})).toString('base64url')
  peak=Math.max(peak,++active)
  const t=performance.now()
  try{
   const r=await fetch(base+paths[i%paths.length],{headers:{cookie},redirect:'manual',signal:AbortSignal.timeout(30000)})
   const body=await r.text()
   const elapsed=performance.now()-t
   const waiting=r.headers.get('X-Fixture-Queue-Ms')
   if(waiting!==null && Number.isFinite(Number(waiting))){
     queue.push(Number(waiting))
     stages.push(Math.round(elapsed-Number(waiting)))
   }
   bytes.push(Buffer.byteLength(body))
   if(r.status!==200||!body.includes('main-content')||body.includes('$RX(')) fail(r.status===200?'render':'http-'+r.status)
  }catch(e){fail(e.name==='TimeoutError'?'timeout':'transport')}finally{active--}
  return Math.round(performance.now()-t)
 }))
 ms.sort((a,b)=>a-b)
 const users=distinct?await sampleUsers():undefined
 console.log(JSON.stringify({n,peak,users,failures,errors,queueSamples:queue.length,queue95:p95(queue),outsideQueue95:p95(stages),htmlBytes95:p95(bytes),p50:ms[Math.ceil(n/2)-1],p95:ms[Math.ceil(n*.95)-1],total:Math.round(performance.now()-start)}))
 if(distinct && (failures || users!==n)) process.exitCode=1
 if(failures>n*.05 || (distinct && users<n-failures))break
}

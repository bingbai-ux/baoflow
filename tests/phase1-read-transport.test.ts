import assert from 'node:assert/strict'
import {test} from 'node:test'
import {createReadHealth,type ReadReport} from '../src/lib/supabase/read-health'
import {createReadQueue,readParallelism} from '../src/lib/supabase/read-queue'
import {createReadTransport} from '../src/lib/supabase/read-transport'

const base='http://127.0.0.1:56081'
test('each worker has a bounded number of reads even if a deployment is misconfigured',()=>{
  assert.equal(readParallelism(undefined),32)
  for(const value of [1,8,16,32])assert.equal(readParallelism(String(value)),value)
  for(const invalid of ['','8.5','-1','0','00',' 8','33','1e2','999','16foo']){
    assert.throws(()=>readParallelism(invalid),/BAO_READ_PARALLELISM/)
  }
})
function gate(){
  let release!:()=>void
  const until=new Promise<void>(accept=>{release=accept})
  const seen:string[]=[]
  const send=createReadTransport(createReadQueue(1,2,500,()=>Error('busy')),async(input,init)=>{
    const req=new Request(input,init)
    const label=req.headers.get('x-synthetic')??new URL(req.url).pathname
    seen.push(label)
    if(label==='first')await until
    if(label==='reject')throw Error('unavailable')
    return new Response(label)
  })
  const request=(label:string,signal?:AbortSignal)=>new Request(base+'/auth/v1/user',
    {headers:{'x-synthetic':label},signal})
  const first=send(request('first'))
  return {first,send,request,release,seen}
}

test('parallel identity, REST and selected RPC requests retain their own headers and strict order',async()=>{
  const {first,send,request,release,seen}=gate()
  const second=send(base+'/rest/v1/profiles',{headers:{'x-synthetic':'second'}})
  const third=send(new URL(base+'/rest/v1/rpc/phase1_customer_workspace'),{method:'POST',headers:{'x-synthetic':'third'}})
  await assert.rejects(send(request('overflow')),/busy/)
  assert.deepEqual(seen,['first'])
  release()
  assert.deepEqual(await Promise.all([first,second,third].map(async row=>(await row).text())),['first','second','third'])
  assert.deepEqual(seen,['first','second','third'])
})

test('a cancelled or failed read never runs again and never strands a permit',async()=>{
  const {first,send,request,release,seen}=gate()
  const ctrl=new AbortController()
  const cancelled=send(request('cancelled',ctrl.signal))
  const next=assert.rejects(send(request('reject')),/unavailable/)
  ctrl.abort()
  await assert.rejects(cancelled,{name:'AbortError'})
  await assert.rejects(send(request('past',ctrl.signal)),{name:'AbortError'})
  const last=send(request('last'))
  release()
  await Promise.all([first,next,last])
  assert.deepEqual(seen,['first','reject','last'])
})

test('updates, session refresh, unreviewed procedures and file transfer are never queued or retried',async()=>{
  const {first,send,release,seen}=gate()
  const other=['/rest/v1/rpc/phase1_handoff_apply','/auth/v1/token','/rest/v1/profiles','/storage/v1/object/x','/rest/v1/rpc/phase1_customer_workspace_copy',
    '/rest/v1/rpc/phase1_customer_dates','/rest/v1/rpc/phase1_handoff_summaries']
  for(const path of other)await send(base+path,{method:'POST'})
  await send(base+'/storage/v1/object/x')
  assert.deepEqual(seen,['first',...other,'/storage/v1/object/x'])
  release()
  await first
})

test('only aggregate read delays and service errors trigger a bounded warning, never an identifier or request data',async()=>{
  let now=0
  const events:ReadReport[]=[]
  const observe=createReadHealth(event=>events.push(event),()=>now)
  const synthetic='PRIVATE-ORDER-SYNTHETIC'
  const expected=new Error(synthetic)
  const limit=createReadQueue(1,0,1000,()=>new Error(synthetic))
  const transport=createReadTransport(limit,async input=>{
    if(String(input).includes('unavailable'))throw expected
    return new Response(synthetic,{status:503})
  },observe)
  observe('profile',1,2,403)
  observe('identity',10,10,'aborted')
  assert.equal(events.length,0)
  const res=await transport(base+'/rest/v1/orders?id='+synthetic,{headers:{'x-private':synthetic}})
  assert.equal(res.status,503)
  assert.equal(await res.text(),synthetic)
  assert.equal(events.length,1)
  assert.equal(events[0].counts.data.server,1)
  assert.equal(events[0].counts.identity.aborted,1)
  assert.equal(events[0].counts.profile.denied,1)
  for(const path of ['/rest/v1/rpc/phase1_handoff_apply','/auth/v1/token']){
    await transport(base+path,{method:'POST',body:synthetic})
  }
  await assert.rejects(transport(base+'/rest/v1/unavailable'),error=>error===expected)
  const first=transport(base+'/rest/v1/profiles')
  await assert.rejects(transport(base+'/rest/v1/profiles'),error=>error instanceof Error && error.message===synthetic)
  await first
  observe('identity',650,401,200)
  observe('data',2,3,429)
  assert.equal(events.length,1)
  now=60_001
  observe('profile',1,2,200)
  assert.equal(events.length,2)
  const {profile,identity,data}=events[1].counts
  assert.equal(profile.busy,1)
  assert.equal(profile.server,1)
  assert.equal(data.network,1)
  assert.equal(data.throttled,1)
  assert.equal(data.requests,2)
  assert.equal(identity.slow,1)
  assert.equal(identity.queued,1)
  assert.deepEqual([identity.maxQueueMs,identity.maxHeadersMs],[650,401])
  assert.doesNotMatch(JSON.stringify(events),/PRIVATE|127\.0|orders|unavailable|rest\/v1|x-private/)
})

test('a failed alert cannot trigger a retry or change the response; its count survives until next opportunity',async()=>{
  let calls=0,now=0
  const events:ReadReport[]=[]
  const observe=createReadHealth(event=>{
    if(!now)throw Error('log unavailable')
    events.push(event)
  },()=>now)
  const request=createReadTransport(createReadQueue(1,1,1000,()=>Error('busy')),async()=>{
    calls++
    return new Response(null,{status:429})
  },observe)
  const response=await request(base+'/rest/v1/rpc/phase1_factory_work',{method:'POST'})
  assert.equal(response.status,429)
  assert.equal(calls,1)
  now=70_000
  observe('data',1,2,200)
  assert.equal(events[0].counts.data.throttled,1)
  assert.equal(events[0].counts.data.missedReports,1)
  assert.equal(events[0].counts.data.requests,2)
})

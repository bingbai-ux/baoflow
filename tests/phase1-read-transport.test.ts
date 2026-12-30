import assert from 'node:assert/strict'
import {test} from 'node:test'
import {createReadQueue} from '../src/lib/supabase/read-queue'
import {createReadTransport} from '../src/lib/supabase/read-transport'

const base='http://127.0.0.1:56081'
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

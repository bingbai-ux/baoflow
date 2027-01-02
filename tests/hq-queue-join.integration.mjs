// Import only in --queue-candidate. Stick to synthetic counters and callbacks.
import test from 'node:test'
import assert from 'node:assert/strict'
import {queuePages} from '../scripts/measure-phase1-mixed.mjs'
import reads from '../src/lib/supabase/read-queue.ts'
import handoffs from '../src/lib/handoffs/read-limit.ts'

test('queue windows belong to the same reply, stage and expected role',()=>{
  const clients=[{reply:'1-10',ms:14,handoff:true},{reply:'3-12',ms:6,handoff:false}]
  const read=['read',1,1,2,3,'ok']
  const spans=[[5,1,2,2,12,'3-12',[read],{read:1,handoff:0}],
    [14,2,10,2,11,'1-10',[read,['handoff',1,3,4,7,'ok']],{read:1,handoff:1}]]
  const {pages,paired}=queuePages(10,2,clients,spans,3)
  for(const calls of [null,0,2,4])assert.equal(queuePages(10,2,clients,spans,calls),null)
  assert.deepEqual(paired,{n:2,p50:0,p95:1,negative:0})
  assert.deepEqual(pages.map(p=>[p.wait,p.work,p.both,p.other,p.readCount,p.handoffCount]),
    [[1,1,0,3,1,0],[2,3,1,8,1,1]])
  for(const mutate of [
    v=>{v[0][7].read=0},v=>{v[1][7].handoff=0},v=>{v[1][7]=null},
    v=>v.pop(),v=>{v[1]=v[0]},v=>{v[0][5]='3-11'},v=>{v[1][4]=10},
    v=>{v[0][6]=[]},v=>{v[1][6].pop()},v=>{v[1][6].shift()},
    v=>{v[0][6].push(['handoff',1,2,3,4,'ok'])},v=>{v[0][6][0][5]='open'},
    v=>{v[1][6][1][4]=15},v=>{v[1].pop()},v=>{v[0]=undefined},
  ]){
    const copy=structuredClone(spans)
    mutate(copy)
    assert.equal(queuePages(10,2,clients,copy,3),null)
  }
  assert.equal(queuePages(10,2,[clients[0],{...clients[1],handoff:null}],spans,3),null)
})

test('one omitted and one extra read on separate pages cannot cancel out',()=>{
  const clients=[{reply:'2-1',ms:3,handoff:false},{reply:'2-2',ms:3,handoff:false}]
  const r=['read',0,0,1,2,'ok']
  const a=[3,1,1,1,1,'2-1',[r,r],{read:2,handoff:0}]
  const b=[3,1,1,1,2,'2-2',[r,r],{read:2,handoff:0}]
  assert.ok(queuePages(0,2,clients,[a,b],4))
  b[6].push(a[6].pop())
  assert.equal(queuePages(0,2,clients,[a,b],4),null)
})

test('a waking owner cannot claim a queued or interrupted observation',async()=>{
  const limit=reads.createReadQueue(1,1,5000,()=>new Error('full'))
  const gate=Promise.withResolvers(),events=[]
  const signal=new AbortController()
  assert.equal('__baoLocalQueue' in globalThis,false)
  Object.defineProperty(globalThis,'__baoLocalQueue',{configurable:true,value:lane=>{
    const trace=[lane]
    events.push(trace)
    return {
      permit:()=>trace.push('grant'),dispatch:()=>trace.push('start'),finish:s=>trace.push(s),
    }
  }})
  try{
    const active=limit(()=>gate.promise)
    const abandoned=limit(()=>Promise.reject(Error('unexpected read')),signal.signal)
    await assert.rejects(limit(()=>Promise.resolve(0)),/full/)
    signal.abort(Error('cancelled'))
    await assert.rejects(abandoned,/cancelled/)
    const next=limit(()=>Promise.resolve(2))
    gate.resolve(1)
    assert.deepEqual(await Promise.all([active,next]),[1,2])
    await assert.rejects(limit(()=>Promise.reject(Error('read failed'))),/read failed/)
    await assert.rejects(limit(()=>Promise.resolve(0),signal.signal),/cancelled/)
    assert.equal(await limit(()=>Promise.resolve(3)),3)
    assert.equal(await handoffs.createHandoffLimit(1,1,5000)(()=>Promise.resolve(4)),4)
    const cancelled=new AbortController()
    assert.equal(await limit(async()=>{cancelled.abort();return 5},cancelled.signal),5)
    assert.deepEqual(events,[
      ['read','start','ok'],['read','failed'],['read','failed'],['read','grant','start','ok'],
      ['read','start','failed'],['read','failed'],['read','start','ok'],['handoff','start','ok'],['read','start','failed'],
    ])
  }finally{
    delete globalThis.__baoLocalQueue
    gate.resolve(1)
  }
})

import assert from 'node:assert/strict'
import test from 'node:test'
import {queueIntervals} from '../scripts/hq-queue.mjs'

test('each millisecond belongs to one page interval even when waits and calls overlap',()=>{
  const a=Object.freeze(['read',1,3,5,11,'ok'])
  const b=Object.freeze(['handoff',2,6,7,9,'ok'])
  const c=Object.freeze(['read',9,9,9,11,'ok'])
  const expected={wait:4,work:4,both:2,other:4,queued:5,resume:3,readCount:2,handoffCount:1}
  assert.deepEqual(queueIntervals(14,Object.freeze([b,c,a])),expected)
  assert.deepEqual(queueIntervals(14,[a,b,c]),expected)
  // One request can run for the entire time another awaits its permit.
  assert.deepEqual(queueIntervals(10,[['read',0,0,0,10,'ok'],['handoff',0,10,10,10,'ok']]),
    {wait:0,work:0,both:10,other:0,queued:10,resume:0,readCount:1,handoffCount:1})
})

test('equal parallel calls count separately while sharing durations, including unrounded edges',()=>{
  const same=['handoff',0.125,0.25,0.5,1.75,'ok']
  assert.deepEqual(queueIntervals(2.125,[same,[...same]]),
    {wait:0.375,work:1.25,both:0,other:0.5,queued:0.125,resume:0.25,readCount:0,handoffCount:2})
  assert.deepEqual(queueIntervals(3,[['read',0,0,0,1,'ok'],['read',1,1,2,3,'ok'],['read',1,1,1,1,'ok']]),
    {wait:1,work:2,both:0,other:0,queued:0,resume:1,readCount:3,handoffCount:0})
})

test('invalid, missing, failed, aborted and unfinished samples invalidate the entire page',()=>{
  const row=['read',1,2,3,4,'ok']
  for(const total of [undefined,null,0,-1,3.99999,NaN,Infinity,'4'])
    assert.equal(queueIntervals(total,[row]),null)
  for(const reads of [undefined,null,{},[],Array(1),row])
    assert.equal(queueIntervals(4,reads),null)
  for(const bad of [null,{},Array(6),row.slice(0,5),[...row,1],['other',1,2,3,4,'ok'],
    ...['failed','aborted',undefined].map(outcome=>[...row.slice(0,5),outcome]),
    ['read',-1,2,3,4,'ok'],['read',2,1,3,4,'ok'],['read',1,3,2,4,'ok'],['read',1,2,4,3,'ok']])
    assert.equal(queueIntervals(4,[row,bad]),null)
  for(const index of [1,2,3,4])for(const value of [NaN,Infinity,null,undefined,String(index)]){
    const bad=[...row]
    bad[index]=value
    assert.equal(queueIntervals(4,[row,bad]),null)
  }
})

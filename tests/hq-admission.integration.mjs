// Run only in an isolated admission candidate. No actors, network or DB.
import assert from 'node:assert/strict'
import {test} from 'node:test'
import {runAdmissionStages,scheduledSummary} from '../scripts/measure-phase1-mixed.mjs'

for(const count of [100,1000]){
  test('same preparation and four paired bursts with immediate recovery, cohort '+count,async()=>{
    const stages=[]
    const complete=await runAdmissionStages(count,async(...args)=>{stages.push(args);return true})
    assert.equal(complete,true)
    const sizes=count===100?[10,100]:[10,100,500,1000]
    assert.deepEqual(stages.slice(0,-8),[
      ['firstRoutes',10,200,10],['warmup',10,200,10],...sizes.map(n=>['paced',n,40,n]),
      ['sustained',count*2,40,count*2],...sizes.slice(0,-1).map(n=>['burst',n,0,n]),
    ])
    const pairs=stages.slice(-8)
    for(const [i,cap] of [count,32,32,count].entries()){
      const trial={round:i+1,arm:i===0||i===3?'A':'B',trialCap:cap}
      assert.deepEqual(pairs[2*i],['burst',count,0,cap,trial])
      assert.deepEqual(pairs[2*i+1],['recovery',10,0,10,{...trial,after:'burst',afterSize:count}])
    }
  })
}

test('any failed or missing stage stops growth, including a failed recovery',async()=>{
  const expected=[]
  await runAdmissionStages(1000,(...args)=>{expected.push(args);return true})
  for(const [i,[kind,size,,,trial]] of expected.entries()){
    for(const failed of [false,undefined]){
      const calls=[]
      const result=await runAdmissionStages(1000,(...args)=>{
        calls.push(args)
        return calls.length===i+1?failed:true
      })
      assert.equal(result,false)
      const allowed=expected.slice(0,i+1)
      if(kind!=='recovery')allowed.push(['recovery',10,0,10,{...trial,after:kind,afterSize:size}])
      assert.deepEqual(calls,allowed)
    }
  }
})

test('never continue a hard stop or silently substitute a different cohort',async()=>{
  let calls=0
  await assert.rejects(runAdmissionStages(500,()=>{calls++;return true}),assert.AssertionError)
  assert.equal(calls,0)
  await assert.rejects(runAdmissionStages(100,async()=>{
    calls++
    throw Error('hard stop')
  }),/hard stop/)
  assert.equal(calls,1)
})

test('schedule-to-body percentiles use nearest ranks and count strictly over 20 seconds before rounding',()=>{
  const values=[20000.04,20000,...Array.from({length:18},(_,i)=>i+1)]
  assert.deepEqual(scheduledSummary(20,values),{n:20,p50:10,p95:20000,max:20000,over20s:1})
  assert.equal(values[0],20000.04)
  assert.deepEqual(scheduledSummary(4,[23000,20000,0,19999.9]),{n:4,p50:19999.9,p95:23000,max:23000,over20s:1})
  assert.deepEqual(scheduledSummary(1,[20000]),{n:1,p50:20000,p95:20000,max:20000,over20s:0})
})

test('reject missing, extra, empty, sparse and invalid timing samples',()=>{
  assert.equal(scheduledSummary(0,[]),null)
  for(const values of [null,undefined,[1],[1,2,3],new Array(2),[0,NaN],[Infinity,1],[1,-1],[0,'20']]){
    assert.equal(scheduledSummary(2,values),null)
  }
})

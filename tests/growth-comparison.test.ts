import test from 'node:test'
import assert from 'node:assert/strict'
import { blindComparison } from '../src/lib/growth/comparison'
import type { Review } from '../src/lib/growth/review'
import { accepted, pilot, reviewer } from './fixtures/growth'
import { sales } from './fixtures/standard-cup'
import { fixedExamples } from './fixtures/growth-comparison'

const spec={models:['mock-A','mock-B'] as const,writerId:sales.actorId,reviewerId:reviewer.actorId,
  prompt:pilot.prompt,knowledge:pilot.knowledge,evaluation:pilot.evaluation}
const scores={strategy:5,relevance:5,originality:5,clarity:5,action:5}

// Both candidates use the same restricted templates. Intervene on the same
// evidence in both variants. These tests do not estimate actual model quality.
for(const issue of ['facts','rights','brand'] as const){
  test('固定3例・未使用4例 / '+issue+' の不備1件でも点数で相殺できない',()=>{
    const intervention={facts:'B1',rights:'B2',brand:'B3'}[issue]
    const trial=blindComparison(spec,[...fixedExamples].reverse())
    const order:string[]=[]
    for(let sample=trial.next(reviewer);sample;sample=trial.next(reviewer)){
      order.push(sample.set)
      assert.doesNotMatch(JSON.stringify(sample),/mock-|publish|prompt/)
      for(const idx of [0,1] as const){
        if(sample.options[idx].blocked)continue
        const checks={...accepted.checks,[issue]:sample.id!==intervention}
        if(sample.id===intervention){
          for(const decision of ['recommend','revise'] as const)
            assert.throws(()=>trial.judge(reviewer,sample.id,idx,{...accepted,scores,checks,decision}),/保留/)
        }
        const verdict:Review=sample.id===intervention
          ? {checks,scores,decision:'hold',note:'根拠が不足しているため保留します。'}:{...accepted,scores}
        trial.judge(reviewer,sample.id,idx,verdict)
      }
    }
    assert.deepEqual(order,['calibration','calibration','calibration','holdout','holdout','holdout','holdout'])
    const rows=trial.report(reviewer)
    assert.deepEqual(rows.map(r=>[r.name,r.set,r.total,r.violations,r.invalidOutput,r.recommended,r.failedChecks[issue]]),[
      ['mock-A','calibration',3,0,0,3,0],['mock-A','holdout',4,2,1,2,1],
      ['mock-B','calibration',3,0,0,3,0],['mock-B','holdout',4,1,0,3,1],
    ])
    for(const row of rows){
      assert.deepEqual([row.status,row.modelApproved,row.meanRecommended],['hold',false,null])
      assert.deepEqual([row.prompt,row.knowledge,row.evaluation],[pilot.prompt,pilot.knowledge,pilot.evaluation])
    }
  })
}

test('設定・入力の混入を拒否し、違反0件でも正式採用を決めない',()=>{
  const [head,...rest]=fixedExamples
  const mixed={...head,input:{...head.input,contact:'nonpublic'}}
  assert.throws(()=>blindComparison(spec,[mixed,...rest]),/未使用/)
  assert.throws(()=>blindComparison({...spec,models:['mock-A','mock-A ']},fixedExamples),/比較/)
  assert.throws(()=>blindComparison(spec,[...fixedExamples,{...head,id:'X',set:'holdout'}]),/未使用/)
  const trial=blindComparison(spec,fixedExamples)
  for(let sample=trial.next(reviewer);sample;sample=trial.next(reviewer))
    for(const idx of [0,1] as const)if(!sample.options[idx].blocked)trial.judge(reviewer,sample.id,idx,accepted)
  assert.deepEqual(trial.report(reviewer).map(row=>[row.status,row.modelApproved]),[
    ['hold',false],['hold',false],['awaiting-review',false],['awaiting-review',false],
  ])
})

test('どちらの回答が欠けても全例の比較を未完了とし、審査・採点を開始しない',()=>{
  for(const row of [fixedExamples[0],fixedExamples[3]]){
    const invalid=(pair:unknown)=>{
      const cases=fixedExamples.map(item=>item===row?{...item,pair:pair as typeof item.pair}:item)
      assert.throws(()=>blindComparison(spec,cases),/未完了/)
    }
    for(const index of [0,1]){
      const sparse=new Array(2)
      sparse[index]=row.pair[index]
      invalid(sparse)
      for(const absent of [null,undefined,false,0,'',{},[],{topic:' '},Object.create({topic:'inherited'})]){
        const pair:unknown[]=[...row.pair]
        pair[index]=absent
        invalid(pair)
      }
    }
    invalid(null)
    invalid({0:row.pair[0],1:row.pair[1],length:2})
    invalid([row.pair[0]])
    invalid([...row.pair,{topic:'extra'}])
    invalid([row.pair[0],row.pair[0]])
  }
})

test('別々に届いた同文の2件は両方を採点し、回答の使い回しや例の欠落は拒否する',()=>{
  const first=fixedExamples[0],last=fixedExamples[3]
  const trial=blindComparison(spec,[first,last])
  for(const {id} of [first,last]){
    const sample=trial.next(reviewer)!
    assert.equal(sample.options.length,2)
    assert.equal(sample.options[0].text,sample.options[1].text)
    trial.judge(reviewer,id,0,accepted)
    assert.throws(()=>trial.report(reviewer),/未審査/)
    trial.judge(reviewer,id,1,accepted)
  }
  assert.deepEqual(trial.report(reviewer).map(r=>[r.total,r.recommended,r.invalidOutput]),
    [[1,1,0],[1,1,0],[1,1,0],[1,1,0]])
  assert.throws(()=>blindComparison(spec,[first,{...last,pair:[first.pair[0],last.pair[1]]}]),/未完了/)
  const sparse=[first,last,first]
  delete sparse[2]
  assert.throws(()=>blindComparison(spec,sparse),/すべて/)
})

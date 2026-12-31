import test from 'node:test'
import assert from 'node:assert/strict'
import { evaluateGrowth, type FollowUp, type Intake } from './fixtures/growth-evaluation'

// Known checks only. The separately fixed batch is never imported here.
const sale={wonOn:'2027-01-05',bookedJpy:2533,costJpy:1800}
const known:readonly Intake[]=[
  [101,100,80,60,40,20], [102,60,60,60,60,60], [103,69,69,69,69,69],
  [104,90,90,90,90,90], [105,100,100,100,100,null], [106,0,0,0,0,0],
]
const observed:readonly FollowUp[]=[
  [106,'pending',null], [105,sale,0], [104,'lost',9], [103,'lost',11], [102,'lost',15], [101,sale,25],
]

test('成約見込みは受付時の配点。成約と失注の全組で上位・同点・下位を数え、未決や点数欠落を分ける',()=>{
  const result=evaluateGrowth(known,observed)
  assert.deepEqual(result.rows.map(r=>r.points),[69,60,69,90,null,0])
  assert.deepEqual(result.conversion,{won:2,lost:3,pending:1,missingScores:1,possible:6,
    compared:3,higher:1,tied:1,lower:1,concordance:0.5})
  assert.deepEqual(result.grossJpy,{count:2,known:2,observed:1466,total:1466})
  assert.deepEqual(result.humanSeconds,{count:6,known:5,observed:60,total:null})
  const flipped=evaluateGrowth(known,observed.map(([key]):FollowUp=>[key,'pending',0]))
  assert.deepEqual(flipped.rows.map(r=>r.points),result.rows.map(r=>r.points))
  assert.equal(flipped.conversion.concordance,null)
  assert.equal(flipped.grossJpy.total,null)
  assert.equal(flipped.humanSeconds.total,0)
})

test('成約しても売上未確定・原価不明は粗利不明。確認済みの赤字・0円・人の介入なしを区別する',()=>{
  const result=evaluateGrowth(known.slice(0,4),[
    [101,{...sale,bookedJpy:null},null],[102,{...sale,costJpy:null},null],
    [103,{...sale,costJpy:2600},null],[104,{...sale,costJpy:2533},null],
  ])
  assert.equal(result.conversion.won,4)
  assert.deepEqual(result.rows.map(r=>r.grossJpy),[null,null,-67,0])
  assert.deepEqual(result.grossJpy,{count:4,known:2,observed:-67,total:null})
  assert.deepEqual(result.humanSeconds,{count:4,known:0,observed:null,total:null})
})

test('相談と結果の重複・欠落・別番号、期間外の成約、秒数や点数の不備は一式を止める',()=>{
  assert.throws(()=>evaluateGrowth([...known,known[0]],observed),/1対1/)
  assert.throws(()=>evaluateGrowth(known,[...observed,observed[0]]),/1対1/)
  assert.throws(()=>evaluateGrowth(known,observed.slice(1)),/1対1/)
  assert.throws(()=>evaluateGrowth([known[0]],[[102,'lost',1]]),/相談番号/)
  for(const wonOn of ['2027-01-04','2027-02-01','2027-01-32'])
    assert.throws(()=>evaluateGrowth([known[0]],[[101,{...sale,wonOn},0]]),/成約日/)
  for(const seconds of [-1,NaN,0.5])
    assert.throws(()=>evaluateGrowth([known[0]],[[101,'pending',seconds]]),/秒数/)
  assert.throws(()=>evaluateGrowth([[101,101,90,90,90,90]],[[101,'lost',0]]),/根拠/)
})

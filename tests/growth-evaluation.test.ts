import test from 'node:test'
import assert from 'node:assert/strict'
import { evaluateGrowth, type FollowUp, type Intake } from './fixtures/growth-evaluation'
import { bindIntake, nextCheck, requireDistinct } from './growth-evaluation.compare'

// Known checks only. The separately fixed batch is never imported here.
const sale={wonOn:'2027-01-05',bookedJpy:2533,costJpy:1800}
const known:readonly Intake[]=[
  [101,100,80,60,40,20], [102,60,60,60,60,60], [103,69,69,69,69,69],
  [104,90,90,90,90,90], [105,100,100,100,100,null], [106,0,0,0,0,0],
]
const compareRankings=bindIntake(known)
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

test('既知の成約と失注の同じ組にだけ両方式を適用し、欠測組の両極端を残す',()=>{
  const original=evaluateGrowth(known,observed)
  const result=compareRankings(known,original)
  assert.deepEqual(result.rows.map(r=>r.reference),[60,60,69,90,null,0])
  assert.deepEqual(result.pending,[106])
  assert.deepEqual(result.missing,[{key:105,decision:'won'}])
  assert.deepEqual([result.possible,result.compared,result.omitted],[6,3,3])
  assert.deepEqual(result.pilot,{higher:1,tied:1,lower:1,concordance:0.5,allLower:0.25,allHigher:0.75})
  assert.deepEqual(result.reference,{higher:0,tied:1,lower:2,concordance:1/6,allLower:1/12,allHigher:7/12})
  const pending=evaluateGrowth(known,observed.map(([key]):FollowUp=>[key,'pending',null]))
  const blank=compareRankings(known,pending)
  assert.deepEqual(blank.rows.map(r=>[r.pilot,r.reference]),result.rows.map(r=>[r.pilot,r.reference]))
  for(const tally of [blank.pilot,blank.reference])
    assert.deepEqual([tally.concordance,tally.allLower,tally.allHigher],[null,null,null])
})

test('仮配点が同じ69点でも受付5項目の差替えを拒否する',()=>{
  const original=evaluateGrowth(known,observed)
  const changed:readonly Intake[]=[[101,90,80,60,70,20],...known.slice(1)]
  assert.equal(evaluateGrowth(changed,observed).rows[0].points,original.rows[0].points)
  assert.equal(compareRankings(structuredClone(known),original).rows[0].reference,60)
  assert.throws(()=>compareRankings(changed,original),/受付5項目/)
})

test('比較時の受付の抜け、重複、根拠や既知集計の差替えは停止',()=>{
  const original=evaluateGrowth(known,observed)
  assert.throws(()=>compareRankings(known.slice(1),original))
  assert.throws(()=>compareRankings([known[1],...known.slice(1)],original))
  assert.throws(()=>compareRankings([[101,99,80,60,40,20],...known.slice(1)],original))
  assert.throws(()=>compareRankings(known,{...original,conversion:{...original.conversion,compared:6}}))
  assert.deepEqual(compareRankings(known,{...original,rows:[...original.rows].reverse()}),compareRankings(known,original))
})

test('未使用の条件は番号と5項目の両方で照合し、番号だけの変更・組内重複を拒否',()=>{
  const [first,second]=known
  requireDistinct([first],[second])
  assert.throws(()=>requireDistinct([first],[[101,60,60,60,60,60]]),/重複/)
  assert.throws(()=>requireDistinct([second],[[101,60,60,60,60,60]]),/重複/)
  assert.throws(()=>requireDistinct([first],[second,second]),/重複/)
})

test('欠測の両端が重なるか接する、下限が半分以下、比較不能の場合は両方式とも保留',()=>{
  const band=(allLower:number|null,allHigher:number|null)=>({allLower,allHigher})
  const low=band(0.25,0.5),high=band(0.75,1)
  assert.equal(nextCheck(high,low),'pilot')
  assert.equal(nextCheck(low,high),'reference')
  for(const [a,b] of [[low,low],[low,band(0.5,0.75)],[band(0,0.25),band(0.5,1)],
    [band(0.5,0.75),high],[band(0,1),high],[band(null,null),high]]){
    assert.equal(nextCheck(a,b),'hold')
    assert.equal(nextCheck(b,a),'hold')
  }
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

import test from 'node:test'
import assert from 'node:assert/strict'
import { inspectionRate, reviewForOrder, reviewSummary, type FactoryMarks } from '../src/lib/process/factory-review'

const record = {decision:'approved',revision:1,capacity:800,unit:'個',through:'2027-02-28'} as const
const marks: FactoryMarks = { cup: record }

test('従来の案件、確認待ち、停止、単位違い、期限切れを承認済みにしない', () => {
  assert.equal(reviewForOrder({}), null)
  assert.equal(reviewForOrder(marks,'cup','個')?.blocked,false)
  assert.equal(reviewForOrder(marks,'bag','個')?.blocked,true)
  assert.equal(reviewForOrder(marks,'cup','kg')?.blocked,true)
  for (const decision of ['checking','hold','expired'] as const) {
    assert.equal(reviewForOrder({cup:{...record,decision}},'cup','個')?.blocked,true)
  }
  assert.equal(reviewForOrder({cup:{...record,unit:null}},'cup','個')?.blocked,true)
  const hold = { ...marks, all: { ...record, decision:'hold' as const } }
  assert.equal(reviewForOrder(hold,'cup','個')?.blocked,true)
  assert.equal(reviewForOrder(hold)?.blocked,true)
  assert.equal(reviewForOrder({ ...marks, all: { ...record, decision:'cleared' } },'cup','個')?.blocked,false)
  assert.equal(reviewForOrder({ ...marks, all: { ...record, decision:'cleared' } },'box','個')?.blocked,true)
})

test('同一の製品評価を繰り返さず、混在する別商品の未確認は残す', () => {
  const cup = {specification:{template:'cup'},quantity_unit:'個'} as const
  const summary = reviewSummary(marks,[cup,cup,{specification:{template:'film'},quantity_unit:'巻'}])
  assert.equal(summary.match(/紙カップ/g)?.length,1)
  assert.match(summary,/日産 800個/)
  assert.match(summary,/ロールフィルムの工場評価は未確認/)
  assert.equal(reviewSummary(marks,[]),'')
})

test('検収数ゼロと不良ゼロを区別し、小さな不良率もゼロに丸めない', () => {
  assert.equal(inspectionRate(0,0),'算出不可')
  assert.equal(inspectionRate(1,2),'算出不可')
  assert.equal(inspectionRate(100,0),'0%')
  assert.equal(inspectionRate(100,1),'1%')
  assert.equal(inspectionRate(3,1),'33.33%')
  assert.equal(inspectionRate(300000,1),'0.01%未満')
})

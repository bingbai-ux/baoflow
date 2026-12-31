import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Assignment, HandoffSummary } from '../src/lib/handoffs/types'
import { carton, exerciseNow, factoryPacking, order100, priceBook, sales } from './fixtures/standard-cup'
import { caseGuidance, type CaseReading } from './previews/hq-case-guidance'

const {dealId}=order100
const request={dealId,rfqId:'source',invitationId:'invite',edition:1,factoryId:factoryPacking.factoryId,variantId:'cup',specRevision:carton.specRevision,
  quoteId:priceBook.tiers[0].quoteId,quantity:100,unitsPerCarton:carton.unitsPerCarton}
const reply={...request,unitsPerCarton:20,fixedPacking:false}
const summary:HandoffSummary={next:null,openCount:0,planCount:0,receivedCount:0,risk:false,partial:false,
  desiredOn:null,firstForecastOn:null,originalOn:null,agreedOn:null,etaOn:null,etaFrom:null,
  actualOn:null,proposedOn:null,updatedAt:exerciseNow,nextUpdateAt:null}
const answered={id:'invite',rfq_id:'source',factory_id:request.factoryId,edition:1,
  invitation_sent_at:exerciseNow,responded_at:exerciseNow,rfq_email_receipts:{status:'accepted'}}
const current:CaseReading={dealId,request,reply,invitation:answered,actorId:sales.actorId,
  asOf:Date.parse(exerciseNow),summary,financialHold:false}
const followup={request:{...request,edition:2},invitation:{...answered,edition:2}}
const routine:Assignment={id:'task',owner:'担当A',ownerId:'A',action:'納品記録を確認',party:'us',
  dueAt:'2027-01-07T03:00:00Z',priority:5}
function read(changes:Partial<CaseReading>={}) {
  const step=caseGuidance(sales,dealId,{...current,...changes})
  assert.deepEqual(Object.keys(step).sort(),['action','help','kind','owner','title'])
  for (const value of Object.values(step)) assert.ok(value.trim())
  return step
}
const task=(fields:Partial<Assignment>={})=>({...summary,openCount:3,next:{...routine,...fields}})

test('carton guidance needs the same case, factory, quote, specification and complete counts',()=>{
  const before=structuredClone(current)
  assert.equal(read().kind,'mismatch')
  const matched=read({reply:{...request,fixedPacking:false}})
  assert.equal(matched.kind,'terms')
  assert.match(matched.help,/価格の期限/)
  const second={...reply,edition:2}
  assert.doesNotMatch(read({...followup,reply:second}).help,/のみ対応/)
  assert.match(read({...followup,reply:{...second,fixedPacking:true}}).help,/20個入.*5箱/)
  assert.equal(read({reply:null}).kind,'reload')
  for(const field of ['dealId','factoryId','quoteId','specRevision','variantId','rfqId','invitationId'])
    assert.equal(read({reply:{...reply,[field]:'old'}}).kind,'reload')
  for(const unitsPerCarton of [NaN,0,21,12.5,-5,Number.MAX_SAFE_INTEGER+1])
    assert.equal(read({reply:{...reply,unitsPerCarton}}).kind,'reload')
  assert.equal(read({reply:{...reply,quantity:200}}).kind,'reload')
  assert.equal(read({reply:{...reply,edition:0}}).kind,'reload')
  assert.deepEqual(current,before)
})

test('a response from another invitation, factory or edition cannot update the selected answer',()=>{
  for (const changed of [{factory_id:'other'},{id:'other'},{rfq_id:'older'},{edition:2}])
    assert.equal(read({invitation:{...answered,...changed}}).kind,'reload')
  assert.equal(read(followup).kind,'reload')
  assert.equal(read({invitation:{...answered,responded_at:'2028-01-01T00:00:00Z'}}).kind,'reload')
  assert.equal(read({invitation:{...answered,responded_at:'2027-01-04T00:00:00Z'}}).kind,'reload')
  assert.equal(read({invitation:null}).kind,'reload')
})
test('a fixed carton on the very first reply needs a client check, not a repeated factory query',()=>{
  const first=read({reply:{...reply,fixedPacking:true}})
  assert.match(first.help,/顧客への確認/)
  assert.doesNotMatch(first.help,/1箱で納品できるか/)
})

test('accepted contact is not an answer and an uncertain contact never offers another send',()=>{
  const pending={...answered,responded_at:null}
  assert.equal(read({invitation:pending,reply:null}).kind,'empty')
  assert.equal(read({invitation:pending}).kind,'reload')
  const waiting=read({...followup,invitation:{...pending,edition:2}})
  assert.equal(waiting.kind,'waiting')
  assert.equal(waiting.owner,'工場')
  assert.match(waiting.help,/前回の回答/)
  for (const state of ['unknown','rejected','reserved']) {
    const next=read({invitation:{...pending,rfq_email_receipts:{status:state}}})
    assert.equal(next.kind,'verify')
    assert.match(next.help,/再送せず/)
  }
})

test('single staff check follows the existing queue, no missing owner or approval implied',()=>{
  assert.equal(read({financialHold:true,summary:task()}).kind,'finance')
  assert.equal(read({financialHold:true,summary:task({priority:0})}).owner,'担当A')
  assert.equal(read({financialHold:true,summary:task({dueAt:exerciseNow})}).title,'回答期限を過ぎています')
  assert.equal(read({summary:task({ownerId:null})}).owner,'担当未定')
  assert.equal(read({summary:task({owner:null})}).action,'担当を確認')
  assert.equal(read({summary:{...summary,dateIssue:'stale'}}).help,'最新の到着見込みを確認')
  for (const priority of [0,1,5]) {
    const next=read({summary:task({party:'factory',owner:null,priority,noticeStatus:'unknown'})})
    assert.match(next.help,/再送せず/)
    assert.doesNotMatch(next.action,/送信する/)
  }
})

test('changed staff and incorrect or failed reads cannot expose the prior task',()=>{
  assert.equal(caseGuidance(sales,dealId,null).kind,'reload')
  const active={...current,summary:task()}
  for (const next of [caseGuidance(sales,'other-case',active),
    caseGuidance({...sales,actorId:'other'},dealId,active),caseGuidance({...sales,actorId:''},dealId,active)]) {
    assert.equal(next.kind,'restricted')
    assert.doesNotMatch(JSON.stringify(next),/担当A|納品記録/)
  }
  for (const stale of [{...summary,openCount:1},{...summary,signalCount:1},{...summary,updatedAt:'invalid'}])
    assert.equal(read({summary:stale}).kind,'reload')
  assert.equal(read({asOf:current.asOf-1}).kind,'reload')
})

test('invalid calendar dates cannot outrank finance or change an invitation into a reply',()=>{
  const asOf=Date.parse('2027-03-04T01:00:00Z')
  for(const impossible of ['2027-02-31T00:00:00Z','2027-02-29T01:00:00+09:00',
    '2027-02-28T24:00:00.000+09:00','2027-02-28','2027-02-28T10:00:00']){
    const missed=read({asOf,summary:task({dueAt:impossible}),financialHold:true})
    assert.equal(missed.kind,'reload')
    assert.doesNotMatch(missed.title,/回答期限/)
    assert.equal(read({asOf,invitation:{...answered,responded_at:impossible}}).kind,'reload')
    assert.equal(read({asOf,invitation:{...answered,invitation_sent_at:impossible}}).kind,'reload')
    assert.equal(read({asOf,summary:{...summary,updatedAt:impossible}}).kind,'reload')
  }
  assert.equal(read({asOf:Date.parse('2028-03-01T00:00:00Z'),
    invitation:{...answered,responded_at:'2028-02-29T22:00:00.123456+09:00'}}).kind,'mismatch')
})

test('a reissued invitation without a traceable earlier reply is never a first request',()=>{
  assert.equal(read({...followup,reply:null,invitation:{...followup.invitation,responded_at:null}}).kind,'reload')
})

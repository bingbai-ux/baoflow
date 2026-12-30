import test from 'node:test'
import assert from 'node:assert/strict'
import { firstResponses, reviewCalendar, yen, percentage, answerChoices, type Message, type Incoming } from '../src/lib/operations/records'

const cal=reviewCalendar('09:00','18:00','2027-01-11',true)
const item=(at:string,review:Incoming['review']):Incoming=>({id:'in',deal:'d',code:'QA',party:'client',at,archived:false,review})
const monday='2027-01-04T09:00:00+09:00',periodEnd='2027-01-12T18:00:00+09:00'
test('営業時間が未確認、形式不正、逆転、存在しない休業日を無断で採用しない',()=>{
  for(const args of [
    ['09:00','18:00','',false],['18:00','09:00','',true],['24:01','25:00','',true],
    ['09:00','18:00','2027-02-29',true],['09:30','09:30','',true],
  ] as const) assert.equal(reviewCalendar(args[0],args[1],args[2],args[3]),null)
  const report={periodEnd,incoming:[item(monday,{state:'open'}),item(monday,{state:'matched',replyAt:periodEnd})]}
  assert.equal(firstResponses(report,null).measured,0)
  assert.equal(firstResponses(report,null).answered,1)
  assert.equal(firstResponses(report,null).overdue,0)
})

test('初回応答は営業時間の2時間ちょうど、1秒超過、休業日、未応答を区別する',()=>{
  const review=(replyAt:string)=>({state:'matched' as const,replyAt})
  const r=firstResponses({periodEnd,incoming:[
    item(monday,review('2027-01-04T11:00:00+09:00')),
    item(monday,review('2027-01-04T11:00:01+09:00')),
    item('2027-01-08T17:00:00+09:00',review('2027-01-12T10:00:00+09:00')),
    item('2027-01-12T17:00:00+09:00',{state:'pending'}),
    item(monday,{state:'open'}),item(monday,{state:'unneeded'}),item(monday,{state:'changed'}),
    item(monday,review('2027-01-01T12:00:00+09:00')),item(monday,review('invalid')),
    item(monday,review('2027-01-13T09:01:00+09:00')),
  ]},cal)
  assert.equal(r.measured,5)
  assert.equal(r.timely,2)
  assert.equal(r.overdue,2)
  assert.equal(r.eligible,6)
  assert.equal(r.needsReview.length,3)
  assert.equal(r.waiting.length,3)
  assert.equal(r.excluded,4)
})

test('時刻の近さで応答を仮決定せず、受信後の運営の記録だけを候補にする',()=>{
  const message: Message={id:'in',party:'client',happened:monday,stamp:'v1',medium:'email',excerpt:'input',assessment:null}
  const out:Message={...message,party:'staff',id:'out',happened:'2027-01-04T09:10:00+09:00'}
  const rows:Message[]=[{...out,id:'delayed',happened:periodEnd},message,{...out,medium:'memo'},{...out,party:'factory'},
    {...out,happened:'2027-01-04T08:59:59+09:00'},out,{...out,happened:'broken'}]
  assert.deepEqual(answerChoices(rows,message).map(m=>m.id),['out','delayed'])
  assert.deepEqual(answerChoices(rows,out),[])
})

test('0円と未確認、母数0、非常に大きな照合額や小さい比率を混同しない',()=>{
  assert.equal(yen('0'),'0円')
  assert.equal(yen(null),'未確認')
  assert.equal(yen(''),'未確認')
  assert.equal(yen('-123456789123456789'),'-123,456,789,123,456,789円')
  assert.equal(percentage(0,0),'未集計')
  assert.equal(percentage(0,42),'0%')
  assert.equal(percentage(1,60000),'0.01%未満')
  assert.equal(percentage(59999,60000),'99.99%超')
})

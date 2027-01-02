import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { followupReview, followupTarget, parseFollowup, trialPolicy, trialStage } from '../src/lib/operations/followup-review'

const id=randomUUID(),deal=randomUUID()
const item={deal,code:'CUP-01',party:'client',task:'サイズを確認',kind:'task',critical:false,
  reason:'waiting',dueAt:'2027-01-05T10:30:00+09:00',acceptedAt:'2027-01-05T00:00:00+00:00'}
const row=parseFollowup({id,item})!
const at=Date.parse('2027-01-05T10:00:00+09:00')

test('回答待ち · 社内用の一覧にも連絡先や送付証明を持ち出さず、不整合を空欄扱いしない',()=>{
  assert.deepEqual(parseFollowup({id,item:{...item,recipient:'customer',provider:'secret'}}),{id,...item})
  for(const invalid of [{deal:'../'},{code:1},{kind:'propose',party:'factory'},{party:'us'},{party:'warehouse'},
    {task:''},{reason:'constructor'},{critical:1},{dueAt:'2027-02-29T00:00:00Z'},{dueAt:'2026-01-12T00:00:00'},
    {reason:'initial'},{acceptedAt:null},{reason:'scope',acceptedAt:null}]){
    assert.equal(parseFollowup({id,item:{...item,...invalid}}),null)
  }
  assert.equal(parseFollowup({id:'https://example.test',item}),null)
  const stale=parseFollowup({id,item:{...item,reason:'scope',acceptedAt:null,task:null}})
  assert.equal(followupTarget(stale!),'/deals/'+deal+'#handoff-'+deal)
  assert.equal(followupTarget(row),'/deals/'+deal+'?replyTask='+id+'#handoff-'+deal)
})

test('再連絡 · 日時、間隔、営業日、送付記録が揃うまで候補を出さない。期限切れの納期案は再調整',()=>{
  const policy=trialPolicy('09:00','17:00','',true,'30','60')!
  assert.equal(trialStage(row,at,policy),'today')
  assert.equal(trialStage(row,at-1,policy),null)
  assert.equal(trialStage(row,at+31*60000,policy),'overdue')
  assert.equal(trialStage({...row,kind:'propose'},at+30*60000,policy),null)
  for(const reason of ['scope','dependent','expired','unresolved','rejected','activity','initial','manual'] as const){
    assert.equal(trialStage({...row,reason},at,policy),null)
  }
  for(const p of [null,{...policy,opens:601},{...policy,closes:600},{...policy,warningMinutes:29},
    {...policy,minGapMinutes:61},{...policy,closures:['2027-01-05']}]){
    assert.equal(trialStage(row,at,p),null)
  }
  for(const [minutes,interval] of [['',''],['0','-1'],['30','1.2'],['9007199254740992','2']]){
    assert.equal(trialPolicy('09:00','17:00','',true,minutes,interval),null)
  }
  assert.equal(trialPolicy('09:00','17:00','',false,'60','60'),null)
  assert.equal(trialPolicy('09:00','17:00','2027-01-32',true,'60','30'),null)
})

test('回答待ち · 200件を越えた重要案件も優先し、重複・件数変化・通信失敗で一部だけを見せない',async()=>{
  const data=Array.from({length:201},(_,n)=>({id:randomUUID(),item:{...item,critical:n===200}}))
  type DB=Parameters<typeof followupReview>[0]
  const db=(problem?:string)=>({rpc:(name:string,_:unknown,option:object)=>{
    assert.equal(name,'phase1_followup_review')
    assert.deepEqual(option,{count:'exact'})
    return {order:(key:string)=>({range:(from:number,to:number)=>{
      assert.equal(key,'id')
      assert.equal(to,from+199)
      if(from&&problem==='throw')throw Error('offline')
      const part=data.slice(from,to+1)
      if(from&&problem==='duplicate')part[0]=data[0]
      if(from&&problem==='bad')part[0]={...part[0],item:{...item,reason:'invalid'}}
      return {data:part,count:from&&problem==='count'?202:201,error:from&&problem==='denied'?{message:'denied'}:null}
    }})}
  }}) as unknown as DB
  const rows=await followupReview(db())
  assert.equal(rows?.length,201)
  assert.equal(rows?.[0].id,data[200].id)
  for(const problem of ['throw','duplicate','count','denied','bad'])assert.equal(await followupReview(db(problem)),null)
})

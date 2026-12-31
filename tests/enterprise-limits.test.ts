import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { PGlite } from '@electric-sql/pglite'
import { approveEnterprise, enterpriseSample, reviewEnterprise } from './fixtures/enterprise'

const id=(n:number)=>'50000000-0000-4000-8000-'+String(n).padStart(12,'0')
const client=id(1),approver=id(2),finance=id(3)
type Command={
  request:number|null; revision?:number; client?:string; actor?:string
  action:'approve'|'confirm'|'cancel'|'expire'|'payment'|'return'|'close'
  operation:number; on?:string; amount?:number; proof?:string
}

async function scenario(t:TestContext){
  // One in-memory connection only. Concurrent callers are serialized by PGlite.
  const db=new PGlite()
  t.after(()=>db.close())
  await db.exec(await readFile(new URL('./fixtures/enterprise.sql',import.meta.url),'utf8'))
  async function post(c:Command){
    const actor=['close','payment','return'].includes(c.action)?finance:approver
    const result=await db.query<{outcome:string}>('select test_enterprise.apply_event($1,$2,$3,$4,$5,$6,$7,$8,$9) as outcome',
      [c.client??client,c.actor??actor,c.request===null?null:id(c.request),c.request===null?null:c.revision??1,
        c.action,id(c.operation),c.on??'2027-01-05',c.amount??80,c.proof??null])
    return result.rows[0].outcome
  }
  async function balance(){
    const {rows}=await db.query('select units::int, budget_jpy::int,credit_jpy::int,held_jpy::int,outstanding_jpy::int from test_enterprise.available where client_id=$1',[client])
    return rows[0]
  }
  async function periods(){
    return (await db.query('select period::text,opening_jpy::int,billed_jpy::int,paid_jpy::int,returned_jpy::int,outstanding_jpy::int from test_enterprise.closing order by period')).rows
  }
  return {post,balance,periods,db}
}
const initial={units:10,budget_jpy:100,credit_jpy:100,held_jpy:0,outstanding_jpy:0}
const held={units:2,budget_jpy:20,credit_jpy:20,held_jpy:80,outstanding_jpy:0}
const booked={...held,held_jpy:0,outstanding_jpy:80}
const first:Command={request:4,action:'approve',operation:11}
const second:Command={request:5,action:'approve',operation:12}

test('残100に80を2件同時要求し、一方だけ取り置き、取消と確定の再送を二重計上しない',async t=>{
  const {post,balance,db}=await scenario(t)
  assert.deepEqual(await balance(),initial)
  const race=await Promise.allSettled([post(first),post(second)])
  const index=race.findIndex(r=>r.status==='fulfilled')
  assert.ok(index>=0)
  const lost=race[1-index]
  assert.equal(lost.status,'rejected')
  assert.match(lost.reason.message,/insufficient capacity/)
  const winner=[first,second][index],loser=[first,second][1-index]
  assert.equal(await post(winner),'approve')
  assert.deepEqual(await balance(),held)
  await assert.rejects(post({...winner,amount:79}),/operation changed/)
  await assert.rejects(post({...winner,operation:13}),/invalid stage/)
  const cancel:Command={...winner,action:'cancel',operation:14}
  assert.equal(await post(cancel),'cancel')
  assert.equal(await post(cancel),'cancel')
  await assert.rejects(post({...cancel,operation:15}),/invalid stage/)
  assert.deepEqual(await balance(),initial)
  assert.equal(await post(loser),'approve')
  assert.deepEqual(await balance(),held)
  const confirm:Command={...loser,action:'confirm',operation:16}
  assert.equal(await post(confirm),'confirm')
  assert.equal(await post(confirm),'confirm')
  await assert.rejects(post({...confirm,operation:17,action:'cancel'}),/invalid stage/)
  assert.deepEqual(await balance(),booked)
  assert.equal((await db.query('select operation_id from test_enterprise.journal')).rows.length,4)
})

test('承認直前の年数量・予算・与信・滞納、本人承認、他社、旧版をそれぞれ拒否する',async t=>{
  const {post,balance,db}=await scenario(t)
  await assert.rejects(post({...first,actor:finance}),/missing authority/)
  await assert.rejects(post({...first,revision:2}),/revision/)
  await assert.rejects(post({...first,amount:79}),/amount/)
  await assert.rejects(post({...first,on:'2027-01-28'}),/expired/)
  await db.query('update test_enterprise.application set applicant=$1 where request_id=$2',[approver,id(4)])
  await assert.rejects(post(first),/actor mismatch/)
  await db.query('update test_enterprise.application set applicant=$1 where request_id=$2',[id(6),id(4)])
  await db.query('insert into test_enterprise.account select $1,approver,finance,annual_units,budget_jpy,credit_jpy,overdue,period from test_enterprise.account',[id(8)])
  await assert.rejects(post({...first,client:id(8)}),/request/)
  for(const limits of [[7,100,100,false],[10,79,100,false],[10,100,79,false],[10,100,100,true]]){
    await db.query('update test_enterprise.account set annual_units=$1,budget_jpy=$2,credit_jpy=$3,overdue=$4',limits)
    await assert.rejects(post(first),/insufficient capacity|credit stop/)
  }
  await db.exec('update test_enterprise.account set overdue=false')
  assert.equal(await post(first),'approve')
  assert.equal((await db.query('select * from test_enterprise.journal')).rows.length,1)
  await db.exec('update test_enterprise.account set credit_jpy=79')
  await assert.rejects(post({...first,action:'confirm',operation:15}),/insufficient capacity/)
  await db.exec('update test_enterprise.account set credit_jpy=100')
  assert.deepEqual((await db.query('select stage from test_enterprise.application where request_id=$1',[id(4)])).rows,[{stage:'held'}])
  assert.deepEqual(await balance(),held)
})

test('予約中の入金、期限前の解放、期限後の確定を止め、期限切れの戻しは一度だけ行う',async t=>{
  const {post,balance}=await scenario(t)
  await post(first)
  await assert.rejects(post({...first,action:'payment',proof:'bank-1',operation:13}),/missing invoice/)
  const expire:Command={...first,action:'expire',operation:14,on:'2027-01-28'}
  await assert.rejects(post({...expire,on:'2027-01-27'}),/invalid stage/)
  await assert.rejects(post({...expire,action:'confirm'}),/expired/)
  assert.deepEqual(await balance(),held)
  assert.equal(await post(expire),'expire')
  assert.equal(await post(expire),'expire')
  assert.deepEqual(await balance(),initial)
  await assert.rejects(post({...expire,operation:15}),/invalid stage/)
})

test('月末の未収を固定し翌月返品で調整する。証憑の使い回し・超過入金・締め後の修正を拒否する',async t=>{
  const {post,balance,periods}=await scenario(t)
  await post(first)
  await post({...first,action:'confirm',operation:13,on:'2027-01-09'})
  const payment:Command={...first,action:'payment',operation:14,amount:30,proof:'bank-1',on:'2027-01-18'}
  await assert.rejects(post({...payment,on:'2027-01-08'}),/date precedes/)
  await assert.rejects(post({...payment,actor:approver}),/missing authority/)
  await assert.rejects(post({...payment,proof:undefined}),/missing invoice or proof/)
  assert.equal(await post(payment),'payment')
  await assert.rejects(post({...payment,operation:15}),/unique/)
  await assert.rejects(post({...payment,operation:15,proof:'bank-2',amount:51}),/exceeds open invoice/)
  const afterPayment={...booked,credit_jpy:50,outstanding_jpy:50}
  assert.deepEqual(await balance(),afterPayment)
  const close:Command={request:null,action:'close',operation:16,amount:0,on:'2027-01-31'}
  await assert.rejects(post({...close,on:'2027-01-30'}),/invalid closing/)
  await post(close)
  assert.equal(await post(close),'close')
  assert.equal(await post(payment),'payment')
  assert.deepEqual(await balance(),afterPayment)
  const jan={period:'2027-01-01',opening_jpy:0,billed_jpy:80,paid_jpy:30,returned_jpy:0,outstanding_jpy:50}
  assert.deepEqual(await periods(),[jan])
  const returned:Command={...payment,action:'return',operation:17,amount:20,proof:'return-1',on:'2027-02-02'}
  await assert.rejects(post({...returned,on:'2027-01-31'}),/closed or unopened/)
  await assert.rejects(post({...returned,request:5}),/missing invoice/)
  assert.equal(await post(returned),'return')
  assert.equal(await post(returned),'return')
  assert.deepEqual(await periods(),[jan])
  assert.deepEqual(await balance(),{...booked,credit_jpy:70,outstanding_jpy:30})
  await assert.rejects(post({...returned,operation:18}),/unique/)
  await post({...payment,operation:18,on:'2027-02-10',proof:'bank-2'})
  assert.deepEqual(await balance(),{...booked,credit_jpy:100,outstanding_jpy:0})
  await post({...close,operation:19,on:'2027-02-28'})
  assert.deepEqual(await periods(),[jan,{period:'2027-02-01',opening_jpy:50,billed_jpy:0,
    paid_jpy:30,returned_jpy:20,outstanding_jpy:0}])
})

test('500個の社内決裁と同じ版・税込13,200円を1件だけ確保し、確定で未収へ移す',async t=>{
  const {db,balance}=await scenario(t)
  const c=enterpriseSample(),decision=approveEnterprise(c,reviewEnterprise(c),c.approver)
  const {remainingAnnual,budgetJpy,creditJpy,overdue}=c.contract
  const {clientId,approverId,requestId,revision,quantity,amountJpy}=decision
  assert.deepEqual([quantity,amountJpy],[500,13200])
  assert.notEqual(clientId,client)
  await db.query('insert into test_enterprise.account values ($1,$2,$3,$4,$5,$6,$7,$8)',
    [clientId,approverId,id(30),remainingAnnual,budgetJpy,creditJpy,overdue,'2027-01-01'])
  await db.query('insert into test_enterprise.application (request_id,client_id,applicant,revision,units,amount_jpy,valid_through) values ($1,$2,$3,$4,$5,$6,$7)',
    [requestId,clientId,c.applicant.actorId,revision,quantity,amountJpy,c.offer.price!.expiresAt.slice(0,10)])
  const apply=(action:string,key:number,amount=amountJpy)=>db.query('select test_enterprise.apply_event($1,$2,$3,$4,$5,$6,$7,$8)',
    [clientId,approverId,requestId,revision,action,id(key),'2027-01-05',amount])
  const check=async()=> (await db.query('select units::int,budget_jpy::int,credit_jpy::int,held_jpy::int,outstanding_jpy::int from test_enterprise.available where client_id=$1',[clientId])).rows[0]
  await assert.rejects(apply('approve',31,80),/amount/)
  await assert.rejects(apply('approve',31,13200+1980),/amount/)
  await apply('approve',31)
  await apply('approve',31)
  const reserved={units:500,budget_jpy:36800,credit_jpy:16800,held_jpy:13200,outstanding_jpy:0}
  assert.deepEqual(await check(),reserved)
  await apply('confirm',32)
  assert.deepEqual(await check(),{...reserved,held_jpy:0,outstanding_jpy:13200})
  assert.deepEqual(await balance(),initial)
})

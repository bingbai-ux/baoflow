import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { PGlite } from '@electric-sql/pglite'
import type { ClientScope } from '../src/lib/contracts/work'
import { approveEnterprise, enterpriseConsent, enterpriseSample, requireReceiptAccess, reviewEnterprise } from './fixtures/enterprise'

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
    const decision=['approve','confirm'].includes(c.action)?'limits-'+c.request+'-v'+(c.revision??1):null
    const result=await db.query<{outcome:string}>('select test_enterprise.apply_event($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) as outcome',
      [c.client??client,c.actor??actor,c.request===null?null:id(c.request),c.request===null?null:c.revision??1,
        c.action,id(c.operation),(c.on??'2027-01-05')+'T00:00:00+09:00',c.amount??80,c.proof??null,decision])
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
  await db.query(`insert into test_enterprise.application
    (request_id,client_id,applicant,revision,units,amount_jpy,approver,approved_at,expires_at,decision)
    select $1,client_id,approver,revision,units,amount_jpy,approver,approved_at,expires_at,'limits-10-v1'
      from test_enterprise.application where request_id=$2`,[id(10),id(4)])
  await assert.rejects(post({...first,request:10}),/actor mismatch/)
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

test('登録した8個80円の枠を9個99円に載せ替えず、確保後も確定後も元の履歴を維持する',async t=>{
  const {db,post,balance}=await scenario(t)
  const replace=()=>db.query('update test_enterprise.application set units=9,amount_jpy=99 where request_id=$1',[id(4)])
  await assert.rejects(replace(),/registered application changed/)
  await post(first)
  await assert.rejects(replace(),/registered application changed/)
  await assert.rejects(db.query('delete from test_enterprise.application where request_id=$1',[id(4)]),/registered application changed/)
  await assert.rejects(db.query("update test_enterprise.application set stage='confirmed' where request_id=$1",[id(4)]),/missing decision event/)
  await assert.rejects(post({...first,action:'confirm',operation:13,amount:99}),/amount/)
  assert.deepEqual(await balance(),held)
  assert.equal(await post({...first,action:'confirm',operation:13}),'confirm')
  await assert.rejects(replace(),/registered application changed/)
  assert.deepEqual(await balance(),booked)
})

async function registered(db:PGlite,c=enterpriseSample()){
  const decision=approveEnterprise(c,reviewEnterprise(c),c.approver)
  const consent=enterpriseConsent(c,decision)
  const evidence=JSON.stringify(consent)
  const {remainingAnnual,budgetJpy,creditJpy,overdue}=c.contract
  const {clientId,approverId,requestId,revision,quantity,amountJpy,approvedAt,expiresAt,applicantId}=consent
  assert.deepEqual([quantity,amountJpy],[500,13200])
  assert.notEqual(clientId,client)
  await db.query('insert into test_enterprise.account values ($1,$2,$3,$4,$5,$6,$7,$8)',
    [clientId,approverId,id(30),remainingAnnual,budgetJpy,creditJpy,overdue,'2027-01-01'])
  await db.query(`insert into test_enterprise.application
    (request_id,client_id,applicant,revision,units,amount_jpy,approver,approved_at,expires_at,decision)
    values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [requestId,clientId,applicantId,revision,quantity,amountJpy,approverId,new Date(approvedAt).toISOString(),
      expiresAt,evidence])
  const event='select test_enterprise.apply_event($1,$2,$3,$4,$5,$6,$7,$8,null,$9)'
  // Raw submissions are only for exercising the SQL refusal paths below.
  const submit=(action:string,key:number,at:string,terms:string|null)=>
    db.query(event,[clientId,approverId,requestId,revision,action,id(key),at,amountJpy,terms])
  const apply=(action:'approve'|'confirm',key:number,amount=amountJpy)=>db.transaction(async tx=>{
    // Recheck the current decision after waiting for the account and request.
    await tx.query('select 1 from test_enterprise.account where client_id=$1 for update',[clientId])
    const match=await tx.query(`select 1 from test_enterprise.application
      where request_id=$1 and client_id=$2 and applicant=$3 and revision=$4 and units=$5 and amount_jpy=$6
        and approver=$7 and approved_at=$8 and expires_at=$9 and decision=$10 for update`,
      [requestId,clientId,applicantId,revision,quantity,amountJpy,approverId,new Date(approvedAt).toISOString(),
        expiresAt,evidence])
    if(match.rows.length!==1)throw Error('登録した申請と決裁を照合してください')
    const current=enterpriseConsent(c,decision)
    return tx.query(event,[clientId,approverId,requestId,revision,action,id(key),
      new Date(c.nowMs).toISOString(),amount,JSON.stringify(current)])
  })
  // Recover only the posted operation. Never dispatch apply_event on a miss,
  // and never infer a past hold from the application's later stage.
  const receipt=async(scope:ClientScope,action:'approve'|'confirm',operationId:string)=>{
    scope=structuredClone(scope)
    requireReceiptAccess(c,decision,scope)
    const {rows}=await db.query<{action:string;posted_at:Date;units:number;amount_jpy:number}>(`
      select j.action,j.posted_at,r.units,j.amount_jpy
      from test_enterprise.journal j
      join test_enterprise.application r using(client_id,request_id,revision)
      join test_enterprise.account a using(client_id)
      where j.operation_id=$1 and j.action=$2 and j.client_id=$3 and j.actor=$4
        and j.request_id=$5 and j.revision=$6 and j.decision=$7 and r.decision=j.decision
        and j.actor=r.approver and j.actor=a.approver and r.applicant=$8
        and j.amount_jpy=r.amount_jpy and r.amount_jpy=$9 and r.units=$10
        and r.approved_at=$11 and r.expires_at=$12
        and j.posted_at>=r.approved_at and j.posted_at<r.expires_at`,
      [operationId,action,scope.clientId,scope.actorId,requestId,revision,evidence,applicantId,
        amountJpy,quantity,new Date(approvedAt).toISOString(),expiresAt])
    requireReceiptAccess(c,decision,scope)
    const row=rows[0]
    if(rows.length!==1 || row.posted_at.getTime()>c.nowMs)throw Error('元の受付記録を照合してください')
    return {action:row.action,postedAt:row.posted_at.toISOString(),quantity:row.units,amountJpy:row.amount_jpy}
  }
  return {apply,submit,receipt,consent,clientId}
}

test('500個の社内決裁と同じ版・税込13,200円を1件だけ確保し、確定で未収へ移す',async t=>{
  const {db,balance}=await scenario(t)
  const {apply,clientId}=await registered(db)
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

test('応答不明なら決裁本人が元の受付を照会し、別時刻や別番号の再送で二重計上しない',async t=>{
  const {db}=await scenario(t)
  const c=enterpriseSample(),{apply,receipt,consent,clientId}=await registered(db,c)
  const state=async()=> (await db.query(`
    select units::int,budget_jpy::int,credit_jpy::int,held_jpy::int,outstanding_jpy::int,
      (select count(*)::int from test_enterprise.journal where client_id=$1) as events
    from test_enterprise.available where client_id=$1`,[clientId])).rows[0]
  const hold={action:'approve',postedAt:new Date(c.nowMs).toISOString(),quantity:500,amountJpy:13200}
  const readHold=()=>receipt(c.approver,'approve',id(31))
  await assert.rejects(readHold(),/受付/)
  // Lose both responses after commit. A lookup never issues a second command.
  await apply('approve',31)
  c.nowMs++
  await assert.rejects(apply('approve',31),/operation changed/)
  await assert.rejects(apply('approve',35),/invalid stage/)
  await assert.rejects(receipt(c.approver,'confirm',id(31)),/受付/)
  await assert.rejects(receipt(c.approver,'approve',id(999)),/受付/)
  assert.deepEqual(await readHold(),hold)
  const reserved={units:500,budget_jpy:36800,credit_jpy:16800,held_jpy:13200,outstanding_jpy:0,events:1}
  assert.deepEqual(await state(),reserved)
  const confirm={...hold,action:'confirm',postedAt:new Date(c.nowMs).toISOString()}
  c.allocations.reverse()
  await apply('confirm',32)
  c.nowMs++
  await assert.rejects(apply('confirm',32),/operation changed/)
  await assert.rejects(apply('confirm',33),/invalid stage/)
  const read=()=>receipt(c.approver,'confirm',id(32))
  assert.deepEqual(await Promise.all([read(),read()]),[confirm,confirm])
  assert.deepEqual(await readHold(),hold)
  for(const actor of [c.siteA,c.applicant,{...c.approver,clientId:id(888)},{...c.approver,actorId:id(999)}])
    await assert.rejects(receipt(actor,'confirm',id(32)),/委任/)
  c.nowMs=Date.parse(consent.expiresAt)
  assert.deepEqual(await read(),confirm)
  const pending=read()
  c.grants[1].active=false
  await assert.rejects(pending,/委任/)
  await assert.rejects(read(),/委任/)
  c.grants[1].active=true
  c.revision++
  await assert.rejects(read(),/申請版/)
  c.revision--
  c.nowMs=Date.parse(c.grants[1].until)
  await assert.rejects(read(),/期限/)
  assert.deepEqual(await state(),{...reserved,held_jpy:0,outstanding_jpy:13200,events:2})
})

test('決裁済みの拠点、契約、期限と版が変われば数量・金額が同じでも確定と再送を拒否する',async t=>{
  const {db}=await scenario(t)
  const c=enterpriseSample(),{apply,submit,consent,clientId}=await registered(db,c)
  const at=new Date(c.nowMs).toISOString()
  await assert.rejects(submit('approve',31,at,null),/approval evidence/)
  await assert.rejects(submit('approve',31,new Date(c.nowMs-1).toISOString(),JSON.stringify(consent)),/approval evidence/)
  await apply('approve',31)
  for(const diff of [{revision:2},{contractVersion:2},{stamp:'different'}, {applicantId:id(22)},
    {expiresAt:'2027-03-01T00:00:00Z'},{sites:consent.sites.toReversed()}]){
    const replaced=JSON.stringify({...consent,...diff})
    await assert.rejects(submit('confirm',32,at,replaced),/approval evidence/)
    await assert.rejects(submit('approve',31,at,replaced),/operation changed/)
  }
  for(const assignment of ["decision='other'","expires_at=expires_at+interval '1 day'","units=400",
    "amount_jpy=1","revision=2","approver=applicant","applicant=approver"]){
    await assert.rejects(db.query('update test_enterprise.application set '+assignment+' where client_id=$1',[clientId]),
      /registered application changed/)
  }
  const pending=apply('confirm',32)
  c.allocations[0].quantity=300
  c.allocations[1].quantity=200
  await assert.rejects(pending,/元の決裁/)
  await assert.rejects(apply('confirm',32),/元の決裁/)
  c.revision++
  const replacement=approveEnterprise(c,reviewEnterprise(c),c.approver)
  await assert.rejects(apply('confirm',32),/承認記録/)
  await assert.rejects(submit('confirm',32,at,JSON.stringify(enterpriseConsent(c,replacement))),/approval evidence/)
  assert.deepEqual((await db.query('select stage,units,amount_jpy from test_enterprise.application where client_id=$1',[clientId])).rows,
    [{stage:'held',units:500,amount_jpy:13200}])
})

test('見積の有効期限を日付に丸めず、直前は有効、期限ちょうどからは確定できない',async t=>{
  const {db}=await scenario(t)
  const c=enterpriseSample()
  for(const row of c.allocations)row.dueOn='2027-01-31'
  const {apply,submit,consent}=await registered(db,c)
  const until=Date.parse(consent.expiresAt)
  c.nowMs=until-1
  await apply('approve',31)
  c.nowMs=until
  await assert.rejects(apply('confirm',32),/価格/)
  await assert.rejects(submit('confirm',32,consent.expiresAt,JSON.stringify(consent)),/expired/)
  await assert.rejects(submit('approve',31,consent.expiresAt,JSON.stringify(consent)),/operation changed/)
  await submit('expire',33,consent.expiresAt,null)
  assert.equal((await db.query<{stage:string}>('select stage from test_enterprise.application where request_id=$1',[consent.requestId])).rows[0].stage,'expired')
})

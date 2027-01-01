// Run only on the assembled #9/#19 workspace. Local in-memory SQL only.
// The timestamps stand for the database transaction start and wall clock.
// No business procedure, identity, database setting or shared table is changed.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { PGlite } from '@electric-sql/pglite'
import { openBusinessDay } from '../src/lib/finance/business-date.ts'

const read=name=>readFileSync(new URL('../'+name,import.meta.url),'utf8')
const migration=name=>read('supabase/migrations/'+name+'.sql')
const inspection=migration('20261001170000_partial_factory_qc_v1')
const payment=migration('20261001190000_client_price_renegotiation_v1')
const delivery=migration('20261230091000_phase1_fulfillment')
const withdrawal=read('scripts/phase1/purchase-confirmation.sql')
const before='2027-01-01T14:59:59.999Z',after='2027-01-01T15:00:00.000Z'
const first='2027-01-01',next='2027-01-02'

// Check that the expressions being modelled are still in the owner sources.
function originals(){
  for(const [source,field] of [[inspection,'completed_on'],[payment,'paid_on'],
    [payment,'received_on'],[payment,'refunded_on']])
    assert.ok(source.includes("(p_input->>'"+field+"')::date>current_date"))
  assert.ok(delivery.includes("ack>(now() at time zone 'Asia/Tokyo')::date"))
  assert.ok(payment.includes("p_operation='cancel_packet'")&&payment.includes('cancelled_at=now()')&&
    payment.includes("client_payment_totals(packet.id)->>'net_jpy')::bigint>0"))
  assert.ok(withdrawal.includes('cancelled_at:=clock_timestamp()'))
  for(const [source,name] of [[inspection,'factory_qc_requests'],[payment,'client_finance_requests']]){
    const lookup=source.indexOf('select * into prior from '+name+' where id=p_request_id')
    const saved=source.indexOf('insert into '+name+'(')
    assert.ok(lookup>0&&saved>lookup&&source.slice(lookup,saved).includes('return prior.result;'))
  }
}

test('検品・入金・取消を同じ日本日付で照合し、跨日とDBの日付差で新しい判断を止める',async t=>{
  originals()
  const pg=new PGlite()
  try{
    await pg.waitReady
    t.mock.timers.enable({apis:['Date'],now:Date.parse(before)})
    const projection=async(start,wall,zone,day,db=pg)=>{
      const {rows}=await db.query(`
        with basis as (select $1::timestamptz as opened, $2::timestamptz as sampled, $4::date as input),
          days as (select *, (opened at time zone $3)::date as db_day,
            (opened at time zone 'Asia/Tokyo')::date as transaction_day from basis)
        select db_day::text as "databaseDay", to_jsonb(sampled) as "observedAt",
          not (input > db_day) as "qcAndPayment", not (input > transaction_day) as "delivery",
          transaction_day::text as "packetCancelledOn",
          (sampled at time zone 'Asia/Tokyo')::date::text as "inspectionWithdrawnOn" from days`,
        [start,wall,zone,day])
      assert.equal(rows.length,1)
      return rows[0]
    }
    for(const [instant,day] of [[before,first],[after,next]]){
      t.mock.timers.setTime(Date.parse(instant))
      const state=await projection(instant,instant,'Asia/Tokyo',day)
      assert.deepEqual([state.qcAndPayment,state.delivery,state.packetCancelledOn,state.inspectionWithdrawnOn],
        [true,true,day,day])
      for(const kind of ['inspection','receipt','cancellation']){
        const key={kind,version:'approved-1'}
        const clock={async sample(){return {...state,key,invalidated:new AbortController().signal}}}
        const scope=await openBusinessDay(clock,key,day)
        assert.equal(await scope.recheck(),true)
      }
    }
    const utc=await projection(after,after,'UTC',next)
    assert.deepEqual([utc.qcAndPayment,utc.delivery],[false,true])
    const key={kind:'receipt',version:'approved-2'}
    const sample=row=>({...row,key,invalidated:new AbortController().signal})
    await assert.rejects(openBusinessDay({sample:async()=>sample(utc)},key,next),/基準日/)

    // CURRENT_DATE and now() can stay on the prior day while the wall
    // clock has advanced. This includes a DB clock ahead of the app.
    t.mock.timers.setTime(Date.parse(before))
    let wall=before
    const clock={sample:async()=>sample(await projection(before,wall,'Asia/Tokyo',first))}
    const decision=await openBusinessDay(clock,key,first)
    const replay=await openBusinessDay(clock,key,first)
    wall=after
    const crossed=await clock.sample()
    assert.deepEqual([crossed.databaseDay,crossed.packetCancelledOn,crossed.inspectionWithdrawnOn],[first,first,next])
    await assert.rejects(decision.recheck(),/基準日/)
    t.mock.timers.setTime(Date.parse(after))
    assert.equal(await replay.recheck(),false)

    // A private model of the proposed boundary, not a replacement for
    // #9's locking, access checks, procedures or actual commit timing.
    await pg.exec(`create temporary table sample_result(
      kind text primary key, state text not null
    );
    insert into sample_result values ('old','accepted'),('withdrawn','cancelled')`)
    const outcomes=async db=>(await db.query('select kind,state from sample_result order by kind')).rows
    const previous=await outcomes(pg)
    assert.deepEqual(previous,[{kind:'old',state:'accepted'},{kind:'withdrawn',state:'cancelled'}])
    for(const kind of ['submit_qc','confirm_receipt']){
      t.mock.timers.setTime(Date.parse(before))
      let end=before,staged=false
      await assert.rejects(pg.transaction(async tx=>{
        const key={kind,version:'selected'}
        const day=await openBusinessDay({sample:async()=>({
          ...await projection(before,end,'Asia/Tokyo',first,tx),key,invalidated:new AbortController().signal,
        })},key,first)
        await tx.query("insert into sample_result values ($1,'accepted')",[kind])
        staged=(await outcomes(tx)).some(row=>row.kind===kind)
        end=after
        // Even if the application still sees the prior date, the server
        // observation changed while the transaction was open.
        if(!await day.recheck())throw Error('基準日の再確認が必要です')
      }),/基準日/)
      assert.equal(staged,true)
      t.mock.timers.setTime(Date.parse(after))
      assert.deepEqual(await outcomes(pg),previous)
    }
  }finally{
    t.mock.timers.reset()
    await pg.close()
  }
})

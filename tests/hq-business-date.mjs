// Run only on the assembled #9/#19 workspace. In-memory SELECTs only.
// The timestamps stand for the database transaction start and wall clock.
// No business procedure, identity, database setting or table is changed.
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
}

test('検品・入金・取消を同じ日本日付で照合し、跨日とDBの日付差で新しい判断を止める',async t=>{
  originals()
  const pg=new PGlite()
  try{
    await pg.waitReady
    t.mock.timers.enable({apis:['Date'],now:Date.parse(before)})
    const projection=async(start,wall,zone,day)=>{
      const {rows}=await pg.query(`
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
  }finally{
    t.mock.timers.reset()
    await pg.close()
  }
})

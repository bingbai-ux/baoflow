import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { createHandoffLimit, HandoffReadBusy, handoffConcurrency } from '../src/lib/handoffs/read-limit'
import { loadCustomerDateSummaries } from '../src/lib/handoffs/load'
import { randomUUID } from 'node:crypto'

test('handoff permits retain FIFO order without reusing the first caller’s data',async()=>{
  const read=createHandoffLimit(1,2,2000)
  const order:string[]=[]
  let finish!:()=>void
  const first=read(()=>new Promise<string>(resolve=>{finish=()=>resolve('first')}))
  const second=read(async()=>{order.push('second');throw new Error('denied')})
  const third=read(async()=>{order.push('third');return 'other company'})
  await assert.rejects(read(async()=>order.push('overflow')),HandoffReadBusy)
  assert.deepEqual(order,[])
  finish()
  assert.equal(await first,'first')
  await assert.rejects(second,/denied/)
  assert.equal(await third,'other company')
  assert.deepEqual(order,['second','third'])
  await assert.rejects(read(()=>{throw new Error('request construction')}),/request construction/)
  assert.equal(await read(async()=>42),42)
})

test('timed out reads never run, even when a new caller takes the next permit',async()=>{
  const read=createHandoffLimit(1,1,20)
  let attempts=0
  let release!:()=>void
  const first=read(()=>new Promise<void>(resolve=>{release=resolve}))
  await assert.rejects(read(async()=>++attempts),HandoffReadBusy)
  release()
  await first
  assert.equal(await read(async()=>++attempts),1)
  assert.equal(attempts,1)
  assert.throws(()=>createHandoffLimit(0,0,1),RangeError)
})

test('actual customer list caps parallel work, sends one authenticated call per reader and keeps failures visible',async()=>{
  let active=0,peak=0,calls=0
  const all=await Promise.all(Array.from({length:handoffConcurrency*3},async(_,i)=>{
    const id=randomUUID()
    const db={rpc:(name:string,params:{p_deal_ids:string[]})=>({
      abortSignal: async(signal:AbortSignal)=>{
        assert.equal(signal.aborted,false)
        assert.equal(name,'phase1_customer_dates')
        assert.deepEqual(params.p_deal_ids,[id])
        calls++
        peak=Math.max(peak,++active)
        await wait(2)
        active--
        if(i===0)return {error:{message:'not authorised'}}
        return {data:{[id]:{desiredOn:null,firstForecastOn:null,originalOn:null,agreedOn:null,etaFrom:null,
          etaOn:null,actualOn:null,proposedOn:null,updatedAt:null,nextUpdateAt:null,risk:false,
          planCount:i,receivedCount:0,partial:false,openCount:0,next:null}}}
      },
    })} as unknown as Parameters<typeof loadCustomerDateSummaries>[0]
    const received=await loadCustomerDateSummaries(db,[id])
    if(i===0){
      assert.deepEqual(received.rows,{})
      assert.match(received.error!,/再読み込み/)
    }else{
      assert.equal(received.error,null)
      assert.deepEqual(Object.keys(received.rows),[id])
      assert.equal(received.rows[id].planCount,i)
    }
    return i
  }))
  assert.equal(calls,all.length)
  assert.equal(peak,handoffConcurrency)
  assert.equal(active,0)
})

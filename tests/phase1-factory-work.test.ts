import { strict as assert } from 'node:assert'
import test from 'node:test'
import { factoryTask, readFactoryWork } from '../src/lib/factory-workflow/work'
import { priorityPlan, type DeliveryPlan } from '../src/lib/fulfillment/model'

test('factory reads only the requested scope in bounded groups, preserving precision and task ownership',async()=>{
  const ids=Array.from({length:201},(_,i)=>String(i))
  const seen:number[]=[]
  const work=await readFactoryWork(ids,async batch=>{
    seen.push(batch.length)
    return Object.fromEntries(batch.map(id=>[id,{step:'proof',completion:'2027-01-08',secret:'omitted'}]))
  })
  assert.deepEqual(seen,[100,100,1])
  assert.equal(work?.size,201)
  assert.deepEqual(work?.get('200'),{step:'proof',completion:'2027-01-08'})
  for(const step of ['receipt','propose','start','proof','revise','label','dispatch'] as const)assert.equal(factoryTask(step).mine,true,step)
  for(const step of ['agree','transfer','sample','returned','client','release','hold','tracking'] as const)assert.equal(factoryTask(step).mine,false,step)
  assert.equal((await readFactoryWork([],async()=>{throw Error('unneeded')}))?.size,0)
})

test('unknown, partial and foreign work cannot be used to infer that production can start',async()=>{
  const entry={step:'start',completion:null}
  for(const invalid of [null,[],{}, {other:entry},{self:entry,other:entry},{self:{step:'constructor',completion:null}},
    {self:{step:'start',completion:'pending'}},{self:{step:'invalid',completion:null}}]){
    assert.equal(await readFactoryWork(['self'],async()=>invalid),null)
  }
  assert.equal(await readFactoryWork(['self','self'],async()=>({self:entry})),null)
  assert.equal(await readFactoryWork(['self'],async()=>{throw Error('timeout')}),null)
})

test('when shipment 1 loses clearance, the first actionable split delivery opens before it',()=>{
  const plan={actions:[{kind:'factory_dispatched',segment:'factory',mine:true}],dispatch_ready:false} as DeliveryPlan
  const second={...plan,dispatch_ready:true}
  assert.equal(priorityPlan('factory',[plan,second]),second)
  assert.equal(priorityPlan('factory',[plan]),plan)
})

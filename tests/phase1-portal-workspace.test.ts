import { test } from 'node:test'
import assert from 'node:assert/strict'
import {customerWorkspace} from '../src/lib/portal/customer-workspace'

const account={id:'account',section:'account',company_id:'client',ordinal:0,
  payload:{id:'actor',company:'青空',label:'検証担当',email:'INTERNAL'}}
const inventory=Array.from({length:402},(_,i)=>({id:'stock:'+i,section:'stock',company_id:'client',ordinal:i+1,
  payload:{id:String(i),quantity_on_hand:i,item_name:'紙カップ',note:'INTERNAL'}}))
const source=[account,...inventory]
type Page=Parameters<typeof customerWorkspace>[0]
function runtime(rows:unknown[],calls:number[],errorAt=-1){
  return {rpc(name:string,params:object,option:object){
    assert.equal(name,'phase1_customer_workspace')
    assert.deepEqual(params,{})
    assert.deepEqual(option,{count:'exact'})
    return {order(){return this},range(start:number,end:number){
      calls.push(start)
      return {data:rows.slice(start,end+1),count:rows.length,error:start===errorAt?{message:'unavailable'}:null}
    }}
  }} as unknown as Page
}

test('large customer view checks every page, keeps zero, removes unneeded data before returning browser props',async()=>{
  const calls:number[]=[]
  const data=await customerWorkspace(runtime(source,calls),'actor')
  assert.deepEqual(calls,[0,200,400])
  assert.equal(data.items.length,402)
  assert.equal(data.items[0].quantity_on_hand,0)
  assert.equal(data.items.at(-1)?.quantity_on_hand,401)
  assert.doesNotMatch(JSON.stringify(data),/INTERNAL/)
  const unlinked=await customerWorkspace(runtime([{...account,company_id:null,payload:{...account.payload,company:null}}],[]),'actor')
  assert.equal(unlinked.company,null)
})
test('changed actor, tenant, missing page, unknown row, bad quantity or noncumulative ordinal fail closed', async()=>{
  const load=(data:unknown[],actor='actor',error=-1)=>customerWorkspace(runtime(data,[],error),actor)
  await assert.rejects(load(source,'different'))
  await assert.rejects(load(source,'actor',200))
  for(const change of [{company_id:'other'},{section:'private'},{ordinal:1},{id:'stock:foreign'},
    {payload:{...inventory[399].payload,quantity_on_hand:null}}]){
    const altered=[...source]
    altered[400]={...inventory[399],...change} as typeof inventory[number]
    await assert.rejects(load(altered))
  }
  await assert.rejects(load([{...account,company_id:null},...inventory]))
})

import assert from 'node:assert/strict'
import {test} from 'node:test'
import {randomUUID} from 'node:crypto'
import {pageActor} from '../src/lib/supabase/page-actor'

const id=randomUUID()
const sales={id,role:'sales',label:null,factoryId:null}
function db(data:unknown,broken=false){
  return {rpc:async(...args:unknown[])=>{
    assert.deepEqual(args,['phase1_page_actor'])
    return {data,error:broken?{message:'unreachable'}:null}
  }} as unknown as Parameters<typeof pageActor>[0]
}

test('a second live scope check is required in the page, with no client-supplied profile key',async()=>{
  for(const role of ['sales','admin','client','factory','logistics'] as const){
    const scope=role==='sales'||role==='admin'?'staff':role
    const label=['factory','logistics'].includes(role)?'検証用':null
    const factoryId=role==='factory'?randomUUID():null
    const row={...sales,role,label,factoryId,internal:'redacted'}
    assert.deepEqual(await pageActor(db(row),scope),{id,label,factory_id:factoryId})
    for(const wrong of ['staff','client','factory','logistics'] as const){
      if(wrong!==scope)await assert.rejects(pageActor(db(row),wrong),/担当範囲/)
    }
  }
})

test('undefined profile, bad scope, error plus old data and unexpected company metadata fail closed',async()=>{
  for(const row of [null,'sales',{...sales,id:''},{...sales,role:null},{...sales,role:'superadmin'},
    {...sales,label:'private'},{...sales,factoryId:randomUUID()}]){
    await assert.rejects(pageActor(db(row),'staff'),/担当範囲/)
  }
  await assert.rejects(pageActor(db(sales,true),'staff'),/担当範囲/)
  await assert.rejects(pageActor(db({...sales,role:'factory',factoryId:'missing'}),'factory'),/担当範囲/)
})

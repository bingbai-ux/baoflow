import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { readCupReviewPermissions, type CupReviewSource } from '../src/lib/product/material-review'
import { adoptedCup } from './fixtures/product-adoption'
import { buyer } from './fixtures/standard-cup'

// Simulated originals from independent custodians. No order or print
// decision exists for this campaign.
async function sample(){
  const {store,decision,studio,drawing,rights,key}=await adoptedCup()
  const actor={role:'admin',actorId:randomUUID()} as const
  const dealId=randomUUID(),campaignId=randomUUID()
  const subject={...key,clientId:buyer.clientId,dealId,campaignId,requestId:randomUUID(),
    draftRevision:2,adoptedVersion:5,adoptedSeal:'d'.repeat(64),medium:'exercise',reviewerId:actor.actorId}
  const files=(['photo','video','3d'] as const).map((kind,n)=>({kind,reference:randomUUID(),
    revision:n+1,sha256:String(n).repeat(64),permissionRevision:2}))
  const time=(seconds:number)=>new Date(Date.now()+seconds*1000).toISOString()
  const stop=new AbortController(),revoke=new AbortController()
  const grant={actorId:actor.actorId,subject:structuredClone(subject),invalidated:stop.signal,
    materials:files.map((file,n)=>({...file,use:'internal-review' as const,approved:true,validUntil:time(n?1800:300)}))}
  const use={subject,materials:structuredClone(files).reverse(),state:'approved' as const,scope:'internal-review' as const,
    adoption:{decision:structuredClone(decision),shapeRevision:studio.shapeRevision},drawing:structuredClone(drawing),
    materialRevision:studio.detail.material.revision,validFrom:time(-60),validUntil:time(900),invalidated:revoke.signal}
  const source:CupReviewSource={catalog:store,async current(viewer,id,campaign){
    assert.deepEqual([viewer,id,campaign],[actor,dealId,campaignId])
    return [use]
  }}
  const read=(provider:CupReviewSource=source)=>readCupReviewPermissions(actor,dealId,campaignId,grant,provider)
  return {actor,dealId,campaignId,source,read,grant,use,rights,stop,revoke}
}

test('紙カップの図面・紙材に紐づく採用原稿と3点の社内権限を照合。掲載許可や原本を渡さず各期限を短い側に制限',async()=>{
  const {read,use,grant,revoke}=await sample()
  const current=await read()
  assert.ok(current)
  assert.deepEqual(current,{...grant,invalidated:current.invalidated,
    materials:grant.materials.map((m,n)=>n?{...m,validUntil:use.validUntil}:m)})
  assert.equal(current.invalidated.aborted,false)
  assert.notEqual(grant.materials[1].validUntil,use.validUntil)
  revoke.abort()
  assert.equal(current.invalidated.aborted,true)
  assert.equal(await read(),null)
})

test('別会社・別商品・旧採用版・同じ番号の図面や素材の差し替え、掲載用の権限や不完全な原本は通さない',async()=>{
  const {read,use,grant,actor,dealId,campaignId,source,rights}=await sample()
  for(const change of [{clientId:randomUUID()},{dealId:randomUUID()},{sku:'other'},{specRevision:randomUUID()},
    {draftRevision:1},{adoptedVersion:4},{adoptedSeal:'b'.repeat(64)},{medium:'other'}]){
    const subject={...use.subject,...change}
    assert.equal(await read({...source,current:async()=>[{...use,subject}]}),null)
  }
  for(const change of [{materialRevision:'paper-old'},{drawing:{...use.drawing,sha256:'c'.repeat(64)}},
    {state:'withdrawn' as const},{validUntil:use.validFrom},{materials:use.materials.slice(1)},
    ...[{revision:5},{permissionRevision:1},{sha256:'a'.repeat(64)}].map(edit=>({
      materials:use.materials.map((m,n)=>n?m:{...m,...edit})}))]){
    assert.equal(await read({...source,current:async()=>[{...use,...change}]}),null)
  }
  assert.equal(await read({...source,current:async()=>[use,use]}),null)
  assert.equal(await readCupReviewPermissions(actor,dealId,campaignId,grant,null),null)
  assert.equal(await readCupReviewPermissions(actor,dealId,campaignId,null,source),null)
  assert.equal(await readCupReviewPermissions({...actor,actorId:randomUUID()},dealId,campaignId,grant,source),null)
  for(const edit of [{use:'advertising'},{approved:false},{validUntil:use.validFrom}]){
    const before={...grant.materials[0]}
    Object.assign(grant.materials[0],edit)
    assert.equal(await read(),null)
    Object.assign(grant.materials[0],before)
  }
  Object.assign(rights,{status:'revoked'})
  assert.equal(await read(),null)
})

test('再読中の原本の切替と閲覧権の撤回は、既に渡した社内照合結果にも反映する',async()=>{
  const {source,read,use,stop,rights}=await sample()
  let reads=0
  assert.equal(await read({...source,current:async()=>[++reads===1?use:{...use,invalidated:new AbortController().signal}]}),null)
  assert.equal(reads,2)
  reads=0
  assert.equal(await read({...source,current:async()=>{
    if(++reads===2)Object.assign(rights,{status:'revoked'})
    return [use]
  }}),null)
  assert.equal(reads,2)
  Object.assign(rights,{status:'cleared'})
  const issued=await read()
  assert.ok(issued)
  stop.abort()
  assert.equal(issued.invalidated.aborted,true)
  assert.equal(await read(),null)
})

// Only the existing isolated pair supplies the two identities. The PDF,
// readings and one pending catalog record live entirely in this exercise.
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {isDeepStrictEqual as same} from 'node:util'
import {bindCupCatalog} from '../src/lib/product/catalog-adoption.ts'
import {sampleD1} from '../src/lib/product/catalog.ts'
import {book} from './fixtures/product-adoption.ts'
import {factoryPacking,paperCup} from './fixtures/standard-cup.ts'

/** @returns {Promise<import('../src/lib/product/catalog-adoption.ts').CupCatalogCandidate>} */
async function sampleProposal(){
  // Simulate a checked input document, without invoking the adoptedCup
  // fixture's separate administrative decision or using a drawing.
  const {a,first,bytes}=await book()
  const kind=/** @type {const} */('approved')
  const row={...a,kind}
  const basis={kind,reference:'HQ sample paper cup'}
  const material={...sampleD1.material,basis}
  const packing={...factoryPacking.packing,basis}
  const cartonCells=['unitsPerCarton','minimumUnits','length','width','height','grossGrams'].map((field,n)=>({
    ...row,column:8+n,field,legible:true,quantityUnit:'個',value:['100','100','230','230','330','1380'][n],
    unit:['個','個','mm','mm','mm','g'][n]}))
  return {id:randomUUID(),current:true,published:true,validFrom:'2026-01-01T00:00:00Z',expiresAt:'2100-01-01T00:00:00Z',
    row,pdf:bytes,reading:{from:2,to:2,cells:first.map(cell=>({...cell,kind}))},cartonCells,minimumUnits:100,
    product:{...paperCup,basis,specification:{...paperCup.specification,drawing:null}},
    carton:{...factoryPacking,packing,materialRevision:material.revision},material,drawing:null,rights:null}
}

export async function verifyCatalog({staff,client,actorId}){
  assert.ok(process.env.BAO_TEST_STACK==='isolated'&&staff!==client&&actorId&&
    [staff,client].every(db=>['http://127.0.0.1:56081','http://127.0.0.1:56081/'].includes(db.supabaseUrl)))
  const original=await sampleProposal()
  const {id}=original
  /** @typedef {import('../src/lib/product/catalog-adoption.ts').CupCatalogStore} Store */
  /** @type {Awaited<ReturnType<Store['read']>>} */
  let entry=null
  let reads=0,attempts=0
  /** @type {Store} */
  const store={
    async proposal(key){reads++;return key===id?original:null},
    async read(key){reads++;return key===id?entry:null},
    async register(expected,by){
      attempts++
      if(entry!==null||by!==actorId||!same(original,expected))return 'conflict'
      entry={original:structuredClone(expected),decision:null}
      return 'saved'
    },
    async forQuote(){return null},
  }
  const inspect=/** @type {const} */({id,action:'inspect'})
  const {candidate}=bindCupCatalog(staff,store)
  const preview=await candidate(inspect)
  assert.equal(preview.state,'candidate')
  const save=/** @type {const} */({id,action:'register',candidateKey:preview.candidateKey})
  const registered=await candidate(save)
  assert.equal(registered.state,'registered')
  assert.ok(same(registered,{...preview,state:'registered'}))
  const {spec}=registered
  assert.equal(spec.catalogId,paperCup.catalogId)
  assert.equal(spec.specRevision,paperCup.specRevision)
  assert.equal(spec.material.revision,original.material.revision)
  assert.equal(spec.packing.packingRevision,factoryPacking.packing.packingRevision)
  assert.deepEqual([registered.publish,registered.manufacture,registered.purchase],[false,false,false])

  const reopened=bindCupCatalog(staff,store)
  assert.ok(same(await reopened.candidate(inspect),registered))
  assert.ok(same(await reopened.candidate(save),registered))
  const review=await reopened.review(inspect)
  assert.equal(review.state,'review')
  assert.equal(review.decision,null)
  assert.ok(review.checked.state==='held'&&review.checked.reason==='drawing')

  const before=reads
  const buyer=bindCupCatalog(client,store)
  const denied={state:'held',reason:'selection',purchase:false,manufacture:false,publish:false}
  assert.ok(same(await buyer.candidate(inspect),denied))
  assert.ok(same(await buyer.candidate(save),denied))
  assert.equal(reads,before)
  assert.equal(attempts,1)
}

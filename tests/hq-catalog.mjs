// The isolated pair supplies test logins. Its catalog is never linked to
// either cup order. The separate multi-product case retains the selected
// synthetic film row, offer and internal permission before customer review.
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {isDeepStrictEqual as same} from 'node:util'
import {bindCupCatalog,bindFilmCatalog,readAdoptedCup,readCustomerCupStudio} from '../src/lib/product/catalog-adoption.ts'
import {customerWorkspace} from '../src/lib/portal/customer-workspace.ts'
import {sampleD1} from '../src/lib/product/catalog.ts'
import {book,digest,filmEditions} from './fixtures/product-adoption.ts'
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

/** @param {import('../src/lib/product/catalog-adoption.ts').CupCatalogCandidate} original */
function supplement(original){
  const {row,product,material}=original
  const drawingRef=paperCup.specification.drawing
  assert.ok(drawingRef)
  const studio={shapeRevision:'sample-D1',detail:{...sampleD1,material,basis:product.basis}}
  const bytes=new TextEncoder().encode(JSON.stringify({drawingRef,studio}))
  const drawing={id:randomUUID(),version:drawingRef.version,sha256:digest(bytes)}
  const rights={id:randomUUID(),factoryId:row.factoryId,specRevision:row.specRevision,sha256:row.sha256,
    drawingId:drawing.id,drawingDigest:drawing.sha256,status:/** @type {const} */('cleared')}
  const {id,validFrom,expiresAt}=original
  return {...original,id:randomUUID(),registration:{id,validFrom,expiresAt},drawing,rights,studio,
    product:{...product,specification:{...product.specification,drawing:drawingRef}}}
}

// One independent supplier line, retained in memory for this exercise.
/** @param {Parameters<typeof filmEditions>[0]} [receipt] */
async function verifyFilm(staff,client,actorId,receipt){
  const {base,next:edition}=await filmEditions(receipt)
  const {id}=base
  /** @typedef {import('../src/lib/product/catalog-adoption.ts').FilmCatalogStore} FilmStore */
  /** @type {Map<string, NonNullable<Awaited<ReturnType<FilmStore['read']>>>>} */
  const entries=new Map()
  const proposals=new Map([[id,base],[edition.id,edition]])
  const retained=()=>same(entries.get(id),{original:base,decision:null})
  let reads=0,saves=0,decisions=0
  /** @type {FilmStore} */
  const store={
    async proposal(key){reads++;return proposals.get(key)??null},
    async read(key){return entries.get(key)??null},
    async register(expected,by){
      if(entries.has(expected.id)||by!==actorId||!same(expected,proposals.get(expected.id))||
        (expected.id!==id&&!retained()))return 'conflict'
      saves++
      entries.set(expected.id,{original:structuredClone(expected),decision:null})
      return 'saved'
    },
    async forQuote(){return null},
    async decide(expected,decision){
      if(decision.originalId!==edition.id||decision.actorId!==actorId||decision.action!=='adopt'||
        expected.decision||!same(entries.get(edition.id),expected)||!retained())return 'conflict'
      decisions++
      entries.set(edition.id,{...expected,decision:structuredClone(decision)})
      return 'saved'
    },
  }
  const lookup=/** @type {const} */({id,action:'inspect'})
  assert.equal((await bindFilmCatalog(client,store).candidate(lookup)).state,'held')
  assert.equal(reads,0)
  const desk=bindFilmCatalog(staff,store)
  const preview=await desk.candidate(lookup)
  assert.equal(preview.state,'candidate')
  assert.deepEqual(preview.spec.fields,{layers:'PET/PE',width:350,thickness:60})
  assert.deepEqual([preview.spec.unit,preview.spec.minimumUnits],['kg',100])
  const save=/** @type {const} */({id,action:'register',candidateKey:preview.candidateKey})
  const saved=await desk.candidate(save)
  assert.deepEqual(saved,{...preview,state:'registered'})
  const next=bindFilmCatalog(staff,store)
  assert.deepEqual(await next.candidate(lookup),saved)
  assert.deepEqual(await next.candidate(save),saved)
  const review=await next.review(lookup)
  assert.equal(review.state,'review')
  assert.equal(review.checked.state,'held')
  assert.equal((await next.review({id,action:'adopt',reviewKey:review.reviewKey})).state,'held')
  assert.deepEqual([saves,decisions],[1,0])
  const inspect=/** @type {const} */({id:edition.id,action:'inspect'})
  const addition=await next.candidate(inspect)
  assert.equal(addition.state,'candidate')
  const registered=await next.candidate({id:edition.id,action:'register',candidateKey:addition.candidateKey})
  assert.equal(registered.state,'registered')
  const checked=await next.review(inspect)
  assert.equal(checked.state,'review')
  assert.equal(checked.checked.state,'checked')
  const adopt=/** @type {const} */({id:edition.id,action:'adopt',reviewKey:checked.reviewKey})
  assert.equal((await bindFilmCatalog(client,store).review(adopt)).state,'held')
  const result=await next.review(adopt)
  assert.equal(result.state,'adopted')
  assert.deepEqual([result.drawingVerified,result.physicalVerified,result.rightsVerified,
    result.publish,result.purchase,result.manufacture],[false,false,false,false,false,false])
  assert.deepEqual([saves,decisions,retained()],[2,1,true])
  const decision=entries.get(edition.id)?.decision
  assert.ok(decision?.action==='adopt'&&edition.diagram)
  console.log('PASS HQ film / admin registered a synthetic row, adopted only the later drawing edition for comparison. Buyer excluded. No publication, purchase or production.')
  return {store,base,edition,decision}
}

// Synthetic quote-side retention and a separate, revocable permission for
// this row alone. Use the submitted factory line and original confirmation,
// never the later purchase or the selectedFilmLine projection being checked.
export async function retainFilmSelection({staff,client,actorId,salesId,key,supply,diagram}){
  assert.ok(process.env.BAO_TEST_STACK==='isolated'&&staff!==client&&actorId!==salesId&&
    [staff,client].every(db=>['http://127.0.0.1:56081','http://127.0.0.1:56081/'].includes(db.supabaseUrl)))
  const {factoryId,specRevision}=key
  const {store,base,edition,decision}=await verifyFilm(staff,client,actorId,{factoryId,specRevision,diagram})
  assert.ok(edition.diagram&&same(diagram,edition.diagram))
  const comparison={id:randomUUID(),revision:randomUUID()}
  const retained=structuredClone({key,decision,salesId,supply,comparison})
  const permission=new AbortController()
  const grant=structuredClone({...comparison,purpose:/** @type {const} */('film-comparison'),salesId,key,
    registeredId:base.id,originalId:edition.id,decisionId:decision.id,drawing:edition.diagram,
    row:edition.row,validFrom:edition.validFrom,expiresAt:edition.expiresAt})
  assert.deepEqual([grant.row.version,grant.row.page,grant.row.row,grant.row.quantityUnit],['F1',1,2,'kg'])
  /** @type {import('../src/lib/product/catalog-adoption.ts').FilmCatalogStore} */
  const catalog={
    read:store.read,
    async forQuote(selected){return same(selected,retained.key)?[structuredClone(retained)]:null},
    async comparison(selected){
      return same(selected,grant.key)?{grant:structuredClone(grant),invalidated:permission.signal}:null
    },
  }
  return {catalog,revoke:()=>permission.abort()}
}

export async function verifyCatalog({staff,client,actorId}){
  assert.ok(process.env.BAO_TEST_STACK==='isolated'&&staff!==client&&actorId&&
    [staff,client].every(db=>['http://127.0.0.1:56081','http://127.0.0.1:56081/'].includes(db.supabaseUrl)))
  await verifyFilm(staff,client,actorId)
  const original=await sampleProposal()
  const {id}=original
  /** @typedef {import('../src/lib/product/catalog-adoption.ts').CupCatalogStore} Store */
  /** @type {Map<string,NonNullable<Awaited<ReturnType<Store['read']>>>>} */
  const entries=new Map()
  const proposals=new Map([[id,original]])
  let reads=0,attempts=0,decisions=0,withdrawn=false
  /** @type {Store} */
  const store={
    async proposal(key){reads++;return proposals.get(key)??null},
    async read(key){
      reads++
      const entry=entries.get(key)
      if(key===id&&withdrawn&&entry)return {...entry,original:{...entry.original,current:false}}
      return entry??null
    },
    async register(expected,by){
      attempts++
      if(withdrawn||entries.has(expected.id)||by!==actorId||!same(proposals.get(expected.id),expected))return 'conflict'
      entries.set(expected.id,{original:structuredClone(expected),decision:null})
      return 'saved'
    },
    async decide(expected,decision){
      decisions++
      const key=decision.originalId
      if(withdrawn||key===id||decision.action!=='adopt'||decision.actorId!==actorId||expected.decision||
        !same(entries.get(key),expected)||!same(entries.get(id),{original,decision:null}))return 'conflict'
      entries.set(key,{...expected,decision:structuredClone(decision)})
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

  const next=supplement(original)
  proposals.set(next.id,next)
  const second=/** @type {const} */({id:next.id,action:'inspect'})
  const completed=await reopened.candidate(second)
  assert.equal(completed.state,'candidate')
  const append=/** @type {const} */({id:next.id,action:'register',candidateKey:completed.candidateKey})
  assert.equal((await reopened.candidate({...append,candidateKey:preview.candidateKey})).state,'held')
  assert.equal((await reopened.candidate(append)).state,'registered')
  assert.equal(attempts,2)
  const checked=await reopened.review(second)
  assert.ok(checked.state==='review'&&checked.checked.state==='checked'&&checked.decision===null)
  const adopt=/** @type {const} */({id:next.id,action:'adopt',reviewKey:checked.reviewKey})
  const count=reads
  assert.ok(same(await buyer.review(adopt),denied))
  assert.equal(reads,count)
  assert.equal((await reopened.review({...adopt,reviewKey:review.reviewKey})).state,'held')
  assert.equal(decisions,0)
  const adopted=await reopened.review(adopt)
  assert.equal(adopted.state,'adopted')
  assert.deepEqual([adopted.publish,adopted.manufacture,adopted.purchase],[false,false,false])
  assert.equal(decisions,1)
  assert.ok(same(await reopened.candidate(inspect),registered))
  assert.ok(same(entries.get(id),{original,decision:null}))
  const decision=entries.get(next.id)?.decision
  assert.ok(decision&&decision.id===adopted.decisionId&&decision.actorId===actorId)

  // Only the initial proof's catalog lookup. No signed quotation exists for
  // this sample, and no customer or factory proof answer is created here.
  const pin={decision,shapeRevision:next.studio.shapeRevision}
  const proof=await readAdoptedCup(store,pin)
  assert.ok(proof&&same(proof.master.carton,original.carton)&&same(proof.master.detail.material,original.material))
  assert.ok(await proof.recheck())
  const {actorId:customerId,companyId}=await customerWorkspace(client)
  assert.ok(customerId&&customerId!==actorId&&companyId)
  const selection={sku:paperCup.sku,specRevision:paperCup.specRevision}
  /** @type {import('../src/lib/product/catalog-adoption.ts').StudioGrant} */
  const grant={...selection,buyer:{role:'client',actorId:customerId,clientId:companyId},purpose:'quote-preview',
    current:true,published:true,validFrom:next.validFrom,expiresAt:next.expiresAt,decision,
    factoryId:next.row.factoryId,catalogId:paperCup.catalogId,drawing:next.drawing,rightsId:next.rights.id,
    shapeRevision:pin.shapeRevision,materialRevision:next.material.revision,
    packingRevision:next.carton.packing.packingRevision}
  const select=()=>readCustomerCupStudio(client,selection,{read:store.read,
    async forBuyer(scope,key){return same(scope,grant.buyer)&&same(key,selection)?[grant]:null}})
  const view=await select()
  assert.ok(view.state==='quote'&&view.props.quoteOnly&&view.props.offer.price===null)
  assert.deepEqual([view.publish,view.manufacture,view.purchase],[false,false,false])
  withdrawn=true
  assert.equal(await proof.recheck(),false)
  assert.ok(await readAdoptedCup(store,pin)===null)
  assert.equal((await select()).state,'held')
  assert.ok(same(entries.get(id),{original,decision:null}))
}

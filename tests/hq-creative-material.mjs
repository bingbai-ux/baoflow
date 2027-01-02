// Disposable creative-candidate only. The existing reviewer login, history
// and media reader stay with the case. The cup and its use record are synthetic.
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {adoptedCup} from './fixtures/product-adoption.ts'
import {bindCupReviewUse} from '../src/lib/product/material-review.ts'

/** @typedef {import('../src/lib/growth/creative-assets.ts').CreativeAssetReader} Reader */
/** @typedef {NonNullable<Awaited<ReturnType<Reader['originals']>>>} Files */
/** @typedef {NonNullable<Awaited<ReturnType<import('../src/lib/growth/creative-handoff.ts').CreativeStore['current']>>>} Assignment */
/** @typedef {import('../src/lib/product/material-review.ts').CupReviewSource} Source */

/**
 * @param {import('../src/lib/contracts/catalog.ts').Product} product
 * @param {Assignment} active
 * @param {Files} originals
 * @param {Reader} assets
 */
export async function prepareCupMaterials(product,active,originals,assets){
  const {link,campaign,writerId,reviewerId}=active
  assert.ok(link?.stage==='adopted'&&link.history?.length===5&&!campaign.invalidated.aborted)
  assert.deepEqual(link.history.map(({actorId,step})=>[actorId,step.stage]),[
    [campaign.directorId,'briefed'],[writerId,'submitted'],[reviewerId,'returned'],
    [writerId,'submitted'],[reviewerId,'adopted']])
  const returned=link.history[2].step,revision=link.history[3].step
  assert.ok(returned.stage==='returned'&&revision.stage==='submitted'&&
    returned.edition.requestId!==revision.edition.requestId&&returned.edition.revision<revision.edition.revision)
  assert.deepEqual(revision.edition,link.edition)
  const {subject,materials}=structuredClone({subject:originals.subject,materials:originals.materials})
  assert.deepEqual([subject.clientId,subject.campaignId,subject.writerId,subject.reviewerId,subject.directorId,
    subject.requestId,subject.draftRevision,subject.adoptedVersion,subject.adoptedSeal],
  [campaign.baseline.ref.clientId,campaign.id,writerId,reviewerId,campaign.directorId,
    link.edition.requestId,link.edition.revision,active.version,link.edition.seal])
  // The exercise's use record retains the edition and source separately.
  // Never populate them by copying a later catalogue lookup.
  assert.equal(product.basis.kind,'synthetic')
  const paper={materialRevision:'test-paper-8',materialReference:'Private supplier evidence'}
  const {store,original,studio,drawing,decision,period}=await adoptedCup()
  assert.deepEqual([studio.detail.material.revision,studio.detail.material.basis.reference],
    [paper.materialRevision,paper.materialReference])
  assert.deepEqual([subject.sku,subject.specRevision],[original.product.sku,original.product.specRevision])
  assert.deepEqual([product.sku,product.specRevision,product.catalogId,product.specification,product.material],
    [original.product.sku,original.product.specRevision,original.product.catalogId,original.product.specification,
      original.product.material])
  const stop=new AbortController()
  const use={scope:/** @type {const} */('internal-review'),state:/** @type {const} */('approved'),
    validFrom:period.validFrom,validUntil:period.expiresAt,subject,materials,
    adoption:{decision:structuredClone(decision),shapeRevision:studio.shapeRevision},drawing:structuredClone(drawing),...paper,
    invalidated:stop.signal}
  const adoption=new AbortController()
  /** @type {Source} */
  const source={catalog:{async read(id){
    const entry=await store.read(id)
    return entry&&{...entry,invalidated:adoption.signal}
  }},async current(){return [use]}}
  /** @type {AbortSignal[]} */
  const accepted=[]
  let denied=0
  /** @param {Source} provider @returns {Reader} */
  function scoped(provider){
    const review=bindCupReviewUse(product,provider)
    return {...assets,async reviewUse(actor,deal,id,grant){
      assert.ok(grant&&grant.actorId===reviewerId&&!grant.invalidated.aborted)
      const checked=await review(actor,deal,id,grant)
      if(checked)accepted.push(checked.invalidated)
      else denied++
      return checked
    }}
  }
  return {
    reader:scoped(source),
    // The approved photo is an actual private generation in the local
    // exercise. Its director permission has its own edition and lifetime.
    /** @param {Files} files @param {Files['materials'][number]} material */
    registeredPhoto(files,material){
      // Keep only the independent use record in this fixture. The product
      // service now checks the registered photo against the viewer's grant.
      const lifetime=new AbortController()
      const record={...use,materials:[structuredClone(material)],invalidated:lifetime.signal}
      const read=bindCupReviewUse(product,{catalog:store,async current(viewer,deal,id){
        return viewer.actorId===campaign.directorId&&deal===subject.dealId&&id===subject.campaignId?[record]:null
      }},files)
      /** @type {AbortSignal[]} */
      const checks=[]
      const reads=new Map()
      /** @type {NonNullable<Reader['reviewUse']>} */
      const reviewUse=async(actor,deal,id,grant)=>{
        const verified=await read(actor,deal,id,grant)
        if(verified){
          reads.set(grant,(reads.get(grant)??0)+1)
          checks.push(verified.invalidated)
        }
        return verified
      }
      return {reviewUse,complete(){
        // At least one full registered read must include the entry and
        // both sides of the private file lookup.
        assert.ok([...reads.values()].some(count=>count>=3))
        lifetime.abort()
        assert.ok(checks.every(signal=>signal.aborted))
        console.log('PASS HQ adopted material / registered private photo, director login, fresh checks of the cup drawing and paper. Internal review only.')
      }}
    },
    /** @param {(reader:Reader)=>Promise<unknown>} inspect @param {unknown} held */
    async verify(inspect,held){
      assert.equal(accepted.length,1)
      assert.equal(accepted[0].aborted,false)
      // Separate, mismatched originals must be rejected before opening bytes.
      const other={...subject,clientId:randomUUID()}
      for(const row of [{...use,subject:other},{...use,drawing:{...drawing,version:drawing.version+'-other'}},
        {...use,materialReference:paper.materialReference+'-other'}]){
        assert.deepEqual(await inspect(scoped({catalog:store,async current(){return [row]}})),held)
      }
      // Revoke the adopted edition independently. Keeping the original
      // drawing, actor and use permission must not revive the old grant.
      adoption.abort()
      assert.equal(use.invalidated.aborted,false)
      assert.equal(accepted[0].aborted,true)
      assert.deepEqual(await inspect(scoped(source)),held)
      assert.deepEqual([accepted.length,denied],[1,4])
    },
  }
}

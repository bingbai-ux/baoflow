// Disposable creative-candidate only. The existing reviewer login, history
// and media reader stay with the case. The cup and its use record are synthetic.
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {adoptedCup} from './fixtures/product-adoption.ts'
import {readCupReviewPermissions} from '../src/lib/product/material-review.ts'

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
  const {store,original,studio,drawing,decision,period}=await adoptedCup()
  assert.deepEqual([subject.sku,subject.specRevision],[original.product.sku,original.product.specRevision])
  assert.deepEqual([product.sku,product.specRevision,product.catalogId,product.specification,product.material],
    [original.product.sku,original.product.specRevision,original.product.catalogId,original.product.specification,
      original.product.material])
  const stop=new AbortController()
  const use={scope:/** @type {const} */('internal-review'),state:/** @type {const} */('approved'),
    validFrom:period.validFrom,validUntil:period.expiresAt,subject,materials,
    adoption:{decision,shapeRevision:studio.shapeRevision},drawing,materialRevision:studio.detail.material.revision,
    invalidated:stop.signal}
  /** @type {Source} */
  const source={catalog:store,async current(){return [use]}}
  /** @type {AbortSignal[]} */
  const accepted=[]
  let denied=0
  /** @param {Source} provider @returns {Reader} */
  function scoped(provider){
    return {...assets,async permissions(actor,deal,id){
      const grant=await assets.permissions(actor,deal,id)
      assert.ok(grant&&grant.actorId===reviewerId&&!grant.invalidated.aborted)
      const checked=await readCupReviewPermissions(actor,deal,id,grant,provider)
      if(checked)accepted.push(checked.invalidated)
      else denied++
      return checked
    }}
  }
  return {
    reader:scoped(source),
    /** @param {(reader:Reader)=>Promise<unknown>} inspect @param {unknown} held */
    async verify(inspect,held){
      assert.equal(accepted.length,1)
      assert.equal(accepted[0].aborted,false)
      // Separate, mismatched originals must be rejected before opening bytes.
      const other={...subject,clientId:randomUUID()}
      for(const row of [{...use,subject:other},{...use,drawing:{...drawing,version:drawing.version+'-other'}}]){
        assert.deepEqual(await inspect(scoped({catalog:store,async current(){return [row]}})),held)
      }
      stop.abort()
      assert.equal(accepted[0].aborted,true)
      assert.deepEqual(await inspect(scoped(source)),held)
      assert.deepEqual([accepted.length,denied],[1,3])
    },
  }
}

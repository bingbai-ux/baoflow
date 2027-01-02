import { fitsProduct, sameProduct, type DesignRef, type ProductKey } from '../contracts/catalog'
import type { ClientScope } from '../contracts/work'
import { SPEC_TEMPLATES, specIssues } from '../process/package-spec'
import { consistentProducts, designIssue, sameBuyer, stableStamp, type Shop } from './checkout'

type Source = { viewer: ClientScope; shop: Shop }
export type QuoteEntry = Source & { mode: 'quote'; product: ProductKey; design: DesignRef | null }
export type ApprovedEntry = Source & { mode: 'approved'; choices?: readonly Shop[] }

// A parent can rebuild equivalent read-only projections on every render.
// Matching only SKU or revision would instead miss changes to the terms.
export function sameShop(a: Shop, b: Shop) {
  return a === b || (a.design?.id === b.design?.id && stableStamp([a]) === stableStamp([b]))
}

const text = (value: unknown) => typeof value === 'string' && !!value.trim()
function matches(viewer: ClientScope, shop: Shop) {
  if (!shop?.scope || !shop.offer?.product || !sameBuyer(viewer,shop.scope) || !Number.isFinite(shop.nowMs)) return false
  const {product,packing,price} = shop.offer
  const spec = product.specification
  if (spec?.schema_version !== 1 || !Object.hasOwn(SPEC_TEMPLATES,spec.template) ||
      !spec.fields || !Array.isArray(spec.extra) || specIssues(spec).length) return false
  const kind=product.basis?.kind
  if(kind!=='synthetic' && (kind!=='approved' || !packing || !text(product.basis.reference) ||
    !text(packing.basis?.reference) || price && !text(price.basis?.reference)))return false
  return text(product.sku) && text(product.specRevision) &&
    (!packing || (fitsProduct(product,packing) && packing.basis?.kind === kind)) &&
    (!price || (price.clientId === viewer.clientId && sameProduct(product,price) &&
      price.packingRevision === packing?.packingRevision && price.unit === product.unit && price.basis?.kind === kind))
}

// This checks consistency of the separate screen inputs. A trusted recipient
// must still reload the actual viewer, assignment, offer and rights.
export function checkoutEntry(input: QuoteEntry | ApprovedEntry) {
  const {viewer,shop,mode} = input
  if (!text(viewer?.actorId) || !text(viewer.clientId) || !matches(viewer,shop)) return null
  if (mode === 'quote') {
    if(shop.offer.product.basis.kind!=='synthetic')return null
    const {product,design} = input
    if (!product || !sameProduct(shop.offer.product,product) ||
        ('specification' in product && stableStamp([product.specification]) !== stableStamp([shop.offer.product.specification])))
      return null
    if (design !== null && (!design || !sameProduct(product,design) || design.clientId !== viewer.clientId ||
        !text(design.id) || !text(design.revision) || !['pending','cleared'].includes(design.rights))) return null
    const candidate: Shop = {...shop,financing:null,design:design && {
      sku:product.sku,specRevision:product.specRevision,clientId:viewer.clientId,
      id:design.id,revision:design.revision,rights:'pending',
    }}
    return {shop:candidate,choices:[candidate]}
  }
  if (mode !== 'approved' || 'design' in input || 'product' in input) return null
  const {choices = [shop]} = input
  if (!Array.isArray(choices)) return null
  const keys = new Set<string>()
  let root: Shop | undefined
  for (const choice of choices) {
    if (!matches(viewer,choice) || choice.nowMs !== shop.nowMs || !choice.design ||
        !text(choice.design.id) || !text(choice.design.revision) || designIssue(choice)) return null
    const key = JSON.stringify([choice.offer.product.sku,choice.offer.product.specRevision,
      choice.design.id,choice.design.revision,choice.addressId])
    if (keys.has(key)) return null
    keys.add(key)
    if (sameShop(choice,shop)) root = choice
  }
  return root && consistentProducts(choices) ? {shop:root,choices} : null
}

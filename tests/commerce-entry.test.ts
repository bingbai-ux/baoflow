import assert from 'node:assert/strict'
import test from 'node:test'
import { checkoutEntry, type ApprovedEntry, type QuoteEntry } from '../src/lib/commerce/entry'
import { confirmCheckout, reselect, reviewCart, selectLine } from '../src/lib/commerce/checkout'
import { sampleChoices, sampleShop as shop } from './fixtures/commerce'
import { buyer as viewer, paperCup as product } from './fixtures/standard-cup'

const approved: ApprovedEntry = {mode:'approved',viewer,shop}
const quote: QuoteEntry = {mode:'quote',viewer,shop,product,design:null}
const design = shop.design!
const stranger = {...viewer,actorId:'different-actor'}

test('one SKU and specification revision must have one original across designs, restore and confirmation', () => {
  const other = sampleChoices[1]
  const changed = {...product,specification:{...product.specification,fields:{...product.specification.fields,capacity:240}}}
  const choices = [shop,{...other,offer:{...other.offer,product:changed}}]
  const lines = choices.map(choice => {
    const line = selectLine(choice,100,null)
    assert.equal(line.state,'line')
    return line
  })
  const original = reviewCart(shop,[lines[0]],'transfer',sampleChoices)
  assert.equal(original.state,'summary')
  assert.deepEqual([
    !!checkoutEntry({...approved,choices}),
    !!checkoutEntry({...approved,choices:[...choices].reverse()}),
    reselect(shop,lines[1].selection,choices).state,
    reviewCart(shop,lines,'transfer',choices).state,
    confirmCheckout(shop,[lines[0]],'transfer',original.stamp,'request',choices).state,
  ],[false,false,'quote','quote','quote'])
})

test('absent, mixed and invalid checkout routes stop before either workflow', () => {
  for (const invalid of [{viewer,shop}, {...approved,mode:'other'}, {...quote,design:undefined},
    {...quote,product:undefined}, {...approved,design:null}, {...approved,product},
    {...approved,design:undefined}, {...quote,viewer:undefined}])
    assert.equal(checkoutEntry(invalid as ApprovedEntry | QuoteEntry),null)
})

test('the viewer must independently match the company, actor and offered specification', () => {
  for (const source of [approved,quote]) {
    for (const other of [stranger,{...viewer,clientId:'other'}, {...viewer,actorId:''}])
      assert.equal(checkoutEntry({...source,viewer:other}),null)
    for (const offer of [
      {...shop.offer,price:{...shop.offer.price!,clientId:'other'}},
      {...shop.offer,packing:{...shop.offer.packing!,specRevision:'other'}},
      {...shop.offer,price:{...shop.offer.price!,packingRevision:'other'}},
      {...shop.offer,product:{...product,basis:{kind:'approved' as const,reference:'not a sample'}}},
    ]) assert.equal(checkoutEntry({...source,shop:{...shop,offer}}),null)
  }
  for (const other of [{...product,sku:'other'},{...product,specRevision:'old'},
    {...product,specification:{...product.specification,fields:{...product.specification.fields,capacity:240}}}])
    assert.equal(checkoutEntry({...quote,product:other}),null)
})

test('a studio claim is always quote-only, isolated from every approved choice and financing', () => {
  const artwork = {...design,revision:'customer',file:'never forward'}
  for (const candidate of [null,artwork,{...artwork,rights:'pending' as const}]) {
    const result = checkoutEntry({...quote,design:candidate})
    assert.ok(result)
    assert.deepEqual(result.choices,[result.shop])
    assert.equal(result.shop.financing,null)
    assert.deepEqual(result.shop.design,candidate && {...design,revision:'customer',rights:'pending'})
    assert.equal(selectLine(result.shop,5000,null).state,'quote')
  }
  assert.equal(shop.design?.rights,'cleared')
  assert.equal(selectLine(shop,5000,null).state,'line')
})

test('check rights and scope across the entire approved catalog, resolving equal copies only once', () => {
  for (const other of [{...design,clientId:'other'},{...design,sku:'other'},{...design,specRevision:'old'},
    {...design,id:''},{...design,revision:' '}]) {
    assert.equal(checkoutEntry({...quote,design:other}),null)
    assert.equal(checkoutEntry({...approved,shop:{...shop,design:other}}),null)
  }
  for (const other of [{...shop,design:null},{...shop,design:{...design,rights:'pending' as const}},
    {...shop,scope:stranger},{...shop,nowMs:shop.nowMs+1},structuredClone(shop)])
    assert.equal(checkoutEntry({...approved,choices:[shop,other]}),null)
  assert.equal(checkoutEntry({...approved,choices:[{...shop,rates:{...shop.rates,inbound:11}}]}),null)
  const choices = structuredClone(sampleChoices)
  assert.equal(checkoutEntry({...approved,choices})?.shop,choices[0])
})

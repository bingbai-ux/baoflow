import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { CupPreview, CupReference, paintSurface } from '../src/components/product/cup-preview'
import { cupDimensions, sampleD1 } from '../src/lib/product/catalog'
import { paperCup } from './fixtures/standard-cup'

test('drawing distinguishes unavailable surfaces, render errors and successful paint',()=>{
  const ctx={} as CanvasRenderingContext2D
  const canvas=(getContext:()=>CanvasRenderingContext2D|null)=>({getContext})
  const seen:CanvasRenderingContext2D[]=[]
  const draw=(context:CanvasRenderingContext2D)=>seen.push(context)
  assert.equal(paintSurface(null,draw),false)
  assert.equal(paintSurface(canvas(()=>null),draw),false)
  assert.equal(paintSurface(canvas(()=>{throw Error('Unsupported')}),draw),false)
  assert.equal(seen.length,0)
  assert.equal(paintSurface(canvas(()=>ctx),()=>{throw Error('Pixels unavailable')}),false)
  const lost=Object.assign({},ctx,{isContextLost:()=>true})
  assert.equal(paintSurface(canvas(()=>lost),()=>{}),false)
  assert.equal(paintSurface(canvas(()=>ctx),draw),true)
  assert.deepEqual(seen,[ctx])
})

test('2D reference uses the selected dimensions with no image or rotation controls',()=>{
  const dimensions=cupDimensions(paperCup,sampleD1)
  const studio=renderToStaticMarkup(createElement(CupPreview,{dimensions,ink:'indigo',print:null,unavailable:()=>{}}))
  assert.match(studio,/紙カップの3D回転/)
  for (const values of [{rim:90,base:55,height:110},{rim:94,base:61,height:130}]) {
    const spec=paperCup.specification
    const dimensions=cupDimensions({...paperCup,specification:{...spec,fields:{...spec.fields,...values}}},sampleD1)
    const html=renderToStaticMarkup(createElement(CupReference,{dimensions}))
    assert.match(html,/3Dを表示できません。2D参考図です。/)
    assert.match(html,/class="cup-outline"/)
    for(const mm of Object.values(values))assert.ok(html.includes('>'+mm+' mm</text>'))
    assert.doesNotMatch(html,/canvas|slider|<button|<select|<image|NaN|Infinity/)
  }
})

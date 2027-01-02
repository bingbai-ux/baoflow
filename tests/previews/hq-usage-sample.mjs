// This module is bundled only by --usage from the combined, offline review.
// Keep the approved 100-piece D1 carton. This is a separate sample lot, not
// the 20-piece stock and price publication exercised by hq-supply.mjs.
import { sampleShop } from '../fixtures/commerce'
import { sampleUsageContext } from '../fixtures/commerce-usage'
import { createUsageExercise } from '../../src/lib/commerce/usage'
import { coverage, displayRate, quantityFor, usageRate } from '../../src/lib/commerce/forecast'
import { cupDimensions, sampleD1 } from '../../src/lib/product/catalog'
import { cupMesh, front } from '../../src/lib/product/geometry'
import { createStudio } from '../../src/lib/product/studio'
import { inks, samplePrint } from '../../src/lib/product/artwork'
import { sampleLogo } from './product.logo.mjs'
import { carton, paperCup } from '../fixtures/standard-cup'

// The separate handoff study reuses only the geometry and the image.
// Its carton terms must come from the selected offer, never this lot.
export function paintD1(surface, mark) {
  const context=surface.getContext('2d')
  if(!context||!mark)throw Error('見本の画像を表示できません。')
  const mesh=cupMesh(cupDimensions(paperCup,sampleD1))
  const studio=createStudio(mesh)
  try{
    studio.draw(context,front,samplePrint(mark,mesh.dimensions),inks.indigo.rgb,'matte',false,false)
    if(context.isContextLost?.())throw Error('描画を確認できません。')
  }finally{studio.dispose()}
}

// Keep the submitted decimal and unit. Reconstructing from a rounded daily
// label would turn a monthly 100 into a different declaration after editing.
function statement(view){
  const {current,expected,available}=view
  if(!current)return {expected,available,usage:null}
  const {quantity,scale,period}=current
  const digits=String(scale).length-1
  const value=String(quantity).padStart(digits+1,'0')
  const text=digits?value.slice(0,-digits)+'.'+value.slice(-digits):value
  return {expected,available,usage:{period,text}}
}

export function usageSample(){
  const {product,packing}=sampleShop.offer
  if(product!==paperCup||packing!==carton||packing.unitsPerCarton!==100)
    throw Error('紙カップの版と入数を確認してください。')
  const stock={received:packing.unitsPerCarton,shipped:70}
  const balance=stock.received-stock.shipped
  const book=createUsageExercise(()=>sampleUsageContext(sampleShop))
  return {
    stock,product:product.name,unit:product.unit,mark:sampleLogo,paint:paintD1,displayRate,
    read:()=>statement(book.read()),
    change:(expected,command)=>statement(book.change(expected,command)),
    preview(input){
      const rate=usageRate(input)
      if(rate.state!=='ready')return {state:rate.state}
      const remaining=coverage(input,balance),need=quantityFor(input,2)
      if(need===null||!remaining)return {state:'invalid'}
      return {state:'ready',days:remaining.days,need}
    },
  }
}

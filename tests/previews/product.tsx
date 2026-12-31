import { CupDesigner, type Next } from '../../src/components/product/cup-designer'
import type { Product } from '../../src/lib/contracts/catalog'
import { cupDimensions, sampleD1 } from '../../src/lib/product/catalog'
import { createStudio } from '../../src/lib/product/studio'
import { cupMesh, front } from '../../src/lib/product/geometry'
import { cupReviewForBuyer } from '../../src/lib/product/revision'
import { buyer, cupOffer, factoryPacking } from '../fixtures/standard-cup'

// A separate, empty print mask prevents both the display-only illustration
// and any local artwork from entering a quantity or price comparison.
function unprintedD1(){
  const mesh=cupMesh(cupDimensions(cupOffer.product,sampleD1))
  const surface=document.createElement('canvas')
  const size=surface.height=surface.width=664
  let studio:ReturnType<typeof createStudio>|undefined
  try{
    const ctx=surface.getContext('2d')
    if(!ctx)return null
    studio=createStudio(mesh)
    studio.draw(ctx,front,{width:1,height:1,alpha:new Uint8ClampedArray(1)},[0,0,0],'matte',false,false)
    ctx.globalCompositeOperation='destination-over'
    ctx.translate(.48*size,.923*size)
    ctx.rotate(-.05)
    ctx.scale(1,.17)
    const occlusion=ctx.createRadialGradient(0,0,0,0,0,.29*size)
    occlusion.addColorStop(0,'#20263d5c')
    occlusion.addColorStop(1,'#39405e00')
    ctx.fillStyle=occlusion
    ctx.fillRect(-size,-size,size*2,size*2)
    const src=surface.toDataURL()
    if(ctx.isContextLost?.()||!src.startsWith('data:image/png;base64,'))return null
    // eslint-disable-next-line @next/next/no-img-element -- no optimizer or server in a self-contained local file
    return <img role="img" src={src} alt="紙カップ 350mlの無地の形状見本" />
  } catch {
    return null // The caller labels the alternate drawing as 2D.
  } finally { studio?.dispose() }
}

// Only the one immutable fixture has an accompanying section drawing.
// Do not approximate a different size, coating or drawing with this cup.
export function blankShape(){
  let image:ReturnType<typeof unprintedD1>|undefined
  return (product: Product)=>{
    if(product!==cupOffer.product)return null
    if(image===undefined)image=unprintedD1()
    return image
  }
}

const review=()=>cupReviewForBuyer({product:cupOffer.product,detail:sampleD1,minimumUnits:100,
  carton:{...factoryPacking,materialRevision:sampleD1.material.revision}},buyer.clientId,null,[],null)

export default function View({onContinue,onStandard}:{onContinue?:Next;onStandard?:()=>void}) {
  return <CupDesigner scope={buyer} offer={cupOffer} detail={sampleD1} review={review} onContinue={onContinue} onStandard={onStandard}/>
}

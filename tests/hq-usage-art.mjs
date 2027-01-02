'use client'

// The isolated stock screen uses only the shape and illustrative mark
// from the approved D1 preview. Cartons and prices never come from here.
import {createElement,useEffect,useRef} from 'react'
import {cupDimensions,sampleD1} from '../src/lib/product/catalog'
import {cupMesh,front} from '../src/lib/product/geometry'
import {createStudio} from '../src/lib/product/studio'
import {inks,samplePrint} from '../src/lib/product/artwork'
import {paperCup} from './fixtures/standard-cup'

export function StockSampleArt(){
  const surface=useRef(null),note=useRef(null)
  useEffect(()=>{
    const canvas=surface.current,caption=note.current
    const mark=new Image()
    let active=true
    mark.src='/bao-logo.png'
    mark.decode().then(()=>{
      if(!active)return
      const mesh=cupMesh(cupDimensions(paperCup,sampleD1)),studio=createStudio(mesh)
      try{
        const ctx=canvas.getContext('2d')
        studio.draw(ctx,front,samplePrint(mark,mesh.dimensions),inks.indigo.rgb,'matte',false,false)
        if(ctx.isContextLost?.())throw Error('Missing drawing')
        canvas.hidden=false
        caption.hidden=true
      }finally{studio.dispose()}
    }).catch(()=>{if(active)caption.textContent='見本を表示できません。'})
    return ()=>{active=false}
  },[])
  return createElement('div',null,
    createElement('canvas',{hidden:true,ref:surface,width:960,height:960,role:'img','aria-label':'350ml 紙カップの印刷見本'}),
    createElement('small',{ref:note,role:'status'},'見本を準備しています…'))
}

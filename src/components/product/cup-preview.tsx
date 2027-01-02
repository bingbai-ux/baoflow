'use client'

import React, { useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { Expand, Orbit, Pause, Rotate3D, RotateCcw, RotateCw, ZoomIn, ZoomOut } from 'lucide-react'
import { WorkDialog } from '@/components/ui/work-dialog'
import { createStudio, type Studio } from '@/lib/product/studio'
import { cupMesh, finishes, front, rotate, renderCup, type Finish, type Pose, type PrintMask } from '@/lib/product/geometry'
import { inks, samplePrint, type Colour } from '@/lib/product/artwork'
import type { CupDimensions } from '@/lib/product/catalog'

const angles = [
  {label:'正面',pose:front},
  {label:'上から',pose:{yaw:0,tilt:90}},
  {label:'底面',pose:{yaw:0,tilt:-90}},
  {label:'寸法',pose:{yaw:0,tilt:0}},
] as const

function Ruler({dimensions:d,span,reference=false}:{dimensions:CupDimensions;span:number;reference?:boolean}) {
  const scale=400/span
  const top=200-d.height*scale/2, bottom=400-top, rim=scale*d.rim/2, base=scale*d.base/2
  const right=200+rim+16
  const lip=d.rollRadius*scale, inset=d.floorInset*scale
  return <svg className="cup-ruler" viewBox="0 0 400 400" role={reference?'img':undefined}
    aria-label={reference?`紙カップの2D参考図。口径 ${d.rim} mm、底径 ${d.base} mm、高さ ${d.height} mm`:'外寸（mm）'}>
    {reference&&<g className="cup-outline" fill="var(--fc-surface-card)" stroke="currentColor" strokeWidth="2">
      <path d={`M${200-rim+lip} ${top+lip}H${200+rim-lip}L${200+base} ${bottom}H${200-base}Z`}/>
      <rect x={200-rim} y={top} width={rim*2} height={2*lip} rx={lip}/>
      <path d={`M${200-base} ${bottom-inset}h${base*2}`} strokeDasharray="4 3"/>
    </g>}
    <g stroke="currentColor" fill="none" strokeWidth="1">
      <path d={`M${200-rim} ${top}v-14m0 5h${rim*2}m0 -5v14`}/>
      <path d={`M${200-base} ${bottom}v14m0 -5h${base*2}m0 5v-14`}/>
      <path d={`M${right-6} ${top}h12m-6 0v${bottom-top}m-6 0h12`}/>
    </g>
    <g fill="currentColor" textAnchor="middle" fontSize={reference?22:17} fontWeight="600">
      <text x={200} y={top-17}>{d.rim} mm</text>
      <text x={200} y={bottom+30}>{d.base} mm</text>
      <text transform={`translate(${right+22},200) rotate(-90)`}>{d.height} mm</text>
    </g>
  </svg>
}

export function CupReference({dimensions:d}:{dimensions:CupDimensions}) {
  return <figure className="cup-studio cup-reference">
    <figcaption role="status">3Dを表示できません。2D参考図です。</figcaption>
    <div className="cup-stage">
      <div className="cup-surface">
        <Ruler dimensions={d} span={1.4*Math.max(d.height,d.rim)} reference/>
      </div>
    </div>
    <p>形状・寸法のみ。画像や印刷色は反映しません。</p>
  </figure>
}

// Access to a drawing surface can fail before a context is created, or later
// while allocating pixels. Neither is evidence that the selected item changed.
export function paintSurface(canvas:{getContext(type:'2d'):CanvasRenderingContext2D|null}|null,draw:(ctx:CanvasRenderingContext2D)=>void) {
  try {
    const ctx=canvas?.getContext('2d')
    if (!ctx) return false
    draw(ctx)
    return !ctx.isContextLost?.()
  } catch { return false }
}

function openStudio(mesh:ReturnType<typeof cupMesh>,onLost:()=>void) {
  try {return createStudio(mesh,onLost)}
  catch {return null}
}

// An adopted product has no sample artwork. Keep its full 3D mesh and
// coating, with no ink until the customer selects a local image.
const unprinted:PrintMask={width:1,height:1,alpha:new Uint8ClampedArray(1)}

export function CupPreview({dimensions,ink,print,mark,unavailable,blank=false}:{
  blank?:boolean
  mark?:HTMLImageElement|null
  dimensions:CupDimensions;ink:Colour;print:PrintMask|null;unavailable:()=>void
}) {
  const mesh=useMemo(()=>cupMesh(dimensions),[dimensions])
  const canvas=useRef<HTMLCanvasElement>(null)
  const sample=useRef<PrintMask|null>(null)
  const drag=useRef<{id:number;x:number;y:number;start:Pose}|null>(null)
  const [pose,setPose]=useState(front)
  const [finish,setFinish]=useState<Finish>('matte')
  const [dragging,setDragging]=useState(false)
  const [ruler,setRuler]=useState(false)
  const hint=useId()
  const light=useRef<Studio|null>(null)
  const basic=useRef<{image:ImageData;depth:Float32Array}|null>(null)
  const expand=useRef<HTMLButtonElement>(null)
  const closed=useRef(false)
  const anim=useRef(0)
  const [simple,setSimple]=useState(false)
  const [expanded,setExpanded]=useState(false)
  const [magnify,setMagnify]=useState(false)
  const [dim,setDim]=useState(false)
  const [spin,setSpin]=useState<'idle'|'playing'|'hidden'>('idle')
  const spinning=spin==='playing'
  // Hold the last frame at its current size until the still view is visible.
  const moving=dragging||spin!=='idle'
  const size=simple?(moving?420:expanded?1104:920):(moving?(expanded?912:640):expanded?1700:1104)
  useLayoutEffect(()=>{sample.current=null},[mesh,mark])
  useLayoutEffect(()=>{
    light.current=openStudio(mesh,()=>setSimple(true))
    return ()=>{
      cancelAnimationFrame(anim.current)
      light.current?.dispose()
      light.current=null
      basic.current=null
    }
  },[mesh])
  useLayoutEffect(()=>{
    if(!expanded&&closed.current){
      closed.current=false
      expand.current?.focus({preventScroll:true})
    }
  },[expanded])
  useLayoutEffect(()=>{
    if(spin==='idle')return
    let observer:MutationObserver|undefined
    const visibility=()=>{
      observer?.disconnect()
      const parent=canvas.current?.closest('[hidden]')
      if(spin==='playing'){
        if(document.hidden||parent){
          cancelAnimationFrame(anim.current)
          setSpin('hidden')
        }
      }else if(parent){
        // Only the ancestor hiding this interrupted turn needs a wake-up.
        observer??=new MutationObserver(visibility)
        observer.observe(parent,{attributes:true,attributeFilter:['hidden']})
      }else if(!document.hidden)setSpin('idle')
    }
    visibility()
    document.addEventListener('visibilitychange',visibility)
    return ()=>{
      observer?.disconnect()
      document.removeEventListener('visibilitychange',visibility)
    }
  },[spin])
  useLayoutEffect(()=>{
    const target=canvas.current
    if(spin==='hidden'||spin==='playing'&&(document.hidden||target?.closest('[hidden]')))return
    const painted=paintSurface(target,ctx=>{
      if (!blank&&!print&&!sample.current) sample.current=samplePrint(mark,mesh.dimensions)
      const mask=print??(blank?unprinted:sample.current)
      if(light.current&&mask){
        try {
          light.current.draw(ctx,pose,mask,inks[ink].rgb,finish,ruler,magnify,dim&&expanded&&!ruler)
          if(simple){basic.current=null;setSimple(false)}
          return
        } catch {
          light.current.dispose()
          light.current=null
        }
      }
      setSimple(true)
      setMagnify(false)
      setDim(false)
      if(basic.current?.image.width!==size){
        basic.current={image:ctx.createImageData(size,size),depth:new Float32Array(size*size)}
      }
      const {image,depth}=basic.current
      renderCup(mesh,pose,size,mask,inks[ink].rgb,image.data,depth,finish)
      ctx.putImageData(image,0,0)
    })
    if (!painted) {unavailable();return}
    target?.addEventListener('contextlost',unavailable)
    return ()=>target?.removeEventListener('contextlost',unavailable)
  },[mesh,pose,ink,print,mark,blank,size,finish,unavailable,expanded,magnify,ruler,simple,dim,spin])
  function stop(){
    cancelAnimationFrame(anim.current)
    setSpin('idle')
  }
  function enlarge(){
    stop()
    // Retry only on explicit enlargement. Rotation and redraws stay in basic mode.
    if(simple&&!light.current)light.current=openStudio(mesh,()=>setSimple(true))
    setExpanded(true)
  }
  function rotateOnce(){
    if(spinning){stop();return}
    const start=performance.now(),initial=pose
    setRuler(false)
    setSpin('playing')
    let last=start
    const step=(time:number)=>{
      if(document.hidden||canvas.current?.closest('[hidden]')){setSpin('hidden');return}
      const t=Math.min(1,Math.max(0,(time-start)/5400))
      if(t>=1){setPose(initial);setSpin('idle');return}
      if(time-last>=(light.current?15:40)){
        last=time
        const ease=t-Math.sin(2*Math.PI*t)*.1
        setPose(rotate(initial,360*ease,6*Math.sin(t*2*Math.PI)))
      }
      anim.current=requestAnimationFrame(step)
    }
    anim.current=requestAnimationFrame(step)
  }
  function close(){
    stop()
    drag.current=null
    setDragging(false)
    setMagnify(false)
    setDim(false)
    closed.current=true
    setExpanded(false)
  }
  function turn(dx:number,dy:number) {
    stop()
    setRuler(false)
    setPose(current=>rotate(current,dx,dy))
  }
  function byKey(event:KeyboardEvent<HTMLCanvasElement>) {
    switch(event.key) {
      case 'ArrowRight': turn(15,0); break
      case 'ArrowLeft': turn(-15,0); break
      case 'ArrowUp': turn(0,15); break
      case 'ArrowDown': turn(0,-15); break
      case 'Home':stop();setMagnify(false);setPose(front);setRuler(false);break
      case 'End':stop();setPose({yaw:359,tilt:pose.tilt});setRuler(false);break
      default:return
    }
    event.preventDefault()
  }
  const yaw=Math.round(pose.yaw)%360
  const viewer=<figure className="cup-studio" data-studio={simple?'basic':'paper'} data-detail={magnify} data-dim={dim&&expanded&&!ruler&&!simple}>

    <figcaption>
      <span className="cup-sample"><Rotate3D size={17} aria-hidden/>{print?'選択中の画像':blank?'無地':'サンプル柄'}</span>
      {expanded&&!simple&&<label className="cup-finish cup-light">照明
        <select value={dim&&!ruler?'evening':'day'} disabled={ruler}
          onChange={e=>setDim(e.currentTarget.value==='evening')}>
          <option value="day">明るい場所</option><option value="evening">暗い場所</option>
        </select>
      </label>}
      <label className="cup-finish">質感の比較
        <select value={finish} onChange={e=>setFinish(e.currentTarget.value as Finish)}>
          {(Object.keys(finishes) as Finish[]).map(f=><option key={f} value={f}>{finishes[f]}</option>)}
        </select>
      </label>
      {!expanded&&<button type="button" className="cup-open" aria-label="大きく見る" ref={expand}
        onClick={enlarge}><Expand size={17} aria-hidden/>拡大</button>}
    </figcaption>
    {simple&&<p className="cup-basic" role="status">高精細表示を利用できないため、簡易3Dで表示中です。</p>}
    <div className="cup-stage">
      <div className="cup-surface">
        <canvas ref={canvas} width={size} height={size} tabIndex={0} role="slider" aria-label="紙カップの3D回転"
          aria-describedby={hint} aria-valuemin={0} aria-valuemax={359} aria-valuenow={yaw}
          aria-valuetext={`横 ${yaw} 度、傾き ${Math.round(pose.tilt)} 度`}
          onKeyDown={byKey} onPointerDown={e=>{
            if (e.button!==0||drag.current) return
            stop()
            e.currentTarget.setPointerCapture(e.pointerId)
            drag.current={id:e.pointerId,x:e.clientX,y:e.clientY,start:pose}
          }} onPointerMove={e=>{
            const last=drag.current
            if (!last||last.id!==e.pointerId) return
            const speed=300/e.currentTarget.clientWidth
            setDragging(true)
            setRuler(false)
            setPose(rotate(last.start,(e.clientX-last.x)*speed,(e.clientY-last.y)*speed))
          }} onLostPointerCapture={e=>{
            if (drag.current?.id!==e.pointerId) return
            drag.current=null
            setDragging(false)
          }} />
        {ruler&&<Ruler dimensions={dimensions} span={mesh.span}/>}
      </div>
      <span className="cup-sr" id={hint}>左右キーで回転、上下キーで傾けます。Homeキーで正面に戻ります。</span>
      <span aria-live="polite" className="cup-note">{finish==='matte'?'ドラッグで回転':finishes[finish]+'は表示のみ。見積は単色です。'}</span>
    </div>
    <div className="cup-views">
      <div className="cup-play">
        <button type="button" onClick={rotateOnce} aria-label={spinning?'回転を止める':'一周回す'}>
          {spinning?<Pause size={17} aria-hidden/>:<Orbit size={17} aria-hidden/>}{spinning?'停止':'360°'}
        </button>
        {expanded&&!simple&&<button type="button" onClick={()=>{stop();setRuler(false);setMagnify(!magnify)}} aria-pressed={magnify}>
          {magnify?<ZoomOut size={17} aria-hidden/>:<ZoomIn size={17} aria-hidden/>}{magnify?'全体を見る':'質感を見る'}
        </button>}
      </div>
      <div className="cup-tools" role="group" aria-label="見る角度">
      <button type="button" aria-label="左に回す" onClick={()=>turn(-30,0)}><RotateCcw size={17}/></button>
      {angles.map(({label,pose:angle})=><button type="button" key={label}
        aria-pressed={label==='寸法'?ruler:!ruler&&pose.yaw===angle.yaw&&pose.tilt===angle.tilt}
        onClick={()=>{stop();setMagnify(false);setRuler(label==='寸法');setPose(angle)}}>{label}</button>)}
      <button type="button" aria-label="右に回す" onClick={()=>turn(30,0)}><RotateCw size={17}/></button>
    </div>
    </div>
  </figure>
  return expanded?<WorkDialog title="立体見本" close={close}>{viewer}</WorkDialog>:viewer
}

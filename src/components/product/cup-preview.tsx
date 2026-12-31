'use client'

import React, { useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { Rotate3D, RotateCcw, RotateCw } from 'lucide-react'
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

export function CupPreview({dimensions,ink,print,unavailable}:{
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
  const size=dragging?428:920
  useLayoutEffect(()=>{
    const target=canvas.current
    const painted=paintSurface(target,ctx=>{
      if (!print&&!sample.current) sample.current=samplePrint()
      const image=ctx.createImageData(size,size)
      renderCup(mesh,pose,size,print??sample.current,inks[ink].rgb,image.data,new Float32Array(size*size),finish)
      ctx.putImageData(image,0,0)
    })
    if (!painted) {unavailable();return}
    target?.addEventListener('contextlost',unavailable)
    return ()=>target?.removeEventListener('contextlost',unavailable)
  },[mesh,pose,ink,print,size,finish,unavailable])
  function turn(dx:number,dy:number) {
    setRuler(false)
    setPose(current=>rotate(current,dx,dy))
  }
  function byKey(event:KeyboardEvent<HTMLCanvasElement>) {
    switch(event.key) {
      case 'ArrowRight': turn(15,0); break
      case 'ArrowLeft': turn(-15,0); break
      case 'ArrowUp': turn(0,15); break
      case 'ArrowDown': turn(0,-15); break
      case 'Home':setPose(front);setRuler(false);break
      case 'End':setPose({yaw:359,tilt:pose.tilt});setRuler(false);break
      default:return
    }
    event.preventDefault()
  }
  const yaw=Math.round(pose.yaw)%360
  return <figure className="cup-studio">
    <figcaption>
      <Rotate3D size={17} aria-hidden/>{print?'選択中の画像':'サンプル柄'}
      <label className="cup-finish">質感の比較
        <select value={finish} onChange={e=>setFinish(e.currentTarget.value as Finish)}>
          {(Object.keys(finishes) as Finish[]).map(f=><option key={f} value={f}>{finishes[f]}</option>)}
        </select>
      </label>
    </figcaption>
    <div className="cup-stage">
      <div className="cup-surface" data-ground={Math.abs(pose.tilt)<42&&!ruler}>
        <canvas ref={canvas} width={size} height={size} tabIndex={0} role="slider" aria-label="紙カップの3D回転"
          aria-describedby={hint} aria-valuemin={0} aria-valuemax={359} aria-valuenow={yaw}
          aria-valuetext={`横 ${yaw} 度、傾き ${Math.round(pose.tilt)} 度`}
          onKeyDown={byKey} onPointerDown={e=>{
            if (e.button!==0||drag.current) return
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
    <div className="cup-tools" role="group" aria-label="見る角度">
      <button type="button" aria-label="左に回す" onClick={()=>turn(-30,0)}><RotateCcw size={17}/></button>
      {angles.map(({label,pose:angle})=><button type="button" key={label}
        aria-pressed={label==='寸法'?ruler:!ruler&&pose.yaw===angle.yaw&&pose.tilt===angle.tilt}
        onClick={()=>{setRuler(label==='寸法');setPose(angle)}}>{label}</button>)}
      <button type="button" aria-label="右に回す" onClick={()=>turn(30,0)}><RotateCw size={17}/></button>
    </div>
  </figure>
}

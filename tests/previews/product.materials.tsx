import { Suspense, use, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'
import { Orbit, Pause, RotateCcw, Sun, ZoomIn, ZoomOut } from 'lucide-react'
import { createPair, sampleAngle } from '../../src/lib/product/pouch-studio'
import { rotate, type Pose } from '../../src/lib/product/geometry'
import { sampleLogo } from './product.logo.mjs'
import '../../src/components/product/materials.css'

type Studio=ReturnType<typeof createPair>
type Drag={id:number;x:number;y:number;start:Pose}
type Motion='idle'|'turn'|'sample'
type Visit={back:()=>void}

function Pouches({back}:Visit){
  const mark=use(sampleLogo)
  const guide=useId()
  const first=useRef<HTMLCanvasElement>(null),second=useRef<HTMLCanvasElement>(null)
  const active=useRef<Studio|null>(null)
  const grip=useRef<Drag|null>(null)
  const [lost,setLost]=useState(false)
  const [pose,setPose]=useState(sampleAngle)
  const [light,setLight]=useState(0)
  const [neutral,setNeutral]=useState(false)
  const [zoom,setZoom]=useState(false)
  const [moving,setMoving]=useState(false)
  const [motion,setMotion]=useState<Motion>('idle')
  const [sweeping,setSweeping]=useState(false)
  const frame=useRef(0)
  const touched=useRef(false)
  const busy=moving||motion!=='idle'||sweeping
  const size=busy?640:zoom?1376:1120
  useLayoutEffect(()=>{
    const a=first.current,b=second.current
    if(!mark||!a||!b||lost)return
    const fail=()=>setLost(true)
    a.addEventListener('contextlost',fail)
    b.addEventListener('contextlost',fail)
    try{active.current=createPair(mark,fail)}catch{fail()}
    const pause=()=>{
      if(document.hidden){
        cancelAnimationFrame(frame.current)
        grip.current=null
        setMoving(false)
        setSweeping(false)
        setMotion('idle')
      }
    }
    document.addEventListener('visibilitychange',pause)
    return ()=>{
      cancelAnimationFrame(frame.current)
      document.removeEventListener('visibilitychange',pause)
      a.removeEventListener('contextlost',fail)
      b.removeEventListener('contextlost',fail)
      active.current?.dispose()
      active.current=null
    }
  },[lost,mark])
  useLayoutEffect(()=>{
    if(!active.current||lost)return
    try{
      const a=first.current?.getContext('2d'),b=second.current?.getContext('2d')
      if(!a||!b)throw Error('比較表示を用意できません。')
      active.current.draw(a,b,pose,light,neutral,zoom)
    }catch{setLost(true)}
  },[pose,light,neutral,zoom,size,lost])

  function stop(){
    touched.current=true
    cancelAnimationFrame(frame.current)
    setMotion('idle')
  }
  function reset(){
    stop()
    grip.current=null
    setMoving(false)
    setSweeping(false)
    setPose(sampleAngle)
    setZoom(false)
    setLight(0)
    setNeutral(false)
  }
  function play(mode:'turn'|'sample'){
    if(document.hidden||grip.current)return
    stop()
    if(motion!=='idle')return
    const initial=pose,start=performance.now(),turn=mode==='turn'
    let last=start
    setMotion(mode)
    const step=(now:number)=>{
      if(document.hidden){setMotion('idle');return}
      const t=Math.min(1,Math.max(0,(now-start)/(turn?7200:2800)))
      if(t===1){setPose(initial);setMotion('idle');return}
      if(now-last>=15){
        last=now
        const a=t*Math.PI*2
        const dx=turn?360*(t-Math.sin(a)*.097):19*(Math.cos(a)-1)
        setPose(rotate(initial,dx,(turn?8:4)*Math.sin(a)))
      }
      frame.current=requestAnimationFrame(step)
    }
    frame.current=requestAnimationFrame(step)
  }
  function key(e:KeyboardEvent<HTMLCanvasElement>){
    const turns:Record<string,[number,number]>={
      ArrowLeft:[-15,0],ArrowRight:[15,0],ArrowUp:[0,15],ArrowDown:[0,-15],
    }
    if(e.key==='Home'){stop();setPose(sampleAngle)}
    else if(e.key==='End'){stop();setPose({yaw:359,tilt:pose.tilt})}
    else if(Object.hasOwn(turns,e.key)){stop();setPose(rotate(pose,...turns[e.key]))}
    else return
    e.preventDefault()
  }
  if(lost||!mark)return <section className="material-room">
    <h1>スタンドパウチ</h1>
    <p role="status">この環境では2つの素材を立体表示できません。見積や入稿内容に変更はありません。</p>
    <button type="button" onClick={back}>紙カップに戻る</button>
  </section>
  const yaw=Math.round(pose.yaw)%360
  return <section className="material-room" aria-labelledby={guide+'-heading'} data-same={neutral}>
    <header>
      <h1 id={guide+'-heading'}>スタンドパウチ</h1>
      <label><input type="checkbox" checked={neutral} onChange={e=>{stop();setNeutral(e.target.checked)}}/>同系色で比較</label>
    </header>
    <div className="material-tools">
      <button type="button" onClick={()=>play('turn')} aria-label={motion==='idle'?'2つを一周回す':'回転を止める'}
        className="material-turn">{motion==='idle'?<><Orbit size={18} aria-hidden/>360°</>:<><Pause size={18} aria-hidden/>停止</>}</button>
      <label>
        <Sun size={16} aria-hidden/><span>光の向き</span>
        <input type="range" min="-80" max="80" value={light} aria-label="光の向き"
          aria-valuetext={light===0?'正面':(light<0?'左':'右')+Math.abs(light)+'度'}
          onPointerDown={()=>{stop();setSweeping(true)}} onLostPointerCapture={()=>setSweeping(false)}
          onPointerUp={()=>setSweeping(false)} onPointerCancel={()=>setSweeping(false)}
          onBlur={()=>setSweeping(false)} onChange={e=>{stop();setLight(Number(e.target.value))}}/>
      </label>
      <button type="button" onClick={()=>{stop();setZoom(!zoom)}} aria-label={zoom?'全体を見る':'質感を拡大'}
        aria-pressed={zoom}>{zoom?<ZoomOut size={18} aria-hidden/>:<ZoomIn size={18} aria-hidden/>}<span>{zoom?'全体':'拡大'}</span></button>
      <button type="button" onClick={reset} aria-label="最初の状態に戻す"><RotateCcw size={17} aria-hidden/><span>リセット</span></button>
    </div>
    <div className="material-pair">
      {(['アルミ蒸着','マットフィルム'] as const).map((label,i)=><figure key={label}>
        <canvas width={size} height={size} ref={i?second:first} role="slider" tabIndex={0} onKeyDown={key}
          aria-label={label+'のパウチを回す'} aria-valuemin={0} aria-valuemax={359} aria-valuenow={yaw}
          aria-valuetext={`横 ${yaw} 度、傾き ${Math.round(pose.tilt)} 度`} aria-describedby={guide}
          onPointerEnter={e=>{
            if(e.pointerType==='mouse'&&!touched.current&&!e.buttons&&matchMedia('(hover:hover) and (prefers-reduced-motion:no-preference)').matches)play('sample')
          }}
          onPointerDown={e=>{
            if(e.button!==0||grip.current)return
            stop()
            e.currentTarget.setPointerCapture(e.pointerId)
            grip.current={id:e.pointerId,x:e.clientX,y:e.clientY,start:pose}
          }}
          onPointerMove={e=>{
            const from=grip.current
            if(!from||from.id!==e.pointerId)return
            setMoving(true)
            const angle=330/e.currentTarget.clientWidth
            setPose(rotate(from.start,(e.clientX-from.x)*angle,(e.clientY-from.y)*angle))
          }}
          onLostPointerCapture={e=>{
            if(e.pointerId!==grip.current?.id)return
            grip.current=null
            setMoving(false)
          }}/>
        <figcaption>{label}<span>{i?(neutral?'ライトグレー':'スモークブルー'):'シルバー'}</span></figcaption>
      </figure>)}
    </div>
    <p id={guide}>ドラッグか矢印キーで同時に回転。色と加工は比較用の見本です。</p>
    <button type="button" className="material-back" onClick={back}>紙カップに戻る</button>
  </section>
}

export function MaterialStudy(props:Visit){
  return <Suspense fallback={<p role="status">素材を準備中です。</p>}><Pouches {...props}/></Suspense>
}

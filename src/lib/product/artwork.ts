import { artworkFormat, artworkId, MAX_ARTWORK_BYTES } from '../process/artwork'
import { sameProduct, type DesignRef, type Product } from '../contracts/catalog'
import type { ClientScope } from '../contracts/work'
import type { Ink, PrintMask } from './geometry'
import type { CupDimensions } from './catalog'
import { wallProfile, type Artwork } from './placement'

export const inks = {
  indigo:{label:'藍色',rgb:[41,62,159]},
  green:{label:'深緑',rgb:[13,101,80]},
  berry:{label:'赤紫',rgb:[154,47,88]},
  carbon:{label:'墨色',rgb:[41,41,41]},
} as const satisfies Record<string,{label:string;rgb:Ink}>
export type Colour=keyof typeof inks
export type Draft = Readonly<{
  actorId:string; ink:Colour; ref:DesignRef; declared:boolean; edition:number; quoteOnly?:true
}>

// Browser-local exercise IDs are references only. Replacing an image, changing
// ink or restoring an earlier image makes a fresh, unconfirmed revision.
function newId() {
  const bytes=crypto.getRandomValues(new Uint8Array(16))
  bytes[6]=(bytes[6]&15)|64
  bytes[8]=(bytes[8]&63)|128
  const hex=Array.from(bytes,n=>n.toString(16).padStart(2,'0')).join('')
  return [hex.slice(0,8),hex.slice(8,12),hex.slice(12,16),hex.slice(16,20),hex.slice(20)].join('-')
}
type Origin='synthetic'|'approved'
function reviseDraft(origin:Origin,scope:ClientScope,product:Product,ink:Colour,previous?:Draft):Draft {
  if (scope.role!=='client'||!artworkId.test(scope.actorId)||!artworkId.test(scope.clientId)||
      !product.sku.trim()||!artworkId.test(product.specRevision)||product.basis.kind!==origin||
      !(Object.hasOwn(inks,ink))||(previous && (!!previous.quoteOnly!==(origin==='approved')||!sameProduct(previous.ref,product)||
        previous.ref.clientId!==scope.clientId||previous.actorId!==scope.actorId))) {
    throw Error('取引先と規格の版を確認してから、画像を選び直してください。')
  }
  return {...(origin==='approved'?{quoteOnly:true as const}:{}),actorId:scope.actorId,ink,declared:false,edition:(previous?.edition??0)+1,ref:{
    clientId:scope.clientId,sku:product.sku,specRevision:product.specRevision,id:previous?.ref.id??newId(),
    revision:newId(),rights:'pending',
  }}
}
function quoteDraft(origin:Origin,scope:ClientScope,product:Product,ink:Colour,draft:Draft,latest:string):DesignRef {
  const ref=draft.ref
  if (scope.role!=='client'||!artworkId.test(scope.actorId)||!artworkId.test(scope.clientId)||
      scope.actorId!==draft.actorId||scope.clientId!==ref.clientId||!sameProduct(ref,product)||
      product.basis.kind!==origin||!!draft.quoteOnly!==(origin==='approved')||!artworkId.test(ref.id)||!artworkId.test(ref.revision)||
      ref.rights!=='pending'||!draft.declared||ref.revision!==latest||!Object.hasOwn(inks,ink)||ink!==draft.ink)
    throw Error('画像の版・使用権と選択中の規格を確認してください。')
  return {sku:ref.sku,specRevision:ref.specRevision,clientId:ref.clientId,id:ref.id,revision:ref.revision,rights:'pending'}
}

export const revise=reviseDraft.bind(null,'synthetic')
export const designForQuote=quoteDraft.bind(null,'synthetic')
// The preview permission covers the product only. The customer's artwork
// always starts unreviewed, even if the product drawing has been authorized.
export const quoteArtwork={
  revise:reviseDraft.bind(null,'approved'),designForQuote:quoteDraft.bind(null,'approved'),
}

const formatError='PNGまたはJPEGの画像を選んでください。拡張子とファイルの内容もご確認ください。'
const dimensionsError='画像の縦横を確認してください。各辺8,192px以内、合計1,600万画素までです。'
function dimensions(width:number,height:number) {
  if (width<1||height<1||width>8192||height>8192||width*height>16_000_000) throw Error(dimensionsError)
  return {width,height}
}
// Check sizes before invoking a decoder. The browser must also be able to
// decode the complete file. The file name alone never grants eligibility.
export function imageHeader(bytes:Uint8Array,type:string,name:string) {
  if (bytes.byteLength>MAX_ARTWORK_BYTES) throw Error('4MB以下の画像を選んでください。')
  const format=artworkFormat(bytes,type)
  const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength)
  if (format==='png'&&/\.png$/i.test(name)&&bytes.length>=45&&view.getUint32(8)===13&&view.getUint32(12)===0x49484452) {
    const size=dimensions(view.getUint32(16),view.getUint32(20))
    for(let i=8;i+12<=bytes.length;) {
      const block=view.getUint32(i), tag=view.getUint32(i+4)
      if (tag===0x6163544c) throw Error('アニメーション画像は使えません。静止画のPNGまたはJPEGを選んでください。')
      if (i+12+block>bytes.length) throw Error(formatError)
      if (tag===0x49454e44 && i+12===bytes.length) return size
      i+=12+block
    }
  }
  if (format==='jpg'&&/\.jpe?g$/i.test(name)) {
    for (let i=2;i+4<bytes.length&&bytes[i]===255;) {
      while(i<bytes.length&&bytes[i]===255)i++
      if (i+3>=bytes.length) break
      const marker=bytes[i++],length=view.getUint16(i)
      if (length<2||length+i>bytes.length||marker===0xda) break
      if (marker>=0xc0&&marker<=0xc2&&length>=8) return dimensions(view.getUint16(i+5),view.getUint16(i+3))
      i+=length
    }
  }
  throw Error(formatError)
}

const width=1536,height=720
function imageSurface(w=width,h=height) {
  const canvas=document.createElement('canvas')
  canvas.width=w
  canvas.height=h
  const ctx=canvas.getContext('2d',{willReadFrequently:true})
  if (!ctx) throw Error('この端末では画像を読み込めません。')
  return ctx
}
function inkCoverage(ctx:CanvasRenderingContext2D):PrintMask {
  const {width,height}=ctx.canvas
  const rgba=ctx.getImageData(0,0,width,height).data,alpha=new Uint8ClampedArray(width*height)
  let visible=false
  for(let i=0;i<alpha.length;i++) {
    const n=i*4
    alpha[i]=rgba[n+3]*(1-(.2126*rgba[n]+.7152*rgba[n+1]+.0722*rgba[n+2])/255)
    if(alpha[i]>10)visible=true
  }
  if (!visible) throw Error('印刷する部分が見えません。白や透明以外の色がある画像を選んでください。')
  return {width,height,alpha}
}

export async function localProof(file:File):Promise<Artwork> {
  if (file.size>MAX_ARTWORK_BYTES) throw Error('4MB以下の画像を選んでください。')
  if (!['image/jpeg','image/png'].includes(file.type)) throw Error(formatError)
  const size=imageHeader(new Uint8Array(await file.arrayBuffer()),file.type,file.name)
  const bitmap=await createImageBitmap(file).catch(()=>{throw Error('画像を開けませんでした。別のPNGまたはJPEGを選んでください。')})
  try {
    const {width:w,height:h}=bitmap
    // JPEG orientation may swap width and height, never alter the pixel count or aspect.
    if (!(w===size.width&&h===size.height||w===size.height&&h===size.width)) throw Error(dimensionsError)
    const scale=Math.min(1,1024/Math.max(w,h))
    const ctx=imageSurface(Math.max(1,Math.round(w*scale)),Math.max(1,Math.round(h*scale)))
    ctx.imageSmoothingQuality='high'
    ctx.drawImage(bitmap,0,0,ctx.canvas.width,ctx.canvas.height)
    return {...inkCoverage(ctx),originalWidth:w,originalHeight:h}
  } finally { bitmap.close() }
}

// Printed test sheet only. The flat design uses the existing BAO mark at
// its native aspect ratio. Project both faces onto the unfolded cone. With
// customer art the entire sheet, including the reverse, is discarded.
export function samplePrint(mark:HTMLImageElement|null|undefined,d:CupDimensions):PrintMask {
  if(!mark?.naturalWidth||!mark.naturalHeight)throw Error('サンプル柄を読み取れません。')
  const {shoulder,slant,sine}=wallProfile(d)
  const density=13
  const w=width*2,h=height*2
  const panel=Math.ceil(shoulder*2.6*density)
  const ctx=imageSurface(panel*2,Math.ceil(slant*density))
  const scale=shoulder*1.99/mark.naturalWidth
  ctx.translate(panel/2,0)
  ctx.scale(density,density)
  ctx.imageSmoothingQuality='high'
  ctx.drawImage(mark,-mark.naturalWidth*scale/2,slant*.34-mark.naturalHeight*scale/2,
    mark.naturalWidth*scale,mark.naturalHeight*scale)
  ctx.textAlign='center'
  ctx.textBaseline='middle'
  ctx.fillStyle='#000'
  ctx.font='500 2.45px Arial, sans-serif'
  ctx.fillText('P A P E R    S E R I E S',0,slant*.739)
  ctx.font='3.15px Arial, sans-serif'
  ctx.fillText('350 mL',0,slant*.794)

  // A fine-line folded paper rosette on the reverse makes small highlights
  // and loss of ink legible during rotation. No production or quality seal.
  ctx.translate(panel/density,0)
  ctx.save()
  ctx.translate(0,slant*.41)
  ctx.lineWidth=.36
  for(let i=0;i<30;i++){
    ctx.rotate(Math.PI/15)
    ctx.beginPath()
    ctx.ellipse(0,-13.4,4.6,11.6,.33,0,Math.PI*2)
    ctx.stroke()
  }
  ctx.restore()
  ctx.drawImage(mark,-mark.naturalWidth*scale*.16,slant*.73,mark.naturalWidth*scale*.32,mark.naturalHeight*scale*.32)
  const source=ctx.getImageData(0,0,ctx.canvas.width,ctx.canvas.height)
  const alpha=new Uint8ClampedArray(w*h)
  let visible=false
  for(let x=0;x<w;x++){
    const turn=(x+.5)/w-.5,back=Math.abs(turn)>.25
    const angle=(turn-(back?Math.sign(turn)*.5:0))*2*Math.PI*sine
    const sx=Math.sin(angle)/sine,sy=2*Math.sin(angle/2)**2/sine
    for(let y=0;y<h;y++){
      const drop=slant*(y+.5)/h, r=shoulder-drop*sine
      // Sample between pixel centres. A nearest-neighbour read here would
      // bake jagged diagonals into the mask before the GPU sees the paper.
      const fx=panel*.5+density*r*sx-.5,fy=density*(drop+r*sy)-.5
      const a=Math.floor(fx),b=Math.floor(fy)
      if(a<0||a+1>=panel||b<0||b+1>=source.height)continue
      const i=4*(b*source.width+a+(back?panel:0))+3,j=i+4*source.width
      const dx=fx-a,dy=fy-b,p=source.data
      const v=(p[i]*(1-dx)+p[i+4]*dx)*(1-dy)+(p[j]*(1-dx)+p[j+4]*dx)*dy
      alpha[y*w+x]=v
      if(alpha[y*w+x])visible=true
    }
  }
  if(!visible)throw Error('サンプル柄を表示できません。')
  return {width:w,height:h,alpha,knockout:true}
}

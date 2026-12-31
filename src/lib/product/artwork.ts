import { artworkFormat, artworkId, MAX_ARTWORK_BYTES } from '../process/artwork'
import { sameProduct, type DesignRef, type Product } from '../contracts/catalog'
import type { ClientScope } from '../contracts/work'
import type { Ink, PrintMask } from './geometry'
import type { Artwork } from './placement'

export const inks = {
  indigo:{label:'藍色',rgb:[41,62,159]},
  green:{label:'深緑',rgb:[13,101,80]},
  berry:{label:'赤紫',rgb:[154,47,88]},
  carbon:{label:'墨色',rgb:[41,41,41]},
} as const satisfies Record<string,{label:string;rgb:Ink}>
export type Colour=keyof typeof inks
export type Draft = Readonly<{
  actorId:string; ink:Colour; ref:DesignRef; declared:boolean; edition:number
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
export function revise(scope:ClientScope,product:Product,ink:Colour,previous?:Draft):Draft {
  if (scope.role!=='client'||!artworkId.test(scope.actorId)||!artworkId.test(scope.clientId)||
      !product.sku.trim()||!artworkId.test(product.specRevision)||product.basis.kind!=='synthetic'||
      !(Object.hasOwn(inks,ink))||(previous && (!sameProduct(previous.ref,product)||
        previous.ref.clientId!==scope.clientId||previous.actorId!==scope.actorId))) {
    throw Error('取引先と規格の版を確認してから、画像を選び直してください。')
  }
  return {actorId:scope.actorId,ink,declared:false,edition:(previous?.edition??0)+1,ref:{
    clientId:scope.clientId,sku:product.sku,specRevision:product.specRevision,id:previous?.ref.id??newId(),
    revision:newId(),rights:'pending',
  }}
}
export function designForQuote(scope:ClientScope,product:Product,ink:Colour,draft:Draft,latest:string):DesignRef {
  const ref=draft.ref
  if (scope.role!=='client'||!artworkId.test(scope.actorId)||!artworkId.test(scope.clientId)||
      scope.actorId!==draft.actorId||scope.clientId!==ref.clientId||!sameProduct(ref,product)||
      product.basis.kind!=='synthetic'||!artworkId.test(ref.id)||!artworkId.test(ref.revision)||
      ref.rights!=='pending'||!draft.declared||ref.revision!==latest||!Object.hasOwn(inks,ink)||ink!==draft.ink)
    throw Error('画像の版・使用権と選択中の規格を確認してください。')
  return {sku:ref.sku,specRevision:ref.specRevision,clientId:ref.clientId,id:ref.id,revision:ref.revision,rights:'pending'}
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

// Original one-ink wrap. The light areas are unprinted paper. This illustration
// never becomes a customer DesignRef and is removed when an image is selected.
export function samplePrint():PrintMask {
  const ctx=imageSurface(width*2,height*2)
  ctx.scale(2,2)
  // Leave an unprinted collar under the rolled edge and a narrow bare foot.
  ctx.fillRect(0,19,width,height-49)
  ctx.globalCompositeOperation='destination-out'
  ctx.save()
  ctx.translate(width/2,height*.398)
  ctx.lineWidth=32
  ctx.lineCap='round'
  for(const x of [-1.46,0,1.46]){
    ctx.beginPath()
    for(let i=0;i<=144;i++){
      const angle=i*Math.PI/72
      ctx.lineTo(x*92+42*Math.cos(angle),42*Math.sin(angle))
    }
    ctx.stroke()
  }
  ctx.beginPath()
  ctx.moveTo(-1.46*92-42,0);ctx.lineTo(-1.46*92-42,-97)
  ctx.moveTo(42,-39);ctx.lineTo(42,41);ctx.stroke()
  ctx.restore()
  ctx.textAlign='center'
  ctx.font='bold 16px Arial, sans-serif'
  ctx.fillText('P A P E R   G O O D S',width/2,height*.549)
  // A rising line of waves extends past the front and meets itself at the lap.
  for(let i=0;i<12;i++) {
    ctx.lineWidth=2.2+i*.92
    ctx.beginPath()
    for(let x=-2;x<=width+2;x++) {
      const a=x/width*Math.PI*2
      const y=height*.662+i*14+Math.sin(a*3+i*.045)*26+Math.sin(a*5-.4)*12
      if(x===-2)ctx.moveTo(x,y)
      else ctx.lineTo(x,y)
    }
    ctx.stroke()
  }
  for(const centre of [0,width]) {
    ctx.save()
    ctx.translate(centre,height*.33)
    for(let i=0;i<24;i++) {
      ctx.rotate(Math.PI/12)
      ctx.fillRect(-4,34,8,i%2===0?61:45)
    }
    ctx.restore()
    ctx.font='bold 19px Arial, sans-serif'
    ctx.fillText('350 mL',centre,height*.532)
    ctx.font='bold 11px Arial, sans-serif'
    ctx.fillText('P A P E R   G O O D S',centre,height*.571)
  }
  return inkCoverage(ctx)
}

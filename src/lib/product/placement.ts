import type { CupDimensions } from './catalog'
import type { PrintMask } from './geometry'

export type Artwork=PrintMask & {originalWidth:number;originalHeight:number}
export type Placement=Readonly<{scale:number; downMm:number}>
export const centred:Placement={scale:100,downMm:0}

// Keep logo proportions in the flat pattern. On a frustum the pattern is a
// sector of an annulus. A rectangle in (longitude, height) would stretch a
// mark at the rim. Shared with the outside wall of the 3D mesh.
export function wallProfile(d:CupDimensions) {
  const foot=d.base/2, shoulder=d.rim/2-2*d.rollRadius+d.thickness
  const rise=d.height-d.rollRadius
  const slant=Math.hypot(rise,shoulder-foot)
  const sine=(shoulder-foot)/slant
  if (![foot,shoulder,rise,slant,sine].every(n=>Number.isFinite(n)&&n>0)||sine>=1)
    throw Error('カップの側面寸法を確認してください。')
  return {foot,shoulder,rise,slant,sine}
}
export function artworkLayout(d:CupDimensions,art:Pick<Artwork,'originalWidth'|'originalHeight'>,placement:Placement) {
  const {slant,foot,shoulder,sine}=wallProfile(d)
  const {originalWidth:w,originalHeight:h}=art
  const {scale,downMm}=placement
  if (![w,h].every(n=>Number.isSafeInteger(n)&&n>0&&n<=8192)||!Number.isInteger(scale)||scale<60||scale>120||
      !Number.isInteger(downMm)||Math.abs(downMm)>12) throw Error('画像サイズと配置を確認してください。')
  // Only a suggested preview envelope. No factory bleed or print tolerances
  // are implied by the 2 mm display margin.
  const mmPerPixel=Math.min(1.7*foot/w,.46*slant/h)*scale/100
  const widthMm=w*mmPerPixel,heightMm=h*mmPerPixel,centre=slant*.5+downMm
  const top=centre-heightMm/2,bottom=centre+heightMm/2
  const far=shoulder/sine-top,near=shoulder/sine-bottom
  const topEdge=top-(widthMm/2)**2/(Math.hypot(far,widthMm/2)+far)
  if (near<=0||topEdge<2*d.rollRadius+2||slant-bottom<2||
      Math.atan2(widthMm/2,near)>=Math.PI*sine)
    throw Error('画像が表示範囲を超えています。小さくするか、中央に戻してください。')
  return {widthMm,heightMm,top,ppi:Math.floor(25.4/mmPerPixel)}
}

export function wrapArtwork(d:CupDimensions,art:Artwork,placement:Placement):PrintMask {
  const {widthMm,heightMm,top}=artworkLayout(d,art,placement)
  const {slant,shoulder,sine}=wallProfile(d)
  const width=1536,height=720,alpha=new Uint8ClampedArray(width*height)
  const {width:sw,height:sh,alpha:pixels}=art
  if (!Number.isInteger(sw)||!Number.isInteger(sh)||sw<=0||sh<=0||sw*sh!==pixels.length)
    throw Error('画像を読み直してください。')
  let visible=false
  for(let col=0;col<width;col++){
    const angle=2*Math.PI*((col+.5)/width-.5)*sine
    const sx=Math.sin(angle)/sine,sy=2*Math.sin(angle/2)**2/sine
    for(let row=0;row<height;row++) {
      const length=slant*(row+.5)/height
      const radius=shoulder-length*sine
      const u=radius*sx/widthMm+.5,v=(length+radius*sy-top)/heightMm
      if (u<0||u>=1||v<0||v>=1) continue
      const x=Math.max(0,u*sw-.5),y=Math.max(0,v*sh-.5)
      const i=Math.floor(x),j=Math.floor(y),dx=x-i,dy=y-j
      const left=i+j*sw,right=Math.min(i+1,sw-1)+j*sw,stride=j+1<sh?sw:0
      const up=pixels[left]*(1-dx)+pixels[right]*dx
      const down=pixels[left+stride]*(1-dx)+pixels[right+stride]*dx
      const value=up*(1-dy)+down*dy
      if (value>10) visible=true
      alpha[col+width*row]=value
    }
  }
  if (!visible) throw Error('この大きさでは印刷部分を表示できません。画像とサイズを確認してください。')
  return {width,height,alpha}
}

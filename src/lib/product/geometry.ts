import type { CupDimensions } from './catalog'

export type Pose = Readonly<{yaw:number; tilt:number}>
export const front:Pose={yaw:0,tilt:17}
export function rotate(pose:Pose, dx:number, dy:number):Pose {
  return {yaw:((pose.yaw+dx)%360+360)%360,tilt:Math.max(-90,Math.min(90,pose.tilt+dy))}
}

// Each profile is revolved around the Y axis. All coordinates are millimetres,
// centred on the outside height. Texture coordinates belong to the paper,
// rather than to the camera. Closing the seam duplicates the last UV only.
type Ring={r:number;y:number;nr:number;ny:number;tone:number;v?:number}
type Vertex={x:number;y:number;z:number;nx:number;ny:number;nz:number;u:number;v:number;tone:number}
const turns=128
const tau=Math.PI*2
const rad=Math.PI/180
export function cupMesh(d:CupDimensions) {
  const {height,rim,base,thickness:t,rollRadius:bead,floorInset}=d
  if (![height,rim,base,t,bead,floorInset].every(n=>Number.isFinite(n)&&n>0)||
      rim-4*bead<=base||base<=4*t||height<=floorInset+3*bead||bead<=t||floorInset<=t)
    throw Error('立体見本の寸法が揃っていません。')
  const top=height/2, bottom=-top, foot=base/2, shoulder=rim/2-2*bead+t
  const slope=(shoulder-foot)/(height-bead)
  const vertices:Vertex[]=[], triangles:number[]=[]
  function surface(profile:Ring[]) {
    for (let n=0;n<profile.length;n++) {
      const ring=profile[n]
      const length=Math.hypot(ring.nr,ring.ny)
      for (let i=0;i<=turns;i++) {
        const angle=tau*(i/turns-.5), sx=Math.sin(angle),cz=Math.cos(angle)
        const k=vertices.length, a=k-turns-1
        vertices.push({x:sx*ring.r,y:ring.y,z:cz*ring.r,nx:sx*ring.nr/length,ny:ring.ny/length,nz:cz*ring.nr/length,
          u:i/turns,v:ring.v??-1,tone:ring.tone})
        if (n && i) triangles.push(a-1,a,k,k,a-1,k-1)
      }
    }
  }
  function roll(radius:number,y:number,halfWidth:number,halfHeight:number,shade:number) {
    surface(Array.from({length:33},(_,i)=>{
      const a=tau*i/32
      return {r:radius+Math.cos(a)*halfWidth,y:y+Math.sin(a)*halfHeight,nr:Math.cos(a)/halfWidth,
        ny:Math.sin(a)/halfHeight,tone:shade}
    }))
  }
  // Outside wall, with occlusion under the bead and near the foot.
  surface([[0,.9],[t*2,.98],[height-bead*3,1],[height-2*bead,.89],[height-bead,.64]]
    .sort((a,b)=>a[0]-b[0]).map(([h,tone])=>({
      r:foot+slope*h,y:bottom+h,nr:1,ny:-slope,tone,v:1-h/(height-bead),
    })))
  roll(rim/2-bead,top-bead,bead,bead,1)
  const innerAt=(y:number)=>foot+slope*y-t
  const inside=(h:number,tone:number)=>({r:innerAt(h),y:bottom+h,nr:-1,ny:slope,tone})
  // A hollow cup with a recessed floor. The inner wall, underside, base
  // annulus and the lower folded edge are separate from the printed shell.
  surface([inside(floorInset,.48),inside(floorInset+(height-2*bead-floorInset)*.65,.78),
    inside(height-bead*2,.88),inside(height-bead,.8)])
  surface([inside(0,.83),inside(floorInset-t,.54)])
  for (const ny of [1,-1]) {
    const h=floorInset-(ny<0?t:0)
    surface([0,.84,1].map(f=>({r:innerAt(h)*f,y:bottom+h,nr:0,ny,tone:ny===1?.87-.19*f:.94-.23*f})))
  }
  surface([foot-t,foot].map(r=>({r,y:bottom,nr:0,ny:-1,tone:.96})))
  roll(foot-t/2,bottom+t/2,t/2,t/2,.96)
  return { vertices,triangles,span:Math.hypot(height,rim)*1.025,dimensions:d }
}
export type CupMesh=ReturnType<typeof cupMesh>
export type PrintMask={width:number;height:number;alpha:Uint8ClampedArray}
export type Ink=readonly [number,number,number]

type Screen={x:number;y:number;z:number;u:number;v:number;light:number;facing:number}
export function project(mesh:CupMesh,pose:Pose,size:number):Screen[] {
  const ca=Math.cos(pose.yaw*rad),sa=Math.sin(pose.yaw*rad)
  const ct=Math.cos(pose.tilt*rad),st=Math.sin(pose.tilt*rad)
  const scale=size/mesh.span
  return mesh.vertices.map(p=>{
    const x=p.x*ca+p.z*sa,z=p.z*ca-p.x*sa
    const nx=p.nx*ca+p.nz*sa,nz=p.nz*ca-p.nx*sa
    const ny=p.ny*ct-nz*st, facing=nz*ct+p.ny*st
    const diffuse=Math.max(0,(-.59*nx+.49*ny+.63*facing)*.8+.2)
    const bounce=Math.max(0,nx*.92-facing*.25)
    const light=p.tone*(.735+.305*diffuse+.092*bounce)
    return {x:size/2+scale*x,y:size/2-scale*(p.y*ct-z*st),z:p.y*st+z*ct,u:p.u,v:p.v,light,facing}
  })
}

// Orthographic triangle rasterizer with a depth buffer and interpolated
// normals/UVs. It needs no GPU, asset server, dependency or WebGL extension.
export function renderCup(mesh:CupMesh,pose:Pose,size:number,mask:PrintMask|null,ink:Ink,
  rgba:Uint8ClampedArray,depth:Float32Array) {
  if (rgba.length!==size*size*4 || depth.length!==size*size) throw Error('見本の描画範囲を確認してください。')
  const points=project(mesh,pose,size),indices=mesh.triangles
  rgba.fill(0)
  depth.fill(-Infinity)
  for (let k=0;k<indices.length;k+=3) {
    const a=points[indices[k]], b=points[indices[k+1]], c=points[indices[k+2]]
    if (a.facing<0&&b.facing<0&&c.facing<0) continue
    const x1=b.x-a.x,x2=c.x-a.x,y1=b.y-a.y,y2=c.y-a.y
    const det=x1*y2-x2*y1
    if (Math.abs(det)<.00001) continue
    const xMin=Math.max(0,Math.ceil(Math.min(a.x,b.x,c.x)-.5))
    const xMax=Math.min(size-1,Math.floor(Math.max(a.x,b.x,c.x)-.5))
    const yMin=Math.max(0,Math.ceil(Math.min(a.y,b.y,c.y)-.5))
    const yMax=Math.min(size-1,Math.floor(Math.max(a.y,b.y,c.y)-.5))
    const dw=y2/det,dt=-y1/det
    const texture=mask && a.v>=0 ? mask : null
    for (let y=yMin;y<=yMax;y++) {
      const dy=y+.5-a.y
      let w=(xMin+.5-a.x)*dw-dy*x2/det
      let t=(xMin+.5-a.x)*dt+dy*x1/det
      for (let x=xMin;x<=xMax;x++,w+=dw,t+=dt) {
        if (w<-.000001||t<-.000001||t+w>1.000001) continue
        const s=1-t-w,n=x+y*size
        const z=a.z*s+b.z*w+c.z*t
        if (z<=depth[n]) continue
        depth[n]=z
        const light=a.light*s+b.light*w+c.light*t
        let coverage=0
        if (texture) {
          const {width,height,alpha}=texture
          const u=Math.max(0,Math.min(width-1,(a.u*s+b.u*w+c.u*t)*width-.5))
          const v=Math.max(0,Math.min(height-1,(a.v*s+b.v*w+c.v*t)*height-.5))
          const i=u|0,j=v|0,sx=u-i,sy=v-j
          const left=i+j*width,right=left+(i<width-1?1:0),next=j<height-1?width:0
          const top=alpha[left]*(1-sx)+alpha[right]*sx
          const bottom=alpha[left+next]*(1-sx)+alpha[right+next]*sx
          coverage=(top*(1-sy)+bottom*sy)/255
        }
        const paper=1-coverage,grain=((Math.imul(n^(n>>>6),1597334677)>>>27)-16)*.13
        const p=n*4
        rgba[p]=(255*paper+ink[0]*coverage)*light+grain
        rgba[p+1]=(254*paper+ink[1]*coverage)*light+grain
        rgba[p+2]=(249*paper+ink[2]*coverage)*light+grain
        rgba[p+3]=255
      }
    }
  }
}

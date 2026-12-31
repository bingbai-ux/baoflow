import type { CupDimensions } from './catalog'
import { wallProfile } from './placement'

export type Pose = Readonly<{yaw:number; tilt:number}>
export const front:Pose={yaw:0,tilt:17}
export function rotate(pose:Pose, dx:number, dy:number):Pose {
  return {yaw:((pose.yaw+dx)%360+360)%360,tilt:Math.max(-90,Math.min(90,pose.tilt+dy))}
}

// Each profile is revolved around the Y axis. All coordinates are millimetres,
// centred on the outside height. Texture coordinates belong to the paper,
// rather than to the camera. Closing the seam duplicates the last UV only.
type Ring={r:number;y:number;nr:number;ny:number;tone:number;v?:number}
type Vertex={x:number;y:number;z:number;nx:number;ny:number;nz:number;u:number;v:number;tone:number;region:number}
const turns=128
const tau=Math.PI*2
const rad=Math.PI/180
export function cupMesh(d:CupDimensions) {
  const {height,rim,base,thickness:t,rollRadius:bead,floorInset}=d
  if (![height,rim,base,t,bead,floorInset].every(n=>Number.isFinite(n)&&n>0)||
      rim-4*bead<=base||base<=4*t||height<=floorInset+3*bead||bead<=t||floorInset<=t)
    throw Error('立体見本の寸法が揃っていません。')
  const top=height/2, bottom=-top
  const {foot,shoulder,rise}=wallProfile(d)
  const slope=(shoulder-foot)/rise
  const floor=bottom+floorInset, underside=floor-t
  const fold=Math.min(t,(floorInset-t)*.4,foot*.24)
  // Reject a section if the drawing buffer would collapse its two faces.
  if (Math.fround(shoulder-t)>=Math.fround(shoulder)||Math.fround(underside)>=Math.fround(floor)||
      Math.fround(bottom+fold)<=Math.fround(bottom)||Math.fround(top-bead)>=Math.fround(top))
    throw Error('巻き口と底の厚みを確認してください。')
  const vertices:Vertex[]=[], triangles:number[]=[]
  function surface(region:number,profile:Ring[]) {
    for (let n=0;n<profile.length;n++) {
      const ring=profile[n]
      const length=Math.hypot(ring.nr,ring.ny)
      if (!(length>0&&Number.isFinite(length)&&ring.r>=0&&Number.isFinite(Math.fround(ring.r))&&Number.isFinite(Math.fround(ring.y))))
        throw Error('立体見本の断面を確認してください。')
      for (let i=0;i<=turns;i++) {
        const angle=tau*(i/turns-.5), sx=i===0||i===turns?0:Math.sin(angle),cz=Math.cos(angle)
        const k=vertices.length, a=k-turns-1
        vertices.push({x:sx*ring.r,y:ring.y,z:cz*ring.r,nx:sx*ring.nr/length,ny:ring.ny/length,nz:cz*ring.nr/length,
          region,u:i/turns,v:ring.v??-1,tone:ring.tone})
        // Consistent outward winding, with one triangle per sector at the axis.
        if (n && i) {
          if(profile[n-1].r>0)triangles.push(a-1,a,k)
          if(ring.r>0)triangles.push(a-1,k,k-1)
        }
      }
    }
  }
  const outside=(h:number)=>h===rise?shoulder:foot+slope*h
  const level=(h:number)=>h===rise?top-bead:bottom+h
  const inside=(h:number,tone:number)=>({r:outside(h)-t,y:level(h),nr:-1,ny:slope,tone})
  // Only the straight outer paper carries the original print coordinates.
  surface(0,[[0,.9],[Math.min(2*t,(height-3*bead)/2),.98],[height-3*bead,1],[height-2*bead,.89],[rise,.64]]
    .map(([h,tone])=>({r:outside(h),y:level(h),nr:1,ny:-slope,tone,v:1-h/rise})))

  // Follow the same sheet over the lip. Its two faces meet at a cut edge
  // tucked underneath, leaving clearance from the sloping wall. The first
  // quadrant eases from the wall tangent to the horizontal crown.
  const centre=rim/2-bead, under=Math.asin(.84*(bead-t)/bead)
  // Six segments per quadrant, then three around the short return.
  const angles=Array.from({length:19},(_,i)=>(12-i)*Math.PI/12)
  for (const fraction of [1/3,2/3,1]) angles.push(-Math.PI/2-under*fraction)
  function curl(face:1|-1) {
    const radius=face===1?bead:bead-t
    return angles.map((a,i)=>{
      const c=Math.cos(a), s=i===0?0:Math.sin(a)
      const tangent=a>Math.PI/2?slope:0, ease=1+tangent*s
      const tone=face===1 ? (i===0 ? .8 : 1+.16*Math.min(0,s)) : .64+.26*Math.min(0,s)
      return {r:i===0?shoulder-(face===1?t:0):centre+radius*c/ease,y:top-bead+radius*s,
        nr:face*c,ny:face*(s+tangent)/(ease*ease),tone}
    })
  }
  const hollow=curl(-1), lip=curl(1)
  surface(1,hollow)
  surface(1,[hollow.at(-1)!,lip.at(-1)!].map(p=>({...p,nr:-Math.cos(under),ny:Math.sin(under),tone:.55})))
  surface(1,lip.reverse())

  // Quadratic bends are tangent to both neighbouring runs. Their radius
  // is illustrative and constrained by the inset and paper thickness.
  function bend(r:number,y:number,[ax,ay]:[number,number],[bx,by]:[number,number],start:number,end:number) {
    return [0,1/3,2/3,1].map(u=>{
      const v=1-u
      return {r:r+fold*(ax*v*v+bx*u*u),y:y+fold*(ay*v*v+by*u*u),
        nr:by*u-ay*v,ny:ax*v-bx*u,tone:start*v+end*u}
    })
  }
  const seat=outside(floorInset)-t, recess=outside(floorInset-t)-t-fold
  const corner=floorInset+fold
  surface(2,[inside(rise,.8),inside(height-2*bead,.88),inside(corner+(height-2*bead-corner)*.65,.78),
    ...bend(seat,floor,[slope,1],[-1,0],.48,.68)])
  surface(3,[1,.84,0].map(f=>({r:(seat-fold)*f,y:floor,nr:0,ny:1,tone:.87-.19*f})))
  surface(3,[0,.84,1].map(f=>({r:(recess-fold)*f,y:underside,nr:0,ny:-1,tone:.94-.23*f})))
  surface(4,[...bend(recess,underside,[-1,0],[-slope,-1],.71,.54),
    ...bend(foot-t-fold,bottom,[slope,1],[1,0],.83,.96),
    {r:foot,y:bottom,nr:0,ny:-1,tone:.96}])
  return { vertices,triangles,span:Math.hypot(height,rim)*1.025,dimensions:d }
}
export type CupMesh=ReturnType<typeof cupMesh>
// Only the test sheet has an ink field with reserved letters. Ordinary
// uploads have no backing, so white/transparent pixels still mean bare paper.
export type PrintMask={width:number;height:number;alpha:Uint8ClampedArray;knockout?:true}
export type Ink=readonly [number,number,number]

// Appearance studies only. These are illustrative parameters, not paper or ink measurements.
export const finishes={matte:'単色',gold:'金箔',silver:'銀箔',gloss:'透明UV'} as const
export type Finish=keyof typeof finishes
type Screen={x:number;y:number;z:number;u:number;v:number;light:number;facing:number;reflection:number}

// Normalised GGX highlight with Smith masking and Schlick Fresnel. The
// view vector is +Z. Integrate two broad, fixed studio lights at vertices
// so dragging stays responsive without a GPU or loading an environment map.
function reflected(nx:number,ny:number,nv:number,lx:number,ly:number,lz:number,roughness:number) {
  const nl=nx*lx+ny*ly+nv*lz
  if(nl<=0||nv<=0) return 0
  const inv=1/Math.sqrt(2+2*lz)
  const nh=Math.min(1,(nl+nv)*inv)
  const a2=roughness**4
  const distribution=a2/(Math.PI*(1+nh*nh*(a2-1))**2)
  const visibility=.5/(nl*Math.sqrt(nv*nv*(1-a2)+a2)+nv*Math.sqrt(nl*nl*(1-a2)+a2))
  const fresnel=.82+.18*(1-(1+lz)*inv)**5
  return nl*distribution*visibility*fresnel
}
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
    const edge=(1-Math.max(0,facing))**3
    const light=p.tone*(.68+.35*diffuse+.12*bounce+.032*edge)
    const reflection=p.tone*(reflected(nx,ny,facing,-.6,-.48,.64,.34)
      +.7*reflected(nx,ny,facing,.8,-.36,.48,.44))
    return {x:size/2+scale*x,y:size/2-scale*(p.y*ct-z*st),z:p.y*st+z*ct,u:p.u,v:p.v,light,facing,reflection}
  })
}

// Orthographic triangle rasterizer with a depth buffer and interpolated
// normals/UVs. It needs no GPU, asset server, dependency or WebGL extension.
export function renderCup(mesh:CupMesh,pose:Pose,size:number,mask:PrintMask|null,ink:Ink,
  rgba:Uint8ClampedArray,depth:Float32Array,finish:Finish='matte') {
  if (rgba.length!==size*size*4 || depth.length!==size*size) throw Error('見本の描画範囲を確認してください。')
  const points=project(mesh,pose,size),indices=mesh.triangles
  if (!Object.hasOwn(finishes,finish)) throw Error('表示する仕上がりを選び直してください。')
  const pigment:Ink=finish==='gold'?[211,156,65]:finish==='silver'?[202,207,219]:ink
  const foil=finish==='gold'||finish==='silver'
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
        const grain=((Math.imul(n^(n>>>6),1597334677)>>>27)-16)*.13
        const spec=a.reflection*s+b.reflection*w+c.reflection*t
        const reflection=spec/(.55+spec)
        const reserved=texture?.knockout===true
        const under=reserved?(1-coverage)*light:0
        const paper=reserved?(finish==='matte'?coverage*light:0):(1-coverage)*light
        const pigmentLight=reserved&&finish==='matte'?0:coverage*(foil?.46*light+.94*reflection:light)
        const shine=grain+reflection*(4+coverage*(finish==='gloss'?112:foil?66:1))
        const p=n*4
        rgba[p]=255*paper+ink[0]*under+pigment[0]*pigmentLight+shine
        rgba[p+1]=254*paper+ink[1]*under+pigment[1]*pigmentLight+shine
        rgba[p+2]=249*paper+ink[2]*under+pigment[2]*pigmentLight+shine
        rgba[p+3]=255
      }
    }
  }
}

// A folded film study. Millimetres are proportions for this demonstration
// only. There is no stock item, weight rating, cutter guide or order path.
export type SheetPoint={x:number;y:number;z:number;occlusion:number}
type Face=(u:number,v:number)=>SheetPoint
const width=134,height=169,depth=53
const half=width/2
const clamp=(v:number)=>Math.max(0,Math.min(1,v))
function blend(a:number,b:number,x:number) {
  const s=clamp((x-a)/(b-a))
  return s*s*(3-2*s)
}
function bell(x:number,centre:number,sigma:number) {
  const d=(x-centre)/sigma
  return Math.exp(-d*d)
}
function softened(x:number,r:number){
  return Math.sqrt(x*x+r*r)-r
}
const {sin,cos}=Math

// A pressed depression with material lifted on the other side. The end
// tapers out, so folds from the seams don't run through the whole body.
function crease(x:number,y:number,start:number,slope:number,length:number,size:number,curve:number){
  const width=size*(1+.58*x/length)
  const line=start+x*slope+curve*sin(x*.142+start)
  const envelope=bell(x,0,length)
  return envelope*(.63*bell(y,line-width*1.35,width*1.4)-bell(y,line,width))
}
function fan(x:number,y:number) {
  return 1.18*crease(x,y,39,.42,18,1.2,.7)+.88*crease(x,y,56,-.54,13,2,.66)+
    .71*crease(x,y,91,-.35,11,2,.79)+2.56*crease(x,y,139,-.91,35,3.4,1.1)+
    .92*crease(x,y,126,.28,10,1,.5)+2.1*crease(x,y,157,-.28,34,2.65,1.2)+
    1.24*crease(x,y,150,-.56,22,1.35,.6)
}
function pleats(x:number,y:number) {
  return 1.17*crease(x,y,35,.72,16,1.25,.49)+1.32*crease(x,y,43,-.28,22,2.7,.98)+
    1.5*crease(x,y,74,.83,14,2,1.2)+.82*crease(x,y,111,-.31,15,1.67,.68)+
    2.1*crease(x,y,128,-.66,27,2.4,1.4)+1.02*crease(x,y,139,.55,11,1.35,.82)+
    2.62*crease(x,y,163,-.65,32,3.12,.95)+1.21*crease(x,y,151,-.77,24,1.84,.48)
}

function panel(front:1|-1):Face{
  return (u,v)=>{
    const a=u*2-1,x=a*half,y=v*height
    const edge=(1-Math.abs(a))*half,bottom=height-y
    const topSeal=blend(9.25,13,y),bag=blend(26,57,y)
    const fin=blend(4.1,11,edge)
    const body=topSeal*blend(26,40,y)*blend(2,16,bottom)
    // The two skins come together at the welded crown and open toward
    // the folded, flat sole. Both use the same bowed centre at the seal.
    const open=blend(22,157,y)
    const end=depth*.5
    const mid=(1-bag)*(.52*sin(.11*x+v)+.915*sin(.043*x-1.7)+.18*sin(x*.29)+.08*sin(.611*x))
    const side=front===1?x:-x
    const offset=front===1?0:9.3
    const X=side+offset,Y=y+.92*sin(.138*x)+offset
    const span=.26+.2*topSeal+.96*blend(12,24,y)+(end-1.42)*Math.pow(open,.62)
    const belly=(1-Math.pow(Math.abs(a),4))*(.96+3.29*bag+2.26*sin(v*Math.PI))
    const cushion=fin*body*belly
    const flare=blend(3,7,edge)*blend(31,76,y)
    const zip=bell(y,23.55+.23*sin(x*.088),.83)*.76+bell(y,25.5,.63)*.34
    const weld=bell(y,10.7,.64)*.14+bell(y,12.3,.79)*.069
    const ripples=.31*sin(X*.47+Y*.08)+.17*cos(X*.847+Y*.19)+
      .085*sin(X*1.318-.421*Y)+.49*sin(X*.32-.21*Y)
    const head=.94*bell(y,16.6,12)*(.43+.56*topSeal)*ripples
    const envelope=bell(edge,8,9)+.59*bell(bottom,11,7)
    const tuck=(fan(side+half,y+offset)+pleats(half-side,y-offset*.4))
    const buckling=.38*sin(.101*X+.071*y)+.44*cos(.16*X-.087*y)+.67*sin(.057*X-.13*Y)
    const film=.12*sin(.224*X+.189*Y)+.085*sin(.392*X-.27*Y)+.063*cos(.481*X+.182*Y)
    const shoulder=bell(y,39,10)*(.54*sin(.29*X-.07*Y)+.67*bell(X-1.42*y,-43,3.1))
    const gather=body*fin*(.85*tuck+.4*envelope*ripples+.81*buckling+.57*film+shoulder)
    const bottomSeal=blend(3,14,bottom)
    const pinch=(1-fin)*blend(0,2.6,edge)*.41*body
    const bed=span+cushion+flare*bottomSeal+zip+weld+pinch
    const skin=bed+gather+head*.46
    // A small radius rounds all four cut corners. The half-moon notch
    // is in the sealed head only, never in the printed front.
    const fromEnd=Math.min(y,bottom)
    const corner=3-Math.sqrt(9-Math.max(0,3-fromEnd)**2)
    const notch=2.26*bell(y,16.4,1.31)
    const cut=corner+notch
    const narrowing=1.24*sin(v*Math.PI)+.32*sin(.14*y+x*.053)+.12*sin(1.45+.41*y)
    const along=Math.sign(a)*Math.pow(Math.abs(a),4)
    const xPos=x-along*(cut+narrowing)+.58*sin(4.9*v)
    const topEdge=bell(y,0,14)*(.27*sin(.161*x+.12)+.11*sin(.29*x)+.066*cos(.65*x))
    const bottomEdge=bell(bottom,0,7)*(.83*(1-a*a)+.21*sin(.24*x)+.11*cos(.49*x))
    const crimp=.27*bell(edge,0,8)*sin(.34*y+a)
    const yPos=height*.5-y+topEdge+bottomEdge+crimp
    const ao=1-.1*bell(edge,4,.69)-.093*bell(y,24.83,.48)-.06*bell(y,12.62,.76)-
      .12*bell(bottom,4,.92)+.045*Math.min(0,tuck)*fin*body
    return {x:xPos,y:yPos,z:mid+front*skin,occlusion:ao}
  }
}

function gusset(back:Face,face:Face,side:1|-1):Face{
  const u=side===1?1:0
  return (s,v)=>{
    const a=back(u,v),b=face(u,v)
    if(s===0)return a
    if(s===1)return b
    const y=v*height,t=2*s-1,z=(1-s)*a.z+s*b.z
    const valley=1-softened(t,.038)/softened(1,.038)
    const corner=blend(.0,.14,1-Math.abs(t))
    // The gusset stays sealed through both zipper ridges. Give the two
    // printed faces enough clearance before folding the film inward.
    const opened=blend(26,47,y)
    const inset=valley*opened*(depth*.372*(1-blend(31,132,y))+.86)
    // Both sheets meet the straight top seal before the side fold begins.
    const lip=corner*opened*4.76
    const down=blend(89,153,y)
    const crease=corner*opened*(.52*sin(y*.087+1.4*t)+.24*sin(.243*y+6*t)+.38*t)
    const heel=bell(y,158,14)*corner*(1.8*bell(Math.abs(t),.36+.039*(y-159),.26)-.98*bell(t,.49,.21))
    const lift=down*down*valley*1.9
    const ao=1-(1-.73*down)*(.36*valley+.21*bell(t,0,.056))-.26*bell(Math.abs(t),.84,.11)
    return {x:(1-s)*a.x+s*b.x-side*(inset+lip+crease+heel),y:(1-s)*a.y+s*b.y+lift,z,occlusion:ao}
  }
}
function sole(back:Face,face:Face,left:Face,right:Face):Face{
  return (u,v)=>{
    if(v===0)return back(u,1)
    if(v===1)return face(u,1)
    if(u===0)return left(v,1)
    if(u===1)return right(v,1)
    const a=back(u,1),b=face(u,1)
    const l=left(v,1),r=right(v,1)
    const mid=1-Math.abs(v*2-1),edge=1-Math.abs(2*u-1)
    const lift=blend(.0,.36,mid)*(2.6+.35*sin(u*12))+.38*mid
    const dx=(1-u)*(l.x-left(0,1).x)+u*(r.x-right(0,1).x)
    const under=1-.23*bell(v,.48,.061)-.15*bell(mid,.17,.046)
    const crease=bell(v,.5,.084)*.64
    const bed=(1-v)*a.y+v*b.y+lift+crease+.18*mid*sin(6*u+8*v)
    const level=blend(.0,.32,edge)
    return {x:a.x+dx,y:level*bed+(1-level)*((1-u)*l.y+u*r.y),z:(1-v)*a.z+v*b.z,occlusion:under}
  }
}

// Grid normals come from neighbouring positions on the creased sheet.
// Shared boundaries are sampled identically, but the normals and artwork
// remain independent at a fold. Each side is visible on full rotation.
export function pouchMesh(){
  const front=panel(1),back=panel(-1)
  const left=gusset(back,front,-1),right=gusset(back,front,1)
  const top:Face=(u,v)=>{
    const a=back(u,0),b=front(u,0)
    return {x:a.x*(1-v)+b.x*v,y:a.y,z:a.z*(1-v)+b.z*v,occlusion:.96}
  }
  const across=150,down=224,wide=44
  const skins:[Face,number,number,number][]=[
    [front,across,down,-1],[back,across,down,1],[left,wide,down,-1],[right,wide,down,1],
    [sole(back,front,left,right),across,wide,1],[top,across,wide,-1],
  ]
  const count=skins.reduce((n,[,w,h])=>n+(w+1)*(h+1),0)
  const cells=skins.reduce((n,[,w,h])=>n+w*h,0)
  const stride=10
  const data=new Float32Array(count*stride),indices=new Uint32Array(6*cells)
  let next=0,index=0
  const ranges:{offset:number;cols:number;rows:number}[]=[]
  for(const [zone,[point,w,h,direction]] of skins.entries()){
    const start=next,step=w+1
    ranges.push({offset:start,cols:w,rows:h})
    for(let y=0;y<=h;y++)for(let x=0;x<=w;x++){
      const u=x/w,v=y/h,p=point(u,v)
      const i=next++,o=i*stride
      data[o]=p.x;data[o+1]=p.y;data[o+2]=p.z
      data[o+6]=zone===1?1-u:u;data[o+7]=v;data[o+8]=p.occlusion;data[o+9]=zone
      if(x&&y){
        const a=i-step-1,b=direction>0?a+1:i-1,c=direction>0?i-1:a+1
        indices[index++]=a;indices[index++]=b;indices[index++]=i
        indices[index++]=a;indices[index++]=i;indices[index++]=c
      }
    }
    for(let y=0;y<=h;y++)for(let x=0;x<=w;x++){
      const i=(start+step*y+x)*stride
      const a=x?i-stride:i,b=x===w?i:i+stride
      const c=y?i-step*stride:i,d=y===h?i:i+step*stride
      const ux=data[b]-data[a],uy=data[b+1]-data[a+1],uz=data[b+2]-data[a+2]
      const vx=data[d]-data[c],vy=data[d+1]-data[c+1],vz=data[d+2]-data[c+2]
      const nx=uy*vz-uz*vy,ny=uz*vx-ux*vz,nz=ux*vy-uy*vx
      const length=Math.hypot(nx,ny,nz)
      if(!Number.isFinite(length)||length<.000001)throw Error('パウチの折り目を描画できません。')
      const scale=direction/length
      data[i+3]=nx*scale;data[i+4]=ny*scale;data[i+5]=nz*scale
    }
  }
  return {data,indices,stride,ranges,width,height,depth}
}

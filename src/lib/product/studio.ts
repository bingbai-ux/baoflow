// Isolated material study. Coordinates stay in the drawing's millimetres.
// The same closed profile, ink mask and camera pose feed the basic viewer.
// No downloaded environment, third-party mesh or customer image leaves the tab.
import type { CupMesh, Finish, Ink, Pose, PrintMask } from './geometry'

const vertex=`#version 300 es
precision highp float;
layout(location=0) in vec3 point;
layout(location=1) in vec3 normal;
layout(location=2) in vec2 tex;
layout(location=3) in float region;
uniform mat3 basis;
uniform vec3 camera;
out vec3 local;
out vec3 pos;
out vec3 nrm;
out vec2 uv;
flat out float zone;
void main() {
  local=point;
  vec3 p=basis*point;
  pos=p;
  nrm=basis*normal;
  uv=tex;
  zone=region;
  gl_Position=vec4(2.*p.xy/camera.x+vec2(0.,camera.z),-p.z/camera.x*.85,1.-camera.y*p.z);
}`

// Area light reflections, recessed paper floor, soft rim occlusion, die-cut
// edge and overlapping side seam. Grain stays fixed to the material in motion.
// Illustrative controls only. Never a measured colour profile or a print proof.
const fragment=`#version 300 es
precision highp float;
in vec3 local;
in vec3 pos;
in vec3 nrm;
in vec2 uv;
flat in float zone;
out vec4 pixel;
uniform mat3 basis;
uniform vec3 camera;
uniform vec4 shape;
uniform vec3 ink;
uniform int finish;
uniform bool lowLight;
uniform sampler2D printMap;
uniform sampler2D fibreMap;

float sq(float t) {return t*t;}
float band(float x,float center,float w) {
  return exp(-sq((x-center)/w));
}
float sat(float x){return clamp(x,0.,1.);}
float lobe(vec3 r,vec3 l,float h,float v) {
  vec3 d=r-normalize(l);
  return exp(-dot(d.xz,d.xz)/(h*h)-d.y*d.y/(v*v));
}
vec3 room(vec3 ray, float blur) {
  if(lowLight) {
    // A smaller warm light on the right, a cool strip behind the paper.
    // Gloss and foil reflect this same room. Ink and coverage stay fixed.
    float right=lobe(ray,vec3(.83,.12,.61),.28+blur,.94);
    float left=lobe(ray,vec3(-.68,.16,-.77),.14+blur,1.16);
    float overhead=lobe(ray,vec3(.41,.94,-.35),.61,.28);
    return vec3(.039,.047,.083)*(.49+sat(ray.y+.34))+
      vec3(1.,.86,.70)*(2.25*right+.84*overhead)+
      vec3(.54,.73,1.)*(1.58*left+.28*band(ray.x,-.48,.22+blur));
  }
  // Broad left softbox, overhead strip, thin edge card and dark flags.
  float wall=.058+.21*smoothstep(-.7,.75,ray.y)+.09*(1.-sat(ray.z));
  float keyLight=lobe(ray,vec3(-.83,.03,.62),.45+blur,1.33);
  float strip=lobe(ray,vec3(.86,-.22,-.55),.18+blur,1.4);
  float edge=lobe(ray,vec3(-.44,.14,-.87),.19+blur,.92);
  float top=lobe(ray,vec3(.12,.97,.23),.77,.63);
  return vec3(wall)*(1.-.65*band(ray.x,.56,.18))+
    vec3(1.,.978,.935)*(2.45*keyLight+1.55*top)+vec3(.88,.94,1.)*(1.85*strip+.95*edge);
}
void main(){
  float height=shape.x, roll=shape.y, floorInset=shape.z, foot=shape.w;
  float h=local.y+height*.5, radius=length(local.xz);
  vec3 V=normalize(vec3(0.,0.,1.)-pos*camera.y);
  vec3 N=normalize(nrm);
  bool wall=zone<.5;
  bool lip=zone>.5&&zone<1.5;
  bool inner=zone>1.5&&zone<2.5;
  bool base=zone>2.5&&zone<3.5;
  bool footwall=zone>3.5;
  // Follow the circumference exactly between rings, even across a long
  // tapered triangle. Retain the original duplicate UV at the rear seam.
  float u=uv.x;
  if(radius>.01){
    float angle=.5+atan(local.x,local.z)/6.2831853;
    u=angle-round(angle-uv.x);
  }
  vec2 sheet=vec2(u*240.,h);
  if(base)sheet=local.xz;
  vec3 fibre=texture(fibreMap,sheet/48.).rgb-.5;
  vec3 grain=texture(fibreMap,sheet/16.).rgb-.5;
  float cloud=texture(fibreMap,sheet/120.).r-.5;
  vec2 bump=fibre.gb*.091+grain.gb*.047;
  // Light compression below the rolled rim and around the base. Narrow side
  // lap has a ridge on the outside and a corresponding line on the inside.
  float top=height-roll-h;
  float seam=(u-.16)*240.;
  float aa=clamp(fwidth(seam)*.42,.035,1.);
  float fold=band(seam,0.,.19+aa);
  float shadow=band(seam,.37,.35+aa);
  float lap=band(seam,-3.35,.27+aa);
  float kick=band(h,2.7,.25)+.43*band(h,3.4,.21);
  float crimp=sin(u*6.283185*185.)*smoothstep(.4,.9,h)*(1.-smoothstep(2.2,3.1,h));
  if(wall||inner) {
    bump.x+=(fold*.36-shadow*.23-lap*.06)*(inner?-1.:1.);
    bump.x+=crimp*.024;
    bump.y+=kick*.055-band(h,2.3,.33)*.035;
  }
  vec3 right=basis*(base?vec3(1.,0.,0.):normalize(vec3(local.z,0.,-local.x)));
  N=normalize(N+right*bump.x+cross(N,right)*bump.y);
  vec3 L=normalize(lowLight?vec3(.83,.79,.61):vec3(-.75,.92,.83));
  vec3 R=reflect(-V,N);
  float facing=sat(dot(N,V));
  float key=sat(.18+.84*dot(N,L));
  float fill=sat(dot(N,normalize(vec3(.94,.43,-.52))));
  float rim=pow(1.-facing,3.);
  vec3 illum=vec3(.21,.238,.282)+vec3(1.15,1.13,1.06)*key+
    vec3(.34,.36,.385)*fill+vec3(.12)*rim;
  if(lowLight){
    float back=sat(dot(N,normalize(vec3(-.68,.47,-.77))));
    illum=vec3(.066,.08,.13)+vec3(.82,.71,.58)*key+
      vec3(.25,.37,.54)*back+vec3(.08,.12,.18)*rim;
  }
  float ao=1.;
  if(wall){
    ao*=1.-.63*exp(-max(0.,top-roll*1.18)*.45)-.14*exp(-max(0.,top)*.135);
    ao*=.76+.24*smoothstep(0.,5.,h);
    ao*=1.-.14*shadow+.095*fold-.047*lap-.055*kick+.021*crimp;
    illum*=.94+.08*smoothstep(0.,height,h);
  }
  if(lip) {
    illum*=.83+.12*band(h,height-.37,.46);
    ao*=.82+.18*smoothstep(-.85,.42,(local.y-height*.5+roll)/roll);
    ao*=1.-.105*fold;
  }
  if(inner) {
    float depth=max(0.,top);
    // Only the aperture admits the key light. A soft penumbra sweeps
    // across the inner wall, with warm bounce at the bottom.
    float gap=max(0.,h-floorInset);
    float open=exp(-depth/(foot*1.62));
    float shaft=smoothstep(-.65,.85,dot(L,N)-depth/(foot*1.7));
    illum=vec3(.118,.101,.09)+open*(vec3(.187,.19,.193)+.72*shaft);
    if(lowLight)illum=vec3(.046,.04,.051)+open*(vec3(.082,.088,.117)+vec3(.47,.4,.32)*shaft);
    ao=(1.-.31*exp(-depth*.31))*(1.-.38*exp(-gap*.45));
    ao*=1.-.12*fold+.055*shadow;
  }
  if(footwall) {
    ao=.84-.43*smoothstep(0.,floorInset,h);
  }
  if(base) {
    float gap=max(0.,foot-radius);
    if(local.y+height*.5>floorInset-.1) {
      illum=vec3(.272,.248,.218)+.031*local.x/foot;
      if(lowLight)illum=vec3(.095,.083,.078)-.013*local.x/foot;
      ao=1.-.46*exp(-gap*.34)-.09*band(gap,1.2,.6);
    } else {
      ao=1.-.49*exp(-gap*.27)-.08*band(gap,1.7,.41);
    }
  }
  float speck=fibre.r*.26+grain.r*.18+cloud*.089;
  vec3 paper=vec3(.936,.916,.86)*(1.+speck);
  float alpha=texture(printMap,vec2(u,clamp(uv.y,0.,1.))).r;
  if(!wall)alpha=0.;
  vec3 pigment=ink*(1.+speck*1.51);
  vec3 radiance=mix(paper,pigment,alpha)*illum;
  vec3 reflected=room(R,.19);
  float gloss=finish==3?alpha:0.;
  float fresnel=.024+.19*pow(1.-facing,4.);
  float varnish=lip?.05:inner?.006:.016;
  vec3 specular=reflected*(varnish+.032*rim);
  if(gloss>0.) {
    specular+=room(R,.024)*gloss*fresnel*2.6;
  }
  if(wall) {
    float side=lowLight?1.:-1.;
    float softbox=lobe(R,vec3(side*.9,-.1,.35),.38,1.22);
    float glint=lobe(R,vec3(side*.9,-.1,.1),.155,1.4);
    specular+=vec3(.93,.98,1.)*(.02*softbox+.014*glint)*(.38+.62*alpha);
    specular*=smoothstep(0.,4.,top);
    float clouding=texture(fibreMap,sheet/625.).r-.5;
    specular*=1.+.24*clouding;
    radiance*=.85+.19*smoothstep(0.,height,h)+.031*clouding;
  }
  radiance+=specular;
  if(finish==1||finish==2) {
    vec3 metal=finish==1?vec3(.96,.525,.12):vec3(.87,.908,.944);
    vec3 foil=room(R,.082)*mix(metal,vec3(1.),.06+.51*rim);
    foil+=.072*illum*metal;
    foil*=1.+speck*1.75;
    radiance=mix(radiance,foil,alpha);
  }
  // Roll off the softboxes without clipping the rim or the ink.
  vec3 c=max(vec3(0.),radiance*max(ao,.05));
  vec3 tail=max(vec3(0.),c-.76);
  c=min(c,vec3(.76))+.235*(1.-exp(-tail/.255));
  pixel=vec4(pow(c,vec3(1./2.2)),1.);
}`

function paperTexture() {
  // Small seamless patch of pulp and pressed fibres. A fixed seed gives the
  // same sheet at every angle, including in automated view comparisons.
  const side=512, count=side*side, map=new Float32Array(count)
  let seed=7159237
  const rand=()=>((seed=(Math.imul(seed,1664525)+1013904223)>>>0)/4294967296)
  const at=(x:number,y:number)=>((y+side)&511)*side+((x+side)&511)
  for(let i=0;i<count;i++)map[i]=(rand()+rand()-1)*.62
  for(let i=0;i<21000;i++){
    const x=rand()*side,y=rand()*side,theta=rand()*Math.PI
    const dx=Math.cos(theta),dy=Math.sin(theta),length=rand()*9+2
    const value=(rand()-.56)*.39
    for(let k=0;k<length;k++){
      const u=x+dx*k,v=y+dy*k,a=Math.floor(u),b=Math.floor(v),fx=u-a,fy=v-b
      map[at(a,b)]+=value*(1-fx)*(1-fy)
      map[at(a+1,b)]+=value*fx*(1-fy)
      map[at(a,b+1)]+=value*(1-fx)*fy
      map[at(a+1,b+1)]+=value*fx*fy
    }
  }
  const data=new Uint8ClampedArray(count*4)
  for(let i=0;i<count;i++){
    const x=i%side,y=i>>9
    data[i*4]=128+map[i]*210
    data[i*4+1]=128+(map[at(x-1,y)]-map[at(x+1,y)])*156
    data[i*4+2]=128+(map[at(x,y-1)]-map[at(x,y+1)])*156
    data[i*4+3]=255
  }
  return {side,data:new Uint8Array(data.buffer)}
}

function orientation(pose:Pose,roll:number) {
  const rad=Math.PI/180,a=rad*pose.yaw,b=rad*pose.tilt
  const ca=Math.cos(a),sa=Math.sin(a),cb=Math.cos(b),sb=Math.sin(b)
  const cr=Math.cos(roll),sr=Math.sin(roll)
  // Columns are the rotated right, up and front directions.
  return [
    cr*ca-sr*sb*sa,sr*ca+cr*sb*sa,-cb*sa,
    -sr*cb,cr*cb,sb,
    cr*sa+sr*sb*ca,sr*sa-cr*sb*ca,cb*ca,
  ]
}

function vertices(mesh:CupMesh){
  const list=new Float32Array(mesh.vertices.length*9)
  mesh.vertices.forEach((p,i)=>{
    list.set([p.x,p.y,p.z,p.nx,p.ny,p.nz,p.u,Math.max(0,p.v),p.region],9*i)
  })
  return list
}

export type Studio=ReturnType<typeof createStudio>

// A private canvas allows the existing visible 2D surface to retain its
// keyboard, image, loss handling and CPU drawing path on unsupported devices.
export function createStudio(mesh:CupMesh){
  const surface=document.createElement('canvas')
  const gl=surface.getContext('webgl2',{alpha:true,antialias:true,depth:true,powerPreference:'low-power'})
  if(!gl)throw Error('WebGL 2を使用できません')
  const program=gl.createProgram()
  if(!program)throw Error('立体表示を初期化できません')
  const compile=(kind:number,source:string)=>{
    const shader=gl.createShader(kind)
    if(!shader)throw Error('照明の準備ができません')
    gl.shaderSource(shader,source)
    gl.compileShader(shader)
    if(!gl.getShaderParameter(shader,gl.COMPILE_STATUS))throw Error(gl.getShaderInfoLog(shader)??'照明の設定に失敗しました')
    gl.attachShader(program,shader)
    gl.deleteShader(shader)
  }
  compile(gl.VERTEX_SHADER,vertex)
  compile(gl.FRAGMENT_SHADER,fragment)
  gl.linkProgram(program)
  if(!gl.getProgramParameter(program,gl.LINK_STATUS))throw Error('素材を組み合わせられません')
  gl.useProgram(program)
  const buffer=gl.createBuffer(),index=gl.createBuffer()
  gl.bindBuffer(gl.ARRAY_BUFFER,buffer)
  gl.bufferData(gl.ARRAY_BUFFER,vertices(mesh),gl.STATIC_DRAW)
  for(const [location,size,offset] of [[0,3,0],[1,3,3],[2,2,6],[3,1,8]]){
    gl.enableVertexAttribArray(location)
    gl.vertexAttribPointer(location,size,gl.FLOAT,false,36,offset*4)
  }
  if(mesh.vertices.length>65535)throw Error('形状を確認してください')
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER,index)
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER,new Uint16Array(mesh.triangles),gl.STATIC_DRAW)
  gl.enable(gl.DEPTH_TEST)
  gl.disable(gl.DITHER)
  const uniform=(name:string)=>gl.getUniformLocation(program,name)
  const pose=uniform('basis'),view=uniform('camera'),colour=uniform('ink'),finish=uniform('finish')
  const light=uniform('lowLight')
  const d=mesh.dimensions
  gl.uniform4f(uniform('shape'),d.height,d.rollRadius,d.floorInset,d.base/2)
  const texture=(name:string,slot:number,repeat:boolean)=>{
    const value=gl.createTexture()
    gl.activeTexture(gl.TEXTURE0+slot)
    gl.bindTexture(gl.TEXTURE_2D,value)
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_S,repeat?gl.REPEAT:gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_T,repeat?gl.REPEAT:gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.LINEAR_MIPMAP_LINEAR)
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.LINEAR)
    gl.uniform1i(uniform(name),slot)
    return value
  }
  const grain=texture('fibreMap',1,true)
  const {side,data}=paperTexture()
  gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,side,side,0,gl.RGBA,gl.UNSIGNED_BYTE,data)
  gl.generateMipmap(gl.TEXTURE_2D)
  const print=texture('printMap',0,false)
  gl.pixelStorei(gl.UNPACK_ALIGNMENT,1)
  let loaded:PrintMask|null=null
  return {
    dispose(){
      gl.deleteTexture(print)
      gl.deleteTexture(grain)
      gl.deleteBuffer(index)
      gl.deleteBuffer(buffer)
      gl.deleteProgram(program)
      gl.getExtension('WEBGL_lose_context')?.loseContext()
      loaded=null
    },
    draw(ctx:CanvasRenderingContext2D,p:Pose,mask:PrintMask,rgb:Ink,kind:Finish,ruler:boolean,magnify:boolean,lowLight=false) {
      if(gl.isContextLost())throw Error('立体表示が中断しました')
      const size=ctx.canvas.width
      if(surface.width!==size)surface.width=surface.height=size
      gl.viewport(0,0,size,size)
      if(loaded!==mask){
        gl.texImage2D(gl.TEXTURE_2D,0,gl.R8,mask.width,mask.height,0,gl.RED,gl.UNSIGNED_BYTE,
          new Uint8Array(mask.alpha.buffer,mask.alpha.byteOffset,mask.alpha.byteLength))
        gl.generateMipmap(gl.TEXTURE_2D)
        loaded=mask
      }
      const roll=ruler?0:-.146*Math.cos(p.tilt*Math.PI/180)
      gl.uniformMatrix3fv(pose,false,orientation(p,roll))
      gl.uniform3f(view,mesh.span/(magnify?1.84:1),ruler?0:1/(mesh.span*3.05),ruler?0:-.004)
      gl.uniform3f(colour,...rgb.map(v=>(v/255)**2.2) as [number,number,number])
      gl.uniform1i(light,lowLight?1:0)
      gl.uniform1i(finish,({matte:0,gold:1,silver:2,gloss:3})[kind])
      gl.clear(gl.COLOR_BUFFER_BIT|gl.DEPTH_BUFFER_BIT)
      gl.drawElements(gl.TRIANGLES,mesh.triangles.length,gl.UNSIGNED_SHORT,0)
      if(gl.isContextLost()||gl.getError()!==gl.NO_ERROR)throw Error('立体描画を完了できません')
      ctx.clearRect(0,0,size,size)
      ctx.drawImage(surface,0,0)
    },
  }
}

// Isolated material study. Coordinates stay in the drawing's millimetres.
// The same closed profile, ink mask and camera pose feed the basic viewer.
// No downloaded environment, third-party mesh or customer image leaves the tab.
import type { CupMesh, Finish, Ink, Pose, PrintMask } from './geometry'
import { openStudioContext, paperTexture } from './render'

const vertex=`#version 300 es
precision highp float;
layout(location=0) in vec3 point;
layout(location=1) in vec3 normal;
layout(location=2) in vec2 tex;
layout(location=3) in float region;
uniform mat3 basis;
uniform vec3 camera;
uniform bool receiver;
out vec3 local;
out vec3 pos;
out vec3 nrm;
out vec2 uv;
flat out float zone;
void main() {
  if(receiver){
    // One triangle covering the visible studio floor.
    vec2 v=vec2(gl_VertexID==1?3.:-1.,gl_VertexID==2?3.:-1.);
    gl_Position=vec4(v,.999,1.);
    pos=vec3(v,0.);
    nrm=vec3(0.);
    local=nrm;
    uv=v;
    zone=-1.;
    return;
  }
  local=point;
  vec3 p=basis*point;
  pos=p;
  nrm=basis*normal;
  uv=tex;
  zone=region;
  gl_Position=vec4(2.*p.xy/camera.x+vec2(0.,camera.z),-p.z/camera.x*.85,1.-camera.y*p.z);
}`

// The striped reflection is a finite studio softbox. Its image is reflected
// by foil and clear coat, spread by paper, and cut off below the rolled lip.
// Illustrative illumination only. The dimensions are in millimetres.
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
uniform float aperture;
uniform vec3 ink;
uniform int finish;
uniform bool lowLight;
uniform bool knockout;
uniform sampler2D printMap;
uniform sampler2D fibreMap;

float sat(float x){return clamp(x,0.,1.);}
float sq(float t){return t*t;}
float band(float x,float center,float w){return exp(-sq((x-center)/w));}
float soft(float x,float w,float blur){
  return 1.-smoothstep(w-blur,w+blur,abs(x));
}
float card(vec3 ray,vec3 dir,vec2 size,float edge){
  vec3 front=normalize(dir);
  vec3 side=normalize(vec3(front.z,0.,-front.x));
  float d=max(.001,dot(front,ray));
  float x=dot(side,ray)/d;
  float y=dot(cross(front,side),ray)/d;
  return soft(x,size.x,edge)*soft(y,size.y,edge*1.4);
}
vec3 room(vec3 r,float blur) {
  // Black flags between the warm key, tall strip and skylight are visible
  // on polished areas. All cards have a finite height, including on tilt.
  float turn=lowLight?-1.:1.;
  vec3 ray=vec3(turn*r.x,r.yz);
  float ceiling=smoothstep(-.13,.82,ray.y);
  float floorLight=(1.-smoothstep(-.86,.28,ray.y));
  float flag=card(ray,vec3(.48,-.33,.8),vec2(.45,1.8),.16+blur);
  float mainCard=card(ray,vec3(-.86,-.39,.43),vec2(.44,1.27),.096+blur);
  float trace=card(ray,vec3(-.92,-.08,-.28),vec2(.07,1.3),.067+blur);
  float edge=card(ray,vec3(.85,-.3,-.56),vec2(.22,1.46),.15+blur);
  float window=card(ray,vec3(-.22,.9,.38),vec2(1.,.65),.26+blur);
  float wrap=card(ray,vec3(.2,-.76,.55),vec2(.88,.22),.31+blur);
  float sheen=(1.-.3*blur)*(mainCard*(.82+.32*ray.y)+trace*.57);
  vec3 bounce=mix(vec3(.088,.098,.12),vec3(.53,.495,.442),floorLight);
  bounce+=vec3(.41,.43,.49)*ceiling;
  bounce*=(1.-flag*.86);
  if(lowLight)return bounce*.23+
    vec3(1.,.76,.48)*(3.7*sheen+.65*window)+
    vec3(.54,.72,1.)*(1.5*edge+.27*wrap);
  return bounce+vec3(1.,.952,.858)*(3.85*sheen+.38*wrap)+
    vec3(.87,.93,1.)*(1.4*edge+2.15*window);
}

// How much of the key is visible from a point down inside the paper.
// Cast from that point through the circular opening into the fixed room.
float opening(vec3 ray,float depth){
  vec3 path=transpose(basis)*ray;
  float run=depth/max(.02,path.y);
  float margin=aperture-length(local.xz+run*path.xz);
  float penumbra=.48+.38*run;
  return smoothstep(.0,.19,path.y)*smoothstep(-penumbra,penumbra,margin);
}
// Invert the camera projection onto the base plane. Contact, bounced
// light and penumbra depend on distance to the actual foot in millimetres.
// A below-the-table or dimension view has no receiver.
vec4 ground(vec2 screen,vec3 source) {
  float ct=basis[1].y,st=basis[1].z;
  float lens=camera.y;
  float yShift=camera.z*camera.x*.5;
  vec2 p=screen*(.5*camera.x);
  float height=shape.x,foot=shape.w;
  float horizon=st-ct*p.y*lens;
  if(horizon<=.001)return vec4(0.);
  float z=-(.5*height+ct*(p.y-yShift))/horizon;
  float w=1.-z*lens;
  vec2 floorPoint=vec2(p.x*w,ct*z-st*(p.y*w-yShift));
  vec2 away=-vec2(source.x,ct*source.z-st*source.y);
  float horizontal=length(away);
  away/=max(.001,horizontal);
  float along=clamp(dot(floorPoint,away),0.,height*horizontal/max(.05,dot(source,basis[1])));
  float radial=length(floorPoint)-foot;
  float distanceToCast=length(floorPoint-along*away)-foot-.125*along;
  float contact=exp(-max(.0,radial)*1.83)*.74;
  float bounce=exp(-max(.0,radial)*.17)*.245;
  float softEdge=1.8+.64*along;
  float shade=(1.-smoothstep(-softEdge,softEdge,distanceToCast))*.385*exp(-along*.024);
  float strength=1.-(1.-contact)*(1.-bounce)*(1.-shade);
  float fade=smoothstep(.0,.24,st)*(1.-smoothstep(.8,1.,st));
  fade*=1.-smoothstep(.68,1.,abs(screen.x));
  fade*=1.-smoothstep(.883,1.,abs(screen.y));
  float opacity=min(.9,strength*fade*(lowLight?1.25:1.));
  return vec4((lowLight?vec3(.04,.04,.066):vec3(.17,.135,.124))*opacity,opacity);
}
void main(){
  vec3 L=normalize(lowLight?vec3(.91,.56,.48):vec3(-.86,.72,.62));
  if(zone<-.5){
    pixel=ground(pos.xy,L);
    return;
  }
  float height=shape.x, roll=shape.y, inset=shape.z, foot=shape.w;
  float h=local.y+height*.5,radius=length(local.xz);
  float depth=height-roll-h;
  bool wall=zone<.5;
  bool lip=zone>.5&&zone<1.5;
  bool inner=zone>1.5&&zone<2.5;
  bool base=zone>2.5&&zone<3.5;
  bool footwall=zone>3.5;
  bool inside=inner||(base&&h>inset-.1);
  vec3 V=normalize(vec3(0.,0.,1.)-pos*camera.y);
  vec3 N=normalize(nrm);
  // Keep the paper and its grain attached to the actual cone, including
  // at the duplicated longitude and on the broad triangles of its wall.
  float u=uv.x;
  if(radius>.01){
    float a=.5+atan(local.x,local.z)/6.283185307;
    u=a-round(a-uv.x);
  }
  vec2 xy=base?local.xz:vec2(u*240.,h);
  vec3 fibre=texture(fibreMap,xy/60.).rgb-.5;
  vec3 pulp=texture(fibreMap,xy/120.+.476).rgb-.5;
  vec3 fine=texture(fibreMap,xy/24.+.37).rgb-.5;
  vec3 grain=fibre*.49+pulp*.32+fine*.19;
  float floc=texture(fibreMap,xy/240.).a-.5;
  float cloud=texture(fibreMap,xy/240.+.29).a-.5;
  float dry=texture(fibreMap,xy/60.+.181).a-.5;
  float variation=floc*.55+cloud*.26+dry*.19;
  float x=xy.x;
  float bend=.36*sin(.36*x+.037*h)+.29*sin(.53*x-.049*h)+.27*sin(.19*x+.085*h);
  float warp=.45*sin(.18*x+.21*h)+.35*sin(.27*x-.36*h)+.2*sin(.37*x+.41*h);
  // A folded lap with a narrow raw cut, and the inner edge one lap-width
  // further round. Each has its own highlight and occlusion.
  float seam=(u-.16)*240.-.0016*h;
  float line=seam+(inner?3.6:0.);
  float aa=clamp(fwidth(line)*.37,.033,.85);
  float cut=band(line,0.,.129+aa);
  float ridge=band(line,-.27,.175+aa);
  float shadow=band(line,.27,.215+aa);
  float lap=band(line,-3.6,.5+aa);
  float seamMask=soft(line+1.85,1.85,.14+aa);
  float herring=sin(6.283185307*u*190.+.38*warp);
  float pleat=smoothstep(.1,.52,h)*(1.-smoothstep(inset-.9,inset,h));
  float press=band(h,inset-.64+.043*warp,.23+aa);
  vec2 bump=grain.gb*.112+pulp.gb*.024+vec2(bend,warp)*.011;
  if(wall||inner){
    bump.x+=(cut*.41+shadow*.05-ridge*.02-lap*.055)*(inner?-1.:1.);
    bump.x+=pleat*(herring*.052+bend*.023);
    bump.y+=press*.035-.035*band(h,inset-1.,.23+aa);
    bump.x+=bend*.023*exp(-max(0.,depth)*.18)+variation*.027;
  }
  if(lip)bump*=.54;
  if(inside)bump*=.72;
  vec3 right=base?basis[0]:basis*normalize(vec3(local.z,0.,-local.x));
  vec3 up=cross(N,right);
  // For the sample, unprinted letters and line work can be compared with
  // spot foil or clear varnish. Uploaded marks always remain positive.
  vec2 sheet=vec2(u,clamp(uv.y,0.,1.));
  vec2 jitter=(fibre.gb*.045+fine.gb*.042)/vec2(240.,height);
  float coverage=texture(printMap,sheet+jitter).r;
  float mark=wall?coverage:0.;
  float printed=knockout?(wall?1.-mark:0.):mark;
  if(knockout&&finish==3&&wall)printed=1.;
  vec2 stepUV=1./vec2(textureSize(printMap,0));
  float dx=texture(printMap,sheet+vec2(stepUV.x,0.)).r-texture(printMap,sheet-vec2(stepUV.x,0.)).r;
  float dy=texture(printMap,sheet+vec2(0.,stepUV.y)).r-texture(printMap,sheet-vec2(0.,stepUV.y)).r;
  vec2 relief=wall?vec2(-dx,dy):vec2(0.);
  if(finish!=0)bump+=relief*(finish==3?.18:.061);
  N=normalize(N+right*bump.x+up*bump.y);
  vec3 R=reflect(-V,N);
  float facing=sat(dot(N,V));
  float edge=pow(1.-facing,4.);
  float daylight=dot(N,L);
  float key=.5*(daylight+sqrt(sq(daylight)+.0625));
  float paperRim=sat(dot(N,normalize(vec3(.68,.4,-.69))));
  vec3 illum=vec3(.134,.153,.182)+vec3(1.37,1.29,1.17)*key+
    vec3(.225,.24,.28)*paperRim+.123*sat(N.y);
  if(lowLight){
    float back=sat(dot(N,normalize(vec3(-.72,.48,-.58))));
    illum=vec3(.043,.054,.08)+vec3(1.12,.88,.64)*key+vec3(.26,.39,.58)*back;
  }
  float ao=1.;
  if(wall){
    float under=max(0.,depth-roll*.9);
    float shadowWidth=.88+1.3*sat(N.y+.76);
    // The rolled paper intercepts overhead light. Keep a tight contact
    // edge and a separate softer penumbra underneath it.
    ao=(1.-.54*exp(-under*1.19))*(1.-.35*exp(-under/shadowWidth));
    ao*=1.-.052*band(under,.45,.23);
    ao*=1.-.27*shadow+.11*ridge-.074*seamMask-.045*lap;
    ao*=1.-.09*press+.038*pleat*herring;
    ao*=1.-.23*exp(-max(0.,h)*2.)-.081*exp(-h*.34);
    illum*=.76+.29*smoothstep(0.,height,h)+.029*warp;
  }
  if(lip){
    float y=-depth/roll;
    ao=.73+.27*smoothstep(-.93,.5,y);
    ao*=1.-.13*cut-.034*seamMask;
    illum*=.98+.045*band(y,.36,.23);
  }
  if(inside){
    float dist=max(.0,depth);
    float sky=exp(-dist/(foot*1.86));
    float through=opening(L,dist);
    float direct=through*max(.0,daylight);
    float gap=inner?max(0.,h-inset):max(0.,foot-radius);
    float scatter=.15+.33*sky;
    vec3 bounce=vec3(.98,.888,.786)*scatter;
    illum=bounce+.11*sky*sat(N.y)+vec3(1.05,1.,.928)*direct;
    if(lowLight)illum=bounce*vec3(.42,.43,.51)+vec3(.91,.66,.4)*direct;
    ao=(1.-.25*exp(-dist*.64))*(1.-.58*exp(-gap*.52));
    ao*=1.-.1*band(gap,1.42,.53);
    if(inner)ao*=1.-.2*shadow+.097*ridge-.055*seamMask;
  }
  if(footwall){
    ao=.91-.56*smoothstep(.0,inset,h);
    ao*=1.-.14*press+.066*pleat*herring;
  }
  if(base&&!inside) {
    float gap=max(0.,foot-radius);
    ao=1.-.58*exp(-gap*.39)-.085*band(gap,1.64,.32);
    ao*=1.-.04*band(gap,2.45,.23)+.035*band(gap,2.72,.17);
  }
  // Long fibres catch light at a grazing angle. Flocculation in the paper
  // and fine variations in ink absorption show up at different scales.
  float grainTone=.23*grain.r+.096*variation+.033*dry;
  vec3 paper=vec3(.963,.944,.907)*(1.+grainTone);
  vec3 pigment=ink*(1.+grainTone*1.55+.057*variation);
  if(wall){
    // Visible cut at the join and compression of the printed lower edge.
    pigment=mix(pigment,paper,.42*cut+.017*pleat);
  }
  vec3 radiance=mix(paper,pigment,printed)*illum;
  float turn=lowLight?-1.:1.;
  vec3 ray=vec3(R.x*turn,R.yz);
  float broad=card(ray,vec3(-.9,-.43,.48),vec2(.44,1.63),.88);
  float rim=card(ray,vec3(.7,.08,-.68),vec2(.42,1.44),.58);
  vec3 warm=lowLight?vec3(1.,.734,.497):vec3(1.,.969,.936);
  vec3 cool=lowLight?vec3(.38,.595,.99):vec3(.91,.955,1.);
  if(wall){
    float fibreSheen=(1.+variation*.19+grain.r*.44);
    float coat=printed>.01?.053:.026;
    vec3 shine=warm*coat*broad+cool*(.017*rim+.041*edge);
    radiance+=shine*fibreSheen*smoothstep(.32,2.5,depth)*(.67+.43*h/height);
  }else if(lip){
    radiance+=room(R,.52)*.047+.039*edge;
  }else if(inside){
    // A thin PE liner reflects the opening, not the outside room.
    radiance+=opening(R,max(0.,depth))*(.036+.074*edge)*warm;
  }else radiance+=room(R,.71)*.008;
  if(wall&&finish==3){
    float fresnel=.046+.46*edge;
    vec3 clear=room(R,.118)*fresnel;
    radiance=mix(radiance,radiance*.86+clear*1.75,mark);
    radiance+=.013*length(relief);
  }
  if(wall&&(finish==1||finish==2)){
    vec3 metal=finish==1?vec3(.985,.561,.159):vec3(.897,.928,.967);
    // Keep narrow bright, neutral cores in the foil. A slight relief in
    // the mask breaks up reflections at the edge of a stamped stroke.
    vec3 foil=room(R,.12)*mix(metal,vec3(1.),.039+.5*edge);
    foil+=(.046+.056*illum)*metal;
    foil*=1.+grainTone*1.33+variation*.15;
    radiance=mix(radiance,foil,mark);
  }
  // Preserve highlight detail under the white softbox.
  vec3 c=max(vec3(0.),radiance*max(ao,.05));
  vec3 tail=max(vec3(0.),c-.655);
  c=min(c,vec3(.655))+.344*(1.-exp(-tail/.392));
  pixel=vec4(pow(c,vec3(1./2.2)),1.);
}`

function orientation(pose:Pose) {
  const rad=Math.PI/180,a=rad*pose.yaw,b=rad*pose.tilt
  const ca=Math.cos(a),sa=Math.sin(a),cb=Math.cos(b),sb=Math.sin(b)
  // Columns are the rotated right, up and front directions.
  return [
    ca,sb*sa,-cb*sa,
    0,cb,sb,
    sa,-sb*ca,cb*ca,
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
export function createStudio(mesh:CupMesh,onLost?:()=>void){
  return openStudioContext(vertex,fragment,onLost,({gl,program,surface,texture,uniform})=>{
    const buffer=gl.createBuffer(),index=gl.createBuffer()
    if(!buffer||!index)throw Error('立体を描画できません。')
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
    const pose=uniform('basis'),view=uniform('camera'),colour=uniform('ink'),finish=uniform('finish')
    const light=uniform('lowLight'),knockout=uniform('knockout'),receiver=uniform('receiver')
    const d=mesh.dimensions
    gl.uniform1f(uniform('aperture'),d.rim/2-2*d.rollRadius)
    gl.uniform4f(uniform('shape'),d.height,d.rollRadius,d.floorInset,d.base/2)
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
        gl.uniformMatrix3fv(pose,false,orientation(p))
        gl.uniform3f(view,mesh.span/(magnify?1.84:1),ruler?0:1/(mesh.span*6.1),ruler?0:-.004)
        gl.uniform3f(colour,...rgb.map(v=>(v/255)**2.2) as [number,number,number])
        gl.uniform1i(light,lowLight?1:0)
        gl.uniform1i(knockout,mask.knockout?1:0)
        gl.uniform1i(finish,({matte:0,gold:1,silver:2,gloss:3})[kind])
        gl.clear(gl.COLOR_BUFFER_BIT|gl.DEPTH_BUFFER_BIT)
        gl.uniform1i(receiver,0)
        gl.drawElements(gl.TRIANGLES,mesh.triangles.length,gl.UNSIGNED_SHORT,0)
        if(!ruler&&!magnify&&p.tilt>0&&p.tilt<90){
          gl.uniform1i(receiver,1)
          gl.drawArrays(gl.TRIANGLES,0,3)
        }
        if(gl.isContextLost()||gl.getError()!==gl.NO_ERROR)throw Error('立体描画を完了できません')
        ctx.clearRect(0,0,size,size)
        ctx.drawImage(surface,0,0)
      },
    }
  })
}

// Two finishes use one mesh, lens, light and sample print. Nothing in
// this file reads a product catalogue, a picked image or a price.
import { pouchMesh } from './pouch'
import { openStudioContext, paperTexture } from './render'
import type { Pose } from './geometry'

const vertex=`#version 300 es
precision highp float;
layout(location=0) in vec3 xyz;
layout(location=1) in vec3 normal;
layout(location=2) in vec2 sheet;
layout(location=3) in float shade;
layout(location=4) in float face;
uniform mat3 basis;
uniform float crop;
out vec3 position;
out vec3 direction;
out vec2 uv;
out float ao;
flat out float panel;
void main(){
  vec3 p=basis*xyz;
  position=p;
  direction=basis*normal;
  uv=sheet;
  panel=face;
  ao=shade;
  gl_Position=vec4(p.xy*crop/132.,-.0037*p.z,1.-p.z/1160.);
}`

const fragment=`#version 300 es
precision highp float;
in vec3 position;
in vec3 direction;
in vec2 uv;
in float ao;
flat in float panel;
out vec4 colour;
uniform bool metallic;
uniform bool neutral;
uniform mat3 basis;
uniform vec2 lightTurn;
uniform sampler2D grainMap;
uniform sampler2D printMap;
float saturate(float a){return clamp(a,0.,1.);}
float sq(float v){return v*v;}
float spot(float a,float centre,float sigma){return exp(-sq((a-centre)/sigma));}
float box(float value,float halfWidth,float blur){
  return 1.-smoothstep(halfWidth-blur,halfWidth+blur,abs(value));
}
float softbox(vec3 ray,vec3 centre,vec2 wh,float blur){
  vec3 axis=normalize(centre);
  vec3 right=normalize(vec3(axis.z,0.,-axis.x));
  vec3 up=cross(axis,right);
  float d=max(dot(ray,axis),.001);
  return box(dot(ray,right)/d,wh.x,blur)*box(dot(ray,up)/d,wh.y,blur);
}
vec3 studio(vec3 r,float blur){
  // Silver film reflects continuous gradients interrupted by long soft
  // lights and black cards. The lighting stays in the room during turns.
  float floor=.085+.54*(1.-smoothstep(-.65,.29,r.y));
  float ceiling=.36*smoothstep(-.12,.84,r.y);
  float window=softbox(r,vec3(-.54,.03,.93),vec2(.52,.43),blur+.29);
  float strip=softbox(r,vec3(.89,-.16,.31),vec2(.162,1.08),blur+.09);
  float side=softbox(r,vec3(-.77,-.15,-.51),vec2(.21,1.3),blur+.12);
  float fill=softbox(r,vec3(.16,.61,.84),vec2(.57,.27),blur+.19);
  float black=softbox(r,vec3(.28,-.31,.98),vec2(.27,.45),blur+.15);
  float rail=softbox(r,vec3(-.08,-.58,.67),vec2(1.63,.088),blur+.08);
  float horizon=box(r.y+.04,.085,.16+blur);
  vec3 base=vec3(floor+ceiling)*vec3(1.,.982,.952);
  base*=1.-.86*black;
  base*=1.-.16*horizon;
  base+=vec3(.132,.14,.162)*smoothstep(.08,.8,-r.x)*(1.-.56*r.y);
  return base+vec3(1.,.978,.932)*(.82*window+.62*rail+.77*side)+
    vec3(.915,.957,1.)*(1.14*strip+.78*fill);
}
vec3 rotateLight(vec3 d){
  return vec3(lightTurn.x*d.x-lightTurn.y*d.z,d.y,lightTurn.y*d.x+lightTurn.x*d.z);
}
void main(){
  // These coordinates are fixed on the printed film, including the ribs.
  vec2 mm=uv*vec2(panel<1.5?134.:53.,169.);
  float y=mm.y,edge=min(mm.x,134.-mm.x);
  bool body=panel<1.5;
  bool side=panel>1.5&&panel<3.5;
  float end=169.-y;
  float crown=1.-smoothstep(10.2,11.4,y);
  float weld=body?max(crown,1.-smoothstep(4.29,5.13,edge)):0.;
  if(body)weld=max(weld,1.-smoothstep(3.47,4.,end));
  float ribs=sin(10.85*y+sin(mm.x*.48)*.09);
  float crossgrain=sin(9.32*mm.x+.1*sin(y*1.3));
  float emboss=weld*(crown>.0?ribs:crossgrain);
  float crease=spot(y,10.91,.22)+.66*spot(y,23.4,.43)+.34*spot(y,26.42,.29);
  if(body)crease+=.54*spot(edge,4.35,.27)+.53*spot(end,3.78,.42);
  vec3 micro=texture(grainMap,mm/52.).rgb-.5;
  vec3 fine=texture(grainMap,mm*vec2(.013,.055)).rgb-.5;
  float mottle=texture(grainMap,mm/128.).a-.5;
  vec3 V=normalize(vec3(0.,0.,1160.)-position);
  vec3 N=normalize(direction);
  // Put an extra line of pressure on either side of the seal. Its fine
  // ribs and brushed grain contribute to the normal, never to the camera.
  vec2 warp=vec2(sin(mm.x*.66+y*.19)+sin(mm.x*.22-y*.48),
    cos(y*.62+mm.x*.13)+sin(y*.44-mm.x*.27));
  vec2 bumps=vec2(micro.g,fine.b)*.049+warp*.0035;
  bumps.x+=crossgrain*weld*.027;
  bumps.y+=emboss*.065+crease*.06;
  N=normalize(N+basis*vec3(bumps,0.));
  vec3 R=rotateLight(reflect(-V,N));
  vec3 L=normalize(vec3(-.62,.74,.91));
  vec3 worldN=rotateLight(N);
  float mainLight=dot(worldN,L);
  float diffuse=.5*(mainLight+sqrt(mainLight*mainLight+.039));
  float backlight=saturate(dot(worldN,normalize(vec3(.93,.42,-.71))));
  float fresnel=pow(1.-saturate(dot(N,V)),4.);
  vec3 radiance=studio(R,.26+.11*weld);
  float front=body?1.:0.;
  float press=1.-.15*crease*front+.014*emboss;
  vec3 illumination=vec3(.112,.118,.141)+1.12*diffuse+.25*backlight;
  float under=1.;
  if(side)under*=.43+.43*smoothstep(.0,.79,abs(uv.x-.5)*2.);
  if(panel>3.5&&panel<4.5)under*=.62;
  float tooth=1.+micro.r*.16+fine.r*.089+mottle*.031;
  vec3 brushed=vec3(.808,.821,.829)*radiance*(1.-.35*weld);
  brushed+=illumination*(.062+.174*weld);
  brushed+=vec3(.117,.114,.115)*weld;
  vec3 mineral=neutral?vec3(.448,.454,.452):vec3(.136,.211,.292);
  float sheen=softbox(R,vec3(-.63,.28,.64),vec2(.86,.18),.24);
  vec3 coating=illumination*mineral+studio(R,.224)*(.112+.116*fresnel)+.246*sheen;
  coating*=.95-.09*weld;
  if(body&&!neutral){
    float accent=1.-smoothstep(2.85,3.32,y);
    coating=mix(coating,vec3(.875,.798,.107)*illumination,accent);
  }
  vec3 foil=mix(coating,brushed,metallic?1.:0.);
  foil+=vec3(.041)*fresnel;
  // Printed black has a different roughness from the foil under it.
  vec2 paperUV=uv;
  if(side)paperUV=vec2(panel<2.5?uv.x:1.-uv.x,uv.y);
  vec2 p=vec2((min(panel,2.)+paperUV.x)/3.,paperUV.y);
  float ink=texture(printMap,p).a;
  if(panel>3.5)ink=0.;
  vec3 carbon=vec3(.008,.008,.009)*illumination+.024*studio(R,.134)+fresnel*.11+(metallic?.019:.087)*sheen;
  vec3 outputLight=mix(foil,carbon,ink)*press*tooth*ao*under;
  vec3 c=max(vec3(0.),outputLight);
  vec3 above=max(vec3(.0),c-.59);
  c=min(c,vec3(.59))+.407*(1.-exp(-above/.51));
  colour=vec4(pow(c,vec3(1./2.2)),1.);
}`

function studyArtwork(logo:HTMLImageElement){
  const plate=document.createElement('canvas')
  const width=1072,height=1352
  plate.width=3*width
  plate.height=height
  const ink=plate.getContext('2d')
  if(!ink)throw Error('見本を印刷できません。')
  ink.imageSmoothingQuality='high'
  ink.textBaseline='middle'
  ink.textAlign='center'
  const wordmark=(x:number,y:number,w:number)=>{
    const h=w*logo.naturalHeight/logo.naturalWidth
    ink.drawImage(logo,x-w*.5,y-h*.5,w,h)
  }
  wordmark(width*.5,491,951)
  ink.font='600 27px Arial, sans-serif'
  ink.fillText('C O F F E E    S E R I E S',width*.5,1119)
  ink.font='27px Arial, sans-serif'
  ink.fillText('Whole bean     /     200 g',width*.5,1164)
  ink.save()
  ink.translate(width*1.5,624)
  ink.lineWidth=3.7
  for(let i=0;i<30;i++){
    ink.rotate(Math.PI/15)
    ink.beginPath()
    ink.ellipse(0,-140,47,120,.33,0,Math.PI*2)
    ink.stroke()
  }
  ink.restore()
  wordmark(width*1.5,1122,208)
  ink.font='500 15px Arial, sans-serif'
  ink.fillText('P A C K A G I N G    S T U D I O',width*1.5,1195)
  ink.save()
  ink.translate(width*2.65,height*.718)
  ink.rotate(Math.PI*.5)
  ink.scale(1,width/424)
  ink.font='500 29px Arial, sans-serif'
  ink.fillText('C O F F E E     /     2 0 0 g',0,0)
  ink.restore()
  return plate
}

export const sampleAngle:Pose={yaw:341,tilt:-7}
function rotation(p:Pose){
  const rad=Math.PI/180,a=p.yaw*rad,b=p.tilt*rad
  const ca=Math.cos(a),sa=Math.sin(a),cb=Math.cos(b),sb=Math.sin(b)
  const roll=-.26*ca*cb,cr=Math.cos(roll),sr=Math.sin(roll)
  return [
    cr*ca-sr*sb*sa,sr*ca+cr*sb*sa,-cb*sa,
    -sr*cb,cr*cb,sb,
    cr*sa+sr*sb*ca,sr*sa-cr*sb*ca,cb*ca,
  ]
}

export function createPair(logo:HTMLImageElement,onLost?:()=>void){
  return openStudioContext(vertex,fragment,onLost,({surface,gl,program,texture,uniform})=>{
    const plate=studyArtwork(logo)
    const mesh=pouchMesh()
    const array=gl.createBuffer(),index=gl.createBuffer()
    if(!array||!index)throw Error('立体を描画できません。')
    gl.bindBuffer(gl.ARRAY_BUFFER,array)
    gl.bufferData(gl.ARRAY_BUFFER,mesh.data,gl.STATIC_DRAW)
    for(const [id,count,offset] of [[0,3,0],[1,3,3],[2,2,6],[3,1,8],[4,1,9]]) {
      gl.enableVertexAttribArray(id)
      gl.vertexAttribPointer(id,count,gl.FLOAT,false,4*mesh.stride,4*offset)
    }
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER,index)
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER,mesh.indices,gl.STATIC_DRAW)
    gl.enable(gl.DEPTH_TEST)
    gl.enable(gl.CULL_FACE)
    gl.disable(gl.DITHER)
    const print=texture('printMap',0,false)
    gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,gl.RGBA,gl.UNSIGNED_BYTE,plate)
    gl.generateMipmap(gl.TEXTURE_2D)
    const sheet=texture('grainMap',1,true)
    const {side,data}=paperTexture()
    gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,side,side,0,gl.RGBA,gl.UNSIGNED_BYTE,data)
    gl.generateMipmap(gl.TEXTURE_2D)
    const basis=uniform('basis'),lightTurn=uniform('lightTurn'),crop=uniform('crop')
    const metallic=uniform('metallic'),neutral=uniform('neutral')
    const pixels=mesh.indices.length
    return {
      draw(left:CanvasRenderingContext2D,right:CanvasRenderingContext2D,p:Pose,angle:number,silver:boolean,detail:boolean) {
        const width=left.canvas.width
        if(!width||left.canvas.height!==width||right.canvas.width!==width||right.canvas.height!==width)
          throw Error('同じ大きさで比較できません。')
        if(surface.width!==width*2){
          surface.width=width*2
          surface.height=width
        }
        if(gl.isContextLost()||gl.drawingBufferWidth!==width*2||gl.drawingBufferHeight!==width)
          throw Error('比較表示を準備できません。')
        gl.clear(gl.COLOR_BUFFER_BIT|gl.DEPTH_BUFFER_BIT)
        gl.uniformMatrix3fv(basis,false,rotation(p))
        const a=angle*Math.PI/180
        gl.uniform2f(lightTurn,Math.cos(a),Math.sin(a))
        gl.uniform1i(neutral,silver?1:0)
        gl.uniform1f(crop,detail?1.76:1)
        for(let i=0;i<2;i++){
          gl.viewport(width*i,0,width,width)
          gl.uniform1i(metallic,i===0?1:0)
          gl.drawElements(gl.TRIANGLES,pixels,gl.UNSIGNED_INT,0)
        }
        if(gl.isContextLost()||gl.getError()!==gl.NO_ERROR)throw Error('立体を描画できません。')
        for(const [i,ctx] of [left,right].entries()){
          ctx.clearRect(0,0,width,width)
          ctx.drawImage(surface,width*i,0,width,width,0,0,width,width)
          if(ctx.isContextLost?.())throw Error('比較表示が中断しました。')
        }
      },
      dispose(){
        gl.deleteTexture(print)
        gl.deleteTexture(sheet)
        gl.deleteBuffer(index)
        gl.deleteBuffer(array)
        gl.deleteProgram(program)
      },
    }
  })
}

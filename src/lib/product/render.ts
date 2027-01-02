// Private WebGL surfaces shared by the two material studies. Keep the
// application's visible 2D drawing available when a device rejects WebGL.
export function openStudioContext<T extends {dispose:()=>void}>(
  vertex:string,fragment:string,onLost:(()=>void)|undefined,
  create:(resources:ReturnType<typeof prepare>)=>T,
){
  const surface=document.createElement('canvas')
  const gl=surface.getContext('webgl2',{alpha:true,antialias:true,depth:true,powerPreference:'low-power'})
  if(!gl)throw Error('WebGL 2を使用できません')
  function release(){
    if(onLost)surface.removeEventListener('webglcontextlost',onLost)
    if(gl&&!gl.isContextLost())gl.getExtension('WEBGL_lose_context')?.loseContext()
  }
  try{
    const studio=create(prepare(gl,surface,vertex,fragment))
    if(gl.isContextLost()||gl.getError()!==gl.NO_ERROR)throw Error('素材の準備が中断しました')
    if(onLost)surface.addEventListener('webglcontextlost',onLost,{once:true})
    return {...studio,dispose(){
      try{studio.dispose()}finally{release()}
    }}
  }catch(error){
    release()
    throw error
  }
}

function prepare(gl:WebGL2RenderingContext,surface:HTMLCanvasElement,vertex:string,fragment:string){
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
  const uniform=(name:string)=>gl.getUniformLocation(program,name)
  const texture=(name:string,slot:number,repeat:boolean)=>{
    const value=gl.createTexture()
    if(!value)throw Error('素材の領域を確保できません')
    gl.activeTexture(gl.TEXTURE0+slot)
    gl.bindTexture(gl.TEXTURE_2D,value)
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_S,repeat?gl.REPEAT:gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_T,repeat?gl.REPEAT:gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.LINEAR_MIPMAP_LINEAR)
    gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.LINEAR)
    gl.uniform1i(uniform(name),slot)
    return value
  }
  return {gl,program,surface,texture,uniform}
}

export function paperTexture() {
  // Small seamless patch of pulp and pressed fibres. A fixed seed gives the
  // same sheet at every angle, including in automated view comparisons.
  const side=512, count=side*side, map=new Float32Array(count)
  let seed=7159237
  const rand=()=>((seed=(Math.imul(seed,1664525)+1013904223)>>>0)/4294967296)
  const at=(x:number,y:number)=>((y+side)&511)*side+((x+side)&511)
  for(let i=0;i<count;i++)map[i]=(rand()+rand()-1)*.49
  for(let i=0;i<36500;i++){
    const x=rand()*side,y=rand()*side,theta=rand()*Math.PI
    const dx=Math.cos(theta),dy=Math.sin(theta),length=rand()*8+1
    const value=(rand()-.56)*.39
    for(let k=0;k<length;k++){
      const u=x+dx*k,v=y+dy*k,a=Math.floor(u),b=Math.floor(v),fx=u-a,fy=v-b
      map[at(a,b)]+=value*(1-fx)*(1-fy)
      map[at(a+1,b)]+=value*fx*(1-fy)
      map[at(a,b+1)]+=value*(1-fx)*fy
      map[at(a+1,b+1)]+=value*fx*fy
    }
  }
  // Filter fibre density into a seamless, soft field of pressed pulp.
  const floc=new Float32Array(count)
  const data=new Uint8ClampedArray(count*4)
  for(let i=0;i<count;i++){
    const x=i%side,y=i>>9
    for(let k=-5;k<=5;k++)floc[i]+=map[at(x+k,y)]*(6-Math.abs(k))
  }
  for(let i=0;i<count;i++){
    const x=i%side,y=i>>9
    data[i*4]=128+map[i]*210
    data[i*4+1]=128+(map[at(x-1,y)]-map[at(x+1,y)])*156
    data[i*4+2]=128+(map[at(x,y-1)]-map[at(x,y+1)])*156
    let v=0
    for(let k=-5;k<=5;k++)v+=floc[at(x,y+k)]*(6-Math.abs(k))
    data[i*4+3]=128+v*1.6
  }
  return {side,data:new Uint8Array(data.buffer)}
}

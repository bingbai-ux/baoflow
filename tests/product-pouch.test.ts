import assert from 'node:assert/strict'
import test from 'node:test'
import { pouchMesh } from '../src/lib/product/pouch'

// The drawing is illustrative. Check its topology and coordinates, not sizes.
const mesh=pouchMesh()
const {data,indices,stride,ranges}=mesh
const count=data.length/stride
const faces=['front','back','left','right','sole','top']
const axis=[2,2,0,0,1,1], outward=[1,-1,-1,1,-1,1]
const at=(zone:number,x:number,y:number)=>ranges[zone].offset+y*(ranges[zone].cols+1)+x
const value=(i:number,k:number)=>data[i*stride+k]
function area(a:number,b:number,c:number,normal:number) {
  const x=(normal+1)%3,y=(normal+2)%3
  return (value(b,x)-value(a,x))*(value(c,y)-value(a,y))-
    (value(c,x)-value(a,x))*(value(b,y)-value(a,y))
}

test('each pouch grid has finite attributes, unit outward normals and in-range outward triangles',()=>{
  assert.equal(stride,10)
  assert.equal(ranges.length,faces.length)
  assert.ok(Number.isSafeInteger(count)&&count>0)
  assert.ok(data.every(Number.isFinite))
  assert.ok(indices instanceof Uint32Array)
  let start=0,cursor=0
  const used=new Uint8Array(count)
  for(const [zone,{offset,cols,rows}] of ranges.entries()){
    assert.equal(offset,start)
    assert.ok([cols,rows].every(n=>Number.isInteger(n)&&n>0))
    const end=start+(cols+1)*(rows+1)
    assert.ok(end<=count)
    for(let i=start;i<end;i++){
      assert.equal(value(i,9),zone)
      assert.ok(Math.abs(Math.hypot(value(i,3),value(i,4),value(i,5))-1)<1e-6)
      assert.ok(value(i,3+axis[zone])*outward[zone]>0,faces[zone]+' normal '+i)
      for(let k=6;k<=8;k++)assert.ok(value(i,k)>=0&&value(i,k)<=1)
    }
    for(let t=0;t<cols*rows*2;t++,cursor+=3){
      const a=indices[cursor],b=indices[cursor+1],c=indices[cursor+2]
      assert.ok(a>=start&&a<end&&b>=start&&b<end&&c>=start&&c<end)
      used[a]=used[b]=used[c]=1
      assert.ok(outward[zone]*area(a,b,c,axis[zone])>0,faces[zone]+' triangle '+t)
    }
    start=end
  }
  assert.equal(start,count)
  assert.equal(cursor,indices.length)
  assert.ok(used.every(n=>n===1))
})

test('front and back artwork read left to right from their own side, with the crown at the top',()=>{
  for(const zone of [0,1]){
    const {cols,rows}=ranges[zone]
    const sign=zone===0?1:-1 // A half turn reverses horizontal position only.
    for(let y=0;y<=rows;y++)for(let x=0;x<=cols;x++){
      const i=at(zone,x,y)
      assert.equal(value(i,6),Math.fround(zone===0?x/cols:1-x/cols))
      assert.equal(value(i,7),Math.fround(y/rows))
      if(x)assert.ok(sign*(value(i,0)-value(i-1,0))*(value(i,6)-value(i-1,6))>0)
      if(y)assert.ok(value(i,1)<value(i-cols-1,1))
    }
  }
})

test('welding coincident positions leaves exactly two opposite uses of every edge',t=>{
  const lookup=new Map<string,number>()
  const ids=new Uint32Array(count)
  for(let i=0;i<count;i++){
    const xyz=[value(i,0),value(i,1),value(i,2)].join(',')
    if(!lookup.has(xyz))lookup.set(xyz,lookup.size)
    ids[i]=lookup.get(xyz)!
  }
  const edges=new Map<number,number>()
  assert.ok(Number.isSafeInteger(lookup.size**2))
  for(let t=0;t<indices.length;t+=3)for(let j=0;j<3;j++){
    const source=indices[t+j],a=ids[source],b=ids[indices[t+(j+1)%3]]
    assert.notEqual(a,b)
    const key=Math.min(a,b)*lookup.size+Math.max(a,b)
    const direction=a<b?1:-1, seen=edges.get(key)
    if(seen===undefined)edges.set(key,direction*(source+1))
    else{
      assert.equal(Math.sign(seen),-direction,'reversed or multiply used edge at vertex '+source)
      edges.set(key,0)
    }
  }
  const unmatched=faces.map(()=>0)
  for(const seen of edges.values())if(seen)unmatched[value(Math.abs(seen)-1,9)]++
  if(unmatched.some(n=>n>0)) {
    let gap=0
    for(const side of [2,3])for(let j=0;j<=ranges[5].rows;j++){
      const a=at(side,j,0),b=at(5,side===2?0:ranges[5].cols,j)
      gap=Math.max(gap,Math.hypot(value(a,0)-value(b,0),value(a,1)-value(b,1),value(a,2)-value(b,2)))
    }
    t.diagnostic('largest top-to-side distance in preview coordinates: '+gap)
  }
  assert.deepEqual(unmatched,faces.map(()=>0),'unpaired edges on '+faces.join(', '))
})

test('the two printed panels are separated throughout their common projected triangulation',t=>{
  const {cols,rows,offset}=ranges[0],back=ranges[1]
  assert.equal(back.cols,cols)
  assert.equal(back.rows,rows)
  const length=(cols+1)*(rows+1)
  let gap=Infinity
  for(let j=0;j<length;j++){
    const a=offset+j,b=back.offset+j
    assert.equal(value(a,0),value(b,0))
    assert.equal(value(a,1),value(b,1))
    assert.ok(value(a,2)>value(b,2),'panel contact at vertex '+j)
    gap=Math.min(gap,value(a,2)-value(b,2))
  }
  const block=cols*rows*6
  // Reversing the winding swaps the two triangles emitted per cell.
  for(let i=0;i<block;i+=3){
    const reverse=block+(i%6===0?i+3:i-3)
    for(let k=0;k<3;k++)assert.equal(indices[i+k]-offset,indices[reverse+(3-k)%3]-back.offset)
    assert.ok(area(indices[i],indices[i+1],indices[i+2],2)>0)
  }

  // The simple XY boundary and consistently oriented triangles rule out
  // overlapping panel cells. Inside each common triangle the Z gap is a
  // convex combination of its three positive vertex gaps. This does not
  // exclude intersections with the gussets, top or sole.
  const loop:number[]=[]
  for(let x=0;x<cols;x++)loop.push(at(0,x,0))
  for(let y=0;y<rows;y++)loop.push(at(0,cols,y))
  for(let x=cols;x>0;x--)loop.push(at(0,x,rows))
  for(let y=rows;y>0;y--)loop.push(at(0,0,y))
  for(let i=0;i<loop.length;i++)for(let j=i+2;j<loop.length;j++){
    if(i===0&&j===loop.length-1)continue
    const a=loop[i],b=loop[i+1],c=loop[j],d=loop[(j+1)%loop.length]
    const separate=(k:number)=>Math.max(value(a,k),value(b,k))<Math.min(value(c,k),value(d,k))||
      Math.max(value(c,k),value(d,k))<Math.min(value(a,k),value(b,k))
    if(separate(0)||separate(1))continue
    assert.ok(area(a,b,c,2)*area(a,b,d,2)>0||area(c,d,a,2)*area(c,d,b,2)>0)
  }
  t.diagnostic('minimum front-to-back Z separation in preview coordinates: '+gap)
})

test('neither side fold cuts through a printed panel as the pouch opens',()=>{
  // A strict edge crossing puts the segment ends on opposite sides of
  // the triangle and all three triangle edges on one side of the segment.
  // This deliberately excludes contact along the sealed seams.
  function orient(a:number,b:number,c:number,d:number){
    const ux=value(b,0)-value(a,0),uy=value(b,1)-value(a,1),uz=value(b,2)-value(a,2)
    const vx=value(c,0)-value(a,0),vy=value(c,1)-value(a,1),vz=value(c,2)-value(a,2)
    return (uy*vz-uz*vy)*(value(d,0)-value(a,0))+
      (uz*vx-ux*vz)*(value(d,1)-value(a,1))+(ux*vy-uy*vx)*(value(d,2)-value(a,2))
  }
  function cuts(i:number,j:number){
    const a=indices[j],b=indices[j+1],c=indices[j+2]
    for(let k=0;k<3;k++){
      const p=indices[i+k],q=indices[i+(k+1)%3]
      if(orient(a,b,c,p)*orient(a,b,c,q)>=0)continue
      const sign=orient(p,q,a,b)
      if(sign*orient(p,q,b,c)>0&&sign*orient(p,q,c,a)>0)return true
    }
    return false
  }

  // Index only the two folded sides. Each panel triangle visits the
  // overlapping bins once, independent of the resolution of the two grids.
  const bins=new Map<string,number[]>()
  const seen=new Uint32Array(indices.length/3)
  const crossings=[[0,0],[0,0]]
  function scan(start:number,end:number,side:boolean){
    for(let i=start;i<end;i+=3){
      const a=indices[i],b=indices[i+1],c=indices[i+2]
      const low=(k:number)=>Math.floor(Math.min(value(a,k),value(b,k),value(c,k))/2)
      const high=(k:number)=>Math.floor(Math.max(value(a,k),value(b,k),value(c,k))/2)
      const x1=high(0),y1=high(1),z1=high(2)
      for(let x=low(0);x<=x1;x++)for(let y=low(1);y<=y1;y++)for(let z=low(2);z<=z1;z++){
        const key=[x,y,z].join(',')
        const candidates=bins.get(key)
        if(side){
          if(candidates)candidates.push(i)
          else bins.set(key,[i])
        }else if(candidates)for(const j of candidates){
          if(seen[j/3]===i+1)continue
          seen[j/3]=i+1
          if(cuts(i,j)||cuts(j,i))crossings[value(a,9)][value(indices[j],9)-2]++
        }
      }
    }
  }
  const size=(zone:number)=>6*ranges[zone].cols*ranges[zone].rows
  const panels=size(0)+size(1)
  scan(panels,panels+size(2)+size(3),true)
  scan(0,panels,false)
  assert.deepEqual(crossings,[[0,0],[0,0]],'crossing triangle pairs by [front,back] × [left,right]')
})

test('rebuilding the pouch reproduces all geometry and print inputs for the same viewing angle',()=>{
  const again=pouchMesh()
  assert.deepEqual(again.ranges,ranges)
  assert.equal(again.stride,stride)
  assert.equal(again.data.length,data.length)
  assert.equal(again.indices.length,indices.length)
  assert.ok(again.data.every((v,i)=>Object.is(v,data[i])))
  assert.ok(again.indices.every((v,i)=>v===indices[i]))
})

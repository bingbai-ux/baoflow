// Test-only ingress for the synthetic independent technical review. The
// authenticated case must still supply its own order, lots and release records.
import {closeSync,constants,fstatSync,lstatSync,openSync,readFileSync,unlinkSync,writeFileSync} from 'node:fs'
import {isDeepStrictEqual as same} from 'node:util'
import {issuerPath} from './hq-portal-issuer.mjs'
import {bindCupAllocation} from '../src/lib/product/quality-quote.ts'

// Simulate the two independent readers. No private #9 table access or
// review inferred from a factory's public aggregate count.
/** @typedef {import('../src/lib/product/quality-quote.ts').CupQualitySource} Quality */
/** @typedef {NonNullable<Awaited<ReturnType<Quality['allocated']>>>[number]} Allocation */
/** @param {Parameters<Quality['allocated']>[0]} scope
 * @param {()=>Omit<Allocation,'selected'>|null} link
 * @param {()=>Allocation['selected']|null} retained */
export function exerciseAllocation(scope,link,retained){
  const assigned={...scope,role:/** @type {const} */('sales')}
  const first=new AbortController(),second=new AbortController()
  return bindCupAllocation({
    async allocation(request){
      if(!same(request,scope))return null
      const record=link()
      if(!record)return null
      const {orderId,reviewId,factoryId,revision,kind,unit,decision}=record
      return {scope:assigned,complete:true,invalidated:first.signal,rows:[{
        allocation:{order_id:orderId,review_id:reviewId},
        review:{id:reviewId,factory_id:factoryId,revision,kind,unit,decision},
      }]}
    },
    async retained(request){
      if(!same(request,scope))return null
      const selected=retained()
      return selected?{scope:assigned,complete:true,invalidated:second.signal,rows:[structuredClone(selected)]}:null
    },
  })
}

const file=()=>issuerPath()+'-quality'
function valid(ok){
  if(!ok)throw Error('Expected the current isolated purchase and technical assignment')
}
function load(path){
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW)
  try{
    const info=fstatSync(fd)
    valid(info.isFile()&&info.nlink===1&&info.size>0&&info.size<100000&&
      info.uid===process.getuid?.()&&!(info.mode&0o077))
    const value=readFileSync(fd,'utf8')
    valid(Buffer.byteLength(value)===info.size)
    return value
  }finally{closeSync(fd)}
}
export async function withQualityScreen(records,show){
  const path=file(),body=JSON.stringify(records)
  writeFileSync(path,body,{flag:'wx',mode:0o600})
  const expected=lstatSync(path)
  try{await show()}finally{
    const actual=lstatSync(path)
    valid(actual.ino===expected.ino&&actual.dev===expected.dev&&load(path)===body)
    unlinkSync(path)
  }
}

// Factory-screen only. Hold the exact supplier sheet used for V1 and V2,
// independent of technical approval of the manufacturing lot.
/** @type {import('../src/lib/product/purchase-spec.tsx').ResolvePurchaseSpec} */
export const specExercise=async({actorId,orderId,key,agreementRevision})=>{
  const path=file()
  if(!lstatSync(path,{throwIfNoEntry:false}))return null
  const body=load(path)
  const {scope,spec,withdrawn,material}=JSON.parse(body)
  valid(spec&&same({actorId,dealId:key.dealId,orderId},scope)&&spec.actorId===actorId&&
    spec.orderId===orderId&&spec.agreementRevision===agreementRevision&&same(spec.link.key,key))
  const {original,decision,link,product,packing}=spec
  valid(material?.key?.actorId===actorId&&material.key.orderId===orderId&&
    material.key.agreementRevision===agreementRevision&&material.key.dealId===key.dealId)
  const guard=new AbortController()
  if(withdrawn)guard.abort()
  function current(){
    if(!guard.signal.aborted&&load(path)!==body)guard.abort()
    return !guard.signal.aborted
  }
  return {actorId,orderId,agreementRevision,link,product,packing,invalidated:guard.signal,
    async materials(request){
      return current()&&same(request,material.key)?{...structuredClone(material),invalidated:guard.signal}:null
    },
    catalog:{
      async forQuote(request){return current()&&same(request,key)?[link]:null},
      async read(id){
        return current()&&id===original.id?
          {original:{...original,pdf:Uint8Array.from(Buffer.from(original.pdf,'base64'))},decision}:null
      },
    }}
}

/** @returns {{originals:import('../src/lib/product/quality.ts').ReadQualityOriginals,
 * source:import('../src/lib/product/quality.ts').CupQualitySource}|null} */
export function qualityExercise(actorId,dealId,orderId){
  const path=file()
  if(!lstatSync(path,{throwIfNoEntry:false}))return null
  const body=load(path)
  const {scope,allocation,selected,current,originals,renewal,authority,stage}=JSON.parse(body)
  valid(same({actorId,dealId,orderId},scope))
  // Before manufacturing there is a registered print but no inspected lot.
  if(stage==='print-only')return null
  valid(allocation.orderId===orderId&&
    selected.target.key.dealId===dealId&&current.target.key.dealId===dealId)
  const match=req=>same(req,scope)&&load(path)===body
  return {
    async originals(req){
      return match({actorId:req.actorId,dealId:req.purchase.dealId,orderId:req.purchase.orderId})?originals:null
    },
    source:{
      allocated:exerciseAllocation(scope,()=>match(scope)?allocation:null,()=>match(scope)?selected:null),
      async current(req){return same(req,{actorId,target:current.target})&&load(path)===body?[current]:null},
      async reapproval(req){return match(req)&&renewal?[renewal]:null},
      async authority(req){return match(req)&&authority?[authority]:null},
    },
  }
}

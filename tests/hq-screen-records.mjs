// Test-only ingress for the synthetic independent technical review. The
// authenticated case must still supply its own order, lots and release records.
import {closeSync,constants,fstatSync,lstatSync,openSync,readFileSync,unlinkSync,writeFileSync} from 'node:fs'
import {isDeepStrictEqual as same} from 'node:util'
import {issuerPath} from './hq-portal-issuer.mjs'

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

/** @returns {{originals:import('../src/lib/product/quality.ts').ReadQualityOriginals,
 * source:import('../src/lib/product/quality.ts').CupQualitySource}} */
export function qualityExercise(actorId,dealId,orderId){
  const path=file(),body=load(path)
  const {scope,allocation,current,originals,renewal,authority}=JSON.parse(body)
  valid(same({actorId,dealId,orderId},scope)&&allocation.orderId===orderId&&
    allocation.selected.target.key.dealId===dealId&&current.target.key.dealId===dealId)
  const match=req=>same(req,scope)&&load(path)===body
  return {
    async originals(req){
      return match({actorId:req.actorId,dealId:req.purchase.dealId,orderId:req.purchase.orderId})?originals:null
    },
    source:{
      async allocated(req){return match(req)?[allocation]:null},
      async current(req){return same(req,{actorId,target:current.target})&&load(path)===body?[current]:null},
      async reapproval(req){return match(req)&&renewal?[renewal]:null},
      async authority(req){return match(req)&&authority?[authority]:null},
    },
  }
}

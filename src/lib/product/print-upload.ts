import {createHash} from 'node:crypto'
import {isDeepStrictEqual as same} from 'node:util'
import type {SupabaseClient} from '@supabase/supabase-js'
import {artworkDigest, artworkId, MAX_ARTWORK_BYTES} from '../process/artwork'
import {openCustomerPrintForm, readCustomerPrintValidity, type CustomerProofKey} from './customer-proof'
import {versionLabel} from './proof-history'
import type {CustomerPrintSource, ReadActiveCupPrint} from './submission'

// #9 supplies the actor from getUser, the digest of the actual upload and
// the deterministic file ID it already uses for this exact request.
type Receipt=Omit<CustomerProofKey,'proofId'> & Readonly<{
  actorId:string; requestId:string; fileId:string; version:string; digest:string
}>
type Reviewed=Readonly<{
  mode:'submission'|'receipt'; companyId:string; previousProofId:string|null; originals:CustomerPrintSource
}>

// Server composition only. Resolve the scope and displayed predecessor from
// the original review, never from a form flag or just the latest proof.
// 'ordinary' is a positive classification of a different existing workflow,
// not the absence of a grant. Missing or ambiguous records must return null.
export type ResolvePrintUpload=(db:SupabaseClient,receipt:Receipt)=>Promise<Reviewed|'ordinary'|null>

const held={state:'held'} as const
const id=(v:unknown)=>typeof v==='string'&&artworkId.test(v)
const hash=(bytes:Uint8Array)=>createHash('sha256').update(bytes).digest('hex')
type Active=NonNullable<Awaited<ReturnType<ReadActiveCupPrint>>>[number]

// No client upload permission, service key, file write or proof decision is
// created here. Keep this object on the server for one POST only.
export async function openPrintUpload(db:SupabaseClient,request:Receipt,form:FormData,
  bytes:Uint8Array,resolve:ResolvePrintUpload){
  if(typeof window!=='undefined'||typeof resolve!=='function')return held
  try{
    const input={...request}
    const {actorId,dealId,orderId,variantId,specRevision,requestId,fileId,version,digest}=input
    const {data,error}=await db.auth.getUser()
    if(error||![actorId,dealId,orderId,variantId,specRevision,requestId,fileId].every(id)||data.user?.id!==actorId)return held
    const selected=await resolve(db,{...input})
    if(!same(request,input)||!selected)return held
    if(selected==='ordinary')return {state:'ordinary'} as const
    const {mode,companyId,previousProofId,originals}=selected
    if(!id(companyId)||(previousProofId!==null&&!id(previousProofId))||previousProofId===fileId||
       !(bytes instanceof Uint8Array)||bytes.length>MAX_ARTWORK_BYTES||!artworkDigest.test(digest)||hash(bytes)!==digest)return held
    const key={dealId,orderId,variantId,specRevision}
    const displayed={...key,actorId,companyId,proofId:previousProofId}
    const signal=originals.invalidated
    const current=()=>signal instanceof AbortSignal&&!signal.aborted&&originals.invalidated===signal&&same(request,input)&&
      form.get('requestId')===requestId&&form.get('dealId')===dealId&&form.get('orderId')===orderId&&
      form.get('variantId')===variantId&&form.get('revision')===specRevision&&versionLabel(form.get('version'))===version
    if(!current())return held
    let pin:Active|undefined
    const source:CustomerPrintSource={...originals,
      async active(target){
        const rows=await originals.active(target)
        if(rows?.length!==1||!rows[0].use||!current())return null
        if(!pin)pin=structuredClone(rows[0])
        return same(pin,rows[0])?rows:null
      },
      async submitted(target){
        if(target.actorId!==actorId||target.clientId!==companyId||target.proofId!==fileId)return null
        const record=await originals.submitted(target)
        const after=record?.current
        if(!after?.print||after.print.digest!==digest||after.print.version!==version||
           after.print.artwork.digest!==digest||!after.source.evidence||!current())return null
        const prior=after.source.evidence.link.proof.history[1]?.id??null
        if(prior!==previousProofId)return null
        if(pin){
          const {artwork,adoption,purpose,surface,rights,validFrom,validUntil}=after.print
          if(!same(pin.use,{adoption,purpose,surface,rights,validFrom,validUntil})||!same(pin.artwork,artwork)||
             !same(pin.order,after.source.order)||!same(pin.agreement,after.source.agreement)||
             !same(pin.variant,after.source.variant)||!same(pin.master,after.source.master))return null
        }
        return record
      }}

    // A lost response is resolved against the registered edition. A receipt
    // lookup can never turn into another attempt to write the file.
    async function verified(){
      if(!current())return false
      const result=await readCustomerPrintValidity(db,{...key,proofId:fileId},source)
      return current()&&(result.state==='pending'||result.state==='matched')
    }
    if(mode==='receipt')return await verified()?{state:'registered'} as const:held
    if(mode!=='submission')return held
    const opening=await openCustomerPrintForm(db,displayed,source)
    if(!pin||(await opening.beforeSave(db,form,digest)).state!=='matched'||!current()||hash(bytes)!==digest)return held

    let stage:'stored'|'registration'|'closed'='stored'
    async function beforeRegister(stored:Blob){
      if(stage!=='stored')return false
      stage='closed'
      try{
        if(!current()||!(stored instanceof Blob)||stored.size!==bytes.length||
           hash(new Uint8Array(await stored.arrayBuffer()))!==digest)return false
        // Storage is a separate operation. Re-read the same frozen review,
        // authenticated customer and order before calling #9's register RPC.
        const next=await openCustomerPrintForm(db,displayed,source)
        if(!current()||next.validity.state!==opening.validity.state)return false
        stage='registration'
        return true
      }catch{return false}
    }
    async function afterRegister(registeredId:string){
      if(stage!=='registration')return false
      stage='closed'
      return registeredId===fileId&&await verified()
    }
    return {state:'checked',beforeRegister,afterRegister} as const
  }catch{return held}
}

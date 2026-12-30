'use server'

import { fileProblem, reserve, restoreFile, staffStorage, verifyAndCommit, type StaffFile } from '@/lib/process/staff-file-server'

export async function prepareStaffFile(deal:string,request:string,file:StaffFile){
  try {
    const plan=await reserve(deal,request,file)
    if(!plan.db)return {error:plan.error}
    return {error:null,path:plan.slot.path,stored:!!plan.slot.stamp}
  } catch { return {error:fileProblem()} }
}

export async function finishStaffFile(deal:string,request:string,file:StaffFile){
  try {
    const plan=await reserve(deal,request,file)
    if(!plan.db)return {error:plan.error}
    const result=await verifyAndCommit(plan.db,deal,plan.slot,file.digest,file.size)
    return {error:result.error}
  } catch {return {error:fileProblem()}}
}

export type WithdrawnFile = {id:string;version:number;at:string;name:string;editable:boolean}
export async function withdrawnStaffFiles(deal:string):Promise<{rows:WithdrawnFile[];error:string|null}>{
  const message='取り消した添付を確認できません。再読み込みしてください。'
  try {
    const access=await staffStorage()
    if(!access.db)return {rows:[],error:access.error}
    const {data,error}=await access.db.rpc('phase1_withdrawn_staff_files',{p_deal:deal})
    if(error||!Array.isArray(data)||data.some(f=>!f||typeof f.name!=='string'||typeof f.id!=='string'||
      !Number.isSafeInteger(f.version)||!Number.isFinite(Date.parse(f.at))||typeof f.editable!=='boolean'))
      return {rows:[],error:message}
    return {rows:data.map(({id,version,at,name,editable})=>({id,version,at,name,editable})),error:null}
  }catch{return {rows:[],error:message}}
}
export async function restoreStaffFile(deal:string,id:string,version:number){
  try {return await restoreFile(deal,id,version)}
  catch {return {error:'復元結果を確認できません。添付一覧を読み直してください。'}}
}

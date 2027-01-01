// Imported only by the authenticated, temporary case-page overlay.
// No client-supplied reviewer, host, DB session or decision status.
import {createConnection} from 'node:net'
import {lstatSync} from 'node:fs'
import {createInterface} from 'node:readline'
import {issuerPath} from './hq-portal-issuer.mjs'
import {staffForLeads} from '../src/lib/leads/repository.ts'

function channel(actor,dealId){
  const path=issuerPath()
  const file=lstatSync(path)
  if(!file.isSocket()||file.uid!==process.getuid?.()||(file.mode&0o077)!==0)return null
  return async function request(id,command){
    if(id!==dealId)throw Error('Original case required')
    const socket=createConnection(path)
    socket.setTimeout(25000,()=>socket.destroy())
    const input=createInterface({input:socket})
    try{
      const next=input[Symbol.asyncIterator]().next()
      socket.write(JSON.stringify({actor,dealId,command})+'\n')
      const line=await next
      if(line.done||line.value.length>16384)throw Error('No confirmed review response')
      const response=JSON.parse(line.value)
      if(!response.ok)throw Error('Unconfirmed review')
      return response.value
    }finally{
      input.close()
      socket.destroy()
    }
  }
}

/** @type {import('../src/lib/growth/creative-recheck.ts').ReviewSource} */
export const reviewExercise=async ({actor},dealId)=>{
  const request=channel(actor,dealId)
  if(!request)return null
  return {
    recheck:id=>request(id,null),
    decideRevision:(id,stamp,version,review)=>request(id,{stamp,version,review}),
  }
}

/** @returns {Promise<import('../src/lib/growth/campaign-case.ts').CampaignCaseDisplay>} */
export async function campaignExercise(dealId,actor){
  async function signedIn(){
    const staff=await staffForLeads()
    if(!staff||staff.actor!==actor)return false
    const profile=await staff.db.from('profiles').select('role').eq('id',actor).single()
    return !profile.error&&profile.data?.role==='admin'
  }
  // The closure on the case page captures both IDs. Resolve the current
  // login again, including after the accounting read. The private server
  // checks assignment and deal scope with the same authenticated identity.
  if(!await signedIn())return {state:'hidden'}
  const request=channel(actor,dealId)
  if(!request)return {state:'hidden'}
  const result=await request(dealId,'campaign')
  if(!await signedIn())return {state:'hidden'}
  return result
}

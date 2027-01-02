// Only the disposable server issuer connects to the authenticated exercise.
// No client-supplied reviewer, host, DB session or decision status.
import {createConnection} from 'node:net'
import {lstatSync} from 'node:fs'
import {createInterface} from 'node:readline'
import {issuerPath} from './hq-portal-issuer.mjs'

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

/** @type {import('../src/lib/growth/campaign-case.ts').CampaignSummarySource} */
export const campaignExercise=async({actor},dealId)=>{
  const request=channel(actor,dealId)
  return request?{summary:()=>request(dealId,'campaign')}:null
}

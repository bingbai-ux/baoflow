// Only the isolated HQ page supplies this private appointment. The browser
// cannot select a roster entry, confer authority or acknowledge a task.
import {lstatSync,readFileSync} from 'node:fs'
import {issuerPath} from './hq-portal-issuer.mjs'

export const operationPath=()=>issuerPath()+'-operations'
const uuid=value=>typeof value==='string'&&/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(value)

function sample(file){
  const stat=lstatSync(file,{throwIfNoEntry:false})
  if(!stat)return undefined
  if(!stat.isFile()||stat.nlink!==1||stat.uid!==process.getuid?.()||(stat.mode&0o077)||stat.size>2048)
    throw Error('Private operations appointment required')
  return {body:readFileSync(file,'utf8'),inode:stat.ino,changed:stat.ctimeMs}
}

/** @returns {import('../src/lib/growth/operations-sales.ts').CaseOperations|null|'ordinary'} */
export function operationExercise(actorId,dealId){
  try{
    const file=operationPath(),initial=sample(file)
    // Only absence of a fixture selects the ordinary #9 page. Invalid,
    // missing-scope and unreadable records never switch back to sales.
    if(initial===undefined)return 'ordinary'
    const {assignment:a,stopped,review}=JSON.parse(initial.body)
    if(typeof stopped!=='boolean'||a.state!=='pending'||a.revision!=='isolated-operation-1'||
       ![actorId,dealId,a.clientId,a.requestId,a.taskId].every(uuid)||a.dealId!==dealId||
       a.ownerId!==actorId||a.salesId!==actorId||a.threadId!==a.taskId||a.requestId===a.taskId||
       typeof a.dueAt!=='string'||!Number.isFinite(Date.parse(a.dueAt)))return null
    const revoked=new AbortController()
    const active=()=>{
      if(stopped||revoked.signal.aborted)return false
      try{
        const now=sample(file)
        if(now&&now.inode===initial.inode&&now.changed===initial.changed&&now.body===initial.body)return true
      }catch{ /* Any missing, replaced or unreadable source retires this grant. */ }
      revoked.abort()
      return false
    }
    if(review!==undefined){
      if(stopped||!uuid(review.leadId)||!uuid(review.reviewer)||review.reviewer===actorId||
        !Number.isSafeInteger(review.revision)||!Number.isSafeInteger(review.leadVersion)||
        !['independent','same-draft'].includes(review.dependency))return null
      return {actorId,dealId,async pendingReview(actor,deal){
        if(actor!==actorId||deal!==dealId||!active())return null
        return {actorId,dealId,clientId:a.clientId,requestId:a.requestId,leadId:review.leadId,
          leadVersion:review.leadVersion,revision:review.revision,state:'held',taskId:a.taskId,
          selectedBy:actorId,dependency:review.dependency,invalidated:revoked.signal}
      }}
    }
    return {actorId,dealId,get stopped(){return !active()},
      async current(actor,deal){
        if(actor!==actorId||deal!==dealId||!active())return null
        return {assignment:structuredClone(a),receipt:'none',revoked:revoked.signal}
      }}
  }catch{return null}
}

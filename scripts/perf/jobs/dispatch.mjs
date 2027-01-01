// One in-memory exercise, one retained owner. The owner outlives individual
// workers and dispatch calls, not the parent process. Never attach a service
// queue, pass a PID, or infer shutdown from idle SQL or an empty queue.
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {PGlite} from '@electric-sql/pglite'

/** @typedef {{id:string,owner_id:string,kind:string,request_id:string,source_id:string,revision:string,
 * status:string,attempts:number,lease_until:string}} Lease */
/** @type {WeakMap<PGlite,ReturnType<typeof supervise>>} */
const owners=new WeakMap()
/** @param {string} reason */
const hold=reason=>({state:'hold',reason})

// No inherited settings, credentials, sockets or queue connection. The only
// operation on this private channel is a receipt from this exact child.
const legacy=`
 process.on('message',op=>{
  if(op==='receipt')process.send(process.pid)
  if(op==='stop')process.disconnect()
 })
`

/** @param {PGlite} db */
function supervise(db){
 let revision=0,stopped=false,stopping=false,inUse=false,pinned=false,uncertain=false
 let controller=new AbortController()
 /** @type {import('node:child_process').ChildProcess|null} */
 let child=null
 let exited=Promise.resolve(false)
 /** @type {Lease|null} */
 let receipt=null

 function issue(){
  const version=revision,invalidated=controller.signal
  return ()=>Object.freeze({legacyStopped:stopped&&!child,legacyInUse:Number(inUse),revision:version,invalidated})
 }
 let readCutover=issue()
 async function start(){
  // No launch is possible between the last read and COMMIT. A conflicting
  // request invalidates the read and is never queued for automatic restart.
  if(pinned){controller.abort();return false}
  if(child||inUse||uncertain)return false
  const worker=spawn(process.execPath,['--eval',legacy],{env:{},stdio:['ignore','ignore','ignore','ipc']})
  child=worker
  stopped=stopping=false
  const old=controller
  controller=new AbortController()
  const issued=controller
  revision++
  readCutover=issue()
  worker.on('error',()=>issued.abort())
  exited=new Promise(resolve=>worker.once('close',(code,signal)=>{
   stopped=stopping&&code===0&&signal===null&&!issued.signal.aborted
   child=null
   if(!stopped)issued.abort()
   resolve(stopped)
  }))
  old.abort()
  await once(worker,'spawn')
  return true
 }
 async function stop(){
  if(!child)return stopped
  if(!stopping&&child.connected){stopping=true;child.send('stop')}
  return exited
 }
 // An in-flight handoff remains in use even after the child's clean exit.
 /** @param {()=>Promise<void>} consume */
 async function use(consume){
  if(!child?.connected||stopping||inUse||controller.signal.aborted)throw Error('worker unavailable')
  inUse=true
  try{
   const pid=child.pid,reply=once(child,'message')
   child.send('receipt')
   const answer=await Promise.race([reply,exited.then(()=>null)])
   if(!pid||answer?.[0]!==pid)throw Error('missing worker receipt')
   await consume()
  }catch(error){controller.abort();throw error}
  finally{inUse=false}
 }

 // No caller-supplied identity, no new claim, payload, lease or retry.
 // A read does not authorize clearing the hold, even if the row is found.
 /** @param {...unknown} selection */
 async function lookup(...selection){
  if(selection.length||!uncertain||!receipt)return hold('receipt-unverified')
  const {id,owner_id,kind,request_id,source_id,revision,attempts}=receipt
  try{
   const {rows}=await db.query(`select id::text,request_id,status,attempts from bao_jobs.work
    where id=$1 and owner_id=$2 and kind=$3 and request_id=$4 and source_id=$5 and revision=$6 and attempts=$7`,
   [id,owner_id,kind,request_id,source_id,revision,attempts])
   if(rows.length===1)return {state:'observed',receipt:rows[0]}
  }catch{/* A failed observation cannot authorize another claim. */}
  return hold('receipt-unverified')
 }

 async function claim(){
  if(uncertain)return hold('dispatch-unknown')
  if(pinned)return hold('dispatch-busy')
  const before=readCutover()
  const valid=()=>{
   const current=readCutover()
   return current.revision>0&&current.revision===before.revision&&current.legacyStopped&&
    current.legacyInUse===0&&current.invalidated===before.invalidated&&!before.invalidated.aborted
  }
  if(!valid())return hold('cutover-unverified')
  const changed=new Error('cutover changed')
  pinned=true
  receipt=null
  try{
   const result=await db.transaction(async tx=>{
    if(!valid())throw changed
    /** @type {{rows:Lease[]}} */
    const {rows}=await tx.query(`select id::text,owner_id,kind,request_id,source_id,revision::text,
     status,attempts,lease_until::text from bao_jobs.claim_dispatch()`)
    if(!valid())throw changed
    if(!rows.length)return {state:'empty'}
    const [job]=rows
    if(rows.length!==1||!['catalog','mail','reminder'].includes(job.kind)||
       job.status!=='running'||!job.lease_until)throw Error('unexpected dispatch')
    receipt=Object.freeze({...job})
    return {state:'running',job}
   })
   if(!valid())throw Error('commit boundary changed')
   receipt=null
   return result
  }catch(error){
   if(error===changed)return hold('cutover-changed')
   uncertain=true
   return hold('dispatch-unknown')
  }finally{pinned=false}
 }
 const api=Object.freeze({start,stop,use,lookup,get readCutover(){return readCutover}})
 return {api,claim}
}

/** @param {PGlite} db */
export function isolatedSupervisor(db){
 if(!(db instanceof PGlite)||(db.dataDir!==undefined&&db.dataDir!=='memory://'))throw Error('memory exercise only')
 let owner=owners.get(db)
 if(!owner){owner=supervise(db);owners.set(db,owner)}
 return owner.api
}

// One generic lease only. Drafts keep their separate, owner-bound path.
// A copied flag, an obsolete handle or an owner for another queue is not a pin.
/** @param {PGlite} db @param {unknown} readCutover */
export async function dispatchNext(db,readCutover){
 const owner=owners.get(db)
 if(!owner||owner.api.readCutover!==readCutover)return hold('cutover-unverified')
 return owner.claim()
}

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

// A directly started exercise owns its in-memory queue. A supervised
// exercise can use only its original Node IPC channel. Losing it is final,
// even if the process is still draining callbacks or a transaction.
const upstream=process.channel
const supervised=typeof process.connected==='boolean'||typeof process.send==='function'
const retired=new AbortController()
const authorized=()=>!supervised||(!retired.signal.aborted&&!!upstream&&process.connected===true&&process.channel===upstream)
if(supervised){
 if(authorized())process.once('disconnect',()=>retired.abort())
 else retired.abort()
}

// No inherited settings, credentials, sockets or queue connection. The only
// operation on this private channel is a receipt from this exact child.
const legacy=`
 function reply(op){
  if(!process.connected)return
  if(op==='receipt')process.send(process.pid)
  if(op==='stop')process.disconnect()
 }
 process.on('message',reply)
 process.once('disconnect',()=>process.off('message',reply))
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
  const version=revision,invalidated=AbortSignal.any([controller.signal,retired.signal])
  return ()=>Object.freeze({legacyStopped:authorized()&&stopped&&!child,legacyInUse:Number(inUse),revision:version,invalidated})
 }
 let readCutover=issue()
 async function start(){
  if(!authorized())return false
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
  exited=new Promise(resolve=>{
   // A locally disconnected IPC pipe can emit exit without close. In
   // that case wait for process exit but never certify a clean stop.
   function disconnect(){
    if(worker.connected){
     worker.once('exit',()=>finish(false))
     worker.disconnect()
    }
   }
   /** @param {boolean} clean */
   function finish(clean){
    if(child!==worker)return
    retired.signal.removeEventListener('abort',disconnect)
    stopped=authorized()&&stopping&&clean&&!issued.signal.aborted
    child=null
    if(!stopped)issued.abort()
    resolve(stopped)
   }
   worker.once('close',(code,signal)=>finish(code===0&&signal===null))
   if(supervised)retired.signal.addEventListener('abort',disconnect,{once:true})
  })
  old.abort()
  await once(worker,'spawn')
  return authorized()&&worker.connected
 }
 async function stop(){
  if(!child)return authorized()&&stopped
  if(!stopping&&child.connected){stopping=true;child.send('stop')}
  return exited
 }
 // An in-flight handoff remains in use even after the child's clean exit.
 // Losing the parent also cancels the running callback. A callback must
 // observe this signal before starting any further work after an await.
 /** @param {(signal:AbortSignal)=>Promise<void>} consume */
 async function use(consume){
  const worker=child,{invalidated}=readCutover()
  if(!authorized()||!worker?.connected||stopping||inUse||invalidated.aborted)throw Error('worker unavailable')
  inUse=true
  try{
   const pid=worker.pid,reply=once(worker,'message')
   worker.send('receipt')
   const answer=await Promise.race([reply,exited.then(()=>null)])
   if(!pid||answer?.[0]!==pid)throw Error('missing worker receipt')
   if(!authorized()||!worker.connected||stopping||invalidated.aborted)throw Error('worker unavailable')
   await consume(invalidated)
   if(!authorized()||invalidated.aborted)throw Error('worker unavailable')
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

// The private #16 writer owns this transaction and its original ticket.
// This is a separate, targeted entry, never a fallback from dispatchNext.
// pin() resolves the *current* independent worker appointment from that
// authenticated connection, not from the ticket, PID or isolated supervisor.
// The owner must fence new legacy workers and lock both the retirement and
// appointment through the DB decision, even on disconnect. No such owner
// means no claim. A lookup/recovery duty is not an appointment to start.
/** @typedef {{jobId:string,ownerId:string,requestId:string,sourceId:string,revision:number,
 * attempt:0,appointmentId:string,appointmentRevision:number}} DraftStart */
/** @typedef {{query:<T>(sql:string,args:unknown[])=>Promise<{rows:T[]}>}} DraftTx */
/** @typedef {DraftStart & {transaction:DraftTx,action:'claim-draft',legacyStopped:boolean,
 * legacyInUse:number,invalidated:AbortSignal,confirmed:()=>boolean|null}} DraftPin */
/** @typedef {{pin:(tx:DraftTx)=>Promise<DraftPin|null>,
 * retain:(tx:DraftTx,guard:{invalidated:AbortSignal,beforeCommit:()=>void,
 * confirmed:()=>boolean})=>boolean}} DraftOwner */

// Register on the exact writer before claiming: checkCreativeCommit runs
// beforeCommit, RetainCreativeSources includes invalidated and ANDs confirmed
// with the normal pins after COMMIT. Unknown ACK requires original lookup.
// Throw through the transaction owner on any mismatch; never return a
// success/hold from a transaction that may already have acquired a lease.
/** @param {DraftTx} tx @param {DraftStart} original @param {DraftOwner} [owner] */
export async function claimAssignedDraft(tx,original,owner){
 const unavailable=()=>{throw Error('draft cutover unverified')}
 if(!authorized()||!original||typeof owner?.pin!=='function'||typeof owner.retain!=='function')return unavailable()
 const {jobId,ownerId,requestId,sourceId,revision,attempt,appointmentId,appointmentRevision}=original
 if(![jobId,ownerId,requestId,sourceId,appointmentId].every(id=>typeof id==='string'&&id.trim()&&id.trim()===id)||
    !Number.isSafeInteger(revision)||revision<=0||attempt!==0||
    !Number.isSafeInteger(appointmentRevision)||appointmentRevision<=0)return unavailable()
 const pin=await owner.pin(tx)
 if(!pin||!(pin.invalidated instanceof AbortSignal)||typeof pin.confirmed!=='function')return unavailable()
 const {invalidated,confirmed}=pin
 const live=AbortSignal.any([invalidated,retired.signal])
 const current=()=>authorized()&&!live.aborted&&pin.transaction===tx&&pin.action==='claim-draft'&&
  pin.legacyStopped===true&&pin.legacyInUse===0&&pin.invalidated===invalidated&&pin.confirmed===confirmed&&
  pin.jobId===jobId&&pin.ownerId===ownerId&&pin.requestId===requestId&&pin.sourceId===sourceId&&
  pin.revision===revision&&pin.attempt===0&&pin.appointmentId===appointmentId&&pin.appointmentRevision===appointmentRevision
 const beforeCommit=()=>{if(!current())unavailable()}
 beforeCommit()
 if(owner.retain(tx,Object.freeze({invalidated:live,beforeCommit,
  confirmed:()=>current()&&pin.confirmed()===true&&current()}))!==true)return unavailable()
 beforeCommit()
 // Never call claim() or pick the next job. Check the original ID as well
 // as the unique registration key *before* changing this single work row.
 /** @type {{rows:{id:string}[]}} */
 const {rows:waiting}=await tx.query(`select id::text from bao_jobs.work
  where id=$1 and owner_id=$2 and owner_id=auth.uid() and kind='draft'
   and request_id=$3 and source_id=$4 and revision=$5 and attempts=0
   and status='queued' and lease_until is null and result_id is null for update nowait`,
  [jobId,ownerId,requestId,sourceId,revision])
 beforeCommit()
 if(waiting.length!==1||waiting[0].id!==jobId)return unavailable()
 /** @type {{rows:Lease[]}} */
 const {rows}=await tx.query(`select id::text,owner_id,kind,request_id,source_id,revision::text,
  status,attempts,lease_until::text from bao_jobs.claim_draft($1,$2,$3,$4)`,[ownerId,requestId,sourceId,revision])
 beforeCommit()
 if(!rows.length)return null
 const [job]=rows
 if(rows.length!==1||job.id!==jobId||job.kind!=='draft'||job.owner_id!==ownerId||job.request_id!==requestId||
    job.source_id!==sourceId||job.revision!==String(revision)||job.status!=='running'||job.attempts!==1||!job.lease_until)
  return unavailable()
 return job
}

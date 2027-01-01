// Private server only. readCutover(tx) must pin the supervisor's current
// cutover through commit and invalidate it on any restart, even a short one.
// No inference from an empty queue or from the absence of a running query.
// A held or uncertain call must be investigated, never retried automatically.
const hold=reason=>({state:'hold',reason})
function stopped(record){
 return record?.legacyStopped===true&&record.legacyInUse===0&&
   Number.isSafeInteger(record.revision)&&record.revision>0&&
   record.invalidated instanceof AbortSignal&&!record.invalidated.aborted
}

// One general lease only. The separate writer path keeps using claim_draft.
export async function dispatchNext(db,readCutover){
 if(typeof db?.transaction!=='function'||typeof readCutover!=='function')return hold('cutover-unverified')
 const changed=new Error('cutover changed')
 try{
  return await db.transaction(async tx=>{
   const before=await readCutover(tx)
   if(!stopped(before))return hold('cutover-unverified')
   const {revision,invalidated}=before
   const {rows}=await tx.query(`select id::text,owner_id,kind,request_id,source_id,revision::text,
    status,attempts,lease_until::text from bao_jobs.claim_dispatch()`)
   const latest=await readCutover(tx)
   if(invalidated.aborted||!stopped(latest)||latest.revision!==revision)throw changed
   if(!rows.length)return {state:'empty'}
   const [job]=rows
   if(rows.length!==1||!['catalog','mail','reminder'].includes(job.kind)||
      job.status!=='running'||!job.lease_until)throw Error('unexpected dispatch')
   return {state:'running',job}
  })
 }catch(error){
  return hold(error===changed?'cutover-changed':'dispatch-unknown')
 }
}

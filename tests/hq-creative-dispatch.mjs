// Exercise only. The original, the claim and the restart each have their own
// local psql process. Appointment and legacy-worker control are synthetic;
// the original request, attempts, stop, restarts and final receipt are read
// from the dedicated #9/#11 stack. This creates no table, queue or grant.
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {bindAssignedDraftPin,readAssignedDraftOriginal} from '../src/lib/growth/creative-assigned.ts'
import {claimAssignedDraft} from '../scripts/perf/jobs/dispatch.mjs'

export async function withAssignedWorkers(open,connect,run){
  assert.ok(process.env.BAO_TEST_STACK==='isolated'&&process.argv.length===3&&
    process.argv[2]==='--sales-assigned')
  const seen=new Set()
  let channel,client,principal,current,original,withdrawn,retirement,appointmentId
  let originals=0,newClaims=0,stopped=false,restarted=false
  const next=async()=>{
    const previous=current
    if(channel){
      await channel.close()
      channel=client=undefined
      withdrawn.abort()
      retirement.abort()
    }
    assert.match(principal,/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/)
    channel=open()
    await channel.sql("set request.jwt.claim.sub='"+principal+"'")
    client=connect(channel.sql)
    const {rows:[identity]}=await client.query('select pg_backend_pid() as pid,auth.uid() as owner')
    assert.ok(identity.owner===principal&&Number.isInteger(identity.pid)&&identity.pid>0&&!seen.has(identity.pid))
    current=identity.pid
    seen.add(current)
    if(previous){
      // Positive process exit plus an independent check on this test server.
      const {rows}=await client.query('select pid from pg_stat_activity where pid=$1',[previous])
      assert.equal(rows.length,0)
      stopped=true
    }
    withdrawn=new AbortController()
    retirement=new AbortController()
    appointmentId=randomUUID()
  }
  async function read(tx,campaignId){
    const {rows}=await tx.query(`select id::text,owner_id,request_id,source_id,revision::integer,
      attempts,status,result_id,creative_archive->>'rootId' as root,
      creative_archive->>'dealId' as deal,(creative_archive->>'campaignRevision')::integer as campaign
      from bao_jobs.work where owner_id=auth.uid() and source_id=$1 and kind='draft'`,[campaignId])
    assert.equal(rows.length,1)
    return rows[0]
  }
  const worker={
    async prepare(scope){
      assert.ok(!principal&&!channel)
      principal=scope.ownerId
      await next()
      const row=await read(client,scope.sourceId)
      assert.deepEqual([row.attempts,row.status,row.result_id],[0,'queued',null])
      const ids={ownerId:row.owner_id,requestId:row.request_id,sourceId:row.source_id,
        revision:row.revision,rootId:row.root,dealId:row.deal,campaignRevision:row.campaign}
      assert.deepEqual(ids,scope)
      original=Object.freeze({...ids,jobId:row.id})
      await next()
    },
    backend(){
      assert.ok(client&&original&&stopped)
      return client
    },
    get issuerSignal(){return withdrawn.signal},
    dispatch(confirmed){
      const db=client
      const duty=Object.freeze({...original,appointmentId,appointmentRevision:seen.size-1})
      const invalidated=withdrawn.signal,stoppedLease=retirement.signal
      const {jobId,ownerId,requestId,sourceId,revision}=original
      const attempt={jobId,ownerId,requestId,sourceId,revision,attempt:0,retirementRevision:seen.size-1}
      async function currentWriter(tx){
        assert.ok(db===client)
        const {rows:[check]}=await tx.query('select pg_backend_pid() as pid,auth.uid() as owner')
        assert.ok(check.pid===current&&check.owner===principal)
      }
      return {
        claimAssignedDraft,
        async original(tx,id){
          // Only the original appointment comes from this mock. #16
          // reopens the retained #11 record on this authenticated writer.
          assert.ok(db===client&&tx&&id===original.dealId&&!invalidated.aborted)
          originals++
          return {...duty,invalidated}
        },
        sources:{
          async retirement(tx){
            await currentWriter(tx)
            if(!stopped||stoppedLease.aborted)return null
            return {...attempt,transaction:tx,invalidated:stoppedLease,legacyStopped:true,legacyInUse:0,
              confirmed:()=>stopped&&!stoppedLease.aborted&&confirmed()}
          },
          async appointment(tx){
            await currentWriter(tx)
            if(invalidated.aborted)return null
            newClaims++
            return {...attempt,appointmentId:duty.appointmentId,appointmentRevision:duty.appointmentRevision,
              action:'claim-draft',transaction:tx,invalidated,confirmed:()=>!invalidated.aborted&&confirmed()}
          },
        },
      }
    },
    async checkQuotaSource(){
      assert.ok(originals>0&&newClaims===0&&stopped&&!restarted)
      const row=await read(client,original.sourceId)
      assert.deepEqual([row.id,row.attempts,row.status,row.result_id],[original.jobId,0,'queued',null])
      console.log('PASS HQ quota / independent original on the assigned writer. No claim or production during the expense lookup.')
    },
    async restart(){
      assert.ok(stopped&&!restarted&&newClaims===1)
      const before=await read(client,original.sourceId)
      assert.deepEqual([before.id,before.attempts,before.status,before.result_id],
        [original.jobId,1,'done',original.requestId])
      const previous=withdrawn.signal,formerStop=retirement.signal
      await next()
      restarted=true
      assert.ok(previous.aborted&&formerStop.aborted&&seen.size===3)
      const appointment=worker.dispatch(()=>true)
      let retained=false
      await assert.rejects(client.transaction(async tx=>{
        // Even with a fresh synthetic appointment the existing claim path
        // must not lease an already attempted job on the new backend.
        const ticket=await readAssignedDraftOriginal(appointment.original)(tx,original.dealId)
        assert.ok(ticket&&ticket.jobId===original.jobId&&ticket.requestId===original.requestId)
        assert.equal(await bindAssignedDraftPin(null)(tx),null)
        const unbound=readAssignedDraftOriginal(async()=>({...ticket,requestId:randomUUID()}))
        assert.equal(await unbound(tx,original.dealId),null)
        await claimAssignedDraft(tx,{...ticket,attempt:0},{
          // A direct #11 probe uses the same two independent originals.
          pin:bindAssignedDraftPin(appointment.sources),
          retain(connection,guard){
            assert.ok(connection===tx&&!guard.invalidated.aborted)
            guard.beforeCommit()
            retained=true
            return true
          },
        })
        throw Error('A second start was allowed')
      }),/draft cutover unverified/)
      assert.ok(retained&&newClaims===2)
      assert.deepEqual(await read(client,original.sourceId),before)
    },
  }
  try{
    const result=await run(worker)
    assert.ok(restarted&&newClaims===2&&seen.size===3)
    console.log('PASS HQ assigned draft / three independent local database sessions. Two confirmed exits, independent test stop and appointment records, one attempt. A fresh appointment could not restart the same job.')
    return result
  }catch(error){
    // Keep SQL, connection details and assertion values out of reports.
    const lines=String(error?.stack).split('\n').slice(1).map(line=>
      line.match(/[\w-]+\.(?:mjs|ts):\d+:\d+\)?$/)?.[0]).filter(Boolean)
    console.error('Assigned diagnostic',lines.slice(0,5).join(' '))
    throw error
  }finally{
    withdrawn?.abort()
    retirement?.abort()
    await channel?.close()
  }
}

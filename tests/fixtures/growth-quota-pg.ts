// Only --creative-revision supplies these synthetic reservations and cost
// receipts. The writer, revision and registered request come from the case.
// No budget or job is created, claimed or updated by this fixture.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { bindCreativeQuota,type CreativeQuotaReader } from '../../src/lib/growth/creative-quota'
import type { connectAssignedCreative } from '../../src/lib/growth/creative-owner'
import { creativeTicket } from '../../src/lib/growth/creative-receipt'
import type { LeadEvent } from '../../src/lib/growth/lead'
import { mockPlanner, pilot } from './growth'
import { sales } from './standard-cup'

type View=NonNullable<Awaited<ReturnType<CreativeQuotaReader>>>[number]
type Prior=NonNullable<View['expense']>&{amountJpy:number}

export async function prepareCreativeQuota(writer:Pick<ReturnType<typeof connectAssignedCreative>,'quotaRequest'>,
  start:number,campaignId:string,rootId:string,event:LeadEvent,prior?:Prior,readPrior?:CreativeQuotaReader){
  const {jobId,authority,binding,job,...queued}=await writer.quotaRequest()
  assert.deepEqual(job,creativeTicket(event,sales.actorId,campaignId))
  assert.deepEqual(queued,{attempt:0,rootId,campaignRevision:1})
  assert.match(jobId,/^[1-9]\d*$/)
  assert.match(authority,/^[a-f0-9]{64}$/)
  assert.match(binding,/^[a-f0-9]{64}$/)
  assert.equal(!!prior,!!readPrior)
  const ticket={job,jobId,attempt:1}
  const terms={ownerId:job.owner_id,assignment:'marketing',revision:1,policyVersion:pilot.version,
    validFrom:start,validUntil:start+3600000,maxJpy:200,perCallJpy:100} as const
  const reservation={id:randomUUID(),revision:1,termsRevision:terms.revision,
    target:{...ticket,rootId,campaignRevision:1,authority,binding},
    reservedUnits:pilot.unitsPerCall,reservedJpy:terms.perCallJpy,expense:null}
  // The second edition includes the confirmed first charge in its totals.
  // Neither the amount nor the units are calculated from the model's reply.
  const expense={evidenceId:randomUUID(),revision:1,confirmed:true,jobId,requestId:event.eventId,
    ownerId:job.owner_id,attempt:1,model:pilot.model,units:2,amountJpy:prior?42:63}
  const reserved:View={terms,policy:pilot,stopped:false,invalidated:new AbortController().signal,
    calls:prior?2:1,units:(prior?prior.units:0)+reservation.reservedUnits,reservation,expense:null,
    allocatedJpy:(prior?prior.amountJpy:0)+reservation.reservedJpy,appliedTo:null}
  const settled:View={...reserved,units:(prior?prior.units:0)+expense.units,expense,appliedTo:event.eventId,
    allocatedJpy:(prior?prior.amountJpy:0)+expense.amountJpy,reservation:{...reservation,expense}}
  let observed=false,visible=true,generated=0
  const read=bindCreativeQuota({...ticket,rootId},async(_,key)=>{
    assert.deepEqual(key,ticket)
    if(!visible)return null
    if(!generated)observed=true
    return [generated?settled:reserved]
  },prior&&readPrior?{expense:prior,read:readPrior}:undefined)
  const planner:typeof mockPlanner={...mockPlanner,async generate(input,signal){
    assert.ok(observed&&generated===0)
    const answer=await mockPlanner.generate(input,signal)
    generated++
    return answer
  }}
  async function verify(open:()=>ReturnType<typeof connectAssignedCreative>){
    const first=await open().lookup()
    assert.deepEqual([first.requestId,first.status,first.attempt,first.units,first.amountJpy],
      [event.eventId,'done',1,expense.units,expense.amountJpy])
    // Temporarily withhold the independent source. Never display zero or
    // reacquire an existing request in order to fill missing cost details.
    visible=false
    try{await assert.rejects(open().lookup(),/利用枠/)}finally{visible=true}
    assert.deepEqual(await open().lookup(),first)
    assert.equal(generated,1)
    return expense
  }
  return {read,planner,verify}
}

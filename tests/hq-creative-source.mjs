// Imported only by the authenticated, temporary case-page overlay.
// No client-supplied reviewer, host, DB session or decision status.
import assert from 'node:assert/strict'
import {createConnection} from 'node:net'
import {lstatSync} from 'node:fs'
import {createInterface} from 'node:readline'
import {issuerPath} from './hq-portal-issuer.mjs'

/** @type {import('../src/lib/growth/creative-recheck.ts').ReviewSource} */
export const reviewExercise=async ({actor},dealId)=>{
  const path=issuerPath()
  const file=lstatSync(path)
  if(!file.isSocket()||file.uid!==process.getuid?.()||(file.mode&0o077)!==0)return null
  async function request(id,command){
    if(id!==dealId)throw Error('Original case required')
    const socket=createConnection(path)
    socket.setTimeout(25000,()=>socket.destroy())
    const input=createInterface({input:socket})
    try{
      const next=input[Symbol.asyncIterator]().next()
      socket.write(JSON.stringify({actor,dealId,command})+'\n')
      const line=await next
      if(line.done)throw Error('No confirmed review response')
      const response=JSON.parse(line.value)
      if(!response.ok)throw Error('Unconfirmed review')
      return response.value
    }finally{
      input.close()
      socket.destroy()
    }
  }
  return {
    recheck:id=>request(id,null),
    decideRevision:(id,stamp,version,review)=>request(id,{stamp,version,review}),
  }
}


// Used only by the disposable server fixture behind the socket. The current
// #9 sales assignment and the two retained job receipts come from separate
// reads before the reviewer opens the case. No new appointment is written.
// This is not the worker's permission to recover the original draft.
export function reviewAppointment({dealId,campaignId,reviewerId,ownerId,directorId,salesRequestId,
  requestId,initialExpense,revisedExpense,permitId,permitRevision}){
  assert.equal(new Set([reviewerId,ownerId,directorId]).size,3)
  assert.notEqual(initialExpense.jobId,revisedExpense.jobId)
  assert.notEqual(initialExpense.requestId,requestId)
  assert.equal(revisedExpense.requestId,requestId)
  assert.equal(revisedExpense.ownerId,ownerId)
  let probe='',observed=false,committed=0
  /**
   * @param {import('../src/lib/growth/creative-issuer.ts').CreativeReviewIssuer} issuer
   * @returns {import('../src/lib/growth/creative-issuer.ts').CreativeReviewIssuer}
   */
  function bind(issuer){
    assert.equal(issuer.dealId,dealId)
    const {service}=issuer,mode=probe
    // Only the copy returned to this one lookup is altered. Never revoke a
    // real grant, modify a job or confuse absence of a receipt with zero.
    const invalidated=mode==='appointment'?AbortSignal.abort():issuer.invalidated
    if(mode==='appointment')observed=true
    return {dealId,invalidated,service:{
      writer:service.writer,
      async current(...args){
        const row=await service.current(...args)
        if(!row||row.assignment.reviewerId!==reviewerId||row.assignment.ownerId!==ownerId||
          row.assignment.requestId!==salesRequestId||row.event.eventId!==requestId||
          row.campaign.directorId!==directorId||row.campaign.id!==campaignId)return null
        return row
      },
      planning:{
        plan:(...args)=>service.planning.plan(...args),
        async permit(...args){
          const grant=await service.planning.permit(...args)
          if(!grant||mode!=='rights')return grant
          observed=true
          return {...grant,invalidated:AbortSignal.abort()}
        },
      },
      async quota(tx,ticket){
        const rows=await service.quota(tx,ticket)
        if(!rows||rows.length!==1||!['old-charge','old-attempt'].includes(mode))return rows
        const [row]=rows
        observed=true
        if(mode==='old-charge')return [{...row,expense:initialExpense,appliedTo:initialExpense.requestId,
          reservation:{...row.reservation,expense:initialExpense}}]
        return [{...row,reservation:{...row.reservation,target:{...row.reservation.target,attempt:ticket.attempt+1}}}]
      },
      async retain(tx,keys){
        assert.equal(mode,'')
        const assignment=keys.find(k=>k.kind==='assignment')
        const rights=keys.find(k=>k.kind==='rights')
        const cost=keys.find(k=>k.kind==='quota')
        assert.ok(assignment&&rights&&cost&&keys.length===3)
        assert.deepEqual([assignment.dealId,assignment.salesRequestId,assignment.requestId],[dealId,salesRequestId,requestId])
        assert.deepEqual([rights.permitId,rights.permitRevision],[permitId,permitRevision])
        assert.deepEqual([cost.requestId,cost.expenseId,cost.expenseRevision],
          [requestId,revisedExpense.evidenceId,revisedExpense.revision])
        const held=await service.retain(tx,keys)
        if(!held)return null
        return {get transaction(){return held.transaction},get records(){return held.records},
          get invalidated(){return held.invalidated},confirmed(){
            const ack=held.confirmed()
            if(ack===true)committed++
            return ack
          }}
      },
    }}
  }
  return {
    bind,
    async verify(review,original){
      for(const mode of ['appointment','rights','old-attempt','old-charge']){
        probe=mode
        observed=false
        try{
          assert.deepEqual(await review().recheck(dealId),{state:'blocked'},mode)
          assert.ok(observed,mode)
        }finally{probe=''}
      }
      assert.deepEqual(await review().recheck(dealId),original)
      assert.equal(committed,0)
    },
    async saved(review,stamp,outcome){
      assert.deepEqual(await review().recheck(dealId),{state:outcome,stamp})
      assert.equal(committed,1)
    },
  }
}

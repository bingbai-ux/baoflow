// Synthetic projection of the appointment authority. The two expense
// receipts are retained from separate reads of the existing draft chain.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { bindCreativeReviewIssuer, type CreativeReviewIssuer, type CreativeReviewAppointment } from '../../src/lib/growth/creative-issuer'
import type { CaseReviewDesk } from '../../src/lib/growth/creative-recheck'

type Read=()=>CaseReviewDesk
type Original=Awaited<ReturnType<CaseReviewDesk['recheck']>>
export function reviewAppointment({dealId,campaignId,reviewerId,ownerId,directorId,salesRequestId,
  requestId,initialExpense,revisedExpense,permitId,permitRevision}:Omit<CreativeReviewAppointment,'invalidated'>){
  assert.equal(new Set([reviewerId,ownerId,directorId]).size,3)
  assert.notEqual(initialExpense.jobId,revisedExpense.jobId)
  assert.notEqual(initialExpense.requestId,requestId)
  assert.equal(revisedExpense.requestId,requestId)
  assert.equal(revisedExpense.ownerId,ownerId)
  // The exercise's independent assignment keeps only the two references.
  // Each original amount was verified separately by its own quota reader.
  const ref=({requestId,jobId,attempt,evidenceId,revision}:typeof initialExpense)=>({requestId,jobId,attempt,evidenceId,revision})
  const appointment={dealId,campaignId,reviewerId,ownerId,directorId,salesRequestId,requestId,
    initialExpense:ref(initialExpense),revisedExpense:ref(revisedExpense),permitId,permitRevision,invalidated:new AbortController().signal}
  const first={expense:initialExpense,invalidated:new AbortController().signal}
  const next={expense:revisedExpense,invalidated:new AbortController().signal}
  let probe='',observed=false,committed=0
  function bind(issuer:CreativeReviewIssuer):CreativeReviewIssuer{
    assert.equal(issuer.dealId,dealId)
    const {service}=issuer,mode=probe
    // Only exercise publications are supplied here. The ordinary server
    // checks the assignment, the two receipts, the right and the charge.
    const record=mode==='appointment'?{...appointment,invalidated:AbortSignal.abort()}:
      mode==='transfer'?{...appointment,reviewerId:randomUUID()}:appointment
    const sources={
      appointment(){
        if(mode==='missing'||mode==='appointment'||mode==='transfer')observed=true
        return mode==='missing'?null:record
      },
      initial:()=>first,
      revised:()=>next,
    }
    return bindCreativeReviewIssuer({dealId,invalidated:issuer.invalidated,service:{
      writer:service.writer,
      current:(...args)=>service.current(...args),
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
        if(!rows||rows.length!==1)return rows
        const [row]=rows
        if(ticket.job.request_id===initialExpense.requestId){
          assert.deepEqual([ticket.jobId,ticket.attempt,row.expense],
            [initialExpense.jobId,initialExpense.attempt,initialExpense])
          if(!mode.startsWith('initial-'))return rows
          observed=true
          if(mode==='initial-missing')return null
          if(mode==='initial-revoked')return [{...row,invalidated:AbortSignal.abort()}]
          const expense={...initialExpense,revision:initialExpense.revision+1}
          return [{...row,expense,reservation:{...row.reservation,expense}}]
        }
        if(!['old-charge','old-attempt'].includes(mode))return rows
        observed=true
        if(mode==='old-charge')return [{...row,expense:initialExpense,appliedTo:initialExpense.requestId,
          reservation:{...row.reservation,expense:initialExpense}}]
        return [{...row,reservation:{...row.reservation,target:{...row.reservation.target,attempt:ticket.attempt+1}}}]
      },
      async retain(tx,keys){
        assert.equal(mode,'')
        assert.equal(keys.length,4)
        for(const expense of [initialExpense,revisedExpense]){
          assert.ok(keys.some(k=>k.kind==='quota'&&k.requestId===expense.requestId&&
            k.expenseId===expense.evidenceId&&k.expenseRevision===expense.revision))
        }
        const held=await service.retain(tx,keys)
        if(!held)return null
        return {get transaction(){return held.transaction},get records(){return held.records},
          get invalidated(){return held.invalidated},confirmed(){
            const ack=held.confirmed()
            if(ack===true)committed++
            return ack
          }}
      },
    }},sources)
  }
  return {
    bind,
    async verify(review:Read,original:Original){
      for(const mode of ['missing','appointment','transfer','rights','old-attempt','old-charge',
        'initial-missing','initial-revoked','initial-revision']){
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
    async saved(review:Read,stamp:string,outcome:string,acknowledged=true){
      const acknowledgements=acknowledged?1:0
      assert.deepEqual(await review().recheck(dealId),{state:outcome,stamp})
      assert.equal(committed,acknowledgements)
      for(const mode of ['transfer','rights','initial-revoked','initial-revision']){
        probe=mode
        observed=false
        try{
          assert.deepEqual(await review().recheck(dealId),{state:'blocked'},mode)
          assert.ok(observed,mode)
        }finally{probe=''}
      }
      assert.deepEqual(await review().recheck(dealId),{state:outcome,stamp})
      assert.equal(committed,acknowledgements)
      console.log('PASS review appointment / one decision. Transfer or withdrawn permission hides the old decision.')
    },
  }
}

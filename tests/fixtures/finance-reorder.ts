import type { PGlite, Transaction } from '@electric-sql/pglite'
import { isDeepStrictEqual } from 'node:util'
import type { ClientScope } from '../../src/lib/contracts/work'
import { check, id } from '../../src/lib/finance/check'
import type { forecastReplenishment } from '../../src/lib/finance/warehouse'
import { approvedDraft, requireReorderAccess, reviewReorder,
  type DraftDecision, type ReorderSource } from '../../src/lib/finance/reorder'

type Stored=ReturnType<typeof approvedDraft> & {decision:DraftDecision; approver_id:string}
type Inputs={snapshot:ReorderSource;projection:ReturnType<typeof forecastReplenishment>}

// The only reader here is a local synthetic table, locked with its published
// suggestion. No provider, queue, sales operation or legacy reorder action.
async function load(tx:Transaction,actor:ClientScope,itemId:string) {
  check(actor.role==='client' && id(actor.actorId) && id(actor.clientId) && id(itemId),'顧客と在庫の担当を確認してください')
  const {rows}=await tx.query<Inputs>(
    'select r.snapshot,s.projection from finance_exercise.repeat_source r '+
    'join finance_exercise.suggestion s using(client_id,item_id) '+
    'where r.client_id=$1 and r.item_id=$2 for update of s,r',[actor.clientId,itemId])
  check(rows[0]?.snapshot && rows[0]?.projection,'補充提案の正本を確認してください')
  return rows[0]
}

async function existing(tx:Transaction,actor:ClientScope,itemId:string) {
  const {rows}=await tx.query<Stored>(
    'select approver_id,decision,reviewed as review,draft from finance_exercise.repeat_draft '+
    'where client_id=$1 and item_id=$2',[actor.clientId,itemId])
  return rows[0]
}

export function openReorder(db:PGlite,actor:ClientScope,itemId:string,clock:()=>number){
  actor=structuredClone(actor)
  return db.transaction(async tx=>{
    const {snapshot,projection}=await load(tx,actor,itemId)
    return reviewReorder(actor,itemId,snapshot,projection,clock())
  })
}

export function storeReorder(db:PGlite,actor:ClientScope,itemId:string,decision:DraftDecision,clock:()=>number){
  actor=structuredClone(actor)
  decision={kind:decision.kind,requestId:decision.requestId,reviewKey:decision.reviewKey}
  return db.transaction(async tx=>{
    const {snapshot,projection}=await load(tx,actor,itemId)
    const found=await existing(tx,actor,itemId)
    const now=clock()
    const {review,draft}=approvedDraft(actor,itemId,snapshot,projection,now,decision)
    if(found){
      check(found.approver_id===actor.actorId && isDeepStrictEqual(found.decision,decision) &&
        isDeepStrictEqual(found.review,review) && isDeepStrictEqual(found.draft,draft),
      'この在庫の下書きが既にあります。受付番号で確認してください')
      return {state:'existing' as const,draft:found.draft}
    }
    await tx.query('insert into finance_exercise.repeat_draft values ($1,$2,$3,$4,$5,$6,$7,$8)',
      [actor.clientId,itemId,decision.requestId,actor.actorId,new Date(now).toISOString(),
        JSON.stringify(decision),JSON.stringify(review),JSON.stringify(draft)])
    return {state:'new' as const,draft}
  })
}

// A lost reply is only a read, including after the quote or proposal expires.
// Never promote a missing result to a new submission.
export function readReorder(db:PGlite,actor:ClientScope,itemId:string,requestId:string,clock:()=>number){
  actor=structuredClone(actor)
  check(id(requestId),'下書きの受付番号を確認してください')
  return db.transaction(async tx=>{
    const {snapshot}=await load(tx,actor,itemId)
    const found=await existing(tx,actor,itemId)
    requireReorderAccess(actor,itemId,snapshot,clock())
    if(!found || found.decision.requestId!==requestId)return {state:'review'} as const
    check(found.approver_id===actor.actorId,'承認した担当者を確認してください')
    return {state:'draft',...found.draft} as const
  })
}

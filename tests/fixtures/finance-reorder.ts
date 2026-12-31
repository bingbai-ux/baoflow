import type { PGlite, Transaction } from '@electric-sql/pglite'
import { isDeepStrictEqual } from 'node:util'
import type { ClientScope } from '../../src/lib/contracts/work'
import { check, id } from '../../src/lib/finance/check'
import { estimateUsage, type UsageAuthority } from '../../src/lib/finance/usage'
import type { recordSuggestion } from './finance-stock'
import { approvedDraft, requireReorderAccess, reviewReorder,
  type DraftDecision, type ReorderSource } from '../../src/lib/finance/reorder'

type Stored=ReturnType<typeof approvedDraft> & {decision:DraftDecision; approver_id:string}
type Inputs={blocked_through:number;snapshot:ReorderSource;projection:Parameters<typeof recordSuggestion>[2]}

// The only reader here is a local synthetic table, locked with its published
// suggestion. No provider, queue, sales operation or legacy reorder action.
async function load(tx:Transaction,actor:ClientScope,itemId:string) {
  check(actor.role==='client' && id(actor.actorId) && id(actor.clientId) && id(itemId),'顧客と在庫の担当を確認してください')
  const {rows}=await tx.query<Inputs>(
    'select r.snapshot,s.projection,s.blocked_through from finance_exercise.repeat_source r '+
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

type ReadUsage=()=>UsageAuthority|null

// A POS projection from the consent-aware reader needs fresh evidence at
// each access. Only a matching observation can enter the ordinary order check.
function verified(actor:ClientScope,{projection,snapshot}:Inputs,now:number,readUsage?:ReadUsage) {
  if(projection.origin!==null){
    check(projection.origin?.source==='pos' && readUsage,'販売記録と許諾の原本を確認してください')
    const grant=readUsage()
    const latest=estimateUsage(actor,snapshot.offer,snapshot.balance,snapshot.plan,grant?.record??null,grant,now)
    check(latest.state==='forecast' && latest.confidence==='observed' &&
      isDeepStrictEqual(latest.projection,projection),'販売記録と現在の許諾を照合してください')
  }
  // reviewReorder independently recomputes the numeric forecast from the
  // locked order source. Its original shape excludes the access metadata.
  return {...projection,origin:null}
}

export function openReorder(db:PGlite,actor:ClientScope,itemId:string,clock:()=>number,readUsage?:ReadUsage){
  actor=structuredClone(actor)
  return db.transaction(async tx=>{
    const input=await load(tx,actor,itemId)
    const now=clock()
    return reviewReorder(actor,itemId,input.snapshot,verified(actor,input,now,readUsage),now)
  })
}

export function storeReorder(db:PGlite,actor:ClientScope,itemId:string,decision:DraftDecision,clock:()=>number,readUsage?:ReadUsage){
  actor=structuredClone(actor)
  decision={kind:decision.kind,requestId:decision.requestId,reviewKey:decision.reviewKey}
  return db.transaction(async tx=>{
    const input=await load(tx,actor,itemId)
    const found=await existing(tx,actor,itemId)
    const now=clock()
    const {review,draft}=approvedDraft(actor,itemId,input.snapshot,verified(actor,input,now,readUsage),now,decision)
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
export function readReorder(db:PGlite,actor:ClientScope,itemId:string,requestId:string,clock:()=>number,readUsage?:ReadUsage){
  actor=structuredClone(actor)
  check(id(requestId),'下書きの受付番号を確認してください')
  return db.transaction(async tx=>{
    const input=await load(tx,actor,itemId)
    const found=await existing(tx,actor,itemId)
    const now=clock()
    requireReorderAccess(actor,itemId,input.snapshot,now)
    if(!found || found.decision.requestId!==requestId)return {state:'review'} as const
    check(found.approver_id===actor.actorId,'承認した担当者を確認してください')
    check(found.review.revision>input.blocked_through,'利用停止前の補充下書きは参照できません')
    verified(actor,input,now,readUsage)
    return {state:'draft',...found.draft} as const
  })
}

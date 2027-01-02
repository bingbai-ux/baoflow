import type { ContractTerms } from './contract-terms'

export type DocumentDraft = (
  | { kind:'offer'; lines:Array<{id:string;quantity:number;unit:number|null;net:number|null}> }
  | { kind:'agreement'; issueDate:string;dueDate:string;issuerId:string;terms?:ContractTerms;total:number|null;
      lines:Array<{quantity:number|null;unit:number|null;net:number|null}> }
  | { kind:'receipt'; arrivedOn:string;quantities:number[] }
) & { latestId:string|null }

export type ReviewResult = { key:string; note:string; linkOnly:boolean; error?:never } | {error:string;key?:never;note?:never;linkOnly?:never}

function amount(value:unknown):number|null {
  if (typeof value!=='number' && (typeof value!=='string' || !value.trim())) return null
  const n=Number(value)
  return Number.isFinite(n) && n>0 ? n : null
}

// A quote can appear once per option, and two products can have the same
// quantity. Compare multisets, preserving duplicates and order independence.
export function matchesDisplayedDocument(draft:DocumentDraft,review:{latestId:unknown;amounts:unknown;total:unknown}):boolean {
  if(review.latestId!==draft.latestId || !review.amounts || typeof review.amounts!=='object' || Array.isArray(review.amounts))return false
  const rows=Object.entries(review.amounts)
  const expected=draft.kind==='receipt'?draft.quantities:draft.lines
  if(!expected.length || rows.length!==expected.length || rows.some(([,r])=>!Array.isArray(r)||r.length!==3||!amount(r[0])))return false
  if(draft.kind==='receipt'){
    return JSON.stringify(rows.map(([,r])=>amount(r[0])).sort())===JSON.stringify(draft.quantities.map(amount).sort())
  }
  if(rows.some(([,r])=>r.some((v:unknown)=>!amount(v))))return false
  if(draft.kind==='agreement' && (!amount(review.total)||amount(review.total)!==amount(draft.total)))return false
  const current=rows.map(([id,r])=>JSON.stringify([draft.kind==='offer'?id:null,...r.map(amount)])).sort()
  const showing=draft.lines.map(l=>JSON.stringify(['id' in l?l.id:null,...[l.quantity,l.unit,l.net].map(amount)])).sort()
  return current.every((value,index)=>value===showing[index])
}

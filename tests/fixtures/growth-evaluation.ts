import { assess } from '../../src/lib/growth/lead'
import { projectOutcome, requireRecordedSale, type Outcome } from '../../src/lib/growth/outcome'
import { order100 } from './standard-cup'
import { id } from './growth'

// Synthetic January cohort only. A priority score is not a probability.
type Point=number|null
export type Intake=readonly [key:number,potential:Point,fit:Point,timing:Point,contact:Point,profit:Point]
type Sale={wonOn:string;bookedJpy:number|null;costJpy:number|null}
export type FollowUp=readonly [key:number,decision:'lost'|'pending'|Sale,humanSeconds:number|null]

function rank([key,potential,fit,timing,contact,profit]:Intake){
  if(!Number.isSafeInteger(key)||key<1||key>9999)throw Error('合成相談番号を確認してください')
  const rating=(points:Point)=>points===null?null:{points,reason:'合成相談 '+key+' の受付時記録'}
  return {key,points:assess({potential:rating(potential),fit:rating(fit),timing:rating(timing),
    contact:rating(contact),profit:rating(profit)}).points}
}

function realized(key:number,sale:Sale){
  // Reuse the synthetic 100-cup terms, with a separate agreement for each lead.
  const n=100000+key*10
  const lead={clientId:id(n),leadId:id(n+1),contactId:id(n+2),version:1}
  const ref={clientId:lead.clientId,dealId:id(n+3),agreementId:id(n+4),seq:1}
  const facts:Outcome={lead,ref,order:{...order100,...ref,offerId:id(n+5)},
    link:{deal_id:ref.dealId,client_id:ref.clientId,agreement_id:ref.agreementId,seq:ref.seq,
      lead_id:lead.leadId,lead_version:lead.version,agreed:true,archived:false,mismatched:false,
      missing_evidence:false,term_revision:null,referral_check:null},
    wonOn:sale.wonOn,first:true,state:sale.bookedJpy===null?'open':'recognized',
    bookedJpy:sale.bookedJpy,costJpy:sale.costJpy,returnedNetJpy:0,freightNetJpy:0,allocations:[]}
  requireRecordedSale(facts,'2027-01-31')
  if(facts.wonOn<='2027-01-04')throw Error('受付後の成約日を確認してください')
  return projectOutcome(lead,facts).grossProfitJpy
}

function totals(values:Point[]){
  const known=values.filter((v):v is number=>v!==null)
  const sum=known.reduce((a,b)=>a+b,0)
  if(!Number.isSafeInteger(sum))throw Error('合計値を確認してください')
  return {count:values.length,known:known.length,observed:known.length?sum:null,
    total:known.length && known.length===values.length?sum:null}
}

export function evaluateGrowth(intake:readonly Intake[],followUp:readonly FollowUp[]){
  const scores=Array.from(intake,rank)
  const results=new Map(Array.from(followUp,row=>[row[0],row] as const))
  if(!scores.length || new Set(scores.map(r=>r.key)).size!==scores.length ||
      results.size!==followUp.length||scores.length!==results.size)throw Error('全相談と結果を1対1で照合してください')
  const rows=scores.map(({key,points})=>{
    const record=results.get(key)
    if(!record)throw Error('相談番号の異なる結果があります')
    const [,decision,humanSeconds]=record
    if(humanSeconds!==null&&(!Number.isSafeInteger(humanSeconds)||humanSeconds<0))
      throw Error('人の介入秒数を確認してください')
    if(decision==='lost'||decision==='pending')return {key,points,decision,grossJpy:null,humanSeconds}
    return {key,points,decision:'won' as const,grossJpy:realized(key,decision),humanSeconds}
  })
  const won=rows.filter(r=>r.decision==='won'),lost=rows.filter(r=>r.decision==='lost')
  let higher=0,tied=0,lower=0
  for(const w of won)for(const l of lost){
    if(w.points===null||l.points===null)continue
    if(w.points>l.points)higher++
    else if(w.points===l.points)tied++
    else lower++
  }
  const compared=higher+tied+lower
  return {rows,conversion:{won:won.length,lost:lost.length,pending:rows.length-won.length-lost.length,
    missingScores:rows.filter(r=>r.points===null).length,possible:won.length*lost.length,
    compared,higher,tied,lower,concordance:compared?(higher+tied/2)/compared:null},
    grossJpy:totals(won.map(r=>r.grossJpy)),humanSeconds:totals(rows.map(r=>r.humanSeconds))}
}

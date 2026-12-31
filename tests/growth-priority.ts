// GROWTH-003. Read fixed intake literals only. Never import an evaluation runner.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { assess, pilotWeights } from '../src/lib/growth/lead'
import { evaluateGrowth, type FollowUp, type Intake } from './fixtures/growth-evaluation'
import { requireDistinct } from './growth-evaluation.compare'

const k=3
const equal={potential:20,fit:20,timing:20,contact:20,profit:20}
type Amount=number|null
type Sale=Exclude<FollowUp[1],string>
const otherStates=['lost','pending','uncontacted','declined','stopped','cancelled','returned','missing'] as const
export type Lead=Readonly<{
  clientId:number;dealId:number;ownerId:number|null;intake:Intake
  intakeOn:string;allowed:'yes'|'unknown'|'declined'|'stopped';validThrough:string|null
}>
export type Observation=Readonly<{
  clientId:number;dealId:number
  result:Sale|typeof otherStates[number]
  expenses:readonly {id:number;basis:'inGross'|'additional';jpy:Amount}[]|null
  humanSeconds:Amount
}>

function fixedRows(file:string,digest:string,first:number,last:number):Intake[]{
  const source=readFileSync(new URL(file,import.meta.url))
  assert.equal(createHash('sha256').update(source).digest('hex'),digest,'受付原本の版が異なります')
  const rows=source.toString().split('\n').slice(first-1,last).join('').trim().replace(/,$/,'')
  return JSON.parse('['+rows+']')
}
const regression=fixedRows('./growth-evaluation.test.ts',
  'c2ce249cf814bcf499ef22abceb77d32a636cde589eed6f3850b2ec575f956dd',9,10)
const percentage=(n:Amount)=>n===null?null:5*n
const fixed=[
  ...fixedRows('./growth-evaluation.synthetic.ts',
    '091adbee30030a9dbba9c6f06918095252e094fcbceecb5a163fa0010de9b5e6',6,13),
  ...fixedRows('./growth-evaluation.additional.ts',
    '1f3bb58335e8a6c2a5e5ec202c93a1036948cec285bd5ce58932ddca111b0fdb',12,19)
    .map(([id,a,b,c,d,e]):Intake=>[id,percentage(a),percentage(b),percentage(c),percentage(d),percentage(e)]),
]
assert.equal(regression.length,6)
assert.equal(fixed.length,16)
requireDistinct([],regression.concat(fixed))
export function knownIntakes(){return structuredClone(fixed)}

function positive(n:number){return Number.isSafeInteger(n)&&n>0}
function totals(values:Amount[]){
  const known=values.filter((v):v is number=>v!==null)
  const sum=known.reduce((a,b)=>{
    assert.ok(Number.isSafeInteger(b)&&Number.isSafeInteger(a+b))
    return a+b
  },0)
  return {count:values.length,known:known.length,unknown:values.length-known.length,
    subtotal:known.length?sum:null,total:known.length&&known.length===values.length?sum:null}
}

function scores([key,potential,fit,timing,contact,profit]:Intake){
  const rating=(points:Amount)=>points===null?null:{points,reason:'合成相談 '+key+' の受付時記録'}
  const evidence={potential:rating(potential),fit:rating(fit),timing:rating(timing),
    contact:rating(contact),profit:rating(profit)}
  return {key,pilot:assess(evidence).points,reference:assess(evidence,equal).points}
}

function additional(expenses:Observation['expenses'],seen:Set<number>,cost:Amount){
  if(expenses===null)return null
  assert.ok(Array.isArray(expenses))
  const amounts:Amount[]=[]
  let included=0
  for(const {id,basis,jpy} of expenses){
    assert.ok(positive(id)&&!seen.has(id),'増分費用の根拠が重複しています')
    seen.add(id)
    assert.ok((basis==='additional'||basis==='inGross')&&(jpy===null||Number.isSafeInteger(jpy)&&jpy>=0))
    if(basis==='additional')amounts.push(jpy)
    else{
      assert.ok(cost!==null&&jpy!==null,'原価算入済み費用の根拠を確認してください')
      included+=jpy
      assert.ok(included<=cost,'算入済み費用が原価を超えています')
    }
  }
  return amounts.length?totals(amounts).total:0
}

// Reuse the fixed sale, recognition and human time checks for one distinct deal.
function settle(row:Observation,intake:Intake,seen:Set<number>){
  const {clientId,dealId,result,humanSeconds,expenses}=row
  const sale=typeof result==='object'&&result!==null
  assert.ok(sale||otherStates.includes(result))
  if(sale)assert.deepEqual(Object.keys(result).sort(),['bookedJpy','costJpy','wonOn'])
  if(result==='missing')assert.ok(humanSeconds===null&&expenses===null)
  const decision=sale||result==='lost'?result:'pending'
  const {rows:[{grossJpy}]}=evaluateGrowth([intake],[[intake[0],decision,humanSeconds]])
  const extraJpy=additional(expenses,seen,sale?result.costJpy:null)
  const margin=result==='lost'?0:grossJpy
  const contributionJpy=margin===null||extraJpy===null?null:margin-extraJpy
  return {clientId,dealId,state:sale?'won':result,grossJpy,extraJpy,contributionJpy,humanSeconds}
}

function summarize(ids:number[],deals:ReturnType<typeof settle>[]){
  const selected=deals.filter(d=>ids.includes(d.clientId))
  const companies=ids.map(id=>{
    const own=selected.filter(d=>d.clientId===id)
    return {id,won:own.some(d=>d.state==='won'),contribution:totals(own.map(d=>d.contributionJpy)).total}
  })
  const states=Object.fromEntries(['won',...otherStates].map(s=>[s,selected.filter(d=>d.state===s).length]))
  return {ids,states,wonCompanies:companies.filter(c=>c.won).length,
    grossJpy:totals(selected.filter(d=>d.state==='won').map(d=>d.grossJpy)),
    additionalJpy:totals(selected.map(d=>d.extraJpy)),
    contributionJpy:totals(companies.map(c=>c.contribution)),humanSeconds:totals(selected.map(d=>d.humanSeconds))}
}

type Summary=ReturnType<typeof summarize>
function qualifies(a:Summary,b:Summary){
  const x=a.contributionJpy.total,y=b.contributionJpy.total
  const t=a.humanSeconds.total,u=b.humanSeconds.total
  return a.ids.length===k&&b.ids.length===k&&x!==null&&y!==null&&t!==null&&u!==null&&
    x>Math.max(y,0)&&t<=u&&a.wonCompanies>=b.wonCompanies
}

export function preparePriority(source:readonly Lead[],previous:readonly Intake[]){
  assert.deepEqual(pilotWeights,{potential:30,fit:25,timing:20,contact:10,profit:15})
  assert.ok(Array.isArray(source)&&source.length&&Array.isArray(previous))
  assert.deepEqual(Reflect.ownKeys(source),[...source.keys()].map(String).concat('length'))
  const unique=new Map<number,Lead>()
  for(const row of source){
    assert.deepEqual(Reflect.ownKeys(row).sort(),
      ['allowed','clientId','dealId','intake','intakeOn','ownerId','validThrough'],'受付以外の項目があります')
    assert.ok(Array.isArray(row.intake))
    assert.deepEqual(Reflect.ownKeys(row.intake),['0','1','2','3','4','5','length'])
    const r:Lead=structuredClone(row),key=r.intake[0],old=unique.get(key)
    assert.ok(r.ownerId===null||positive(r.ownerId))
    if(old){
      // A handover changes the owner only. Never recover from an unknown owner
      // by choosing whichever copy of the intake happens to be read last.
      assert.deepEqual({...r,ownerId:old.ownerId},old,'同じ受付の法人・案件・根拠が異なります')
      if(r.ownerId!==null)continue
    }
    unique.set(key,r)
  }
  const rows=[...unique.values()].sort((a,b)=>a.intake[0]-b.intake[0])
  const inputs=rows.map(r=>r.intake)
  if(!previous.length){
    for(const row of inputs)
      assert.deepEqual(row,regression.find(r=>r[0]===row[0]),'単体試験は固定した回帰例だけです')
  }else{
    assert.deepEqual([...previous].sort((a,b)=>a[0]-b[0]),fixed,'既知16件の受付原本と一致しません')
    requireDistinct(regression.concat(fixed),inputs)
  }
  const groups=new Map<number,Lead[]>(),cases=new Map<number,Lead>()
  for(const r of rows){
    assert.ok(positive(r.clientId)&&positive(r.dealId)&&positive(r.intake[0])&&r.intake[0]<=9999)
    assert.ok(r.intakeOn==='2027-01-04'&&['yes','unknown','declined','stopped'].includes(r.allowed))
    if(r.validThrough!==null){
      const time=Date.parse(r.validThrough+'T00:00:00Z')
      assert.ok(Number.isFinite(time)&&new Date(time).toISOString().slice(0,10)===r.validThrough)
    }
    const first=cases.get(r.dealId)
    if(first)assert.equal(first.clientId,r.clientId,'同じ案件が別法人に属しています')
    else cases.set(r.dealId,r)
    const group=groups.get(r.clientId)??[]
    group.push(r)
    groups.set(r.clientId,group)
  }
  const eligible:({clientId:number}&ReturnType<typeof scores>)[]=[],excluded:number[]=[]
  for(const [clientId,group] of groups){
    if(group.every(r=>r.allowed==='yes'&&r.ownerId!==null&&r.validThrough!==null&&r.validThrough>='2027-01-31'))
      eligible.push({clientId,...scores(group[0].intake)})
    else excluded.push(clientId)
  }
  const ids=eligible.map(r=>r.clientId)
  const distinct=[...cases.values()].filter(r=>ids.includes(r.clientId))
  const rank=(method:'pilot'|'reference')=>eligible.filter(r=>r[method]!==null)
    .sort((a,b)=>Number(b[method])-Number(a[method])||a.clientId-b.clientId).slice(0,k).map(r=>r.clientId)
  const pilot=rank('pilot'),reference=rank('reference')
  const selection=structuredClone({k,companies:groups.size,distinctIntakes:rows.length,excluded,eligible,distinctDeals:distinct.length,
    missingScores:eligible.filter(r=>r.pilot===null).map(r=>r.clientId),pilot,reference})

  // No result, time or expense is visible to either selector. Never refill a slot.
  function observe(through:string,observations:readonly Observation[]){
    assert.equal(through,'2027-01-31')
    const byDeal=new Map(observations.map(r=>[r.dealId,r]))
    assert.ok(byDeal.size===observations.length&&byDeal.size===distinct.length,'対象案件と観測を照合してください')
    const seen=new Set<number>()
    const deals=distinct.map(r=>{
      const row=byDeal.get(r.dealId)
      assert.ok(row&&row.clientId===r.clientId,'観測の法人と案件を照合してください')
      return settle(row,r.intake,seen)
    })
    const a=summarize(pilot,deals),b=summarize(reference,deals)
    return {deals,eligible:summarize(ids,deals),pilot:a,reference:b,
      next:qualifies(a,b)?'pilot':qualifies(b,a)?'reference':'hold'}
  }
  return {selection,observe}
}

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { assess, pilotWeights } from '../src/lib/growth/lead'
import { evaluateGrowth, type FollowUp, type Intake } from './fixtures/growth-evaluation'

type Result=ReturnType<typeof evaluateGrowth>
const equal={potential:20,fit:20,timing:20,contact:20,profit:20}

// A weighted total cannot identify its five inputs. Capture the fixed rows
// before comparison so a change to the original array cannot change the check.
export function bindIntake(fixed:readonly Intake[]) {
  const basis=new Map(structuredClone(fixed).map(row=>[row[0],row]))
  assert.equal(basis.size,fixed.length,'受付原本の番号が重複しています')
  return (intake:readonly Intake[],original:Result)=>{
    assert.equal(intake.length,basis.size,'受付原本の件数が異なります')
    for(const row of intake)assert.deepEqual(row,basis.get(row[0]),'受付5項目が原本と一致しません')
    return compareRankings(intake,original)
  }
}

// The reference was post-hoc for 601–608. Both rankings see the same January intake and
// exactly the same pairs. Outcomes, costs and work time are never predictors.
function compareRankings(intake:readonly Intake[],original:Result) {
  const records=new Map(original.rows.map(r=>[r.key,r]))
  assert.ok(intake.length && records.size===original.rows.length && records.size===intake.length)
  const rows=intake.map(([key,potential,fit,timing,contact,profit])=>{
    const record=records.get(key)
    assert.ok(record && records.delete(key),'受付と既知結果を1対1で照合してください')
    const rating=(points:number|null)=>points===null?null:{points,reason:'合成相談 '+key+' の受付時記録'}
    const evidence={potential:rating(potential),fit:rating(fit),timing:rating(timing),
      contact:rating(contact),profit:rating(profit)}
    const pilot=assess(evidence).points,reference=assess(evidence,equal).points
    assert.equal(pilot,record.points,'受付時の根拠と既知の点数が一致しません')
    assert.equal(pilot===null,reference===null,'両方式で同じ受付を比較してください')
    return {key,pilot,reference,decision:record.decision}
  })
  const won=rows.filter(r=>r.decision==='won'),lost=rows.filter(r=>r.decision==='lost')
  const pending=rows.filter(r=>r.decision==='pending').map(r=>r.key)
  const missing=rows.filter(r=>r.pilot===null).map(({key,decision})=>({key,decision}))
  const possible=won.length*lost.length
  const pairs=won.flatMap(w=>lost.map(l=>({w,l}))).filter(({w,l})=>w.pilot!==null && l.pilot!==null)
  const compared=pairs.length,omitted=possible-compared
  function tally(method:'pilot'|'reference'){
    let higher=0,tied=0,lower=0
    for(const {w,l} of pairs){
      const a=w[method],b=l[method]
      assert.ok(a!==null && b!==null)
      if(a>b)higher++
      else if(a===b)tied++
      else lower++
    }
    const credit=higher+tied/2
    return {higher,tied,lower,concordance:compared?credit/compared:null,
      allLower:possible?credit/possible:null,allHigher:possible?(credit+omitted)/possible:null}
  }
  const pilot=tally('pilot'),reference=tally('reference')
  const {higher,tied,lower,concordance}=pilot
  assert.deepEqual({won:won.length,lost:lost.length,pending:pending.length,missingScores:missing.length,
    possible,compared,higher,tied,lower,concordance},original.conversion)
  return {rows,pending,missing,possible,compared,omitted,pilot,reference}
}

const hash=(s:string)=>createHash('sha256').update(s).digest('hex')
// Only read the eight literal intake tuples after checking the entire fixed file.
function firstIntake(){
  assert.deepEqual(pilotWeights,{potential:30,fit:25,timing:20,contact:10,profit:15})
  assert.deepEqual(equal,{potential:20,fit:20,timing:20,contact:20,profit:20})
  const method=readFileSync(new URL('./fixtures/growth-evaluation.ts',import.meta.url),'utf8')
  assert.equal(hash(method),'79da71a898601f3f2edc46788fb83fa8518a6c1e68eb2d24900b43cabd75833b','固定した観察期間または評価方法が異なります')
  const source=readFileSync(new URL('./growth-evaluation.synthetic.ts',import.meta.url),'utf8')
  assert.equal(hash(source),'091adbee30030a9dbba9c6f06918095252e094fcbceecb5a163fa0010de9b5e6','固定試料が異なります')
  const intake:Intake[]=source.split('\n').slice(5,13).map(line=>JSON.parse(line.trim().replace(/,$/,'')))
  assert.deepEqual(intake.map(r=>r[0]),[601,602,603,604,605,606,607,608])
  return intake
}

export function requireDistinct(previous:readonly Intake[],next:readonly Intake[]){
  const keys=new Set(previous.map(r=>r[0]))
  const profiles=new Set(previous.map(r=>JSON.stringify(r.slice(1))))
  for(const row of next){
    const [key,...values]=row
    assert.ok(values.length===5 && values.every(v=>v===null || Number.isSafeInteger(v) && v>=0 && v<=100),
      '受付5項目は0〜100の整数または明示した欠測に限ります')
    const profile=JSON.stringify(values)
    assert.ok(!keys.has(key) && !profiles.has(profile),'相談番号または受付5項目が重複しています')
    keys.add(key)
    profiles.add(profile)
  }
}

type Bounds={allLower:number|null;allHigher:number|null}
// A nomination for further checking only. These extremes are not confidence intervals.
export function nextCheck(pilot:Bounds,reference:Bounds){
  if(pilot.allLower===null || pilot.allHigher===null ||
     reference.allLower===null || reference.allHigher===null)return 'hold'
  if(pilot.allLower>Math.max(0.5,reference.allHigher))return 'pilot'
  if(reference.allLower>Math.max(0.5,pilot.allHigher))return 'reference'
  return 'hold'
}

// One predeclared batch. Never import the new inputs from automated regression tests.
export function compareAdditional(intake:readonly Intake[],followUp:readonly FollowUp[]){
  assert.equal(intake.length,8)
  assert.ok(intake.every(([key])=>key<101||key>106),'既知の回帰例を使用できません')
  requireDistinct(firstIntake(),intake)
  const compare=bindIntake(intake)
  const result=evaluateGrowth(intake,followUp)
  const paired=compare(intake,result)
  return {...paired,won:result.conversion.won,lost:result.conversion.lost,
    next:nextCheck(paired.pilot,paired.reference)}
}

if(process.argv[1]===fileURLToPath(import.meta.url)){
  const intake=firstIntake()
  const compareRankings=bindIntake(intake)
  const output=readFileSync(0,'utf8').trim()
  assert.equal(hash(output),'2cb23966f266cce0cb9e79cef75a130b7d80ca248785504d1d997519507e4220','既知8件の回帰出力が異なります')
  const comparison=compareRankings(intake,JSON.parse(output))
  assert.deepEqual(comparison.reference,{higher:5,tied:0,lower:4,concordance:5/9,allLower:5/12,allHigher:8/12})
  console.log(JSON.stringify({cohort:'known',unused:0,source:'9545866fab2c8af7fcb9172ad4bab3a13e1ebddc',
    intakeOn:'2027-01-04',from:'2027-01-05',through:'2027-01-31',zone:'Asia/Tokyo',
    ...comparison}))
}

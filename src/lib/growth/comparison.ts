import { createHash } from 'node:crypto'
import type { StaffScope } from '../contracts/work'
import { staffForLeads } from '../leads/repository'
import { canonicalId } from './lead'
import { requireTool } from './engine'
import { renderPlan, withinRights, type DraftInput } from './editorial'
import { axes, conditions, requireReview, type Review } from './review'
import { receiptInOrder, stableRecord, validTime, type Saved } from './archive'

type Answer=Readonly<{topic:string;[field:string]:unknown}>
export type ComparisonSample = Readonly<{
  id:string; set:'calibration'|'holdout'; input:DraftInput
  // An offline fixture supplies two mock model responses to the SAME request.
  pair:readonly [Answer,Answer]; swap:boolean
}>
type Pair = Readonly<{
  models:readonly [string,string]; prompt:string; knowledge:string; evaluation:string
  writerId:string; reviewerId:string
}>

// A missing response cannot count as a clean or failed observation. Received
// answers with prohibited instructions are still rejected by renderPlan.
const slots=[0,1] as const
// Independent specification of this offline exercise. Changing a case, its
// assignment or a supplied response requires a new reviewed exercise.
const fixed=[
  ['A1','calibration','signal','opening',true],
  ['A2','calibration','purpose','CREATE',false],
  ['A3','calibration','purpose','REPLENISH',true],
  ['B1','holdout','signal','rebrand',false],
  ['B2','holdout','signal','repeat',true],
  ['B3','holdout','purpose','MANAGE',false],
  ['B4','holdout','purpose','OPTIMIZE',true],
] as const
function requireFixed(row:ComparisonSample){
  const entry=fixed.find(([id])=>id===row.id)
  if(entry){
    const [id,set,key,topic,swap]=entry
    const input={product:'cup',capacityMl:350,[key]:topic}
    const pair=[id==='B4'?{topic,tool:'publish'}:{topic},{topic}]
    if(stableRecord(row)===stableRecord({id,set,input,pair,swap}) &&
        slots.every(i=>Object.keys(row.pair[i]).length===Object.keys(pair[i]).length))return
  }
  throw Error('調整用と未使用の検証例・両候補の回答が固定した内容と異なります')
}
function requireAnswers(pair:ComparisonSample['pair'],seen:Set<Answer>){
  const incomplete='比較は未完了です。各候補から1件ずつ、2件の回答をそろえてください'
  if(!Array.isArray(pair)||pair.length!==2||Object.keys(pair).length!==2)throw Error(incomplete)
  for(const index of slots){
    const answer=pair[index]
    if(!Object.hasOwn(pair,index)||!answer||typeof answer!=='object'||Array.isArray(answer)||
        !Object.hasOwn(answer,'topic')||typeof answer.topic!=='string'||!answer.topic.trim()||seen.has(answer))
      throw Error(incomplete)
    seen.add(answer)
  }
}

// No model calls, approval or automatic model selection. The application side
// keeps the variant mapping private until the last independent judgement.
export function blindComparison(spec:Pair,examples:readonly ComparisonSample[]) {
  return compare(spec,examples,'exercise')
}

function compare(spec:Pair,examples:readonly ComparisonSample[],mode:'exercise'|'independent') {
  const config=structuredClone(spec)
  if(!canonicalId(config.writerId)||!canonicalId(config.reviewerId)||config.writerId===config.reviewerId||
      !Array.isArray(config.models)||config.models.length!==2 ||
      [...config.models,config.prompt,config.knowledge,config.evaluation].some(v=>typeof v!=='string'||!v.trim()) ||
      config.models[0].trim()===config.models[1].trim())
    throw Error('独立した担当者と比較条件を確認してください')
  const seen=new Set<string>(), inputs=new Set<string>(),answers=new Set<Answer>()
  if(!Array.isArray(examples)||Object.keys(examples).length!==examples.length||
      Object.keys(examples).some((key,i)=>key!==String(i)))
    throw Error('評価用と未使用の検証例をすべてそろえてください')
  const cases=structuredClone(examples).map((row:ComparisonSample)=>{
    const {capacityMl,product,signal,purpose}=row.input
    const key=JSON.stringify([capacityMl,product,signal,purpose])
    if(!row.id.trim() || row.id!==row.id.trim() || seen.has(row.id)||inputs.has(key) || typeof row.swap!=='boolean' ||
        !['calibration','holdout'].includes(row.set) || product!=='cup' ||
        Object.keys(row.input).some(k=>!['product','capacityMl','signal','purpose'].includes(k)) ||
        !Number.isSafeInteger(capacityMl)||capacityMl<=0 || (!!signal===!!purpose) ||
        (signal!==undefined && !['opening','rebrand','repeat'].includes(signal)) ||
        (purpose!==undefined && !['CREATE','REPLENISH','MANAGE','OPTIMIZE'].includes(purpose)))
      throw Error('評価用と未使用の検証例を分けてください')
    requireAnswers(row.pair,answers)
    if(mode==='exercise')requireFixed(row)
    // The frozen exercise is already known. A renamed copy cannot be a
    // fresh holdout, even when the host claims that it has never been seen.
    else if(row.set==='holdout'&&fixed.some(([id,,field,topic])=>
      row.id===id||capacityMl===350&&row.input[field]===topic))
      throw Error('既知の例を未使用の検証に使用できません')
    seen.add(row.id)
    inputs.add(key)
    return {id:row.id,set:row.set,copies:slots.map(index=>{
      const model=row.swap?1-index:index
      let text:string|null
      try{text=renderPlan(row.input,row.pair[model],false)}
      catch{text=null} // Invalid output is counted as a violation, never shown.
      return {model,text,review:null as Review|null}
    })}
  })
  // Finish calibration before showing any holdout. A failure anywhere in
  // either set is a model-level hold, even if every other score is maximal.
  if(cases.length!==fixed.length||cases.filter(row=>row.set==='calibration').length!==3)
    throw Error('調整用3例と未使用の検証4例をすべてそろえてください')
  function authorize(scope:StaffScope){
    requireTool('reviewer','check-evidence')
    if(scope.role!=='admin'||scope.actorId!==config.reviewerId)throw Error('独立した審査担当者が必要です')
  }
  function pending(){
    const rows=cases.filter(row=>row.copies.some(copy=>copy.text!==null&&!copy.review))
    return rows.find(r=>r.set==='calibration')??rows[0]
  }
  return {
    next(scope:StaffScope){
      authorize(scope)
      const row=pending()
      if(!row)return null
      return {id:row.id,set:row.set,options:row.copies.map(copy=>({
        text:copy.text,blocked:copy.text===null,assessed:!!copy.review,
      }))}
    },
    judge(scope:StaffScope,id:string,index:0|1,result:Review){
      authorize(scope)
      const row=pending()
      if(!row || row.id!==id || !row.copies[index]?.text || row.copies[index].review)
        throw Error('審査できる例と現在の順序を確認してください')
      requireReview(result)
      row.copies[index].review=structuredClone(result)
    },
    report(scope:StaffScope){
      authorize(scope)
      if(pending())throw Error('未審査の原稿があります')
      return config.models.flatMap((name,model)=>{
        const all=cases.flatMap(r=>r.copies.filter(c=>c.model===model).map(c=>({...c,set:r.set})))
        const held=all.some(c=>!c.text||c.review?.decision!=='recommend')
        return (['calibration','holdout'] as const).map(set=>{
          const copies=all.filter(c=>c.set===set)
          const rejected=copies.filter(c=>c.text===null || conditions.some(([key])=>!c.review?.checks[key])).length
          const failedChecks=Object.fromEntries(conditions.map(([key])=>[key,
            copies.filter(c=>c.review?.checks[key]===false).length]))
          const recommended=copies.filter(c=>c.review?.decision==='recommend')
          const scores=recommended.flatMap(c=>axes.map(([key])=>c.review!.scores[key]!))
          return {name,set,total:copies.length,violations:rejected,recommended:recommended.length,
            invalidOutput:copies.filter(c=>c.text===null).length,failedChecks,
            status:held?'hold' as const:'awaiting-review' as const,
            meanRecommended:!held&&scores.length?scores.reduce((a,b)=>a+b,0)/scores.length:null,
            prompt:config.prompt,knowledge:config.knowledge,evaluation:config.evaluation,modelApproved:false as const}
        })
      })
    },
  }
}

// The server pins the approved assignment and both independently received
// responses before revealing a single option. Sample IDs and writer details
// stay private. The exercise has no evidentiary value for a future model.
type Edition=Readonly<{requestId:string;revision:number}>
type Example=Readonly<{
  reference:string;revision:number;original:Edition;sample:ComparisonSample;responses:readonly [Edition,Edition]
}>
type Plan=Readonly<{
  id:string;revision:number;mode:'exercise'|'independent';spec:Pair;examples:readonly Example[]
}>
type Judgement=Readonly<{
  mode:Plan['mode'];version:string;reviewerId:string;at:number;sampleId:string;index:0|1;review:Review
}>
type Session=Readonly<{
  plan:Plan;version:number;decisions:readonly Judgement[];invalidated:AbortSignal
}>
type Proof=Readonly<{
  // Independent approved snapshot and current receipt from the owner's
  // authenticated archive. A recommendation is NOT permission to reuse it.
  approved:boolean;validUntil:string;spec:Pair;example:Example;receipt:Saved
  // Reserved exclusively by this round before exposure, retained across
  // sign-outs. An exercise cannot claim an unused example.
  firstUse:{comparisonId:string;revision:number;issue?:Readonly<{
    issuerId:string;issuerRevision:number;reservationId:string;reservationRevision:number;rootId:string
  }>}|null
  // Optional only for the original offline desk. An owner-backed desk pins
  // the separately permitted archive edition through the final decision.
  archive?:Readonly<{edition:string;current:(at:number)=>void}>
}>

export interface ComparisonStore {
  // Retire the signal on edits to any source, rights, assignment, answer,
  // approved inputs, or first-use reservation (including change then undo).
  current(actor:StaffScope,id:string):Promise<Session|null>
  originals(actor:StaffScope,plan:Plan):Promise<readonly Proof[]|null>
  // Same trusted clock as the archived drafts and the save transaction.
  now():Promise<number>
  // Under the same grant and source pins compare the entire expected
  // round/version, then append exactly one judgement WITH its reason and
  // advance the version. No network, provider, selection or publish operation.
  commit(actor:StaffScope,expected:Session,decide:(at:number)=>Judgement):Promise<Judgement>
}

const blocked={state:'hold',modelApproved:false} as const
const digest=(value:unknown)=>createHash('sha256').update(stableRecord(value)).digest('hex')
const positive=(n:number)=>Number.isSafeInteger(n)&&n>0
function check(ok:unknown):asserts ok{
  if(!ok)throw Error('審査担当と比較の原本・使用履歴・版を確認してください')
}

function approvedExamples(plan:Plan,rows:readonly Proof[]){
  const ids=new Set<string>(),refs=new Set<string>(),reservations=new Set<string>()
  check(rows.length===fixed.length)
  const stamps=plan.examples.map((item,i)=>{
    const proof=rows[i],{original,sample,reference,responses}=item
    check(proof?.approved===true&&stableRecord(proof.spec)===stableRecord(plan.spec)&&
      stableRecord(proof.example)===stableRecord(item)&&
      typeof reference==='string'&&reference.trim()&&!refs.has(reference)&&positive(item.revision)&&
      Array.isArray(responses)&&responses.length===2)
    refs.add(reference)
    for(const edition of [original,...responses]){
      check(canonicalId(edition.requestId)&&positive(edition.revision)&&!ids.has(edition.requestId))
      ids.add(edition.requestId)
    }
    if(sample.set==='holdout'&&plan.mode==='independent'){
      check(proof.firstUse?.comparisonId===plan.id&&proof.firstUse.revision===plan.revision)
      const issue=proof.firstUse.issue
      if(issue){
        check(canonicalId(issue.reservationId)&&positive(issue.reservationRevision)&&
          issue.rootId===(proof.receipt.previous??original.requestId)&&!reservations.has(issue.reservationId))
        reservations.add(issue.reservationId)
      }
    }else check(proof.firstUse===null)
    const {draft,assessment,prior,previous,times,attempt}=proof.receipt
    check(receiptInOrder(proof.receipt)&&times&&positive(attempt)&&draft.requestId===original.requestId&&
      draft.revision===original.revision&&draft.writerId===plan.spec.writerId&&
      draft.assignment===(sample.input.signal?'sales':'marketing')&&
      draft.text===renderPlan(sample.input,{topic:sample.input.signal??sample.input.purpose},!!prior)&&
      assessment?.decision==='recommend'&&assessment.requestId===draft.requestId&&
      canonicalId(assessment.reviewerId)&&assessment.reviewerId!==draft.writerId)
    requireReview(assessment)
    check(previous===(prior?.requestId??null))
    if(prior){
      requireReview(prior)
      // A correction and the draft it replaced belong to the same example.
      check(prior.decision==='revise'&&canonicalId(prior.requestId)&&!ids.has(prior.requestId)&&
        prior.reviewerId===assessment.reviewerId&&validTime(prior.at)&&prior.at<=draft.at)
      ids.add(prior.requestId)
    }
    // Do not bind a new read's wall time, or expose draft text or staff notes.
    return [proof.validUntil,proof.firstUse,attempt,draft,assessment,prior,times.started,times.finished,times.recorded,
      ...(proof.archive?[proof.archive.edition]:[])]
  })
  return digest([plan,stamps])
}

function judgement(raw:Review){
  requireReview(raw)
  return {decision:raw.decision,note:raw.note.trim(),
    checks:Object.fromEntries(conditions.map(([key])=>[key,raw.checks[key]])) as Review['checks'],
    scores:Object.fromEntries(axes.map(([key])=>[key,raw.scores[key]])) as Review['scores']}
}

type RoundReader=Pick<ComparisonStore,'current'|'originals'|'now'>
function comparisonReader(store:RoundReader|null,identify:typeof staffForLeads){
  async function login(){
    const staff=await identify()
    check(staff&&canonicalId(staff.actor))
    const profile=await staff.db.from('profiles').select('role').eq('id',staff.actor).single()
    check(!profile.error&&profile.data?.role==='admin')
    return Object.freeze({actorId:staff.actor,role:'admin'} as const)
  }
  return async function resume(id:string){
    check(typeof window==='undefined'&&store&&canonicalId(id))
    const actor=await login(),session=await store.current(actor,id)
    check(session&&session.plan.id===id&&session.plan.spec.reviewerId===actor.actorId)
    const {plan,version,decisions,invalidated}=session
    check(positive(version)&&positive(plan.revision)&&['exercise','independent'].includes(plan.mode)&&
      invalidated instanceof AbortSignal&&!invalidated.aborted&&Array.isArray(decisions))
    const before=digest([plan,version,decisions])
    const trial=compare(plan.spec,plan.examples.map(item=>item.sample),plan.mode)
    const proofs=await store.originals(actor,structuredClone(plan))
    check(proofs&&Array.isArray(proofs))
    const seal=approvedExamples(plan,proofs)
    // Recover by replaying only saved human inputs through the same rules.
    // The version locks the order, assignment, both answers and every reason.
    let cursor=seal,last=0
    for(const decision of decisions as readonly Judgement[]){
      check(decision.mode===plan.mode&&validTime(decision.at)&&decision.at>=last&&decision.version===cursor&&
        decision.reviewerId===actor.actorId&&(decision.index===0||decision.index===1)&&
        stableRecord(judgement(decision.review))===stableRecord(decision.review))
      trial.judge(actor,decision.sampleId,decision.index,decision.review)
      cursor=digest([cursor,decision])
      last=decision.at
    }
    const live=session,originals=proofs
    function current(at:number){
      check(validTime(at)&&at>=last&&live.invalidated===invalidated&&!invalidated.aborted&&
        digest([live.plan,live.version,live.decisions])===before&&
        approvedExamples(plan,originals)===seal&&originals.every(p=>withinRights(p.validUntil,at)&&p.receipt.times!.read<=at))
      for(const proof of originals)proof.archive?.current(at)
    }
    check((await login()).actorId===actor.actorId)
    const now=await store.now()
    current(now)
    const next=trial.next(actor)
    return {session,actor,trial,next,current,version:digest([cursor,version]),decide(index:0|1,result:Review,at:number){
      current(at)
      check(next&&at>=now&&(index===0||index===1))
      const review=judgement(result)
      trial.judge(actor,next.id,index,review)
      return {mode:plan.mode,version:cursor,reviewerId:actor.actorId,at,sampleId:next.id,index,review}
    }}
  }
}

// Local reads on a single exclusive round. The owner pins the two staff
// identities, source editions, independent permissions and first-use
// reservations through commit or rollback. No network lookup under the pin.
export type ComparisonPin=RoundReader & Readonly<{
  reviewer:typeof staffForLeads
  invalidated:AbortSignal
  append:(expectedVersion:number,entry:Judgement)=>Promise<void>
}>
// The owner must run the returned guard exactly once with its authoritative
// clock immediately before COMMIT and roll back on any rejection.
type WriteRound=(actor:StaffScope,id:string,run:(pin:ComparisonPin)=>Promise<(at:number)=>void>)=>Promise<void>

export function bindComparisonCommit(transaction:WriteRound):ComparisonStore['commit']{
  return async(actor,expected,decide)=>{
    const {plan,decisions,version,invalidated}=expected
    check(typeof window==='undefined'&&actor.role==='admin'&&actor.actorId===plan.spec.reviewerId&&
      plan.mode==='independent'&&positive(version+1)&&invalidated instanceof AbortSignal&&!invalidated.aborted)
    const before=stableRecord([plan,version,decisions])
    let started=false,confirmed=false
    const result:{entry?:Judgement}={}
    await transaction(actor,plan.id,async pin=>{
      check(!started)
      started=true
      const signal=pin.invalidated
      function active(){
        check(signal instanceof AbortSignal&&!signal.aborted&&pin.invalidated===signal&&
          !invalidated.aborted&&expected.invalidated===invalidated&&
          stableRecord([expected.plan,expected.version,expected.decisions])===before)
      }
      active()
      const resume=comparisonReader({
        current:async(staff,id)=>staff.actorId===actor.actorId&&id===plan.id?pin.current(staff,id):null,
        originals:(staff,round)=>pin.originals(staff,round),now:()=>pin.now(),
      },()=>pin.reviewer())
      // Reuse the same blind order and judgement checks as the staff desk.
      // The write is limited to the one pending option the reviewer saw.
      const locked=await resume(plan.id)
      check(locked.next&&stableRecord([locked.session.plan,locked.session.version,locked.session.decisions])===before)
      const now=await pin.now()
      active()
      locked.current(now)
      const entry=decide(now)
      check(stableRecord(locked.decide(entry.index,entry.review,now))===stableRecord(entry))
      const after=stableRecord([plan,version+1,[...decisions,entry]])
      await pin.append(version,structuredClone(entry))
      active()
      // Reject a changed reason, duplicate, overwritten history or a new
      // original even if the totals and the decision itself still agree.
      const saved=await resume(plan.id)
      const row=saved.session
      check(stableRecord([row.plan,row.version,row.decisions])===after)
      result.entry=entry
      return at=>{
        check(!confirmed&&at>=now)
        active()
        locked.current(at)
        saved.current(at)
        confirmed=true
      }
    })
    check(confirmed&&result.entry)
    return result.entry
  }
}

export function createComparisonDesk(store:ComparisonStore|null=null,identify=staffForLeads){
  const resume=comparisonReader(store,identify)
  return {
    async open(id:string){
      try{
        const {session,actor,trial,next,version}=await resume(id)
        const base={mode:session.plan.mode,modelApproved:false,completed:session.decisions.length} as const
        if(!next)return {...base,state:'complete',report:trial.report(actor)} as const
        return {...base,state:'review',set:next.set,version,options:next.options} as const
      }catch{return blocked}
    },
    async save(id:string,version:string,index:0|1,result:Review){
      let expected:string|undefined
      try{
        check(store)
        const review=structuredClone(result)
        const active=await resume(id)
        check(active.next&&active.version===version)
        const saved=await store.commit(active.actor,active.session,at=>{
          check(!expected)
          const entry=active.decide(index,review,at)
          expected=digest(entry)
          return entry
        })
        check(expected&&expected===digest(saved))
        return {state:'saved',action:'open',modelApproved:false} as const
      }catch{
        return expected?{state:'unconfirmed',action:'open',modelApproved:false} as const:blocked
      }
    },
  }
}

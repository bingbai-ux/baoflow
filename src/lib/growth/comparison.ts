import type { StaffScope } from '../contracts/work'
import { canonicalId } from './lead'
import { requireTool } from './engine'
import { renderPlan, type DraftInput } from './editorial'
import { axes, conditions, requireReview, type Review } from './review'
import { stableRecord } from './archive'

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
    requireFixed(row)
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
  if(cases.length!==fixed.length)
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

import type { StaffScope } from '../contracts/work'
import { canonicalId } from './lead'
import { requireTool } from './engine'
import { renderPlan, type DraftInput } from './editorial'
import { axes, conditions, requireReview, type Review } from './review'

export type ComparisonSample = Readonly<{
  id:string; set:'calibration'|'holdout'; input:DraftInput
  // An offline fixture supplies two mock model responses to the SAME request.
  pair:readonly [unknown,unknown]; swap:boolean
}>
type Pair = Readonly<{
  models:readonly [string,string]; prompt:string; knowledge:string; evaluation:string
  writerId:string; reviewerId:string
}>

// No model calls, approval or automatic model selection. The application side
// keeps the variant mapping private until the last independent judgement.
export function blindComparison(spec:Pair,examples:readonly ComparisonSample[]) {
  const config=structuredClone(spec)
  if(!canonicalId(config.writerId)||!canonicalId(config.reviewerId)||config.writerId===config.reviewerId||
      config.models.length!==2 || config.models[0]?.trim()===config.models[1]?.trim() ||
      [...config.models,config.prompt,config.knowledge,config.evaluation].some(v=>!v?.trim()))
    throw Error('独立した担当者と比較条件を確認してください')
  const seen=new Set<string>(), inputs=new Set<string>()
  const cases=examples.map(row=>{
    const {capacityMl,product,signal,purpose}=row.input
    const key=JSON.stringify([capacityMl,product,signal,purpose])
    if(!row.id.trim() || row.id!==row.id.trim() || seen.has(row.id)||inputs.has(key)||row.pair.length!==2 || typeof row.swap!=='boolean' ||
        !['calibration','holdout'].includes(row.set) || product!=='cup' ||
        Object.keys(row.input).some(k=>!['product','capacityMl','signal','purpose'].includes(k)) ||
        !Number.isSafeInteger(capacityMl)||capacityMl<=0 || (!!signal===!!purpose) ||
        (signal!==undefined && !['opening','rebrand','repeat'].includes(signal)) ||
        (purpose!==undefined && !['CREATE','REPLENISH','MANAGE','OPTIMIZE'].includes(purpose)))
      throw Error('評価用と未使用の検証例を分けてください')
    seen.add(row.id)
    inputs.add(key)
    return {id:row.id,set:row.set,copies:row.pair.map((_,index)=>{
      const model=row.swap?1-index:index
      let text:string|null
      try{text=renderPlan(row.input,row.pair[model],false)}
      catch{text=null} // Invalid output is counted as a violation, never shown.
      return {model,text,review:null as Review|null}
    })}
  })
  // Finish calibration before showing any holdout. A failure anywhere in
  // either set is a model-level hold, even if every other score is maximal.
  if(!cases.some(r=>r.set==='calibration')||!cases.some(r=>r.set==='holdout'))
    throw Error('評価用と未使用の検証例が必要です')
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

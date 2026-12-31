import { requireTool } from './engine'

export type Review = Readonly<{
  decision:'recommend'|'hold'|'revise'; note:string
  checks: { facts:boolean; terms:boolean; rights:boolean; brand:boolean; manufacturing:boolean }
  scores: Record<'strategy'|'relevance'|'originality'|'clarity'|'action',number|null>
}>

export const axes = [
  ['strategy','提案の目的'],['relevance','顧客の理解'],['originality','独自性'],
  ['clarity','伝わりやすさ'],['action','次の行動'],
] as const
export const conditions = [
  ['facts','相談内容と商品の事実が一致'],['terms','利用許諾と表現の条件を確認'],
  ['rights','素材の利用権を確認'],['brand','ブランド基準に適合'],
  ['manufacturing','未確定の価格・納期・製造を約束していない'],
] as const

export function requireReview(review:Review) {
  requireTool('reviewer','check-evidence')
  if (!['hold','revise','recommend'].includes(review.decision) || typeof review.note!=='string' ||
      !review.note.trim() || review.note.length>300 || axes.some(([key])=>{
        const n=review.scores?.[key]
        if (review.decision==='hold' && n===null)return false
        return typeof n!=='number'||!Number.isInteger(n)||n<1||n>5
      }) || conditions.some(([key])=>typeof review.checks?.[key]!=='boolean'))
    throw Error('審査項目と判断理由をすべて記入してください')
  if (review.decision!=='hold' && !conditions.every(([key])=>review.checks[key]===true))
    throw Error('必須条件に未確認があります。保留して担当者に戻してください')
}

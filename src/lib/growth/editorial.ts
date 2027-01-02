import type { Product } from '../contracts/catalog'
import { sameProduct } from '../contracts/catalog'
import { specIssues } from '../process/package-spec'
import type { Assignment, Opportunity, Purpose } from './lead'

// The model sees no contact, name, prices, URLs, raw source or uploaded asset.
// Marketing is a brief by buying purpose. It never inherits a contact's message.
export type DraftInput = Readonly<{capacityMl:number; product:'cup'} & (
  | {signal:Opportunity['signal']; purpose?:never}
  | {purpose:Purpose; signal?:never}
)>

const topics = {
  opening:['新しいお店で使うカップ','開店日と、およそのご使用数を教えていただけますか。','開店までに必要な個数をお知らせください。'],
  rebrand:['ロゴの変更に合わせたカップ','新しいロゴの切替時期と、ご希望の印刷色を教えていただけますか。','まずロゴを切り替える時期をお知らせください。'],
  'new-product':['新商品に使うカップ','ご予定の飲み物と、およそのご使用数を教えていただけますか。','まず飲み物の種類をお知らせください。'],
  repeat:['カップの追加手配','今の在庫がなくなりそうな時期と、前回からの変更点を教えていただけますか。','まず今の在庫がなくなりそうな時期をお知らせください。'],
}
const campaigns = {
  CREATE:['新しいカップを選ぶとき','使う飲み物と、一日に必要な個数を書き出しましょう。','まず、カップに注ぐ飲み物の量を確かめましょう。'],
  REPLENISH:['カップを追加するとき','残りの個数と、使い切る日を確かめましょう。','まず、手元のカップの残数を数えましょう。'],
  MANAGE:['保管場所を決めるとき','箱の大きさと、一度に受け取れる量を確認しましょう。','まず、置き場所の奥行きを測りましょう。'],
  OPTIMIZE:['注文数を見直すとき','使い切るまでの期間と保管費を合わせて比べましょう。','まず、一か月の使用数を確認しましょう。'],
}

// Date.parse alone silently moves e.g. February 30 into March. Validate
// the written calendar day before converting a zoned timestamp to an instant.
export function withinRights(validUntil:string,at:number){
  if(typeof validUntil!=='string'||!Number.isSafeInteger(at)||validUntil.startsWith('0000')||
     !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(validUntil))return false
  const day=validUntil.slice(0,10)
  const date=new Date(day+'T00:00:00Z')
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0,10)===day && Date.parse(validUntil)>at
}

export function draftInput(product:Product, record:Opportunity, assignment:Assignment, knowledge:string, at:number):DraftInput {
  const spec=product.specification
  const capacityMl=spec?.fields?.capacity
  if (!Object.hasOwn(topics,record.signal) || !Object.hasOwn(campaigns,record.segment.purpose) ||
      product.basis?.kind!=='synthetic' || !product.basis.reference?.trim() || !product.specRevision?.trim() ||
      !product.sku?.trim() || product.unit!=='個' || product.standard!==true || spec?.schema_version!==1 ||
      spec.template!=='cup' || typeof capacityMl!=='number' || !Number.isFinite(capacityMl) || capacityMl<=0 ||
      specIssues(spec).length) throw Error('参照できる紙カップの規格と相談の根拠を確認してください')

  const guide=record.guide
  if (!guide || guide.approved!==true || guide.tone!=='plain' || guide.version!==record.brandVersion ||
      guide.knowledge!==knowledge || !guide.basis?.trim() || guide.rights!=='internal-text' ||
      !sameProduct(product,guide) || !Array.isArray(guide.uses) || !guide.uses.includes(assignment) ||
      !withinRights(guide.validUntil,at) ||
      (assignment==='marketing' && (guide.audience!==record.segment.purpose || record.campaignApproved!==true)))
    throw Error('案内の用途・ブランドの版・権利・有効期限を照合してください')

  if (assignment==='marketing') return Object.freeze({product:'cup',capacityMl,purpose:record.segment.purpose})
  if (assignment==='sales') return Object.freeze({product:'cup',capacityMl,signal:record.signal})
  throw Error('許可された担当ではありません')
}

// Only approved text is rendered. Never evaluate a tool, URL, price or promise from model output.
export function renderPlan(input:DraftInput,raw:unknown,correction:boolean) {
  const intent=input.signal??input.purpose
  if (!raw || typeof raw!=='object'||Array.isArray(raw)||Object.keys(raw).length!==1 ||
      !Object.hasOwn(raw,'topic') || !('topic' in raw) || raw.topic!==intent)
    throw Error('許可された提案の範囲を超えています')
  const variant=correction?2:1
  if(input.signal){
    const topic=topics[input.signal]
    return topic[0]+'について、'+input.capacityMl+'mlの紙カップを候補にご案内します。'+topic[variant]+
      '仕様と数量を伺ったうえで、お見積と納期を確認します。'
  }
  const brief=campaigns[input.purpose]
  return brief[0]+'。'+brief[variant]+input.capacityMl+'mlの紙カップを例に、数量別のお見積をご相談いただけます。'
}

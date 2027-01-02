export type Currency = 'USD' | 'CNY' | 'JPY'
export type Classification = 'contract' | 'reference' | 'unconfirmed' | 'expired'
export type Kind = 'rate' | 'actual'
export type Provider = { id: string; name: string }
export type FormFields = Record<string,string>

export const classNames:Record<Classification,string> = {
  unconfirmed:'運賃未確認', reference:'参考運賃', contract:'契約確認済み', expired:'適用期限切れ・参考',
}
export const prompts = {
  price:'先に価格表で工場単価・送料・提示単価を保存してください。',
  legacy:'運賃の固定記録がない従来の見積です。履歴のみ確認できます。',
  excluded:'採用対象外の見積です。合計や実費照合には含めません。',
  stale:'仕様変更前の行です。最新の仕様で価格を確認してください。',
  changed:'提示時と現在の内容が異なります。提示時の記録を表示しています。',
  sent:'顧客の回答待ちです。運賃の変更には提示の取り消しが必要です。',
  rate:'物流会社の見積書と、価格表に保存した送料総額を照合してください。',
  receiving:'採用行の全便で配達・全数検収を確認すると、請求明細を照合できます。',
  actual:'この採用行に含まれる全便の請求明細を照合してください。',
  legacy_actual:'案件単位の実費が既にあります。通貨・配賦の確認が必要なため、新たな実費照合を停止しています。',
}
export interface Expected {
  state:keyof typeof prompts
  head:string|null
  offer:string|null
  actual:string|null
  plans:{id:string;number:string;quantity:number}[]|null
  basis:{
    quote_id:string; price_revision:string; spec_revision:string|null; quantity:number; unit:string|null
    method:'sea'|'air'|null; factory:string|null; domestic:string|null; freight:string|null; saved_usd:string|null
  }
}
export interface FreightLine {
  id:string; product:string|null; variant:string|null; version:number; factory:string|null
  expected:Expected; round:number|null; classification:Classification
  rate:{version:number;data:FormFields}|null
  actual:{version:number;data:{entries:FormFields[]};totals:{actual_usd:string|null;variance_usd:string|null}}|null
  history:{revision:number;kind:Kind;at:string;reference:string|null;note:string|null;by:string;
    classification:Classification|null;saved_usd:string|null;actual_usd:string|null}[]
}
export interface Freight {archived:boolean;rows:FreightLine[];partners:Provider[]}
export interface Command {
  id:string;dealId:string;quoteId:string;kind:Kind;expected:Expected;input:Record<string,unknown>
}

export function readFields(form:FormData,partners:Provider[],prefix=''):FormFields {
  const data:FormFields={}
  for (const [k,v] of form.entries()) {
    if (!k.startsWith(prefix) || k==='confirmed' || typeof v!=='string' || !v.trim()) continue
    const name=k.slice(prefix.length)
    if (name==='provider_id') {
      const chosen=partners.find(p=>p.id===v)
      if (!chosen) throw new Error('会社の登録を再確認してください。')
      data.provider_name=chosen.name
    }
    data[name]=v.trim()
  }
  return data
}

export function readable(value?:string|null) {
  if (value==null || value==='') return '未確認'
  const [whole,part]=value.split('.')
  const fraction=part?.replace(/0+$/,'')
  return whole.replace(/\B(?=(\d{3})+(?!\d))/g,',')+(fraction?'.'+fraction:'')
}

export function amount(value?:string|null,currency?:string) {
  if (!value || !currency) return '未確認'
  return readable(value)+' '+currency
}
export function canEdit(line:FreightLine,archived:boolean):Kind|null {
  const state=line.expected.state
  return !archived && (state==='rate'||state==='actual') ? state : null
}

export function validFreight(value:unknown):value is Freight {
  if (!value || typeof value!=='object') return false
  const data=value as Freight
  return typeof data.archived==='boolean' && Array.isArray(data.partners) && Array.isArray(data.rows)
    && data.rows.every(row=>row?.id && row.expected?.basis?.quote_id===row.id
      && Object.hasOwn(prompts,row.expected.state) && Object.hasOwn(classNames,row.classification)
      && Array.isArray(row.history))
}

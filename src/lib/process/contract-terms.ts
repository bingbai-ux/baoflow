export const conditions={
  full:{mode:'full_prepaid',balance:'before_shipment',label:'全額を発注前に支払う'},
  half:{mode:'half_prepaid',balance:'before_shipment',label:'半額を発注前に、残額を出荷前に支払う'},
  later:{mode:'half_prepaid',balance:'after_delivery',label:'半額を発注前に、残額を納品後に支払う'},
  credit:{mode:'postpaid',balance:'after_delivery',label:'全額を納品後に支払う'},
} as const
export type ConditionKey=keyof typeof conditions
export type ContractTerms={choice:ConditionKey|'';freight:string;schedule:string}
export interface AgreedTerms {
  payment_conditions?:{mode:string;balance_due:string;upfront_jpy:string;shipment_required_jpy:string}
  freight_scope?:string
  schedule?:string
}
export function previewTerms(total:number,form:ContractTerms):AgreedTerms|null{
  if(!Number.isSafeInteger(total)||total<=0||!form.choice||!Object.hasOwn(conditions,form.choice))return null
  const {mode,balance}=conditions[form.choice]
  const upfront=mode==='full_prepaid'?total:mode==='postpaid'?0:Math.ceil(total/2)
  return {payment_conditions:{mode,balance_due:balance,upfront_jpy:String(upfront),shipment_required_jpy:String(balance==='before_shipment'?total:upfront)},
    freight_scope:form.freight.trim(),schedule:form.schedule.trim()}
}
export function contractNotes(s:AgreedTerms){
  const c=s.payment_conditions
  if(!c)return []
  const timing=Object.values(conditions).find(x=>x.mode===c.mode&&x.balance===c.balance_due)
  if(!timing||![c.upfront_jpy,c.shipment_required_jpy].every(v=>/^\d+$/.test(v)&&Number.isSafeInteger(Number(v))))throw new Error('支払条件を読み取れません。発行元に確認してください。')
  return ['支払条件　'+timing.label,
    '発注前 '+Number(c.upfront_jpy).toLocaleString('ja-JP')+'円 ／ 出荷前の累計 '+Number(c.shipment_required_jpy).toLocaleString('ja-JP')+'円'+(c.mode==='half_prepaid'?'（前払額の1円未満は切り上げ）':''),
    '送料　'+(s.freight_scope||'未記載'),'納期　'+(s.schedule||'未記載')]
}

/** Invoice review and issue must use the exact same normalised values. */
export function agreementInput(issueDate:string,dueDate:string,issuerId:string,terms?:ContractTerms) {
  const common={p_issue_date:issueDate,p_due_date:dueDate,p_issuer_id:issuerId}
  if (!terms) return common
  const rule=terms.choice && Object.hasOwn(conditions,terms.choice) ? conditions[terms.choice] : null
  if (!rule || typeof terms.freight!=='string' || typeof terms.schedule!=='string' ||
    !terms.freight.trim() || !terms.schedule.trim()) return null
  return {...common,p_mode:rule.mode,p_balance:rule.balance,p_scope:terms.freight.trim(),p_schedule:terms.schedule.trim()}
}

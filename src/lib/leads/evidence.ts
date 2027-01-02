import {dateInJapan, uuid} from './lead'

export const confidence = {unknown:'未確認',reported:'伝聞・確認中',verified:'確認済み'}
export const consent = {unknown:'未確認',granted:'同意あり',denied:'同意なし・拒否'}
export const purposes = {unknown:'未確認',internal:'社内・取引対応のみ',growth:'営業案内に利用可',none:'利用不可'}
export const decisions = {unknown:'営業案内は保留',stopped:'連絡停止中',allowed:'選択した担当者へ営業案内可'}

export type EvidenceScope = {leadId:string; clientId:string|null; actorId:string}
export type Evidence = {
  provider:string|null; acquired_on:string|null; basis:string
  confidence:keyof typeof confidence; consent:keyof typeof consent; purpose:keyof typeof purposes
  stopped:boolean; restriction:string|null; resume_reason:string|null
  contact_id:string|null; contact_tag:string|null; brand_id:string|null; address_id:string|null
}
export type Reference = {id:string; name:string}
export type Entry = {revision:number; actor:string; at:string; stopped:boolean; data:Evidence}
export type EvidenceState = {
  revision:number; leadVersion:number; history:Entry[]; decision:keyof typeof decisions; receipt:number|null
  contacts:(Reference&{tag:string})[]; brands:Reference[]; addresses:Reference[]
}
export type EvidenceInput = EvidenceScope & {revision:number; leadVersion:number; data:Evidence}

export function checkScope(s:EvidenceScope) {
  if(!s || !uuid.test(s.leadId) || !uuid.test(s.actorId) || (s.clientId!==null&&!uuid.test(s.clientId)))
    throw Error('リード・取引先・担当者を確認してください')
}
export function isHold(v: Pick<Evidence,'consent'|'purpose'|'stopped'>) {
  return v.stopped || v.consent==='denied' || v.purpose==='none'
}
export function validateInput(value:EvidenceInput,today=dateInJapan()) {
  checkScope(value)
  const {data:d,revision,leadVersion,clientId}=value
  if(!Number.isSafeInteger(revision)||revision<0||!Number.isSafeInteger(leadVersion)||leadVersion<1||
    !d || !Object.hasOwn(confidence,d.confidence)||!Object.hasOwn(consent,d.consent)||!Object.hasOwn(purposes,d.purpose)||
    typeof d.stopped!=='boolean')throw Error('版と利用範囲を確認してください')
  for(const [text,length] of [[d.provider,160],[d.basis,600],[d.restriction,300],[d.resume_reason,300]] as const){
    if(text!==null && (typeof text!=='string'||!text.trim()||text.trim()!==text||text.length>length))
      throw Error('取得元・根拠・条件の長さと空白を確認してください')
  }
  if(!d.basis)throw Error('確認した根拠を記録してください')
  if(d.acquired_on!==null) {
    const day=new Date(d.acquired_on+'T00:00:00Z')
    if(!/^\d{4}-\d{2}-\d{2}$/.test(d.acquired_on)||d.acquired_on.startsWith('0000')||d.acquired_on>today||
      !Number.isFinite(day.getTime())||day.toISOString().slice(0,10)!==d.acquired_on)throw Error('取得日は今日までの日付で入力してください')
  }
  if(!isHold(d)&&d.confidence==='verified'&&(!d.acquired_on||!d.provider||[d.provider,d.basis].some(t=>['未確認','不明'].includes(t))))
    throw Error('確認済みには取得元・取得日と根拠が必要です')
  if([d.contact_id,d.brand_id,d.address_id].some(id=>id!==null&&(!clientId||!uuid.test(id)))||
    (d.contact_id?!/^[a-f0-9]{64}$/.test(d.contact_tag??''):d.contact_tag!==null))throw Error('登録済みの取引先と担当者を選び直してください')
  if(d.resume_reason && isHold(d))throw Error('停止中は解除理由を登録できません')
}

export function formEvidence(form:FormData,state:EvidenceState):Evidence {
  const str=(k:string)=>String(form.get(k)??'').trim()||null
  const contact_id=str('contact_id')
  const d:Evidence={provider:str('provider'),acquired_on:str('acquired_on'),basis:str('basis')??'',
    confidence:str('confidence') as Evidence['confidence'], consent:str('consent') as Evidence['consent'],
    purpose:str('purpose') as Evidence['purpose'],restriction:str('restriction'),stopped:form.has('stopped'),
    resume_reason:str('resume_reason'),contact_id,contact_tag:state.contacts.find(c=>c.id===contact_id)?.tag??null,
    brand_id:str('brand_id'),address_id:str('address_id')}
  if(state.history[0]?.stopped && !isHold(d) && (!d.resume_reason||['未確認','不明'].includes(d.resume_reason)))throw Error('停止解除の根拠を入力してください')
  return d
}

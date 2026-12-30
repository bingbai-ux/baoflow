import type { DealCommunication } from '../types'
import type { TalkContext } from '../actions/deal-talk'
import type { FactoryOrderRow } from '../actions/factory-orders'
import { reviewExcerpt } from './message-review'
import { PARTY } from '../process/work'
import type { HandoffDetails, NoticeStatus, Party } from './types'

type RecordRow = Pick<DealCommunication,'id'|'deal_id'|'author_role'|'channel'|'body'|'occurred_at'|'created_at'|'is_read'|'needs_followup'|'followup_date'|'sentParty'|'sentSource'>
export interface PreparedTalk {
  source:string
  id:string
  party:'client'|'factory'
  address:string
  recipientName:string
  contactId:string|null
  factoryId:string|null
  body:string
  revision:number
  refresh:()=>void
}
export interface Correspondence {
  records: readonly RecordRow[]
  context: Pick<TalkContext,'clientEmail'|'clientContact'|'factories'|'contactId'|'deliveries'> & {mailReady?:boolean}
  prepare?:(draft:PreparedTalk)=>void
  orders?: readonly Pick<FactoryOrderRow,'id'|'order_no'|'factory_id'|'deal_id'|'status'>[]
  contactBound?: boolean
  focusId?:string|null
  open: (tab:'record'|'chat')=>void
}

interface Request {
  id:string
  party:Party
  orderId?:string
  openedAt:string
  dueAt:string | null
  status?:NoticeStatus | null
  title:string
  topic:'date'|'quantity'|'status'
  recordId?:string
}

const restricted = /[\u0000-\u001f\u007f\u061c\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/gu
const topics: [string,RegExp][] = [
  ['食品・検品',/食品|検品|検査|质检|不良|食品申报|检验|\bQC\b/iu],
  ['日程',/納期|納品日|到着|遅延|出荷|发货|交期|预计|\bETA\b/iu],
  ['仕様・数量',/数量|個数|寸法|仕様|材質|规格|尺寸|材质|\bquantity\b/iu],
  ['金額',/請求|金額|支払|入金|振込|付款|价格|金额|\binvoice\b/iu],
]

// Plain-text clues only. Neither the subject nor the body can select a
// destination, contact, action, commitment, template or follow-up status.
export function quoteRecord(record:RecordRow) {
  const lines=String(record.body||'').slice(0,4000).split(/\r\n?|\n/u)
  let index=lines.findIndex(line=>topics.some(([,match])=>match.test(line)))
  if (index<0) index=lines.findIndex(line=>line.trim())
  const raw=index<0?'':lines[index].replace(restricted,' ').trim()
  const safe=reviewExcerpt(raw)
  return {id:record.id,channel:record.channel,when:record.occurred_at,line:index+1,
    topic:topics.filter(([,match])=>match.test(raw)).map(([label])=>label).join('・'),
    text:safe.slice(0,160)+(safe.length>160?'…':'')}
}

function external(r:RecordRow) {
  return r.channel!=='memo' && (r.author_role==='client' || r.author_role==='factory')
}

export function reviewRequests(dealId:string,d:HandoffDetails,c:Correspondence):Request[] {
  if (d.audience!=='staff' || d.readonly || !d.scopes.some(s=>s.subject==='deal' && s.id===dealId)) return []
  const items:Request[]=[]
  const latest=d.dates[0]
  if (latest?.kind==='propose' && latest.id===d.dateId && latest.day && latest.day===d.summary.proposedOn) {
    items.push({id:latest.id,party:'client',openedAt:latest.at,dueAt:latest.nextAt,topic:'date',
      title:'納品日の提案 '+latest.day,status:'proposalNotice' in d?d.proposalNotice:d.summary.next?.id===latest.id?d.summary.next.noticeStatus:null})
  }
  for (const t of d.tasks) {
    if (t.party==='us' || t.blocked || t.respondedAt || t.closedAt) continue
    const scope=d.scopes.find(s=>s.subject===t.subject && s.id===t.subjectId)
    if (!scope) continue
    items.push({id:t.id,party:t.party,title:scope.name+' ・ '+t.action,openedAt:t.openedAt,dueAt:t.dueAt,
      orderId:t.subject==='order'?t.subjectId:undefined,status:t.noticeStatus,topic:t.subject==='product'?'quantity':'status'})
  }
  // A follow-up flag is for triage. It is not proof that a specific
  // assignment, sender or factory was matched to this communication.
  const unread = new Set<string>()
  for (const r of c.records) {
    if (r.deal_id!==dealId || !external(r)) continue
    if (!r.needs_followup && (r.is_read!==false || unread.has(r.author_role!))) continue
    if (!r.needs_followup) unread.add(r.author_role!)
    items.push({id:'record-'+r.id,recordId:r.id,party:r.author_role==='factory'?'factory':'client',
      title:(r.needs_followup?'要確認の連絡':'直近の未読記録')+(r.followup_date?' ・ '+r.followup_date:''),
      openedAt:r.occurred_at,dueAt:null,topic:'status'})
  }
  return items
}

function destination(dealId:string,r:Request,c:Correspondence) {
  if (r.recordId) return null
  const {clientEmail,clientContact,factories}=c.context
  let address:string|null=null, name:string|null=null, basis=''
  if (r.party==='client' && c.contactBound) {
    address=clientEmail
    name=clientContact
    basis='案件に指定した顧客担当者'
  } else if (r.party==='factory' && r.orderId) {
    const orders=c.orders?.filter(o=>o.deal_id===dealId && o.status==='ordered' && o.id===r.orderId)
    if (orders?.length!==1) return null
    const matched=factories.filter(f=>f.id===orders[0].factory_id)
    if (matched.length!==1) return null
    address=matched[0].email
    name=matched[0].name
    basis='正式発注 '+orders[0].order_no
  }
  if (!address || !name?.trim() || !/^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/u.test(address)
      || address.replace(restricted,'')!==address || name.replace(restricted,'')!==name) return null
  const matches=[clientEmail,...factories.map(f=>f.email)].filter(a=>a?.trim().toLowerCase()===address?.toLowerCase())
  if (matches.length!==1) return null
  return {name,address,basis}
}

// No channel provides a per-task message ID on deal_communications. Any
// plausible response or unbound send has to be reconciled by a person.
export function contactCheck(dealId:string,d:HandoffDetails,c:Correspondence,r:Request,now:number) {
  const latest=reviewRequests(dealId,d,c).find(item=>item.id===r.id)
  if (!latest || latest.status!==r.status || latest.party!==r.party || latest.orderId!==r.orderId ||
      latest.openedAt!==r.openedAt || latest.dueAt!==r.dueAt || latest.topic!==r.topic) {
    return {target:null,evidence:[],count:0,stop:'現在の権限と最新の依頼内容を確認してください。',template:null}
  }
  const starts=Date.parse(r.openedAt)
  const target=destination(dealId,r,c)
  const same=(row:RecordRow)=>row.deal_id===dealId && row.channel!=='memo'
  // The receipt-linked original is expected. Never discard another record
  // based on timestamps, a similar subject, or staff authorship alone.
  const original=(row:RecordRow)=>r.status==='accepted' && !r.recordId && row.channel==='email'
    && row.author_role==='staff' && row.sentSource===r.id && row.sentParty===r.party && !row.needs_followup
  const records=c.records.filter(row=>same(row) && !original(row) && (r.recordId ? row.id===r.recordId :
    !Number.isFinite(Date.parse(row.occurred_at)) || !Number.isFinite(Date.parse(row.created_at)) ||
    row.needs_followup || Date.parse(row.occurred_at)>=starts || Date.parse(row.created_at)>=starts))
  const evidence=records.filter(row=>external(row) && row.author_role===r.party)
  const selectedFactory=target&&r.party==='factory'?c.context.factories.find(f=>f.email===target.address)?.id:null
  const dispatch=target&&c.context.deliveries?.find(n=>n.party===r.party&&n.factoryId===selectedFactory)
  const unknown = dispatch?.state==='unknown' || r.status==='unknown' || d.unresolvedParties?.includes(r.party) || d.notices.some(n=>n.party===r.party && n.status==='unknown' && !n.confirmedAt && !n.supersededAt)
  const chatParty=r.party==='client'||r.party==='factory'?r.party:'logistics'
  const chat=[d.lastChat?.[chatParty],d.lastChat?.unknown].some(value=>value!==undefined&&
    (!Number.isFinite(Date.parse(value))||Date.parse(value)>=starts))
  const due=r.dueAt ? Date.parse(r.dueAt) : NaN
  let stop=''
  if (!Number.isFinite(now) || !Number.isFinite(starts) || starts>now) stop='最新の案件記録を確認してください。'
  else if (unknown) stop='送信結果が不明です。再送せず送信記録を照合してください。'
  else if (c.context.deliveries===null || dispatch?.state==='attempting') stop='トークの受付状況を照合してください。'
  else if (r.status==='rejected') stop='送信に失敗しています。宛先と失敗理由を確認してください。'
  else if (chat) stop='依頼後に個別チャットの記録があります。相手と回答内容を確認してください。'
  else if (records.some(row=>row.needs_followup)) stop='要確認の連絡が残っています。トークで「要確認」を開き、内容を確認してください。'
  else if (r.recordId || evidence.length) stop='受信記録があります。送信者と、この依頼への回答かどうかを確認してください。'
  else if (records.length) stop='この依頼との対応が不明な連絡記録があります。トークで確認してください。'
  else if (!target) stop='この依頼の宛先を特定できません。案件の担当者と発注先を確認してください。'
  else if (!Number.isFinite(due) || (r.topic==='date' && due<=now)) stop='回答期限を確認し、必要なら日程を再調整してください。'
  else if (r.status==='accepted' && due>now) stop='送信受付済みです。回答期限前です。'
  else if (!r.status) stop='この依頼に対応する通知記録を確認できません。'
  return {target,evidence:evidence.slice(0,3).map(quoteRecord),count:evidence.length,stop,
    template:stop ? null : r.status==='draft' ? 'ask' as const : r.status==='accepted' ? 'remind' as const : null}
}

const questions={
  date:['ご提案の納品日について、ご都合をお知らせいただけますか。','请确认提议的交货日期是否合适。'],
  quantity:['仕様と数量に相違がないかご確認いただけますか。','请核对规格和数量是否一致。'],
  status:['現在の状況と回答の見通しをお知らせいただけますか。','请告知目前的进度和预计回复时间。'],
}
export function reviewedWording(request:Request,check:ReturnType<typeof contactCheck>,verifiedAt:number|null,unansweredAt:number|null) {
  const kind=check.template
  if (!kind || check.stop || !check.target || verifiedAt===null || unansweredAt===null) return null
  const confirmed=Math.max(verifiedAt,unansweredAt)
  const due=Date.parse(request.dueAt||'')
  if (!Number.isFinite(confirmed) || !Number.isFinite(due) || confirmed<Date.parse(request.openedAt)) return null
  if ((request.topic==='date' && due<=confirmed) || (kind==='remind' && due>confirmed)) return null
  const [ja,zh]=questions[request.topic]
  return {
    ja:(kind==='remind'?'先日のご依頼について、行き違いでしたらご容赦ください。':'')+ja,
    zh:request.party==='factory'?(kind==='remind'?'关于此前的请求，如您已回复，请忽略此消息。':'')+zh:null,
  }
}

export const requestTitle=(r:Request)=>PARTY[r.party]+' ・ '+r.title.replace(restricted,' ')

// Copy a vetted template only. Internal task titles, original correspondence
// and prior drafts never become outbound content on their own.
export function prepareFirstContact(dealId:string,d:HandoffDetails,c:Correspondence,r:Request,
  verifiedAt:number|null,unansweredAt:number|null,now:number,requestId:string,refresh:()=>void):PreparedTalk|null{
  const check=contactCheck(dealId,d,c,r,now)
  if (!c.context.mailReady || !c.context.deliveries || check.template!=='ask'|| !check.target ||
    !(r.party==='client'||r.party==='factory')||!verifiedAt||!unansweredAt||verifiedAt>now||unansweredAt>now)return null
  const text=reviewedWording(r,check,verifiedAt,unansweredAt)
  if(!text)return null
  const factoryId=r.party==='factory'?c.context.factories.find(f=>f.email===check.target!.address)?.id??null:null
  const contactId=r.party==='client'?c.context.contactId??null:null
  if (r.party==='client'?!contactId:!factoryId||!text.zh)return null
  const last=c.context.deliveries.find(n=>n.party===r.party&&n.factoryId===factoryId)
  if(last&&(last.state!=='accepted'||Date.parse(last.at)>=Date.parse(r.openedAt)))return null
  return {source:r.id,id:requestId,party:r.party,address:check.target.address,
    recipientName:check.target.name,contactId,factoryId,body:r.party==='factory'?text.zh!:text.ja,
    revision:last?.revision??0,refresh}
}

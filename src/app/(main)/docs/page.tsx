import { offerNumber } from '@/lib/process/offer-format'
import { IssuedPreview } from './issued-preview'
import { readPages } from '@/lib/supabase/read-pages'
import { createClient } from '@/lib/supabase/server'
import { redirect } from 'next/navigation'
import Link from 'next/link'
import { formatDate } from '@/lib/utils/format'
import { SearchableCollection } from '@/components/ui/searchable-collection'

const labels: Record<string,string> = {
  quotation:'見積書', invoice:'請求書', delivery_note:'納品書', rfq:'見積依頼書',
  inventory_cert:'在庫証明', storage_invoice:'保管料請求',
}
const states: Record<string,string> = {
  sent:'返答未確認', approved:'承認済み', agreed:'契約成立', returned:'差し戻し', cancelled:'取消済み', received:'受領済み',
}
type Deal = {deal_code:string;deal_name:string|null;client_name_text:string|null}
type Issue = {id:string;deal_id:string;created_at:string;deals:Deal|Deal[]|null}
type LegacyIssue = Issue & {document_type:string; document_number:string; issued_at:string|null}
type StorageBill = {id:string;invoice_document_id:string;client_name:string|null}
type DocumentRow = {
  id:string; printedNumber?:string; issued?:{kind:'quotation'|'invoice'; deal:string}; type:string; number:string; date:string; deal:Deal|null; status:string; href:string; link:string
}

export default async function DocsPage() {
  const db = await createClient()
  const { data:{ user } } = await db.auth.getUser()
  if (!user) redirect('/login')
  const columns = 'id,deal_id,created_at,status,deals(deal_code,deal_name,client_name_text)'
  const [docs,bills,offers,invoices,receipts] = await Promise.all([
    readPages<LegacyIssue>((start,end) => db.from('documents')
      .select('id,deal_id,document_type,document_number,issued_at,created_at,deals(deal_code,deal_name,client_name_text)',{count:'exact'})
      .order('id').range(start,end).returns<LegacyIssue[]>()),
    readPages<StorageBill>((start,end) => db.from('storage_billing')
      .select('id,invoice_document_id,client_name:snapshot->client->>name',{count:'exact'})
      .not('invoice_document_id','is',null).order('id').range(start,end).returns<StorageBill[]>()),
    readPages<Issue & {round:number;status:string;printed_code:string|null}>((start,end) => db.from('price_offers')
      .select(`${columns},round,printed_code:snapshot->>deal_code`,{count:'exact'}).order('id').range(start,end)
      .returns<(Issue & {round:number;status:string;printed_code:string|null})[]>()),
    readPages<Issue & {invoice_number:string;status:string}>((start,end) => db.from('order_agreements')
      .select(`${columns},invoice_number`,{count:'exact'}).order('id').range(start,end)
      .returns<(Issue & {invoice_number:string;status:string})[]>()),
    readPages<Issue & {delivery_note_number:string;status:string}>((start,end) => db.from('deal_receipts')
      .select(`${columns},delivery_note_number`,{count:'exact'}).eq('status','received').order('id').range(start,end)
      .returns<(Issue & {delivery_note_number:string;status:string})[]>()),
  ])
  if ([docs,bills,offers,invoices,receipts].some(r => r.error)) throw new Error('帳票の記録を取得できませんでした')
  const billing = new Map(bills.rows.map(b => [b.invoice_document_id,b]))
  const relation = (value:Deal|Deal[]|null) => Array.isArray(value) ? value[0] || null : value
  const rows:DocumentRow[] = docs.rows.map(d => {
    const bill = billing.get(d.id)
    const pdf = d.document_type === 'storage_invoice' && bill?.id
    return {
      id:d.id,type:d.document_type,number:d.document_number,date:d.issued_at || d.created_at,
      deal:relation(d.deals) || (bill ? {deal_code:'',deal_name:'保管料請求',client_name_text:bill.client_name} : null),
      status:'発行済み',href:pdf ? `/api/storage-invoices/${bill.id}/pdf` : d.deal_id ? `/deals/${d.deal_id}/documents` : '/inventory?tab=fees',
      link:pdf ? '請求書PDFを確認' : d.deal_id ? '案件の帳票を確認' : '保管請求履歴を確認',
    }
  })
  for (const r of offers.rows) rows.push({
    id:r.id,printedNumber:offerNumber({deal_code:r.printed_code, round:r.round}),issued:{kind:'quotation',deal:r.deal_id},type:'quotation',number:'第' + r.round + '回',date:r.created_at,deal:relation(r.deals),status:states[r.status],
    href:`/deals/${r.deal_id}?step=6`,link:'見積履歴を確認',
  })
  for (const r of invoices.rows) rows.push({
    id:r.id,issued:{kind:'invoice',deal:r.deal_id},type:'invoice',number:r.invoice_number,date:r.created_at,deal:relation(r.deals),status:states[r.status],
    href:`/deals/${r.deal_id}?step=8`,link:'請求と契約を確認',
  })
  for (const r of receipts.rows) rows.push({
    id:r.id,type:'delivery_note',number:r.delivery_note_number,date:r.created_at,deal:relation(r.deals),status:states[r.status],
    href:`/deals/${r.deal_id}/delivery-note`,link:'納品書PDFを確認',
  })
  rows.sort((a,b) => Date.parse(b.date)-Date.parse(a.date))
  return <div className="doc-library">
    <div className="case-title"><h1>帳票</h1><Link className="work-primary" href="/deals">案件を選ぶ</Link></div>
    <p className="ux-page-hint">発行済みの帳票は番号や取引先で絞り込みます。新しく発行するときは、対象の案件を開いてください。</p>
    <SearchableCollection label="帳票番号・案件・クライアントで検索"
      categories={Object.entries(labels).map(([value,label])=>({value,label}))}
      empty={<div className="case-empty"><p>発行済みの帳票はありません。</p><Link href="/inventory?tab=fees">保管請求書を作成</Link></div>}
      pageSize={30} rows={rows.map(d => {
        const type = labels[d.type] || d.type
        const client = d.deal?.client_name_text || '—'
        return { id:d.id,category:d.type,text:[type,d.number,d.printedNumber,client,d.deal?.deal_name,d.deal?.deal_code,d.status].join(' '),
          content:<article>
            <span>{type}<small>{d.number}</small></span>
            <strong>{d.deal?.deal_name || '案件なし'}<small>{client}　{d.deal?.deal_code}</small></strong>
            <time>{formatDate(d.date)}</time><span>{d.status}</span>
            {d.issued ? <IssuedPreview {...d.issued} id={d.id} href={d.href}/> : <Link href={d.href}>{d.link}</Link>}
          </article> }
      })}/>
  </div>
}

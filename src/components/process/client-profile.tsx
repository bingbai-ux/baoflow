import Link from 'next/link'
import { notFound, redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { deliveryOutlook, dateText } from '@/lib/process/delivery'
import { readPages } from '@/lib/supabase/read-pages'
import { loadClientHistory } from '@/lib/process/cases'
import { daysLeft, todayInJapan } from '@/lib/process/stages'
import { formatDate, formatJPY } from '@/lib/utils/format'
import { ProcessCell, DaysLeftBadge } from './process-bar'
import { ClientDetail } from './client-detail'
import { CompanySection, ClientManagement } from '@/components/master/client-detail'
import { AccountInviteButton } from '@/components/master/account-invite-button'

// 取引先一覧と旧 /master?tab=clients&id=... が同じ会社・同じ操作を開く。
export async function ClientProfile({ id, fromMaster = false }: {id: string; fromMaster?: boolean}) {
  if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) notFound()
  const db = await createClient()
  const { data: { user } } = await db.auth.getUser()
  if (!user) redirect('/login')
  const [company, contacts, brands, cases] = await Promise.all([
    db.from('clients').select('id,company_name,short_name,industry,since,address,notes,phone,contact_name,email,contact_phone,brand_name,default_delivery_address,billing_to,tax_id,tax_rate,payment_terms').eq('id', id).maybeSingle(),
    readPages((from,to) => db.from('client_contacts')
      .select('id,name,email,phone,role,notes,is_primary',{count:'exact'}).eq('client_id',id)
      .order('is_primary',{ascending:false}).order('created_at').order('id').range(from,to)),
    readPages((from,to) => db.from('brands').select('id,name',{count:'exact'}).eq('client_id',id)
      .order('name').order('id').range(from,to)),
    loadClientHistory(db,id),
  ])
  if (company.error || contacts.error || brands.error) throw new Error('取引先を取得できませんでした')
  const client = company.data
  if (!client) notFound()
  const today = todayInJapan()
  // 管理一覧の従来集計は「納品済み以外」。受領・アーカイブに基づく要対応数とは区別する。
  const ongoing = cases.filter(d => d.simple_status !== 'delivered').length
  const active = cases.filter(d => !d.archived_at && !d.complete).length
  const approved = cases.reduce((total, d) => total + d.amount.total, 0)
  const incomplete = cases.reduce((total, d) => total + d.amount.missing, 0)
  const history = [...cases].sort((a,b) => (b.last_activity_at || '').localeCompare(a.last_activity_at || ''))
  return (
    <article className="client-hub" key={id}>
      <Link href={fromMaster ? '/master?tab=clients' : '/clients'} className="hub-back">← 取引先一覧にもどる</Link>
      <header className="hub-title">
        <div><h1>{client.company_name}</h1>
          <p>{!contacts.rows.length ? '案件の連絡先になる担当者を追加できます。' : active ? '進行中の案件を開くか、新しい案件を作成できます。' : '担当者とブランドを確認して、この取引先の案件を始められます。'}</p>
        </div>
        <div>
          <AccountInviteButton portalRole="client" clientId={id} orgLabel={client.short_name || client.company_name}/>
          <Link className="ux-primary" href={`/deals/new?client=${id}`}>この取引先で新規プロジェクト</Link>
        </div>
      </header>
      <nav className="hub-nav" aria-label="取引先の詳細">
        <a href="#contacts">担当者 {contacts.rows.length}</a><a href="#brands">ブランド {brands.rows.length}</a>
        <a href="#company">基本情報</a><a href="#billing">請求情報</a><a href="#cases">案件・統計 {cases.length}</a>
      </nav>
      <div className="hub-sections">
        <ClientDetail clientId={id} contacts={contacts.rows.map(c => ({...c, isPrimary:c.is_primary}))} brands={brands.rows} />
        <CompanySection client={client} section="company" />
        <CompanySection client={client} section="billing" />
      </div>
      <section id="cases" tabIndex={-1} aria-label="これまでの案件" className="hub-section">
        <h2>これまでの案件</h2>
        <dl className="hub-stats">
          <div><dt>全案件</dt><dd>{cases.length}件</dd></div>
          <div><dt>進行中</dt><dd>{active}件</dd></div>
          <div><dt>採用合計（税込）{incomplete > 0 && '・登録分のみ'}</dt><dd>{formatJPY(approved)}</dd></div>
        </dl>
        {incomplete > 0 && <p role="status">採用額が未登録の見積が{incomplete}件あります。</p>}
        <details className="hub-note"><summary>集計の対象と旧管理一覧の件数</summary>
          <p>進行中は完了・アーカイブを除いた件数です。旧管理一覧では納品済み以外を集計し、{ongoing}件です。採用合計は過去の案件も含めた税込の採用見積額です。</p>
        </details>
        {history.length > 0 ? <ul aria-label="取引履歴">{history.map(d => {
          const eta = deliveryOutlook(d.delivery, d.desired_delivery_date, today)
          return <li key={d.id} className="hub-history">
            <div><Link href={`/deals/${d.id}`}>{d.deal_name || '案件名未設定'}</Link>
              <small>{d.deal_code}{d.brand_text && ' ・ ' + d.brand_text}{d.archived_at && ' ・ アーカイブ済み'}</small></div>
            <ProcessCell stage={d.stage}/>
            <div><small>採用額（税込）</small>{d.amount.label || formatJPY(d.amount.total)}</div>
            <div>{d.desired_delivery_date && <small>希望 {formatDate(d.desired_delivery_date)}</small>}{eta.date && <small>{eta.title} {dateText(eta.date)}{eta.excludesInspection && '（検査日数を除く）'}</small>}<DaysLeftBadge value={daysLeft(d.desired_delivery_date,today,d.complete)}/></div>
          </li>})}</ul> : <p className="hub-note">まだ案件がありません。上の「この取引先で新規プロジェクト」から作成できます。</p>}
      </section>
      <ClientManagement id={id} name={client.company_name} count={cases.length} />
    </article>
  )
}

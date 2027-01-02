'use client'

import Link from 'next/link'
import { LeadEvidence } from './lead-evidence'
import { useCallback, useState } from 'react'
import { ClientProfileLink } from '@/components/process/client-profile-link'
import { fetchLeadEvents } from '@/lib/actions/leads'
import {
  actions, channels, commissionPreview, nextLeadTask, phases, referralCheck, sources, staffLabel,
  type Lead, type LeadAction, type LeadEvent, type LinkedDeal, type Staff, type Term,
} from '@/lib/leads/lead'
import { LeadDialog } from './lead-dialog'
import { box, hint, label, panel, primary, secondary } from './lead-fields'

type EventPage = {rows:LeadEvent[];more:boolean}
type Editor = { action:LeadAction; deal?:LinkedDeal }
type Props = {
  actor:string; today:string; lead:Lead; owners:Staff[]; deals:LinkedDeal[]; terms:Term[]; history:EventPage
}
const amount=(sen:number|null)=>sen==null?'未確認':(sen/100).toLocaleString('ja-JP')+'円'
const time=(iso:string)=>new Date(iso).toLocaleString('ja-JP',{timeZone:'Asia/Tokyo',year:'numeric',month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'})

export function LeadDetail({ actor,today,lead,owners,deals,terms,history }:Props) {
  const [editor,setEditor]=useState<Editor>()
  const dismiss=useCallback(()=>setEditor(undefined),[])
  const current = deals.find(d=>!d.mismatched && !d.archived)
  const lost=!!lead.lost_reason
  const hasCandidate=deals.some(d=>d.term_revision!=null)
  const eligible=!!lead.qualified_at && !lost && lead.phase!=='review'
  const activeTerms=!lead.retired && terms[0]
  const edit=(action:LeadAction,main=false,deal?:LinkedDeal,title?:string)=>
    <button type="button" className={main?primary:secondary} onClick={()=>setEditor({action,deal})}>{title ?? actions[action]}</button>

  return <article className="mx-auto max-w-[1120px] space-y-4 break-words p-4 sm:p-6">
    <Link href="/leads" prefetch={false} className={'inline-flex min-h-11 items-center hover:underline '+hint}>← リード一覧</Link>
    <header className="flex flex-wrap items-center justify-between gap-3">
      <div className="min-w-0">
        <span className="inline-flex items-center gap-2 text-[13px] text-[var(--muted)]">
          {lead.client_id ? <ClientProfileLink id={lead.client_id} name={lead.company_name} /> : lead.company_name}
          {lead.brand && ' / '+lead.brand}
        </span>
        <h1 className="text-[21px] font-bold">{lead.title}</h1>
      </div>
      <span className="rounded-full bg-[var(--tint)] px-3 py-1 text-sm font-semibold text-[var(--accent)]">{phases[lead.phase]}</span>
    </header>
    <section aria-label="次の対応" className={'flex flex-wrap items-center justify-between gap-4 '+panel}>
      <div className="min-w-0 flex-1 basis-56">
        <p className={hint}>{lead.owner_name || '担当名未登録'}
          {lead.due_on && <> · 対応期限 {lead.due_on}
            {lead.due_on<today && <strong className="text-[var(--red)]"> 期限超過</strong>}</>}</p>
        <h2 className="text-base font-semibold">{nextLeadTask(lead)}</h2>
        {lost && <p className="mt-2 text-sm">失注理由　{lead.lost_reason}</p>}
        {lead.phase==='review' && <p role="alert">{deals.some(d=>d.referral_check==='outside'||d.referral_check==='first') ?
          '関連案件の紹介条件と受注日を照合してください。' : '担当者の在籍状況・取引先の関連付け・契約日時を確認してください。'}</p>}
      </div>
      <div className="flex flex-wrap gap-2">
        {lost ? edit('reopen',true) : <>
          {!lead.qualified_at ? edit('start',true) : !deals.length ? edit('project',true)
            : current && <Link className={primary} prefetch={false} href={`/deals/${current.deal_id}`}>案件を開く</Link>}
          {edit('follow')}
        </>}
      </div>
    </section>
    <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1.4fr)_minmax(300px,1fr)]">
      <div className="grid min-w-0 gap-4">
        <section className={panel+' space-y-3'} aria-label="関連案件">
          <h2 className="font-semibold">案件 {deals.length}件 <span className={hint}>うち契約済み {lead.won}件</span></h2>
          {!deals.length && <p className={hint}>{lead.qualified_at ? '作成済みの案件があれば関連付けてください。' : '商談を開始すると、案件を作成・関連付けできます。'}</p>}
          {deals.map(d=><div key={d.deal_id} className="space-y-2 border-t border-[var(--line)] pt-3">
            {d.mismatched ? <>
              <p role="alert">取引先が一致しません。関連を再確認してください。</p>
              {d.term_revision!=null && <div>元の紹介条件 第{d.term_revision}版　{edit('cancel_candidate',false,d)}</div>}
            </> : <>
              <Link href={`/deals/${d.deal_id}`} prefetch={false} className="inline-flex min-h-11 items-center text-[14px] font-semibold text-[var(--accent)] hover:underline">
                {d.deal_code}　{d.deal_name || '案件を開く'}
              </Link>
              <p className={hint}>
                {d.missing_evidence ? '契約日時の確認が必要' : d.agreed ? '契約済み' : d.quoted ? '見積提示' : '契約前'} · {channels[d.channel]}
                {d.archived && ' · 保管済み'}
                {d.term_revision!=null && ` · 紹介条件 第${d.term_revision}版で確認中（未精算）`}
              </p>
              {d.term_revision!=null && <p className={hint}>
                {referralCheck[d.referral_check ?? 'conflict'] || referralCheck.conflict}
              </p>}
              <div className="flex flex-wrap gap-2">
                {!d.archived && eligible && edit('channel',false,d)}
                {d.term_revision!=null ? edit('cancel_candidate',false,d)
                  : eligible && !d.archived && activeTerms && edit('candidate',false,d,`第${activeTerms.revision}版で報酬候補に追加`)}
              </div>
            </>}
          </div>)}
          {eligible && <div className="flex flex-wrap gap-2">
            {deals.length>0 && edit('project',false,undefined,'追加の案件を作成')}{edit('link')}
          </div>}
        </section>

        <section className={'space-y-3 '+panel} aria-label="紹介条件">
          <h2 className="font-semibold">紹介・営業代行　<span className={hint}>{sources[lead.source]}</span></h2>
          {lead.partner ? <>
            <p>{lead.partner} <span className={hint}> · 受付 {lead.introduced_on}</span></p>
            {terms.length===0 && <p className={hint}>報酬の条件は未登録です。契約書の確認後に記録してください。</p>}
            {lead.retired && <p role="status">新しい報酬候補への適用を停止中です。過去の候補は残っています。</p>}
            {terms.map(t=><ReferralTerms key={t.revision} term={t} latest={t.revision===lead.last_term} active={!!activeTerms && activeTerms.revision===t.revision} />)}
            <div className="flex flex-wrap gap-2">
              {!lost && edit('terms',false,undefined,terms.length>0?'新しい版を記録':'紹介条件を記録')}
              {activeTerms && edit('retire')}
            </div>
          </> : <p className={hint}>紹介元・営業代行会社の記録はありません。</p>}
        </section>
      </div>
      <div className="grid min-w-0 gap-4">
        <section className={'space-y-3 '+panel} aria-label="相談内容">
          <h2 className="font-semibold">相談内容</h2>
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 text-[13px]">
            {[['先方の担当者',lead.contact_name],['業界',lead.industry],['課題',lead.challenge],
              ['年間購買見込み',amount(lead.potential_sen)],['獲得費',amount(lead.acquisition_sen)]].map(([k,v])=>
              <div key={k} className="contents"><dt className={hint}>{k}</dt><dd className="whitespace-pre-wrap">{v || '未確認'}</dd></div>)}
          </dl>
          {!lost && <div className="flex flex-wrap gap-2">
            {edit('profile')}{lead.won===0 && lead.phase!=='review' && (hasCandidate ?
              <p className={hint}>失注にする場合は、先に関連案件の報酬候補を取り消してください。</p> : edit('lose'))}
          </div>}
        </section>
        <LeadEvidence leadId={lead.id} clientId={lead.client_id} actorId={actor} />
        <History initial={history} leadId={lead.id} owners={owners} deals={deals} />
      </div>
    </div>
    {editor && <LeadDialog {...editor} actor={actor} owners={owners} today={today} lead={lead} dismiss={dismiss} />}
  </article>
}

function ReferralTerms({term:t,latest,active}:{term:Term;latest:boolean;active:boolean}) {
  const [base,setBase]=useState('')
  const preview=commissionPreview(base,t.rate_bps)
  return <details open={latest} className="rounded-input bg-[var(--row)] p-3 text-[13px]">
    <summary className="min-h-11 cursor-pointer font-semibold">
      第{t.revision}版　{t.rate_bps/100}%　{t.coverage==='first'?'初回のみ':'継続受注を含む'}
      <span className={'block '+hint}>{t.starts_on} 〜 {t.ends_on}</span>
    </summary>
    <div className="mt-3 grid gap-2">
      <p>基準額　{t.tax_basis==='excluding'?'税抜':'税込'}・送料を{t.freight_basis==='excluding'?'含まない':'含む'}</p>
      <p>対象外　{t.exclusions}</p>
      <p>発生条件　{t.earned_when}</p>
      <p>取消・返金　{t.cancelled_when}</p>
      <p>支払条件　{t.payment_terms}</p>
      <p>根拠　{t.evidence}</p>
      <p className={hint}>記録日 {time(t.created_at)}</p>
      {active && <details>
        <summary className="min-h-11 cursor-pointer py-2 text-[var(--accent)]">報酬の見込みを試算する</summary>
        <label className={label}>契約上の対象額（円）
          <input type="text" inputMode="numeric" value={base} maxLength={12} className={box} onChange={e=>setBase(e.target.value)} />
        </label>
        <p role="status">{preview ? `試算額 ${preview}` : base ? '対象額は12桁以内の整数で入力してください' : '対象額を入力すると表示します'}</p>
        <p className={hint}>入力額 × {t.rate_bps/100}%、端数処理前の試算です。入力額は保存せず、支払いは行いません。</p>
      </details>}
    </div>
  </details>
}

function History({initial,leadId,owners,deals}:{initial:EventPage;leadId:string;owners:Staff[];deals:LinkedDeal[]}) {
  const [page,setPage]=useState(initial)
  const [busy,setBusy]=useState(false)
  const [error,setError]=useState(false)
  const names=new Map(owners.map(owner=>[owner.id,staffLabel(owner)]))
  const codes=new Map(deals.map(d=>[d.deal_id,d.deal_code]))
  async function more() {
    setBusy(true)
    setError(false)
    try {
      const result=await fetchLeadEvents(leadId,page.rows[page.rows.length-1].version)
      setPage({rows:[...page.rows,...result.rows],more:result.more})
    } catch {setError(true)}
    finally {setBusy(false)}
  }
  return <section className={panel} aria-label="商談の履歴">
    <h2 className="font-semibold">商談の履歴</h2>
    <ol className="mt-3 divide-y divide-[var(--line)] text-[13px]">
      {page.rows.map(item=><li key={item.version} className="space-y-1 py-3">
        <p className="font-medium">{actions[item.action]}
          {item.deal_id && ' · '+(codes.get(item.deal_id) || '案件要確認')}
          {item.term_revision!=null && ` · 第${item.term_revision}版`}
        </p>
        {item.note && <p className="whitespace-pre-wrap">{item.note}</p>}
        {item.next_action && <p>{names.get(item.owner_id)||'担当名未確認'} → {item.next_action}（{item.due_on}）</p>}
        {item.channel && <p>{channels[item.channel]}</p>}
        <p className={hint}>{time(item.created_at)} · {names.get(item.actor_id) || '記録者名未確認'}</p>
      </li>)}
    </ol>
    {error && <p role="alert">履歴を読み込めません。もう一度お試しください。</p>}
    {page.more && <button className={secondary} disabled={busy} type="button" onClick={more}>{busy?'読込中…':'以前の記録を表示'}</button>}
  </section>
}

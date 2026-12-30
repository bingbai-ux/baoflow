'use client'

import Link from 'next/link'
import {SearchableCollection} from '@/components/ui/searchable-collection'
import type {documentList} from '@/lib/portal/document-list'

type Documents=Awaited<ReturnType<typeof documentList>>

const stageLabel={
  reply:'要回答',approved:'承認済み',revision:'修正依頼済み',invoice:'請求内容を確認',
  pending:'入金申告を運営が確認中',settled:'全額着金確認済み',hold:'条件を再確認中',history:'閲覧のみ',
}

// The server sends only the scoped summaries. A card is rendered when its
// row is in the visible slice, including results from the oldest page.
function DocumentCard({p,state,type}:{p:Documents[number];state:string;type:string}){
  const label=p.stage==='reply'?'見積を確認して回答':p.stage==='invoice'?'請求と申告履歴を確認':'内容・回答状況を確認する'
  return <article className="rounded-card border border-[var(--line)] bg-white p-4 [overflow-wrap:anywhere]">
    <div className="flex flex-wrap justify-between gap-2 items-center text-[13px]">
      <span className="text-[var(--muted)]">{type} · {p.number??'番号未確認'}</span>
      <strong className={p.stage==='reply'?'text-[var(--accent)]':'text-[var(--ink)]'}>{state}</strong>
    </div>
    <h2 className="font-bold text-[15px] mt-2">{p.title||'案件名未設定'}</h2>
    <div className="flex flex-wrap justify-between gap-2 items-center mt-1">
      <div><p className="text-[20px] font-bold tabular-nums">{p.total===null?'金額未確認':'¥'+BigInt(p.total).toLocaleString('ja-JP')}</p>
        <p className="text-xs text-[var(--muted)]">{p.due?<>支払期限 <time dateTime={p.due}>{p.due}</time></>:p.document_type==='invoice'?'支払期限 未確認':null}</p></div>
      <Link href={'/portal/documents/'+p.id} prefetch={false}
        className={p.stage==='reply'?'work-primary':'inline-flex items-center min-h-11 text-[13px] font-semibold text-[var(--accent)]'}>
        {label} →</Link>
    </div>
  </article>
}

export function CustomerDocuments({docs}:{docs:Documents}){
  return <SearchableCollection label="案件・帳票番号で検索" pageSize={30}
        categories={[{value:'active',label:'有効な版'},{value:'superseded',label:'旧版・履歴'},{value:'cancelled',label:'取消済み'}]}
        empty={<p className="mt-3 rounded-card border border-[var(--line)] p-4">共有された帳票はありません。見積・請求の予定は営業担当へお問い合わせください。</p>}
        rows={docs.map(p=>{
          const type=p.document_type==='quotation'?'見積書':'請求書'
          const state=p.status==='active'?stageLabel[p.stage]:(p.status==='cancelled'?'取消済み':'旧版')+'・履歴閲覧のみ'
          return {id:p.id,category:p.status,text:[p.title,p.number,type,state,p.status==='active'?'有効':''].join(' '),
            content:<DocumentCard p={p} type={type} state={state}/>}
        })}/>
}

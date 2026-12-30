import Link from 'next/link'
import {redirect} from 'next/navigation'
import {createClient} from '@/lib/supabase/server'
import {PortalShell} from '@/components/external/portal-shell'
import {SearchableCollection} from '@/components/ui/searchable-collection'
import {documentList} from '@/lib/portal/document-list'

const stageLabel={
  reply:'要回答',approved:'承認済み',revision:'修正依頼済み',invoice:'請求内容を確認',
  pending:'入金申告を運営が確認中',settled:'全額着金確認済み',hold:'条件を再確認中',history:'閲覧のみ',
}

export default async function ClientDocuments(){
  const db=await createClient(),{data:{user}}=await db.auth.getUser()
  if(!user)redirect('/portal/login')
  const {data:profile,error}=await db.from('profiles').select('role,client_id').eq('id',user.id).single()
  if(!error&&(profile?.role!=='client'||!profile.client_id))redirect('/portal')
  const docs=error||!profile?.client_id?null:await documentList(db,profile.client_id).catch(()=>null)
  const awaiting=docs?.filter(p=>p.stage==='reply').length??0
  return <PortalShell title="見積承認・請求" loginPath="/portal/login" userLabel={null}>
    <Link href="/portal" className="inline-flex min-h-11 items-center text-[var(--accent)]">← 案件・在庫へ戻る</Link>
    <h1 className="text-[21px] font-extrabold mt-3">見積承認・請求</h1>
    {!docs?<div role="alert" className="my-4">
      <p>帳票を読み込めません。再読込しても解消しない場合は営業担当へお問い合わせください。</p>
      <form action="/portal/documents" method="get">
        <button className="inline-flex items-center min-h-11 font-bold text-[var(--accent)]" type="submit">もう一度読み込む</button>
      </form>
    </div>:<>
      {docs.length>0&&<p className="text-[13px] text-[var(--muted)] my-3">
        {awaiting?`回答待ちの見積が${awaiting}件あります。金額と支払条件をご確認ください。`:'見積の回答状況と請求ごとの入金状況を確認できます。'}
      </p>}
      <SearchableCollection label="案件・帳票番号で検索" pageSize={30}
        categories={[{value:'active',label:'有効な版'},{value:'superseded',label:'旧版・履歴'},{value:'cancelled',label:'取消済み'}]}
        empty={<p className="mt-3 rounded-card border border-[var(--line)] p-4">共有された帳票はありません。見積・請求の予定は営業担当へお問い合わせください。</p>}
        rows={docs.map(p=>{
          const type=p.document_type==='quotation'?'見積書':'請求書'
          const state=p.status==='active'?stageLabel[p.stage]:(p.status==='cancelled'?'取消済み':'旧版')+'・履歴閲覧のみ'
          const label=p.stage==='reply'?'見積を確認して回答':p.stage==='invoice'?'請求と申告履歴を確認':'内容・回答状況を確認する'
          return {id:p.id,category:p.status,text:[p.title,p.number,type,state,p.status==='active'?'有効':''].join(' '),
            content:<article className="rounded-card border border-[var(--line)] bg-white p-4 [overflow-wrap:anywhere]">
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
            </article>}
        })}/>
    </>}
  </PortalShell>
}

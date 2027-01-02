import Link from 'next/link'
import {redirect} from 'next/navigation'
import {createClient} from '@/lib/supabase/server'
import {PortalShell} from '@/components/external/portal-shell'
import {CustomerDocuments} from '@/components/portal/customer-documents'
import {documentList} from '@/lib/portal/document-list'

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
      <CustomerDocuments docs={docs}/>
    </>}
  </PortalShell>
}

import {documentReview,reviewSnapshot} from '@/lib/portal/document-review'
import Link from 'next/link'
import {redirect} from 'next/navigation'
import {createClient} from '@/lib/supabase/server'
import {getClientFinanceContext} from '@/lib/actions/client-finance'
import {PortalShell} from '@/components/external/portal-shell'
import {ClientFinanceResponse,FinanceSummary} from '@/components/deals/client-finance-panel'
export const metadata={robots:{index:false,follow:false},referrer:'no-referrer' as const}
export default async function ClientDocument({params,searchParams}:{params:Promise<{id:string}>;searchParams:Promise<{token?:string}>}){
 const {id}=await params,{token}=await searchParams,db=await createClient(),{data:{user}}=await db.auth.getUser()
 // Do not put a financial link token into the login redirect or third-party referrer.
 if(!user)redirect('/portal/login')
 const context=await getClientFinanceContext(id,token??null)
 const history=!context&&token===undefined?await db.from('client_document_packets').select('status,snapshot').eq('id',id).in('status',['superseded','cancelled']).maybeSingle():null
 const view=documentReview(id,context)
 const previous=reviewSnapshot(history?.data?.snapshot)
 return <PortalShell title="見積・請求の確認" loginPath="/portal/login" userLabel={null}>
   <Link href="/portal/documents" className="inline-flex min-h-11 items-center underline">自社の帳票一覧へ戻る</Link>
   <h1 className="text-[21px] font-extrabold my-3">見積・請求の確認</h1>
   {history?.data&&previous?<><p role="status" className="my-3">
     {history.data.status==='cancelled'?'取消済み':'旧版'}・支払や承認には使用しないでください。有効な版は帳票一覧で確認してください。
   </p>
     <FinanceSummary snapshot={previous}/>
     <a className="inline-flex min-h-11 items-center underline" href={`/api/client-documents/${id}/pdf`} target="_blank" rel="noreferrer">履歴PDFを確認</a>
   </>:!context&&!history?.data?<div role="alert" className="rounded-card border border-[#FF5C34] p-4">
     <p>この帳票は確認できません。自社の顧客アカウントでログインしてください。期限切れ・取消・旧版の場合は帳票一覧から有効な版を確認し、営業担当へお問い合わせください。</p>
     <Link href="/portal/documents" className="inline-flex min-h-11 items-center underline">有効な版を探す</Link>
   </div>:!view?<div role="alert" className="rounded-card border border-[#FF5C34] p-4">
     <p>この版の明細または支払条件を確認できません。承認・振込の前に営業担当へご確認ください。</p>
     <Link href="/portal/messages" className="inline-flex min-h-11 items-center underline">運営に連絡する</Link>
   </div>:view.kind==='hold'?<>
     <p role="status" className="my-3">価格・条件を再確認中です。{view.snapshot.type==='invoice'?'この請求への申告':'この見積への回答'}は停止しています。帳票一覧で新しい見積を確認してください。</p>
     <FinanceSummary snapshot={view.snapshot}/>
   </>:<ClientFinanceResponse packetId={id} token={token??null} snapshot={view.snapshot}
     decision={view.decision} confirmed={view.confirmed} paymentTotals={view.paymentTotals} reports={view.reports}/>}
 </PortalShell>
}

import {ProofPanel} from '@/components/process/artwork-panel'
import Link from 'next/link'
import {notFound,redirect} from 'next/navigation'
import {createClient} from '@/lib/supabase/server'
import {requireSalesAccess} from '@/lib/actions/deal-access'
import {listFactoryOrders} from '@/lib/actions/factory-orders'
import {getFactoryWorkflow} from '@/lib/actions/factory-workflow'
import {FactoryWorkflowPanel} from '@/components/deals/factory-workflow-panel'
import {getFactoryQc} from '@/lib/actions/factory-qc'
import {FactoryQcPanel} from '@/components/deals/factory-qc-panel'
import { RetryFactoryRead } from '@/components/external/factory-language'

export default async function ProductionPage({ params, searchParams }: {
  params: Promise<{id:string}>
  searchParams: Promise<{order?:string}>
}) {
  const { id } = await params
  const { order } = await searchParams
  const db = await createClient()
  const { data: { user } } = await db.auth.getUser()
  if (!user) redirect('/login')
  if (await requireSalesAccess(db)) notFound()
  const {data:deal, error:dealError} = await db.from('deals').select('id,deal_name,deal_code').eq('id',id).single()
  if (dealError && dealError.code !== 'PGRST116') {
    return <p role="alert">案件を読み込めません。 <RetryFactoryRead/></p>
  }
  if (!deal) notFound()
  const {orders,error} = await listFactoryOrders(id)
  const selected = order ? orders.find(o=>o.id===order) : orders[0]
  const context = selected && !error ? await getFactoryWorkflow(selected.id) : null
  const qc = context?.production ? await getFactoryQc(context.order.id) : null
  return (
    <div className="max-w-3xl break-words">
      <Link href={`/deals/${id}`} className="inline-flex min-h-11 items-center underline">案件へ戻る</Link>
      <p className="text-[12px]">{deal.deal_code} · {deal.deal_name}</p>
      <h1 className="text-[21px] font-extrabold my-3">工場条件・支払記録・製造開始</h1>
      {(orders.length > 1 || !selected && orders.length) ? (
        <nav aria-label="発注を選択" className="flex flex-wrap gap-2 mb-4">
          {orders.map(o => (
            <Link key={o.id} href={`/deals/${id}/production?order=${o.id}`} prefetch={false}
              aria-current={selected?.id === o.id ? 'page' : undefined}
              className={`min-h-11 max-w-full inline-flex items-center rounded-full border border-[#E2E1DA] px-3 ${selected?.id===o.id?'bg-[#D7EFFF] text-[#33566F]':'bg-white'}`}>
              <span className="break-all">{o.order_no} · {o.factory?.factory_name || o.snapshot.item_name || '発注商品'}{o.status === 'cancelled' && '（取消済み）'}</span>
            </Link>
          ))}
        </nav>
      ) : null}
      {selected?.snapshot.spec_revision&&selected.status==='ordered'?<ProofPanel orderId={selected.id} audience="staff"/>:null}
      {error ? <p role="alert">発注履歴を確認できません。 <RetryFactoryRead/></p>
        : order && !selected ? <p role="alert">指定の発注はこの案件に属していません。{orders.length ? '上の発注一覧から選択してください。' : '案件に戻って発注先を確認してください。'}</p>
        : !selected ? <p className="rounded-card border border-[#E2E1DA] p-4">正式な工場発注がありません。顧客承認・実着金・採用見積を確認して発注してください。
            <Link className="ux-text-action min-h-11 flex items-center" href={`/deals/${id}?step=10`}>案件の製造工程へ</Link>
          </p>
        : !context ? <p role="alert">条件・支払履歴を確認できません。旧発注は案件画面でも閲覧できます。 <RetryFactoryRead/></p>
        : context.production ? <section key={context.order.id}>
            <p className="factory-order-name">{context.order.order_no} · {context.order.snapshot.item_name || '発注商品'}</p>
            {qc ? <FactoryQcPanel workflow={context} qc={qc}/> : <p role="alert">QC履歴を確認できません。 <RetryFactoryRead/></p>}
            <details id="factory-finance" className="factory-history">
              <summary>工場条件・支払・製造開始の記録</summary>
              <FactoryWorkflowPanel context={context}/>
            </details>
          </section>
        : <FactoryWorkflowPanel key={context.order.id} context={context}/>}
    </div>
  )
}

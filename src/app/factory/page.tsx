import {pageActor} from '@/lib/supabase/page-actor'
// Sprint 13: 工場ポータル本実装。自社宛の RFQ (見積依頼) 一覧と回答状況。
// role='factory' のみ (middleware)。回答は既存のトークン式フォームへ誘導する。

import { createClient } from '@/lib/supabase/server'
import { PortalShell } from '@/components/external/portal-shell'
import { portalFactoryRfqs } from '@/lib/actions/portal-data'
import { factoryTask } from '@/lib/factory-workflow/work'
import { factoryWork } from '@/lib/factory-workflow/read-work'
import { orderUnit } from '@/lib/factory-workflow/order-unit'
import { listFactoryOrders } from '@/lib/actions/factory-orders'
import Link from 'next/link'
import {SearchableCollection} from '@/components/ui/searchable-collection'

function fmt(d: string | null): string {
  if (!d) return '—'
  const x = new Date(d)
  return `${x.getFullYear()}/${x.getMonth() + 1}/${x.getDate()}`
}

export default async function FactoryHome({ searchParams }: { searchParams: Promise<{ view?: string }> }) {
  const supabase = await createClient()
  const profile=await pageActor(supabase,'factory')

  const [rfqs, purchaseOrders, { view: requested }, {data:factory,error:factoryError}] = await Promise.all([
    portalFactoryRfqs().catch(() => null),
    profile.factory_id ? listFactoryOrders(undefined,profile.factory_id) : {orders:[],error:null},
    searchParams,
    profile.factory_id
      ? supabase.from('factories').select('factory_name, name_cn').eq('id', profile.factory_id).single()
      : {data:null,error:null},
  ])
  if (factoryError || !rfqs || (profile.factory_id && !factory)) {
    return (
      <PortalShell title="Factory Portal / 工厂端" loginPath="/factory/login" userLabel={profile.label}>
        <p role="alert" lang="zh-CN">{!rfqs ? '无法加载询价记录。' : '无法确认工厂账号。'}请重新加载。如仍有问题，请联系 BAO。</p>
        <a className="inline-flex items-center min-h-11 underline" href={requested === 'orders' ? '/factory?view=orders' : '/factory'}>重新加载 / Reload</a>
      </PortalShell>
    )
  }

  const open = rfqs.filter((r) => !r.responded_at && r.form_token && r.form_status === 'pending')
    .sort((a,b) => (a.response_deadline || '9999').localeCompare(b.response_deadline || '9999'))
  const done = rfqs.filter((r) => r.responded_at)
  const closed = rfqs.filter((r) => !r.responded_at && (!r.form_token || r.form_status !== 'pending'))
  const typed=purchaseOrders.orders.filter(o=>o.status==='ordered'&&o.snapshot.spec_revision).map(o=>o.id)
  const work=await factoryWork(supabase,typed)
  const orders=purchaseOrders.orders.map(order=>{
    const state=work?.get(order.id)
    const task=state?factoryTask(state.step):null
    const category=order.status==='cancelled'?'cancelled':task?.mine?'mine':task?'waiting':'ordered'
    const rank=category==='mine'?0:category==='ordered'?1:category==='waiting'?2:3
    return {order,state,task,category,rank}
  }).sort((a,b)=>a.rank-b.rank||
    (a.state?.completion??a.order.expected_delivery_date??'9999').localeCompare(b.state?.completion??b.order.expected_delivery_date??'9999'))
  const mine=orders.filter(o=>o.task?.mine).length
  const categories=[{value:'mine',label:'待我处理'},{value:'waiting',label:'跟进与历史'},
    {value:'ordered',label:'已下单'},{value:'cancelled',label:'已取消'}].filter(c=>orders.some(row=>row.category===c.value))
  const view = requested === 'orders' || requested === 'rfqs' ? requested
    : (mine>0||(!open.length && orders.length>0))?'orders':'rfqs'

  return (
    <PortalShell
      title="Factory Portal / 工厂端"
      wide
      loginPath="/factory/login"
      userLabel={profile.label}
      factoryTasks={profile.factory_id ? { view, rfqs: open.length, orders: purchaseOrders.error ? null : orders.length } : undefined}
    >
      <div className="space-y-4" lang="zh-CN">
        <div>
          <h1 className="font-display text-[20px] font-bold">
            {factory?.factory_name || 'Factory'}
            {factory?.name_cn && <span className="text-[14px] font-normal ml-2">{factory.name_cn}</span>}
          </h1>
          {view === 'rfqs' && open.length > 0 && <p className="text-[12px] text-[#84787D] mt-0.5">
            请按数量填写单价、交期和装箱信息。
          </p>}
        </div>

        {!profile.factory_id ? (
          <div className="bg-white rounded-[16px] border p-8" style={{ borderColor: '#E2E1DA' }}>
            <p className="text-[13px]">
              This account is not linked to a factory yet. Please contact (bao) staff.
              <br />
              此账号尚未关联工厂，请联系 (bao) 负责人。
            </p>
          </div>
        ) : (
          <>
            {purchaseOrders.error && <p role="alert">Orders could not be loaded. / 订单暂时无法加载。
              <a className="inline-flex items-center min-h-11 underline" href="/factory?view=orders">重新加载 / Reload</a>
            </p>}
            {view === 'rfqs' && <section>
              <h2 className="text-[14px] font-display font-bold mb-2">
                Open RFQs / 待回复询价 ({open.length})
              </h2>
              {open.length === 0 ? (
                <p className="text-[12.5px] text-[#84787D] bg-white rounded-[16px] border border-[#E2E1DA] px-4 py-5">
                  No open requests. / 目前没有待回复的询价。
                </p>
              ) : (
                <SearchableCollection key="rfqs" locale="zh-CN" pageSize={10} label="搜索询价单号或询价内容" empty={<p>目前没有待回复的询价。</p>} rows={open.map((r,i) => ({id:r.invitation_id,text:`${r.rfq_number||''} ${r.request_message||''}`,content:
                    <div key={r.invitation_id} className="bg-white rounded-[16px] border border-[#E2E1DA] px-4 py-3">
                      <div className="flex items-center gap-2.5 flex-wrap">
                        <span className="fc-num text-[12px] font-bold text-[#351E28]">{r.rfq_number || 'RFQ'}</span>
                        <span className="rounded-full bg-[#D7EFFF] text-[#33566F] text-[10px] font-bold px-2 py-[2px]">
                          待回复
                        </span>
                        <span className="text-[11px] text-[#84787D] fc-num">
                          {r.product_count} 款{r.invitation_sent_at && ' · ' + fmt(r.invitation_sent_at) + ' 发出'}
                        </span>
                        <span className="flex-1" />
                        {r.response_deadline && (
                          <span className="fc-num text-[11px] text-[#B03616] font-bold">
                            Deadline / 截止 {fmt(r.response_deadline)}
                          </span>
                        )}
                      </div>
                      {r.request_message && (
                        <p className="text-[13px] text-[#351E28] mt-1.5 whitespace-pre-wrap">{r.request_message}</p>
                      )}
                      <div className="mt-2">
                        <a
                          href={`/external/${r.form_token}`}
                          className={`inline-flex items-center min-h-[44px] rounded-full border border-[#E2E1DA] ${i===0?'bg-[#E9F056] text-[#666C14]':'bg-white'} text-[12px] font-bold px-4 py-2 no-underline hover:brightness-95`}
                        >
                          Submit quotation / 提交报价 →
                        </a>
                      </div>
                    </div>
                  }))}/>
              )}
            </section>}

            {view === 'orders' && !purchaseOrders.error && <section className="bg-white rounded-[16px] border border-[#E2E1DA] p-4">
              <h2 className="text-[14px] font-bold mb-2">Purchase orders / 工厂订单</h2>
              {work===null ? <p role="alert">订单进度读取失败，请检查订单详情。 <a className="underline inline-flex items-center min-h-11" href="/factory?view=orders">重新加载</a></p>
                : typed.length>0 && orders.length>1 ? <p className="mb-2 text-[13px]">{mine>0?'待我处理 '+mine+' 单':'已更新进度，请查看下方订单'}</p>:null}
              {!orders.length ? <p className="text-[12px] text-[#84787D]">No purchase orders yet. / 暂无订单。</p> : <SearchableCollection hideSingle key="orders" locale="zh-CN" pageSize={10} label="搜索订单号或商品" empty={<p>暂无订单。</p>} categories={categories} rows={orders.map(({order,state,task,category}) => {
                  const unit = orderUnit(order.snapshot)
                  return {id:order.id,text:`${order.order_no} ${order.snapshot.item_name||''} ${task?.zh||''}`,category,content:
                <div key={order.id} className="py-3 border-b border-[#E2E1DA] last:border-b-0 text-[12.5px] [overflow-wrap:anywhere]">
                  <p className="font-bold">{order.order_no} · {order.snapshot.item_name || 'Product'}</p>
                  <p>{order.quantity.toLocaleString('zh-CN')} {unit ? <>{unit.count} · USD {Number(order.unit_price_usd).toFixed(4)} / {unit.price}</> :
                    <strong role="alert">单位待确认，请联系 BAO</strong>} · {order.status === 'ordered' ? 'Ordered / 已下单' : 'Cancelled / 已取消'}</p>
                  {state?.completion && <p>预计完工　{state.completion}</p>}
                  {order.expected_delivery_date && <p className="text-[11px] text-[#84787D]">Requested delivery / 客户希望交货日期　{fmt(order.expected_delivery_date)}</p>}
                  {order.status==='ordered' && state?.step!=='history'?<Link href={`/factory/orders/${order.id}`}
                    className={`min-h-11 inline-flex items-center mt-1 ${task?.mine?'rounded-full px-4 font-bold bg-[#E9F056] text-[#351E28]':'underline'}`}>
                    {task?.zh || (order.snapshot.spec_revision?'查看订单详情':'确认订单条件、收款和生产')} →</Link>:state?.step==='history'?<p>历史订单</p>:<p>订单已取消。如需新订单，请联系 BAO。</p>}
                </div>
              }})}/>}
            </section>}
            {view === 'rfqs' && closed.length > 0 && (
              <details className="bg-white rounded-[16px] border border-[#E2E1DA] p-3 text-[13px]">
                <summary className="font-bold cursor-pointer">Unavailable / 暂不可回复 ({closed.length})</summary>
                <p>Please contact BAO Connect. / 如需报价，请联系负责人。</p>
                {closed.map(r => <p key={r.invitation_id}>{r.rfq_number || 'RFQ'}</p>)}
              </details>
            )}
            {view === 'rfqs' && done.length > 0 && (
              <details className="bg-[#FBFAF6] rounded-[16px] border border-[#E2E1DA]">
                <summary className="px-4 py-2.5 text-[12px] font-bold cursor-pointer">
                  Answered / 已回复 ({done.length})
                </summary>
                <div className="px-4 pb-3 space-y-1.5">
                  {done.map((r) => (
                    <p key={r.invitation_id} className="text-[11.5px] flex items-center gap-2 flex-wrap">
                      <span className="fc-num font-bold">{r.rfq_number || 'RFQ'}</span>
                      <span className="rounded-full bg-[#AEB8A0] text-[#4C5544] text-[10px] font-bold px-2 py-[2px]">
                        Answered / 已回复
                      </span>
                      <span className="fc-num text-[#84787D]">{fmt(r.responded_at)}</span>
                    </p>
                  ))}
                </div>
              </details>
            )}
          </>
        )}
      </div>
    </PortalShell>
  )
}

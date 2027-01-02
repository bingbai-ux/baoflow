import {pageActor} from '@/lib/supabase/page-actor'
import { readPages } from '@/lib/supabase/read-pages'
import Link from 'next/link'
import { ArrowUpRight } from 'lucide-react'
import { CaseList } from '@/components/deals/case-list'
import { loadCaseWorkspace } from '@/lib/process/cases'
import { todayInJapan } from '@/lib/process/stages'
import { presentWorkspace } from '@/components/shell/present-workspace'
import { createClient } from '@/lib/supabase/server'

export default function DashboardPage() {
  return presentWorkspace(dashboard())
}

async function dashboard() {
  const db = await createClient()
  const user=await pageActor(db,'staff')
  const [workspace,requests,inbound,stock,history] = await Promise.all([
    loadCaseWorkspace(db),
    db.from('shipment_requests').select('id',{count:'exact',head:true}).in('status',['requested','confirmed']),
    db.from('inbound_shipments').select('id',{count:'exact',head:true}).eq('status','in_transit'),
    readPages<{id:string;quantity_on_hand:number;low_stock_threshold:number}>((from,to) =>
      db.from('inventory_items').select('id,quantity_on_hand,low_stock_threshold',{count:'exact'})
        .not('low_stock_threshold','is',null).order('id').range(from,to)),
    db.from('deal_status_history').select('id,deal_id,changed_at,note').order('changed_at',{ascending:false}).limit(8),
  ])
  const low = stock.rows.filter(i => i.low_stock_threshold != null && i.quantity_on_hand <= i.low_stock_threshold).length
  const updates = (history.data || []).flatMap(h => {
    const deal = workspace.rows.find(r => r.id === h.deal_id)
    return deal ? [{...h, name:deal.deal_name || deal.deal_code}] : []
  })
  return <CaseList {...workspace} today={todayInJapan()} selfId={user.id} home>
    <div className="work-activity">
      <section>
        <h2>最近の更新</h2>
        {history.error ? <p role="alert">履歴を取得できませんでした</p> : !updates.length ? <p>最近の更新はありません</p> :
          updates.map(h => <Link key={h.id} href={'/deals/' + h.deal_id}>
            <strong>{h.name}</strong><span>{h.note || '案件を更新'}</span>
            <time>{new Date(h.changed_at).toLocaleDateString('ja-JP',{timeZone:'Asia/Tokyo',month:'numeric',day:'numeric'})}</time>
          </Link>)}
      </section>
      <section>
        <h2>在庫・出荷</h2>
        {requests.error || inbound.error || stock.error || requests.count == null || inbound.count == null ?
          <p role="alert">在庫の状況を取得できませんでした</p> : <>
            <Link href="/inventory?tab=requests">未出荷の依頼<span>{requests.count}件</span><ArrowUpRight size={15}/></Link>
            <Link href="/inventory?tab=inbound">入庫予定<span>{inbound.count}件</span><ArrowUpRight size={15}/></Link>
            <Link href="/inventory">残りわずか<span>{low}件</span><ArrowUpRight size={15}/></Link>
          </>}
        <Link href="/analytics/operations/follow-up" prefetch={false}>回答待ちを確認<ArrowUpRight size={15}/></Link>
        <Link href="/analytics">取引先別の売上分析<ArrowUpRight size={15}/></Link>
      </section>
    </div>
  </CaseList>
}

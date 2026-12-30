import Link from 'next/link'
import { ArrowUpRight } from 'lucide-react'
import { PortalShell } from '@/components/external/portal-shell'
import { SearchableCollection } from '@/components/ui/searchable-collection'
import { createClient } from '@/lib/supabase/server'
import { partnerRows, type Partner } from '@/lib/shipping/partner-work'
import { shippingOrders, shippingRows, type ShippingRow } from '@/lib/shipping/queue'

export async function PartnerShipments({ actor, deliveryOnly }: { actor:Partner; deliveryOnly?:boolean }) {
  const client = actor === 'client'
  const base = client ? '/portal' : '/logistics'
  const title = client ? '配送・受領' : '担当便の配送・検査'
  const db = await createClient()
  const [legacy,current] = await Promise.all([
    db.rpc('my_shipment_orders'),
    db.rpc('phase1_shipping_queue',{p_actor:actor,p_order_id:null}),
  ])
  const scoped=current.error ? null : shippingOrders(actor,current.data)
  const rows:ShippingRow[] = scoped ? shippingRows(actor,scoped) : []
  let failed = !!legacy.error || !Array.isArray(legacy.data) || !scoped
  // 一覧には確認済みの旧発注だけを個別取得。新しい発注は配送前も含めて一度で読む。
  if (!failed && scoped) {
    const typed=new Set(scoped.map(o=>o.id))
    const old=legacy.data.filter(({id}:{id:string})=>!typed.has(id))
    for (let start=0; start<old.length; start+=6) {
      const groups = await Promise.all(old.slice(start,start+6).map(async ({id}:{id:string}) => {
        const result = await db.rpc('shipment_context',{p_order_id:id})
        return result.error ? null : partnerRows(actor,id,result.data)
      }))
      if (groups.some(group => !group)) { failed = true; break }
      for (const group of groups) if (group) for (const row of group) rows.push({...row,planId:row.id,unit:'個'})
    }
  }
  rows.sort((a,b)=>a.priority-b.priority || b.updated.localeCompare(a.updated) || a.number.localeCompare(b.number) || a.batch.localeCompare(b.batch,'ja',{numeric:true}))
  return <PortalShell deliveryOnly={deliveryOnly} title={title} loginPath={base + '/login'} userLabel={null}>
    <h1 className="text-[21px] font-bold">{title}</h1>
    <p className="partner-instructions">{client
      ? scoped?.some(o=>o.proof) ? '製造前は商品を開いて校正を確認してください。商品が届いたら、該当の便を開いて検収します。'
        : '商品が届いたら、該当の便を開き、実際に受け取った数量を入力してください。'
      : '引受・検査・配達を、実際に確認した便ごとに記録します。'}</p>
    {failed ? <form role="alert" action={base+'/shipments'} method="get">配送履歴を取得できません。<button className="min-h-11 underline" type="submit">再読込してください。</button></form> :
      <SearchableCollection label="追跡番号・発注番号・商品で検索" pageSize={25} empty={<p>対象の発送計画はありません。</p>}
        rows={rows.map(o => ({
          id:o.id, text:[o.number,o.name,o.batch,o.label,...o.history].join(' '),
          content:<Link href={base + '/shipments/' + o.orderId + (o.planId ? '?plan=' + o.planId : '')} prefetch={false} className="partner-order" data-priority={o.priority}>
            <span><strong>{o.name}</strong><small>{o.number} {o.batch} ・ {o.quantity.toLocaleString('ja-JP')}{o.unit}{o.tracking && ' ・ 追跡 ' + o.tracking}</small></span>
            <span>{o.label} <ArrowUpRight size={15}/></span>
          </Link>,
        }))}/>}
  </PortalShell>
}

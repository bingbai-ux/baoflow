import Link from 'next/link'
import { ArrowUpRight } from 'lucide-react'
import { PortalShell } from '@/components/external/portal-shell'
import { SearchableCollection } from '@/components/ui/searchable-collection'
import { createClient } from '@/lib/supabase/server'
import { partnerRows, type Partner } from '@/lib/shipping/partner-work'

export async function PartnerShipments({ actor }: { actor:Partner }) {
  const client = actor === 'client'
  const base = client ? '/portal' : '/logistics'
  const title = client ? '配送・受領' : '担当便の配送・検査'
  const db = await createClient()
  // 担当者に許可された発注のみ。受領と配送は権限も確定記録も別。
  const { data, error } = await db.rpc('my_shipment_orders')
  const rows:NonNullable<ReturnType<typeof partnerRows>> = []
  let failed = !!error || !Array.isArray(data)
  // 既存の、閲覧できる便だけを返す関数を使う。同時に問い合わせるのは6件まで。
  if (!failed) {
    for (let start=0; start<data.length; start+=6) {
      const groups = await Promise.all(data.slice(start,start+6).map(async ({id}:{id:string}) => {
        const result = await db.rpc('shipment_context',{p_order_id:id})
        return result.error ? null : partnerRows(actor,id,result.data)
      }))
      if (groups.some(group => !group)) { failed = true; break }
      for (const group of groups) if (group) rows.push(...group)
    }
  }
  rows.sort((a,b)=>a.priority-b.priority || b.updated.localeCompare(a.updated) || a.number.localeCompare(b.number) || a.batch.localeCompare(b.batch,'ja',{numeric:true}))
  return <PortalShell title={title} loginPath={base + '/login'} userLabel={null}>
    <h1 className="text-[21px] font-bold">{title}</h1>
    <p className="partner-instructions">{client
      ? '商品が届いたら、該当の便を開き、実際に受け取った数量を入力してください。'
      : '引受・検査・配達を、実際に確認した便ごとに記録します。'}</p>
    {failed ? <p role="alert">配送履歴を取得できません。再読込してください。</p> :
      <SearchableCollection label="追跡番号・発注番号・商品で検索" pageSize={25} empty={<p>対象の発送計画はありません。</p>}
        rows={rows.map(o => ({
          id:o.id, text:[o.number,o.name,o.batch,o.label,...o.history].join(' '),
          content:<Link href={base + '/shipments/' + o.orderId + '?plan=' + o.id} prefetch={false} className="partner-order" data-priority={o.priority}>
            <span><strong>{o.name}</strong><small>{o.number} {o.batch} ・ {o.quantity.toLocaleString('ja-JP')}個{o.tracking && ' ・ 追跡 ' + o.tracking}</small></span>
            <span>{o.label} <ArrowUpRight size={15}/></span>
          </Link>,
        }))}/>}
  </PortalShell>
}

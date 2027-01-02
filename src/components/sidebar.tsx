'use client'

import { usePathname, useSearchParams } from 'next/navigation'
import Link from 'next/link'
import { WorkspacePending } from '@/components/shell/workspace-loading'
import { useUi } from '@/components/ui/ui-store'
import {
  Boxes, Building2, CalendarClock, CheckCheck, CircleAlert, Factory, FileText, FolderOpen,
  Home, Inbox, Layers, Menu, Package, PackageCheck, Plus, Settings, ShoppingBag, Truck, Users,
  Archive, ChartColumn, Contact, Send, SlidersHorizontal, Sparkles, Table2, UserRoundCheck, type LucideIcon,
} from 'lucide-react'
import { WorkDialog } from '@/components/ui/work-dialog'

type Item = [string, string, LucideIcon]
const primary: Item[] = [
  ['ホーム', '/', Home], ['案件', '/deals', Layers], ['リード', '/leads', Contact], ['取引先', '/clients', Users],
  ['工場', '/master?tab=factories', Factory], ['帳票', '/docs', FileText],
  ['在庫', '/inventory', Boxes], ['分析', '/analytics', ChartColumn], ['設定', '/settings', Settings],
]
const work: Item[] = [
  ['進行中', '/deals', Inbox], ['自分の要対応', '/deals?scope=todo', UserRoundCheck],
  ['納期超過', '/deals?scope=late', CircleAlert], ['7日以内の納期', '/deals?scope=soon', CalendarClock],
  ['完了', '/deals?scope=done', CheckCheck], ['すべての案件', '/deals?scope=all', FolderOpen],
]
const partners: Item[] = [
  ['取引先一覧', '/clients', Users], ['工場一覧', '/master?tab=factories', Factory],
  ['配送業者', '/master?tab=logistics', Truck], ['スタッフ', '/master?tab=staff', Contact],
]
const setup: Item[] = [
  ['基本設定', '/settings', SlidersHorizontal], ['発行元の会社', '/settings/companies', Building2],
  ['商品マスター', '/settings/product-master', Package], ['AIの使い分け', '/settings/ai', Sparkles],
]
const library: Item[] = [
  ['帳票管理', '/docs', FileText], ['在庫管理', '/inventory', Boxes],
  ['入庫予定', '/inventory?tab=inbound', PackageCheck], ['出荷依頼', '/inventory?tab=requests', Send],
  ['売上分析', '/analytics', ChartColumn], ['運用実績', '/analytics/operations', CalendarClock], ['アーカイブ', '/archive', Archive],
]
const extras: Item[] = [['商品グリッド', '/deals?view=grid', Table2], ['商品マスター', '/settings/product-master', ShoppingBag], ['アーカイブ', '/archive', Archive]]
const exchanges: Item[] = [
  ['顧客待ち', '/deals?scope=client', Contact], ['工場待ち', '/deals?scope=factory', Factory],
  ['配送確認', '/deals?scope=carrier', Truck], ['倉庫入庫', '/inventory?tab=inbound', PackageCheck],
  ['出荷依頼', '/inventory?tab=requests', Send],
]

export function Sidebar() {
  const path = usePathname()
  const params = useSearchParams()
  const { drawer,setDrawer } = useUi()
  const clientArea = path === '/master' && !['factories', 'staff', 'logistics'].includes(params.get('tab') || '')
  const current = clientArea ? '/clients' : path === '/archive' ? '/deals' : '/' + path.split('/')[1]
  const title = current === '/' || current === '/deals' || current === '/leads' ? '案件管理' : current === '/settings' ? '設定' :
    ['/master','/clients'].includes(current) ? '取引先・工場' : '帳票・在庫'
  const groups: [string,Item[]][] = title === '案件管理'
    ? [['',work], ['商談', [['リード一覧','/leads',Contact]]], ['受け渡し',exchanges], ['資料',extras]]
    : title === '設定' ? [['',setup], ['メンバー・取引先',partners]]
    : title === '取引先・工場' ? [['',partners], ['登録・設定',setup]] : [['',library], ['案件',work.slice(0,4)]]
  const selected = (href: string) => {
    const [route, search] = href.split('?')
    if (route === '/clients') return current === '/clients'
    if (route !== path) return false
    const query = new URLSearchParams(search)
    if (path === '/deals') {
      const field = params.has('view') ? 'view' : params.has('stage') ? 'stage' : 'scope'
      if (field === 'scope' && !query.has('stage') && !query.has('view')) return (params.get(field) || 'active') === (query.get(field) || 'active')
      return !!query.get(field) && params.get(field) === query.get(field)
    }
    return query.get('tab') === params.get('tab')
  }
  function items(list: Item[], rail = false) {
    return list.map(([label,href,Icon]) => <Link key={href} href={href} prefetch={false} title={label}
      onClick={() => setDrawer(false)} aria-current={(rail ? current === href.split('?')[0] : selected(href)) ? 'page' : undefined}>
      <Icon size={rail ? 20 : 16} strokeWidth={1.75} aria-hidden="true"/><span>{label}</span><WorkspacePending />
    </Link>)
  }
  const links = (mobile = false) => <div className="work-shortcuts">
    {mobile && <div>{items([['新規案件','/deals/new',Plus],...primary])}</div>}
    {groups.map(([heading, list]) => <div key={heading}>{heading && <h3>{heading}</h3>}{items(list)}</div>)}
  </div>
  return <>
    <nav aria-label="メインメニュー" className="work-rail">{items(primary,true)}</nav>
    <aside className="work-side">
      <header><strong>{title}</strong><Link href="/deals/new" title="新規案件" aria-label="新規案件"><Plus size={17}/></Link></header>
      {links()}
    </aside>
    <nav className="work-dock" aria-label="スマホメニュー">
      {items(primary.slice(0,4),true)}
      <button type="button" onClick={() => setDrawer(true)} aria-expanded={drawer}><Menu size={20}/>その他</button>
    </nav>
    {drawer && <WorkDialog title="メニュー" side close={() => setDrawer(false)}>{links(true)}</WorkDialog>}
  </>
}

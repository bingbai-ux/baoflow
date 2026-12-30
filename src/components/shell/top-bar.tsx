'use client'
import { canLeaveWork } from './staff-content'

import Link from 'next/link'
import { WorkspacePending } from '@/components/shell/workspace-loading'
import { useRouter } from 'next/navigation'
import { Bell, PanelLeft, Plus, Search, RotateCw, LogOut, Menu } from 'lucide-react'
import { useEffect, useRef, useState, useTransition } from 'react'
import { createClient } from '@/lib/supabase/client'
import { useUi } from '@/components/ui/ui-store'

export function TopBar() {
  const { openCmdk, toggleNotif, notifOpen, sidebarCollapsed, toggleSidebar, drawer, setDrawer, toast } = useUi()
  const [user, setUser] = useState('')
  const [pending, refresh] = useTransition()
  const account = useRef<HTMLDetailsElement>(null)
  const router = useRouter()
  useEffect(() => {
    let active = true
    const db = createClient()
    async function identify() {
      const { data: { user } } = await db.auth.getUser()
      if (!user) return
      const { data, error } = await db.from('profiles').select('display_name,email').eq('id', user.id).single()
      if (active) setUser(error ? '名前を取得できません' : data.display_name || data.email || '名前未設定')
    }
    void identify()
    function close(e: Event) {
      if (account.current && !account.current.contains(e.target as Node)) account.current.open = false
    }
    document.addEventListener('pointerdown', close)
    return () => { active = false; document.removeEventListener('pointerdown', close) }
  }, [])
  async function logout() {
    if (!canLeaveWork()) return
    const { error } = await createClient().auth.signOut({scope:'local'})
    if (error) { toast('ログアウトできませんでした', 'warn'); return }
    window.location.replace('/login')
  }
  return <header className="work-top no-print">
    <div className="work-brand">
      <Link href="/" aria-label="BAO Connect ホーム"><b>B</b>BAO Connect<WorkspacePending /></Link>
      <button aria-label={sidebarCollapsed ? 'ナビを開く' : 'ナビを閉じる'} aria-expanded={!sidebarCollapsed}
        onClick={toggleSidebar} title="サイドバーの表示切替"><PanelLeft size={16}/></button>
    </div>
    <div className="work-find">
      <button onClick={openCmdk} aria-label="案件・取引先・工場を検索"><Search size={15}/><span>案件・取引先・工場を検索</span><kbd>⌘ K</kbd></button>
      <button aria-label="表示を更新" title="更新" onClick={() => refresh(() => router.refresh())} disabled={pending}>
        <RotateCw className={pending ? 'animate-spin' : ''} size={16}/>
      </button>
    </div>
    <div className="work-person">
      <button type="button" className="work-detail-menu" aria-label="メニューを開く" aria-haspopup="dialog"
        aria-expanded={drawer} onClick={()=>setDrawer(true)}><Menu size={20}/></button>
      <Link href="/deals/new" aria-label="案件を追加" title="案件を追加"><Plus size={18}/></Link>
      <button onClick={toggleNotif} aria-expanded={notifOpen} aria-label="通知を開く" title="通知"><Bell size={17}/></button>
      <details ref={account} onKeyDown={e => { if (e.key === 'Escape') e.currentTarget.open = false }}>
        <summary aria-label="アカウント" title={user}>{user.trim().charAt(0) || '…'}</summary>
        <div><strong>{user}</strong><Link href="/settings" onClick={() => { if (account.current) account.current.open = false }}>設定を開く</Link>
          <button onClick={logout}><LogOut size={15}/>ログアウト</button></div>
      </details>
    </div>
  </header>
}

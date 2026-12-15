'use client'

import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { Search, Plus } from 'lucide-react'
import { WorkDialog } from '@/components/ui/work-dialog'
import type { Client, Factory, Profile } from '@/lib/types'
import { formatJPY } from '@/lib/utils/format'
import Link from 'next/link'
import { FactoryDetail } from './factory-detail'
import { StaffDetail } from './staff-detail'
import { PartnerDetail } from './partner-detail'
import { InviteButton } from './invite-button'
import { createClientRecord } from '@/lib/actions/clients'
import { createFactoryRecord } from '@/lib/actions/factories'
import { createPartnerRecord, type LogisticsPartner } from '@/lib/actions/logistics-partners'
import type { FactoryRollup, StaffRollup } from '@/lib/actions/master-types'

interface ClientWithTotal extends Client {
  approved_total_jpy: number
  missing_amounts: number
  in_progress_count: number
}

interface FactoryWithStats extends Factory {
  quote_count: number
}

interface StaffWithStats extends Profile {
  in_progress_count: number
}

type Tab = 'clients' | 'factories' | 'staff' | 'logistics'

interface Props {
  tab: Tab
  clients: ClientWithTotal[]
  factories: FactoryWithStats[]
  staff: StaffWithStats[]
  partners: LogisticsPartner[]
  selectedFactory?: { factory: Factory; rollup: FactoryRollup } | null
  selectedStaff?: { staff: Profile; rollup: StaffRollup } | null
  selectedPartner?: LogisticsPartner | null
}

const ROLE_LABELS: Record<string, string> = {
  admin: '管理者',
  sales: '営業',
}

export function MasterTabs({
  tab,
  clients,
  factories,
  staff,
  partners,
  selectedFactory,
  selectedStaff,
  selectedPartner,
}: Props) {
  const router = useRouter()
  const hasSelection=Boolean(selectedFactory||selectedStaff||selectedPartner)
  const [search, setSearch] = useState('')
  const [showNew, setShowNew] = useState(false)

  const filteredClients = clients.filter((c) =>
    !search ||
    c.company_name.toLowerCase().includes(search.toLowerCase()) ||
    (c.short_name?.toLowerCase().includes(search.toLowerCase()) ?? false)
  )
  const filteredFactories = factories.filter((f) =>
    !search ||
    f.factory_name.toLowerCase().includes(search.toLowerCase()) ||
    (f.name_cn?.toLowerCase().includes(search.toLowerCase()) ?? false)
  )
  const filteredStaff = staff.filter((s) =>
    !search ||
    (s.display_name?.toLowerCase().includes(search.toLowerCase()) ?? false) ||
    (s.email?.toLowerCase().includes(search.toLowerCase()) ?? false)
  )
  const filteredPartners = partners.filter((p) =>
    !search ||
    p.company_name.toLowerCase().includes(search.toLowerCase()) ||
    (p.name_cn?.toLowerCase().includes(search.toLowerCase()) ?? false)
  )

  const switchTab = (next: Tab) => {
    router.push(`/master?tab=${next}`)
  }

  const selectFactory = (id: string) => router.push(`/master?tab=factories&id=${id}`)
  const selectStaff = (id: string) => router.push(`/master?tab=staff&id=${id}`)
  const selectPartner = (id: string) => router.push(`/master?tab=logistics&id=${id}`)

  const newButtonLabel =
    tab === 'clients'
      ? '取引先を登録'
      : tab === 'factories'
        ? '新規工場'
        : tab === 'logistics'
          ? '新規パートナー'
          : null

  return (
    <div className="bg-white border border-[rgba(53,30,40,0.06)] rounded-[16px] overflow-hidden">
      {/* Toolbar */}
      <div className="flex flex-wrap items-center gap-3 px-3.5 py-2 border-b border-[rgba(53,30,40,0.06)]">
        <div className="master-nav flex flex-wrap items-center gap-0" role="group" aria-label="登録する相手を選ぶ">
          <TabButton active={tab === 'clients'} onClick={() => switchTab('clients')}>
            取引先 <span className="text-[10px] text-[#84787D] ml-1 tabular-nums">{clients.length}</span>
          </TabButton>
          <TabButton active={tab === 'factories'} onClick={() => switchTab('factories')}>
            工場 <span className="text-[10px] text-[#84787D] ml-1 tabular-nums">{factories.length}</span>
          </TabButton>
          <TabButton active={tab === 'staff'} onClick={() => switchTab('staff')}>
            社内担当 <span className="text-[10px] text-[#84787D] ml-1 tabular-nums">{staff.length}</span>
          </TabButton>
          <TabButton active={tab === 'logistics'} onClick={() => switchTab('logistics')}>
            物流 <span className="text-[10px] text-[#84787D] ml-1 tabular-nums">{partners.length}</span>
          </TabButton>
        </div>
        <div className="relative flex-1 min-w-[180px] max-w-xs">
          <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 w-3 h-3 text-[#84787D]" />
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            aria-label="アカウント名で検索"
            placeholder="アカウント名で検索"
            className="w-full min-h-[44px] pl-7 pr-2 py-1 text-[11px] font-body bg-[#FBFAF6] border border-[rgba(53,30,40,0.08)] rounded-[8px] focus:outline-none focus:border-[#351E28]"
          />
        </div>
        {/* 新規取引先などの登録用。既存の会社へのログイン招待は各詳細で行う。 */}
        {tab === 'clients' && <InviteButton kind="client" />}
        {tab === 'factories' && <InviteButton kind="factory" />}
        {tab === 'logistics' && (
          <>
            <InviteButton kind="shipping" />
            <InviteButton kind="logistics" />
          </>
        )}
        {newButtonLabel && (
          <button
            onClick={() => setShowNew(true)}
            className="bg-[#E9F056] text-[#666C14] min-h-[44px] text-[11px] rounded-full px-3 py-1 inline-flex items-center gap-1"
          >
            <Plus className="w-3 h-3" />{newButtonLabel}
          </button>
        )}
      </div>

      {/* Split pane */}
      <div className={tab === 'clients' ? 'client-index' : 'grid grid-cols-1 md:grid-cols-[260px_minmax(0,1fr)] md:divide-x divide-[rgba(53,30,40,0.06)]'} style={{ minHeight: 'calc(100vh - 220px)' }}>
        {/* Left list */}
        <div className={`${hasSelection?'hidden md:block':''} overflow-y-auto md:max-h-[calc(100vh-220px)]`}>
          {tab === 'clients' &&
            (filteredClients.length === 0 ? (
              <p className="text-[11px] text-[#84787D] p-4 text-center">{search ? <>該当なし　<button type="button" className="underline" onClick={() => setSearch('')}>検索を解除</button></> : 'まだ登録がありません'}</p>
            ) : (
              <ul>
                {filteredClients.map((c) => (
                  <li key={c.id}>
                    <Link href={`/clients/${c.id}`} className="client-index-row">
                      <div className="text-[12px] font-display font-semibold text-[#351E28] truncate">
                        {c.short_name || c.company_name}
                      </div>
                      <div className="text-[10px] text-[#84787D] mt-0.5 truncate">{c.industry || '業種未設定'}</div>
                      <div className="text-[10px] text-[#666C14] font-display tabular-nums mt-0.5">
                        {c.missing_amounts > 0 ? <>登録分 {formatJPY(c.approved_total_jpy)}・金額未登録 {c.missing_amounts}件</> : <>採用額 {formatJPY(c.approved_total_jpy)}</>}
                        <span className="ml-2">納品済み以外 {c.in_progress_count}件</span>
                      </div>
                    </Link>
                  </li>
                ))}
              </ul>
            ))}

          {tab === 'factories' &&
            (filteredFactories.length === 0 ? (
              <p className="text-[11px] text-[#84787D] p-4 text-center">{search ? <>該当なし　<button type="button" className="underline" onClick={() => setSearch('')}>検索を解除</button></> : 'まだ登録がありません'}</p>
            ) : (
              <ul>
                {filteredFactories.map((f) => (
                  <li key={f.id}>
                    <button
                      type="button"
                      onClick={() => selectFactory(f.id)}
                      className={`w-full text-left px-3 py-2 border-b border-[rgba(53,30,40,0.04)] hover:bg-[#FBFAF6] ${
                        selectedFactory?.factory.id === f.id ? 'bg-[#EFEFEA]' : ''
                      }`}
                    >
                      <div className="text-[12px] font-display font-semibold text-[#351E28] truncate">{f.factory_name}</div>
                      {f.name_cn && <div className="text-[10px] text-[#351E28] mt-0.5 truncate">{f.name_cn}</div>}
                      <div className="text-[10px] text-[#84787D] tabular-nums mt-0.5">
                        {f.quote_count} 見積実績
                        {f.lead_time_range && <span> · {f.lead_time_range}</span>}
                      </div>
                    </button>
                  </li>
                ))}
              </ul>
            ))}

          {tab === 'staff' &&
            (filteredStaff.length === 0 ? (
              <p className="text-[11px] text-[#84787D] p-4 text-center">{search ? <>該当なし　<button type="button" className="underline" onClick={() => setSearch('')}>検索を解除</button></> : 'まだ登録がありません'}</p>
            ) : (
              <ul>
                {filteredStaff.map((s) => {
                  const initials = (s.display_name || s.email || 'U')
                    .split(/[\s@]/)
                    .filter(Boolean)
                    .map((x) => x[0])
                    .join('')
                    .toUpperCase()
                    .slice(0, 2)
                  return (
                    <li key={s.id}>
                      <button
                        type="button"
                        onClick={() => selectStaff(s.id)}
                        className={`w-full text-left px-3 py-2 border-b border-[rgba(53,30,40,0.04)] hover:bg-[#FBFAF6] ${
                          selectedStaff?.staff.id === s.id ? 'bg-[#EFEFEA]' : ''
                        }`}
                      >
                        <div className="flex items-center gap-2">
                          <div className="w-7 h-7 rounded-full bg-[#EFEFEA] flex items-center justify-center text-[10px] text-[#351E28] font-body font-medium flex-shrink-0">
                            {initials}
                          </div>
                          <div className="min-w-0 flex-1">
                            <div className="text-[12px] font-display font-semibold text-[#351E28] truncate">
                              {s.display_name || s.email?.split('@')[0] || '(未設定)'}
                            </div>
                            <div className="text-[10px] text-[#84787D] mt-0.5 truncate">
                              {ROLE_LABELS[s.role] || s.role}
                              {s.in_progress_count > 0 && (
                                <span className="text-[#666C14] ml-1 tabular-nums">· {s.in_progress_count} 進行中</span>
                              )}
                            </div>
                          </div>
                        </div>
                      </button>
                    </li>
                  )
                })}
              </ul>
            ))}

          {tab === 'logistics' &&
            (filteredPartners.length === 0 ? (
              <p className="text-[11px] text-[#84787D] p-4 text-center">
                まだ登録がありません。登録フォームを渡すか、「新規パートナー」から登録できます。
              </p>
            ) : (
              <ul>
                {filteredPartners.map((p) => (
                  <li key={p.id}>
                    <button
                      type="button"
                      onClick={() => selectPartner(p.id)}
                      className={`w-full text-left px-3 py-2 border-b border-[rgba(53,30,40,0.04)] hover:bg-[#FBFAF6] ${
                        selectedPartner?.id === p.id ? 'bg-[#EFEFEA]' : ''
                      }`}
                    >
                      <div className="text-[12px] font-display font-semibold text-[#351E28] truncate">
                        {p.company_name}
                        {!p.is_active && <span className="text-[#84787D] font-normal ml-1">(停止中)</span>}
                      </div>
                      <div className="text-[10px] text-[#84787D] mt-0.5 truncate">
                        {p.partner_kind === 'shipping' ? '発送業者' : 'ロジ会社(在庫保管)'}
                        {p.coverage && <span> · {p.coverage}</span>}
                      </div>
                    </button>
                  </li>
                ))}
              </ul>
            ))}
        </div>

        {/* Right detail */}
        <div className="overflow-y-auto p-4 md:max-h-[calc(100vh-220px)]">
          {hasSelection&&<button type="button" onClick={()=>router.push(`/master?tab=${tab}`)} className="md:hidden min-h-[44px] mb-3 underline text-[12px]">← アカウント一覧へ戻る</button>}
          {tab === 'factories' &&
            (selectedFactory ? (
              <FactoryDetail factory={selectedFactory.factory} rollup={selectedFactory.rollup} />
            ) : (
              <EmptyDetail message="一覧から工場を選んでください" />
            ))}
          {tab === 'staff' &&
            (selectedStaff ? (
              <StaffDetail staff={selectedStaff.staff} rollup={selectedStaff.rollup} />
            ) : (
              <EmptyDetail message="一覧から担当者を選んでください" />
            ))}
          {tab === 'logistics' &&
            (selectedPartner ? (
              <PartnerDetail partner={selectedPartner} />
            ) : (
              <EmptyDetail message="一覧からパートナーを選んでください" />
            ))}
        </div>
      </div>

      {showNew && tab === 'clients' && (
        <NewClientModal onClose={() => setShowNew(false)} />
      )}
      {showNew && tab === 'factories' && (
        <NewFactoryModal onClose={() => setShowNew(false)} />
      )}
      {showNew && tab === 'logistics' && (
        <NewPartnerModal onClose={() => setShowNew(false)} />
      )}
    </div>
  )
}

function TabButton({ active, onClick, children }: { active: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={`min-h-[44px] px-3.5 py-2 text-[12px] font-display font-medium border-b-2 -mb-[9px] ${
        active ? 'text-[#351E28] border-[#351E28]' : 'text-[#84787D] border-transparent'
      }`}
    >
      {children}
    </button>
  )
}

function EmptyDetail({ message }: { message: string }) {
  return (
    <div className="h-full flex items-center justify-center">
      <p className="text-[12px] text-[#84787D]">{message}</p>
    </div>
  )
}

function NewClientModal({ onClose }: { onClose: () => void }) {
  const router = useRouter()
  const [pending, startSave] = useTransition()
  const [error, setError] = useState<string | null>(null)

  const handleSave = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    setError(null)
    const fd = new FormData(e.currentTarget)
    startSave(async () => {
      const r = await createClientRecord(fd)
      if (r.error || !r.data) {
        setError(r.error || '作成に失敗しました')
        return
      }
      onClose()
      router.push(`/clients/${r.data.id}`)
    })
  }

  return (
    <WorkDialog title="取引先を登録" close={onClose} busy={pending}>
      <form onSubmit={handleSave} className="space-y-3">
        {error && <ErrorBanner message={error} />}
        <Field label="会社名" required>
          <input name="company_name" required className={inputClass} />
        </Field>
        <div className="grid grid-cols-2 gap-2">
          <Field label="短縮名"><input name="short_name" className={inputClass} /></Field>
          <Field label="業種"><input name="industry" className={inputClass} /></Field>
        </div>
        <Field label="代表窓口"><input name="contact_name" className={inputClass} /></Field>
        <Field label="代表メール"><input type="email" name="email" className={inputClass} /></Field>
        <p className="hub-note">登録後、取引先の詳細で案件ごとの担当者やブランドを追加できます。</p>
        <div className="flex justify-end gap-2 pt-2">
          <button type="button" onClick={onClose} disabled={pending} className="text-[12px] text-[#351E28] border border-[#E2E1DA] rounded-[8px] px-3 py-1">キャンセル</button>
          <button type="submit" disabled={pending} className="text-[12px] text-[#C9A2B8] bg-[#351E28] rounded-[8px] px-3 py-1 disabled:opacity-50">
            {pending ? '作成中...' : '作成'}
          </button>
        </div>
      </form>
    </WorkDialog>
  )
}

function NewFactoryModal({ onClose }: { onClose: () => void }) {
  const router = useRouter()
  const [pending, startSave] = useTransition()
  const [error, setError] = useState<string | null>(null)

  const handleSave = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    setError(null)
    const fd = new FormData(e.currentTarget)
    startSave(async () => {
      const r = await createFactoryRecord(fd)
      if (r.error || !r.data) {
        setError(r.error || '作成に失敗しました')
        return
      }
      onClose()
      router.push(`/master?tab=factories&id=${r.data.id}`)
    })
  }

  return (
    <WorkDialog title="新規工場" close={onClose} busy={pending}>
      <form onSubmit={handleSave} className="space-y-3">
        {error && <ErrorBanner message={error} />}
        <Field label="工場名" required><input name="factory_name" required className={inputClass} /></Field>
        <Field label="中国語社名"><input name="name_cn" className={inputClass} /></Field>
        <Field label="担当者"><input name="contact_name" className={inputClass} /></Field>
        <div className="grid grid-cols-2 gap-2">
          <Field label="WeChat ID"><input name="wechat" className={inputClass} /></Field>
          <Field label="リードタイム"><input name="lead_time_range" placeholder="25-30日" className={inputClass} /></Field>
        </div>
        <div className="flex justify-end gap-2 pt-2">
          <button type="button" onClick={onClose} disabled={pending} className="text-[12px] text-[#351E28] border border-[#E2E1DA] rounded-[8px] px-3 py-1">キャンセル</button>
          <button type="submit" disabled={pending} className="text-[12px] text-[#C9A2B8] bg-[#351E28] rounded-[8px] px-3 py-1 disabled:opacity-50">
            {pending ? '作成中...' : '作成'}
          </button>
        </div>
      </form>
    </WorkDialog>
  )
}

function NewPartnerModal({ onClose }: { onClose: () => void }) {
  const router = useRouter()
  const [pending, startSave] = useTransition()
  const [error, setError] = useState<string | null>(null)
  const [kind, setKind] = useState<'shipping' | 'warehouse'>('shipping')
  const [name, setName] = useState('')

  const handleSave = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    setError(null)
    startSave(async () => {
      const r = await createPartnerRecord(kind, name)
      if (r.error || !r.id) {
        setError(r.error || '作成に失敗しました')
        return
      }
      onClose()
      router.push(`/master?tab=logistics&id=${r.id}`)
    })
  }

  return (
    <WorkDialog title="新規パートナー" close={onClose} busy={pending}>
      <form onSubmit={handleSave} className="space-y-3">
        {error && <ErrorBanner message={error} />}
        <Field label="種別" required>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => setKind('shipping')}
              className={`rounded-full text-[11px] font-bold px-3 py-1.5 border ${
                kind === 'shipping'
                  ? 'bg-[#351E28] text-[#C9A2B8] border-[#351E28]'
                  : 'bg-white text-[#351E28] border-[#E2E1DA]'
              }`}
            >
              発送業者
            </button>
            <button
              type="button"
              onClick={() => setKind('warehouse')}
              className={`rounded-full text-[11px] font-bold px-3 py-1.5 border ${
                kind === 'warehouse'
                  ? 'bg-[#351E28] text-[#C9A2B8] border-[#351E28]'
                  : 'bg-white text-[#351E28] border-[#E2E1DA]'
              }`}
            >
              ロジ会社(在庫保管)
            </button>
          </div>
        </Field>
        <Field label="会社名" required>
          <input value={name} onChange={(e) => setName(e.target.value)} required className={inputClass} />
        </Field>
        <div className="flex justify-end gap-2 pt-2">
          <button type="button" onClick={onClose} disabled={pending} className="text-[12px] text-[#351E28] border border-[#E2E1DA] rounded-[8px] px-3 py-1">キャンセル</button>
          <button type="submit" disabled={pending} className="text-[12px] text-[#C9A2B8] bg-[#351E28] rounded-[8px] px-3 py-1 disabled:opacity-50">
            {pending ? '作成中...' : '作成'}
          </button>
        </div>
      </form>
    </WorkDialog>
  )
}

function Field({ label, required, children }: { label: string; required?: boolean; children: React.ReactNode }) {
  return (
    <label className="block">
      <span className="block text-[10px] text-[#351E28] mb-0.5">{label}{required && <span className="text-[#B03616] ml-1">*</span>}</span>
      {children}
    </label>
  )
}

function ErrorBanner({ message }: { message: string }) {
  return <div role="alert" className="bg-[#FFD8C2] border border-[#FF5C34] rounded-[8px] px-2 py-1 text-[11px] text-[#B03616]">{message}</div>
}

const inputClass =
  'w-full px-2 py-1.5 text-[12px] font-body bg-white border border-[#E2E1DA] rounded-[8px] focus:outline-none focus:border-[#351E28]'

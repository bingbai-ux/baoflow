import { createClient } from '@/lib/supabase/server'
import { readPages } from '@/lib/supabase/read-pages'
import {
  pageSize, validateFilters, type LeadFilters, type Summary, type Staff, type Lead,
  type LinkedDeal, type LeadEvent, type Term,
} from './lead'

type Db = Awaited<ReturnType<typeof createClient>>
const summary = 'id, version, phase, owner_id, owner_name, title, company_name, client_id, brand, source, partner, due_on, next_action, case_count, won, updated_at'

export async function staffForLeads() {
  const db = await createClient()
  const { data: { user }, error } = await db.auth.getUser()
  if (error || !user) return null
  const profile = await db.from('profiles').select('role').eq('id',user.id).single()
  if (profile.error || !['sales','admin'].includes(profile.data?.role)) return null
  return { db, actor: user.id }
}

export function readOwners(db: Db) {
  return readPages<Staff>((from,to) => db.from('profiles').select('id,display_name',{count:'exact'})
    .in('role',['sales','admin']).order('display_name').order('id').range(from,to))
}

export async function readLeadList(db: Db, actor: string, filters: LeadFilters) {
  if (!validateFilters(filters)) throw Error('検索条件を確認してください')
  let query = db.from('sales_lead_queue').select(summary)
  if (filters.mine) query = query.eq('owner_id', actor)
  if (filters.phase === 'active') query = query.neq('phase','lost')
  else if (filters.phase !== 'all') query = query.eq('phase', filters.phase)
  if (filters.search.trim()) {
    const literal = filters.search.trim().replace(/[\\%_*]/g, '\\$&')
    query = query.ilike('search_text', `%${literal}%`)
  }
  const { data, error } = await query.order('due_on',{nullsFirst:false})
    .order('updated_at',{ascending:false}).order('id').range(filters.offset, filters.offset + pageSize)
  if (error || !data) throw Error('リード一覧を取得できませんでした')
  return { rows: data.slice(0,pageSize) as Summary[], more: data.length>pageSize }
}

export async function readLeadEvents(db: Db, id: string, before: number) {
  const events = await db.from('sales_lead_events')
    .select('version,action,actor_id,owner_id,note,deal_id,term_revision,created_at,next_action,due_on,channel')
    .eq('lead_id',id).lt('version',before).order('version',{ascending:false}).limit(pageSize+1)
  if (events.error || !events.data) throw Error('履歴を取得できませんでした')
  return { rows: events.data.slice(0,pageSize) as LeadEvent[], more: events.data.length>pageSize }
}

// Limit selectors to one company. An unconverted lead must not preload the entire address book.
export async function readLeadDetail(db: Db, id: string) {
  const [row, info, owners, cases, terms, history] = await Promise.all([
    db.from('sales_lead_queue').select(summary).eq('id',id).maybeSingle(),
    db.from('sales_leads').select('version,industry,contact_name,challenge,potential_sen,acquisition_sen,introduced_on,qualified_at,lost_reason,last_term,retired').eq('id',id).maybeSingle(),
    readOwners(db),
    readPages<LinkedDeal & {id:string}>((from,to) => db.from('sales_lead_cases')
      .select('id:deal_id,deal_id,deal_code,deal_name,channel,term_revision,referral_check,mismatched,missing_evidence,archived,quoted,agreed',{count:'exact'})
      .eq('lead_id',id).order('linked_at',{ascending:false}).order('deal_id').range(from,to)),
    readPages<Term & {id:string}>(async(from,to) => {
      const page = await db.from('sales_referral_terms').select('revision,partner,coverage,starts_on,ends_on,rate_bps,tax_basis,freight_basis,exclusions,earned_when,cancelled_when,payment_terms,evidence,created_at',{count:'exact'})
        .eq('lead_id',id).order('revision',{ascending:false}).range(from,to)
      return { ...page, data: page.data?.map(t=>({...t,id:String(t.revision)})) ?? null }
    }),
    readLeadEvents(db,id,2147483647),
  ])
  if (row.error || info.error || owners.error || cases.error || terms.error) throw Error('商談を取得できませんでした')
  if (!row.data && !info.data) return null
  if (!row.data || !info.data || info.data.version!==row.data.version || history.rows[0]?.version!==info.data.version
    || info.data.last_term!==terms.rows.length || row.data.case_count!==cases.rows.length
    || row.data.won!==cases.rows.filter(c=>c.agreed).length) throw Error('最新の商談記録を読み直してください')
  return {
    lead: { ...row.data,...info.data } as Lead, owners: owners.rows, deals: cases.rows,
    terms: terms.rows, history,
  }
}

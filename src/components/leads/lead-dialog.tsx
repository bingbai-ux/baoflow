'use client'

import { useEffect, useRef, useState, type FormEvent } from 'react'
import { useRouter } from 'next/navigation'
import { WorkDialog } from '@/components/ui/work-dialog'
import { useUi } from '@/components/ui/ui-store'
import { canLeaveWork } from '@/components/shell/staff-content'
import { recoverLeadRequest, saveSalesLead } from '@/lib/actions/leads'
import { persistentRequestId, readPendingRequest, workflowRequestKey } from '@/lib/utils/request-key'
import { actions, validateLeadCommand, type Lead, type LeadAction, type LeadCommand, type LinkedDeal, type Staff } from '@/lib/leads/lead'
import { ChannelField, FollowFields, hint, NoteField, primary, ProfileFields, secondary, TermFields } from './lead-fields'
import { CompanySelection, ProjectFields } from './lead-project'

type Props = {
  action: LeadAction; actor: string; today: string; owners: Staff[]; lead?: Lead; deal?: LinkedDeal
  dismiss: () => void
}

const reasons: Partial<Record<LeadAction,string>> = {
  start:'初回の商談内容', follow:'対応・引継ぎ内容', lose:'失注理由', reopen:'再開理由',
  candidate:'この受注を対象とする根拠', cancel_candidate:'対象を取り消す理由',
  retire:'停止する理由', channel:'受注経路を変更する理由',
}

export function LeadDialog({ action, actor, today, owners, lead, deal, dismiss }: Props) {
  const router = useRouter()
  const { toast } = useUi()
  const [clientId,choose] = useState(lead?.client_id)
  const project = action==='project' || action==='link'
  const [ready, setReady] = useState(!project)
  const [checked, setChecked] = useState(false)
  const [checking,setChecking] = useState(false)
  const [dirty,setDirty] = useState(false)
  const [busy,setBusy] = useState(false)
  const [error,setError] = useState('')
  const [unfinished,setUnfinished] = useState(false)
  const [frozen,setFrozen] = useState<LeadCommand|null>(null)
  const [retry,setRetry] = useState(0)
  const running = useRef(false)
  const storageKey = workflowRequestKey(actor, `lead:${lead?.id ?? 'new'}:${action}:${deal?.deal_id ?? ''}`)
  const version = action==='candidate' ? lead?.last_term : deal?.term_revision
  const label = actions[action]

  useEffect(()=>{
    let stop=false
    async function check() {
      try {
        const previous=readPendingRequest(sessionStorage,storageKey)
        const result=previous && await recoverLeadRequest(previous.id)
        if (stop) return
        if (result) {
          sessionStorage.removeItem(storageKey)
          toast('前回の保存を履歴で確認しました')
          setDirty(false)
          dismiss()
          if (!lead) router.push(`/leads/${result.lead_id}`)
          else router.refresh()
          return
        }
        setUnfinished(!!previous)
        setChecked(true)
      } catch {
        if (!stop) setError('前回の保存結果を確認できません。再確認してください。')
      } finally {
        if (!stop) setChecking(false)
      }
    }
    void check()
    return ()=>{stop=true}
  }, [storageKey, retry, toast, router, dismiss, lead])

  async function submit(e:FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (running.current || !checked || !ready || checking) return
    running.current=true
    const data = Object.fromEntries(new FormData(e.currentTarget))
    setBusy(true)
    setError('')
    try {
      const command=frozen ?? validateLeadCommand({
        ...data,action,...(lead ? {lead_id:lead.id,version:String(lead.version)} : {}),
        ...(deal ? {deal_id:deal.deal_id} : {}),
        ...((action==='candidate'||action==='cancel_candidate') ? {revision:String(version)} : {}),
      },today)
      const id=await persistentRequestId(sessionStorage,storageKey,command)
      const res=await saveSalesLead(id,command,actor).catch(()=>null)
      if (!res || (!res.ok && res.uncertain)) {
        setFrozen(command)
        setUnfinished(true)
        setError('保存結果がまだ分かりません。履歴を照合するか、同じ条件で再試行してください。')
        return
      }
      sessionStorage.removeItem(storageKey)
      setFrozen(null)
      setUnfinished(false)
      if (!res.ok) { setError(res.error); return }
      setDirty(false)
      dismiss()
      toast('履歴に記録しました')
      if (action==='project' && res.dealId) router.push(`/deals/${res.dealId}`)
      else if (!lead) router.push(`/leads/${res.leadId}`)
      else router.refresh()
    } catch (e) {
      setError(e instanceof Error ? e.message : '入力内容を確認してください')
    } finally {
      setBusy(false)
      running.current=false
    }
  }
  function close() {
    if (!running.current && (!dirty || canLeaveWork())) dismiss()
  }
  const recheck=()=>{setError('');setChecking(true);setRetry(n=>n+1)}
  return <WorkDialog side title={label} close={close} busy={busy}>
    {!checked ? <div className="p-4">
      {error ? <p role="alert">{error} <button type="button" className={secondary} onClick={recheck}>再確認</button></p>
        : <p role="status">保存履歴を確認中…</p>}
    </div> : project && !clientId && lead ? <CompanySelection lead={lead} allowNew={action==='project'} choose={choose} />
      : <form onSubmit={submit} onChange={()=>setDirty(true)} data-case-unsaved={dirty} aria-busy={busy}>
        <fieldset disabled={busy || checking || !!frozen} className="grid min-w-0 gap-4 p-4 disabled:opacity-70">
          {deal && <p className="text-sm font-semibold">{deal.mismatched ? '取引先が変わった案件の元の候補を取り消します' : <>{deal.deal_code} {deal.deal_name}</>}</p>}
          {(action==='candidate' || action==='cancel_candidate') && <p className={hint}>
            {lead?.partner} の第{version}版。支払いや送金は行いません。
          </p>}
          {action==='lose' && <p className={hint}>案件の履歴は残ります。見積や請求の取消は案件ごとに確認してください。</p>}
          {action==='retire' && <p className={hint}>第{lead?.last_term}版を新しい案件に使用できなくします。既存の候補は案件ごとに確認してください。</p>}
          {(action==='open' || action==='profile') && <ProfileFields lead={lead} today={today} />}
          {action==='channel' && <ChannelField />}
          {reasons[action] && <NoteField title={reasons[action]} />}
          {['open','start','follow','reopen'].includes(action) && <FollowFields lead={lead} actor={actor} owners={owners} />}
          {action==='terms' && <TermFields />}
          {project && lead && clientId && <ProjectFields lead={lead} clientId={clientId} isLink={action==='link'} onReady={setReady} />}
        </fieldset>
        <div className="sticky bottom-0 grid gap-2 border-t border-[#E2E1DA] bg-white p-4">
          {error && <p role="alert" className="text-[13px]">{error}</p>}
          {unfinished && <div className="grid gap-2 text-[13px]">
            <p>前回の保存結果が未確認です。保存済みの一覧も確認してください。</p>
            <button type="button" disabled={busy || checking} onClick={recheck} className={secondary}>{checking?'確認中…':'履歴と照合'}</button>
            {!frozen && <button type="button" disabled={busy || checking} className="min-h-11 underline" onClick={()=>{
              if (!window.confirm('前回の保存が一覧にないことを確認済みですか？ 新しい入力として保存できるようにします。')) return
              sessionStorage.removeItem(storageKey)
              setUnfinished(false)
              setError('')
            }}>一覧を確認したので新しく入力</button>}
          </div>}
          <button type="submit" disabled={!ready || busy || checking} className={primary}>
            {busy ? '記録中…' : frozen ? '同じ内容で再試行' : label}
          </button>
        </div>
      </form>}
  </WorkDialog>
}

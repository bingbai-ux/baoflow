'use client'

import { useState } from 'react'
import { handoffResponseRecords } from '@/lib/actions/handoffs'
import { recordedReply, responseOptions } from '@/lib/handoffs/response'
import { japanTime } from '@/lib/handoffs/domain'
import type { Message } from '@/lib/operations/records'
import { WorkDialog } from '@/components/ui/work-dialog'
import { ForecastTrial, type ForecastDraft } from './forecast-trial'
import { PARTY } from '@/lib/process/work'
import { dateText } from '@/lib/process/delivery'
import { todayInJapan } from '@/lib/process/stages'
import { bases, priorities, type Basis, type HandoffDetails, type HandoffInput, type Task, type TaskInput } from '@/lib/handoffs/types'

export const operations = {
  priority: '優先条件を記録',
  forecast: '見込みを更新', propose: '納品日を提案', accept: '納品日に合意する', decline: '再調整を依頼',
  add: '作業を追加', respond: '一次応答を記録', transfer: '次の担当に渡す', return: '差し戻す', complete: '作業を完了',
} as const

export type Edit = { kind: keyof typeof operations; task?: Task }
const input = 'block mt-1 min-h-11 min-w-0 w-full rounded-input border text-[14px] px-3 py-2'
export const button = 'min-h-11 rounded-full px-3 py-2 border font-bold text-[12.5px] hover:bg-[var(--row)] disabled:opacity-50'
const muted = 'text-[12.5px] text-[var(--muted)]'
const value = (data: FormData, key: string) => String(data.get(key) ?? '').trim()
const jst = (data: FormData, key: string) => value(data, key) + '+09:00'

function readForm(d: HandoffDetails, { kind, task }: Edit, data: FormData): HandoffInput {
  const reason = value(data, 'reason')
  const evidence = value(data, 'evidence')
  if (kind === 'priority') {
    const count = (name:string) => value(data,name) ? Number(value(data,name)) : null
    const contract = value(data,'contracted')
    return {
      kind, evidence, previousId:d.summary.criteria?.id || null, clientId:d.summary.criteriaClient ?? null,
      reserveDays:count('reserve'), exposureYen:count('exposure'),
      contracted:contract === 'yes' ? true : contract === 'no' ? false : null,
    }
  }
  if (kind === 'forecast' || kind === 'propose') return {
    kind, dateId: d.dateId, day: value(data, 'day'), from: value(data, 'from') || null,
    nextAt: jst(data, 'next'), basis: value(data, 'basis') as Basis, reason,
    evidence, share: data.has('share'),
  }
  if (kind === 'accept' || kind === 'decline') return {
    kind, dateId: d.dateId!, day: d.summary.proposedOn!, reason, confirmed: data.has('confirmed'),
  }
  if (kind === 'respond' || kind === 'complete') return { kind, taskId: task!.id, evidence }
  const assignment: TaskInput = {
    action: value(data, 'action'), party: value(data, 'party') as TaskInput['party'],
    dueAt: jst(data, 'dueAt'), ownerId: value(data, 'owner') || null,
    importance: value(data, 'importance') as TaskInput['importance'],
  }
  if (kind === 'add') {
    const scope = d.scopes[Number(value(data, 'scope'))]
    return { ...assignment, kind, subject: scope.subject, subjectId: scope.id, dependsOn: value(data, 'dependsOn') || null }
  }
  return { ...assignment, kind, taskId: task!.id, evidence }
}

function DateFields({ propose, hasProposal, draft, change, shared, setShared }: {
  propose: boolean; hasProposal: boolean; draft: ForecastDraft; change: (draft: ForecastDraft) => void
  shared: boolean; setShared: (value: boolean) => void
}) {
  const { date,from,basis,estimate } = draft
  const [proof,setProof] = useState('')
  const evidence = [proof.trim(),estimate].filter(Boolean).join('　')
  const tooLong = evidence.length > 500 ? '試算と追記を合わせて500文字までです。日付または追記を見直してください。' : ''
  return <>
    <p className={muted}>{propose ? 'お客様が回答するまで、合意日は変わりません。' :
      '分便の場合は、全数が届く見込みを入力します。日付に幅がある場合は、両端の日を指定してください。'}</p>
    {hasProposal && <p role="alert">更新すると現在の提案への回答を締め切ります。必要に応じ、新しい納品日を提案してください。</p>}
    {!propose && <label>最も早い到着日（幅がある場合）<input type="date" name="from" min={todayInJapan()} className={input}
      max={date || undefined} value={from} onChange={e=>change({...draft,from:e.target.value,estimate:''})} /></label>}
    <label>{propose ? '提案する納品日' : '到着見込み（幅がある場合は最終日）'}
      <input type="date" name="day" min={todayInJapan()} className={input} required value={date}
        onChange={e=>change({...draft,date:e.target.value,estimate:''})} /></label>
    <label>見込みの根拠
      <select name="basis" required value={basis} onChange={e=>change({...draft,basis:e.target.value,estimate:''})} className={input}><option value="">選んでください</option>
        {Object.entries(bases).map(([k, label]) => <option key={k} value={k}>{label}</option>)}
      </select>
    </label>
    <label>お客様に伝える理由
      <textarea name="reason" className={input} required maxLength={240} rows={2} placeholder="例　現地の休日で出発便が変わるため" />
    </label>
    <label>{propose ? '回答期限' : '次の更新予定'}（日本時間）<input name="next" type="datetime-local" className={input} required /></label>
    {estimate && <p role="status" className={muted}>転記しました。試算を変えたら再度転記してください。下書きの日付や根拠の種類を変えると試算を外します。<br />{estimate}</p>}
    <input type="hidden" name="evidence" value={evidence} />
    <label>社内用の確認根拠{estimate && '（試算への追記）'}
      <textarea className={input} required={!estimate} value={proof} maxLength={500} rows={2} ref={el=>{el?.setCustomValidity(tooLong)}}
        onChange={e=>setProof(e.target.value)} placeholder="確認した資料の番号、報告日時など" />
    </label>
    {tooLong && <p role="alert">{tooLong}</p>}
    <label className="flex items-start gap-2 min-h-11"><input type="checkbox" required name="share" className="mt-1"
      checked={shared} onChange={e=>setShared(e.target.checked)} />
      <span>日付、根拠の種類、理由と予定をお客様ページに掲載します。理由に工場名・原価・個人情報は含まれていません。</span>
    </label>
  </>
}

function AssignmentFields({ details: d, add }: { details: HandoffDetails; add: boolean }) {
  const [party, setParty] = useState('')
  return <>
    {add && <>
      <label>作業の対象<select className={input} name="scope" defaultValue={d.scopes.findIndex(s => s.subject === 'deal')} required>
        {d.scopes.map((s, i) => <option key={s.subject + s.id} value={i}>{s.name}</option>)}
      </select></label>
      {d.tasks.length > 0 && <label>開始する前に必要な作業<select className={input} name="dependsOn">
        <option value="">なし・並行して進める</option>
        {d.tasks.map(t => <option key={t.id} value={t.threadId}>{PARTY[t.party]} ・ {t.action}</option>)}
      </select></label>}
    </>}
    <label>次にすること<input className={input} name="action" required maxLength={160} placeholder="例　試作品と図面の寸法を照合する" /></label>
    <label>次の担当<select className={input} name="party" required value={party} onChange={e => setParty(e.target.value)}>
      <option value="">選んでください</option>
      {Object.entries(PARTY).filter(([k]) => k !== 'none').map(([k, label]) => <option key={k} value={k}>{label}</option>)}
    </select></label>
    {party === 'us' && <label>社内の担当者<select className={input} name="owner">
      <option value="">未定・担当者を要確認</option>
      {d.staff.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
    </select></label>}
    <label>回答期限（日本時間）<input className={input} type="datetime-local" name="dueAt" required /></label>
    <label>優先する理由<select className={input} name="importance" required defaultValue="">
      <option value="">選んでください</option>
      {Object.entries(priorities).map(([k, label]) => <option key={k} value={k}>{label}</option>)}
    </select></label>
  </>
}

function PriorityFields({ details: { summary: s } }: { details: HandoffDetails }) {
  const c = s.criteria
  return <>
    <p className={muted}>社内の対応順に使います。未確認の数値は空欄のままにしてください。見積や請求、納品日は変わりません。</p>
    <label>確保したい予備日数（日）
      <input className={input} name="reserve" type="text" inputMode="numeric" pattern="[0-9]{1,4}" maxLength={4}
        title="半角数字で日数を入力してください" defaultValue={c?.reserveDays ?? ''} placeholder="未確認" />
      <span className={muted}>合意日（なければ希望日）から、全数が届く見込みの日と予備日数を引いて余裕を計算します。</span>
    </label>
    <label>遅れた場合の追加費用の見込み（円・案件合計）
      <input className={input} name="exposure" type="text" inputMode="numeric" pattern="[0-9]{1,15}" maxLength={15}
        title="半角数字で円単位の金額を入力してください" defaultValue={c?.exposureYen ?? ''} placeholder="未確認" />
    </label>
    <label>契約上の優先対応
      <select className={input} name="contracted" defaultValue={c?.contracted == null ? '' : c.contracted ? 'yes' : 'no'}>
        <option value="">未確認</option><option value="yes">あり</option><option value="no">なし</option>
      </select>
    </label>
    <label>確認した根拠・変更理由（社内用）
      <textarea name="evidence" required maxLength={500} rows={2} className={input}
        placeholder="根拠となる契約の条項、見積や運送会社の回答日など" />
    </label>
  </>
}

const channelNames:Record<string,string>={email:'メール',phone:'電話',wechat:'WeChat',meeting:'打合せ',link:'返信ページ'}
function recordLabel(m:Message) {
  const party=m.party==='staff'?'BAO':PARTY[m.party]
  return [party,channelNames[m.medium],japanTime(m.happened),m.excerpt.slice(0,44),'#'+m.id.slice(0,8)].join(' ・ ')
}

type ResponseState = { mode:'manual' } | { mode:'loading' } | { mode:'error'; problem:string }
  | { mode:'records'; revision:number; rows:ReturnType<typeof responseOptions> }

export function Editor({ dealId, edit, details: d, save, close, busy, error, clearError }: {
  dealId:string; clearError: () => void
  edit: Edit; details: HandoffDetails; save: (input: HandoffInput) => void
  close: () => void; busy: boolean; error: string | null
}) {
  const { kind, task } = edit
  const [response,setResponse]=useState<ResponseState>({mode:'manual'})
  const [received,chooseReceived]=useState('')
  const [answered,chooseAnswer]=useState('')
  const [checked,confirmSource]=useState(false)
  const [draftProof,setProof]=useState('')
  const linkable=task && (kind==='transfer'|| kind==='respond') && ['us','client','factory'].includes(task.party)
  const matched=response.mode==='records' && task && linkable ? recordedReply(
    task,response.rows,response.revision,received,answered,checked) : null
  const selected=response.mode==='records' ? response.rows.find(r=>r.incoming.id===received):null
  const reply=selected?.answers.find(m=>m.id===answered)
  const ours=task?.party==='us'
  const loadRecords=async()=>{
    if(!task || !linkable || busy || response.mode==='loading')return
    clearError()
    setResponse({mode:'loading'});chooseReceived('');chooseAnswer('');confirmSource(false)
    try {
      const result=await handoffResponseRecords(dealId)
      if (!result.data) { setResponse({mode:'error',problem:result.error}); return }
      setResponse({mode:'records',revision:result.data.revision,rows:responseOptions(task,result.data.messages)})
    } catch {
      setResponse({mode:'error',problem:'通信が途切れました。連絡を読み直してください。'})
    }
  }
  const decision = kind === 'accept' || kind === 'decline'
  const schedule = kind === 'forecast' || kind === 'propose'
  const [draft,setDraft] = useState<ForecastDraft>({ date:'',from:'',basis:'',estimate:'' })
  const [shared,setShared] = useState(false)
  const target = d.summary.agreedOn || d.summary.desiredOn
  return <WorkDialog title={operations[kind]} close={close} busy={busy}>
    {kind === 'forecast' && d.audience === 'staff' && !d.readonly && !d.summary.actualOn &&
      <div className="px-4 pt-4 [overflow-wrap:anywhere]">
        <ForecastTrial key={target} target={target} label={d.summary.agreedOn ? '合意日' : '希望日'}
          replace={!!(draft.date || draft.from || draft.basis)}
          apply={next=>{ setShared(false); setDraft(next) }} />
      </div>}
    <form className="grid min-w-0 gap-4 p-4 text-[14px] [overflow-wrap:anywhere]" onChange={event => {
      if (schedule && (!(event.target instanceof HTMLInputElement) || event.target.name !== 'share')) setShared(false)
    }} onSubmit={event => {
      event.preventDefault()
      if (busy || (response.mode!=='manual' && !matched)) return
      const entry=readForm(d,edit,new FormData(event.currentTarget))
      if(response.mode==='manual') save(entry)
      else if(matched && (entry.kind==='respond'||entry.kind==='transfer')) save({...entry,evidence:'',source:matched})
    }}>
      {kind === 'priority' && d.audience === 'staff' && <PriorityFields details={d}/>}
      {schedule && <DateFields propose={kind === 'propose'} hasProposal={!!d.summary.proposedOn}
        draft={draft} change={setDraft} shared={shared} setShared={setShared} />}
      {decision && d.summary.proposedOn && <>
        <p>ご提案の日付　<strong>{dateText(d.summary.proposedOn)}</strong></p>
        <p>{d.dates[0]?.reason}</p>
        {d.summary.agreedOn && <p>現在の合意日　{dateText(d.summary.agreedOn)}</p>}
        {kind === 'decline' && <label>再調整が必要な理由
          <textarea name="reason" rows={3} className={input} required maxLength={240} />
        </label>}
        <label className="flex items-start gap-2 min-h-11"><input type="checkbox" required name="confirmed" className="mt-1" />
          <span>{kind === 'accept' ? `納品日を${dateText(d.summary.proposedOn)}とすることに合意します。` :
            'この提案を差し戻し、担当者に再調整を依頼します。'}</span>
        </label>
      </>}
      {task && <><p><strong>{PARTY[task.party]} ・ {task.action}</strong></p>
        {response.mode==='manual' ? <div>
          {linkable && <button type="button" className={button} disabled={busy} onClick={()=>void loadRecords()}>保存済みの連絡を使う</button>}
          <label className="mt-2 block">{kind === 'return' ? '差し戻しの理由・根拠' : '確認結果と根拠（社内用）'}
            <textarea name="evidence" rows={2} className={input} required maxLength={500} placeholder="例　提出書類の版と回答日時"
              value={draftProof} onChange={e=>setProof(e.target.value)}/>
          </label>
        </div> : <fieldset className="min-w-0 grid gap-3" disabled={busy}>
          <legend className="font-semibold mb-1">保存済みの連絡を使う</legend>
          {response.mode==='loading' ? <p role="status">この案件の連絡を確認中…</p> : <>
            {response.mode==='error' ? <p role="alert">{response.problem}</p>
              : !response.rows.length ? <p role="status">{ours?'担当になった後のBAOの返信と受信を照合できません。':'担当になった後の相手からの連絡がありません。'} トークや業務記録を確認してください。</p> : <>
                <label>受け取った連絡
                  <select className={input} required value={received} onChange={e=>{
                    chooseReceived(e.target.value);chooseAnswer('');confirmSource(false)
                  }}>
                    <option value="">連絡を選択</option>
                    {response.rows.map(({incoming:m})=><option key={m.id} value={m.id}>{recordLabel(m)}</option>)}
                  </select>
                </label>
                {selected && <p className={muted}>{selected.incoming.excerpt}</p>}
                {ours && selected && <>
                  <label>BAOの最初の返信
                    <select className={input} required value={answered} onChange={e=>{chooseAnswer(e.target.value);confirmSource(false)}}>
                      <option value="">返信を選択</option>
                      {selected.answers.map(m=><option key={m.id} value={m.id}>{recordLabel(m)}</option>)}
                    </select>
                  </label>
                  {reply && <p className={muted}>{reply.excerpt}</p>}
                  {selected.incoming.assessment?.state==='matched' && <p>業務記録で照合済みです。変更する場合は業務記録で確認してください。</p>}
                </>}
                {selected && (!ours||reply) && <label className="flex gap-2 items-start min-h-11">
                  <input type="checkbox" checked={checked} required onChange={e=>confirmSource(e.target.checked)} className="mt-1 size-4 shrink-0"/>
                  <span>{ours?'宛先と送信結果を確認しました。この受信と最初の返信を業務記録にも反映します。':
                    '相手と内容を確認しました。この作業への返答として記録します。'}</span>
                </label>}
              </>}
            {draftProof && <p className={muted}>手入力した根拠は保存されません。手入力に戻ると再編集できます。</p>}
            <div className="flex flex-wrap gap-2">
              <button type="button" className={button} onClick={()=>void loadRecords()}>連絡を読み直す</button>
              <button type="button" className={button} onClick={()=>{clearError();setResponse({mode:'manual'})}}>手入力に戻る</button>
            </div>
          </>}
        </fieldset>}
      </>}
      {['add','transfer','return'].includes(kind) && <AssignmentFields details={d} add={kind === 'add'} />}
      {!schedule && !decision && kind!=='priority' && <p className={muted}>社内の作業記録です。正式な承認、工程の完了、相手への送信は各工程で行ってください。</p>}
      {error && <p role="alert">{error}</p>}
      <div className="flex flex-wrap gap-2 justify-end">
        <button className={button} disabled={busy} type="button" onClick={close}>閉じる</button>
        <button className="work-primary min-h-11" disabled={busy || response.mode!=='manual' && !matched} type="submit">{busy ? '保存中…' : operations[kind]}</button>
      </div>
    </form>
  </WorkDialog>
}

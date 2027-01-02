'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import { readFulfillment, readFulfillmentReceipt, saveFulfillment } from '@/lib/actions/fulfillment'
import { isStaffOrder, priorityPlan, readiness, type Queue, type ShipmentCommand, type StaffOrder, type Tab } from '@/lib/fulfillment/model'
import { Dispatch, FoodCheck, LotEntry } from './preparation'
import { PlanView } from './plan'
import { LabelUpload } from './portal'
import { alert, button, field, ghost, note, section, type Save } from './form'

type Scope = { dealId?: string; orderId?: string; planId?: string }
type ExternalScope = Scope & { audience?: Exclude<Queue['actor'],'staff'> }
type Target = { id?: string; cursor?: string; plan?: string; actor?: Queue['actor'] }
type Receipt = Pick<ShipmentCommand,'id'|'orderId'|'op'> & { planId?: string }

// A page-local brake only. Store no form data, actor ID or request ID.
// Matching a freshly authorised view can only disable input. This is not a
// receipt, a durable stop, or a way to recover/submit a missing command.
const pauseKey='baoDeliveryPaused'
function pausedView():string|null {
  const state=window.history.state
  if (!state || !Object.hasOwn(state,pauseKey)) return null
  return typeof state[pauseKey]==='string' ? state[pauseKey] : 'unknown'
}

function changePause(expected:string|null,next:string|null) {
  try {
    if (pausedView()!==expected) return false
    const prior=window.history.state
    if (prior!==null && (typeof prior!=='object' || Array.isArray(prior))) return false
    const state={...prior}
    if (next===null) delete state[pauseKey]
    else state[pauseKey]=next
    window.history.replaceState(state,'')
    return pausedView()===next
  } catch { return false }
}

async function planViewTag(data:Queue,id:string) {
  const o=data.order
  const plan=o?.plans.find(p=>p.id===id)
  if (!o || !plan) throw new Error('指定された便を確認できません。')
  const view=JSON.stringify([window.location.pathname,window.location.search,data.actor,o.id,
    isStaffOrder(o)?o.spec_revision:null,plan.id,plan.revision,plan.clearance_id,
    plan.legs.map(leg=>[leg.id,leg.live,leg.revoked])])
  const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(view))
  return Array.from(new Uint8Array(bytes),b=>b.toString(16).padStart(2,'0')).join('')
}

function receiptFor(command:ShipmentCommand,result:{outcome:string; planId?:string}):Receipt|undefined {
  if (result.outcome!=='saved') return
  const input=typeof command.input.plan_id==='string' ? command.input.plan_id : undefined
  if (command.op==='release' ? !result.planId : result.planId!==undefined && result.planId!==input) return
  return {id:command.id,orderId:command.orderId,op:command.op,planId:input ?? result.planId}
}
type Mode = 'loading' | 'editing' | 'saving' | 'unknown' | 'failed'

function Steps({ order:o, save, initialId, reload, select }: {
  order: StaffOrder; save: Save; initialId?: string; reload: (planId:string)=>void; select:(plan?:string)=>void
}) {
  const [tab,setTab] = useState<Tab>(initialId ? 'plans' : readiness(o).next)
  const tabs: Record<Tab,string> = {
    food: o.food?.approved ? '食品確認済み' : '食品確認',
    lot: `ロット ${o.lots.length}件`, release:'出荷承認', plans:`配送・検収 ${o.plans.length}便`,
  }
  return <>
    <p className="text-sm">発注 {o.quantity.toLocaleString()}{o.unit} ／ 検品承認 {o.approved.toLocaleString()}{o.unit} ／ 配送・倉庫への割当 {o.reserved.toLocaleString()}{o.unit}</p>
    <div role="group" aria-label="出荷までの確認と実績" className="flex flex-wrap gap-2">
      {(Object.keys(tabs) as Tab[]).map(key=><button key={key} type="button" aria-pressed={tab===key}
        className={tab===key ? button : ghost} onClick={()=>{
          if (tab===key) return
          select(key==='plans' ? initialId ?? priorityPlan('staff',o.plans)?.id : initialId)
          setTab(key)
        }}>{tabs[key]}</button>)}
    </div>
    {tab==='food' && <FoodCheck order={o} save={save}/>}
    {tab==='lot' && <LotEntry order={o} save={save}/>}
    {tab==='release' && <Dispatch order={o} save={save}/>}
    {tab==='plans' && <PlanView order={o} actor="staff" save={save} initialId={initialId} select={select} reload={reload}/>}
  </>
}

function QueuePanel({ dealId, orderId, planId, staff, audience }: ExternalScope & { staff:boolean }) {
  const router=useRouter()
  const [data,setData]=useState<Queue|null>(null)
  const [mode,setMode]=useState<Mode>('loading')
  // The panel owns the current order and plan. A selector, a reload and a
  // decision after a lost response must all refer to that same target.
  const [view,setView]=useState(0)
  const [message,setMessage]=useState('')
  const [failure,setFailure]=useState('')
  const [refresh,setRefresh]=useState(0)
  const [target,setTarget]=useState<Target>({id:orderId,plan:planId})
  const pending=useRef<ShipmentCommand|null>(null)
  const writing=useRef(false)
  const marked=useRef<string|null>(null)
  const suspended=useRef<string|null>(null)
  const releaseMarker=useCallback(()=>{
    if (marked.current===null) return true
    if (!changePause(marked.current,null)) return false
    marked.current=null
    return true
  },[])
  const revision=useRef(0)
  const feedback=useRef<HTMLDivElement>(null)
  const actor=data?.actor ?? target.actor ?? audience
  const current=data?.order
  const cn=actor==='factory'
  const title=staff ? '製造ロット・出荷・検収' : cn ? '出货与交接' : actor==='client' ? 'お届けと検収' : '担当便の進み方'

  const load=useCallback(async (to:Target,receipt?:Receipt,labelSaved=false)=>{
    const seq=++revision.current
    const request=pending.current
    const chinese=(to.actor ?? audience)==='factory'
    setTarget(to)
    setMode('loading')
    setMessage('')
    setFailure('')
    try {
      if (!request && suspended.current===null) suspended.current=pausedView()
      const pause=suspended.current
      // A history read can never issue a second shipment command. A visible
      // milestone from a different request is not a receipt for this one.
      if (request && staff) {
        const result=await readFulfillmentReceipt(request)
        if (seq!==revision.current || pending.current!==request) return
        const match=receiptFor(request,result)
        if (match) {
          receipt=match
          to={...to,id:match.orderId,plan:match.planId}
          setTarget(to)
        }
      }
      const response=await readFulfillment({dealId,orderId:to.id,cursor:to.cursor})
      if (seq!==revision.current) return
      if (!response.data) throw new Error(response.error)
      const {order,actor:role}=response.data
      if (staff!==(role==='staff') || (audience && audience!==role) || (to.actor && to.actor!==role)
        || (to.id && order?.id!==to.id) || (staff && order && (!isStaffOrder(order) || order.deal_id!==dealId))) {
        throw new Error('この画面では表示できません。担当する案件から開いてください。')
      }
      if (to.plan && order?.plans.filter(p=>p.id===to.plan).length!==1) {
        throw new Error('指定された便は担当外か、閲覧期限が過ぎています。')
      }
      if (pause!==null) {
        // Only a currently visible plan of the same edition may be shown.
        // Leave the incoming link intact and never resume from a priority plan.
        const queue=response.data
        const matches=await Promise.all((order?.plans??[]).map(async p=>
          await planViewTag(queue,p.id)===pause?p.id:null))
        if (seq!==revision.current) return
        const visible=matches.filter((id):id is string=>id!==null)
        if (visible.length!==1 || pausedView()!==pause) {
          setData(null)
          setMode('unknown')
          setFailure(chinese?'批次未确认，请联系 BAO。请勿重复提交。':
            '元の便は未確認です。入力を保留し、運営の配送担当に確認してください。')
          return
        }
        to={...to,plan:visible[0]}
      }
      if (receipt && (receipt.orderId!==order?.id || receipt.planId!==to.plan ||
        (request && (request.id!==receipt.id || request.op!==receipt.op)))) {
        throw new Error('対象の発注と受付を確認できません。')
      }
      if (request && receipt) {
        if (!releaseMarker()) throw new Error('対象の操作を確認できません。')
        pending.current=null
      }
      const showPlans=order && (!staff || (isStaffOrder(order) && readiness(order).next==='plans'))
      const plan=to.plan ?? (showPlans ? priorityPlan(role,order.plans)?.id : undefined)
      setTarget({...to,id:order?.id,plan,actor:role})
      setView(seq)
      setData(response.data)
      setRefresh(n=>n+1)
      if (pause!==null) {
        setFailure(chinese?'原操作未确认，请联系 BAO。请勿重复提交。':
          '元の受付は未確認です。再入力は保留中です。運営の配送担当に確認してください。')
        setMode('unknown')
      } else if (pending.current) {
        setFailure(chinese ? '已刷新记录，仍无法确认原操作。请勿重复提交。' : '履歴を更新しました。元の受付を確認できないため、記録を保留しています。')
        setMode('unknown')
      } else {
        if (receipt) setMessage(chinese?'已保存。':'記録しました。')
        else if (labelSaved) setMessage('已登记贴标照片。')
        setMode('editing')
      }
    } catch (err) {
      if (seq!==revision.current) return
      setData(null)
      setMode('failed')
      const reason=err instanceof Error && /^(この|便|発注|対象|指定)/.test(err.message) ? err.message : '便の記録を取得できません。再読込してください。'
      setFailure(receipt || labelSaved
        ? (chinese?'已保存，画面未更新。请重新读取记录。':'記録済みです。画面は未更新です。'+reason)
        : pending.current
          ? (chinese?'保存结果未知。请重新读取记录，不要重复提交。':'保存結果は未確認です。'+reason)
          : reason)
    }
  },[dealId,staff,audience,releaseMarker])

  useEffect(()=>{
    void load({id:orderId,plan:planId})
    return ()=>{ revision.current+=1 }
  },[load,orderId,planId])

  function selectPlan(plan?:string) {
    if (mode!=='editing'||!current||writing.current||pending.current) return
    setView(++revision.current)
    setFailure('')
    setMessage('')
    setTarget({...target,id:current.id,plan})
  }

  async function execute(command:ShipmentCommand) {
    if (writing.current || pending.current || suspended.current!==null) return
    writing.current=true
    pending.current=command
    const seq=++revision.current
    setFailure('')
    setMessage('')
    setMode('saving')
    const hold=()=>{
      setMode('unknown')
      setFailure(cn?'保存结果未知。请读取记录，暂时不能重复提交。':'保存結果は未確認です。履歴を読み直してください。再保存は停止中です。')
    }
    try {
      if (command.input.plan_id!==undefined) {
        let tag:string|undefined
        try {
          if (data && current?.id===command.orderId && target.plan && command.input.plan_id===target.plan &&
              current.plans.filter(p=>p.id===target.plan).length===1) tag=await planViewTag(data,target.plan)
        } catch { /* Do not issue the command if its view cannot be marked. */ }
        if (seq!==revision.current || pending.current!==command) return
        if (!tag || !changePause(null,tag)) {
          pending.current=null
          suspended.current='unavailable'
          setMode('unknown')
          setFailure(cn?'无法确认批次，未提交。请联系 BAO。':
            '便の確認を続けられないため送信していません。運営の配送担当に確認してください。')
          return
        }
        marked.current=tag
      }
      const result=await saveFulfillment(command)
      if (seq!==revision.current || pending.current!==command) return
      const receipt=receiptFor(command,result)
      if (receipt) {
        if (!releaseMarker()) { hold(); return }
        pending.current=null
        await load({...target,id:receipt.orderId,plan:receipt.planId},receipt)
        if (command.op==='advance_shipped' || command.op==='advance_delivered' || (actor==='factory' && command.op==='report')) router.refresh()
      } else if (result.outcome==='rejected') {
        if (!releaseMarker()) { hold(); return }
        pending.current=null
        setView(seq)
        setMode('editing')
        setFailure(cn ? '无法保存，请核对发货许可、实际时间和凭证。' : result.message)
      } else hold()
    } catch {
      if (seq===revision.current && pending.current===command) hold()
    } finally {
      writing.current=false
      feedback.current?.focus()
    }
  }

  // A delivery mail or label upload can finish after a different plan
  // has been selected. Only the originating view may reload itself.
  function refreshView(plan?:string,labelSaved=false) {
    if (!current || view!==revision.current || plan!==target.plan ||
        mode!=='editing' || writing.current || pending.current) return
    void load({...target,id:current.id},undefined,labelSaved)
    if (labelSaved) router.refresh()
  }

  const save:Save=(op,input)=>{
    if (!current || view!==revision.current || pending.current || writing.current || mode!=='editing') return
    if (input.plan_id!==undefined && (!target.plan || target.plan!==input.plan_id)) {
      setMessage('')
      setFailure(cn?'请核对批次。':'記録する便を確認してください。')
      return
    }
    void execute({id:crypto.randomUUID(),orderId:current.id,op,
      input:{...input,unit:current.unit,...(isStaffOrder(current)?{spec_revision:current.spec_revision}:{})}})
  }
  return <section aria-label={title} className={section+' my-4 break-words text-sm leading-relaxed text-[#351E28] [overflow-wrap:anywhere]'}>
    <header className="flex flex-wrap items-center justify-between gap-2">
      <h2 className="text-base font-extrabold">{title}</h2>
      {mode==='editing' && <button type="button" className={ghost} onClick={()=>void load({...target,id:current?.id})}>{cn?'刷新':'最新に更新'}</button>}
    </header>
    <div ref={feedback} tabIndex={-1} className="scroll-mt-28 focus:outline-none">
      {mode==='loading' && <p role="status">{cn?'正在读取…':'便の記録を読込中…'}</p>}
      {mode==='saving' && <p role="status">{cn?'正在保存…':'保存中…'}</p>}
      {message && <p role="status" className={note}>{message}</p>}
      {failure && <p role="alert" className={alert}>{failure}</p>}
      {mode==='failed' && <button type="button" className={ghost} onClick={()=>void load(target)}>{cn?'重新读取记录':'再読込'}</button>}
      {mode==='unknown' && <div className="mt-2 flex flex-wrap gap-2">
        <button type="button" className={button} disabled>
          {cn?'用相同内容重试（暂停）':'同じ内容で再確認（再保存・停止中）'}
        </button>
        <button type="button" className={ghost} onClick={()=>void load(target)}>
          {cn?'重新读取记录':'履歴を読み直す'}
        </button>
      </div>}
    </div>
    {data && mode!=='failed' && mode!=='loading' && <fieldset key={refresh} disabled={mode!=='editing'} className="min-w-0 space-y-3">
      {!current && <p className={note}>{staff?'仕様版と数量単位が確定した発注はまだありません。旧案件は従来の発送記録を参照してください。':cn?'目前没有分配给您的发货任务。':'現在、担当する便はありません。'}</p>}
      {!orderId && (data.orders.length>1 || data.next || target.cursor) && <div className="space-y-2">
        <label className="grid min-w-0 gap-1 font-bold">{cn?'选择订单':staff?'発注を選択':'配送商品を選択'}
          <select className={field} value={current?.id} onChange={e=>void load({id:e.target.value,cursor:target.cursor})}>
            {data.orders.map((o,i)=><option key={o.id} value={o.id}>{o.number ?? i+1} ／ {o.item_name}</option>)}
          </select>
        </label>
        {target.cursor && <button type="button" className={ghost} onClick={()=>void load({})}>{cn?'首页':'最初のページ'}</button>}
        {data.next && <button type="button" className={ghost} onClick={()=>void load({cursor:data.next ?? undefined})}>{cn?'下一页':'次のページ'}</button>}
      </div>}
      {current && <>
        <p className="text-base font-bold">{current.number && `${current.number}・`}{current.item_name}</p>
        {staff && isStaffOrder(current) ? <Steps order={current} initialId={target.plan} save={save} select={selectPlan} reload={refreshView}/> : <>
          {actor==='factory' && current.production && <div id="factory-label" className="scroll-mt-20"><LabelUpload order={current} onComplete={()=>refreshView(target.plan,true)}/></div>}
          <PlanView order={current} actor={data.actor} save={save} initialId={target.plan} select={selectPlan}/>
        </>}
      </>}
    </fieldset>}
  </section>
}

export function FulfillmentPanel({ dealId, orderId, planId }: Scope & { dealId:string }) {
  return <QueuePanel key={[dealId,orderId,planId].join('/')} dealId={dealId} orderId={orderId} planId={planId} staff/>
}

export function FulfillmentPortal({ orderId, dealId, planId, audience }: ExternalScope) {
  return <QueuePanel key={[dealId,orderId,planId,audience].join('/')} audience={audience} orderId={orderId} dealId={dealId} planId={planId} staff={false}/>
}

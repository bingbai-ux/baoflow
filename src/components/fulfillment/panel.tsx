'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import { readFulfillment, saveFulfillment } from '@/lib/actions/fulfillment'
import { isStaffOrder, readiness, type Queue, type ShipmentCommand, type StaffOrder, type Tab } from '@/lib/fulfillment/model'
import { Dispatch, FoodCheck, LotEntry } from './preparation'
import { PlanView } from './plan'
import { LabelUpload } from './portal'
import { alert, button, field, ghost, note, section, type Save } from './form'

type Scope = { dealId?: string; orderId?: string; planId?: string }
type ExternalScope = Scope & { audience?: Exclude<Queue['actor'],'staff'> }
type Target = { id?: string; cursor?: string; plan?: string }
type Mode = 'loading' | 'editing' | 'saving' | 'unknown' | 'failed'

function Steps({ order:o, save, initialId, reload }: { order: StaffOrder; save: Save; initialId?: string; reload: (planId:string)=>void }) {
  const [tab,setTab] = useState<Tab>(initialId ? 'plans' : readiness(o).next)
  const tabs: Record<Tab,string> = {
    food: o.food?.approved ? '食品確認済み' : '食品確認',
    lot: `ロット ${o.lots.length}件`, release:'出荷承認', plans:`配送・検収 ${o.plans.length}便`,
  }
  return <>
    <p className="text-sm">発注 {o.quantity.toLocaleString()}{o.unit} ／ 検品承認 {o.approved.toLocaleString()}{o.unit} ／ 配送・倉庫への割当 {o.reserved.toLocaleString()}{o.unit}</p>
    <div role="group" aria-label="出荷までの確認と実績" className="flex flex-wrap gap-2">
      {(Object.keys(tabs) as Tab[]).map(key=><button key={key} type="button" aria-pressed={tab===key}
        className={tab===key ? button : ghost} onClick={()=>setTab(key)}>{tabs[key]}</button>)}
    </div>
    {tab==='food' && <FoodCheck order={o} save={save}/>}
    {tab==='lot' && <LotEntry order={o} save={save}/>}
    {tab==='release' && <Dispatch order={o} save={save}/>}
    {tab==='plans' && <PlanView order={o} actor="staff" save={save} initialId={initialId} reload={reload}/>}
  </>
}

function QueuePanel({ dealId, orderId, planId, staff, audience }: ExternalScope & { staff:boolean }) {
  const router=useRouter()
  const [data,setData]=useState<Queue|null>(null)
  const [mode,setMode]=useState<Mode>('loading')
  const [message,setMessage]=useState('')
  const [failure,setFailure]=useState('')
  const [refresh,setRefresh]=useState(0)
  const [target,setTarget]=useState<Target>({id:orderId,plan:planId})
  const pending=useRef<ShipmentCommand|null>(null)
  const writing=useRef(false)
  const revision=useRef(0)
  const feedback=useRef<HTMLDivElement>(null)
  const load=useCallback(async (to:Target,success='')=>{
    const seq=++revision.current
    setTarget(to)
    setMode('loading')
    setMessage(success)
    setFailure('')
    try {
      const response=await readFulfillment({dealId,orderId:to.id,cursor:to.cursor})
      if (seq!==revision.current) return
      if (!response.data) throw new Error(response.error)
      if ((staff && response.data.actor!=='staff') || (!staff && response.data.actor==='staff')
        || (audience && audience!==response.data.actor) || (to.id && response.data.order?.id!==to.id)) {
        throw new Error('この画面では表示できません。担当する案件から開いてください。')
      }
      if (to.plan && !response.data.order?.plans.some(p=>p.id===to.plan)) {
        throw new Error('指定された便は担当外か、閲覧期限が過ぎています。')
      }
      setData(response.data)
      setRefresh(n=>n+1)
      setMode('editing')
    } catch (err) {
      if (seq!==revision.current) return
      setData(null)
      setMode('failed')
      setFailure(err instanceof Error && /^(この|便|発注|対象|指定)/.test(err.message) ? err.message : '便の記録を取得できません。再読込してください。')
    }
  },[dealId,staff,audience])

  const invalidateReads=useCallback(()=>{ revision.current+=1 },[])
  useEffect(()=>{
    void load({id:orderId,plan:planId})
    return invalidateReads
  },[load,orderId,planId,invalidateReads])
  const actor=data?.actor ?? audience
  const current=data?.order
  const cn=actor==='factory'
  const title=staff ? '製造ロット・出荷・検収' : cn ? '出货与交接' : actor==='client' ? 'お届けと検収' : '担当便の進み方'

  async function execute(command:ShipmentCommand) {
    if (writing.current) return
    writing.current=true
    pending.current=command
    setFailure('')
    setMessage('')
    setMode('saving')
    try {
      const result=await saveFulfillment(command)
      if (result.outcome==='saved') {
        pending.current=null
        const plan=result.planId ?? (typeof command.input.plan_id==='string' ? command.input.plan_id : undefined)
        await load({id:command.orderId,cursor:target.cursor,plan},cn?'已保存。':'記録しました。')
        if (command.op==='advance_shipped' || command.op==='advance_delivered' || (actor==='factory' && command.op==='report')) router.refresh()
      } else {
        if (result.outcome==='rejected') pending.current=null
        setMode(result.outcome==='unknown'?'unknown':'editing')
        setFailure(cn ? (result.outcome==='unknown' ? '保存结果不明，请用相同内容重试。' : '无法保存，请核对发货许可、实际时间和凭证。') : result.message)
      }
    } catch {
      setMode('unknown')
      setFailure(cn?'保存结果不明，请用相同内容重试。':'保存結果が不明です。同じ内容で再確認してください。')
    } finally {
      writing.current=false
      feedback.current?.focus()
    }
  }

  const save:Save=(op,input)=>{
    if (!current || pending.current || writing.current || mode!=='editing') return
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
      {mode==='failed' && <button type="button" className={ghost} onClick={()=>void load(target)}>再読込</button>}
      {mode==='unknown' && <div className="mt-2 flex flex-wrap gap-2">
        <button type="button" className={button} onClick={()=>{ if(pending.current) void execute(pending.current) }}>
          {cn?'用相同内容重试':'同じ内容で再確認'}
        </button>
        <button type="button" className={ghost} onClick={()=>{ pending.current=null;void load({...target,id:current?.id}) }}>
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
        {staff && isStaffOrder(current) ? <Steps order={current} initialId={target.plan} save={save} reload={plan=>void load({...target,id:current.id,plan})}/> : <>
          {actor==='factory' && current.production && <div id="factory-label" className="scroll-mt-20"><LabelUpload order={current} onComplete={()=>{
            void load({...target,id:current.id},'已登记贴标照片。')
            router.refresh()
          }}/></div>}
          <PlanView order={current} actor={data.actor} save={save} initialId={target.plan}/>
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

'use client'
import {useState,useTransition} from 'react'
import {useRouter} from 'next/navigation'
import {useFactoryMessage, useFactoryText} from '@/lib/hooks/use-factory-text'
import {partnerWork} from '@/lib/shipping/partner-work'
import {useWorkflowRequest} from '@/lib/hooks/use-workflow-request'
import {shipmentCommand,previewShipmentMail,sendShipmentMail} from '@/lib/actions/shipment-workflow'
import {milestoneNames,nextMilestone,type ShipmentContext,type ShipmentPlan} from '@/lib/shipping/types'
const milestoneZh: Record<keyof typeof milestoneNames, string> = {
  factory_dispatched:'从工厂发往中国物流中心', china_received:'中国物流中心收货',
  inspection_ready:'确认食品检验及申报准备', inspection_cleared:'确认检验及申报通过',
  international_departed:'国际运输启程', japan_arrived:'抵达日本',
  out_for_delivery:'正在派送给客户', carrier_delivered:'承运商已送达',
}
const field='w-full min-h-11 rounded-input border border-[#E2E1DA] bg-[#EFEFEA] px-3',button='min-h-11 rounded-full border border-[#E2E1DA] px-4 font-bold disabled:opacity-40',primary=button+' bg-[#E9F056] text-[#666C14]'
type TransportEntry = { source:string; note:string; tracking:string; stamp:string; received:string; date:string }
function initialPlan(c:ShipmentContext) {
 return c.plans.find(p => {
   const next = nextMilestone(p)
   if (c.actor === 'logistics') return next && next !== 'factory_dispatched'
   if (c.actor === 'factory') return next === 'factory_dispatched'
   if (c.actor === 'client') return !next && p.received_quantity < p.quantity
   return false
 }) ?? c.plans[0]
}
export function ShipmentPanel({context:c,selectedPlan}:{context:ShipmentContext;selectedPlan?:string}){
 const t = useFactoryText()
 const eventName = (kind: keyof typeof milestoneNames) => t(milestoneNames[kind], milestoneZh[kind])
 const router=useRouter(),[refreshing,startRefresh]=useTransition(),request=useWorkflowRequest(`shipment:${c.order.id}`,'shipment_workflow',c.order.id),[busy,setBusy]=useState(false),[error,setError]=useFactoryMessage(),[success,setSuccess]=useFactoryMessage(),[active,setActive]=useState(() => selectedPlan ?? initialPlan(c)?.id ?? ''),[form,setForm]=useState({quantity:'',partner_id:'',logistics_actor_id:'',method:'sea',food_required:'',food_basis:'',china_address:'',china_source:'',destination_source:'saved_product',destination_address:c.saved_destination?.address||'',recipient:c.saved_destination?.recipient||'',phone:c.saved_destination?.phone||''}),[checked,setChecked]=useState(false),[source,setSource]=useState(''),[note,setNote]=useState(''),[tracking,setTracking]=useState(''),[stamp,setStamp]=useState(''),[received,setReceived]=useState(''),[date,setDate]=useState(''),[mail,setMail]=useState<{event:string;preview:{to:string;subject:string;body:string;attachment:string|null;fingerprint:string;status:string|null}}|null>(null)
 const plan=active ? c.plans.find(p=>p.id===active) : initialPlan(c),next=plan?nextMilestone(plan):null,remaining=c.order.quantity-c.plans.reduce((n,p)=>n+p.quantity,0),blocked=busy||refreshing||!request.ready||!!request.recovered,canEvent=plan&&next&&((next==='factory_dispatched'&&c.actor==='factory')||(next!=='factory_dispatched'&&c.actor==='logistics')),allReceived=c.plans.length>0&&remaining===0&&c.plans.every(p=>p.received_quantity===p.quantity),allDispatched=c.plans.length>0&&remaining===0&&c.plans.every(p=>p.events.some(e=>e.kind==='factory_dispatched'))
 const [drafts,setDrafts] = useState<Record<string,TransportEntry>>({})
 const draftKey = (p:ShipmentPlan) => [p.id,nextMilestone(p),p.received_quantity].join('/')
 function applyDraft(d?:TransportEntry) {
   setSource(d?.source ?? ''); setNote(d?.note ?? ''); setTracking(d?.tracking ?? '')
   setStamp(d?.stamp ?? ''); setReceived(d?.received ?? ''); setDate(d?.date ?? '')
   setChecked(false)
 }
 function choosePlan(p:ShipmentPlan) {
   if (p.id===plan?.id || busy || refreshing) return
   if (plan) setDrafts(old => ({...old,[draftKey(plan)]:{source,note,tracking,stamp,received,date}}))
   applyDraft(drafts[draftKey(p)])
   setActive(p.id);setMail(null);setError('');setSuccess('')
   if (c.actor==='logistics' || c.actor==='client') {
     const url=new URL(window.location.href)
     url.searchParams.set('plan',p.id)
     window.history.replaceState(null,'',url.pathname+url.search)
   }
 }
 const available=Math.max(0,Math.min(remaining,c.qc_available_quantity??remaining))
 const staffMain=allDispatched&&c.deal_status==='in_production'?'ship':plan&&!plan.document&&plan.received_quantity===plan.quantity?'issue':plan?.document&&plan.document.mail_status!=='accepted'?'mail':allReceived&&c.deal_status==='shipped'&&c.plans.every(p=>p.document?.mail_status==='accepted')?'complete':available>0?'prepare':null
 const staffButton=(operation:string)=>!mail&&staffMain===operation?primary:button
 const actionClass=mail?button:primary
 const edit=(key:keyof typeof form,value:string)=>setForm(f=>({...f,[key]:value,...(key==='destination_source'?{destination_address:value==='saved_product'?c.saved_destination?.address||'':value==='customer_default'?c.options?.customer_default||'':''}:{})}))
 async function save(operation:string,input:Record<string,unknown>){setBusy(true);setError('');setSuccess('');try{const id=await request.requestId({operation,input}),r=await shipmentCommand(id,c.order.id,operation,input);if(r.error){if(r.canCorrect)request.complete();setError(r.error+(r.canCorrect?"。入力を訂正して保存できます":""), r.canCorrect
   ? '请核对实际发货时间和凭据。时间不能晚于现在或早于发货计划，修改后可重新保存。'
   : '无法确认是否已保存。请核对记录，使用相同内容重试。');return}request.complete();setChecked(false);
 if(plan && (operation==='receive' || operation==='milestone')) {
   applyDraft()
   setDrafts(old => { const copy={...old};delete copy[draftKey(plan)];return copy })
 }
 setSuccess(operation==='receive'?'実受領を記録しました。未受領分があれば残数を確認してください':operation==='issue_delivery'?'顧客受領版の納品書を発行しました。PDFを確認して送付してください':'保存しました。最新の状態と次の対応を確認してください','记录已保存。请核对最新进度。');startRefresh(()=>router.refresh())}catch(e){setError(e instanceof Error?e.message:'結果を確認できません')}finally{setBusy(false)}}
 async function preview(event:string){if(!plan)return;setBusy(true);setError('');setMail(null);try{const r=await previewShipmentMail(plan.id,event);if(r.error)setError(r.error);else if(r.preview)setMail({event,preview:r.preview})}finally{setBusy(false)}}
 async function send(){if(!plan||!mail)return;setBusy(true);setError('');try{const r=await sendShipmentMail(plan.id,mail.event,mail.preview.fingerprint);if(r.error)setError(r.error);else{setSuccess('メール送信受付を記録しました。受信到達とは別の状態です');setMail(null);startRefresh(()=>router.refresh())}}finally{setBusy(false)}}
 if (active && !plan) return <p role="alert">{t('この便を確認できません。一覧から対象の便を選び直してください。', '无法确认此批次，请从列表重新选择。')}</p>
 function nextLabel(p:ShipmentPlan){
   if(c.actor==='client'||c.actor==='logistics')return partnerWork(c.actor,p,c.ship_ready).label
   if (c.actor === 'factory') {
     if (c.deal_status === 'delivered') return t('完了','已完成')
     const event = nextMilestone(p)
     if (event && !c.ship_ready) return t('営業が出荷条件を確認中','等待 BAO 核对发货条件')
     if (event) return (event === 'factory_dispatched' ? t('工場','工厂') : t('担当物流','物流方')) + '：' + eventName(event)
     return p.received_quantity < p.quantity ? t('顧客：実受領数量の確認','客户：确认实际收货数量') : t('顧客受領済み','客户已收货')
   }
   if(c.deal_status==='delivered')return c.actor==='staff'?'完了：納品書・送付受付を保存済み':'完了';if(c.actor==='staff'&&c.deal_status==='in_production'&&allDispatched)return '営業：全便の実発送を案件工程へ反映';const n=nextMilestone(p);return n?`${n==='factory_dispatched'?'工場':'担当物流'}：${milestoneNames[n]}`:p.received_quantity<p.quantity?'顧客：実受領数量の確認':!p.document?'営業：納品書発行・送付':p.document.mail_status!=='accepted'?'営業：納品書PDF確認・メール送付':'営業：全発注の完了確認'}
 const lastTracking=plan?.events.at(-1)?.tracking_number
 const partner=c.actor==='logistics'||c.actor==='client'
 return <section aria-label={t('発送・物流・顧客受領','发货、物流及客户收货')} className="transport-panel space-y-4 text-[14px]" data-actor={c.actor}
    aria-busy={busy || refreshing || (!request.ready && !request.error)}>
 {(!request.ready && !request.error) && <p role="status">{t('前回の保存結果を確認中…','正在核对上次的保存结果…')}</p>}
 {partner && plan ? <header className="transport-order">
   <h2>{c.order.item_name}</h2>
   <span>{c.order.number}</span>
   <strong>この便　{plan.quantity.toLocaleString('ja-JP')}個</strong>
   {!c.ship_ready && next && <p>発送前の確認中です。運営にお問い合わせください。</p>}
 </header> : <header className="rounded-card bg-white border border-[#E2E1DA] p-4"><h2 className="text-[15px] font-bold">{c.order.number} / {c.order.item_name}</h2>{c.actor==='staff'&&c.deal_status==='delivered'&&<p className="font-bold">全受領・納品書送付受付を確認済み（案件完了）</p>}<p>{t('発注','订单')} {c.order.quantity.toLocaleString('ja-JP')}{t('個',' 件')}{c.actor==='staff' && remaining>0 && <> / 発送計画未登録 {remaining.toLocaleString('ja-JP')}個</>}</p>{c.actor==='staff'&&c.qc_approved_quantity!==undefined&&<p>QC承認済み {c.qc_approved_quantity}個 / 今回割当可能 {available}個（配送・倉庫の二重割当不可）</p>}{c.actor==='staff' && <p className="text-[12px]">追跡API未連携。情報源・発生時刻を確認した手動更新です。配達完了と顧客受領は別記録です。</p>}{!c.ship_ready&&<p className="border-l-2 border-[#FF5C34] pl-2 mt-2">{c.actor==='staff'?'発送不可：工場の完成証跡・BAO QC承認・必要な残金着金を先に確認してください。':t('発送前の確認中です。運営にお問い合わせください。','正在核对发货条件，请联系 BAO。')}</p>}</header>}
 {c.actor==='staff'&&remaining>0&&available===0&&c.qc_approved_quantity!==undefined&&<p className="rounded-card border border-[#E2E1DA] p-3">次の対応：工場の残り数量の完工証跡とBAOのQC承認を確認してください。承認済み分は配送・倉庫へ割当済みです。<a className="underline inline-flex min-h-11 items-center" href={`/deals/${c.order.deal_id}/production?order=${c.order.id}`}>製造・QCへ戻る</a></p>}
 {(error||request.error)&&<p role="alert" className="rounded-card border border-[#FF5C34] p-3">{error||t(request.error||'', '无法核实上次保存结果，请刷新页面。')}</p>}{(success||request.recovered)&&<p role="status" className="rounded-card bg-[#D7EFFF] text-[#33566F] p-3">{success||t('前回の保存済み結果を確認しました。履歴を確認してください。','已找到上次保存结果，请核对记录。')}{request.recovered&&<button className={button} onClick={()=>{request.complete();startRefresh(()=>router.refresh())}}>{t('確認して続ける','已核对，继续')}</button>}</p>}
 {c.plans.length>1&&<nav aria-label={t('発送便を選択','选择发货批次')} className="flex flex-wrap gap-2">{c.plans.map((p,i)=><button key={p.id} className={button+(plan?.id===p.id?' bg-[#D7EFFF] text-[#33566F]':'')} aria-pressed={plan?.id===p.id} disabled={busy||refreshing} onClick={()=>choosePlan(p)}>{t(`第${i+1}便　${p.quantity.toLocaleString('ja-JP')}個`, `第 ${i+1} 批　${p.quantity} 件`)}{(c.actor==='client'||c.actor==='logistics')&&<small>{partnerWork(c.actor,p,c.ship_ready).label}</small>}</button>)}</nav>}
 {(!plan && c.actor === 'staff' || plan && /海源|kaigen/i.test(plan.snapshot.partner_name)) && <details className="rounded-card border border-[#E2E1DA] p-3"><summary className="min-h-11 cursor-pointer">{t('海源の公式追跡・実績更新','海源官方查询与进度登记')}</summary><p className="text-xs my-3">{t('下の公式画面で追跡番号を入力して確認します。FCL／LCLのBL番号はハイフンを除いて検索してください。追跡の自動同期は未接続です。担当物流が確認した出典・実施日時をこの画面に記録します。運送会社の配達完了と顧客受領は別です。','请在海源官网输入运单号查询。FCL／LCL 提单号请去掉连字符。尚未自动同步，由物流方填写来源和实际时间。承运商送达与客户收货分别记录。')}</p><a className="inline-flex min-h-11 items-center underline" href="https://japan-kaigen.com/tsuiseki/" target="_blank" rel="noreferrer">{t('海源の公式追跡画面を開く','打开海源官方查询')}</a></details>}
 {plan&&<>
 <div className="transport-info rounded-card border border-[#E2E1DA] bg-white p-4">
   {(!canEvent || c.actor!=='logistics' || !c.ship_ready) && <p className="font-bold">{t('次の対応','下一步')}　{nextLabel(plan)}</p>}
   {lastTracking && <p className="partner-tracking">{t('追跡番号','运单号')}　<strong>{lastTracking}</strong></p>}
   <p>{plan.snapshot.partner_name} ・ {plan.snapshot.method==='sea'?t('船便','海运'):t('航空便','空运')} ・ {t('食品検査・届出','食品检验和申报')} {plan.snapshot.food_required?t('要確認','需核实'):t('不要確認済み','已确认无需办理')}</p>
   {c.actor!=='logistics'&&!plan.events.some(e=>e.kind==='japan_arrived')&&<p className="text-[12px]">{t('到着予定日は未確認です。担当物流へ確認してください。','预计到货日期待确认，请联系物流方。')}</p>}
   {(!next || c.actor==='staff') && <p>{t('顧客受領','客户已收货')} {plan.received_quantity.toLocaleString('ja-JP')} / {plan.quantity.toLocaleString('ja-JP')}{t('個',' 件')}</p>}
   <details>
     <summary className="min-h-11 cursor-pointer">{t('配送先・食品条件を確認','查看收货地址和食品检验要求')}</summary>
     {c.actor!=='client'&&<p>{t('中国受取先','中国收货地址')} {plan.snapshot.china_address} / {t('出典','信息来源')} {plan.snapshot.china_source}</p>}
     {c.actor!=='factory'&&<p>納品先 {plan.snapshot.destination_address} / {plan.snapshot.recipient}</p>}
     <p>{t('食品条件の根拠','食品检验要求依据')} {plan.snapshot.food_basis}</p>
   </details>
 </div>
 {canEvent&&c.ship_ready&&<form className="rounded-card bg-white border border-[#E2E1DA] p-4 space-y-3" onSubmit={e=>{
   e.preventDefault()
   void save('milestone',{plan_id:plan.id,kind:next,source,note,tracking_number:tracking,occurred_at:new Date(stamp).toISOString(),confirmed:checked})
 }}>
   <h3 className="font-bold">{t(`${eventName(next!)}を記録`, `登记${eventName(next!)}`)}</h3>
   <fieldset disabled={blocked} className="transport-event">
     <label>{t('発生日時（端末の現地時刻）','实际发货时间（设备当地时间）')}
       <input type="datetime-local" step="1" required className={field} value={stamp} onChange={e=>{setStamp(e.target.value);setChecked(false)}}/>
     </label>
     <div className="transport-tracking">
       <label>{t('追跡番号・便識別子','运单号或批次编号')}
         <input required maxLength={200} className={field} value={tracking} onChange={e=>{setTracking(e.target.value);setChecked(false)}}/>
       </label>
       {lastTracking && <button type="button" disabled={!!tracking} onClick={()=>{setTracking(lastTracking);setChecked(false)}}>{t('前の番号を使う','使用上一单号')}</button>}
     </div>
     <label>{t('確認した情報源・書類番号','核实依据或单据编号')}
       <input required maxLength={500} className={field} value={source} onChange={e=>{setSource(e.target.value);setChecked(false)}}/>
     </label>
     <label>{t('受領・輸送・検査の確認内容','收货、运输或检验情况说明')}
       <textarea aria-label={t('受領・輸送・検査の確認内容','收货、运输或检验情况说明')} required maxLength={2000} className={field} value={note} onChange={e=>{setNote(e.target.value);setChecked(false)}}/>
     </label>
   </fieldset>
   <label className="flex min-h-11 items-center gap-2"><input type="checkbox" disabled={blocked} checked={checked} onChange={e=>setChecked(e.target.checked)}/>{t('実際の状況と対象の数量を確認した','已核对实际状态及本批数量')}</label>
   <button disabled={blocked||!checked||!c.ship_ready} className={actionClass}>{t('この内容で記録する','确认并登记')}</button>
 </form>}
 {c.actor==='client'&&!next&&plan.received_quantity<plan.quantity&&<form className="rounded-card bg-white border border-[#E2E1DA] p-4 space-y-3" onSubmit={e=>{e.preventDefault();void save('receive',{plan_id:plan.id,quantity:received,received_on:date,note,expected_received:String(plan.received_quantity),confirmed:checked})}}><h3 className="font-bold">実際に受け取った数量を確認</h3><p>今回の未受領 {plan.quantity-plan.received_quantity}個。未到着なら確認せず営業へ連絡してください。一部受領は実数だけ記録できます。</p><label className="block">今回受領した数量<input type="number" min="1" max={plan.quantity-plan.received_quantity} required className={field} value={received} onChange={e=>setReceived(e.target.value)}/></label><label className="block">実受領日<input type="date" required className={field} value={date} onChange={e=>setDate(e.target.value)}/></label><label className="block">受領確認・不足の内容<textarea aria-label="受領確認・不足の内容" required maxLength={2000} className={field} value={note} onChange={e=>setNote(e.target.value)}/></label><label className="flex min-h-11 gap-2 items-center"><input type="checkbox" checked={checked} onChange={e=>setChecked(e.target.checked)}/>自社で実際に受領した数量を確認した</label><button className={actionClass} disabled={blocked||!checked}>今回の実受領を記録する</button></form>}
 <details className="rounded-card border border-[#E2E1DA] p-4"><summary className="min-h-11 cursor-pointer">{t(`配送履歴 ${plan.events.length}件を確認`,`查看物流记录（${plan.events.length} 条）`)}</summary><ol aria-label={t('配送履歴','物流记录')} className="rounded-card border border-[#E2E1DA] p-4 space-y-3">{plan.events.length?plan.events.map(e=><li key={e.id}><p className="font-bold">{eventName(e.kind)}</p><p>{e.occurred_at} / {t('追跡','运单号')} {e.tracking_number}</p>{e.source&&<p className="text-[12px]">{t('情報源','来源')} {e.source} / {e.note}</p>}{c.actor==='staff'&&<button className={button} disabled={busy} onClick={()=>void preview(e.id)}>この更新の通知を確認する</button>}</li>):<li>{t('まだ実発送の記録はありません。工場が中国受取先と追跡番号を確認して発送を記録します。','尚无实际发货记录。请工厂核对中国收货地址和运单号后登记发货。')}</li>}</ol></details>
 {plan.document&&['staff','client'].includes(c.actor)&&<a className={button+' inline-flex items-center'} href={`/api/delivery-notes/${plan.document.id}/pdf`} target="_blank" rel="noreferrer">納品書 {plan.document.number} PDFを開く</a>}
 {c.actor==='staff'&&<div className="flex flex-wrap gap-2">{!plan.document&&<button className={staffButton('issue')} disabled={blocked||plan.received_quantity!==plan.quantity} onClick={()=>void save('issue_delivery',{plan_id:plan.id})}>顧客受領版の納品書を発行する</button>}{plan.document&&<button className={staffButton('mail')} disabled={busy} onClick={()=>void preview('delivery')}>納品書メールの送付内容を確認する</button>}<button className={staffButton('ship')} disabled={blocked||!allDispatched||c.deal_status!=='in_production'} onClick={()=>void save('advance_shipped',{plan_id:plan.id})}>全便の実発送を案件へ反映</button><button className={staffButton('complete')} disabled={blocked||c.deal_status!=='shipped'||!allReceived||c.plans.some(p=>!p.document||p.document.mail_status!=='accepted')} onClick={()=>void save('advance_delivered',{plan_id:plan.id})}>全受領・納品書を確認して案件完了</button><p className="text-[12px] w-full">納品書はこの便の全数量を顧客が確認すると発行可能。発送反映には案件が製造中、完了反映には発送済みであることも必要です。案件完了には全発注・全便の受領と納品書、納品書メールの送信受付が必要です（到達確認とは別）。</p></div>}
 </>}
 {c.actor==='staff'&&available>0&&c.deal_status==='in_production'&&<details open={!c.plans.length} className="rounded-card border border-[#E2E1DA] p-4"><summary className="min-h-11 font-bold cursor-pointer">中国物流拠点への発送計画を確認</summary><form className="space-y-3" onSubmit={e=>{e.preventDefault();void save('prepare',{...form,food_required:form.food_required==='true',confirmed:checked})}}><p className="text-[12px]">中国住所の自動割当は未設定です。船便/航空便と食品条件に合う受取先を物流担当へ確認してください。登録後の住所・数量は固定版になります。</p><label className="block">今回発送する数量<input type="number" required min="1" max={available} className={field} value={form.quantity} onChange={e=>edit('quantity',e.target.value)}/></label><label className="block">登録配送業者<select required className={field} aria-label="登録配送業者" value={form.partner_id} onChange={e=>edit('partner_id',e.target.value)}><option value="">選択してください</option>{c.options?.partners.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}</select></label><label className="block">確認済み物流担当アカウント<select required className={field} aria-label="確認済み物流担当アカウント" value={form.logistics_actor_id} onChange={e=>edit('logistics_actor_id',e.target.value)}><option value="">本人と所属を確認して選択</option>{c.options?.actors.map(a=><option key={a.id} value={a.id}>{a.name}</option>)}</select></label><label className="block">配送方法<select className={field} aria-label="配送方法" value={form.method} onChange={e=>edit('method',e.target.value)}><option value="sea">船便</option><option value="air">航空便</option></select></label><label className="block">食品検査・届出条件<select required className={field} aria-label="食品検査・届出条件" value={form.food_required} onChange={e=>edit('food_required',e.target.value)}><option value="">確認が必要です</option><option value="true">要：検査・届出準備と通過確認を行う</option><option value="false">不要：確認した根拠を記録する</option></select></label><label className="block">食品条件の確認根拠<input required className={field} value={form.food_basis} onChange={e=>edit('food_basis',e.target.value)}/></label><label className="block">確認済み中国受取住所<textarea aria-label="確認済み中国受取住所" required className={field} value={form.china_address} onChange={e=>edit('china_address',e.target.value)}/></label><label className="block">中国住所の出典・確認担当<input required className={field} value={form.china_source} onChange={e=>edit('china_source',e.target.value)}/></label><label className="block">納品先の保存元<select className={field} aria-label="納品先の保存元" value={form.destination_source} onChange={e=>edit('destination_source',e.target.value)}><option value="saved_product">注文商品に保存済みの住所</option><option value="customer_default">顧客の既定住所</option><option value="manual">今回の指定住所（確認して保存）</option><option disabled>倉庫保管：今回の拡張対象外</option></select></label><label className="block">最終納品住所<textarea aria-label="最終納品住所" required readOnly={form.destination_source!=='manual'} className={field} value={form.destination_address} onChange={e=>edit('destination_address',e.target.value)}/></label><label className="block">受取人<input required className={field} value={form.recipient} onChange={e=>edit('recipient',e.target.value)}/></label><label className="block">受取電話<input required className={field} value={form.phone} onChange={e=>edit('phone',e.target.value)}/></label><label className="flex min-h-11 gap-2 items-center"><input type="checkbox" checked={checked} onChange={e=>setChecked(e.target.checked)}/>数量・配送方法・食品条件・中国受取先・納品先・担当者を確認した</label><button className={staffButton('prepare')} disabled={blocked||!checked||!c.ship_ready}>この固定版で発送計画を保存する</button></form></details>}
 {!c.plans.length&&c.actor==='staff'&&c.deal_status!=='in_production'&&<p>発送計画の作成は案件の製造中状態で行います。案件へ戻り、実際の製造開始を確認して工程を反映してください。旧案件の履歴を自動補完しません。</p>}
 {!c.plans.length&&c.actor!=='staff'&&<p>{t('発送計画は未登録です。営業が配送先・担当物流・食品条件を確認するまで発送を記録できません。','BAO 尚未登记发货计划。请等待 BAO 确认地址、物流方和食品检验要求。')}</p>}
 {mail&&<div className="rounded-card border border-[#E2E1DA] p-4 space-y-2"><h3 className="font-bold">送付前の確認</h3><p>宛先 {mail.preview.to} / {mail.preview.subject}</p><p className="whitespace-pre-wrap break-words">{mail.preview.body}</p><p>添付 {mail.preview.attachment||'なし'} / 送信状態 {mail.preview.status||'未送信'}</p><button className={button} onClick={()=>setMail(null)}>閉じる</button><button className={primary} disabled={busy||!!mail.preview.status} onClick={()=>void send()}>確認した宛先へ送信する</button><p className="text-[12px]">受付・到達は別です。送信予約・不明結果のある通知は再送できません。</p></div>}
 </section>
}

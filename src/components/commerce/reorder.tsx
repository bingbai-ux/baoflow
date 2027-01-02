'use client'

import {useLayoutEffect,useRef,useState,type ComponentProps,type ReactNode} from 'react'
import {History} from 'lucide-react'
import {ClientPortal} from '../portal/client-portal'
import {canReorder} from '../../lib/commerce/reorder-eligibility'
import type {ClientScope} from '../../lib/contracts/work'
import type {LineSelection} from '../../lib/contracts/operations'
import type {Product} from '../../lib/contracts/catalog'
import type {ReorderPort,ReorderSnapshot} from '../../lib/commerce/reorder'
import {finishHeldReview,heldReview,readBasket,repeatSelection,saveBasket,type Basket} from '../../lib/commerce/cart-store'
import {validSelection} from '../../lib/commerce/draft'
import {lineKey,reselect,reviewCart,sameBuyer,stableStamp,type Shop} from '../../lib/commerce/checkout'
import HistoryReview,{HistoryQuote,type Decision,type Detail} from './order-history'
import {Checkout,ReceiptCheck,type RepeatReview} from './checkout'
import {number,PriceTiming} from './quantity'

type Source = Readonly<{sourceId:string;code:string;recipient:ReorderPort;eligible:boolean}>
type Props = {
  viewer:ClientScope
  sources:readonly Source[]
  shape?:(product:Product)=>ReactNode
  children:(reorder:(id:string)=>ReactNode)=>ReactNode
}
type Screen = Extract<ReorderSnapshot,{shop:Shop}>
type Navigation = {exit:()=>void;refresh:()=>void;active:()=>boolean}

function details({shop,line}:Screen,code:string):Detail {
  const {product,packing}=shop.offer
  const {rim,height,printing,coating}=product.specification.fields
  if(!line.design || !packing || product.specification.template!=='cup' ||
    typeof rim!=='number'||typeof height!=='number'||typeof printing!=='string'||typeof coating!=='string'||
    !Number.isSafeInteger(packing.unitsPerCarton)||packing.unitsPerCarton<=0)throw Error('Missing order dimensions')
  return {name:product.name,code,quantity:line.quantity,unit:line.unit,design:line.design.revision,
    cartons:Math.ceil(line.quantity/packing.unitsPerCarton),rim,height,print:printing,coating}
}

// Read the existing cart without repricing a different design or assigning it
// to the selected order. A different cart can only be inspected from here.
function Occupied({basket}:{basket:Basket}){
  return <section className="client-hub co-shop"><section className="hub-section co-end">
    <h1>今のカート</h1>
    {basket.lines.map(({selection:s},i)=><p key={i}>{s.sku} · デザイン {s.design?.revision} · {number(s.quantity)}{s.unit}</p>)}
    <p className="hub-note">別の内容があるため、履歴の商品は追加していません。元のカートで続きをご確認ください。</p>
  </section></section>
}

function Checked({exit}:{exit:()=>void}){
  return <section className="client-hub co-shop">
    <div className="hub-section co-end"><h1>受付記録を確認しました</h1><p>下書きは確認済みです。実注文や決済は行っていません。</p>
      <button type="button" className="ux-primary" onClick={exit}>案件に戻る</button>
    </div></section>
}

type Held=NonNullable<Awaited<ReturnType<typeof heldReview>>>
function Recovery({recipient,viewer,held,navigation,inline}:{recipient?:ReorderPort;viewer:ClientScope
  held:Held;navigation:Navigation;inline?:boolean}){
  const [busy,setBusy]=useState(false)
  const [found,confirm]=useState(false)
  const [note,setNote]=useState('')
  const {pending}=held
  async function check(){
    if(!pending||busy||!recipient)return
    setBusy(true)
    try{
      if(!await held.matches(recipient.sourceId)||!navigation.active()){
        setNote('元の案件の受付番号をご確認ください。再送せず、担当者へご相談ください。')
        return
      }
      let receipt=await recipient.status(pending.requestId)
      if(!receipt && pending.proof && navigation.active()){
        const {requestId,fingerprint,selection,proof}=pending
        receipt=await recipient.recover({requestId,fingerprint,selection,proof})
      }
      if(receipt?.state!=='review'||receipt.requestId!==pending.requestId||
        receipt.fingerprint!==pending.fingerprint||!receipt.dealId){
        setNote('一致する受付記録がありません。再送せず、番号を担当者にお伝えください。')
        return
      }
      await finishHeldReview(viewer,held,navigation.active)
      if(navigation.active())confirm(true)
    }catch{setNote('受付記録を確認できません。再送せず、担当者にご確認ください。')}
    finally{setBusy(false)}
  }
  if(found)return <Checked exit={navigation.exit}/>
  return <div className="client-hub co-shop">
    <ReceiptCheck requestId={pending.requestId} saving={busy} resolve={recipient?check:undefined} notice={note&&<p role="alert">{note}</p>}/>
    {!inline&&<button type="button" className="co-link" disabled={busy} onClick={navigation.exit}>案件に戻る</button>}
  </div>
}

// A changed inspection can remove the reorder button while an earlier
// confirmation is unresolved. Keep its lookup separate from a new purchase.
// No request number is sent to a different order, even for identical goods.
function PendingNotice({viewer,sources}:Pick<Props,'viewer'|'sources'>){
  const [notice,set]=useState<{held:Held;id:string|null}|'error'|null>(null)
  const ids=JSON.stringify(sources.map(s=>s.sourceId))
  const live=useRef(false)
  useLayoutEffect(()=>{
    let current=true
    live.current=true
    async function read(){
      const held=await heldReview(viewer)
      if(!held)return null
      const matched:string[]=[]
      const visible:string[]=JSON.parse(ids)
      for(const id of visible){
        if(!current)return null
        if(await held.matches(id))matched.push(id)
      }
      return {held,id:matched.length===1?matched[0]:null}
    }
    read().then(v=>{if(current)set(v)}).catch(()=>{if(current)set('error')})
    return ()=>{current=false;live.current=false}
  },[viewer,ids])
  if(!notice)return null
  if(notice==='error')return <p role="alert">この端末で受付履歴を確認できません。再送せず、担当者にご確認ください。</p>
  const source=sources.find(s=>s.sourceId===notice.id)
  if(source?.eligible)return null
  const exit=()=>set(null)
  return <Recovery key={notice.held.pending.requestId} inline held={notice.held} viewer={viewer}
    recipient={source?.recipient} navigation={{active:()=>live.current,exit,refresh:exit}}/>
}

function orderScreen(view:Screen,code:string,recipient:ReorderPort,viewer:ClientScope,basket:Basket,
  navigation:Navigation,shape:Props['shape']){
  const {shop,line}=view
  const item=details(view,code)
  const timing=<PriceTiming shops={[shop]}/>
  const choices=[shop]
  const verifyQuote=async()=>{
    const next=await recipient.inspect()
    if(next.state!=='expired'||!sameBuyer(viewer,next.shop.scope)||next.shop.offer.price!==null||
      lineKey(next.line)!==lineKey(line)||stableStamp([item])!==stableStamp([details(next,code)]))return false
    const current=await readBasket(next.shop,[next.shop])
    return !current.pending && current.revision===basket.revision
  }
  async function check(selection:LineSelection,total:number) {
    try{
      const result=await recipient.verify(selection.quantity)
      return navigation.active()&&result.state==='ready'&&validSelection(result.line,viewer.clientId)&&
        lineKey(result.line)===lineKey(selection)&&result.totalJpy===total
    }catch{return false}
  }
  async function inspect():Promise<Decision>{
    if(view.state==='expired'){
      if(shop.offer.price!==null)throw Error('Invalid expired offer')
      return {kind:'expired',timing:<></>,open:async()=>{
        if(!await verifyQuote())throw Error('Review source changed')
        return <HistoryQuote {...item} verify={verifyQuote}/>
      }}
    }
    const price=shop.offer.price
    const row=reselect(shop,line,choices)
    if(!price||row.state!=='line')throw Error('Unconfirmed price')
    const summary=reviewCart(shop,[row],'transfer',choices)
    if(summary.state!=='summary'||summary.reason||summary.total===null)throw Error('Unconfirmed costs')
    const done=await repeatSelection(recipient.sourceId,[line],view.agreementTag)
    if(!basket.lines.length&&basket.accepted.includes(done))return {kind:'checked',timing}
    const saved=basket.lines[0]
    const same=!!saved && basket.lines.length===1 && basket.payment==='transfer'&&!!saved.stamp&&
      lineKey(saved.selection)===lineKey({...line,quantity:saved.selection.quantity})
    const kind=!saved?'ready':same?'saved':'occupied'
    return {kind,timing,gross:row.grossJpy,through:new Date(price.expiresAt).toLocaleDateString('ja-JP',
        {timeZone:'Asia/Tokyo',year:'numeric',month:'long',day:'numeric'}),
      open:async()=>{
        const latest=await readBasket(shop,choices,recipient.sourceId)
        if(latest.pending||latest.revision!==basket.revision)throw Error('Cart changed')
        if(kind==='occupied')return <Occupied basket={latest}/>
        const current=reviewCart(shop,saved?latest.lines:[row],'transfer',choices)
        if(current.state!=='summary'||current.reason||current.total===null||current.lines.length!==1||
            !await check(current.selections[0],current.total)){
          navigation.refresh()
          throw Error('Review changed')
        }
        if(!saved){
          if(latest.lines.length||latest.accepted.includes(done))throw Error('Cart changed')
          await saveBasket(shop,{...latest,revision:latest.revision+1,
            lines:[{selection:row.selection,stamp:row.stamp}],payment:'transfer'},navigation.active,recipient.sourceId)
        }
        const repeat:RepeatReview={line,check,reload:navigation.refresh,resuming:!!saved,sourceId:recipient.sourceId,
          agreementTag:view.agreementTag,
          prepareRecovery:(id,fingerprint)=>recipient.prepareRecovery(id,fingerprint)}
        return <Checkout mode="approved" viewer={viewer} shop={shop} choices={choices}
          resume repeat={repeat} draftClient={recipient} shape={shape}/>
      }}
  }
  return <HistoryReview item={item} picture={()=>shape?.(shop.offer.product)} inspect={inspect} portal={navigation}/>
}

type Target = {viewer:ClientScope;source:Source;shape:Props['shape'];exit:()=>void}
function OpenOrder({viewer,source,shape,exit}:Target) {
  const [content,show]=useState<ReactNode>(null)
  const [attempt,retry]=useState(0)
  const {recipient,code}=source
  useLayoutEffect(()=>{
    let active=true
    const refresh=()=>{if(active){show(null);retry(n=>n+1)}}
    const navigation={exit,refresh,active:()=>active}
    async function load(){
      const held=await heldReview(viewer)
      if(held)return <Recovery {...{recipient,viewer,held,navigation}}/>
      if(!active)return null
      const view=await recipient.inspect()
      if(view.state==='checked')return <Checked exit={exit}/>
      if('reason' in view)return <section className="client-hub co-shop">
        <div className="hub-section co-end"><h1>再注文の前に確認が必要です</h1>
          <p role="alert">{view.reason}</p>
          <p>元の注文とカートは変更していません。条件がそろわない場合は運営にご相談ください。</p>
          <button type="button" className="ux-primary" onClick={refresh}>最新の条件を確認</button>
          <button type="button" className="co-link" onClick={exit}>案件に戻る</button>
        </div></section>
      if(!sameBuyer(viewer,view.shop.scope)||!validSelection(view.line,viewer.clientId)||view.line.delivery.kind!=='bulk')
        throw Error('Invalid order identity')
      const basket=await readBasket(view.shop,[view.shop],recipient.sourceId)
      if(basket.pending){
        const latest=await heldReview(viewer)
        if(!latest)throw Error('Cart changed')
        return <Recovery {...{recipient,viewer,held:latest,navigation}}/>
      }
      return orderScreen(view,code,recipient,viewer,basket,navigation,shape)
    }
    load().then(node=>{if(active)show(node)}).catch(()=>{
      if(active)show(<section className="client-hub co-shop">
        <div className="hub-section co-end"><p role="alert">履歴とカートを確認できません。再送せず、最新の状態を読み直してください。</p>
          <button type="button" className="ux-primary" onClick={refresh}>読み直す</button>
          <button type="button" className="co-link" onClick={exit}>案件に戻る</button>
        </div></section>)
    })
    return ()=>{active=false}
  },[viewer,recipient,code,shape,exit,attempt])
  return content??<p role="status">注文の条件を確認中です…</p>
}

type Workspace=Omit<ComponentProps<typeof ClientPortal>,'reorder'>
type CustomerProps={workspace:Workspace;recipients:readonly ReorderPort[];shape?:Props['shape']}

// This adapter is mounted only in the opt-in portal candidate. The signed-in
// workspace owns the display metadata. A scoped port cannot name a second order.
export function CustomerOrders({workspace,recipients,shape}:CustomerProps) {
  const viewer:ClientScope={role:'client',actorId:workspace.actorId,clientId:workspace.companyId}
  const sources:Source[]=[]
  for(const recipient of recipients){
    const {sourceId}=recipient
    const matches=workspace.deals.filter(d=>d.id===sourceId)
    if(matches.length!==1)continue
    const eligible=canReorder(matches[0],workspace.dates)
    const code=matches[0].deal_code
    if(typeof code==='string'&&code.trim())sources.push({sourceId,code,recipient,eligible})
  }
  return <Orders key={JSON.stringify([viewer.role,viewer.actorId,viewer.clientId])}
    viewer={viewer} sources={sources} shape={shape}>
    {reorder=><ClientPortal {...{...workspace,reorder}}/>}
  </Orders>
}
function Orders({viewer:owner,sources,children,shape}:Props) {
  const [viewer]=useState(()=>({...owner}))
  const [opened,open]=useState<Source|null>(null)
  const previous=useRef<HTMLButtonElement|null>(null)
  const [exit]=useState(()=>()=>open(null))
  const valid=(id:string)=>sources.filter(s=>s.sourceId===id&&s.eligible)
  const active=opened&&valid(opened.sourceId).length===1&&
    sources.find(s=>s.sourceId===opened.sourceId&&s.code===opened.code&&s.recipient===opened.recipient)
  // Reinstating access later must not reopen a stale selection automatically.
  if(opened&&!active)open(null)
  useLayoutEffect(()=>{
    if(!opened&&previous.current){
      previous.current.focus({preventScroll:true})
      previous.current.scrollIntoView({block:'nearest'})
      previous.current=null
    }
  },[opened])
  const entry=(id:string)=>{
    const eligible=valid(id)
    if(!id.trim()||eligible.length!==1||viewer.role!=='client'||!viewer.clientId?.trim()||!viewer.actorId?.trim())return null
    return <button type="button" className="work-primary" onClick={e=>{
      previous.current=e.currentTarget
      open(eligible[0])
    }}><History size={16} aria-hidden/>もう一度注文する</button>
  }
  return <>
    {!active&&<PendingNotice key={JSON.stringify(sources.map(s=>[s.sourceId,s.eligible]))} viewer={viewer} sources={sources}/>}
    <div hidden={!!active} inert={!!active}>{children(entry)}</div>
    {active&&<OpenOrder source={active} viewer={viewer} shape={shape} exit={exit}/>}
  </>
}

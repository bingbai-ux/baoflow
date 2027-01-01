'use client'

import {useLayoutEffect,useRef,useState,type ReactNode,type RefObject} from 'react'
import {createPortal} from 'react-dom'
import {ArrowRight,History} from 'lucide-react'
import HistoryReview,{HistoryQuote,type Decision} from '../../components/commerce/order-history'
import {CartItem,Costs} from '../../components/commerce/cart'
import {PurchaseSteps,ReceiptCheck,ReviewActions} from '../../components/commerce/checkout'
import {Cup,number,PriceTiming} from '../../components/commerce/quantity'
import {portalCart} from './cart-store'
import {reviewPortalPurchase} from './portal-purchase'

type Result=Awaited<ReturnType<typeof reviewPortalPurchase>>
type Ready=Extract<Result,{state:'ready'}>
type Command=Parameters<typeof reviewPortalPurchase>[2]
type View=Result|{state:'occupied'|'pending'|'failed'}
type Props={dealId:string;actor:string;companyId:string;code:string;unresolved:RefObject<boolean>}

// Keep the approved full-page flow outside the case list's styles and tab
// order. Do not close while the cart is being checked or a receipt is pending.
function Page({children,exit}:{children:ReactNode;exit:()=>void}){
  const panel=useRef<HTMLDialogElement>(null)
  useLayoutEffect(()=>{
    const node=panel.current!
    node.showModal()
    return ()=>node.close()
  },[])
  return createPortal(<dialog ref={panel} aria-label="注文履歴"
    style={{margin:0,border:0,padding:0,maxWidth:'none',maxHeight:'none',width:'100%',height:'100%',color:'inherit'}}
    onCancel={e=>{
      e.preventDefault()
      if(!panel.current?.querySelector('[aria-busy="true"]'))exit()
    }}>{children}</dialog>,document.body)
}

// The server never takes an address, a price, a receipt number or the user's
// other cart. Only the already reviewed quantity can be confirmed.
function SingleCart({first,run}:{first:Ready;run:(command:Command)=>Promise<Result>}){
  const [value,set]=useState(first)
  const [review,check]=useState(false)
  const [busy,wait]=useState(false)
  const [failed,fail]=useState(false)
  const writing=useRef(false)
  const panel=useRef<HTMLElement>(null)
  const {quantity,cart,version,item}=value
  const {unitJpy,grossJpy,totals,fees,drawing,rates}=cart
  useLayoutEffect(()=>{
    panel.current?.focus({preventScroll:true})
    panel.current?.scrollIntoView({block:'start'})
  },[review])
  async function change(action:'prepare'|'accept',next=quantity){
    if(writing.current||failed||action==='accept'&&!review)return
    writing.current=true
    wait(true)
    try{
      const result=await run({action,quantity:next,version})
      if(result.state!=='ready'||action!=='prepare'||next!==result.quantity||
        next===quantity&&result.version!==version)return fail(true)
      set(result)
      check(next===quantity)
    }catch{fail(true)}
    finally{writing.current=false;wait(false)}
  }
  return <main className="client-hub co-shop" data-reorder tabIndex={-1} ref={panel}
    aria-label="再注文の確認" aria-busy={busy} inert={busy}>
    <PurchaseSteps steps={['数量','カート','注文確認']} current={review?2:1}/>
    <div className="co-heading"><h1>{review?'注文内容の確認':'カート'}</h1></div>
    <div className="co-grid co-cart">
      <div>
        {!review&&<label className="co-plan">数量変更
          <select value={quantity} disabled={busy||failed} onChange={e=>void change('prepare',Number(e.currentTarget.value))}>
            {cart.quantities.map(q=><option key={q} value={q}>{number(q)}{item.unit}</option>)}
          </select>
        </label>}
        <CartItem shop={{rates,offer:{product:{name:item.name,specification:{drawing:drawing?{version:drawing}:null}}}}}
          line={{unitJpy,grossJpy,totals,fees,plan:null,selection:{quantity,unit:item.unit,design:{revision:item.design}}}}/>
      </div>
      <aside className="hub-section">
        <Costs summary={cart.summary}/>
        <PriceTiming expiresAt={value.expiresAt}/>
        {failed?<p role="alert" className="co-warning">履歴かカートが変わりました。注文履歴に戻って読み直してください。</p>:
          review?<ReviewActions saving={busy} blocked={false} back={()=>check(false)} confirm={()=>void change('accept')}/>:
          <><p className="hub-note">この画面を閉じると今回のカートは消えます。</p>
            <button type="button" className="ux-primary" disabled={busy} onClick={()=>void change('prepare')}>
              注文内容を確認 <ArrowRight size={16}/></button></>}
      </aside>
    </div>
  </main>
}

export default function Confirmation({dealId,actor,companyId,code,unresolved}:Props){
  const [opened,open]=useState(false)
  const [view,show]=useState<View|null>(null)
  const [attempt,reload]=useState(0)
  const [looking,wait]=useState(false)
  const [missing,notice]=useState(false)
  const revision=useRef<number|null>(null)
  const turn=useRef(0)
  const scope={role:'client' as const,actorId:actor,clientId:companyId}
  function refresh(next=opened){
    turn.current++
    show(null)
    open(next)
    reload(n=>n+1)
  }
  useLayoutEffect(()=>{
    const token=++turn.current
    async function load():Promise<View>{
      if(unresolved.current)return {state:'lookup'}
      const current=await reviewPortalPurchase(dealId,actor,{action:'inspect'},companyId)
      if(current.state!=='ready'&&current.state!=='quote')return current
      const basket=await portalCart({role:'client',actorId:actor,clientId:companyId})
      if(basket.pending)return {state:'pending'}
      if(basket.occupied&&current.state==='ready')return {state:'occupied'}
      if(token===turn.current)revision.current=basket.revision
      return current
    }
    load().then(result=>{if(token===turn.current)show(result)})
      .catch(()=>{if(token===turn.current)show({state:'failed'})})
    return ()=>{turn.current=token+1}
  },[actor,companyId,dealId,attempt,unresolved])

  async function run(command:Command):Promise<Result>{
    const token=turn.current
    const cart=await portalCart(scope)
    if(token!==turn.current||cart.pending||cart.revision!==revision.current||
      (cart.occupied&&command.action!=='quote')||unresolved.current)throw Error('Cart unavailable')
    const writing=command.action==='accept'
    if(writing)unresolved.current=true
    const result=await reviewPortalPurchase(dealId,actor,command,companyId)
      .catch(():Result=>writing?{state:'lookup'}:{state:'held'})
    if(token!==turn.current)throw Error('Review closed')
    if(writing)unresolved.current=result.state==='lookup'
    if(writing||result.state==='quote'&&view?.state!=='quote')show(result)
    return result
  }
  async function receipt(){
    if(looking)return
    const token=turn.current
    wait(true)
    const result=await reviewPortalPurchase(dealId,actor,{action:'receipt'},companyId).catch(()=>null)
    if(token!==turn.current)return
    wait(false)
    if(result?.state==='review'){
      unresolved.current=false
      show(result)
    }else notice(true)
  }
  const exit=()=>refresh(false)
  function content(value:View|null){
    if(!value)return <p role="status">今回の条件を確認中です…</p>
    if(value.state==='ready'||value.state==='quote'){
      if(!opened)return <button type="button" className="work-primary" onClick={()=>refresh(true)}>
        <History size={16} aria-hidden/>もう一度注文する</button>
      const {item,quantity,version}=value
      async function inspect():Promise<Decision>{
        if(value?.state==='quote'){
          const verify=async(n:number)=>(await run({action:'quote',version,quantity:n})).state==='quote'
          return {kind:'expired',timing:<></>,open:async()=>{
            if(!await verify(quantity))throw Error('Order changed')
            return <HistoryQuote {...item} verify={verify}/>
          }}
        }
        if(value?.state!=='ready')throw Error('Unavailable')
        return {kind:'ready',gross:value.cart.grossJpy,timing:<PriceTiming expiresAt={value.expiresAt}/>,
          through:new Date(value.expiresAt).toLocaleDateString('ja-JP',{timeZone:'Asia/Tokyo',year:'numeric',month:'long',day:'numeric'}),
          open:async()=>{
            const result=await run({action:'prepare',version,quantity})
            if(result.state!=='ready'||result.totalJpy!==value.totalJpy)throw Error('Review changed')
            return <SingleCart first={result} run={run}/>
          }}
      }
      return <HistoryReview key={version} item={{...item,code}} picture={()=><Cup/>} inspect={inspect}
        portal={{exit,refresh:()=>refresh()}}/>
    }
    if(value.state==='held'&&!opened)return <p className="hub-note">現在の価格と受付を確認するまで再注文は保留です。</p>
    return <div className="client-hub co-shop">
      {value.state==='review'?<section className="hub-section co-end" role="status">
        <h1>購入確認の控え</h1><p className="co-reference">受付番号 <bdi>{value.requestId}</bdi></p>
        <p>注文・在庫の確保・決済は行っていません。</p>
      </section>:value.state==='lookup'?<div aria-busy={looking}>
        <ReceiptCheck saving={looking} resolve={receipt} notice={missing&&<p role="status">再送せず、担当者へご確認ください。</p>}/>
      </div>:<p role="alert" className="co-warning">{value.state==='occupied'?'カートに商品が残っています。元のカートからご確認ください。':
        value.state==='pending'?'前の受付結果が不明です。再送せず元の案件でご確認ください。':
        '履歴とカートを確認できません。再送せず、最新の状態を読み直してください。'}</p>}
      {opened&&<button type="button" className="co-link" disabled={looking} onClick={exit}>案件に戻る</button>}
    </div>
  }
  return opened?<Page exit={exit}>{content(view)}</Page>:content(view)
}

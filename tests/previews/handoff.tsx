import { useLayoutEffect, useRef, useState, type ComponentType } from 'react'
import type { DesignRef, ProductKey } from '../../src/lib/contracts/catalog'
import type { ClientScope } from '../../src/lib/contracts/work'
import type { CheckoutIntent } from '../../src/lib/contracts/operations'
import { DesignGuide,Navigation,type Route,type ReceiptExample } from './hq-navigation'
import Cases from './hq-cases'
import Portal from './hq-portal'
import { buyer, cupOffer } from '../fixtures/standard-cup'

type Selection = { design: DesignRef | null; ink: string; edition: number | null
  position?: Readonly<{widthMm:number;heightMm:number;downMm:number}> }
// The owner of the declaration supplies both the notification and an
// independent read. The aggregate screen neither mints nor saves either.
type Screens<Usage,Directory> = {
  makeUsage:()=>{usageFor:Directory;readUsage:()=>Usage|null}
  Materials: ComponentType<{back:()=>void}>
  Product: ComponentType<{onStandard:()=>void;onContinue: (design: DesignRef|null, info: Omit<Selection,'design'>) => void}>
  Commerce: ComponentType<
    | {mode:'quote'; viewer:ClientScope; product:ProductKey; design:DesignRef|null}
    | {mode:'approved'; viewer:ClientScope; design?:never; product?:never; visible:boolean; onReview:(intent:CheckoutIntent)=>void
      usageFor:Directory; onUsage:(value:Usage|null)=>void}>
  ReceiptCheck: ReceiptExample
  Finance: ComponentType<{usage?:Usage|null;readUsage?:()=>Usage|null;view?:'stock'|'settlement';onShop?:()=>void}>
  Overview: ComponentType<{onSettlement?:()=>void}>
  Growth: ComponentType
  Sites: ComponentType
}
type Page=Route|'quote'

// Local rehearsal only. Changing scenarios is never a promotion of artwork,
// confirmation of an agreement, or evidence of payment.
export default function Handoff<Usage,Directory>({Product, Materials, Commerce, ReceiptCheck, Finance, Overview, Growth, Sites,makeUsage}:Screens<Usage,Directory>) {
  const [{usageFor,readUsage}]=useState(makeUsage)
  const [usage,setUsage]=useState<Usage|null>(null)
  const [page,setPage]=useState<Page>('product')
  const [selection,setSelection]=useState<Selection>()
  const [opened,setOpened]=useState<Set<Page>>(()=>new Set(['product']))
  const panel=useRef<HTMLDivElement>(null)
  const previous=useRef(page)
  useLayoutEffect(()=>{
    if (page!==previous.current){
      previous.current=page
      panel.current?.focus({preventScroll:true})
      window.scrollTo(0,0)
    }
  },[page])
  const move=(next:Page)=>{
    setOpened(current=>current.has(next)?current:new Set([...current,next]))
    setPage(next)
  }
  function checkIntent(intent:CheckoutIntent) {
    if (intent.clientId!==buyer.clientId || !intent.requestId || intent.dealId!==null ||
        !intent.lines.length || intent.lines.some(l=>l.design?.rights!=='cleared' || l.design.clientId!==buyer.clientId))
      throw Error('この確認内容は演習の対象外です')
  }
  return <>
    <Navigation active={page==='quote'?'product':page} visit={move}/>
    <div className="exercise-panel" ref={panel} tabIndex={-1}>
      {page==='materials'&&<Materials back={()=>move('product')}/>}
      {page==='design'&&<DesignGuide visit={move} ReceiptCheck={ReceiptCheck}/>}
      <div hidden={page!=='product'}>
        <Product onStandard={()=>move('commerce')} onContinue={(design,info)=>{setSelection({design,...info});move('quote')}}/>
      </div>
      {page==='quote' && selection && <>
        <div className="exercise-title"><b>{selection.ink} · {selection.design?`画像 第${selection.edition}版・審査前`:'画像なし'}</b>
          {selection.position && <span>　{selection.position.widthMm.toFixed(1)} × {selection.position.heightMm.toFixed(1)} mm
            ・{selection.position.downMm===0?'中央':
              '中央から'+(selection.position.downMm<0?'上':'下')+Math.abs(selection.position.downMm).toFixed(1)+' mm'}（仮）</span>}
          <button type="button" onClick={()=>move('product')}>デザインに戻る</button></div>
        <Commerce mode="quote" viewer={buyer} product={cupOffer.product} design={selection.design}/>
      </>}
      {opened.has('commerce') && <div hidden={page!=='commerce'}>
        <div className="exercise-title"><b>審査済みの見本</b>　選択した画像は使いません。</div>
        <Commerce mode="approved" viewer={buyer} visible={page==='commerce'} onReview={checkIntent} usageFor={usageFor} onUsage={setUsage}/>
      </div>}
      {opened.has('finance') && <div hidden={page!=='finance'}>
        <div className="exercise-title"><b>承認済みの別注文 · 100個</b>　カートとは連動しません。</div>
        <Finance view="settlement"/>
      </div>}
      {page==='stock'&&<Finance view="stock" usage={usage} readUsage={readUsage} onShop={()=>move('commerce')}/>}
      {/* Keep the current reply and any unresolved discrepancies in this tab only. */}
      {opened.has('overview') && <div hidden={page!=='overview'}><Overview onSettlement={()=>move('finance')}/></div>}
      {opened.has('cases') && <div hidden={page!=='cases'}><Cases/></div>}
      {page==='portal'&&<Portal onShop={()=>move('commerce')}/>}
      {opened.has('growth') && <div hidden={page!=='growth'}><Growth/></div>}
      {opened.has('sites') && <div hidden={page!=='sites'}><Sites/></div>}
    </div>
  </>
}

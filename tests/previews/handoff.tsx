import { useLayoutEffect, useRef, useState, type ComponentType } from 'react'
import type { DesignRef } from '../../src/lib/contracts/catalog'
import type { CheckoutIntent } from '../../src/lib/contracts/operations'
import { buyer } from '../fixtures/standard-cup'

type Selection = { design: DesignRef | null; ink: string; edition: number | null
  position?: Readonly<{widthMm:number;heightMm:number;downMm:number}> }
// The owner of the declaration supplies both the notification and an
// independent read. The aggregate screen neither mints nor saves either.
type Screens<Usage,Directory> = {
  makeUsage:()=>{usageFor:Directory;readUsage:()=>Usage|null}
  Product: ComponentType<{onContinue: (design: DesignRef|null, info: Omit<Selection,'design'>) => void}>
  Commerce: ComponentType<{design?:DesignRef|null; onReview?:(intent:CheckoutIntent)=>void
    usageFor?:Directory;onUsage?:(value:Usage|null)=>void}>
  Finance: ComponentType<{usage?:Usage|null;readUsage?:()=>Usage|null}>
  Growth: ComponentType
  Sites: ComponentType
}
const links = { product:'商品・入稿', commerce:'購入', finance:'入金', growth:'営業', sites:'法人' }
type Page = keyof typeof links | 'quote'

const style = `
  .exercise-nav{background:white;border-bottom:var(--rule)}
  .exercise-nav>div,.exercise-brand,.exercise-nav nav{display:flex;align-items:center}
  .exercise-nav>div{max-width:1160px;margin:auto;gap:24px;flex-wrap:wrap;padding:0 16px}
  .exercise-brand{font-weight:650;font-size:15px;gap:8px}
  .exercise-nav nav{gap:12px}
  .exercise-nav button{font-weight:600;font-size:14px;min-height:44px;padding:0 6px;background:transparent;
    color:var(--muted);border:0;border-bottom:3px solid transparent}
  .exercise-nav button[aria-current]{color:var(--accent);border-color:currentColor}
  .exercise-nav button:focus-visible{outline:2px solid var(--accent);outline-offset:-3px}
  .exercise-nav p{font-size:13px;margin-left:auto;color:var(--muted)}
  .exercise-title{font-size:13px;text-align:center;background:white;padding:8px 12px;color:var(--muted);border-bottom:var(--rule)}
  .exercise-title b{color:var(--ink)}.exercise-panel:focus{outline:none}
  @media(max-width:710px){.exercise-nav>div{gap:12px;padding:0 10px}
    .exercise-nav p{font-size:12px}.exercise-nav nav{gap:6px}.exercise-nav button{padding:0 4px;font-size:13px}}
  @media(max-width:590px){.exercise-brand strong{position:absolute;clip-path:inset(50%);width:1px;height:1px}
    .exercise-nav>div{gap:6px}.exercise-nav nav{flex:auto;justify-content:space-evenly}
    .exercise-nav p{font-size:11px;white-space:nowrap;text-align:center}
    .exercise-nav p span{display:block}.exercise-nav button{padding:0 3px}}
  @media(max-width:410px){.exercise-nav>div{gap:4px;padding-inline:6px}.exercise-nav nav{gap:1px}
    .exercise-nav button{font-size:12px;min-width:38px;padding:0 2px}.exercise-nav .login-mark{width:18px;height:18px}
    .exercise-nav p{font-size:10px}.exercise-title{font-size:12px;text-wrap:pretty}}
  @media(max-width:340px){.exercise-brand{display:none}.exercise-nav button{min-width:39px}}
`

// Local rehearsal only. Changing scenarios is never a promotion of artwork,
// confirmation of an agreement, or evidence of payment.
export default function Handoff<Usage,Directory>({Product, Commerce, Finance, Growth, Sites,makeUsage}:Screens<Usage,Directory>) {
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
    <style>{style}</style>
    <header className="exercise-nav">
      <div>
        <div className="exercise-brand"><span className="login-mark" aria-hidden>B</span><strong>BAO Connect</strong></div>
        <nav aria-label="演習の画面">{(Object.keys(links) as (keyof typeof links)[]).map(item=>
        <button key={item} type="button" aria-current={(page==='quote'?'product':page)===item?'page':undefined}
          onClick={()=>move(item)}>{links[item]}</button>)}
        </nav>
        <p>模擬データ <span>外部送信なし</span></p>
      </div>
    </header>
    <div className="exercise-panel" ref={panel} tabIndex={-1}>
      <div hidden={page!=='product'}>
        <Product onContinue={(design,info)=>{setSelection({design,...info});move('quote')}}/>
      </div>
      {page==='quote' && selection && <>
        <div className="exercise-title"><b>{selection.ink} · {selection.design?`画像 第${selection.edition}版・審査前`:'画像なし'}</b>
          {selection.position && <span>　{selection.position.widthMm.toFixed(1)} × {selection.position.heightMm.toFixed(1)} mm
            ・上から{selection.position.downMm.toFixed(1)} mm（仮）</span>}
          {'　'}「商品・入稿」で選び直せます。</div>
        <Commerce design={selection.design} onReview={()=>{throw Error('未審査の画像は見積のみ')}}/>
      </>}
      {opened.has('commerce') && <div hidden={page!=='commerce'}>
        <div className="exercise-title"><b>審査済みの見本 D1</b>　選択した画像は使いません。</div>
        <Commerce onReview={checkIntent} usageFor={usageFor} onUsage={setUsage}/>
      </div>}
      {opened.has('finance') && <div hidden={page!=='finance'}>
        <div className="exercise-title"><b>承認済みの別注文 · 100個</b>　カートとは連動しません。</div>
        <Finance usage={usage} readUsage={readUsage}/>
      </div>}
      {opened.has('growth') && <div hidden={page!=='growth'}><Growth/></div>}
      {opened.has('sites') && <div hidden={page!=='sites'}><Sites/></div>}
    </div>
  </>
}

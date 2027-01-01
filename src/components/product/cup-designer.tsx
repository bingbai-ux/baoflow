'use client'

import { Fragment, useCallback, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ArrowRight, Check, ChevronRight, FileImage, ImagePlus, PackageOpen } from 'lucide-react'
import { WorkDialog } from '@/components/ui/work-dialog'
import type { CatalogOffer, DesignRef } from '@/lib/contracts/catalog'
import type { ClientScope } from '@/lib/contracts/work'
import { artworkId } from '@/lib/process/artwork'
import { validQuantity } from '@/lib/process/offer-format'
import type { ReadCupQuote } from '@/lib/product/catalog-adoption'
import { inspectCup, inspectQuoteCup, type CupDetail } from '@/lib/product/catalog'
import { designForQuote as sampleQuote, inks, localProof, revise as sampleRevise, quoteArtwork, type Colour, type Draft } from '@/lib/product/artwork'
import { cupChecklist, type ReadCupReview } from '@/lib/product/revision'
import type { PrintMask } from '@/lib/product/geometry'
import { artworkLayout, centred, wrapArtwork, type Artwork, type Placement } from '@/lib/product/placement'
import { CupPreview, CupReference } from './cup-preview'
import './cup-designer.css'

type Item=ReturnType<typeof inspectCup>
const status=(item:Item)=>item.product.basis.kind==='approved'?'見積専用・製造不可':'合成見本・製造不可'
type Proof={draft:Draft;print:PrintMask;art:Artwork;placement:Placement;layout:ReturnType<typeof artworkLayout>}
// Display only. A selected ink is never evidence of a reviewed design.
export type QuotePreview=Readonly<{ink:string; edition:number|null; position?:Readonly<{widthMm:number;heightMm:number;downMm:number}>}>
export type Next=(design:DesignRef|null,preview:QuotePreview)=>void

function Details({item,checks,close}:{item:Item;checks:ReturnType<typeof cupChecklist>;close:()=>void}) {
  const {product,dimensions,carton,cubicMetres}=item
  const {fields,drawing}=product.specification
  return <WorkDialog title="素材・梱包の詳細" close={close}>
    <div className="cup-facts">
      <p>{status(item)}</p>
      <h3>本体<span>{product.basis.reference}</span></h3>
      <dl>
        <dt>品番</dt><dd>{product.sku}</dd>
        <dt>口径 / 底径 / 高さ</dt><dd>{dimensions.rim} / {dimensions.base} / {dimensions.height} mm</dd>
        <dt>素材</dt><dd>{product.material}・{fields.coating}（{item.materialRevision}）</dd>
        <dt>紙厚 / 坪量</dt><dd>{dimensions.thickness} mm / {fields.basisWeight} g/m²</dd>
        <dt>対応ふた</dt><dd>{fields.lid}</dd>
        <dt>食品接触</dt><dd>{fields.foodContact}（適合性は未確認）</dd>
        <dt>印刷</dt><dd>{drawing?.position}・{fields.printing}</dd>
      </dl>
      <h3>1箱の梱包<span>{carton?.basis.reference}</span></h3>
      {carton?<dl>
        <dt>入数</dt><dd>{carton.unitsPerCarton} {carton.unit}</dd>
        <dt>外寸</dt><dd>{carton.outerMm.length} × {carton.outerMm.width} × {carton.outerMm.height} mm</dd>
        <dt>総重量</dt><dd>{carton.grossGrams.toLocaleString('ja-JP')} g</dd>
        <dt>容積</dt><dd>{cubicMetres} m³</dd>
      </dl>:<p>梱包の版が未確認です。見積での確認が必要です。</p>}
      <small>{product.basis.kind==='approved'?
        `口縁の巻き半径 ${dimensions.rollRadius} mm、底上げ ${dimensions.floorInset} mm。実物の色・質感は未確認です。`:
        `本体と梱包は未実測です。口縁の巻き半径 ${dimensions.rollRadius} mm と底上げ ${dimensions.floorInset} mm は立体表示のための仮寸法です。`}</small>
      <details className="cup-records">
        <summary>製造前の確認<span>未確認 {checks.filter(c=>!c.verified).length} / {checks.length}</span></summary>
        <dl aria-label="製造前の確認項目">{checks.map(c=><Fragment key={c.label}>
          <dt>{c.label}</dt><dd>{c.verified?'確認済み':'未確認'}</dd>
        </Fragment>)}</dl>
        <small>見積はこのまま進めます。正式な図面と素材、梱包を担当者が確認し、印刷前に顧客と工場で校正します。</small>
      </details>
    </div>
  </WorkDialog>
}

// Images are decoded on a separate, small surface. A failed 3D render does
// not by itself mean that a customer can no longer select an image.
function imageSurfaceAvailable() {
  try {
    return typeof createImageBitmap==='function'&&!!document.createElement('canvas').getContext('2d',{willReadFrequently:true})
  } catch { return false }
}

type Actions={mark:HTMLImageElement|null;onContinue?:Next;onStandard?:()=>void;review?:ReadCupReview;quoteEdition?:string;readQuote?:ReadCupQuote}
function Studio({item,scope,mark,onContinue,review,onStandard,quoteEdition,readQuote}:{item:Item;scope:ClientScope}&Actions) {
  const [ink,setInk]=useState<Colour>('indigo')
  const [proof,setProof]=useState<Proof|null>(null)
  const [busy,setBusy]=useState(false)
  const [error,setError]=useState('')
  const [positionError,setPositionError]=useState('')
  const [referenceOnly,setReferenceOnly]=useState(false)
  const [noImages,setNoImages]=useState(false)
  const [details,setDetails]=useState(false)
  const [ready,setReady]=useState(false)
  const [restore,setRestore]=useState<Proof|null>(null)
  const input=useRef<HTMLInputElement>(null)
  const summary=useRef<HTMLHeadingElement>(null)
  const serial=useRef(0),latest=useRef('')
  const radioGroup=useId(),help=useId()
  const {product,dimensions,carton}=item
  const {revise,designForQuote}=product.basis.kind==='approved'?quoteArtwork:{revise:sampleRevise,designForQuote:sampleQuote}
  const unavailable=useCallback(()=>{
    setReferenceOnly(true)
    if (!imageSurfaceAvailable()) setNoImages(true)
  },[])
  const [units,setUnits]=useState('')
  const [estimate,setEstimate]=useState<Extract<Awaited<ReturnType<ReadCupQuote>>,{state:'draft'}>|null>(null)
  const [quoteError,setQuoteError]=useState('')
  const requested=/^[0-9]+$/.test(units)?Number(units):null
  const approved=product.basis.kind==='approved'
  useLayoutEffect(()=>{if(ready) summary.current?.focus()},[ready,estimate])

  async function checkQuote() {
    if(!approved||!quoteEdition||!readQuote||!carton||!validQuantity(requested)||busy||estimate)return
    const ticket=++serial.current
    setBusy(true)
    setQuoteError('')
    try {
      const {sku,specRevision,unit}=product
      const result=await readQuote({sku,specRevision,edition:quoteEdition,quantity:requested})
      if(ticket!==serial.current)return
      if(result.state!=='draft'||result.sku!==sku||result.specRevision!==specRevision||
        result.edition!==quoteEdition||result.quantity!==requested||result.unit!==unit||
        result.cartons!==Math.floor((requested-1)/carton.unitsPerCarton)+1||
        result.partial!==(requested%carton.unitsPerCarton!==0)||
        result.purchase!==false||result.manufacture!==false||result.publish!==false) {
        setQuoteError('規格や閲覧権限を確認できません。商品を開き直してください。')
        return
      }
      setEstimate(result)
    } catch {
      if(ticket===serial.current)setQuoteError('数量を確認できませんでした。接続を確認してもう一度お試しください。')
    } finally {
      if(ticket===serial.current)setBusy(false)
    }
  }

  function replace(next:Proof|null) {
    latest.current=next?.draft.ref.revision??''
    setProof(next)
    setError('')
    setPositionError('')
  }
  function clear() {
    serial.current++
    setBusy(false)
    setRestore(null)
    replace(null)
  }
  function changeInk(colour:Colour) {
    if (busy||colour===ink) return
    if (proof) replace({...proof,draft:revise(scope,product,colour,proof.draft)})
    setInk(colour)
  }
  function place(placement:Placement) {
    if (busy||!proof) return
    try {
      const layout=artworkLayout(dimensions,proof.art,placement)
      const print=wrapArtwork(dimensions,proof.art,placement)
      replace({...proof,print,layout,placement,draft:revise(scope,product,ink,proof.draft)})
    } catch (e) {
      setPositionError(e instanceof Error?e.message:'画像の配置を確認してください。')
    }
  }
  async function select(file:File) {
    if (noImages) return
    const ticket=++serial.current
    const previous=proof??restore
    setRestore(previous)
    replace(null)
    setBusy(true)
    try {
      const art=await localProof(file)
      if (ticket!==serial.current) return
      const placement=centred
      const layout=artworkLayout(dimensions,art,placement)
      const print=wrapArtwork(dimensions,art,placement)
      replace({art,print,layout,placement,draft:revise(scope,product,ink,previous?.draft)})
      setRestore(null)
    } catch (e) {
      if (ticket!==serial.current) return
      if (!imageSurfaceAvailable()) {
        setNoImages(true)
        setError(previous?'画像を読み込めません。直前の画像に戻すか、選択を取り消してください。':'画像を読み込めません。選択を取り消してください。')
      } else setError(e instanceof Error&&e.name==='Error'?e.message:'画像を読み込めません。選び直してください。')
    } finally {
      if (ticket===serial.current) setBusy(false)
    }
  }
  function next() {
    if (busy||error||positionError||ready) return
    let design:DesignRef|null=null
    if (proof) {
      try {design=designForQuote(scope,product,ink,proof.draft,latest.current)}
      catch {setError('画像の版と使用権を確認し、選び直してください。');return}
    }
    if (onContinue) {
      const position=proof?{widthMm:proof.layout.widthMm,heightMm:proof.layout.heightMm,downMm:proof.placement.downMm}:undefined
      try { onContinue(design,{ink:inks[ink].label,edition:proof?.draft.edition??null,position}) }
      catch {
        setError('見積条件を引き継げませんでした。選択した内容を確認してください。')
      }
      // The parent already owns the quote step. Return to this editor in one action.
      return
    }
    setReady(true)
  }
  let fileHint=referenceOnly?'PNG・JPEG、4MBまで。端末内でのみ処理します。':'PNG・JPEG、4MBまで。端末内のみで表示。'
  if (proof) fileHint=referenceOnly?'画像は選択済みです。参考図に印刷内容は表示されません。':`白は印刷しません。見積は${inks[ink].label}の単色です。`
  if (noImages) fileHint=proof?'画像処理を利用できません。選択中の画像は保持しています。':'画像処理を利用できません。'
  return <section className="cup-page" aria-label="紙カップのカスタマイズ">
    <header className="cup-title">
      <h1>{product.name}</h1>
      <span>{status(item)}</span>
    </header>
    <div className="cup-layout">
      {referenceOnly?<CupReference dimensions={dimensions}/>:
        <CupPreview blank={approved} mark={mark} dimensions={dimensions} ink={ink} print={proof?.print??null} unavailable={unavailable}/>}
      <div className="cup-config">
        <div className="cup-stock">
          <h2>標準仕様 <span>{product.specification.drawing?.version}</span></h2>
          <p>口径 {dimensions.rim} · 底径 {dimensions.base} · 高さ {dimensions.height} mm</p>
          <button type="button" onClick={()=>setDetails(true)}>
            <PackageOpen size={17} aria-hidden/>{carton?`1箱 ${carton.unitsPerCarton}${carton.unit}`:'梱包未確認'}<span>素材・梱包の詳細</span><ChevronRight size={16} aria-hidden/>
          </button>
        </div>
        {ready&&approved?<div className="cup-result" aria-busy={busy}>
          <h2 ref={summary} tabIndex={-1}>{estimate?'見積依頼の下書き':'見積の数量'}</h2>
          <p>{inks[ink].label} · {proof?`画像 第${proof.draft.edition}版 · 権利審査前`:'画像なし'}</p>
          {proof&&<p>{proof.layout.widthMm.toFixed(1)} × {proof.layout.heightMm.toFixed(1)} mm · {proof.placement.downMm===0?'中央':
            '中央から'+(proof.placement.downMm<0?'上':'下')+Math.abs(proof.placement.downMm)+' mm'}（目安）</p>}
          {estimate?<><p><b>{estimate.quantity.toLocaleString('ja-JP')}{estimate.unit}</b> · {estimate.cartons.toLocaleString('ja-JP')}箱分</p>
            {estimate.partial&&<p>端数の梱包は要確認です。希望数量はそのままです。</p>}
            <p>金額は要見積です。画像も依頼も送信していません。</p>
            <button className="work-primary" type="button" onClick={()=>setEstimate(null)}>条件を見直す</button></>:
          readQuote&&quoteEdition?<form onSubmit={event=>{event.preventDefault();void checkQuote()}}>
            <label>希望数量（{product.unit}）
              <input type="text" inputMode="numeric" autoComplete="off" value={units} disabled={busy}
                onChange={event=>{setUnits(event.currentTarget.value);setQuoteError('')}}/>
            </label>
            {units&&!validQuantity(requested)&&<p role="alert">数量は1以上の半角整数で入力してください。</p>}
            {quoteError&&<p role="alert">{quoteError}</p>}
            <button className="work-primary" type="submit" disabled={busy||!validQuantity(requested)}>
              {busy?'規格と数量を確認中…':'見積条件を確認'}</button>
          </form>:<p role="alert">見積の確認先が未接続です。画像も依頼も送信していません。</p>}
          <button className="cup-edit" type="button" onClick={()=>{
            serial.current++
            setBusy(false);setQuoteError('');setEstimate(null);setReady(false)
          }}>デザインに戻る</button>
        </div>:ready?<div className="cup-result">
          <h2 ref={summary} tabIndex={-1}>見積の準備ができました</h2>
          <p>{proof?`${inks[ink].label}・画像 第${proof.draft.edition}版・権利審査前`:`${inks[ink].label}・画像なし・単色印刷`}</p>
          <p>見積のみ。画像の送信や発注は行っていません。</p>
          <button className="work-primary" type="button" onClick={()=>setReady(false)}>デザインに戻る</button>
        </div>:<>
          <fieldset disabled={busy}>
            <legend>印刷色を選ぶ <span>単色</span></legend>
            <div className="cup-inks">
              {(Object.keys(inks) as Colour[]).map(colour=><label key={colour}>
                <input type="radio" name={radioGroup} checked={ink===colour} value={colour} onChange={()=>changeInk(colour)}/>
                <span style={{background:`rgb(${inks[colour].rgb.join(',')})`}}>{colour===ink&&<Check size={17} aria-hidden/>}</span>
                {inks[colour].label}
              </label>)}
            </div>
          </fieldset>
          <div className="cup-file" aria-busy={busy}>
            <h2>デザイン画像 <span>任意</span></h2>
            <input type="file" ref={input} hidden disabled={noImages} accept="image/png,image/jpeg" aria-label="デザイン画像"
              onChange={e=>{
                const file=e.currentTarget.files?.[0]
                e.currentTarget.value=''
                if (file) void select(file)
              }}/>
            <button type="button" className="cup-choose" aria-describedby={help} disabled={busy||noImages} onClick={()=>input.current?.click()}>
              {proof?<FileImage size={19} aria-hidden/>:<ImagePlus size={19} aria-hidden/>}
              {busy?'読み込み中…':proof?`画像を選び直す（第${proof.draft.edition}版）`:'画像を選ぶ'}
            </button>
            <p id={help}>{fileHint}</p>
            {error&&<p role="alert">{error}</p>}
            {proof&&<details className="cup-adjust">
              <summary>大きさ・位置 <span>{proof.layout.widthMm.toFixed(1)} × {proof.layout.heightMm.toFixed(1)} mm</span></summary>
              <label>大きさ
                <input type="range" min="60" max="120" step="5" value={proof.placement.scale}
                  onChange={e=>place({...proof.placement,scale:e.currentTarget.valueAsNumber})}/>
                <span>{proof.placement.scale}%</span>
              </label>
              <label>上下
                <input type="range" min="-12" max="12" step="1" value={proof.placement.downMm}
                  onChange={e=>place({...proof.placement,downMm:e.currentTarget.valueAsNumber})}/>
                <span>{proof.placement.downMm===0?'中央':(proof.placement.downMm>0?'下':'上')+Math.abs(proof.placement.downMm)+' mm'}</span>
              </label>
              <p>元画像で約{proof.layout.ppi} ppi。{product.basis.kind==='synthetic'&&'仮寸法のため、'}印刷範囲と画質は見積時に確認します。</p>
              <button type="button" onClick={()=>place(centred)}>初期位置に戻す</button>
            </details>}
            {positionError&&<p role="alert">{positionError}</p>}
            {proof&&<label className="cup-rights">
              <input type="checkbox" checked={proof.draft.declared} onChange={e=>{
                setProof({...proof,draft:{...proof.draft,declared:e.target.checked}})
              }}/>この画像を使用する権利があります
            </label>}
            {(proof||busy||error)&&<div className="cup-actions">
              {restore&&error&&<button type="button" onClick={()=>{
                replace({...restore,draft:revise(scope,product,ink,restore.draft)})
                setRestore(null)
              }}>直前の画像に戻す</button>}
              <button type="button" onClick={clear}>選択を取り消す</button>
            </div>}
          </div>
          <div className="cup-next">
            <button className="work-primary" type="button" disabled={busy||!!error||!!positionError||!!proof&&!proof.draft.declared} onClick={next}>
              {proof?'このデザインで見積へ':'画像なしで見積へ'}<ArrowRight size={17} aria-hidden/>
            </button>
            <p role="status">{busy?'画像を確認しています。':error?(noImages?'画像の選択を取り消すと見積へ進めます。':'画像を選び直すか、選択を取り消してください。'):positionError?'位置を調整してください。':proof?
              (proof.draft.declared?'権利審査前のため、見積のみ可能です。':'画像の使用権を確認してください。'):referenceOnly?'参考図の寸法で見積を確認します。':approved?'選んだ色で単色印刷の見積を確認します。':'サンプル柄は見積に含まれません。'}</p>
            {onStandard&&<button type="button" className="cup-standard" disabled={busy}
              onClick={()=>onStandard()}>別の審査済み見本で数量を選ぶ<ChevronRight size={16} aria-hidden/></button>}
          </div>
        </>}
      </div>
    </div>
    {details&&<Details item={item} checks={cupChecklist(item,scope.clientId,proof?.draft.ref??null,review)} close={()=>setDetails(false)}/>}
  </section>
}

export function CupDesigner({scope,offer,detail,mark,onContinue,review,onStandard,quoteOnly,quoteEdition,readQuote}:{
  scope:ClientScope;offer:CatalogOffer;detail:CupDetail;quoteOnly?:true
}&Actions) {
  const item=useMemo(()=>{
    try {return quoteOnly===true?inspectQuoteCup(offer,detail):inspectCup(offer,detail)} catch {return null}
  },[offer,detail,quoteOnly])
  if (!item||scope.role!=='client'||!artworkId.test(scope.actorId)||!artworkId.test(scope.clientId)||
      !artworkId.test(item.product.specRevision)||offer.price&&offer.price.clientId!==scope.clientId)
    return <p role="alert" className="cup-stop">この商品の規格・寸法・閲覧権限を確認できません。商品を選び直してください。</p>
  const identity=[scope.actorId,scope.clientId,item.product.basis.kind,item.product.sku,item.product.specRevision,
    item.carton?.packingRevision,item.materialRevision,detail.basis.reference,item.dimensions,item.product.specification.drawing]
  if(quoteOnly)return <Studio key={JSON.stringify([...identity,quoteEdition])} item={item} scope={scope} mark={null} quoteEdition={quoteEdition} readQuote={readQuote}/>
  return <Studio key={JSON.stringify(identity)} item={item} scope={scope} mark={mark} onContinue={onContinue} onStandard={onStandard} review={review}/>
}

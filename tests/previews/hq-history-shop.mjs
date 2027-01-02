// Browser half of the single-order exercise. The server-side review ran at build
// time, never in this page. Only the sample line and the comparison date cross.
import {createElement} from 'react'
import {Checkout} from '../../src/components/commerce/checkout'
import {PriceTiming} from '../../src/components/commerce/quantity'
import {lineKey,reselect,reviewCart,selectionKey} from '../../src/lib/commerce/checkout'
import {checkoutEntry} from '../../src/lib/commerce/entry'
import {readBasket,saveBasket} from '../../src/lib/commerce/cart-store'
import {requestNumber,reviewFingerprint,validSelection} from '../../src/lib/commerce/draft'
import {sampleShop,sampleChoices} from '../fixtures/commerce'
import {buyer,order100} from '../fixtures/standard-cup'
import {blankShape} from './product'
import HistoryReview,{HistoryQuote} from '../../src/components/commerce/order-history'

const checked=ok=>{if(!ok)throw Error('注文履歴と現在の条件が一致しません')}

export function makeHistory({line,expiredAt}){
  const {offer,nowMs}=sampleShop
  const {product,price,packing}=offer
  const shape=blankShape()
  const receiptIds=new Set()
  function terms(expired){
    checked(typeof expired==='boolean' && Date.parse(expiredAt)===nowMs && Date.parse(price?.expiresAt)>nowMs)
    checked(validSelection(line,buyer.clientId) && line.design?.revision==='D1' && line.quantity===100 &&
      line.design.rights==='cleared' && line.delivery.kind==='bulk' && line.delivery.addressId===sampleShop.addressId)
    const choices=expired ? sampleChoices.map(s=>s.offer.price?.priceRevision===price.priceRevision
      ? {...s,offer:{...s.offer,price:{...s.offer.price,expiresAt:expiredAt}}} : s) : sampleChoices
    const active=checkoutEntry({mode:'approved',viewer:buyer,shop:choices[0],choices})
    checked(active)
    const {shop}=active
    const current=reselect(shop,line,choices)
    if(expired){
      checked(current.state==='quote' && current.reason.includes('有効な価格'))
      return {shop,choices,current}
    }
    checked(current.state==='line' && lineKey(current.selection)===lineKey(line))
    const summary=reviewCart(shop,[current],'transfer',choices)
    checked(summary.state==='summary' && !summary.reason && summary.total===order100.invoice.total_jpy &&
      summary.goods===current.grossJpy && current.totals.cartons===1)
    return {shop,choices,current}
  }

  // Exercise only. An observed confirmation is not a submitted or stored order.
  function observe(intent){
    checked(requestNumber(intent.requestId) && intent.dealId===null && intent.clientId===buyer.clientId &&
      ![order100.agreementId,order100.dealId].includes(intent.requestId) && !receiptIds.has(intent.requestId))
    const selected=intent.lines.map(item=>reselect(sampleShop,item,sampleChoices))
    checked(selected.length && selected.every(s=>s.state==='line'))
    receiptIds.add(intent.requestId)
  }

  async function inspect(expired){
    const {shop,choices,current}=terms(expired)
    const timing=createElement(PriceTiming,{shops:[shop]})
    if(expired)return {kind:'expired',timing,open:async()=>{
      const latest=terms(true)
      const quote=checkoutEntry({mode:'quote',viewer:buyer,shop:latest.shop,product,design:line.design})
      checked(quote && quote.shop.financing===null && quote.shop.design?.rights==='pending' &&
        quote.shop.design.revision===line.design.revision)
      return createElement(HistoryQuote,{name:product.name,design:quote.shop.design.revision,
        quantity:line.quantity,unit:line.unit})
    }}

    const basket=await readBasket(shop,choices)
    if(basket.pending)return {kind:'pending',requestId:basket.pending.requestId,timing}
    const occupied=basket.lines.length>0
    const done=await reviewFingerprint({stamp:selectionKey([line])})
    if(!occupied && basket.accepted.includes(done))return {kind:'checked',timing}
    const same=occupied && basket.lines.length===1 && basket.lines[0].stamp===current.stamp &&
      lineKey(basket.lines[0].selection)===lineKey(line)
    return {
      kind:occupied ? (same?'saved':'occupied') : 'ready',timing,gross:current.grossJpy,
      through:new Date(price.expiresAt).toLocaleDateString('ja-JP',
        {timeZone:'Asia/Tokyo',year:'numeric',month:'long',day:'numeric'}),
      open:async()=>{
        const fresh=terms(false)
        const latest=await readBasket(fresh.shop,fresh.choices)
        checked(!latest.pending && latest.revision===basket.revision && current.stamp===fresh.current.stamp)
        if(!occupied){
          checked(!latest.lines.length && !latest.accepted.includes(done))
          const {selection,stamp}=fresh.current
          // Use the regular revision-checked write. A concurrent cart wins, never merge or replace it.
          await saveBasket(fresh.shop,{...latest,revision:latest.revision+1,lines:[{selection,stamp}],payment:'transfer'})
        }
        return createElement(Checkout,{mode:'approved',viewer:buyer,shop:fresh.shop,choices:fresh.choices,
          resume:true,onReview:observe,shape})
      },
    }
  }

  return {
    item:{name:product.name,code:order100.dealId.slice(-3),quantity:line.quantity,unit:line.unit,
      design:line.design.revision,cartons:line.quantity/packing.unitsPerCarton,
      rim:product.specification.fields.rim,height:product.specification.fields.height,
      print:product.specification.fields.printing,coating:product.specification.fields.coating},
    picture:()=>shape(product),inspect,HistoryReview,
  }
}

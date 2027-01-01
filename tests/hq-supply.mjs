// Called only after verifyOrderStock has checked the isolated project and
// all four logins. The PO, inspections, receipts, movements and reservations
// are read again by #19 with the caller's ordinary authenticated client.
import {isDeepStrictEqual as same} from 'node:util'
import {paperCup} from './fixtures/standard-cup.ts'

/** @returns {asserts ok} */
function check(ok,stage){
  if(!ok)throw Error('HQ purchase supply: '+stage)
}

export function verifyPurchaseSupply({staff,colleague,foreign,ref,orderId,order,other,
  salesId,buyerId,from,through,cutoff,readAtClose}){
  const {dealId,clientId}=ref
  check(other && other!==clientId && orderId!==dealId && order.quantity===100 && order.quantity_unit==='個' &&
    order.variant_id && order.spec_revision && order.agreement_revision && order.specification?.template==='cup' &&
    order.specification.fields.capacity===350 && order.specification.fields.packing==='20個箱入り' &&
    order.pcs_per_carton===20 && order.gross_weight_kg===10 &&
    [order.carton_width_cm,order.carton_height_cm,order.carton_depth_cm].every(cm=>cm===30),'frozen split cup order')
  /** @type {typeof import('../src/lib/finance/supply-records.ts').readPurchaseSupply} */
  const supply=readAtClose(cutoff)
  // Synthetic independent catalog adoption for the 20-unit exercise only.
  // No approval, grant, linkage, count, POS or plan is written to the DB.
  const specRevision=order.spec_revision,packingRevision='exercise-20'
  const product={...paperCup,specRevision,specification:order.specification,
    basis:{kind:/** @type {const} */('approved'),reference:'exercise-cup'}}
  const packing={sku:product.sku,specRevision,packingRevision,unit:product.unit,unitsPerCarton:20,
    outerMm:{length:300,width:300,height:300},grossGrams:10000,
    basis:{kind:/** @type {const} */('approved'),reference:'exercise-carton'}}
  const variantId=order.variant_id,agreementRevision=order.agreement_revision
  return async (version,link)=>{
    const pending='shipmentId' in link
    const counted=pending?20:30,used=pending?0:8
    check(version.client===clientId && version.deal===dealId && version.unit===product.unit &&
      version.quantity===counted,'expected client and inventory stage')
    // Freeze the independent lookup key before #19 starts its two reads.
    const purchase={...ref,salesId,orderId,agreementRevision,variantId,specRevision,
      itemId:version.id,updatedAt:version.updatedAt,unit:product.unit,asOf:cutoff,from}
    const holding={clientId,itemId:version.id,locationId:'exercise-warehouse',
      sku:product.sku,specRevision,packingRevision,unit:product.unit}
    const invalidated=new AbortController().signal
    const source=record=>async()=>({purchase,invalidated,record})
    const consentId='exercise-grant',evidenceId='exercise-use',pos='exercise-pos'
    const signal=/** @type {const} */({...holding,from,through,source:'pos',scope:'stock-item',quantity:used,
      consentId,consentRevision:1,revision:1,evidenceId,ids:[pos],recordedAt:cutoff+'T00:01:00Z'})
    const usage=source({signal,history:[{...holding,from,through,source:'pos',quantity:used,consentId,evidenceId:pos}]})
    let reads=0
    /** @type {import('../src/lib/finance/supply-records.ts').PurchaseSupplyRecords} */
    const records={
      permission:source({stopped:false,buyer:{clientId,actorId:buyerId,role:'client'},
        authority:{...holding,salesId,actorId:buyerId,scope:signal.scope,active:true,allSitesPool:false,
          consentId,consentRevision:1,evidenceId,purpose:'replenishment',record:signal,
          fromMs:Date.parse(from),untilMs:Date.parse(cutoff)+86400000}}),
      catalog:source({master:{product,packing},offer:{product,packing,price:null},
        adopted:{...holding,orderId,variantId,productReference:product.basis.reference,
          packingReference:packing.basis.reference}}),
      warehouse:source({count:{...holding,verified:true,evidenceId:'exercise-count',quantity:counted,
        asOf:cutoff,updatedAt:version.updatedAt},links:pending?[]:[link]}),
      // Only confidence is supplied here. The arrival date, quantity and
      // posting status must come from the selected PO's own shipment.
      receiving:source({ordersVerified:true,
        confirmations:pending?[{...holding,...link,orderId,confidence:'tentative'}]:[]}),
      planning:source({...holding,asOf:cutoff,consentActive:true,consentId,revision:1,safetyUnits:4,
        minimumUnits:100,multiple:20,warningDays:7,coverDays:2,
        leadDays:{approval:0,artwork:0,production:3,inspection:0,freight:4,customs:1,local:1,buffer:0}}),
      usage:async()=>{reads++;return usage()},
    }
    const result=await supply(staff,dealId,orderId,from,records)
    check(result.state==='read','assigned salesperson and original purchase')
    const p=result.replenishment
    check(p && reads===2 && result.ordered===100 && result.direct.accepted===60 && result.direct.resolvedDefects===1 &&
      result.stock.counted===null && result.stock.consumed===null && result.stock.received===(pending?20:40) &&
      p.asOf===cutoff && p.onHand===counted && p.counted===counted && p.available===counted && p.reserved===0 &&
      p.dispatch.outbound===(pending?0:10) && p.usage.source==='pos' && p.usage.consumed===used && p.usage.estimated===null &&
      p.canOrder===false && p.canSend===false && p.action==='review','postings and separately supplied exercise evidence')
    check(pending ? p.quantity===0 && p.stockoutOn===null && p.tentativeUnits===20 &&
      same(p.arrivals,[{quantity:20,eta:cutoff,confidence:'tentative'}]):
      p.quantity===100 && p.stockoutOn && !p.arrivals.length && p.tentativeUnits===0,'arrival and usage at close')
    const held=result=>check(same(result,{state:'held'}),'unavailable evidence must not become a zero')
    if(pending){
      held(await supply(staff,dealId,orderId,from,{...records,receiving:source({ordersVerified:true,confirmations:[]})}))
    }else{
      held(await supply(colleague,dealId,orderId,from,records))
      held(await supply(foreign,dealId,orderId,from,records))
      held(await supply(staff,dealId,dealId,from,records))
      held(await supply(staff,dealId,orderId,from,{...records,warehouse:async key=>{
        const count=await records.warehouse(key)
        return count && {...count,purchase:{...purchase,clientId:other}}
      }}))
    }
    check(reads===2,'no POS read on mismatched assignment, PO, company or consignment')
  }
}

// Called only after hq-order-stock has checked the isolated project and
// all four logins. The PO, inspections, receipts, movements and reservations
// are read again by #19 with the caller's ordinary authenticated client.
import {isDeepStrictEqual as same} from 'node:util'
import {paperCup} from './fixtures/standard-cup.ts'

/** @returns {asserts ok} */
function check(ok,stage){
  if(!ok)throw Error('HQ purchase supply: '+stage)
}

function exerciseSources({ref,orderId,order,salesId,buyerId,from,through,cutoff,capacity,warningDays=7,live=false,adoption}){
  const {dealId,clientId}=ref
  check(orderId!==dealId && order.quantity===100 && order.quantity_unit==='個' &&
    order.variant_id && order.spec_revision && order.agreement_revision && order.specification?.template==='cup' &&
    order.specification.fields.capacity===capacity && order.specification.fields.packing==='20個箱入り' &&
    order.pcs_per_carton===20 && order.gross_weight_kg===10 &&
    [order.carton_width_cm,order.carton_height_cm,order.carton_depth_cm].every(cm=>cm===30),'frozen split cup order')
  // Synthetic independent catalog adoption for the 20-unit exercise only.
  // No approval, grant, linkage, count, POS or plan is written to the DB.
  const specRevision=order.spec_revision
  const product=adoption?structuredClone(adoption.master.product):{...paperCup,sku:'DEMO-CUP-'+capacity,name:'紙カップ '+capacity+'ml',specRevision,
    catalogId:'exercise-catalog-'+capacity,specification:order.specification,
    basis:{kind:/** @type {const} */('approved'),reference:'exercise-cup-'+capacity}}
  const packing=adoption?structuredClone(adoption.master.carton.packing):{sku:product.sku,specRevision,packingRevision:'exercise-20',unit:product.unit,unitsPerCarton:20,
    outerMm:{length:300,width:300,height:300},grossGrams:10000,
    basis:{kind:/** @type {const} */('approved'),reference:'exercise-carton-'+capacity}}
  const {packingRevision}=packing
  const variantId=order.variant_id,agreementRevision=order.agreement_revision
  return (version,link,counted,used,revision=1,confidence='tentative')=>{
    const pending=link && 'shipmentId' in link
    check(version.client===clientId && version.deal===dealId && version.unit===product.unit &&
      version.quantity===counted,'expected client and inventory stage')
    // Freeze the independent lookup key before #19 starts its two reads.
    const purchase={...ref,salesId,orderId,agreementRevision,variantId,specRevision,
      itemId:version.id,updatedAt:version.updatedAt,unit:product.unit,asOf:cutoff,from}
    const holding={clientId,itemId:version.id,locationId:'exercise-warehouse',
      sku:product.sku,specRevision,packingRevision,unit:product.unit}
    const invalidated=new AbortController().signal
    const source=record=>async()=>({purchase,invalidated,record})
    const sample=live?capacity+'-'+cutoff:capacity
    const consentId='exercise-grant-'+sample,evidenceId='exercise-use-'+sample,pos='exercise-pos-'+sample
    const opening=Date.parse(cutoff+'T00:00:00+09:00')
    const signal=/** @type {const} */({...holding,from,through,source:'pos',scope:'stock-item',quantity:used,
      consentId,consentRevision:1,revision,evidenceId,ids:[pos],recordedAt:live?new Date(opening).toISOString():cutoff+'T00:01:00Z'})
    const usage=source({signal,history:[{...holding,from,through,source:'pos',quantity:used,consentId,evidenceId:pos}]})
    let reads=0
    /** @type {import('../src/lib/finance/supply-records.ts').PurchaseSupplyRecords} */
    const records={
      permission:source({stopped:false,buyer:{clientId,actorId:buyerId,role:'client'},
        authority:{...holding,salesId,actorId:buyerId,scope:signal.scope,active:true,allSitesPool:false,
          consentId,consentRevision:1,evidenceId,purpose:'replenishment',record:signal,
          fromMs:Date.parse(from+'T00:00:00+09:00'),untilMs:opening+86400000}}),
      catalog:source({master:{product,packing},offer:{product,packing,price:null},
        adopted:{...holding,orderId,variantId,productReference:product.basis.reference,
          packingReference:packing.basis.reference}}),
      warehouse:source({count:{...holding,verified:true,evidenceId:'exercise-count-'+sample,quantity:counted,
        asOf:cutoff,updatedAt:version.updatedAt},links:link && !pending?[link]:[]}),
      // Only confidence is supplied here. The arrival date, quantity and
      // posting status must come from the selected PO's own shipment.
      receiving:source({ordersVerified:true,
        confirmations:pending?[{...holding,...link,orderId,confidence}]:[]}),
      planning:source({...holding,asOf:cutoff,consentActive:true,consentId,revision,safetyUnits:4,
        minimumUnits:100,multiple:20,warningDays,coverDays:2,
        leadDays:{approval:0,artwork:0,production:3,inspection:0,freight:4,customs:1,local:1,buffer:0}}),
      usage:async()=>{reads++;return usage()},
    }
    return {records,source,purchase,reads:()=>reads}
  }
}

// Shared isolated issuer for the first comparison and the later stock read.
export async function trialUsage(scope,master,fromMs,untilMs,live=false,comparison=true){
  const {randomUUID}=await import('node:crypto')
  const {clientId}=scope,{sku,specRevision,unit}=master.product,{packingRevision}=master.packing
  const subject={clientId,sku,specRevision,unit,packingRevision}
  const key={...subject,actorId:scope.actorId}
  const consentId=randomUUID(),evidenceId=randomUUID(),consentRevision=1
  const grant=new AbortController()
  const version={consentId,evidenceId,consentRevision}
  const consent={...key,...version,active:true,purpose:'replenishment',scope:'all-sites',
    fromMs,untilMs}
  // Stock receives its own replenishment grant. Only the usage owner
  // also records the buyer's separate permission for the quoted comparison.
  const permission={...structuredClone(consent),...(comparison?{purchaseComparison:'quantity-and-storage'}:{})}
  const retained=structuredClone({scope,master})
  let state={available:true,expected:{...version,revision:0},current:null}
  let edition=new AbortController()
  let consulted=0
  const customer={
    nowMs:Date.now,
    async permission(k){
      check(same(k,key),'same buyer, company and carton')
      return {record:permission,invalidated:grant.signal}
    },
    async declaration(k){
      check(same(k,key),'usage owner')
      consulted++
      return {record:{...retained,...state},invalidated:edition.signal}
    },
  }
  // The login and workspace are real within this isolated run. Only the
  // declaration issuer below stages an in-memory write, never a DB update.
  let loseReply=live,writes=0
  const issuer={async transact(requested,run,validate){
    check(same(requested,key),'issued buyer and product')
    const prior=edition,next=new AbortController()
    let staged
    await run({...customer,owner:retained.scope,master,invalidated:grant.signal,
      async declaration(k){
        check(same(k,key),'locked declaration owner')
        return staged?{record:{...retained,...staged},invalidated:next.signal}:customer.declaration(k)
      },
      async save(expected,change){
        if(staged||prior!==edition||!same(expected,state.expected)||change.expected.revision!==expected.revision+1)return false
        staged=structuredClone(change)
        return true
      }})
    check(prior===edition&&!prior.signal.aborted,'current declaration through commit')
    validate()
    if(!staged)return
    state=staged
    edition=next
    prior.abort()
    writes++
    if(loseReply){loseReply=false;throw Error('Synthetic lost declaration acknowledgement')}
  }}
  const {bindUsagePublication}=await import('../src/lib/commerce/usage-owner.ts')
  const access=bindUsagePublication(issuer)
  check(access&&bindUsagePublication(null)===null,'one enabled publication for the two server operations')
  return {...access,originals:Object.freeze(customer),grant,consent,get state(){return state},get writes(){return writes},get consulted(){return consulted}}
}

// Independent sample publications for the same reviewed catalog edition.
// No plan, quantity or intent is inferred from the optional estimate.
export async function trialComparison(scope,master,issued,open,reenter){
  const {readActualUsage}=await import('../src/lib/finance/actual-usage.ts')
  const {clientId,actorId}=scope,{sku,specRevision,unit}=master.product,{packingRevision}=master.packing
  const item={clientId,sku,specRevision,packingRevision,unit}
  const trial=await trialUsage(scope,master,issued-1,issued+3600000)
  const day=n=>new Date(issued-n*86400000).toISOString().slice(0,10)
  const period={from:day(4),through:day(2)}
  const edition={...period,consentId:'trial-compare',consentRevision:1,evidenceId:'trial-ledger',revision:3,sitesRevision:2}
  const revoked=new AbortController()
  const row=record=>({key:{...item,actorId},record,invalidated:revoked.signal})
  let reads=0
  const ids=['trial-north','trial-south']
  const source={
    permission:async()=>row({...edition,scope:'all-sites',purpose:'quantity-comparison',
      active:true,fromMs:issued-1,untilMs:issued+3600000}),
    sites:async()=>row({...period,revision:2,complete:true,ids}),
    async sales(){
      reads++
      return row({...edition,source:'pos',rows:ids.map((siteId,i)=>({...item,...period,siteId,complete:true,
        lines:[{evidenceId:'trial-sale-'+i,kind:'sale',quantity:i?3:1,on:i?period.through:period.from}]}))})
    },
  }
  const demand={actual:(buyer,offer)=>readActualUsage(buyer,offer,source),declarations:trial.declarations}
  const checkout=open(demand)
  const details=await checkout.inspect()
  check(details.state==='approved'&&same(details.items[0].quantities,[100]),'one approved tier')
  const selection={item:0,payment:'transfer',months:2,planId:'trial-last'}
  const compare=usage=>checkout.compare({...selection,usage})
  const first=await compare(null)
  const estimate=first.rows?.[0]
  check(first.state==='comparison'&&first.demand.required===null&&first.rows.length===1&&
    estimate?.state==='estimate'&&estimate.packing.cartons===1&&estimate.goodsGrossJpy===2787&&
    estimate.serviceNetJpy.storage===1200&&estimate.totalJpy===4877&&estimate.coverage===null,
    'same approved tier and storage review without demand')
  const original={period:'month',text:'30.000000'}
  const monthly=await compare(original)
  check(monthly.state==='comparison'&&monthly.demand.required===60&&
    same(monthly,await compare({period:'day',text:'1'}))&&!reads&&!trial.writes,'optional all-site inputs')
  const observed=await compare('actual')
  check(observed.state==='comparison'&&observed.demand.source==='actual'&&observed.demand.quantity===4&&
    observed.demand.days===3&&observed.demand.required===80&&observed.rows[0].coverage.days===75&&
    ![...ids,actorId,clientId,edition.evidenceId,edition.consentId,'trial-allocation'].some(v=>JSON.stringify(observed).includes(v))&&
    reads===1&&!trial.writes,'complete three calendar days across two sites without any automatic write')
  revoked.abort()
  const stopped=await compare('actual')
  check(stopped.state==='comparison'&&stopped.demand.source==='unavailable'&&!stopped.rows[0].coverage&&
    stopped.rows[0].totalJpy===4877,'withdrawn comparison data leaves prices available')
  const empty=await checkout.statement(0,{kind:'read'})
  check(empty.state==='read'&&empty.usage===null&&!trial.writes,'separate replenishment grant')
  const confirmation=await checkout.statement(0,{kind:'share',version:empty.version,usage:original,agreed:true})
  const publication=()=>trial.declaration(scope,master)
  const issuedUsage=await publication()
  check(confirmation.state==='read'&&same(confirmation.usage,original)&&trial.writes===1&&
    issuedUsage?.statement?.quantity===30000000&&issuedUsage.statement.scale===1000000&&
    issuedUsage.statement.period==='month','only the entered quantity is declared')
  // After a new login, the buyer deliberately selects the saved input.
  // Consent for replenishment does not itself allow an automatic comparison.
  return reenter(demand,async(next,prepare)=>{
    check(next!==checkout&&(await next.inspect()).state==='approved','approved edition after a fresh login')
    const noInput=await next.compare({...selection,usage:null})
    check(same(noInput,first),'replenishment consent does not select purchase usage')
    const saved=await next.statement(0,{kind:'read'})
    const chosen={savedVersion:saved.version}
    const result=await next.compare({...selection,usage:chosen})
    check(same(saved,confirmation)&&trial.writes===1&&same(monthly,result),
      'a version explicitly selected after login resolves to the same comparison without a write')
    // The two declarations imply the same number of units, but only the
    // newer edition may be used by either session.
    const changed=await next.statement(0,{kind:'share',version:saved.version,
      usage:{period:'day',text:'1'},agreed:true})
    const current=await publication()
    const held=view=>['blocked','quote'].includes(view.state)&&!('rows' in view)&&!('demand' in view)
    check(changed.state==='read'&&changed.version!==saved.version&&trial.writes===2&&
      issuedUsage.invalidated.aborted&&current?.statement?.period==='day'&&held(await compare(chosen)),
      'an equivalent day rate invalidates the old monthly selection in the earlier login')
    const active={savedVersion:changed.version}
    check(same(monthly,await compare(active))&&trial.writes===2,'the earlier session can explicitly select the new edition')
    const end=await next.statement(0,{kind:'withdraw',version:changed.version})
    check(end.state==='read'&&end.usage===null&&current.invalidated.aborted&&
      await publication()===null&&held(await compare(active))&&trial.writes===3,
      'withdrawal also stops comparison by reference in the other login')
    const stale=await checkout.statement(0,{kind:'share',version:confirmation.version,usage:original,agreed:true})
    check(stale.state==='held'&&trial.writes===3&&same(first,await compare(null))&&same(monthly,await compare(original)),
      'the earlier login cannot restore a withdrawn declaration or change price')
    console.log('PASS HQ usage at checkout / One approved carton, same issuer on fresh login. Price without input and manual entry preserved. Explicit saved revision, changed day rate and withdrawal across logins.')

    // Only the buyer's explicit bulk selection is prepared. The storage
    // comparison below never selects a plan or accepts a purchase.
    const ten=await checkout.statement(0,{kind:'share',version:end.version,usage:{period:'day',text:'10'},agreed:true})
    const unchanged=(view,required,days)=>view.state==='comparison'&&view.demand.required===required&&
      view.rows.length===1&&view.rows[0].coverage?.days===days&&same({...view.rows[0],coverage:null},estimate)
    // The initial purchase can consult the same version without a handle
    // to the declaration writer. It keeps its own delivery and price choice.
    const initial=open({originals:trial.originals})
    const selected=version=>initial.compare({...selection,usage:{savedVersion:version}})
    check(!('statement' in initial)&&(await initial.inspect()).state==='approved'&&
      ten.state==='read'&&same(await initial.readStatement(0),ten)&&unchanged(await selected(ten.version),600,10),
      'read-only comparison for the original rate and approved purchase')
    const terms=await prepare(initial)
    const seen=await next.statement(0,{kind:'read'})
    check(same(seen,ten),'the other login reads the same declaration before correcting it')
    const twenty=await next.statement(0,{kind:'share',version:seen.version,usage:{period:'day',text:'20'},agreed:true})
    check(twenty.state==='read'&&twenty.version!==ten.version&&held(await selected(ten.version)),
      'a separate login invalidates the selected rate only')
    // Bind the live comparison to the already displayed 100-unit offer.
    // The user chooses a statement, not another purchase or delivery plan.
    let visible=null
    const display=initial.openComparison(0,value=>{visible=value})
    const latest=await display.readStatement()
    const choice={months:selection.months,payment:selection.payment,planId:selection.planId,usage:{savedVersion:latest.version}}
    const usage=await publication()
    check(same(latest,twenty)&&(await display.compare(choice)).state==='shown'&&
      unchanged(visible,1200,5)&&trial.writes===5&&
      usage?.statement.period==='day'&&usage.statement.quantity===20*usage.statement.scale,
      'same approved quantity, packing, storage and price after the correction')
    return {initial,terms,usage,checkClosed(){
      check(visible===null&&!usage.invalidated.aborted&&trial.writes===5,
        'purchasing closes the suggestion without withdrawing the declaration')
    },async verifyWithdrawal(){
      // This purchase has already been issued. Its comparison must stay
      // closed, while the declaration owner publishes the withdrawn revision.
      const {readComparisonUsage}=await import('../src/lib/commerce/usage.ts')
      const after=await readComparisonUsage(scope,master,trial.originals)
      check(after&&after.current()&&after.view.version!==latest.version&&after.view.usage===null&&
        visible===null&&(await display.compare(choice)).state==='held'&&held(await selected(latest.version))&&
        (await initial.readStatement(0)).state==='held'&&trial.writes===6,
        'withdrawal retires the rate without reopening an issued checkout')
      console.log('PASS HQ read-only comparison / Two buyer logins. 600 then 1200 units. Display closed on acceptance, then withdrawn. One accepted carton, original quantity 100, bulk 2787, optional storage 4877. No write capability on the purchase.')
    }}
  })
}

export function trialStorage(issued,priceRevision,clientId,packing,payloadGrams){
  // A separate synthetic offer for two full months. No real allocation,
  // warehouse charge or order is created by a comparison.
  const ref={basis:'m3',locationId:'trial-location',allocationId:'trial-allocation',revision:'trial-v1'}
  const plan={planId:'trial-last',planRevision:'trial-delivery',dispatch:'last',months:2,storage:ref}
  return {addressId:'exercise-initial-bulk',plans:[plan],invoiceTaxPercent:10,
    deliveryPriceRevision:priceRevision,rates:{direct:0,taxPercent:10,inbound:100,perCarton:20,
      perDispatch:80,cartonMonth:null,perDelivery:500},storage:{
        ...ref,kind:'issued-customer',clientId,priceRevision,packing,planId:plan.planId,
        planRevision:plan.planRevision,dispatch:plan.dispatch,
        firstMonth:new Date(issued+40*86400000).toISOString().slice(0,7),validFromMs:issued,validUntilMs:issued+150*86400000,
        charging:'month-opening',rounding:'ceil-yen-monthly',minimumScope:'line',unitJpy:2000,minimumJpy:600,freeMonths:0,
        layout:'fixed-upright-single-pallet',maxLayers:2,lengthMm:1100,widthMm:900,usableHeightMm:1000,
        payloadGrams,allocatedPositions:[1,1],
      }}
}

// Reuse the active buyer and the 20-unit stock adoption. The separate
// synthetic quote has its own price, factory check, rights and storage
// terms. The current stock supplies none of those and cannot issue a draft.
async function stockComparison({client,staff,scope,master,itemId,resolve,originals}){
  const {randomUUID}=await import('node:crypto')
  const {bindPortalCheckout}=await import('../src/lib/commerce/portal-checkout.ts')
  const {actorId,clientId}=scope
  const {data,error}=await staff.rpc('create_project_v1',{p_request_id:randomUUID(),
    p_payload:{client_id:clientId,deal_name:'隔離 紙カップの保管比較'}})
  check(!error&&data?.dealId,'new assigned quote for the same isolated client')
  const {dealId}=data,assignment={actorId,clientId,dealId}
  const {product,packing}=structuredClone(master)
  const {sku,specRevision,catalogId,unit}=product,{packingRevision}=packing
  const issued=Date.now(),priceRevision=randomUUID(),quoteId=randomUUID(),factoryReviewId=randomUUID()
  const price={sku,specRevision,priceRevision,unit,clientId,packingRevision,minimumUnits:100,
    currency:'JPY',factoryReviewId,expiresAt:new Date(issued+3600000).toISOString(),
    basis:{kind:'approved',reference:'exercise-stock-price'},
    tiers:[{quoteId,priceRevision,specRevision,unit,quantity:100,unitJpy:30,netJpy:3000,grossJpy:3300}]}
  const factory=structuredClone({product,packing,price})
  const design={sku,specRevision,clientId,id:randomUUID(),revision:'V1',rights:'cleared'}
  const line={...trialStorage(issued,priceRevision,clientId,packing,60000),
    design,catalogId,packingRevision,priceRevision,quoteIds:[quoteId]}
  const decision={source:'record',assignment,review:{status:'approved',purpose:'purchase',assignment,
    revision:'trial-stock-review',designs:[design],lines:[line]}}
  const checkout=bindPortalCheckout(client,dealId,{
    async purchase(owner,id){return same(owner,scope)&&id===dealId?decision:null},
    async offer(owner,key){
      const current=await resolve(owner,itemId)
      check(!current||current.offer.price===null,'stock is not the selling price publisher')
      return current&&same(key,{sku,specRevision})&&same(current.offer.product,product)&&
        same(current.offer.packing,packing)&&!current.invalidated.aborted?{product,packing,price}:null
    },
    async readFactoryOffer(id,subject){
      return id===factoryReviewId&&same(subject,{scope,dealId})?factory:null
    },
  },{originals})
  check(typeof checkout.openComparison==='function'&&typeof checkout.readStatement==='function'&&!('statement' in checkout)&&!('accept' in checkout),
    'the existing portal exposes only a read of this selected declaration')
  const preview=await checkout.inspect()
  check(preview.state==='approved'&&!preview.canAccept&&same(preview.items[0].quantities,[100]),
    'separate customer offer on the current stock adoption, no purchase grant')
  let shown=null
  const display=checkout.openComparison(0,value=>{shown=value})
  const read=()=>display.readStatement()
  async function compare(version){
    const status=await display.compare({months:2,payment:'transfer',planId:'trial-last',
      usage:version?{savedVersion:version}:null})
    if(status.state==='shown'&&shown)return shown
    check(status.state==='held'&&shown===null,'stale comparison is not displayed')
    return {state:'held'}
  }
  const base=await compare(null),estimate=base.rows?.[0]
  check(base.state==='comparison'&&base.demand.required===null&&estimate?.coverage===null&&
    estimate?.goodsGrossJpy===3300&&estimate?.packing.cartons===5&&estimate?.serviceNetJpy.storage===1200,
  'five cartons on the new quotation, no automatic selection')
  return {read,compare,base,visible:()=>shown,close:display.close}
}

// One stock item, its independently issued all-sites permission and the
// customer's own declaration. Simulated issuers only. The staff reader
// receives a publication, never the customer's session or UI input.
async function checkDeclaration({scope,purchase,records,supply,staff,colleague,client,foreign,live=false,adoption,inspectUsage,inspectTrial}){
  const {bindStockUsageAction}=await import('../src/lib/commerce/usage-owner.ts')
  const {bindAssignedUsageCatalog,bindStockUsageCatalog,readCaseUsageCatalog,issuedCaseSupply,readCaseSupply,bindOrderedStockCatalog}=await import('../src/lib/finance/supply-records.ts')
  const {clientId,orderId,salesId,dealId,asOf,from,itemId}=purchase
  check(live===!!adoption,'the current stock run requires its own signed adoption')
  const selected=await records.catalog(purchase)
  const {record:{master}}=selected
  const {record:plan}=await records.planning(purchase)
  const {product,packing}=master
  check(product.specification.drawing?.version==='D1'&&product.specRevision===purchase.specRevision&&
    packing.unitsPerCarton===20&&plan.itemId===itemId,'agreed drawing and shared stock article')
  const {unit}=product
  const trial=await trialUsage(scope,master,Date.parse(from+'T00:00:00+09:00'),
    Date.parse(asOf+'T00:00:00+09:00')+86400000,live)
  const {declarations,declaration,grant,consent}=trial,{consentId}=consent
  const published=()=>declaration(scope,master)
  check(consent.clientId===clientId,'one customer for declaration and stock')
  // Resolve the published item with the customer session on every request.
  // The stock owner still uses the private declaration, never the browser reply.
  let resolved=0,repacked=false
  const selection={salesId,dealId,orderId,from}
  // Only the frozen closing exercise uses a stand-in catalog. Resolve
  // today's order against the actual assigned #17 reader and its decision.
  const {bindCupCatalog}=await import('../src/lib/product/catalog-adoption.ts')
  const catalog=records.catalog
  const adoptionLife=new AbortController()
  const activeCatalog=live?{...adoption.store,async read(id){
    const row=await adoption.store.read(id)
    return row&&{...row,invalidated:adoptionLife.signal}
  }}:null
  const issueCatalog=live?bindOrderedStockCatalog(bindCupCatalog(staff,activeCatalog).readForStock,
    async requested=>{
      check(same(selection,requested),'only the assigned purchase can issue the adoption')
      resolved++
      const {key,originalId,decisionId}=adoption.link
      const {purchase:pin,record:{adopted},invalidated}=selected
      return {purchase:pin,key,originalId,decisionId,invalidated,
        adopted:repacked?{...adopted,packingRevision:'different-carton'}:adopted}
    }):async(name,requested)=>{
      check(name==='catalog'&&same(selection,requested),'closing purchase only')
      const field=await catalog(purchase)
      return {rows:[{purchase:field.purchase,records:{catalog:field.record}}],invalidated:field.invalidated}
    }
  const resolve=live?await readCaseUsageCatalog(staff,dealId,from,scope,itemId,issueCatalog):
    bindStockUsageCatalog(scope,purchase,selected,{catalog})
  check(typeof resolve==='function','one signed PO for the authenticated stock client')
  const issued=resolved
  const bind=db=>bindStockUsageAction(async()=>db,scope,itemId,resolve,declarations)
  const second=live?bind(client):null
  const buyer=bind(client)
  check(buyer,'current stock owner')
  if(live){
    check(issued===1&&await readCaseUsageCatalog(colleague,dealId,from,scope,itemId,issueCatalog)===null&&
      resolved===issued,'no item lookup for a different salesperson')
    const denied=bind(foreign)
    check(denied&&(await denied({kind:'read'})).state==='held'&&resolved===issued&&trial.consulted===0,
      'another buyer cannot resolve the stock item or consult the declared quantity')
  }
  function visible(view,usage){
    check(view.state==='read'&&/^[a-f0-9]{64}$/.test(view.version)&&
      same(view,{state:'read',unit,version:view.version,usage}),'buyer response contains only original input, unit and version')
  }
  const authority={...consent,salesId,itemId,locationId:plan.locationId,allSitesPool:true}
  // The receiver retains the edition it authorised independently. It does
  // not re-authorise an updated declaration based on the new read.
  function approval(record){
    const original={buyer:scope,stopped:false,authority:{...authority,record:structuredClone(record)}}
    const bindings=issuedCaseSupply({salesId,dealId,from},async(name,requested)=>{
      check(same(selection,requested)&&name!=='usage','no POS, estimates or client-selected item')
      if(name==='catalog')return issueCatalog(name,requested)
      if(name==='permission')return {rows:[{purchase,records:{permission:original}}],invalidated:grant.signal}
      const field=await records[name](purchase)
      return {rows:[{purchase:field.purchase,records:{[name]:name==='planning'?
        {...field.record,consentId,revision:record.revision}:field.record}}],invalidated:field.invalidated}
    },declaration)
    return bindings
  }
  const read=async(approved,db=staff)=>{
    if(!live)return supply(db,dealId,orderId,from,approved.forOrder(orderId))
    const result=await readCaseSupply(db,dealId,approved.from,approved.forOrder)
    if(result.state!=='read')return result
    check(result.orders.length===1&&result.orders[0].orderId===orderId,'assigned all-sites stock pool')
    return result.orders[0]
  }
  const held=answer=>check(same(answer,{state:'held'}),'revoked or stale declaration withheld')
  const share=(period,text)=>({kind:'share',agreed:true,usage:{period,text}})
  const initial=await buyer({kind:'read'})
  visible(initial,null)
  check(trial.state.expected.revision===0&&await published()===null,
    'optional use starts without a quantity')
  const command=share('day','10')
  if(live){
    held(await buyer({...command,version:initial.version,agreed:false}))
    const {readOrderStockByPurchase}=await import('../src/lib/finance/delivery-balance.ts')
    const order=await readOrderStockByPurchase(staff,dealId,orderId,asOf)
    check(trial.writes===0&&trial.state.current===null&&order.state==='read'&&order.ordered===100&&
      order.direct.accepted===60&&order.stock.onHand===30,'existing purchase independent of optional declaration')
  }
  let saved=await buyer({...command,version:initial.version})
  if(live){
    check(saved.state==='recheck'&&trial.writes===1,'lost acknowledgement after one save')
    saved=await buyer({kind:'read'})
  }
  visible(saved,command.usage)
  check(saved.version!==initial.version&&trial.state.expected.revision===1&&trial.writes===1,'one edition on buyer lookup')
  held(await buyer({kind:'withdraw',version:initial.version}))
  const daily=approval(trial.state.current)
  const before=trial.consulted
  held(await read(daily,colleague))
  check(trial.consulted===before,'no buyer data before PO assignment')
  async function confirmed(approved,days,units){
    const result=await read(approved)
    const p=result.replenishment
    check(result.state==='read'&&p?.available===30&&p.dispatch.outbound===(live?null:10)&&p.quantity===100&&
      !p.canOrder&&!p.canSend&&p.action==='review'&&p.usage.consumed===null&&
      p.usage.days===days&&p.usage.estimated===units&&p.usage.confidence==='reported'&&
      p.usage.source==='declared-estimate'&&!p.usage.recent.length,'reported demand only, outgoing stock separate')
    if(live){
      const {stock}=result
      check(stock.received===40&&stock.outbound===10&&stock.consumed===null&&stock.dispatchReview?.outbound===null&&
        p.asOf===asOf&&p.dispatch.from===from&&p.dispatch.through===from&&p.onHand===30&&p.counted===30&&
        p.reserved===0&&p.inbound?.remaining===0&&!p.inbound.held&&!p.arrivals.length,
      'posted dispatch included once in current count, prior close unknown')
    }
    return [p.stockoutOn,p.reorderBy,p.quantity]
  }
  const first=await confirmed(daily,1,10)
  const readsBeforeOpen=trial.consulted
  const compare=live?await stockComparison({client,staff,scope,master,itemId,resolve,originals:trial.originals}):null
  check(trial.consulted===readsBeforeOpen,'no usage lookup until the buyer asks')
  async function choose(statement){
    const own=await compare.read()
    visible(own,statement.usage)
    check(own.version!==statement.version,'comparison has to reselect its own declaration version')
    const estimate=await compare.compare(own.version)
    check(estimate.state==='comparison'&&estimate.demand.required===600&&estimate.rows[0].coverage.days===10&&
      estimate.rows[0].totalJpy===compare.base.rows[0].totalJpy,'same reported rate and independently quoted fees')
    return {version:own.version,estimate}
  }
  const prior=compare&&await choose(saved)
  const concurrent=second&&await second({kind:'read'})
  if(second)visible(concurrent,command.usage)
  const revised=await buyer({...share('month','300'),version:saved.version})
  if(second){
    held(await second({...share('day','25'),version:concurrent.version}))
    visible(await second({kind:'read'}),{period:'month',text:'300'})
  }
  visible(revised,{period:'month',text:'300'})
  check(saved.version!==revised.version&&trial.state.expected.revision===2&&trial.writes===2,
    'revised declaration independently stored')
  held(await read(daily))
  const monthly=approval(trial.state.current)
  check(first[0]&&same(first,await confirmed(monthly,30,300)),'one rate across two independently approved editions')
  let chosen,latest=revised
  if(compare){
    check(compare.visible()===null&&(await compare.compare(prior.version)).state==='held','old comparison version rejected after stock correction')
    chosen=await choose(revised)
    check(same(prior.estimate,chosen.estimate)&&trial.writes===2,'one saved quantity, no write from either comparison')
    const other=await second({kind:'read'})
    visible(other,revised.usage)
    latest=await second({...share('day','20'),version:other.version})
    visible(latest,{period:'day',text:'20'})
    held(await read(monthly))
    check(compare.visible()===null&&(await compare.compare(chosen.version)).state==='held','another login changed the estimate')
    const fresh=await compare.read()
    visible(fresh,latest.usage)
    const next=await compare.compare(fresh.version)
    const row=next.rows?.[0]
    check(next.state==='comparison'&&next.demand.required===1200&&row?.coverage.days===5&&
      row.goodsGrossJpy===3300&&row.packing.cartons===5&&row.serviceNetJpy.storage===1200&&
      row.totalJpy===compare.base.rows[0].totalJpy,'same 100-unit quote and storage after a change to 20 per day')
    chosen={version:fresh.version,estimate:next}
  }
  const withdrawn=await buyer({kind:'withdraw',version:latest.version})
  visible(withdrawn,null)
  held(await read(monthly))
  const expectedWrites=live?4:3
  check(trial.state.expected.revision===expectedWrites&&trial.state.current===null&&trial.writes===expectedWrites,'no retained customer quantity after withdrawal')
  if(live){
    visible(await buyer({kind:'read'}),null)
    check(compare.visible()===null,'withdrawn forecast removed without reopening the comparison')
    visible(await compare.read(),null)
    check((await compare.compare(chosen.version)).state==='held'&&same(await compare.compare(null),compare.base)&&
      trial.writes===expectedWrites,'withdrawn input held, no declaration needed to view storage')
    if(inspectTrial){
      // No grant, permission or declaration is offered to this portal.
      // Only the independent assignment can select the salesperson's login.
      const retained=new AbortController()
      const isolated={scope,itemId,salesId,dealId,from,db:staff,issue:issueCatalog,invalidated:retained.signal}
      const trialCatalog=bindAssignedUsageCatalog(async(owner,item)=>same(owner,scope)&&item===itemId?isolated:null)
      const {writes,consulted}=trial
      await inspectTrial({scope,itemId,resolve:trialCatalog})
      check(writes===trial.writes&&consulted===trial.consulted,'trial never opened a declaration')
      const observed=await trialCatalog(scope,itemId)
      check(observed&&!observed.invalidated.aborted&&observed.offer.price===null,'no new quote from owned stock')
      retained.abort()
      check(observed.invalidated.aborted&&!await trialCatalog(scope,itemId),'an expired assignment cannot identify stock')
      console.log('PASS HQ stock trial / assigned catalog only, current 30, 10 daily = 300 monthly, 600 in 60 days. No declaration read or write.')
    }
    if(inspectUsage){
      const writes=trial.writes
      let current,checked
      await inspectUsage({scope,itemId,resolve,declarations,
        // Reopen the same stock item with an independent, older consent
        // fixture. Never add a purchase use to the legacy permission.
        async earlier(){
          const {bindBuyerUsage}=await import('../src/lib/commerce/usage-owner.ts')
          const old=await trialUsage(scope,master,consent.fromMs,consent.untilMs,false,false)
          const owner=bindBuyerUsage(client,master,old.declarations)
          const prior=await owner.change(old.state.expected,share('day','4'))
          check(prior.state==='read'&&old.writes===1,'earlier replenishment grant')
          return {scope,itemId,resolve,declarations:old.declarations,removed:()=>old.writes===2&&!old.state.current}
        },
        async checkSaved(){
          check(trial.writes===writes+1,'one new save despite a lost reply')
          const saved=await buyer({kind:'read'})
          visible(saved,command.usage)
          current=approval(trial.state.current)
          await confirmed(current,1,10)
          checked=await choose(saved)
        },
        async checkWithdrawn(){
          check(checked&&trial.writes===writes+2,'a cancelled edit cannot write a usage entry')
          check(compare.visible()===null,'browser withdrawal removed the estimate from the portal purchase comparison')
          held(await read(current))
          visible(await compare.read(),null)
          check((await compare.compare(checked.version)).state==='held'&&same(await compare.compare(null),compare.base),
            'stopped for both uses, comparison still works without the estimate')
          const item=await resolve(scope,itemId)
          check(item&&!item.invalidated.aborted,'original inventory version after buyer changes')
        },
      })
      console.log('PASS HQ explicit comparison / buyer-selected statement retired across both tabs and the comparison reader. Same 100 units, five cartons and separate quotation.')
      console.log('PASS HQ inventory UI / PC and phone, trial only, lost reply, single save, cancel edit, stop both uses. Stock unchanged.')
    }
    const ownItem=await resolve(scope,itemId)
    check(ownItem&&ownItem.offer.price===null,'own stock remains readable without a price after withdrawal')
    const before=trial.consulted
    repacked=true
    held(await buyer({kind:'read'}))
    check(trial.consulted===before,'same inventory ID after repacking cannot read the former declaration')
    check((await compare.compare(null)).state==='held'&&compare.visible()===null,'changed adoption also stops the independent selling comparison')
    compare.close()
    repacked=false
    check(!ownItem.invalidated.aborted&&!selected.invalidated.aborted,'both originals still current before withdrawal')
    adoptionLife.abort()
    check(ownItem.invalidated.aborted&&!selected.invalidated.aborted&&!await resolve(scope,itemId)&&trial.consulted===before,
      'adoption withdrawal stops the original stock reader before any usage lookup, independently of the warehouse')
    console.log('PASS HQ stock comparison / assigned product and carton, concurrent changes denied. 10 daily to 300 monthly to 20 daily. 600 then 1200 over two months. Five cartons on the quote. Withdrawal leaves the estimate without usage. No purchase right.')
    console.log('PASS HQ buyer usage / assigned PO selected from signed stock, separate staff and company held. Lost reply, revised, withdrawn. Item still readable without price, changed pack held before lookup.')
  }
  console.log(live?'PASS HQ same-day declaration / 40 received, 10 posted, 30 available. 10/day = 300/month, prior close unknown. Review only.':
    'PASS HQ declared supply / signed-in buyer, shared 30 units, 10/day = 300/month, dispatch 10 kept separate. Withdrawn or stale held.')
}

export function verifyPurchaseSupply({staff,colleague,client,foreign,ref,orderId,order,other,
  salesId,buyerId,from,through,cutoff,readAtClose,inspectUsage,inspectTrial}){
  const {dealId,clientId}=ref
  check(other && other!==clientId,'separate customer')
  /** @type {typeof import('../src/lib/finance/supply-records.ts').readPurchaseSupply} */
  const supply=readAtClose(cutoff)
  const open=exerciseSources({ref,orderId,order,salesId,buyerId,from,through,cutoff,capacity:350})
  return async (version,link)=>{
    const pending='shipmentId' in link
    const counted=pending?20:30,used=pending?0:8
    const {records,source,purchase,reads}=open(version,link,counted,used)
    const result=await supply(staff,dealId,orderId,from,records)
    check(result.state==='read','assigned salesperson and original purchase')
    const p=result.replenishment
    check(p && reads()===2 && result.ordered===100 && result.direct.accepted===60 && result.direct.resolvedDefects===1 &&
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
      const {customerWorkspace}=await import('../src/lib/portal/customer-workspace.ts')
      const ws=await customerWorkspace(client)
      check(ws.actorId===buyerId&&ws.companyId===clientId&&ws.deals.some(d=>d.id===dealId)&&
        ws.items.some(item=>item.id===purchase.itemId&&item.quantity_on_hand===counted),'same buyer, case and stock')
      const scope={role:'client',actorId:ws.actorId,clientId:ws.companyId}
      // Keep the same PO, actual post-shipment version and request link.
      // Only the separate closing exercise below uses the next day's clock.
      const yesterday=new Date(Date.parse(through)-86400000).toISOString().slice(0,10)
      const {stockCupFixture}=await import('./product-print-source.ts')
      const adoption=await stockCupFixture(staff,dealId,orderId)
      const current=exerciseSources({ref,orderId,order,salesId,buyerId,from:yesterday,through:yesterday,
        cutoff:through,capacity:350,live:true,adoption})(version,link,counted,used)
      await checkDeclaration({scope,purchase:current.purchase,records:current.records,
        staff,colleague,client,foreign,live:true,adoption,inspectUsage,inspectTrial})
      check(current.reads()===0,'same-day declarations never read POS')
      await checkDeclaration({scope,purchase,records,supply,staff,colleague,client})
      held(await supply(colleague,dealId,orderId,from,records))
      held(await supply(foreign,dealId,orderId,from,records))
      held(await supply(staff,dealId,dealId,from,records))
      held(await supply(staff,dealId,orderId,from,{...records,warehouse:async key=>{
        const count=await records.warehouse(key)
        return count && {...count,purchase:{...purchase,clientId:other}}
      }}))
    }
    check(reads()===2,'no POS read on mismatched assignment, PO, company or consignment')
  }
}

// Only the grants, catalog adoption, confidence, count and POS are exercise
// records. #19 must supply the matched agreement, order, receipts and stock.
export function verifyPairSupply({staff,colleague,client,foreign,ref,salesId,buyerId,from,through,cutoff,
  orders,readCaseAtClose}){
  /** @type {typeof import('../src/lib/finance/supply-records.ts').readCaseSupply} */
  const supply=readCaseAtClose(cutoff)
  check(typeof supply==='function','expected the case supply reader')
  const [first,second]=orders
  // UTC and Tokyo may span two observation days. Include both possible
  // depletion dates for the first PO (up to 25 days at four units/day).
  const [a,b]=orders.map(({id:orderId,snapshot:order},i)=>
    exerciseSources({ref,orderId,order,salesId,buyerId,from,through,cutoff,capacity:i?400:350,warningDays:i?7:18}))
  const held=result=>check(same(result,{state:'held'}),'missing, stale or crossed evidence must remain unknown')
  return async (versions,arrival,revise)=>{
    const counted=arrival?80:100
    const one=a(versions[0],arrival,counted,8)
    const two=b(versions[1],null,100,5)
    const read=(db,other=two.records,primary=one.records)=>supply(db,ref.dealId,from,
      id=>id===first.id?primary:id===second.id?other:null)
    for(const db of [colleague,client,foreign])held(await read(db))
    check(!one.reads()&&!two.reads(),'no POS reads outside assigned sales')
    const view=await read(staff)
    check(view.state==='read' && view.orders.length===2 && one.reads()===2 && two.reads()===2,
      'two observed purchases per common approval')
    const find=(result,id)=>result.orders.find(o=>o.orderId===id)
    for(const [order,units,used] of [[first,counted,8],[second,100,5]]){
      const row=find(view,order.id),p=row?.replenishment
      check(row?.ordered===100 && row.unit==='個' && row.direct.planned===0 && row.direct.receivedCount===0 &&
        row.stock.received===units && row.stock.onHand===units && row.stock.counted===null && row.stock.consumed===null &&
        p?.onHand===units && p.counted===units && !p.reserved && p.available===units && p.dispatch.outbound===0 &&
        p.usage.source==='pos' && p.usage.consumed===used && p.usage.estimated===null &&
        p.canOrder===false && p.canSend===false && p.action==='review','separate register, count and usage by PO')
      const expected=order===first && arrival?[{quantity:20,eta:cutoff,confidence:'tentative'}]:[]
      check(same(p.arrivals,expected),'posted receipt cannot remain a forecast arrival')
    }
    const primary=find(view,first.id).replenishment
    if(arrival){
      const days=(Date.parse(cutoff)-Date.parse(from))/86400000
      const after=n=>new Date(Date.parse(cutoff)+n*86400000).toISOString().slice(0,10)
      const without=after(10*days),withArrival=after(Math.floor(100*days/8))
      check((days===1 || days===2) && primary.inbound?.remaining===20 && primary.inbound.confirmed===0 &&
        primary.tentativeUnits===20 && primary.stockoutOn===without,'tentative units excluded from stockout')
      const inspect=async link=>{
        const current=a(versions[0],link,80,8,1,'confirmed')
        const result=await read(staff,two.records,current.records)
        check(result.state==='read' && result.orders.length===2 && current.reads()===2 &&
          same(find(result,second.id),find(view,second.id)),'no change to second PO')
        const row=find(result,first.id),p=row?.replenishment
        check(row?.stock.received===80 && row.stock.onHand===80 && row.stock.outbound===0 &&
          p?.counted===80 && p.available===80 && p.usage.consumed===8 && p.inbound?.remaining===20 &&
          p.canOrder===false && p.canSend===false,'forecast did not post, order or send')
        return {p,records:current.records}
      }
      const due=await inspect(arrival)
      check(due.p.inbound.confirmed===20 && due.p.stockoutOn===withArrival &&
        same(due.p.arrivals,[{quantity:20,eta:cutoff,confidence:'confirmed'}]),'only confirmed arrival changes coverage')
      const eta=after(26)
      const late=await revise(arrival,eta)
      held(await read(staff,two.records,due.records))
      const delayed=await inspect(late)
      check(delayed.p.stockoutOn===without && delayed.p.reorderBy===primary.reorderBy &&
        same(delayed.p.arrivals,[{quantity:20,eta,confidence:'confirmed'}]),'late arrival no longer covers early shortage')
      await revise(late,null)
      held(await read(staff,two.records,delayed.records))
      const {p}=await inspect(null)
      check(!p.arrivals.length && p.inbound.cancelledCount===1 && p.inbound.confirmed===0 &&
        p.inbound.unplanned===20 && p.inbound.held && p.stockoutOn===null && p.reorderBy===null &&
        p.quantity===null && p.deadlinePassed===null,'cancelled balance unplanned, decision unknown')
      return
    }
    check(primary.inbound?.cancelledCount===1 && primary.inbound.remaining===0 && primary.inbound.unplanned===0 &&
      !primary.inbound.held && primary.quantity!==null,'replacement posted once, no arrival outstanding')
    // Read the actual replacement on the server clock. Only the two counts,
    // prior-day POS and permissions are new synthetic evidence for this day.
    const {readCaseSupply}=await import('../src/lib/finance/supply-records.ts')
    // through is today's Tokyo date. Keep #9's UTC movement dates intact.
    const yesterday=new Date(Date.parse(through)-86400000).toISOString().slice(0,10)
    const counts=orders.map(({id:orderId,snapshot:order},i)=>exerciseSources({
      ref,orderId,order,salesId,buyerId,from:yesterday,through:yesterday,cutoff:through,capacity:i?400:350,live:true,
    })(versions[i],null,100,i?5:8))
    const live=await readCaseSupply(staff,ref.dealId,yesterday,
      id=>id===first.id?counts[0].records:id===second.id?counts[1].records:null)
    check(live.state==='read' && live.orders.length===2,'current day assigned stock')
    for(const [i,order] of orders.entries()){
      const row=find(live,order.id),p=row?.replenishment
      check(counts[i].reads()===2 && row?.stock.received===100 && row.stock.dispatchReview?.outbound===null &&
        p?.asOf===through && p.onHand===100 && p.counted===100 && p.available===100 &&
        p.inbound?.remaining===0 && !p.inbound.held && !p.arrivals.length && p.dispatch.through===yesterday &&
        p.usage.consumed===(i?5:8) && p.quantity!==null && p.canOrder===false && p.canSend===false,
      'same-day postings once, no past balance inferred')
    }
    console.log('PASS HQ same-day supply / 100 each after replacement. Synthetic counts and prior-day POS only.')
    held(await read(staff,null))
    held(await read(staff,one.records,two.records))
    held(await read(staff,{...two.records,warehouse:one.records.warehouse}))
    const current=b(versions[1],null,100,7,2)
    held(await read(staff,{...current.records,usage:two.records.usage}))
    const corrected=await read(staff,current.records)
    check(corrected.state==='read' && same(find(view,first.id),find(corrected,first.id)) &&
      same(find(view,second.id).stock,find(corrected,second.id).stock) &&
      find(corrected,second.id).replenishment?.usage.consumed===7 &&
      find(corrected,second.id).replenishment.revision===2,'only second POS corrected, same warehouse originals')
    check(same(await read(staff,current.records),corrected),'re-reading the same correction is stable')
    return counts.map(({purchase,records})=>({purchase,records,plan:find(live,purchase.orderId).replenishment}))
  }
}

// Allow the disposable server to read the exact independent sources used
// above. The page still has to read the PO, receipts and stock itself.
export async function withStockScreen(orders,inspect){
  const {readFileSync,writeFileSync,unlinkSync}=await import('node:fs')
  const {stockPath,stockExercise}=await import('./hq-supply-source.mjs')
  const file=stockPath(),rows=[]
  for(const {purchase,records} of orders){
    const row={purchase,records:{}}
    for(const name of ['permission','catalog','warehouse','receiving','planning','usage']){
      const page=await records[name](purchase)
      check(!page.invalidated.aborted&&same(page.purchase,purchase),'active independent screen record')
      row.records[name]=page.record
    }
    rows.push(row)
  }
  const input=JSON.stringify(rows)
  writeFileSync(file,input,{flag:'wx',mode:0o600})
  try{
    const [{purchase:first},{purchase:second}]=rows
    const scope=stockExercise(first.salesId,first.dealId,first.orderId)
    const one=scope.forOrder(first.orderId),two=scope.forOrder(second.orderId)
    const unrelated=scope.forOrder(first.dealId)
    check(first.orderId!==second.orderId&&one&&two&&
      (!unrelated||await unrelated.permission(first)===null)&&
      await one.permission(second)===null&&await two.permission(first)===null,
      'a different purchase cannot use the selected stock grant')
    await inspect()
  }finally{
    check(readFileSync(file,'utf8')===input,'screen source changed')
    unlinkSync(file)
  }
}

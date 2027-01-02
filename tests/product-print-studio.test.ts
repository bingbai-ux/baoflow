import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import test from 'node:test'
import type {Proof} from '../src/lib/process/artwork'
import {quoteArtwork} from '../src/lib/product/artwork'
import {checkAdoptedMaster,reviewContent} from '../src/lib/product/catalog'
import {centred} from '../src/lib/product/placement'
import {openProofMaterials,retainPrintMaterials} from '../src/lib/product/material-proof'
import type {CustomerPrintSource} from '../src/lib/product/submission'
import {bindPendingStudio,bindPrintStudio,type ResolvePrintStudio} from '../src/lib/product/print-studio'
import type {PrintQuoteGrant} from '../src/lib/product/print-upload'
import {adoptedCup} from './fixtures/product-adoption'
import {buyer,priceBook} from './fixtures/standard-cup'

test('初稿の未回答版から規格だけを読み、見積を下書きに留める',()=>exercise(true))
test('登録したV2の本人だけが採用内容を再読でき、別会社・改版・許諾取消で未送信見積も保留する',()=>exercise(false))

async function exercise(first:boolean){
  const {original,studio,drawing,rights,decision,period,key,store}=await adoptedCup()
  const {product,carton,minimumUnits}=original,{factoryId,packing}=carton
  const {sku,specRevision}=key,{packingRevision}=packing,materialRevision=studio.detail.material.revision
  const master={product,detail:studio.detail,carton:{...carton,materialRevision},minimumUnits,diagram:drawing}
  const content=reviewContent(master,checkAdoptedMaster(master))
  assert.ok(content)
  const dealId=randomUUID(),orderId=randomUUID(),variantId=randomUUID(),productId=randomUUID()
  const proofId=randomUUID(),previousProofId=randomUUID(),digest='b'.repeat(64),version=first?'V1':'V2'
  const proof:Proof={role:'client',dealId,orderId,variantId,revision:specRevision,started:false,
    label:product.name,diagram:drawing,history:[
      {id:proofId,version,digest,at:'2026-12-01T00:02:00Z',decisions:[]},
      {id:previousProofId,version:'V1',digest:'a'.repeat(64),at:'2026-12-01T00:00:00Z',
        decisions:[{party:'client',verdict:'return',basis:'印刷位置',at:'2026-12-01T00:01:00Z'}]}]}
  if(first)proof.history.pop()
  const proofs=[proof]
  const shipment={actor:'client',case_id:dealId,id:orderId,item_name:product.name,
    quantity:100,unit:'個',proof:'review',plans:[]}
  let actorId:string=buyer.actorId,companyId:string=buyer.clientId,scope=true
  const db={auth:{getUser:async()=>({data:{user:{id:actorId}},error:null})},rpc(name:string){
    if(name==='phase1_customer_workspace'){
      const page=[{id:'account',ordinal:0,section:'account',company_id:companyId,
        payload:{role:'client',id:actorId,profileId:actorId,company:'合成会社',orders:[shipment],dateMode:'unavailable',dates:null}},
        {id:'deal:'+dealId,ordinal:1,section:'deal',company_id:companyId,payload:{id:dealId,document:null,simple_status:'paid'}}]
      return {order(){return this},range(){return {data:structuredClone(page),count:2,error:null}}}
    }
    if(name==='phase1_shipping_queue')return {data:[shipment],error:null}
    if(name==='phase1_proofs')return {data:proofs,error:null}
    if(name==='phase1_upload_scope')return {data:scope,error:null}
    throw Error('unexpected call')
  }} as unknown as Parameters<typeof bindPrintStudio>[0]
  const draft={...quoteArtwork.revise(buyer,product,'green'),declared:true}
  const artwork={draft,digest,placement:centred,originalWidth:32,originalHeight:24}
  const pin={content,specRevision,materialRevision,packingRevision,factoryId,clientId:buyer.clientId,
    designId:draft.ref.id,designRevision:draft.ref.revision}
  const records=(['rights','material','drawing','packing','food'] as const).map(item=>({...pin,item,
    state:'verified' as const,recordId:randomUUID(),reviewerId:randomUUID()}))
  const shapeRevision=studio.shapeRevision,use={adoption:{decision,shapeRevision},purpose:'合成の包装印刷',
    surface:{id:randomUUID(),version:'F1',sha256:'c'.repeat(64)},rights:records[0],
    validFrom:period.validFrom,validUntil:period.expiresAt}
  const target={dealId,orderId,variantId,specRevision}
  const receipt={...target,actorId,requestId:randomUUID(),fileId:proofId,digest,version}
  const grant:PrintQuoteGrant={...period,...key,buyer,purpose:'quote-preview',decision,shapeRevision,drawing,
    rightsId:rights.id,catalogId:product.catalogId,materialRevision,packingRevision,factoryId,receipt,
    previousProofId:first?null:previousProofId,use}
  const quoteId=priceBook.tiers[0].quoteId!,priceRevision=priceBook.priceRevision,agreementRevision=randomUUID()
  const quote={dealId,companyId,productId,variantId,specRevision,quantity:100,factoryId,quoteId,priceRevision}
  const line={quote_id:quoteId,price_revision:priceRevision,name:product.name,quantity_unit:'個',
    quantity:100,variant_label:'350ml',unit_jpy:25.33,net_jpy:2533}
  const agreement={id:randomUUID(),deal_id:dealId,status:'agreed' as const,seq:1,
    snapshot:{revision:agreementRevision,lines:[line]}}
  const details={spec_revision:specRevision,quantity_unit:product.unit,specification:product.specification,
    material:product.material,processing:'マット加工',print_method:'オフセット',print_color_count:'1色'}
  const order={id:orderId,deal_id:dealId,factory_id:factoryId,source_quote_id:quoteId,status:'ordered' as const,
    quantity:100,snapshot:{...details,quantity:100,variant_id:variantId,diagram:drawing,item_name:product.name,
      agreement_revision:agreementRevision,pcs_per_carton:100,carton_width_cm:23,carton_depth_cm:23,
      carton_height_cm:33,gross_weight_kg:1.38}}
  const print={...use,version,digest,artwork,key:{...target,proofId,clientId:buyer.clientId}}
  const adopted={order,master,print,product:{id:productId,deal_id:dealId}}
  const source={...adopted,viewer:buyer,deal:{id:dealId,client_id:buyer.clientId,archived_at:null},
    variant:{id:variantId,product_id:productId,...details},agreement,artwork,
    evidence:{productId,agreementId:agreement.id,seq:1,agreementRevision,line,artwork,records,
      link:{...pin,...target,proofId,digest,proof:structuredClone(proof)}}}
  const controller=new AbortController(),invalidated=controller.signal
  let current=grant
  // Even a source returning its original row after a login change must fail closed.
  const originals:CustomerPrintSource={invalidated,active:async()=>null,
    submitted:async()=>({invalidated,adopted,current:{source,print,sample:null}}),
    catalog:{read:store.read,forQuote:async()=>[{key:quote,originalId:original.id,decisionId:decision.id,packingRevision}]}}
  const resolve:ResolvePrintStudio=async()=>({product:key,variantId,source:{forProof:async()=>[current],originals}})
  // Later sales reads are bound to this proof and their own packaging grant.
  // Closing the customer reader after registration must not reopen it.
  const selection={...quote,orderId,proofId,actorId:randomUUID(),agreementId:agreement.id,agreementRevision}
  const issued=new AbortController()
  const permit={key:selection,invalidated:issued.signal,
    use:{...use,scope:'packaging-print' as const,buyer,key:print.key,draft,version,digest,preview:null}}
  let reads=0
  const registered={...originals,submitted:async(...args:Parameters<CustomerPrintSource['submitted']>)=>{
    reads++
    return originals.submitted(...args)
  }}
  assert.equal(await retainPrintMaterials(proof,registered,null),null)
  assert.equal(await retainPrintMaterials(proof,registered,{...permit,key:{...selection,proofId:previousProofId}}),null)
  assert.equal(reads,0)
  const material=await retainPrintMaterials(proof,registered,permit)
  assert.ok(material)
  const matched=await openProofMaterials(material,selection,proof)
  assert.ok(matched)
  assert.ok(matched.valid()&&await matched.recheck())
  assert.equal(matched.changes.lighting,'unknown')
  assert.equal(await material.read({...selection,actorId:randomUUID()}),null)
  assert.equal(reads,1)
  issued.abort()
  assert.equal(matched.valid(),false)
  assert.equal(await material.read(selection),null)
  const desk=bindPrintStudio(db,orderId,proofId,resolve)
  const view=await desk.studio()
  assert.equal(view.state,'quote')
  assert.ok(view.props.quoteOnly)
  assert.equal(view.props.offer.price,null)
  const request={sku,specRevision,edition:view.props.quoteEdition,quantity:101}
  const limits={purchase:false,manufacture:false,publish:false}
  const draftQuote={state:'draft',...request,unit:'個',cartons:2,partial:true,...limits}
  assert.deepEqual(await desk.readQuote(request),draftQuote)
  for(const value of [proofId,receipt.requestId,drawing.id,records[0].recordId,decision.id,digest])
    assert.ok(!JSON.stringify(view).includes(value))
  const held={state:'held',...limits}
  const pending=bindPendingStudio(db,orderId,resolve)
  assert.deepEqual(await pending.open(),{proofId,version,props:view.props})
  assert.deepEqual(await pending.readQuote(proofId,request),draftQuote)
  if(first)return
  const unavailable=bindPendingStudio(db,orderId,null)
  assert.equal(await unavailable.open(),null)
  assert.deepEqual(await unavailable.readQuote(proofId,request),held)
  assert.deepEqual(await pending.readQuote(previousProofId,request),held)
  proofs.push(proof)
  assert.equal(await pending.open(),null)
  proofs.pop()
  proof.started=true
  assert.equal(await pending.open(),null)
  proof.started=false
  const replied=bindPendingStudio(db,orderId,async(...args)=>{
    // Both the authenticated projection and the original now carry the
    // factory answer. The buyer's task is still marked for review.
    proof.history[0].decisions.push({party:'factory',verdict:'approve',basis:'寸法',at:'2026-12-01T00:03:00Z'})
    source.evidence.link.proof=structuredClone(proof)
    return resolve(...args)
  })
  assert.deepEqual(await replied.readQuote(proofId,request),held)
  assert.equal(await pending.open(),null)
  proof.history[0].decisions.pop()
  source.evidence.link.proof=structuredClone(proof)
  for(const [oid,pid] of [[randomUUID(),proofId],[orderId,previousProofId]])
    assert.deepEqual(await bindPrintStudio(db,oid,pid,resolve).studio(),{...held,props:null})
  for(const change of [{quantity:0},{quantity:12.5},{edition:'0'.repeat(64)},{sku:'other'},{price:1}])
    assert.deepEqual(await desk.readQuote({...request,...change}),held)
  companyId=randomUUID()
  assert.deepEqual(await desk.studio(),{...held,props:null})
  assert.equal(await pending.open(),null)
  companyId=buyer.clientId
  actorId=randomUUID()
  assert.deepEqual(await desk.readQuote(request),held)
  assert.deepEqual(await pending.readQuote(proofId,request),held)
  actorId=buyer.actorId
  scope=false
  assert.deepEqual(await desk.readQuote(request),held)
  scope=true
  current={...grant,materialRevision:'other'}
  assert.deepEqual(await desk.studio(),{...held,props:null})
  current={...grant,expiresAt:grant.validFrom}
  assert.deepEqual(await desk.readQuote(request),held)
  current={...grant,validFrom:'2026-01-02T00:00:00Z'}
  assert.equal((await desk.studio()).state,'quote')
  assert.deepEqual(await desk.readQuote(request),held)
  current=grant
  assert.deepEqual(await desk.readQuote(request),draftQuote)
  controller.abort()
  assert.deepEqual(await pending.readQuote(proofId,request),held)
  assert.deepEqual(await desk.readQuote(request),held)
  assert.deepEqual(await desk.studio(),{...held,props:null})
}

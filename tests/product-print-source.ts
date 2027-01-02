// Isolated #15 exercise only. #9 owns the actual test sessions, PO, proof
// history and byte storage. All catalog approvals, materials, finish, surface,
// reviewer IDs and artwork grants below are synthetic and stay in memory.
import {createHash,randomUUID} from 'node:crypto'
import {chmodSync,lstatSync,realpathSync} from 'node:fs'
import {createConnection,createServer,type Socket} from 'node:net'
import {tmpdir} from 'node:os'
import {basename,dirname,join} from 'node:path'
import {isDeepStrictEqual as same} from 'node:util'
import {PDFDocument} from 'pdf-lib'
import type {SupabaseClient} from '@supabase/supabase-js'
import {artworkDigest,artworkId,type Drawing,type Proof} from '../src/lib/process/artwork'
import {quoteArtwork,type Draft} from '../src/lib/product/artwork'
import {checkAdoptedMaster,reviewContent,sampleD1} from '../src/lib/product/catalog'
import {bindCupCatalog,type CupCatalogStore,type CupCatalogOriginal} from '../src/lib/product/catalog-adoption'
import {selectedCupLine} from '../src/lib/product/catalog-selection'
import type {CupMaterialSource} from '../src/lib/product/material-proof'
import {centred} from '../src/lib/product/placement'
import {bindCustomerPrintQuote,type PrintQuoteGrant,type ResolvePrintUpload} from '../src/lib/product/print-upload'
import {connectPrintOwner,type PrintOwner,type PrintReview} from '../src/lib/product/print-owner'
import type {ResolvePrintStudio} from '../src/lib/product/print-studio'
import type {CustomerPrintSource} from '../src/lib/product/submission'
import {paperCup} from './fixtures/standard-cup'

type Case={
  files:Pick<SupabaseClient,'rpc'|'storage'>
  staff:SupabaseClient;client:SupabaseClient;company:string;dealId:string;orderId:string;quoteId:string
  agreementId:string;variantId:string;specRevision:string;diagram:Drawing;sha:string;revisedSha:string
}
type Receipt=Parameters<ResolvePrintUpload>[1]
type StudioLookup=Parameters<ResolvePrintStudio>[1]
type Step='open'|'active'|'submitted'
type Version='V1'|'V2'
type CheckMaterials=(key:Parameters<CupMaterialSource['read']>[0],source:CupMaterialSource)=>Promise<void>
function check(ok:unknown,step:string):asserts ok{
  if(!ok)throw Error('HQ synthetic print: '+step)
}
function fixturePath(){
  const root=realpathSync(process.cwd()),folder=realpathSync(tmpdir()),run=process.env.BAO_TEST_PROJECT
  check(typeof window==='undefined'&&process.env.BAO_TEST_STACK==='isolated'&&process.env.BAO_TEST_BUILT==='1'&&
    process.env.BAO_TEST_REVIEW==='fixture'&&run&&/^bao-check-[a-f0-9]{12}$/.test(run)&&
    process.env.NEXT_PUBLIC_APP_URL==='http://127.0.0.1:3200'&&
    process.env.NEXT_PUBLIC_SUPABASE_URL==='http://127.0.0.1:56081'&&
    dirname(root)===folder&&basename(root).startsWith('bao-hq-review-')&&
    (lstatSync(folder).mode&0o077)===0,'isolated case required')
  return join(folder,run.replace('bao-check-','bao-print-'))
}

async function observe(c:Case){
  const {client,staff,company,dealId,orderId,quoteId,variantId,specRevision,agreementId,diagram}=c
  const [user,selected,po,contract,v,proofs]=await Promise.all([
    client.auth.getUser(),selectedCupLine(staff,{id:dealId,order:orderId}),
    staff.from('factory_purchase_orders').select('id,deal_id,factory_id,source_quote_id,status,quantity,snapshot')
      .eq('deal_id',dealId).eq('status','ordered').single(),
    staff.from('order_agreements').select('id,deal_id,seq,status,snapshot').eq('deal_id',dealId).eq('status','agreed').single(),
    staff.from('deal_product_variants').select('id,product_id,spec_revision,quantity_unit,specification,material,processing,print_method,print_color_count,pantone_colors,color_description,width_mm,height_mm,depth_mm,material_note,print_note,size_note,capacity_text,diameter_mm')
      .eq('id',variantId).single(),
    client.rpc('phase1_proofs',{p_order_id:orderId,p_deal_id:dealId}),
  ])
  const actorId=user.data.user?.id
  check(!user.error&&actorId&&selected&&actorId!==selected.actor&&
    !po.error&&po.data&&!contract.error&&contract.data&&!v.error&&v.data&&!proofs.error&&
    Array.isArray(proofs.data)&&proofs.data.length===1,'current assigned case and customer')
  const {key,packing,specification}=selected,proof:Proof=proofs.data[0]
  const order=po.data,agreement=contract.data,variant=v.data,s=order.snapshot
  check(key.companyId===company&&key.dealId===dealId&&key.variantId===variantId&&key.quoteId===quoteId&&
    key.specRevision===specRevision&&selected.minimumUnits===100&&key.quantity===100&&
    same(packing,{count:20,widthCm:30,depthCm:30,heightCm:30,grossKg:10})&&
    order.id===orderId&&order.factory_id===key.factoryId&&order.source_quote_id===quoteId&&
    agreement.id===agreementId&&agreement.snapshot.revision===selected.revision&&
    s.agreement_revision===selected.revision&&s.variant_id===variantId&&s.spec_revision===specRevision&&
    same(s.diagram,diagram)&&same(selected.diagram,diagram)&&same(specification,s.specification)&&
    same(variant.specification,specification)&&specification.fields.packing==='20個箱入り'&&
    variant.id===variantId&&variant.product_id===key.productId&&variant.spec_revision===specRevision&&
    variant.material==='紙'&&variant.print_color_count==='1色'&&s.material==='紙'&&s.print_color_count==='1色'&&
    variant.processing===null&&variant.print_method===null&&s.processing===null&&s.print_method===null,
    'fixed 350 ml fixture, agreed quote and 20 pc carton')
  const lines=agreement.snapshot.lines
  check(Array.isArray(lines)&&lines.length===1&&lines[0].price_revision===key.priceRevision&&
    lines[0].quote_id===quoteId&&lines[0].quantity===100&&lines[0].quantity_unit==='個','agreed line')
  check(proof.role==='client'&&proof.dealId===dealId&&proof.orderId===orderId&&proof.variantId===variantId&&
    proof.revision===specRevision&&proof.started===false&&same(proof.diagram,diagram)&&proof.label===s.item_name,
    'customer proof')
  return {facts:{viewer:{actorId,clientId:company,role:'client' as const},selected,order,agreement,variant},proof}
}
type Facts=Awaited<ReturnType<typeof observe>>['facts']

// Deliberately separate from the 100-pc catalog fixture. Build one independent
// synthetic supplier sheet, reviewed in memory before either request arrives.
async function syntheticCatalog(facts:Pick<Facts,'selected'>&{order:{id:string}}){
  const {order,selected:{key,specification,diagram}}=facts
  check(diagram,'drawing')
  const {factoryId,specRevision,productId}=key
  const sku='DEMO-CUP-350-20',basis={kind:'approved' as const,reference:'HQ synthetic paper and carton'}
  const file=await PDFDocument.create()
  const page=file.addPage()
  page.drawText('Synthetic only / SKU   ml   rim   base   height   thickness   gsm   carton   MOQ   L   W   H   gross',{size:9,y:730})
  page.drawText(sku+'   350   90   55   110   0.35   320   20   100   300   300   300   10000',{size:9,y:710})
  const pdf=await file.save(),sha256=createHash('sha256').update(pdf).digest('hex')
  const row={kind:'approved' as const,factoryId,specRevision,sku,version:'F1',page:1,row:2,sha256}
  const cells=['capacity','rim','base','height','thickness','basisWeight','unitsPerCarton','minimumUnits',
    'length','width','height','grossGrams'].map((field,i)=>({...row,column:i+2,field,legible:true,quantityUnit:'個',
      value:['350','90','55','110','0.35','320','20','100','300','300','300','10000'][i],
      unit:['ml','mm','mm','mm','mm','g/m²','個','個','mm','mm','mm','g'][i]}))
  const detail={...sampleD1,sku,specRevision,basis,material:{...sampleD1.material,sku,specRevision,basis,revision:'test-M1'}}
  const studio={shapeRevision:'test-S1',detail}
  const original:CupCatalogOriginal={id:randomUUID(),current:true,published:true,validFrom:'2026-01-01T00:00:00Z',
    expiresAt:'2100-01-01T00:00:00Z',row,pdf,reading:{from:1,to:1,cells:cells.slice(0,6)},cartonCells:cells.slice(6),
    drawing:diagram,minimumUnits:100,studio,product:{...paperCup,sku,specRevision,catalogId:productId,specification,basis},
    rights:{id:randomUUID(),factoryId,specRevision,sha256,drawingId:diagram.id,drawingDigest:diagram.sha256,status:'cleared'},
    carton:{factoryId,packing:{sku,specRevision,packingRevision:order.id,unit:'個',unitsPerCarton:20,basis,
      outerMm:{length:300,width:300,height:300},grossGrams:10000}}}
  let entry:NonNullable<Awaited<ReturnType<CupCatalogStore['read']>>>={original,decision:null}
  const adminId=randomUUID()
  const admin={auth:{getUser:async()=>({data:{user:{id:adminId}}})},
    from:()=>({select:()=>({eq:()=>({count:1,data:[{id:adminId,role:'admin'}]})})})} as unknown as SupabaseClient
  const {review}=bindCupCatalog(admin,{read:async id=>id===original.id?entry:null,forQuote:async()=>null,
    async decide(expected,decision){
      if(!same(expected,entry)||entry.decision)return 'conflict'
      entry={original,decision}
      return 'saved'
    }})
  const inspected=await review({action:'inspect',id:original.id})
  check(inspected.state==='review'&&inspected.checked.state==='checked','synthetic inspection')
  const result=await review({action:'adopt',id:original.id,reviewKey:inspected.reviewKey})
  const decision=entry.decision
  check(result.state==='adopted'&&decision,'synthetic adoption')
  const link={key,originalId:original.id,decisionId:decision.id,packingRevision:order.id}
  const materialRevision=detail.material.revision
  const master={product:original.product,detail,carton:{...original.carton,materialRevision},minimumUnits:100,diagram}
  const content=reviewContent(master,checkAdoptedMaster(master))
  check(content,'synthetic master')
  return {original:{...original,pdf:Buffer.from(pdf).toString('base64')},link,master,decision,content,
    shapeRevision:studio.shapeRevision}
}
type Catalog=Awaited<ReturnType<typeof syntheticCatalog>>

function designed(facts:Facts,catalog:Catalog,digest:string,previous?:Draft){
  const {viewer,selected:{key},order,agreement,variant}=facts
  const {master,content,decision,shapeRevision,original}=catalog
  const {dealId,productId,specRevision,factoryId,companyId}=key
  const draft={...quoteArtwork.revise(viewer,master.product,'green',previous),declared:true}
  const artwork={draft,digest,placement:centred,originalWidth:previous?32:16,originalHeight:previous?24:16}
  const pin={content,specRevision,factoryId,materialRevision:master.detail.material.revision,packingRevision:order.id,
    clientId:companyId,designId:draft.ref.id,designRevision:draft.ref.revision}
  const records=(['rights','material','drawing','packing','food'] as const).map(item=>({
    ...pin,item,state:'verified' as const,recordId:randomUUID(),reviewerId:randomUUID()}))
  const use={adoption:{decision,shapeRevision},purpose:'合成商品包装の印刷見本',
    surface:{id:randomUUID(),version:'F1',sha256:createHash('sha256').update('synthetic surface').digest('hex')},
    rights:records[0],validFrom:original.validFrom,validUntil:original.expiresAt}
  // #9 leaves these two columns null on both sides. This test-only overlay
  // represents a separate simulated finish record, never a #9 confirmation.
  const finish={processing:'マット加工',print_method:'オフセット'}
  const source={viewer,deal:{id:dealId,client_id:companyId,archived_at:null},product:{id:productId,deal_id:dealId},
    order:{...order,snapshot:{...order.snapshot,...finish}},variant:{...variant,...finish},agreement,
    master,artwork,use,activeRightsId:use.rights.recordId}
  const evidence={productId,orderId:order.id,agreementId:agreement.id,seq:agreement.seq,
    agreementRevision:agreement.snapshot.revision,line:agreement.snapshot.lines[0],artwork,records}
  return {source,evidence,pin}
}
type Design=ReturnType<typeof designed>
type Opening={design:Design;catalog:Catalog;mode:'submission'|'receipt';previousProofId:string|null}
type Reply={opening:Opening}|{active:true}|{proof:Proof}|{studio:{opening:Opening;grant:PrintQuoteGrant}}

function printCatalog({original,decision,link}:Catalog):PrintOwner['catalog']{
  return {
    read:async id=>id!==original.id?null:{original:{...original,pdf:Uint8Array.from(Buffer.from(original.pdf,'base64'))},decision},
    forQuote:async key=>same(key,link.key)?[link]:null,
  }
}

// #15 stock exercise. Only the assigned order is read from the test stack.
// The adopted sheet stays in memory, with no registration or decision method.
export async function stockCupFixture(staff:SupabaseClient,dealId:string,orderId:string){
  fixturePath()
  check(staff&&Reflect.get(staff,'supabaseUrl')?.replace(/\/$/,'')==='http://127.0.0.1:56081','isolated sales client')
  const selected=await selectedCupLine(staff,{id:dealId,order:orderId})
  check(selected&&selected.key.dealId===dealId&&selected.key.quantity===100&&selected.minimumUnits===100&&
    selected.specification.fields.capacity===350&&selected.specification.fields.packing==='20個箱入り'&&
    same(selected.packing,{count:20,widthCm:30,depthCm:30,heightCm:30,grossKg:10}),'assigned 350 ml stock fixture')
  const catalog=await syntheticCatalog({selected,order:{id:orderId}})
  return {store:printCatalog(catalog),...structuredClone({link:catalog.link,master:catalog.master})}
}

// Both ends use this same projection. Only the isolated exercise process
// holds the file reader. The web process receives neither credentials nor bytes.
function edition(input:Receipt,{source,evidence,pin}:Design,previousProofId:string|null){
  const {viewer,order,master,artwork,product,use}=source
  const {dealId,variantId,orderId,specRevision,fileId:proofId,digest,version}=input
  const key={dealId,variantId,orderId,specRevision,clientId:viewer.clientId,proofId}
  return {
    active:{...source,evidence:{...evidence,previousProofId}},
    adopted:{order,product,master,print:{...use,artwork,digest,version,key}},
    link:{...pin,dealId,variantId,orderId,proofId,digest},
  }
}

async function prepare(c:Case){
  check([c.staff,c.client,c.files].every(db=>db&&Reflect.get(db,'supabaseUrl')?.replace(/\/$/,'')===
    'http://127.0.0.1:56081'),'existing isolated clients and file reader')
  const {facts,proof}=structuredClone(await observe(c))
  check(!proof.history.length&&c.diagram.sha256===c.sha&&artworkDigest.test(c.sha)&&
    artworkDigest.test(c.revisedSha)&&c.revisedSha!==c.sha,'initial proof and fixture bytes')
  const catalog=await syntheticCatalog(facts)
  const V1=designed(facts,catalog,c.sha)
  const designs={V1,V2:designed(facts,catalog,c.revisedSha,V1.source.artwork.draft)}
  // A distinct synthetic packaging grant, fixed before upload. Neither the
  // quote permission below nor the synthetic finish overlay authorises reuse.
  const packaging=structuredClone({...designs.V2.source.use,scope:'packaging-print' as const,
    buyer:facts.viewer,draft:designs.V2.source.artwork.draft,digest:c.revisedSha,version:'V2',preview:null})
  // Independent synthetic preview permission prepared before either upload.
  // A POST, the catalog display right or a returned V1 cannot create it.
  const {original,decision,shapeRevision}=catalog
  const {product,carton,drawing,rights,studio}=original
  check(drawing&&rights&&studio,'synthetic V2 drawing and artwork scope')
  const cup={sku:product.sku,specRevision:product.specRevision}
  const permission=structuredClone({...cup,buyer:facts.viewer,decision,shapeRevision,
    purpose:'quote-preview' as const,catalogId:product.catalogId,factoryId:carton.factoryId,
    materialRevision:studio.detail.material.revision,packingRevision:carton.packing.packingRevision,
    drawing,rightsId:rights.id,use:designs.V2.source.use,current:true,published:true,
    validFrom:original.validFrom,expiresAt:original.expiresAt})
  type Item={input:Receipt;prior:Proof['history'];observed?:Proof['history'][number]
    lookup:'none'|'opened'|'verified';originals?:CustomerPrintSource}
  const receipts=new Map<Version,Item>()
  let verified:Proof['history'][number]|undefined
  async function current(){
    const now=await observe(c)
    check(same(now.facts,facts)&&same({...now.proof,history:[]},proof),'unchanged order and owner')
    return now.proof
  }
  function owner(item:Item,version:Version,registration:PrintReview['registration'],forProof?:PrintOwner['forProof']){
    const {input,prior}=item,invalidated=new AbortController().signal
    const retained=edition(input,designs[version],prior[0]?.id??null)
    const {clientId,...selected}=retained.adopted.print.key
    return connectPrintOwner(c.files,{catalog:printCatalog(catalog),forProof,async read(buyer,key){
      if(clientId!==c.company||!same(buyer,facts.viewer)||!same(key,selected)||receipts.get(version)!==item)return null
      const now=await current()
      const stored=now.history[0]?.id===input.fileId
      if(!same(stored?now.history.slice(1):now.history,prior)||(!stored&&registration!=='reserved'))return null
      return [{...retained,scope:'packaging-print',receipt:input,previous:prior,invalidated,sample:null,
        registration:stored&&registration==='reserved'?'registered':registration}]
    }})
  }
  async function read(step:Step,input:Receipt):Promise<Reply>{
    const {version,digest,actorId,dealId,variantId,specRevision,orderId,fileId,requestId}=input
    check((version==='V1'||version==='V2')&&actorId===facts.viewer.actorId&&orderId===c.orderId&&
      dealId===c.dealId&&specRevision===c.specRevision&&variantId===c.variantId&&
      artworkId.test(requestId)&&artworkId.test(fileId)&&designs[version].source.artwork.digest===digest,
      'bound submitter, order and prepared artwork')
    const latest=await current()
    const first=latest.history[0]
    const registered=first?.id===fileId
    const prior=registered?latest.history.slice(1):latest.history
    if(version==='V1')check(!prior.length,'initial history')
    else{
      const [old]=prior,decision=old?.decisions[0]
      check(verified&&prior.length===1&&same({...old,decisions:[]},verified)&&old.decisions.length===1&&
        decision.party==='client'&&decision.verdict==='return'&&decision.basis==='口径の位置を確認',
        'same V1 returned by the customer')
    }
    const seen=receipts.get(version)
    if(!seen){
      check(step==='open'&&!registered,'unregistered first observation')
      receipts.set(version,{input:structuredClone(input),prior:structuredClone(prior),lookup:'none'})
    }else check(same(seen.input,input)&&same(seen.prior,prior),'same request and displayed history')
    if(registered)check(first.version===version&&first.digest===digest&&!first.decisions.length&&
      (!seen?.observed||same(seen.observed,first)),'registered version')
    if(step==='open'){
      // A second POST in this exercise must find the first V2, including
      // the exact V1 return. It may never fall back to another submission.
      if(seen){
        check(version==='V2'&&registered&&seen.observed&&seen.lookup==='none','previously registered V2 only')
        seen.lookup='opened'
      }
      const item=receipts.get(version)
      check(item,'reserved request')
      const result=await owner(item,version,registered?'unknown':'reserved').resolve(c.client,input)
      check(result&&result!=='ordinary'&&result.companyId===c.company&&result.previousProofId===(prior[0]?.id??null)&&
        result.mode===(registered?'receipt':'submission'),'normal owner resolved this exact request')
      item.originals=result.originals
      return {opening:{catalog,design:designs[version],previousProofId:result.previousProofId,mode:result.mode}}
    }
    check(seen?.originals,'retained request')
    if(step==='active'&&!registered){
      const rows=await seen.originals.active({dealId,variantId,orderId})
      check(same(rows,[edition(input,designs[version],prior[0]?.id??null).active]),'normal pre-registration review')
      return {active:true}
    }
    check(step==='submitted'&&registered,'post-registration lookup')
    const row=await seen.originals.submitted({actorId,clientId:c.company,dealId,variantId,orderId,specRevision,proofId:fileId})
    check(row?.invalidated===seen.originals.invalidated&&!row.invalidated.aborted&&
      same(row.current?.source.evidence?.link.proof,latest),'registered file and same complete history')
    if(seen.lookup==='opened')seen.lookup='verified'
    if(!seen.observed)seen.observed=structuredClone(first)
    return {proof:latest}
  }
  // Reading a preview never reserves a request or advances the POST's
  // receipt state. Only a V2 previously read back by the customer qualifies.
  async function readStudio(key:StudioLookup):Promise<Reply>{
    const item=receipts.get('V2')
    check(verified&&item?.observed&&item.lookup==='verified'&&item.originals&&
      !item.originals.invalidated.aborted&&item.prior[0]?.id===verified.id&&
      same(key,{buyer:facts.viewer,dealId:c.dealId,orderId:c.orderId,proofId:item.input.fileId}),
      'same customer and registered V2')
    const latest=await current()
    check(same(latest.history,[item.observed,...item.prior]),'unchanged current V2')
    const previousProofId=verified.id
    const grant:PrintQuoteGrant={...permission,receipt:structuredClone(item.input),previousProofId}
    return {studio:{grant,opening:{catalog,design:designs.V2,previousProofId,mode:'receipt'}}}
  }
  async function verify(version:Version,id:string,materials?:CheckMaterials){
    const currentProof=await current(),item=receipts.get(version)
    check(item?.observed&&id===item.input.fileId&&same(currentProof.history,[item.observed,...item.prior]),
      'route and existing customer proof agree')
    check(item.lookup===(version==='V1'?'none':'verified'),'V2 rechecked through receipt only')
    if(version==='V1'){
      verified=structuredClone(item.observed)
      return
    }
    check(verified&&verified.id===item.prior[0]?.id&&item.observed.digest===c.revisedSha,'registered V2 after V1')
    const {dealId,variantId,orderId,specRevision}=c
    const result=await readStudio({buyer:facts.viewer,dealId,orderId,proofId:id})
    check('studio' in result,'retained preview permission')
    const {grant}=result.studio
    const selected={dealId,variantId,orderId,specRevision,proofId:id}
    // Reuse only the submitted lookup. Never reopen an upload or retry a write.
    const bind=()=>owner(item,version,'registered',async(buyer,key,proof)=>
      same(buyer,grant.buyer)&&same(key,cup)&&same(proof,selected)?[grant]:null).quote(c.client,selected)
    const preview=await (await bind()).studio(cup)
    check(preview.state==='quote'&&preview.props.quoteOnly&&preview.props.offer.price===null&&
      same(preview.props.scope,facts.viewer)&&!preview.purchase&&!preview.manufacture&&!preview.publish,
      'V2 customer quote preview only')
    const ask={...cup,edition:preview.props.quoteEdition,quantity:101}
    const restricted={purchase:false,manufacture:false,publish:false}
    check(same(await bindCustomerPrintQuote(c.client,selected).readQuote(ask),{state:'held',...restricted}),
      'no estimate without independent originals')
    const draft=await (await bind()).readQuote(ask)
    check(same(draft,{state:'draft',...ask,unit:'個',cartons:6,partial:true,...restricted}),
      'unsent V2 estimate keeps 101 units, five full cartons and one partial')
    if(materials){
      const ref={...selected,clientId:c.company}
      const key={...facts.selected.key,actorId:facts.selected.actor,orderId,proofId:id,
        agreementId:c.agreementId,agreementRevision:facts.selected.revision}
      const registered=item.originals
      check(registered,'retained V2 lookup')
      await materials({...key},{catalog:registered.catalog,async read(selection){
        if(!same(selection,key))return null
        const row=await registered.submitted({...ref,actorId:facts.viewer.actorId})
        if(!row?.adopted||!row.current?.print||!same(row.current.source.viewer,packaging.buyer)||
          !same(row.current.print,row.adopted.print)||row.invalidated!==registered.invalidated)return null
        const {artwork,...print}=row.adopted.print
        const adopted={...print,scope:packaging.scope,buyer:facts.viewer,draft:artwork.draft,preview:null}
        return {key,adopted,current:{...packaging,key:ref},invalidated:row.invalidated}
      }})
    }
    check(same(await current(),currentProof)&&item.lookup==='verified','unchanged proof and original order after estimate')
  }
  // Keep the supplier edition from before the two proofs for a later
  // sales inspection of this exact PO. No customer grant travels with it.
  const purchase=structuredClone({actorId:facts.selected.actor,orderId:c.orderId,
    agreementRevision:facts.selected.revision,link:catalog.link,product:catalog.master.product,
    packing:catalog.master.carton.packing,original:catalog.original,decision:catalog.decision})
  return {read,studio:readStudio,verify,purchase}
}
type Read=Awaited<ReturnType<typeof prepare>>['read']

// Private one-run IPC. Each check returns facts only. Never send credentials,
// actual images, a service client or a write operation across this channel.
async function receive(socket:Socket,limit:number){
  let text=''
  socket.setTimeout(15000,()=>socket.destroy())
  socket.setEncoding('utf8')
  for await(const chunk of socket){
    text+=chunk
    check(text.length<=limit,'bounded private message')
  }
  return JSON.parse(text)
}
export async function servePrintCase(c:Case){
  const path=fixturePath()
  const {read,studio,verify,purchase}=await prepare(c)
  const server=createServer({allowHalfOpen:true},async socket=>{
    try{
      const {step,input}=await receive(socket,2048)
      const reply=step==='studio'?await studio(input):await read(step,input)
      socket.end(JSON.stringify(reply))
    }catch{socket.destroy()}
  })
  await new Promise<void>((resolve,reject)=>{
    server.once('error',reject)
    server.listen(path,()=>resolve())
  })
  chmodSync(path,0o600)
  return {verify,purchase,close:()=>new Promise<void>((resolve,reject)=>server.close(err=>err?reject(err):resolve()))}
}

async function ask(message:{step:Step;input:Receipt}|{step:'studio';input:StudioLookup}){
  const path=fixturePath()
  const stat=lstatSync(path)
  check(stat.isSocket()&&(stat.mode&0o077)===0,'private socket')
  const socket=createConnection(path)
  try{
    socket.end(JSON.stringify(message))
    const result:Reply=await receive(socket,256*1024)
    check(result,'prepared originals')
    return result
  }finally{socket.destroy()}
}
const request:Read=(step,input)=>ask({step,input})

function resolveOriginals(read:Read,input:Receipt,opening:Opening){
  const {catalog,design,mode,previousProofId}=opening
  const {active,adopted,link}=edition(input,design,previousProofId)
  const {dealId,variantId,orderId,actorId}=input
  const {clientId}=active.viewer
  if(active.viewer.actorId!==actorId||active.artwork.digest!==input.digest)return null
  const invalidated=new AbortController().signal
  const originals:CustomerPrintSource={invalidated,catalog:printCatalog(catalog),
    async active(key){
      if(mode!=='submission'||!same(key,{dealId,variantId,orderId}))return null
      const now=await read('active',input)
      return 'active' in now&&now.active?[active]:null
    },
    async submitted(key){
      if(!same(key,{...adopted.print.key,actorId}))return null
      const now=await read('submitted',input)
      if(!('proof' in now))return null
      const submitted={...active,evidence:{...active.evidence,link:{...link,proof:now.proof}}}
      return {invalidated,adopted,current:{source:submitted,print:adopted.print,sample:null}}
    }}
  return {companyId:clientId,mode,previousProofId,originals}
}

function resolveFrom(read:Read):ResolvePrintUpload{
  return async(db,input)=>{
    const {data,error}=await db.auth.getUser()
    if(error||!data.user||data.user.id!==input.actorId)return null
    const result=await read('open',input)
    if(!('opening' in result))return null
    return resolveOriginals(read,input,result.opening)
  }
}
export const resolvePrintUpload=resolveFrom(request)

// The socket sees only the IDs selected on the server. Actual storage and
// the registered file reads stay with #9 in the isolated exercise process.
export const resolvePrintStudio:ResolvePrintStudio=async(db,key)=>{
  const {dealId,orderId,proofId,buyer:{actorId,clientId}}=key
  const input:StudioLookup={dealId,orderId,proofId,buyer:{role:'client',actorId,clientId}}
  if(typeof window!=='undefined'||!same(input,key)||
     ![dealId,orderId,proofId,actorId,clientId].every(id=>typeof id==='string'&&artworkId.test(id)))return null
  const {data,error}=await db.auth.getUser()
  if(error||!data.user||data.user.id!==actorId)return null
  const result=await ask({step:'studio',input})
  if(!('studio' in result))return null
  const {opening,grant}=result.studio
  const {receipt,sku,specRevision}=grant
  if(!same(grant.buyer,key.buyer)||receipt.version!=='V2'||receipt.fileId!==key.proofId||
     receipt.orderId!==key.orderId||receipt.dealId!==key.dealId||receipt.actorId!==key.buyer.actorId||
     receipt.specRevision!==specRevision||!grant.previousProofId||grant.previousProofId!==opening.previousProofId||
     opening.mode!=='receipt')return null
  const retained=resolveOriginals(request,receipt,opening)
  if(!retained||retained.companyId!==key.buyer.clientId)return null
  const {variantId}=receipt,product={sku,specRevision}
  const selected={dealId,orderId,proofId,variantId,specRevision}
  return {product,variantId,source:{originals:retained.originals,async forProof(buyer,item,proof){
    return same(buyer,key.buyer)&&same(item,product)&&same(proof,selected)?[grant]:null
  }}}
}

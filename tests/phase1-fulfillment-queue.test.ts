import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import React from 'react'
import * as jsx from 'react/jsx-runtime'
import { renderToStaticMarkup } from 'react-dom/server'
import { PDFDocument, rgb } from 'pdf-lib'
import fontkit from '@pdf-lib/fontkit'
import * as queue from '../src/lib/shipping/queue'
import * as warehouseAccess from '../src/lib/warehouse/access'
import * as types from '../src/lib/shipping/types'
import * as legacyWork from '../src/lib/shipping/partner-work'
import type { ShippingAudience, ShippingOrder } from '../src/lib/shipping/queue'

const plan={
  id:'plan',shipping_ref:'S-1',quantity:20,updated:'2026-12-24T20:00:00Z',delivered:true,
  history:['domestic'],next:null,accepted:8,held:0,document:false,
}
const order:ShippingOrder={id:'po',actor:'client',quantity:100,item_name:'ロールフィルム',unit:'巻',proof:null,plans:[plan]}
const proof:ShippingOrder={...order,id:'proof',proof:'review',plans:[]}
const legacyOrder={id:'old',number:'Old',item_name:'従来品',deal_id:'deal'}
const legacy={actor:'client',order:legacyOrder,plans:[{id:'legacy-plan',quantity:20,created_at:'2026-01-01',snapshot:{},events:[],received_quantity:0}]}

function moduleUnderTest<T>(path:string,modules:Record<string,unknown>,globals:Record<string,unknown>={}) {
  const output={}
  const compiled=ts.transpileModule(readFileSync(path,'utf8'),{
    compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,jsx:ts.JsxEmit.ReactJSX},
  })
  runInNewContext(compiled.outputText,{...globals,exports:output,require:(name:string)=>{
    if (!Object.hasOwn(modules,name)) assert.fail('Unexpected dependency '+name)
    return modules[name]
  }})
  return output as T
}

test('typed rows retain units and separate pre-manufacturing actions from physical shipments',()=>{
  const rows=queue.shippingRows('client',[proof,order])
  assert.equal(rows[0].planId,null)
  assert.match(rows[0].label,/校正版を確認/)
  assert.equal(rows[1].planId,'plan')
  assert.match(rows[1].label,/残り 12巻/)
  for (const row of [{...order,unit:'箱'},{...order,actor:'factory'},{...order,plans:[plan,plan]},
    {...order,plans:[{...plan,held:14}]}]) assert.equal(queue.shippingOrders('client',[row]),null)
  assert.equal(queue.shippingOrders('client',[order,order]),null)
  assert.equal(queue.shippingOrders('logistics',[{...proof,actor:'logistics',proof:null}]),null)
})

type Props={params:Promise<{id:string}>;searchParams:Promise<{plan?:string|string[];order?:string}>}
type Page={default:(props:Props)=>Promise<React.ReactElement>}
const visual=(name:string)=>({orderId,planId,audience,selectedPlan}:Record<string,string>)=>
  React.createElement('div',null,[name,audience,orderId,planId??selectedPlan].filter(Boolean).join('/'))
const pageModules={
  'react/jsx-runtime':jsx,'next/link':{default:'a'},'next/navigation':{notFound:()=>assert.fail('access denied')},
  '@/components/external/portal-shell':{PortalShell:({children}:{children:React.ReactNode})=>children},
  '@/components/external/factory-language':{FactoryText:()=>null,RetryFactoryRead:()=>null},
  '@/components/process/artwork-panel':{ProofPanel:visual('proof')},
  '@/components/fulfillment/panel':{FulfillmentPortal:visual('portal'),FulfillmentPanel:visual('staff')},
  '@/components/shipping/shipment-panel':{ShipmentPanel:visual('legacy')},
  '@/lib/shipping/queue':queue,
}

test('customer, carrier and factory routes carry the exact PO and plan; invalid owner/plan never opens another screen',async()=>{
  let response:unknown=[order],denied=false,legacyReads=0
  const db={rpc:async(name:string)=>{
    assert.equal(name,'phase1_shipping_queue')
    return {data:response,error:denied}
  }}
  const detail=moduleUnderTest('src/lib/shipping/detail.ts',{
    './queue':queue,'@/lib/supabase/server':{createClient:async()=>db},
    '@/lib/actions/shipment-workflow':{getShipmentWorkflow:async()=>{legacyReads++;return legacy}},
  })
  let access:{data:unknown;error:boolean}={data:{kind:'shipping',clients:[]},error:false}
  const navigation=moduleUnderTest('src/lib/warehouse/navigation.ts',{
    './access':warehouseAccess,
    '@/lib/supabase/server':{createClient:async()=>({rpc:async(name:string)=>{
      assert.equal(name,'phase1_warehouse_directory')
      return access
    }})},
  })
  const page=(path:string)=>moduleUnderTest<Page>('src/app/'+path+'/page.tsx',{...pageModules,
    '@/components/external/portal-shell':{PortalShell:({children,deliveryOnly}:{children:React.ReactNode;deliveryOnly?:boolean})=>
      React.createElement('div',{'data-delivery':deliveryOnly?'only':'all'},children)},
    '@/lib/warehouse/navigation':navigation,'@/lib/shipping/detail':detail})
  const paths={client:'portal/shipments/[id]',factory:'factory/orders/[id]/shipping',logistics:'logistics/shipments/[id]'}
  for (const actor of ['client','logistics','factory'] as ShippingAudience[]) {
    const target=page(paths[actor])
    const render=async (id:string,planId?:string|string[])=>renderToStaticMarkup(
      await target.default({params:Promise.resolve({id}),searchParams:Promise.resolve({plan:planId})}))
    response=[{...order,actor}]
    const html=await render('po','plan')
    assert.match(html,new RegExp('portal/'+actor+'/po/plan'))
    assert.equal(html.includes('proof/client/po'),actor==='client')
    assert.equal(html.includes('data-delivery="only"'),actor==='logistics')
    if (actor==='logistics') {
      access={data:{kind:'warehouse',clients:[]},error:false}
      assert.match(await render('po','plan'),/data-delivery="all"/)
      access={data:{kind:'shipping',clients:[{company_name:'Unexpected'}]},error:false}
      await assert.rejects(render('po','plan'),/物流の担当範囲/)
      access={data:{kind:'shipping',clients:[]},error:true}
      await assert.rejects(render('po','plan'),/物流の担当範囲/)
      access={...access,error:false}
    }
    assert.doesNotMatch(html,/legacy/)
    for (const invalid of ['', 'foreign',['plan','plan']]) assert.match(await render('po',invalid),/role="alert"/)
    assert.match(await render('foreign'),/role="alert"/)
    response=[proof]
    const before=await render('proof')
    if (actor==='client') {
      assert.match(before,/proof\/client\/proof/)
      assert.doesNotMatch(before,/portal\/client/)
    } else assert.match(before,/role="alert"/)
    denied=true
    response=[]
    assert.match(await render('old'),/role="alert"/)
    denied=false
    assert.equal(legacyReads,0)
    const old=await render('old','legacy-plan')
    if (actor==='client') assert.match(old,/legacy\/legacy-plan/)
    else assert.match(old,/role="alert"/)
    legacyReads=0
  }
})

test('staff direct link and legacy order selection cannot cross post-order ledgers',async()=>{
  const orders=[{id:'po',status:'ordered',snapshot:{spec_revision:'v'}},{...legacyOrder,status:'ordered',snapshot:{}}]
  let legacyReads=0
  const target=moduleUnderTest<Page>('src/app/(main)/deals/[id]/shipping/page.tsx',{
    ...pageModules,'@/lib/supabase/server':{createClient:async()=>({})},
    '@/lib/actions/deal-access':{requireSalesAccess:async()=>null},'@/lib/actions/factory-orders':{listFactoryOrders:async()=>({orders})},
    '@/lib/actions/shipment-workflow':{getShipmentWorkflow:async()=>{legacyReads++;return {...legacy,actor:'staff'}}},
  })
  const render=async (order?:string,plan?:string)=>renderToStaticMarkup(await target.default({
    params:Promise.resolve({id:'deal'}),searchParams:Promise.resolve({order,plan})}))
  assert.match(await render('po','plan'),/staff\/po\/plan/)
  assert.match(await render(undefined,'plan'),/role="alert"/)
  assert.match(await render('other','plan'),/role="alert"/)
  assert.equal(legacyReads,0)
  assert.match(await render('old','legacy-plan'),/legacy\/legacy-plan/)
  assert.match(await render('old','plan'),/role="alert"/)
})

test('combined customer list links to proofs and plans once; only legacy rows need a context read',async()=>{
  let reads=0
  const db={rpc:async (name:string,input:{p_order_id:string})=>{
    if (name==='phase1_shipping_queue') return {data:[order,proof]}
    if (name==='my_shipment_orders') return {data:[legacyOrder,{id:order.id}]}
    assert.equal(name,'shipment_context')
    assert.equal(input.p_order_id,'old')
    reads++
    return {data:legacy}
  }}
  const {PartnerShipments}=moduleUnderTest<{PartnerShipments:(input:{actor:string})=>Promise<React.ReactElement>}>(
    'src/components/shipping/partner-shipments.tsx',{
      ...pageModules,'@/lib/supabase/server':{createClient:async()=>db},
      '@/lib/shipping/partner-work':legacyWork,'lucide-react':{ArrowUpRight:()=>null},
      '@/components/ui/searchable-collection':{SearchableCollection:({rows}:{rows:{content:React.ReactNode}[]})=>
        React.createElement('div',null,...rows.map(r=>r.content))},
    })
  const html=renderToStaticMarkup(await PartnerShipments({actor:'client'}))
  assert.equal(reads,1)
  assert.equal(html.match(/\/shipments\/po\?plan=plan/g)?.length,1)
  assert.match(html,/\/shipments\/proof"/)
  assert.match(html,/\/shipments\/old\?plan=legacy-plan/)
  assert.match(html,/20巻/)
  assert.match(html,/20個/)
})

const issued:types.DeliverySnapshot={
  plan_id:'plan',client_id:'client',quantity:20,quantity_unit:'巻',customer_name:'確定したお客様',
  item_name:'ロールフィルム',received_on:'2026-12-22',issued_at:'2026-12-23T00:00:00Z',
  order_no:'Private PO',shipping_ref:'JP-3',number:'DLV-3',destination_address:'住所',recipient:'受領者',issuer:{name:'発行者'},
}
test('real PDF draws the agreed recipient, unit and shipment reference, preserving historical piece notes',async()=>{
  const lines:string[]=[]
  const create=async()=>{
    const pdf=await PDFDocument.create()
    const add=pdf.addPage.bind(pdf)
    pdf.addPage=(size)=>{
      // pdf-lib performs host-realm instanceof checks on page dimensions.
      const page=add(Array.isArray(size)?[size[0],size[1]]:size),draw=page.drawText.bind(page)
      page.drawText=(text,options)=>{ lines.push(text);draw(text,options) }
      return page
    }
    return pdf
  }
  const {deliveryNotePDF}=moduleUnderTest<{deliveryNotePDF:(s:types.DeliverySnapshot)=>Promise<Uint8Array>}>(
    'src/lib/pdf/delivery-note.ts',{
      'pdf-lib':{PDFDocument:{create},rgb},'@pdf-lib/fontkit':{default:fontkit},
      'node:fs/promises':{readFile},'node:path':{join},'@/lib/shipping/types':types,
    },{process:{cwd:()=>process.cwd()},Date})
  const bytes=await deliveryNotePDF(issued)
  assert.equal(Buffer.from(bytes).subarray(0,4).toString(),'%PDF')
  assert.ok(lines.includes('確定したお客様 御中'))
  assert.ok(lines.includes('便番号 JP-3'))
  assert.match(lines.join(' '),/納品数量 20巻/)
  assert.doesNotMatch(lines.join(' '),/Private PO|20個/)
  await assert.rejects(deliveryNotePDF({...issued,quantity_unit:undefined}),/数量単位/)
  lines.length=0
  await deliveryNotePDF({...issued,quantity_unit:undefined,shipping_ref:undefined})
  assert.match(lines.join(' '),/納品数量 20個/)
})

test('draft note uses the frozen document and a plan-specific link; inconsistent recipient or units stop before sending',async()=>{
  const shipment={order_id:'po',client_id:'client',quantity:20,snapshot:{phase1:true,quantity_unit:'巻'}}
  const doc={snapshot:{...issued},document_number:issued.number}
  const db={from:(table:string)=>{
    const row=table==='shipment_plans'?shipment:table==='shipment_delivery_documents'?doc:table==='clients'?{email:'client@example.test'}:null
    const q={select:()=>q,eq:()=>q,single:async()=>({data:row}),maybeSingle:async()=>({data:row})}
    return q
  }}
  type Preview=(plan:string,key:string)=>Promise<{preview?:{body:string};error?:string}>
  const {previewShipmentMail}=moduleUnderTest<{previewShipmentMail:Preview}>('src/lib/actions/shipment-workflow.ts',{
    '@/lib/process/mail-transport':{submitReservedMail:()=>assert.fail('A preview cannot send mail')},
    '@/lib/supabase/server':{createClient:async()=>db},'./deal-access':{requireSalesAccess:async()=>null},
    './workflow-recovery':{},'next/cache':{},'node:crypto':{createHash},'@/lib/shipping/types':types,
    '@/lib/pdf/delivery-note':{deliveryNotePDF:async()=>Buffer.from('fixture')},
  },{URL,fetch:()=>assert.fail('No delivery permitted'),process:{env:{
    NEXT_PUBLIC_APP_URL:'http://127.0.0.1:3200',RFQ_MAIL_FROM:'test@example.test',RESEND_API_KEY:'fixture',
  }}})
  for(const unit of ['個','巻','m','kg'] as const){
    doc.snapshot.quantity_unit=shipment.snapshot.quantity_unit=unit
    const result=await previewShipmentMail('plan','delivery')
    const text=result.preview?.body
    assert.ok(text?.includes('確定したお客様 御中'))
    assert.ok(text?.includes('20'+unit+' / 顧客受領日'))
    assert.ok(text?.includes('/portal/shipments/po?plan=plan'))
  }
  assert.ok((await previewShipmentMail('plan','milestone')).error)
  for(const wrong of [{customer_name:''},{client_id:'other'},{plan_id:'other'},{quantity_unit:undefined},{quantity:3}]){
    doc.snapshot={...issued,quantity_unit:'kg',...wrong}
    assert.ok((await previewShipmentMail('plan','delivery')).error)
  }
})

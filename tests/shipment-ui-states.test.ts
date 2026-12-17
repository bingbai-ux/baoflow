import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {runInNewContext} from 'node:vm'
import ts from 'typescript'
import React from 'react'
import * as factoryLanguage from '../src/lib/hooks/use-factory-text'
import * as jsx from 'react/jsx-runtime'
import {renderToStaticMarkup} from 'react-dom/server'
import {partnerWork,partnerRows} from '../src/lib/shipping/partner-work'
import {milestoneNames,nextMilestone,type ShipmentContext,type ShipmentPlan} from '../src/lib/shipping/types'
const exports:any={}
const modules: Record<string, unknown> = {
  react:React,
  'react/jsx-runtime':jsx,
  'next/navigation':{useRouter:()=>({refresh(){}})},
  '@/lib/hooks/use-workflow-request':{useWorkflowRequest:()=>({ready:true,recovered:null,error:null})},
  '@/lib/hooks/use-factory-text':factoryLanguage,
  '@/lib/shipping/types':{milestoneNames,nextMilestone},
  '@/lib/shipping/partner-work':{partnerWork},
  '@/lib/actions/shipment-workflow':{},
}
runInNewContext(ts.transpileModule(readFileSync('src/components/shipping/shipment-panel.tsx','utf8'),{
  compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,jsx:ts.JsxEmit.ReactJSX},
}).outputText,{exports,require:(name:string)=>{
  if (!Object.hasOwn(modules,name)) throw Error(`Missing shipment test dependency ${name}`)
  return modules[name]
}})
const base:ShipmentContext={actor:'staff',deal_status:'in_production',order:{id:'order',deal_id:'deal',number:'Synthetic PO',quantity:100,item_name:'Synthetic package'},ship_ready:true,plans:[],options:{partners:[],actors:[],customer_default:null},saved_destination:null,tracking_integration:false,today:'2026-10-01'}
const plan:ShipmentPlan={id:'plan',quantity:100,created_at:'2026-10-01',snapshot:{method:'sea',food_required:false,food_basis:'Synthetic verified non-food',china_address:'Synthetic China address',china_source:'Synthetic verified',partner_name:'Synthetic logistics',destination_address:'Synthetic destination',destination_source:'manual',recipient:'Synthetic recipient',phone:'000000000',item_name:'Synthetic package'},events:[],received_quantity:0,receipts:[],document:null}
const render=(c:ShipmentContext)=>renderToStaticMarkup(React.createElement(exports.ShipmentPanel,{context:c}))
test('配送一覧は自社の担当便だけで組み立て、受領は配達後に案内する',()=>{
 const context={...base,actor:'logistics' as const,plans:[plan]}
 assert.equal(partnerRows('logistics','other',context),null)
 assert.equal(partnerRows('client','order',context),null)
 assert.equal(partnerRows('logistics','order',context)?.[0].label,'工場の発送待ち')
 const arrived={...plan,events:[{id:'1',kind:'japan_arrived' as const,occurred_at:'2026-12-09',tracking_number:'S1'}]}
 assert.equal(partnerWork('logistics',arrived,false).label,'運営の確認待ち')
 assert.equal(partnerWork('logistics',arrived,true).priority,0)
 assert.equal(partnerWork('client',arrived,true).label,'配送中')
 const finished={...plan,events:[{...arrived.events[0],kind:'carrier_delivered' as const}]}
 assert.equal(partnerWork('logistics',finished,true).label,'配達済み')
 assert.equal(partnerWork('client',{...finished,received_quantity:91},true).label,'受領を確認　残り 9個')
 assert.equal(partnerWork('client',{...finished,received_quantity:100},true).label,'受領済み')
 assert.doesNotMatch(JSON.stringify(partnerRows('logistics','order',context)),/Synthetic destination|Synthetic recipient|000000000/)
})
const primary=(html:string)=>[...html.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)].filter(m=>m[1].includes('bg-[#E9F056]')).map(m=>m[2])
test('staff priority follows prepare → actual dispatch reflection → received document → PDF/mail → completed; one main action even when global status lags',()=>{
 const shipped={...plan,events:[{id:'event',kind:'factory_dispatched' as const,occurred_at:'2026-10-01',tracking_number:'Synthetic'}]},document={id:'doc',number:'Synthetic DLV',mail_status:null}
 for(const [context,label] of [[base,'この固定版で発送計画を保存する'],[{...base,plans:[shipped]},'全便の実発送を案件へ反映'],[{...base,deal_status:'shipped',plans:[{...shipped,received_quantity:100}]},'顧客受領版の納品書を発行する'],[{...base,deal_status:'shipped',plans:[{...shipped,received_quantity:100,document}]},'納品書メールの送付内容を確認する'],[{...base,plans:[{...shipped,received_quantity:100,document}]},'全便の実発送を案件へ反映'],[{...base,deal_status:'shipped',plans:[{...shipped,received_quantity:100,document:{...document,mail_status:'accepted'}}]},'全受領・納品書を確認して案件完了']] as [ShipmentContext,string][]){assert.deepEqual(primary(render(context)),[label])}
 const completed=render({...base,deal_status:'delivered',plans:[{...shipped,received_quantity:100,document:{...document,mail_status:'accepted'}}]});assert.deepEqual(primary(completed),[]);assert.match(completed,/次の対応\s*完了：納品書・送付受付を保存済み/)
})
test('customer awaits real carrier delivery; factory and logistics see only their next fact input; arrival removes obsolete ETA prompt',()=>{
 const dispatched={...plan,events:[{id:'event',kind:'factory_dispatched' as const,occurred_at:'2026-10-01',tracking_number:'Synthetic'}]}
 assert.deepEqual(primary(render({...base,actor:'factory',plans:[plan]})),['この内容で記録する']);assert.deepEqual(primary(render({...base,actor:'logistics',plans:[dispatched]})),['この内容で記録する']);assert.deepEqual(primary(render({...base,actor:'client',plans:[dispatched]})),[])
 const delivered={...dispatched,events:[...dispatched.events,{id:'arrived',kind:'japan_arrived' as const,occurred_at:'2026-10-01',tracking_number:'Synthetic'},{id:'delivered',kind:'carrier_delivered' as const,occurred_at:'2026-10-01',tracking_number:'Synthetic'}]};const html=render({...base,actor:'client',plans:[delivered]});assert.deepEqual(primary(html),['今回の実受領を記録する']);assert.doesNotMatch(html,/到着予定日は未確認/)
})

test('中国語の工場画面は工場の発送だけを案内し、顧客の配送先を見せない',()=>{
  function factory(order:ShipmentContext) {
    return renderToStaticMarkup(React.createElement(factoryLanguage.FactoryLanguageContext.Provider, {value:'zh-CN'},
      React.createElement(exports.ShipmentPanel,{context:{...order,actor:'factory'}})))
  }
  const current = factory({...base,plans:[plan]})
  assert.deepEqual(primary(current),['确认并登记'])
  assert.match(current,/工厂：从工厂发往中国物流中心/)
  assert.match(current,/中国收货地址/)
  assert.doesNotMatch(current,/Synthetic destination|Synthetic recipient|000000000/)
  const waiting = factory({...base,ship_ready:false,plans:[plan]})
  assert.deepEqual(primary(waiting),[])
  assert.match(waiting,/等待 BAO 核对发货条件/)
  const dispatched = {...plan,events:[{id:'event',kind:'factory_dispatched' as const,occurred_at:'2026-10-01',tracking_number:'Synthetic'}]}
  const after = factory({...base,plans:[dispatched]})
  assert.deepEqual(primary(after),[])
  assert.match(after,/物流方：中国物流中心收货/)
  assert.doesNotMatch(after,/Synthetic destination|Synthetic recipient|000000000/)
})

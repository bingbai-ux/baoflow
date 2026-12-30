import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import React from 'react'
import * as jsx from 'react/jsx-runtime'
import { renderToStaticMarkup } from 'react-dom/server'
import * as view from '../src/lib/fulfillment/model'
import type { DeliveryPlan, Order, StaffOrder } from '../src/lib/fulfillment/model'

// Exercise the actual role-specific form rendering without starting a server.
const modules:Record<string,unknown>={
  react:React,'react/jsx-runtime':jsx,'next/link':{default:'a'},
  '@/lib/fulfillment/model':view,'@/lib/actions/shipment-workflow':{},'@/lib/actions/factory-qc':{},
  '@/lib/factory-workflow/qc-types':{},'@/lib/supabase/client':{},
}
for(const file of ['form','delivery-mail','portal','preparation','plan']){
  const compiled=ts.transpileModule(readFileSync(`src/components/fulfillment/${file}.tsx`,'utf8'),{
    compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,jsx:ts.JsxEmit.ReactJSX},
  })
  const output:Record<string,unknown>={}
  runInNewContext(compiled.outputText,{exports:output,require:(name:string)=>{
    if (!Object.hasOwn(modules,name)) throw Error(`Unexpected test dependency ${name}`)
    return modules[name]
  }})
  modules['./'+file]=output
}
const render=(module:string,name:string,props:Record<string,unknown>)=>{
  const components=modules['./'+module] as Record<string,React.ComponentType<Record<string,unknown>>>
  return renderToStaticMarkup(React.createElement(components[name],{...props,save:()=>assert.fail('GET wrote a record')}))
}
const plan:DeliveryPlan={
  id:'plan',shipping_ref:'Batch 1',quantity:40,cartons:2,method:'sea',legs:[],reports:[],actions:[],
}
const base:Order={id:'o',item_name:'Synthetic rolls',unit:'巻',plans:[plan]}
const staff:StaffOrder={
  ...base,quantity:100,deal_id:'deal',deal_status:'in_production',spec_revision:'revision',
  food:null,inspection_required:true,lots:[],approved:100,reserved:0,qc_current:true,ship_ready:true,
  production:true,actors:[],valid_labels:[],submission_id:'sub',qc_version:1,
}
test('release readiness shows missing prerequisites and accounts for warehouse reservations',()=>{
  const initial=view.readiness(staff)
  assert.equal(initial.next,'food')
  const blockers=render('preparation','Dispatch',{order:staff})
  assert.match(blockers,/食品適合/)
  assert.match(blockers,/ラベル貼付写真/)
  assert.doesNotMatch(blockers,/この便の出荷を承認/)
  const o:StaffOrder={
    ...staff,reserved:80,food:{approved:true} as StaffOrder['food'],actors:[{id:'assigned',partner_id:'company',name:'Carrier'}],
    lots:[{id:'lot',code:'L1',quantity:100,remaining:40,physical_check:'Synthetic'}],valid_labels:['label'],
  }
  assert.equal(view.readiness(o).available,20)
  assert.equal(view.readiness(o).next,'release')
  const html=render('preparation','Dispatch',{order:o})
  assert.match(html,/今回の出荷数（巻）/)
  assert.match(html,/集荷予定日/)
  assert.equal(html.match(/閲覧・報告期限/g)?.length,4)
  assert.doesNotMatch(html,/checked=""/)
})
test('strict quantity and current assignment handling, no implicit unit conversion or expiry',()=>{
  for(const value of ['','00','0','-1','1.5','1e4','12kg','2147483648','３']) assert.throws(()=>view.parseCount(value))
  assert.equal(view.parseCount('0',true),0)
  const data=new FormData()
  data.set('actor','a')
  data.set('due','2027-01-09')
  data.set('expires','2027-01-08')
  const people=[{id:'a',partner_id:'current',name:'Synthetic'}]
  assert.throws(()=>view.legAssignment(data,people))
  data.set('expires','2027-01-09')
  data.set('partner_id','wrong')
  assert.equal(view.legAssignment(data,people).partner_id,'current')
  assert.throws(()=>view.legAssignment(data,[]))
})
test('receipt screen only opens after actual delivery, keeps rejected goods out of accepted totals',()=>{
  const pending:DeliveryPlan={...plan,accepted:0,open:[],actions:[{kind:'out_for_delivery',segment:'domestic',mine:false}]}
  const shown=(p:DeliveryPlan)=>render('plan','PlanView',{order:{...base,plans:[p]},actor:'client'})
  assert.doesNotMatch(shown(pending),/今回の受領日/)
  const held:DeliveryPlan={...plan,reports:[{kind:'carrier_delivered',occurred_at:'2026-12-29T01:00:00Z'}],accepted:9,
    open:[{id:'defect',defective:1,received_on:'2026-12-30',evidence:'Folded rim'}]}
  assert.deepEqual(view.inspectionTotals(held),{remaining:30,held:1,complete:false})
  assert.equal(view.priorityPlan('client',[pending,held]),held)
  const html=shown(held)
  assert.match(html,/良品（巻）/)
  assert.match(html,/不良保留中 1巻/)
  assert.match(html,/再検収/)
  assert.doesNotMatch(html,/納品書を発行|送付先と内容/)
})
test('a factory must see its own release and Chinese action, a carrier sees only assigned recording controls',()=>{
  const ready:DeliveryPlan={...plan,dispatch_ready:true,actions:[{kind:'factory_dispatched',segment:'factory',mine:true}]}
  const display=(actor:string,p:DeliveryPlan)=>render('plan','PlanView',{order:{...base,plans:[p]},actor})
  const first=display('factory',ready)
  assert.match(first,/40卷/)
  assert.match(first,/提交发货记录/)
  assert.doesNotMatch(display('factory',{...ready,dispatch_ready:false}),/提交发货记录/)
  const carrier:DeliveryPlan={...plan,actions:[
    {kind:'china_received',segment:'export',mine:false},{kind:'food_filed',segment:'import',mine:true},
  ]}
  const leg=display('logistics',carrier)
  assert.match(leg,/食品届出の提出を記録/)
  assert.doesNotMatch(leg,/中国物流拠点で受領を記録|納品書を発行/)
})
test('a missing or unknown mail outcome never unlocks completion or an unreviewed resend',()=>{
  const accepted:DeliveryPlan={
    ...plan,reports:[{kind:'carrier_delivered',occurred_at:'2026-12-29T01:00:00Z'}],accepted:40,open:[],
    document:{id:'delivery',number:'DLV-1',status:'unknown'},
  }
  const order={...staff,deal_status:'shipped',quantity:40,plans:[accepted]}
  const html=render('plan','PlanView',{order,actor:'staff'})
  assert.match(html,/送付結果が不明/)
  assert.doesNotMatch(html,/全便の検収を案件に反映|送付先と内容を確認|この宛先に/)
})

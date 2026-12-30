import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import React from 'react'
import * as jsx from 'react/jsx-runtime'
import { renderToStaticMarkup } from 'react-dom/server'
import * as freight from '../src/lib/freight/model'
import { calculateFreight } from '../src/lib/calc/logistics-engine'
import { haiyuanRoundedWeight, haiyuanSeaBase } from '../src/lib/calc/haiyuan-reference'

const id=randomUUID(),provider={id:randomUUID(),name:'Carrier'}
const line:freight.FreightLine={
  id,product:'Film',variant:'A',version:1,factory:'Supplier',round:null,classification:'unconfirmed',actual:null,rate:null,history:[],
  expected:{basis:{quote_id:id,price_revision:randomUUID(),spec_revision:randomUUID(),quantity:100,unit:'巻',method:'sea',
    factory:null,domestic:'0',freight:'33.15',saved_usd:'33.15'},state:'rate',plans:null,head:null,offer:null,actual:null},
}

function load<T>(path:string,dependencies:Record<string,unknown>) {
  const output={}
  const compiled=ts.transpileModule(readFileSync('src/'+path,'utf8'),{
    compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,jsx:ts.JsxEmit.ReactJSX},
  })
  runInNewContext(compiled.outputText,{exports:output,require:(name:string)=>{
    if (!Object.hasOwn(dependencies,name)) assert.fail('Unexpected module '+name)
    return dependencies[name]
  }})
  return output as T
}
type Components=Record<string,React.ComponentType<Record<string,unknown>>>
function components(){
  const dependencies:Record<string,unknown>={react:React,'react/jsx-runtime':jsx,'@/lib/freight/model':freight,
    '@/lib/actions/freight':{readFreight:()=>assert.fail('Collapsed section must not fetch')}}
  dependencies['@/components/fulfillment/form']=load('components/fulfillment/form.tsx',dependencies)
  const forms=load<Components>('components/freight/forms.tsx',dependencies)
  dependencies['./forms']=forms
  return {...forms,...load<Components>('components/freight/panel.tsx',dependencies)}
}
const ui=components()
const render=(name:string,props:Record<string,unknown>)=>renderToStaticMarkup(React.createElement(ui[name],props))

test('collapsed staff view, unknown vs zero, exact decimal formatting and archived display',()=>{
  assert.match(render('FreightPanel',{dealId:id}),/社内専用/)
  const summary=render('FreightSummary',{line})
  assert.match(summary,/運賃未確認/)
  assert.match(summary,/33\.15 USD/)
  assert.match(summary,/中国国内 0 USD/)
  assert.match(summary,/工場算出 未確認/)
  assert.match(render('FreightSummary',{line,archived:true}),/閲覧のみ/)
  assert.equal(freight.canEdit(line,true),null)
  assert.equal(freight.canEdit(line,false),'rate')
  assert.equal(freight.amount('123456789123.00100003','CNY'),'123,456,789,123.00100003 CNY')
  const rate=render('RateForm',{line,partners:[provider]})
  assert.match(rate,/選んでください/)
  assert.doesNotMatch(rate,/selected="" value="contract"/)
  assert.doesNotMatch(rate,/Carrier/)
  assert.equal(freight.validFreight({archived:false,rows:[line],partners:[]}),true)
  assert.equal(freight.validFreight({archived:false,rows:[{...line,classification:'invalid'}],partners:[]}),false)
})

test('receipt lines keep document references, additional charges and missing currency separate',()=>{
  const form=new FormData()
  form.set('0/provider_id',provider.id)
  form.set('0/extra','0')
  form.set('0/invoice',' A-1 ')
  form.set('0/line','1')
  form.set('0/currency','')
  form.set('1/invoice','B-1')
  assert.deepEqual(freight.readFields(form,[provider],'0/'),{provider_id:provider.id,provider_name:'Carrier',extra:'0',invoice:'A-1',line:'1'})
  assert.throws(()=>freight.readFields(form,[],'0/'),/会社/)
  const view:freight.FreightLine={...line,classification:'reference',
    expected:{...line.expected,state:'actual',plans:[{id:'plan',quantity:100,number:'SYN-1'}]},
    actual:{version:1,totals:{actual_usd:null,variance_usd:null},data:{
      entries:[{invoice:'A-1',line:'1',currency:'JPY',total:'3516',extra:'450',provider_name:'Carrier',provider_id:provider.id}],
    }},
  }
  const summary=render('FreightSummary',{line:view})
  assert.match(summary,/SYN-1 100巻/)
  assert.match(summary,/3,516 JPY/)
  assert.match(summary,/うち追加分 450 JPY/)
  assert.match(summary,/異なる通貨を合算していません/)
  assert.doesNotMatch(summary,/3,966/)
  const html=render('ActualForm',{line:view,partners:[provider]})
  assert.match(html,/請求書番号/)
  assert.match(html,/改訂理由/)
  assert.match(html,/確認済みのUSD換算総額/)
  assert.equal(freight.canEdit(view,false),'actual')
  assert.equal(freight.canEdit({...view,expected:{...view.expected,state:'legacy_actual'}},false),null)
})

test('legacy carton formula and carrier references stay separate; no automatic rate or currency choice',()=>{
  const packaging={pcsPerCarton:1000,cartonWidthCm:69,cartonHeightCm:45,cartonDepthCm:33,grossWeightKg:2}
  const previous=calculateFreight(5000,packaging,5,10)
  assert.equal(previous.cartonCount,5)
  assert.equal(previous.shippingWeightKg,105)
  assert.equal(previous.chinaFreightUsd,52.5)
  assert.equal(haiyuanSeaBase(15,0.1,'ordinary')?.billableKg,21)
  assert.equal(haiyuanRoundedWeight([10.1,2.4],'dq'),13)
  assert.equal(haiyuanRoundedWeight([10.1,2.4],'sea-ddp'),14)
  assert.deepEqual(freight.readFields(new FormData(),[provider]),{})
})

test('actions recheck sales access and keep the same request for ambiguous outcomes',async()=>{
  let role='client',calls=0,mode='ok'
  const request:freight.Command={id:randomUUID(),quoteId:id,dealId:randomUUID(),expected:line.expected,kind:'rate',input:{confirmed:true}}
  const db={rpc:async (name:string,args:Record<string,unknown>)=>{
    calls++
    if (name==='phase1_freight') return {data:{rows:[line],archived:false,partners:[]}}
    assert.equal(name,'phase1_freight_save')
    assert.equal(args.p_request_id,request.id)
    if (mode==='lost') throw Error('network interruption')
    if (mode==='bad') return {error:{code:'P0001',message:'価格を見直してください。'}}
    return {data:{id:request.id}}
  }}
  const {readFreight,saveFreight}=load<typeof import('../src/lib/actions/freight')>('lib/actions/freight.ts',{
    '@/lib/freight/model':freight,'@/lib/supabase/server':{createClient:async()=>db},
    './deal-access':{requireSalesAccess:async()=>role==='sales'?null:'denied'},
  })
  assert.ok((await readFreight(request.dealId)).error)
  assert.equal((await saveFreight(request)).state,'rejected')
  assert.equal(calls,0)
  role='sales'
  assert.equal((await readFreight(request.dealId)).data?.rows[0].id,id)
  mode='lost'
  assert.equal((await saveFreight(request)).state,'unknown')
  mode='ok'
  assert.equal((await saveFreight(request)).state,'saved')
  mode='bad'
  assert.equal((await saveFreight(request)).state,'rejected')
})

import test from 'node:test'
import assert from 'node:assert/strict'
import type {Proof} from '../src/lib/process/artwork'
import {cupReplyExample} from './fixtures/product-reply'
import {adoptedCup} from './fixtures/product-adoption'
import {quoteArtwork} from '../src/lib/product/artwork'
import {checkAdoptedMaster,reviewContent} from '../src/lib/product/catalog'
import {bindCupCatalog} from '../src/lib/product/catalog-adoption'
import {selectedCupLine} from '../src/lib/product/catalog-selection'
import {readPurchaseSpec,type ResolvePurchaseSpec} from '../src/lib/product/purchase-spec'
import {readProofMaterialCheck,type CupMaterialSource} from '../src/lib/product/material-proof'
import {readCupMaterialCheck,readPackingCheck,readProductionCheck,type ReadCupCatalog,type PackingKey,type ProductionSelection} from '../src/lib/product/packing-check'

const id=(n:number)=>'60000000-0000-4000-8000-'+String(n).padStart(12,'0')
const key={dealId:id(1),companyId:id(2),agreementId:id(3),quoteId:id(4),orderId:id(5),specRevision:id(6)}
const {dealId:deal_id,companyId:client_id,agreementId:agreement_id,quoteId:quote_id,orderId,specRevision:spec_revision}=key
const actor=id(7),product_id=id(8),variant_id=id(9),factory_id=id(10),revision=id(11),price_revision=id(12)
const page={id:deal_id,order:orderId}
const held={state:'held',purchase:false,manufacture:false}
const match={...held,state:'match',unit:'個',requested:20,reply:20,ordered:20}

function sample(packing='20個箱入り'){
  const specification={schema_version:1,template:'cup',extra:[],drawing:null,fields:{
    capacity:350,rim:90,base:55,height:110,thickness:0.35,basisWeight:320,coating:'片面PE',
    lid:'90 mm',printing:'単色',foodContact:'あり',packing}}
  const spec={spec_revision,quantity_unit:'個',specification}
  const v={id:variant_id,product_id,...spec,requested_quantities:[100,200,300]}
  const item={variant_id,...structuredClone(spec),quantities:[100,200,300]}
  const quantity={quantity:100,quantity_unit:'個'}
  const supply_terms={incoterm:'FCA',named_place:'合成工場の出荷口',valid_until:'2026-12-31'}
  const line={...quantity,product_id,variant_id,spec_revision,moq:100,pcs_per_carton:20,
    carton_w_cm:31.5,carton_d_cm:26,carton_h_cm:22.9,gross_weight_kg:1.38,supply_terms}
  const signed={...quantity,price_revision,quote_id}
  const shared={quote_id,variant_id,quantity:'100',quantity_unit:'個'}
  const po={...structuredClone(spec),item_name:'社内見本名',quantity:100,variant_id,agreement_revision:revision,pcs_per_carton:20,
    carton_width_cm:31.5,carton_depth_cm:26,carton_height_cm:22.9,gross_weight_kg:1.38,supply_terms:{...supply_terms}}
  const records={
    profiles:{id:actor,role:'sales'},
    deals:{id:deal_id,client_id,sales_user_id:actor,archived_at:null as string|null},
    deal_products:{id:product_id,deal_id,category_l1:'紙カップ',deal_product_variants:[v]},
    deal_quotes:{id:quote_id,deal_id,status:'approved',source_type:'rfq_response',factory_id,variant_id,...quantity,spec_revision,price_revision,
      moq:100,factory_response:{line,invitation_id:id(13)}},
    factory_purchase_orders:{id:orderId,deal_id,status:'ordered',source_quote_id:quote_id,factory_id,quantity:100,snapshot:po},
    order_agreements:{id:agreement_id,deal_id,status:'agreed',seq:1,snapshot:{revision,lines:[signed]}},
    client_document_packets:{id:id(14),deal_id,client_id,status:'active',document_type:'quotation',
      snapshot:{agreement_id,revision,lines:[shared]}},
  }
  const confirmation={current:true,stale:false,latestId:id(15),revision,items:[item]}
  const proofs:Proof[]=[{orderId,dealId:deal_id,variantId:variant_id,revision:spec_revision,
    role:'staff',label:'社内見本名',history:[],started:false,diagram:null}]
  return {records,confirmation,proofs,v,line,item,signed,shared,po,user:actor,duplicate:'',failure:''}
}
type Source=ReturnType<typeof sample>
type Row=Record<string,unknown>

// Simulate only the authenticated reads, including the JSON columns requested
// by the actual query. Other database operations are not available.
function source(s:Source,change?:(table:string,visit:number)=>void,other?:Source){
  const calls=new Map<string,number>(),queries:string[]=[]
  const visit=(table:string)=>{
    const n=(calls.get(table)??0)+1
    calls.set(table,n)
    change?.(table,n)
    return s.failure===table
  }
  const db={
    auth:{getUser:async()=>({error:visit('auth'),data:{user:{id:s.user}}})},
    rpc:async(name:string,params:Row)=>{
      const error=visit(name)||params.p_deal_id!==deal_id
      if(name==='phase1_proofs'){
        const result=other && params.p_order_id===other.proofs[0]?.orderId?other:s
        return {error:error||params.p_order_id!==result.records.factory_purchase_orders.id,data:result.proofs}
      }
      return {error:error||name!=='phase1_confirmation_state',data:s.confirmation}
    },
    from(table:keyof Source['records']|'deal_product_variants'){
      const filters:Row={}
      let columns='',counted=false,limit=Number.MAX_SAFE_INTEGER
      return {
        select(cols:string,options:{count:string}){queries.push(cols);columns=cols;counted=options.count==='exact';return this},
        eq(column:string,value:unknown){filters[column]=value;return this},
        limit(n:number){limit=n;return this},
        then(resolve:(value:unknown)=>void){
          const error=visit(table)
          const product=s.records.deal_products
          const rows:Row[]=table==='deal_product_variants'
            ? product.deal_product_variants.map(v=>({...v,'deal_products.deal_id':product.deal_id,
                'deal_products.category_l1':product.category_l1}))
            : [s.records[table]]
          if(table!=='deal_product_variants' && other && (['factory_purchase_orders','deal_quotes'].includes(table) ||
            (table==='deal_products' && other.records.deal_products.id!==s.records.deal_products.id)))
            rows.push(other.records[table])
          const found=rows.filter(raw=>Object.entries(filters).every(([k,v])=>raw[k]===v))
          const data=found.slice(0,limit).map(raw=>{
            const row:Row={}
            for(const field of columns.replace(/\s/g,'').replace(/\([^()]*\)/g,'').split(',')){
              const [alias,path=alias]=field.split(':')
              row[alias]=path.split(/->>?/).reduce((r,key)=>(r as Row)[key],raw as unknown)
            }
            return row
          })
          resolve({data,count:!counted?null:found.length+(s.duplicate===table?1:0),error})
        }
      }
    }
  } as unknown as Parameters<typeof readPackingCheck>[0]
  return {calls,queries,db,read:(pin:PackingKey|ProductionSelection=key)=>readPackingCheck(db,pin),
    inspect:(pin:ProductionSelection=page)=>readProductionCheck(db,pin)}
}

test('the signed one-line cup shows the three counts, never an approval, identity, price or drawing',async()=>{
  const s=sample(),before=structuredClone(s)
  assert.deepEqual(await source(s).read(),match)
  assert.deepEqual(s,before)
  assert.deepEqual(await source(sample('100個箱入り')).read(),{...match,state:'mismatch',requested:100})
  s.po.pcs_per_carton=25
  assert.deepEqual(await source(s).read(),{...match,state:'mismatch',ordered:25})
})

test('20個入り5箱の採用明細を追加照会なしで校正と突合し、同じ発注番号でも別の数量・仕様版は保留',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-31T14:59:59.999Z')})
  const s=sample()
  Object.assign(s.item,{diagram:null})
  Object.assign(s.po,{diagram:null})
  const reviewed=await selectedCupLine(source(s).db,page)
  assert.ok(reviewed)
  assert.equal(reviewed.key.quantity,5*match.ordered)
  const normal=source(s),bound=source(s)
  const receipt=await normal.inspect()
  assert.deepEqual(receipt.packing,match)
  assert.deepEqual(await readProductionCheck(bound.db,page,reviewed),receipt)
  assert.deepEqual(bound.calls,normal.calls)
  for(const different of [
    {...reviewed,key:{...reviewed.key,quantity:200}},
    {...reviewed,key:{...reviewed.key,specRevision:id(49)}},
    {...reviewed,packing:{...reviewed.packing,count:25}},
    {...reviewed,confirmationId:id(48)},
  ]){
    assert.deepEqual((await readProductionCheck(source(s).db,page,different)).packing,held)
  }
})

test('the production page identifies just the deal and displayed order without another round of queries',async()=>{
  const pinned=source(sample()),selected=source(sample())
  assert.deepEqual(await pinned.read(),match)
  assert.deepEqual(await selected.read(page),match)
  assert.deepEqual(selected.calls,pinned.calls)
  assert.deepEqual(await source(sample('100個箱入り')).read(page),{...match,state:'mismatch',requested:100})
  assert.deepEqual(await source(sample()).read({...page,id:id(20)}),held)
  // A previously shown order was cancelled. Never switch to its replacement.
  const other=sample()
  other.records.factory_purchase_orders.id=id(20)
  assert.deepEqual(await source(other).read(page),held)
  assert.deepEqual(await source(other).read({...page,order:id(20)}),match)
  for(const invalid of [{id:deal_id},{...page,order:''},{...page,order:[orderId]},
    {...page,...key},{...key,order:orderId},{...page,companyId:client_id}]){
    const {read,calls}=source(sample())
    assert.deepEqual(await read(invalid as ProductionSelection),held)
    assert.equal(calls.size,0)
  }
})

test('the page holds a selection or company changed during either read',async()=>{
  for(const change of ['id','order','company'] as const){
    const s=sample(),selection={...page}
    const {read}=source(s,(table,n)=>{
      if(table!=='order_agreements'||n!==2)return
      if(change==='company')s.records.deals.client_id=id(20)
      else selection[change]=id(20)
    })
    assert.deepEqual(await read(selection),held)
  }
})

test('identical carton counts cannot hide swapped axes or a different gross weight',async()=>{
  for(const patch of [
    {carton_width_cm:26,carton_depth_cm:31.5},{carton_width_cm:31.4},{carton_depth_cm:26.1},
    {carton_height_cm:23},{gross_weight_kg:1.3801},
  ]){
    const s=sample()
    Object.assign(s.po,patch)
    for(const pin of [key,page])assert.deepEqual(await source(s).read(pin),held)
  }
})

test('both originals must contain positive numeric cm and kg, even when the same field is absent on both',async()=>{
  for(const [reply,ordered] of [
    ['carton_w_cm','carton_width_cm'],['carton_d_cm','carton_depth_cm'],
    ['carton_h_cm','carton_height_cm'],['gross_weight_kg','gross_weight_kg'],
  ] as const){
    for(const value of [undefined,null,0,-1,NaN,Infinity,'1.38']){
      const s=sample()
      Object.assign(s.line,{[reply]:value})
      assert.deepEqual(await source(s).read(page),held)
      Object.assign(s.po,{[ordered]:value})
      assert.deepEqual(await source(s).read(page),held)
    }
    const missing=sample()
    Object.assign(missing.po,{[ordered]:undefined})
    assert.deepEqual(await source(missing).read(page),held)
  }
})

test('a carton may change between reads, even if both answers agree again',async()=>{
  for(const pin of [key,page]){
    const s=sample()
    const {read}=source(s,(name,visit)=>{
      if(name==='phase1_confirmation_state' && visit===2){
        s.line.carton_h_cm=35
        s.po.carton_height_cm=35
      }
    })
    assert.deepEqual(await read(pin),held)
    assert.deepEqual(await source(s).read(pin),match)
  }
})

test('a PO fallback, missing units and ambiguous or mixed packing are not evidence',async()=>{
  for(const packing of ['', '20個入り','約20個箱入り','20個箱入り / 100個箱入り','20個箱入り混載','0個箱入り','020個箱入り','20.0個箱入り']){
    const s=sample(packing)
    Object.assign(s.item,{notes:'20個箱入り'})
    assert.deepEqual(await source(s).read(),held)
  }
  for(const value of [undefined,null,'20',0,2.5,Number.MAX_SAFE_INTEGER+1]){
    const s=sample()
    Object.assign(s.line,{pcs_per_carton:value})
    assert.deepEqual(await source(s).read(),held)
    assert.deepEqual(await source(s).read(page),held)
  }
  for(const target of ['v','item','line','signed','shared','po'] as const){
    const s=sample()
    s[target].quantity_unit='kg'
    assert.deepEqual(await source(s).read(),held)
  }
})

test('only the assigned salesperson of the open company case can read commercial records',async()=>{
  for(const change of [
    (s:Source)=>{s.user=id(20)},(s:Source)=>{s.records.profiles.role='admin'},
    (s:Source)=>{s.records.profiles.role='client'},(s:Source)=>{s.records.deals.sales_user_id=id(20)},
    (s:Source)=>{s.records.deals.client_id=id(20)},(s:Source)=>{s.records.deals.archived_at='closed'}
  ]){
    const s=sample()
    change(s)
    const {read,calls}=source(s)
    assert.deepEqual(await read(),held)
    assert.equal(calls.has('deal_quotes'),false)
    const selected=source(s)
    assert.deepEqual(await selected.read(page),held)
    // The page has no trusted company ID. Detect a changed client on the packet.
    if(s.records.deals.client_id===client_id)assert.equal(selected.calls.has('deal_quotes'),false)
  }
  for(const field of Object.keys(key))assert.deepEqual(await source(sample()).read({...key,[field]:id(20)}),held)
})

test('a stale approval, wrong item, company, receipt, quote or order cannot release even identical counts',async()=>{
  const changes:((s:Source)=>void)[]=[
    s=>{s.confirmation.current=false},s=>{s.confirmation.stale=true},s=>{s.confirmation.revision=id(20)},
    s=>{s.records.client_document_packets.client_id=id(20)},s=>{s.records.client_document_packets.snapshot.agreement_id=id(20)},
    s=>{s.records.factory_purchase_orders.status='cancelled'},s=>{s.records.factory_purchase_orders.source_quote_id=id(20)},
    s=>{s.records.deal_quotes.status='returned'},s=>{s.signed.quantity=500},s=>{s.shared.quantity='200'},
    s=>{s.po.spec_revision=''},s=>{s.records.order_agreements.status='cancelled'},s=>{s.signed.price_revision=id(20)},s=>{s.shared.quote_id=id(20)},
    s=>{s.po.agreement_revision=id(20)},s=>{s.po.spec_revision=id(20)},s=>{s.line.spec_revision=id(20)},
    s=>{s.item.specification.fields.rim=92},s=>{s.po.specification.fields.packing='100個箱入り'},
    s=>{s.line.product_id=id(20)},s=>{s.line.variant_id=id(20)},s=>{s.line.quantity=200},s=>{s.po.quantity=200},
    s=>{s.records.factory_purchase_orders.factory_id=id(20)},s=>{s.records.deal_quotes.quantity_unit='kg'},
    s=>{s.records.deal_quotes.source_type='manual'},s=>{s.po.supply_terms.named_place='別の引渡し先'},
    s=>{s.records.deal_quotes.factory_response.invitation_id=''},s=>{s.line.supply_terms.valid_until='2026-02-30'},
    s=>{s.records.deal_products.deal_product_variants.push(s.v)},s=>{s.records.order_agreements.snapshot.lines.push(s.signed)},
    s=>{s.confirmation.items.push(s.item)},s=>{s.records.client_document_packets.snapshot.lines.push(s.shared)}
  ]
  for(const change of changes){
    const s=sample()
    change(s)
    assert.deepEqual(await source(s).read(),held)
    assert.deepEqual(await source(s).read(page),held)
  }
})

test('re-read the originals and viewer, holding duplicates, lost scope and changes during the read',async()=>{
  for(const table of Object.keys(sample().records)){
    const s=sample()
    s.duplicate=table
    assert.deepEqual(await source(s).read(),held)
    assert.deepEqual(await source(s).read(page),held)
  }
  const changes:Record<string,(s:Source)=>void>={
    auth:s=>{s.user=id(20)},deals:s=>{s.records.deals.sales_user_id=id(20)},
    profiles:s=>{s.records.profiles.role='admin'},deal_quotes:s=>{s.line.pcs_per_carton=40},
    factory_purchase_orders:s=>{s.po.pcs_per_carton=40},order_agreements:s=>{s.records.order_agreements.seq++},
    phase1_confirmation_state:s=>{s.confirmation.latestId=id(20)},client_document_packets:s=>{s.records.client_document_packets.id=id(20)}
  }
  for(const [table,change] of Object.entries(changes)){
    for(const pin of [key,page]){
      const s=sample()
      const {read,calls}=source(s,(name,n)=>{if(name===table&&n===2)change(s)})
      assert.deepEqual(await read(pin),held)
      assert.equal(calls.get(table),2)
      s.failure=table
      assert.deepEqual(await source(s).read(pin),held)
    }
  }
})

const readOnly={manufacture:false,purchase:false,upload:false}
const blocked=(state='held')=>({packing:held,proof:{state,...readOnly}})
type FileVersion=Proof['history'][number]
function file(v=1):FileVersion{
  return {id:id(30+v),version:'版'+v,digest:String(v).repeat(64),at:'2026-12-30T10:0'+v+':00Z',decisions:[]}
}
function reply(party:'client'|'factory',verdict:'approve'|'return',minute=1){
  return {party,verdict,basis:'非公開の指示と連絡先',at:'2026-12-30T10:0'+minute+':30Z'}
}

test('staff follow the displayed cup from mismatched packing through return and replacement without copying the reason',async()=>{
  const s=sample('100個箱入り'),row=s.proofs[0]
  const packing={...match,state:'mismatch',requested:100}
  const {read,calls,inspect}=source(s)
  assert.deepEqual(await read(page),packing)
  assert.equal(calls.has('phase1_proofs'),false)
  const expectStage=async(proof:Row)=>assert.deepEqual(await inspect(),{packing,proof:{...proof,...readOnly}})
  await expectStage({state:'initial'})
  assert.equal(calls.get('phase1_proofs'),2)
  const first=file()
  row.history.push(first)
  await expectStage({state:'review',waiting:['client','factory']})
  first.decisions.push(reply('client','return'))
  await expectStage({state:'returned',returnedBy:'client',reasonAt:'入稿・校正'})
  const second=file(2)
  row.history.unshift(second)
  await expectStage({state:'review',waiting:['client','factory']})
  second.decisions.push(reply('client','approve',2))
  await expectStage({state:'review',waiting:['factory']})
  second.decisions.push(reply('factory','return',2))
  await expectStage({state:'returned',returnedBy:'factory',reasonAt:'入稿・校正'})
  const third=file(3)
  row.history.unshift(third)
  third.decisions.push(reply('factory','approve',3))
  await expectStage({state:'review',waiting:['client']})
  third.decisions.push(reply('client','approve',3))
  await expectStage({state:'approved'})
  row.started=true
  await expectStage({state:'started'})
})

test('an unauthorized, ambiguous or replaced production selection never requests a proof',async()=>{
  for(const change of [
    (s:Source)=>{s.user=id(22)},(s:Source)=>{s.records.profiles.role='admin'},
    (s:Source)=>{s.records.deals.sales_user_id=id(22)},(s:Source)=>{s.records.factory_purchase_orders.status='cancelled'},
    (s:Source)=>{s.records.factory_purchase_orders.id=id(22)},(s:Source)=>{s.po.spec_revision=''},
    (s:Source)=>{s.po.spec_revision=id(22)},(s:Source)=>{s.duplicate='factory_purchase_orders'}
  ]){
    const s=sample()
    change(s)
    const {inspect,calls}=source(s)
    const state=s.duplicate?'multipleOrders':s.po.spec_revision===id(22)?'stale':'held'
    assert.deepEqual(await inspect(),blocked(state))
    assert.equal(calls.has('phase1_proofs'),false)
  }
  for(const selection of [key,{...page,companyId:client_id},{...page,order:'wrong'}]){
    const {inspect,calls}=source(sample())
    assert.deepEqual(await inspect(selection as ProductionSelection),blocked())
    assert.equal(calls.size,0)
  }
})

test('production never treats missing proofs as an initial upload or stale and contradictory approvals as current',async()=>{
  const changes:[string,(s:Source,p:Proof)=>void][]=[
    ['held',s=>{s.failure='phase1_proofs'}],['missing',s=>{s.proofs.length=0}],
    ['duplicate',(s,p)=>{s.proofs.push(p)}],['held',(_,p)=>{p.role='client'}],
    ['held',(_,p)=>{p.orderId=id(22)}],['held',(_,p)=>{p.dealId=id(22)}],['held',(_,p)=>{p.variantId=id(22)}],
    ['stale',(_,p)=>{p.revision=id(22)}],['missing',(_,p)=>{p.revision=''}],
    ['missing',(_,p)=>{p.history[0].decisions[0].basis=' '}],
    ['duplicate',(_,p)=>{p.history[0].decisions.push(reply('client','approve'))}],
    ['changed',(_,p)=>{p.history.unshift(file(2))}],['changed',(_,p)=>{p.started=true}]
  ]
  for(const [state,change] of changes){
    const s=sample(),p=s.proofs[0],latest=file()
    latest.decisions.push(reply('client','approve'))
    p.history.push(latest)
    change(s,p)
    assert.deepEqual(await source(s).inspect(),blocked(state))
  }
})

test('staff recheck the current return, order and assignment even when the summary would be unchanged',async()=>{
  for(const table of ['phase1_proofs','factory_purchase_orders','deals']){
    const s=sample(),latest=file()
    latest.decisions.push(reply('client','return'))
    s.proofs[0].history.push(latest)
    const {inspect,calls}=source(s,(name,n)=>{
      if(name!==table||n!==2)return
      if(table==='phase1_proofs')latest.decisions[0].basis='更新した理由'
      if(table==='factory_purchase_orders')s.po.spec_revision=id(22)
      if(table==='deals')s.records.deals.sales_user_id=id(22)
    })
    assert.deepEqual(await inspect(),blocked(table==='deals'?'held':'changed'))
    assert.equal(calls.get(table),2)
  }
})

function twoCups(secondPacking='100個箱入り'){
  const first=sample(),other=sample(secondPacking)
  const product=id(51),variant=id(52),revision=id(53),quote=id(54),order=id(55)
  const {deal_products:p,deal_quotes:q,factory_purchase_orders:o}=other.records
  p.id=product
  Object.assign(other.v,{id:variant,product_id:product,spec_revision:revision})
  Object.assign(q,{id:quote,variant_id:variant,spec_revision:revision})
  Object.assign(other.line,{product_id:product,variant_id:variant,spec_revision:revision})
  Object.assign(o,{id:order,source_quote_id:quote})
  Object.assign(other.po,{variant_id:variant,spec_revision:revision})
  Object.assign(other.proofs[0],{orderId:order,variantId:variant,revision})
  Object.assign(other.item,{variant_id:variant,spec_revision:revision})
  Object.assign(other.signed,{quote_id:quote})
  Object.assign(other.shared,{variant_id:variant,quote_id:quote})
  first.confirmation.items.unshift(other.item)
  first.records.order_agreements.snapshot.lines.push(other.signed)
  first.records.client_document_packets.snapshot.lines.unshift(other.shared)
  return {first,other,second:{id:deal_id,order}}
}

test('the production page follows the chosen order across two confirmed cup variants regardless of line order',async()=>{
  const {first,other,second}=twoCups()
  const {read,inspect}=source(first,undefined,other)
  assert.deepEqual(await read(second),held)
  const proof={state:'initial',...readOnly}
  assert.deepEqual(await inspect(page),{packing:match,proof})
  assert.deepEqual(await inspect(second),{packing:{...match,state:'mismatch',requested:100},proof})
  const unknown={...page,order:id(56)}
  assert.deepEqual(await inspect(unknown),blocked('multipleOrders'))
})

test('同じ100個20入でも営業は発注ごとに校正と品名を照合し、他商品の差戻しを混ぜない',async()=>{
  const {first,other,second}=twoCups('20個箱入り')
  first.po.item_name=first.proofs[0].label='紙カップ (350ml)'
  other.po.item_name=other.proofs[0].label='紙カップ (400ml)'
  for(const row of [other.item,other.po,other.v])row.specification.fields.capacity=400
  for(const row of [first,other]){
    Object.assign(row.signed,{unit_jpy:25,net_jpy:2500})
    Object.assign(row.shared,{unit_jpy:'25',net:'2500'})
  }
  const latest=file()
  latest.decisions.push(reply('factory','return'))
  other.proofs[0].history.push(latest)
  const {inspect,read}=source(first,undefined,other)
  assert.deepEqual(await inspect({id:deal_id,order:''}),blocked())
  assert.deepEqual(await read(second),held)
  assert.deepEqual(await inspect(page),{packing:match,proof:{state:'initial',...readOnly}})
  assert.deepEqual(await inspect(second),{packing:match,proof:{
    state:'returned',returnedBy:'factory',reasonAt:'入稿・校正',...readOnly}})
  other.proofs[0].label=first.po.item_name
  assert.deepEqual(await inspect(second),blocked('changed'))
  other.proofs[0].label=other.po.item_name
  other.po.item_name=''
  assert.deepEqual(await inspect(second),blocked('missing'))
})

test('two orders never substitute a neighbouring variant, price, signed line, missing record or updated selection',async()=>{
  for(const edit of [
    ({other})=>{other.records.factory_purchase_orders.source_quote_id=quote_id},
    ({other})=>{other.po.variant_id=variant_id},
    ({other})=>{other.po.spec_revision=spec_revision},
    ({first})=>{first.item.spec_revision=id(88)},
    ({other})=>{other.signed.price_revision=price_revision+'x'},
    ({other})=>{other.shared.quote_id=quote_id},
    ({first})=>{first.records.client_document_packets.snapshot.lines.shift()},
    ({first})=>{first.duplicate='deal_products'},
    ({first})=>{first.duplicate='factory_purchase_orders'},
    ({other})=>{other.records.deal_quotes.status='rejected'}
  ] as Array<(pair:ReturnType<typeof twoCups>)=>void>){
    const pair=twoCups()
    edit(pair)
    const {calls,inspect}=source(pair.first,undefined,pair.other)
    const result=await inspect(pair.second)
    assert.deepEqual(result.packing,held)
    assert.ok(['held','multipleOrders'].includes(result.proof.state))
    assert.equal(calls.has('phase1_proofs'),false)
  }
  const {first,other,second}=twoCups()
  const moved=source(first,(name,n)=>{
    if(name==='phase1_proofs'&&n===2)other.po.spec_revision=id(99)
  },other)
  assert.deepEqual(await moved.inspect(second),blocked('changed'))
})

test('confirmation includes alternatives, but each product has exactly one chosen quote',async()=>{
  const {first,other,second}=twoCups()
  const spare=structuredClone(first.v)
  spare.id=id(62)
  spare.spec_revision=id(63)
  spare.specification.fields.packing='25個箱入り'
  first.records.deal_products.deal_product_variants.unshift(spare)
  const candidate={...structuredClone(first.item),variant_id:spare.id,
    spec_revision:spare.spec_revision,specification:structuredClone(spare.specification)}
  first.confirmation.items.push(candidate)
  const {inspect}=source(first,undefined,other)
  const proof={state:'initial',...readOnly}
  assert.deepEqual(await inspect(page),{packing:match,proof})
  assert.deepEqual(await inspect(second),{packing:{...match,state:'mismatch',requested:100},proof})
  for(const change of [
    ()=>{candidate.spec_revision=spec_revision},()=>{candidate.variant_id=variant_id},
    ()=>{candidate.specification.fields.packing='20個箱入り'},()=>{candidate.quantities=[100]},
    ()=>{spare.product_id=id(79)},()=>{first.confirmation.items.pop()}
  ]){
    const before=structuredClone({candidate,spare})
    change()
    const {inspect,calls}=source(first,undefined,other)
    assert.deepEqual((await inspect(second)).packing,held)
    assert.equal(calls.has('phase1_proofs'),false)
    Object.assign(candidate,before.candidate)
    Object.assign(spare,before.spare)
  }
})

test('two selected quotes on the same product cannot hide behind two different chosen variants',async()=>{
  const {first,other,second}=twoCups()
  other.records.deal_products.id=product_id
  other.v.product_id=product_id
  other.line.product_id=product_id
  first.records.deal_products.deal_product_variants.push(other.v)
  const {inspect,calls}=source(first,undefined,other)
  assert.deepEqual((await inspect(second)).packing,held)
  assert.equal(calls.has('phase1_proofs'),false)
  // Even a second product with its own unchosen variant cannot restore
  // the one-choice-per-product correspondence.
  const extra=structuredClone(first.v)
  extra.product_id=other.records.deal_products.id=id(71)
  extra.id=id(72)
  extra.spec_revision=id(73)
  other.records.deal_products.deal_product_variants=[extra]
  first.confirmation.items.push({...structuredClone(first.item),variant_id:extra.id,spec_revision:extra.spec_revision})
  assert.deepEqual((await inspect(page)).packing,held)
  assert.equal(calls.has('phase1_proofs'),false)
})

const materialHeld={state:'held',...readOnly,reuseBaseModel:false}
function catalogExample(s:Source){
  const {factory_purchase_orders:order,deal_products:product}=s.records
  const adopted=structuredClone(cupReplyExample.master)
  for(const item of [adopted.product,adopted.detail,adopted.detail.material,adopted.carton.packing])
    Object.assign(item,{specRevision:s.v.spec_revision})
  adopted.product.specification.fields.packing='20個箱入り'
  Object.assign(adopted.carton,{factoryId:order.factory_id})
  Object.assign(adopted.carton.packing,{unitsPerCarton:20,outerMm:{width:315,length:260,height:229}})
  const attrs={processing:'マット加工',material:'紙',print_color_count:'1色',print_method:'オフセット',
    pantone_colors:null,color_description:null,width_mm:null,height_mm:null,depth_mm:null,diameter_mm:null,
    material_note:null,print_note:null,size_note:null,capacity_text:null}
  for(const item of [s.item,s.v,s.po])Object.assign(item,{specification:structuredClone(adopted.product.specification)})
  Object.assign(s.v,attrs)
  Object.assign(s.po,attrs,{diagram:structuredClone(adopted.diagram)})
  s.proofs[0].diagram=structuredClone(adopted.diagram)
  const ref={dealId:deal_id,companyId:client_id,agreementId:agreement_id,agreementRevision:revision,orderId:order.id,
    quoteId:order.source_quote_id,productId:product.id,variantId:s.v.id,specRevision:s.v.spec_revision,factoryId:order.factory_id}
  return {key:ref,adopted,current:structuredClone(adopted)}
}

test('管理者採用と包装印刷の利用記録を選択発注に限定。光源と加工の変更、別校正、失効を区別',async t=>{
  const s=sample(),{key:base}=catalogExample(s)
  const {original,decision,studio,store,drawing}=await adoptedCup()
  const {product,carton,minimumUnits}=original
  const materialRevision=studio.detail.material.revision
  const master={product,detail:studio.detail,minimumUnits,diagram:drawing,carton:{...carton,materialRevision}}
  const content=reviewContent(master,checkAdoptedMaster(master))
  assert.ok(content)
  const {factoryId}=carton,{packingRevision}=carton.packing,{specRevision}=product
  for(const row of [s.item,s.v,s.po])Object.assign(row,{spec_revision:specRevision,specification:structuredClone(product.specification)})
  Object.assign(s.po,{diagram:drawing,pcs_per_carton:100,carton_width_cm:23,carton_depth_cm:23,carton_height_cm:33})
  Object.assign(s.line,{spec_revision:specRevision,pcs_per_carton:100,carton_w_cm:23,carton_d_cm:23,carton_h_cm:33})
  Object.assign(s.records.deal_quotes,{factory_id:factoryId,spec_revision:specRevision})
  s.records.factory_purchase_orders.factory_id=factoryId
  const proofId=id(40),version='V1',digest='a'.repeat(64),at='2026-02-01T00:00:00Z'
  const decisions=([ 'client','factory' ] as const).map(party=>({party,verdict:'approve' as const,basis:'合成',at}))
  Object.assign(s.proofs[0],{revision:specRevision,diagram:drawing,history:[{id:proofId,version,digest,at,decisions}]})
  const buyer={role:'client' as const,actorId:id(41),clientId:client_id}
  const draft={...quoteArtwork.revise(buyer,product,'green'),declared:true}
  const rights={content,materialRevision,specRevision,factoryId,packingRevision,designId:draft.ref.id,
    designRevision:draft.ref.revision,clientId:client_id,item:'rights' as const,state:'verified' as const,
    recordId:id(42),reviewerId:id(43)}
  const adopted={scope:'packaging-print' as const,buyer,draft,digest,version,rights,validFrom:original.validFrom,
    validUntil:original.expiresAt,adoption:{decision,shapeRevision:studio.shapeRevision},purpose:'商品包装に印刷',
    key:{orderId,dealId:deal_id,clientId:client_id,specRevision,proofId,variantId:variant_id},
    surface:{id:id(44),version:'F1',sha256:'c'.repeat(64)},preview:{finish:'matte' as const,lowLight:false}}
  const current=structuredClone(adopted),controller=new AbortController()
  const key={...base,factoryId,specRevision,actorId:actor,proofId,priceRevision:price_revision,quantity:100}
  const {actorId,proofId:proofKey,agreementRevision,agreementId,orderId:order,...line}=key
  assert.deepEqual([actorId,proofKey,agreementRevision,agreementId,order],[actor,proofId,revision,agreement_id,orderId])
  const link={key:line,originalId:original.id,decisionId:decision.id,packingRevision}
  await t.test('発注画面は担当営業の購入時の採用と現行版を照合し、撤回後も元の梱包・校正の控えを保持',async t=>{
    t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-31T14:59:59.999Z')})
    const assigned=structuredClone(s)
    Object.assign(assigned.item,{diagram:drawing})
    const {db}=source(assigned)
    const retained=await readProductionCheck(db,page)
    assert.equal(retained.packing.state,'match')
    const owner=new AbortController()
    const catalog={read:store.read,forQuote:async()=>[link]}
    const issue={actorId:actor,orderId,agreementRevision:revision,catalog,link,product,
      packing:carton.packing,invalidated:owner.signal}
    let calls=0
    const resolve:ResolvePurchaseSpec=async scope=>{
      calls++
      assert.deepEqual(scope,{actorId:actor,orderId,agreementRevision:revision,key:line})
      return issue
    }
    const open=async (issuer:ResolvePurchaseSpec|null=resolve)=>{
      const {adoption,...receipt}=await readPurchaseSpec(db,page,issuer)
      assert.deepEqual(receipt,retained)
      return adoption
    }
    assert.equal((await open(null))(),'unlinked')
    const current=await open()
    assert.equal(current(),'adopted')
    assert.equal(calls,1)
    for(const different of [{orderId:id(45)},{agreementRevision:id(46)},{link:{...link,decisionId:id(47)}},
      {product:{...product,catalogId:id(48)}},{packing:{...carton.packing,unitsPerCarton:99}},
      {catalog:{...catalog,read:async()=>({original:{...original,current:false},decision})}}]){
      assert.equal((await open(async()=>({...issue,...different})))(),'held')
    }
    owner.abort()
    assert.equal(current(),'held')
    assert.equal((await open())(),'held')
    assigned.records.deals.sales_user_id=id(49)
    const hidden=await readPurchaseSpec(db,page,resolve)
    assert.equal(hidden.packing.state,'held')
    assert.equal(hidden.adoption(),'held')
    assert.equal(calls,2)
    assigned.records.deals.sales_user_id=actor
    t.mock.timers.tick(1)
    assert.equal((await open())(),'held')
    assert.equal(calls,2)
  })
  await t.test('見積期限を過ぎた発注の採用品と梱包は在庫だけで参照。取消・不一致・差替は保留',async t=>{
    t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-31T14:59:59.999Z')})
    const assigned=structuredClone(s)
    Object.assign(assigned.item,{diagram:drawing})
    const {unit_price_usd}=cupReplyExample.line
    Object.assign(assigned.line,{unit_price_usd})
    const quote=Object.assign(assigned.records.deal_quotes,{factory_unit_price_usd:unit_price_usd})
    const {db}=source(assigned)
    const catalog=bindCupCatalog(db,{read:store.read,forQuote:async()=>[link]})
    const expected={salesId:actor,key:line,orderId,agreementRevision:revision,
      originalId:original.id,decisionId:decision.id,product,packing:carton.packing}
    assert.deepEqual(await catalog.readForStock(page),expected)
    const display=await catalog.read(page)
    assert.ok(display.state==='adopted'&& !('key' in display)&& !('salesId' in display)&& !('originalId' in display))
    // The independent proof reader can see a different diagram even when the
    // surrounding two adoption reads agree. Preserve the historical receipt.
    assigned.proofs[0].diagram={...drawing,id:id(57)}
    assert.equal((await catalog.read(page)).state,'held')
    assert.equal(await catalog.readForStock(page),null)
    assert.equal((await readProductionCheck(db,page)).packing.state,'match')
    assigned.proofs[0].diagram=drawing
    // The same unchanged signed PO crosses the inclusive Japanese deadline.
    t.mock.timers.tick(1)
    assert.deepEqual(await catalog.readForStock(page),expected)
    // A signed adoption and its withdrawal channel have separate lifetimes.
    const issue=new AbortController()
    const stock=(signal:()=>{invalidated?:AbortSignal})=>bindCupCatalog(db,{
      async read(id){const entry=await store.read(id);return entry&&{...entry,...signal()}},
      forQuote:async()=>[link],
    }).readForStock(page)
    const attached=()=>({invalidated:issue.signal})
    const published=await stock(attached)
    assert.ok(published)
    assert.equal(published.invalidated,issue.signal)
    assert.deepEqual(published,{...expected,invalidated:issue.signal})
    for(const replacement of [{},{invalidated:undefined},{invalidated:new AbortController().signal}]){
      let n=0
      assert.equal(await stock(()=>++n===1?attached():replacement),null)
    }
    assert.equal(await stock(()=>({invalidated:undefined})),null)
    issue.abort()
    assert.equal(published.invalidated.aborted,true)
    assert.equal(await stock(attached),null)
    assert.equal((await catalog.read(page)).state,'held')
    const initial=await catalog.readForInitial({id:deal_id,quote:quote_id})
    assert.ok(initial.state==='held'&&initial.reason==='selection')
    for(const status of ['draft','cancelled']){
      assigned.records.factory_purchase_orders.status=status
      assert.equal(await catalog.readForStock(page),null)
    }
    assigned.records.factory_purchase_orders.status='ordered'
    quote.factory_unit_price_usd=unit_price_usd+1
    assert.equal(await catalog.readForStock(page),null)
    quote.factory_unit_price_usd=unit_price_usd
    assigned.signed.price_revision=id(47)
    assert.equal(await catalog.readForStock(page),null)
    assigned.signed.price_revision=price_revision
    Object.assign(assigned.item,{diagram:{...drawing,version:'D2'}})
    assert.equal(await catalog.readForStock(page),null)
    Object.assign(assigned.item,{diagram:drawing})
    assigned.records.deals.sales_user_id=id(45)
    assert.equal(await catalog.readForStock(page),null)
    assigned.records.deals.sales_user_id=actor
    assigned.po.carton_width_cm=24
    assert.equal(await catalog.readForStock(page),null)
    assigned.po.carton_width_cm=23
    const revoked=bindCupCatalog(db,{read:async()=>({original:{...original,rights:null},decision}),forQuote:async()=>[link]})
    assert.equal(await revoked.readForStock(page),null)
    let calls=0
    const revised=bindCupCatalog(db,{read:store.read,forQuote:async()=>[++calls===1?link:{...link,decisionId:id(46)}]})
    assert.equal(await revised.readForStock(page),null)
    assert.equal(calls,2)
    t.mock.timers.setTime(Date.parse(original.expiresAt))
    assert.equal(await catalog.readForStock(page),null)
  })
  let calls=0
  const records:CupMaterialSource={catalog:{read:store.read,forQuote:async()=>[link]},read:async selected=>{
    calls++
    assert.deepEqual(selected,key)
    return {adopted,current,key,invalidated:controller.signal}
  }}
  await t.test('発注の採用と印刷用途を別々に再照合し、許可の撤回後も元の梱包・校正を保持',async t=>{
    t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-31T14:59:59Z')})
    const assigned=structuredClone(s)
    Object.assign(assigned.item,{diagram:drawing})
    const {db}=source(assigned)
    const receipt=await readProductionCheck(db,page)
    assert.equal(receipt.proof.state,'approved')
    const withdrawn=new AbortController(),latest=structuredClone(current)
    let reads=0
    const issue={actorId:actor,orderId,agreementRevision:revision,catalog:records.catalog,link,product,
      packing:carton.packing,invalidated:new AbortController().signal}
    const materials:CupMaterialSource['read']=async selected=>{
      reads++
      assert.deepEqual(selected,key)
      return {adopted,current:latest,key,invalidated:withdrawn.signal}
    }
    const open=async(read:CupMaterialSource['read']|null=materials)=>{
      const {adoption,materials:status,...history}=await readPurchaseSpec(db,page,async()=>({...issue,materials:read}))
      assert.deepEqual(history,receipt)
      assert.equal(adoption(),'adopted')
      assert.ok(status)
      return status
    }
    const active=await open()
    assert.equal(active(),'unchanged')
    assert.equal(reads,2)
    for(const row of [assigned.po,assigned.v,assigned.item])Object.assign(row,{capacity_text:'400ml'})
    assert.equal((await open())(),'held')
    for(const row of [assigned.po,assigned.v,assigned.item])Object.assign(row,{capacity_text:'350ml'})
    assert.equal((await open())(),'unchanged')
    assert.equal((await open(null))(),'held')
    latest.surface.version='F2'
    assert.equal((await open())(),'required')
    latest.surface.version=adopted.surface.version
    latest.rights.recordId=id(48)
    assert.equal((await open())(),'held')
    latest.rights.recordId=adopted.rights.recordId
    const valid=await open()
    assert.equal(valid(),'unchanged')
    withdrawn.abort()
    assert.equal(valid(),'held')
    assert.equal((await open())(),'held')
    const before=reads
    assigned.records.deals.sales_user_id=id(49)
    const hidden=await readPurchaseSpec(db,page,async()=>({...issue,materials}))
    assert.equal(hidden.packing.state,'held')
    assert.equal(hidden.adoption(),'held')
    assert.equal(reads,before)
  })
  const {db}=source(s)
  const check=()=>readProofMaterialCheck(db,page,records)
  s.user=id(45)
  assert.deepEqual(await check(),materialHeld)
  assert.equal(calls,0)
  s.user=actor
  current.preview.lowLight=true
  const light=await check()
  assert.ok('reproof' in light)
  assert.deepEqual([light.reproof,light.lighting,light.surface,light.reuseBaseModel,light.physicalSample,
    light.manufacture,light.approve,light.purchase,light.upload],['unchanged','changed','same',true,'pending',false,false,false,false])
  for(const ref of [proofId,drawing.id,digest,decision.id,rights.recordId,adopted.purpose])
    assert.ok(!JSON.stringify(light).includes(ref))
  current.surface.sha256='b'.repeat(64)
  const surface=await check()
  assert.ok('reproof' in surface&&surface.reproof==='required'&&surface.surface==='changed'&&!surface.reuseBaseModel)
  current.surface.sha256=adopted.surface.sha256
  Object.assign(s.v,{processing:'箔押し',material:'別の紙'})
  const changed=await check()
  assert.ok('reproof' in changed&&changed.processing==='changed'&&changed.material==='changed'&&changed.reproof==='required')
  current.key.proofId=id(46)
  assert.deepEqual(await check(),materialHeld)
  current.key.proofId=proofId
  current.validUntil='2026-02-02T00:00:00Z'
  assert.deepEqual(await check(),materialHeld)
  current.validUntil=original.expiresAt
  Object.assign(current,{scope:'campaign'})
  assert.deepEqual(await check(),materialHeld)
  current.scope='packaging-print'
  const changedDuringRead=source(s,(table,n)=>{if(table==='phase1_proofs'&&n===2)controller.abort()})
  assert.deepEqual(await readProofMaterialCheck(changedDuringRead.db,page,records),materialHeld)
})

test('選択中の発注から素材原本を前後で照会。追加のDB照会、資料の公開、旧審査の引継ぎなし',async()=>{
  const s=sample(),row=catalogExample(s),before=structuredClone({s,row})
  const ordinary=source(s),materials=source(s)
  await ordinary.inspect()
  const refs:Parameters<ReadCupCatalog>[0][]=[]
  const result=await readCupMaterialCheck(materials.db,page,async ref=>{refs.push(ref);return [row]},'matte')
  assert.deepEqual(refs,[row.key,row.key])
  assert.deepEqual(result,{state:'compared',shape:'same',material:'same',drawingPosition:'same',processing:'same',
    revision:'same',materialRevision:'same',drawingRevision:'same',studioFinish:'singleInk',printSides:'unknown',
    printableArea:'unknown',physicalSample:'pending',reuseBaseModel:true,...readOnly})
  assert.deepEqual({s,row},before)
  assert.deepEqual(materials.calls,ordinary.calls)
  assert.ok(!ordinary.queries.some(q=>q.includes('processing')))
  assert.equal(materials.queries.filter(q=>q.includes('processing:snapshot->processing')).length,2)
  assert.equal(materials.queries.filter(q=>q.includes('variants:deal_product_variants(')&&q.includes('processing')).length,2)
  const foil=await readCupMaterialCheck(source(s).db,page,async()=>[row],'gold')
  assert.equal(foil.reuseBaseModel,false)
})

test('原本なしの通常照会と複数・別発注・別箱の資料を区別し、再利用を保留',async()=>{
  const s=sample(),{db}=source(s)
  Object.assign(s.po,{diagram:null})
  const ordinary=await readCupMaterialCheck(db,page)
  assert.equal(ordinary.state,'unlinked')
  assert.equal(ordinary.reuseBaseModel,false)
  const row=catalogExample(s)
  for(const records of [null,[],[{...row,adopted:null}],[{...row,current:null}]]){
    const result=await readCupMaterialCheck(db,page,async()=>records,'matte')
    assert.equal(result.state,'unlinked')
    assert.equal(result.reuseBaseModel,false)
  }
  for(const records of [[row,row],[{...row,key:{...row.key,orderId:id(100)}}],[{...row,key:{...row.key,agreementRevision:id(101)}}]])
    assert.deepEqual(await readCupMaterialCheck(db,page,async()=>records,'matte'),materialHeld)
  Object.assign(row.adopted.carton.packing,{grossGrams:1390})
  assert.deepEqual(await readCupMaterialCheck(db,page,async()=>[row],'matte'),materialHeld)
})

test('同数量・同入数の2発注で選択した発注だけを参照し、隣の発注や旧規格を使わない',async()=>{
  const {first,other,second}=twoCups('20個箱入り')
  const a=catalogExample(first),b=catalogExample(other)
  b.current.diagram.sha256='d'.repeat(64)
  const {db}=source(first,undefined,other)
  const lookedUp:string[]=[]
  const read:ReadCupCatalog=async ref=>{
    lookedUp.push(ref.orderId)
    return [ref.orderId===orderId?a:b]
  }
  const firstResult=await readCupMaterialCheck(db,page,read,'matte')
  assert.equal(firstResult.reuseBaseModel,true)
  const secondResult=await readCupMaterialCheck(db,second,read,'matte')
  assert.equal(secondResult.state,'compared')
  assert.equal(secondResult.drawingRevision,'replaced')
  assert.equal(secondResult.reuseBaseModel,false)
  assert.deepEqual(await readCupMaterialCheck(db,{...page,order:''},read,'matte'),materialHeld)
  assert.deepEqual(lookedUp,[orderId,orderId,second.order,second.order])
  assert.deepEqual(await readCupMaterialCheck(db,second,async()=>[a],'matte'),materialHeld)
  other.records.factory_purchase_orders.snapshot.variant_id=variant_id
  assert.deepEqual(await readCupMaterialCheck(db,page,read,'matte'),materialHeld)
  assert.equal(lookedUp.length,4)
})

test('担当外や現在の校正と違う原本は照会しない。読取中の担当・加工・採用版・供給資料の変化で非開示',async()=>{
  for(const change of ['other','proof','packing','actor','process','version','catalog','missing','duplicate','error']){
    const s=sample(),row=catalogExample(s),{db}=source(s)
    let calls=0
    if(change==='other')s.records.deals.sales_user_id=id(111)
    if(change==='proof')s.proofs[0].diagram=null
    if(change==='packing')s.po.pcs_per_carton=100
    const read:ReadCupCatalog=async()=>{
      calls++
      if(change==='actor')s.records.deals.sales_user_id=id(112)
      if(change==='process'&&calls===2)Object.assign(s.v,{processing:'エンボス'})
      if(change==='version')s.po.spec_revision=id(113)
      if(change==='catalog'&&calls===2)row.current.diagram.sha256='b'.repeat(63)+'a'
      if(change==='missing'&&calls===2)return []
      if(change==='duplicate'&&calls===2)return [row,row]
      if(change==='error')throw Error('合成資料の取得不可')
      return [row]
    }
    assert.deepEqual(await readCupMaterialCheck(db,page,read,'matte'),materialHeld,change)
    if(['other','proof','packing'].includes(change))assert.equal(calls,0)
  }
})

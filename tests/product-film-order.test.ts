import assert from 'node:assert/strict'
import {test} from 'node:test'
import {ROLL_FIELDS,updateRollField} from '../src/lib/process/roll-spec-notes'
import {filmFromInputs,emptySpec,type QuantityUnit} from '../src/lib/process/package-spec'
import {readFilmOrderCheck,type FilmLineKey,type FilmOrderSource} from '../src/lib/product/film-order'
import {bindFilmCatalog,type FilmCatalogStore} from '../src/lib/product/catalog-adoption'
import {filmEditions} from './fixtures/product-adoption'

const id=(n:number)=>'10000000-0000-4000-8000-'+String(n).padStart(12,'0')
const key={id:id(1),order:id(2)}
const field=(name:string)=>ROLL_FIELDS.find(f=>f.key===name)!
const held={state:'held',purchase:false,manufacture:false}

// Use the Phase 1 film example through the existing roll input controls. Keep
// the frozen confirmation, PO, quote and current variant independent.
function sample(unit:QuantityUnit='kg'){
  const inputs={layers:'PET/PE',width:'350.0',thickness:'60',pitch:'200',length:'500',weight:'10',
    outer:'230',core:'76',side:'外巻き',winding:'図面で指定',view:'印刷面を上',seal:'内面PE',
    machine:'合成包装機',tape:'なし',splice:'0',mark:'左端5mm',diagram:'ROLL-TEST-B',
    requestedUnit:unit,use:'焼菓子の個包装'}
  let size_note=''
  for(const [name,value] of Object.entries(inputs))size_note=updateRollField(size_note,field(name),value)
  const specification=filmFromInputs({...emptySpec('film'),drawing:{number:'ROLL-TEST',version:'B',position:'正面左端'}},size_note)
  const common={spec_revision:id(6),quantity_unit:unit}
  const details={...common,specification,width_mm:350,size_note}
  const diagram={id:id(7),version:'B',sha256:'a'.repeat(64)}
  const quantities=[100,200,300],quantity=300,variant_id=id(4),product_id=id(5)
  const po={...structuredClone(details),diagram:structuredClone(diagram),variant_id,agreement_revision:id(8),quantity}
  const selected={...common,quantity,variant_id}
  const source:FilmOrderSource={
    scope:{role:'sales',actorId:id(10)},deal:{id:key.id,sales_user_id:id(10),client_id:id(11),archived_at:null},
    variant:{...details,id:variant_id,product_id,requested_quantities:[...quantities]},
    quote:{id:id(12),status:'approved',...selected,deal_id:key.id,factory_id:id(3),moq:100,
      factory_response:{line:{...selected,product_id}}},
    order:{id:key.order,deal_id:key.id,status:'ordered',factory_id:id(3),quantity,source_quote_id:id(12),snapshot:po},
    confirmed:{current:true,stale:false,latestId:id(9),revision:id(8),
      items:[{...structuredClone(details),diagram,variant_id,quantities}]},
  }
  return source
}
// Exercise the public Supabase reader. Only these projected, synthetic reads
// are available. Filter first, then select PostgREST aliases and JSON paths.
type Row=Record<string,unknown>
function session(s:FilmOrderSource,change?:(name:string,n:number)=>void){
  const calls=new Map<string,number>()
  const visit=(name:string)=>{
    const n=(calls.get(name)??0)+1
    calls.set(name,n)
    change?.(name,n)
  }
  const control={role:s.scope.role as string,actor:s.scope.actorId,productDeal:key.id,duplicate:'',failure:'',other:[] as Row[],agreements:[] as Row[]}
  const db={
    auth:{getUser:async()=>{
      visit('auth')
      return {data:{user:{id:control.actor}},error:control.failure==='auth'}
    }},
    rpc:async(name:string,params:Row)=>{
      visit(name)
      return {data:structuredClone(s.confirmed),error:name!=='phase1_confirmation_state' ||
        control.failure===name || params.p_deal_id!==s.deal.id}
    },
    from(table:string){
      const filters:Row={}
      let columns='',counted=false
      return {
        select(fields:string,options:{count:string}){columns=fields;counted=options.count==='exact';return this},
        eq(column:string,value:unknown){filters[column]=value;return this},
        then(resolve:(value:unknown)=>void){
          visit(table)
          const data:Record<string,Row[]>={
            profiles:[{id:s.scope.actorId,role:control.role}],deals:[s.deal],
            deal_product_variants:[{...s.variant,deal_products:{deal_id:control.productDeal}}],
            deal_quotes:[s.quote],factory_purchase_orders:[...control.other,s.order],order_agreements:control.agreements,
          }
          const found=data[table].filter(row=>Object.entries(filters).every(([column,value])=>
            column.split('.').reduce((obj,k)=>(obj as Row)[k],row as unknown)===value))
          const projected=found.map(row=>{
            const out:Row={}
            for(const column of columns.replace(/\s/g,'').replace('!inner(deal_id)','').split(',')){
              const [alias,path=alias]=column.split(':')
              out[alias]=path.split(/->>?/).reduce((obj,k)=>(obj as Row)?.[k],row as unknown)
            }
            return structuredClone(out)
          })
          resolve({data:projected,count:counted?found.length+Number(control.duplicate===table):null,
            error:control.failure===table})
        },
      }
    },
  } as unknown as Parameters<typeof readFilmOrderCheck>[0]
  return {db,calls,control,read:(selection=key)=>readFilmOrderCheck(db,selection)}
}
const run=(source:FilmOrderSource)=>session(source).read()
function editAll(s:FilmOrderSource,change:(row:FilmOrderSource['variant']|FilmOrderSource['order']['snapshot'])=>void){
  for(const row of [s.variant,s.order.snapshot])change(row)
  Object.assign(s.confirmed.items[0],structuredClone({size_note:s.variant.size_note,specification:s.variant.specification,
    width_mm:s.variant.width_mm}))
}

test('ロール入力から選択した発注へ。数量の単位を保ち、機械適合・歩留り・製造を決めず確認項目を返す',async()=>{
  for(const unit of ['kg','巻','m'] as const){
    const s=sample(unit)
    s.confirmed.items.unshift({...structuredClone(s.confirmed.items[0]),variant_id:id(97),spec_revision:id(98)})
    const before=structuredClone(s)
    const tab=session(s)
    tab.control.other.push({...structuredClone(s.order),id:id(66),source_quote_id:id(67)})
    const result=await tab.read()
    assert.equal(result.state,'questions')
    assert.deepEqual([result.unit,result.quantity,result.manufacture,result.purchase],[unit,300,false,false])
    assert.deepEqual([result.machine.widthMm,result.machine.thicknessMicrons,result.machine.coreMm,result.machine.outerMm],
      [350,60,76,230])
    assert.deepEqual([result.print.pitchMm,result.print.side,result.print.winding],[200,'外巻き','図面で指定'])
    assert.deepEqual([result.roll.lengthM,result.roll.weightKg,result.roll.spliceLimit],[500,10,0])
    assert.match(result.roll.check[0],/継ぎ目なし/)
    assert.doesNotMatch(JSON.stringify(result),/合成包装機|ROLL-TEST|10000000-|歩留り|yield/)
    assert.deepEqual(Object.fromEntries(tab.calls),{auth:2,profiles:2,deals:2,factory_purchase_orders:2,
      deal_quotes:2,deal_product_variants:2,phase1_confirmation_state:2})
    assert.deepEqual(s,before)
  }
})

test('規格・数量・単位・工場・発注違い、旧版、同じ規格が二つある場合は非開示',async()=>{
  const changes:((s:FilmOrderSource)=>void)[]=[
    s=>{s.order.id=id(80)},s=>{s.order.status='cancelled'},s=>{s.order.factory_id=id(80)},
    s=>{s.order.source_quote_id=id(80)},s=>{s.quote.status='rejected'},s=>{s.quote.deal_id=id(80)},
    s=>{s.quote.factory_response.line.product_id=id(80)},s=>{s.quote.factory_response.line.quantity=100},
    s=>{s.quote.factory_response.line.quantity_unit='巻'},s=>{s.quote.spec_revision=id(80)},
    s=>{s.order.snapshot.variant_id=id(80)},s=>{s.order.snapshot.quantity_unit='m'},
    s=>{s.order.snapshot.specification!.fields.pitch=250},s=>{s.order.snapshot.specification=null},
    s=>{s.confirmed.items[0].diagram!.sha256='b'.repeat(64)},s=>{s.confirmed.items[0].quantity_unit=null},
    s=>{s.variant.quantity_unit=null},s=>{s.variant.requested_quantities=[100]},
    s=>{s.confirmed.items.push(s.confirmed.items[0])},s=>{s.confirmed.items=[]},
    s=>{s.confirmed.stale=true},s=>{s.confirmed.revision=id(80)},s=>{s.confirmed.current=false},
    s=>{s.order.snapshot.size_note='関係ない入力'},s=>{s.deal.archived_at='2026-12-01'},
  ]
  for(const change of changes){
    const s=sample()
    change(s)
    assert.deepEqual(await run(s),held,change.toString())
  }
})

test('旧入力を規格に転記しない。単位・幅・巻き方向・重複・未記入・自由記載は確認先を明示',async()=>{
  const cases:[string,(row:FilmOrderSource['order']['snapshot'])=>void][]=[
    ['希望する見積単位と発注単位',row=>{row.size_note=updateRollField(row.size_note!,field('requestedUnit'),'巻')}],
    [field('width').label,row=>{row.width_mm=351}],
    [field('pitch').label,row=>{delete row.specification!.fields.pitch}],
    [field('winding').label,row=>{row.specification!.fields.winding='要確認'}],
    [field('side').label,row=>{row.size_note=updateRollField(row.size_note!,field('side'),'内巻き')}],
    [field('splice').label,row=>{row.size_note+='\n'+updateRollField('',field('splice'),'1')}],
    ['補足メモ・追加仕様',row=>{row.size_note+='\n社内名称・機密メモ'}],
    ['工場図面と規格の版',row=>{row.specification!.drawing!.version='C'}],
  ]
  for(const [issue,change] of cases){
    const s=sample()
    editAll(s,change)
    const result=await run(s)
    assert.equal(result.state,'clarify',issue)
    assert.ok(result.fields.includes(issue))
    assert.equal(result.manufacture||result.purchase,false)
    assert.doesNotMatch(JSON.stringify(result),/機密メモ|合成包装機|10000000-|quantity/)
  }
})

test('旧メモなしでも採用規格を使う。テープと継ぎ目の条件・図面の記録がない場合は質問を分離',async()=>{
  const s=sample('巻')
  editAll(s,row=>{
    row.size_note=null
    Object.assign(row.specification!.fields,{splice:1,tape:'中央'})
  })
  s.order.snapshot.diagram=s.confirmed.items[0].diagram=null
  const result=await run(s)
  assert.equal(result.state,'clarify')
  assert.deepEqual(result.fields,['テープの正式名称・基準','継ぎ目の位置・条件','工場図面と規格の版'])
  s.order.snapshot.diagram=s.confirmed.items[0].diagram=sample().order.snapshot.diagram
  editAll(s,row=>{Object.assign(row.specification!.fields,{splicePosition:'巻き終わり',tapeDetail:'合成中央'})})
  const next=await run(s)
  assert.equal(next.state,'questions')
  assert.deepEqual(next.roll.check.slice(0,2),['継ぎ目の許容数・位置','テープの用途・位置基準'])
})

test('担当外・別法人・取消・他案件では非開示。権限確認前に発注や顧客確認を読まない',async()=>{
  for(const role of ['admin','client','factory']){
    const tab=session(sample())
    tab.control.role=role
    assert.deepEqual(await tab.read(),held)
    assert.deepEqual([...tab.calls.keys()],['auth','profiles'])
  }
  const s=sample(),tab=session(s)
  s.deal.sales_user_id=id(99)
  assert.deepEqual(await tab.read(),held)
  s.deal.sales_user_id=s.scope.actorId
  s.deal.client_id=null
  assert.deepEqual(await tab.read(),held)
  assert.equal(tab.calls.has('factory_purchase_orders'),false)
  const wrong=session(sample())
  assert.deepEqual(await wrong.read({id:id(70),order:key.order}),held)
  assert.deepEqual(await wrong.read({id:key.id,order:id(70)}),held)
  assert.equal(wrong.calls.has('phase1_confirmation_state'),false)
  wrong.control.productDeal=id(70)
  assert.deepEqual(await wrong.read(),held)
})

test('確認途中での発注取消・移管・ユーザー交代・版変更・画面変更を検出',async()=>{
  const changes:((s:FilmOrderSource)=>void)[]=[
    s=>{s.deal.sales_user_id=id(99)},s=>{s.deal.client_id=id(99)},
    s=>{s.confirmed.latestId=id(99)},s=>{s.order.status='cancelled'},s=>{s.order.snapshot.quantity=100},
    s=>{s.variant.spec_revision=id(99)},s=>{s.quote.status='rejected'},
  ]
  for(const change of changes){
    const s=sample(),tab=session(s,(table,n)=>{if(table==='phase1_confirmation_state' && n===2)change(s)})
    assert.deepEqual(await tab.read(),held,change.toString())
    assert.equal(tab.calls.get('phase1_confirmation_state'),2)
  }
  const sessionChange=session(sample(),(table,n)=>{if(table==='auth' && n===2)sessionChange.control.actor=id(99)})
  assert.deepEqual(await sessionChange.read(),held)
  const selected={...key}
  const moved=session(sample(),(table,n)=>{if(table==='auth' && n===2)selected.order=id(80)})
  assert.deepEqual(await moved.read(selected),held)
})

test('再読できない原本や取得件数の不一致は保留。画面からの付加情報は使用しない',async()=>{
  const tables=['profiles','deals','factory_purchase_orders','deal_product_variants','deal_quotes']
  for(const table of tables){
    const tab=session(sample())
    tab.control.duplicate=table
    assert.deepEqual(await tab.read(),held,table)
  }
  for(const name of ['auth',...tables,'phase1_confirmation_state']){
    const tab=session(sample(),(table,n)=>{if(n===2 && name===table)tab.control.failure=name})
    assert.deepEqual(await tab.read(),held,name)
    assert.equal(tab.calls.get(name),2)
  }
  const tab=session(sample()),extra={...key,actorId:id(99)}
  assert.deepEqual(await tab.read(extra),held)
  assert.equal(tab.calls.size,0)
})

test('後着図面の社内採用と営業の見積・発注を照合。担当移管、供給条件変更、登録失効で保留',async()=>{
  const {base,next}=await filmEditions()
  const {factoryId,specRevision}=base.row
  const priceRevision=id(41),invitationId=id(42)
  const supply={incoterm:'FCA' as const,named_place:'合成出荷所',valid_until:'2099-12-31'}
  const s=sample()
  editAll(s,row=>Object.assign(row,{spec_revision:specRevision,size_note:null,
    specification:structuredClone(next.specification)}))
  Object.assign(s.confirmed.items[0],{spec_revision:specRevision,diagram:structuredClone(next.diagram)})
  s.order.factory_id=factoryId
  s.order.snapshot.diagram=structuredClone(next.diagram)
  Object.assign(s.quote,{factory_id:factoryId,spec_revision:specRevision,price_revision:priceRevision,source_type:'rfq_response'})
  Object.assign(s.quote.factory_response,{invitation_id:invitationId})
  Object.assign(s.quote.factory_response.line,{spec_revision:specRevision,moq:100,supply_terms:structuredClone(supply)})
  const tab=session(s)
  const ordered={quote_id:id(12),price_revision:priceRevision,quantity:300,quantity_unit:'kg',spec_revision:specRevision}
  tab.control.agreements.push({id:id(43),deal_id:key.id,status:'agreed',snapshot:{revision:id(8),lines:[ordered]}})
  // The retained selection is independent of later reads of either quote.
  const retained:FilmLineKey={dealId:key.id,companyId:id(11),quoteId:id(12),factoryId,productId:id(5),variantId:id(4),
    specRevision,priceRevision,quantity:300,quantityUnit:'kg',invitationId,confirmationId:id(9),revision:id(8)}
  type Entry=NonNullable<Awaited<ReturnType<FilmCatalogStore['read']>>>
  const records=new Map<string,Entry>([[base.id,{original:base,decision:null}],[next.id,{original:next,decision:null}]])
  let link:NonNullable<Awaited<ReturnType<FilmCatalogStore['forQuote']>>>=[]
  const store:FilmCatalogStore={
    read:async selected=>records.get(selected)??null,forQuote:async()=>structuredClone(link),
    async decide(expected,decision){
      assert.deepEqual(expected,records.get(next.id))
      records.set(next.id,{...expected,decision})
      return 'saved'
    },
  }
  const admin={auth:{getUser:async()=>({data:{user:{id:id(44)}}})},
    from:()=>({select:()=>({eq:()=>({count:1,data:[{id:id(44),role:'admin'}]})})})} as unknown as typeof tab.db
  const quote={id:key.id,quote:id(12)}
  const read=(selection:typeof key|typeof quote)=>readFilmOrderCheck(tab.db,selection,store)
  assert.deepEqual(await read(quote),held)
  assert.deepEqual(await read(key),held)
  const {review}=bindFilmCatalog(admin,store)
  const before=await review({action:'inspect',id:next.id})
  assert.equal(before.state,'review')
  assert.equal((await review({action:'adopt',id:next.id,reviewKey:before.reviewKey})).state,'adopted')
  const decision=records.get(next.id)?.decision
  assert.ok(decision)
  link=[{key:retained,decision,salesId:id(10),supply}]
  assert.deepEqual(await read(quote),held)
  assert.ok(next.diagram)
  const comparison={id:id(45),revision:id(46)}
  const permission=new AbortController()
  const grant={...comparison,purpose:'film-comparison' as const,salesId:id(10),key:structuredClone(retained),
    row:structuredClone(next.row),registeredId:base.id,originalId:next.id,decisionId:decision.id,
    drawing:structuredClone(next.diagram),validFrom:next.validFrom,expiresAt:next.expiresAt}
  link=[{...link[0],comparison}]
  store.comparison=async()=>({grant,invalidated:permission.signal})
  const result=await read(quote)
  assert.ok(result.state==='questions'&&'catalog' in result)
  assert.deepEqual([result.catalog,result.unit,result.quantity,result.machine.widthMm,result.roll.lengthM],
    ['adopted','kg',300,350,500])
  assert.deepEqual([result.publish,result.manufacture,result.purchase,result.drawingVerified,
    result.physicalVerified,result.rightsVerified],[false,false,false,false,false,false])
  assert.doesNotMatch(JSON.stringify(result),/Id|revision|sha256|合成出荷所|ROLL-TEST|40000000-/)
  assert.deepEqual(await read(key),result)
  for(const [row,patch] of [[s.confirmed,{latestId:id(80)}],[s.quote,{price_revision:id(81)}],
    [s.quote.factory_response,{invitation_id:id(82)}],[s.quote.factory_response.line,{quantity_unit:'m'}],
    [s.quote.factory_response.line,{supply_terms:{...supply,named_place:'別の出荷所'}}]] as const){
    const before={...row}
    Object.assign(row,patch)
    assert.deepEqual(await read(quote),held)
    Object.assign(row,before)
  }
  ordered.price_revision=id(83)
  assert.deepEqual(await read(key),held)
  assert.deepEqual(await read(quote),result)
  ordered.price_revision=priceRevision
  for(const actorId of [id(84),id(10)]){
    Object.assign(s.scope,{actorId})
    tab.control.actor=s.deal.sales_user_id=actorId
    assert.deepEqual(await read(key),actorId===id(84)?held:result)
  }
  const current=store.comparison
  store.comparison=async()=>({grant:{...grant,row:{...grant.row,page:2}},invalidated:permission.signal})
  assert.deepEqual(await read(key),held)
  store.comparison=current
  records.delete(base.id)
  assert.deepEqual(await read(key),held)
  assert.deepEqual(await read(quote),held)
  records.set(base.id,{original:base,decision:null})
  assert.deepEqual(await read(quote),result)
  permission.abort()
  assert.deepEqual(await read(quote),held)
  assert.deepEqual(await read(key),held)
  assert.deepEqual(await readFilmOrderCheck(tab.db,key,null),held)
  const independent=await tab.read()
  assert.ok(independent.state==='questions'&&!('catalog' in independent))
})

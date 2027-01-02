import assert from 'node:assert/strict'
import { test } from 'node:test'
import { adoptedCup, book, otherId, digest, filmEditions, filmProposal } from './fixtures/product-adoption'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { CupDesigner } from '../src/components/product/cup-designer'
import { cupReplyExample } from './fixtures/product-reply'
import { buyer, factoryPacking, paperCup, priceBook, sales } from './fixtures/standard-cup'
import { draftCupCatalog, type CupCatalogCell } from '../src/lib/product/catalog-evidence'
import { bindCupCatalog, bindFilmCatalog, readCustomerCupQuote, readCustomerCupStudio, readPrintAdoption, type CupCatalogCandidate,
  type CupCatalogStore, type CustomerCupStudioSource, type FilmCatalogOriginal, type FilmCatalogStore } from '../src/lib/product/catalog-adoption'
import { inspectCup, inspectQuoteCup, sampleD1 } from '../src/lib/product/catalog'
import { bindCupReviewUse } from '../src/lib/product/material-review'
import { cupMesh } from '../src/lib/product/geometry'
import { designForQuote, quoteArtwork, revise } from '../src/lib/product/artwork'
import { sharedFields } from '../src/lib/process/package-spec'
import { compareSpecifications } from '../src/lib/process/variant-comparison'
import { reviewTier } from '../src/lib/contracts/catalog'


test('カタログの同じ列の350mlと400mlを行ごとに既存の規格比較へ渡す。未確認の項目は補完しない',async()=>{
  const {a,b,bytes,reading}=await book()
  const before=structuredClone(reading)
  const first=await draftCupCatalog(a,bytes,reading)
  const second=await draftCupCatalog(b,bytes,reading)
  assert.equal(first.state,'draft')
  assert.equal(second.state,'draft')
  assert.deepEqual(reading,before)
  assert.deepEqual(first.source,a)
  assert.deepEqual(second.source,b)
  assert.deepEqual(second.evidence.find(x=>x.field==='thickness'),{column:6,field:'thickness',value:'0.40',unit:'mm'})
  assert.equal(first.fields.spec_revision,a.specRevision)
  assert.equal(second.fields.spec_revision,b.specRevision)
  assert.deepEqual(first.fields.specification.fields,{capacity:350,rim:90,base:55,height:110,thickness:.35,basisWeight:320})
  assert.equal(first.fields.specification.drawing,null)
  assert.deepEqual(first.fields.pending_fields,['コーティング','蓋の互換性・品番','印刷色・加工','食品接触','個装・梱包条件'])
  const comparison=compareSpecifications([first,second].map(x=>({specification:x.fields.specification,summary:'',notes:'',quantities:''})))
  assert.deepEqual(comparison.find(r=>r.id==='cup/capacity')?.values,['350 ml','400 ml'])
  assert.deepEqual(comparison.find(r=>r.id==='cup/thickness')?.values,['0.35 mm','0.4 mm'])
  assert.equal(comparison.find(r=>r.id==='cup/rim')?.different,false)
  assert.deepEqual(sharedFields(first.fields),['容量　350ml','口径　90mm','底径　55mm','高さ　110mm','紙厚　0.35mm','紙の坪量　320g/m²'])
  const product={...paperCup,specification:first.fields.specification}
  assert.deepEqual(reviewTier({product,price:null,packing:null},'',100,0,'exercise'),{state:'quote',reason:'商品仕様の確認が必要です'})
})

test('カタログで他行の同列、別版、別商品、重複、単位混在、読取不明を数字の候補にしない',async()=>{
  const {a,b,first,second,bytes,reading}=await book()
  async function held(cells:CupCatalogCell[],reason:string) {
    assert.deepEqual(await draftCupCatalog(a,bytes,{...reading,cells}),{state:'hold',reason})
  }
  const replace=(patch:Partial<CupCatalogCell>)=>[{...first[0],...patch},...first.slice(1)]
  await held([...first.slice(1),...second],'unreadable')
  await held(replace({sku:b.sku}),'row')
  await held(replace({specRevision:b.specRevision}),'row')
  await held(replace({row:3}),'row')
  await held([...first,{...first[0],row:4}],'row')
  await held([...first,first[1]],'duplicate')
  await held(replace({column:first[1].column}),'duplicate')
  await held(replace({unit:'L'}),'unit')
  await held(replace({quantityUnit:'kg'}),'unit')
  await held(replace({unit:''}),'unit')
  await held(replace({legible:false}),'unreadable')
  await held(replace({value:''}),'unreadable')
  for (const value of ['350 ml','350/400','0','-1','1000000001']) await held(replace({value}),'value')
  const missingWeight=await draftCupCatalog(a,bytes,{...reading,cells:first.slice(0,-1)})
  assert.equal(missingWeight.state,'draft')
  assert.equal(missingWeight.fields.specification.fields.basisWeight,undefined)
})

test('カタログの工場、版、原本の差替え・欠測、対象ページ外、白紙を保留。原文や工場情報は保留結果に出さない',async()=>{
  const {a,first,bytes,reading}=await book()
  const source={state:'hold',reason:'source'}
  for (const patch of [{version:'F0'},{sha256:'0'.repeat(64)},{factoryId:otherId}]) {
    assert.deepEqual(await draftCupCatalog({...a,...patch},bytes,reading),source)
    assert.deepEqual(await draftCupCatalog(a,bytes,{...reading,cells:[{...first[0],...patch},...first.slice(1)]}),source)
  }
  assert.deepEqual(await draftCupCatalog(a,null,reading),source)
  assert.deepEqual(await draftCupCatalog(a,bytes,null),{state:'hold',reason:'unreadable'})
  assert.deepEqual(await draftCupCatalog(a,bytes.slice(0,-1),reading),source)
  for (const patch of [{from:1,to:1},{from:0},{to:3},{to:12}]) {
    assert.deepEqual(await draftCupCatalog(a,bytes,{...reading,...patch}),{state:'hold',reason:'range'})
  }
  const broken=new TextEncoder().encode('synthetic malformed PDF')
  const sha256=digest(broken)
  assert.deepEqual(await draftCupCatalog({...a,sha256},broken,{...reading,cells:first.map(c=>({...c,sha256}))}),source)
  assert.deepEqual(await draftCupCatalog({...a,page:1},bytes,{from:1,to:2,cells:first.map(c=>({...c,page:1}))}),
    {state:'hold',reason:'unreadable'})
})

test('管理者が図面前の規格・素材・箱を同じカタログに一度だけ登録し、採用とは分けて再照会する',async()=>{
  const {original:{studio,...original},id}=await adoptedCup()
  assert.ok(studio)
  const material=studio.detail.material
  const proposal:CupCatalogCandidate={...original,id:id(8),drawing:null,rights:null,material,
    product:{...original.product,specification:{...original.product.specification,drawing:null}},
    carton:{...original.carton,materialRevision:material.revision}}
  let actor=id(9),role='sales',reads=0,writes=0,decisions=0
  let source:CupCatalogCandidate|null=proposal
  let entry:Awaited<ReturnType<CupCatalogStore['read']>>=null
  const db={auth:{getUser:async()=>({data:{user:{id:actor}}})},
    from:()=>({select:()=>({eq:()=>({count:1,data:[{id:actor,role}]})})})} as unknown as SupabaseClient
  const store:CupCatalogStore={
    proposal:async key=>{reads++;return key===proposal.id?source:null},
    read:async key=>{reads++;return key===proposal.id?entry:null},forQuote:async()=>null,
    register:async(expected,by)=>{
      assert.equal(by,id(9))
      assert.deepEqual(expected,proposal)
      assert.equal(entry,null)
      writes++
      entry={original:structuredClone(expected),decision:null}
      return 'saved'
    },
    decide:async()=>{decisions++;return 'conflict'},
  }
  const {candidate,review}=bindCupCatalog(db,store)
  const preview={id:proposal.id,action:'inspect'} as const
  assert.equal((await candidate(preview)).state,'held')
  role='client'
  assert.equal((await candidate(preview)).state,'held')
  assert.equal(reads,0)
  role='admin'
  const first=await candidate(preview)
  assert.equal(first.state,'candidate')
  assert.equal(first.spec.material.revision,material.revision)
  assert.equal(first.spec.packing.unitsPerCarton,100)
  assert.equal(first.spec.fields.capacity,350)
  assert.equal(first.spec.catalogId,original.product.catalogId)
  assert.doesNotMatch(JSON.stringify(first),/Private supplier|factoryId|sha256|pdf|rights/)
  const save={id:proposal.id,action:'register',candidateKey:first.candidateKey} as const
  actor=id(10)
  assert.equal((await candidate(save)).state,'held')
  actor=id(9)
  source={...proposal,material:{...material,revision:'M2'}}
  assert.equal((await candidate(preview)).state,'held')
  source={...source,carton:{...source.carton,materialRevision:'M2'}}
  assert.equal((await candidate(save)).state,'held')
  assert.equal(writes,0)
  source=proposal
  const registered=await candidate(save)
  assert.equal(registered.state,'registered')
  assert.deepEqual(registered,{...first,state:'registered'})
  assert.deepEqual([registered.purchase,registered.manufacture,registered.publish],[false,false,false])
  assert.deepEqual(await bindCupCatalog(db,store).candidate(preview),registered)
  assert.deepEqual(await candidate(save),registered)
  assert.equal(writes,1)
  const checked=await review(preview)
  assert.equal(checked.state,'review')
  assert.equal(checked.decision,null)
  assert.deepEqual(await review({id:proposal.id,action:'adopt',reviewKey:checked.reviewKey}),
    {state:'held',reason:'drawing',purchase:false,manufacture:false,publish:false})
  assert.equal(decisions,0)
  source={...proposal,current:false}
  assert.equal((await candidate(preview)).state,'held')
  source=null
  assert.equal((await candidate(save)).state,'held')
  assert.equal(writes,1)
})

test('フィルムの材質・幅・厚みと最低数量を一度登録。図面前の候補は比較や採用に使えない',async()=>{
  const {proposal,cells,fields,id}=await filmProposal()
  let actor=id(4),role='sales',reads=0,writes=0,decisions=0
  let source:FilmCatalogOriginal|null=proposal,entry:Awaited<ReturnType<FilmCatalogStore['read']>>=null
  const db={auth:{getUser:async()=>({data:{user:{id:actor}}})},
    from:()=>({select:()=>({eq:()=>({count:1,data:[{id:actor,role}]})})})} as unknown as SupabaseClient
  const store:FilmCatalogStore={
    proposal:async key=>{reads++;return key===proposal.id?source:null},
    read:async key=>{reads++;return key===proposal.id?entry:null},forQuote:async()=>null,
    async register(expected,by){
      assert.equal(by,id(4))
      assert.deepEqual(expected,proposal)
      assert.equal(entry,null)
      writes++
      entry={original:structuredClone(expected),decision:null}
      throw Error('lost acknowledgement')
    },
    decide:async()=>{decisions++;return 'conflict'},
  }
  const {candidate,review}=bindFilmCatalog(db,store)
  const preview={id:proposal.id,action:'inspect'} as const
  assert.equal((await candidate(preview)).state,'held')
  role='client'
  assert.equal((await candidate(preview)).state,'held')
  assert.equal(reads,0)
  role='admin'
  const first=await candidate(preview)
  assert.equal(first.state,'candidate')
  assert.deepEqual(first.spec.fields,fields)
  assert.deepEqual([first.spec.unit,first.spec.minimumUnits],['kg',100])
  assert.ok(first.spec.pendingFields.includes('図面番号・版・参照位置'))
  assert.doesNotMatch(JSON.stringify(first),/factoryId|sha256|pdf|reading|factory_response/)
  const save={id:proposal.id,action:'register',candidateKey:first.candidateKey} as const
  actor=id(5)
  assert.equal((await candidate(save)).state,'held')
  actor=id(4)
  for(const patch of [{row:3},{version:'F2'},{factoryId:id(6)},{quantityUnit:'m'},{value:'PP'},{legible:false}]){
    source={...proposal,reading:{...proposal.reading,cells:[{...cells[0],...patch},...cells.slice(1)]}}
    assert.equal((await candidate(preview)).state,'held')
  }
  source={...proposal,pdf:null}
  assert.equal((await candidate(preview)).state,'held')
  source={...proposal,reading:{...proposal.reading,cells:cells.slice(0,-1)}}
  assert.equal((await candidate(preview)).state,'held')
  source={...proposal,expiresAt:'2099-01-01T00:00:00Z'}
  assert.equal((await candidate(save)).state,'held')
  assert.equal(writes,0)
  source=proposal
  assert.equal((await candidate(save)).state,'unknown')
  const recovered=await bindFilmCatalog(db,store).candidate(preview)
  assert.deepEqual(recovered,{...first,state:'registered'})
  assert.deepEqual(await candidate(save),recovered)
  assert.deepEqual([recovered.drawingVerified,recovered.physicalVerified,recovered.rightsVerified,
    recovered.purchase,recovered.manufacture,recovered.publish],[false,false,false,false,false,false])
  const checked=await review(preview)
  assert.equal(checked.state,'review')
  assert.equal(checked.checked.state,'held')
  assert.equal((await review({id:proposal.id,action:'adopt',reviewKey:checked.reviewKey})).state,'held')
  source=null
  assert.equal((await candidate(preview)).state,'held')
  assert.deepEqual([writes,decisions],[1,0])
})

test('フィルムの図面は登録済みの同一規格に別版で追加。社内比較の採用後も元の登録が必要',async()=>{
  const {base,next,id}=await filmEditions()
  let role='admin',actor=id(24),source=base
  const db={auth:{getUser:async()=>({data:{user:{id:actor}}})},
    from:()=>({select:()=>({eq:()=>({count:1,data:[{id:actor,role}]})})})} as unknown as SupabaseClient
  type Entry=NonNullable<Awaited<ReturnType<FilmCatalogStore['read']>>>
  const records=new Map<string,Entry>()
  let changed:'actor'|'document'|null=null
  const store:FilmCatalogStore={
    read:async key=>records.get(key)??null,forQuote:async()=>null,
    proposal:async key=>source.id===key?source:null,
    async transaction({id:key,registrationId},select){
      const entry=records.get(key)??null
      const proposal=structuredClone(source)
      if(changed==='document')proposal.pdf![0]^=1
      const change=await select({actor:{role:'admin',actorId:changed==='actor'?id(25):actor},proposal,entry,
        registration:registrationId?records.get(registrationId)??null:null})
      if(!change)return 'conflict'
      if(change.kind==='register'){
        assert.equal(change.actorId,actor)
        assert.equal(entry,null)
        records.set(key,{original:proposal,decision:null})
      }else{
        assert.deepEqual(records.get(base.id),{original:base,decision:null})
        assert.ok(entry)
        assert.equal(change.decision.actorId,actor)
        records.set(key,{...entry,decision:change.decision})
      }
      return 'saved'
    },
  }
  const {candidate,review}=bindFilmCatalog(db,store)
  const inspect={id:next.id,action:'inspect'} as const
  source=next
  assert.equal((await candidate(inspect)).state,'held')
  async function register(item:FilmCatalogOriginal){
    source=item
    const check=await candidate({id:item.id,action:'inspect'})
    assert.equal(check.state,'candidate')
    const save={id:item.id,action:'register',candidateKey:check.candidateKey} as const
    if(item===next){
      for(const conflict of ['actor','document'] as const){
        changed=conflict
        assert.equal((await candidate(save)).state,'held')
        assert.equal(records.has(item.id),false)
      }
      changed=null
    }
    const result=await candidate(save)
    assert.equal(result.state,'registered')
    assert.deepEqual(await candidate(save),result)
  }
  await register(base)
  const original=await review({id:base.id,action:'inspect'})
  assert.equal(original.state,'review')
  assert.equal((await review({id:base.id,action:'adopt',reviewKey:original.reviewKey})).state,'held')
  for(const item of [{...next,id:base.id},{...next,registration:undefined},{...next,diagram:null},
    {...next,diagram:{...next.diagram!,version:'C'}},{...next,expiresAt:'2101-01-01T00:00:00Z'}]){
    source=item
    assert.equal((await candidate({id:item.id,action:'inspect'})).state,'held')
  }
  source=next
  for(const row of [{page:2},{row:3},{version:'F2'},{specRevision:id(26)},{quantityUnit:'m' as const}]){
    records.set(base.id,{original:{...base,row:{...base.row,...row}},decision:null})
    assert.equal((await candidate(inspect)).state,'held')
  }
  records.set(base.id,{original:base,decision:null})
  await register(next)
  assert.equal(records.size,2)
  const checked=await review(inspect)
  assert.equal(checked.state,'review')
  assert.equal(checked.checked.state,'checked')
  const adopt={id:next.id,action:'adopt',reviewKey:checked.reviewKey} as const
  role='sales'
  assert.equal((await review(adopt)).state,'held')
  role='admin'
  actor=id(25)
  assert.equal((await review(adopt)).state,'held')
  actor=id(24)
  records.set(base.id,{original:{...base,minimumUnits:200},decision:null})
  assert.equal((await review(adopt)).state,'held')
  assert.equal(records.get(next.id)?.decision,null)
  records.set(base.id,{original:base,decision:null})
  const result=await review(adopt)
  assert.equal(result.state,'adopted')
  assert.deepEqual([result.drawingVerified,result.physicalVerified,result.rightsVerified,
    result.publish,result.purchase,result.manufacture],[false,false,false,false,false,false])
  assert.deepEqual(records.get(base.id),{original:base,decision:null})
  assert.equal(records.get(next.id)?.decision?.action,'adopt')
  records.delete(base.id)
  const missing=await bindFilmCatalog(db,store).review(inspect)
  assert.equal(missing.state,'review')
  assert.equal(missing.checked.state,'held')
  assert.doesNotMatch(JSON.stringify(missing),/sha256|pdf|reading/)
})

test('登録済み紙カップの図面と許可は別版に追加し、採用後も見積の指定と元の登録を照合する',async()=>{
  const {id,original:{studio,...original}}=await adoptedCup()
  assert.ok(studio)
  const material=studio.detail.material
  const base:CupCatalogCandidate={...original,id:id(21),drawing:null,rights:null,material,
    product:{...original.product,specification:{...original.product.specification,drawing:null}},
    carton:{...original.carton,materialRevision:material.revision}}
  const next:CupCatalogCandidate={...original,id:id(22),material,carton:base.carton,studio,
    validFrom:'2026-10-01T00:00:00Z',expiresAt:'2099-01-01T00:00:00Z',
    registration:{id:base.id,validFrom:base.validFrom,expiresAt:base.expiresAt}}
  const actor=id(23)
  let role='admin',proposal=base,linked=false
  const db={auth:{getUser:async()=>({data:{user:{id:actor}}})},
    from:()=>({select:()=>({eq:()=>({count:1,data:[{id:actor,role}]})})})} as unknown as SupabaseClient
  type Entry=NonNullable<Awaited<ReturnType<CupCatalogStore['read']>>>
  const records=new Map<string,Entry>()
  const {dealId,productId,variantId,reply,selected}=cupReplyExample
  const line={dealId,companyId:buyer.clientId,factoryId:base.row.factoryId,productId,
    variantId,specRevision:base.row.specRevision,quoteId:selected.quoteId,priceRevision:priceBook.priceRevision,quantity:100}
  // Independent sales fixture. Its retained RFQ and confirmation IDs are
  // not populated from the live reply at lookup time.
  const pinReply={salesId:sales.actorId,invitationId:id(31),confirmationId:id(32),confirmationRevision:id(33)}
  const selection={id:dealId,quote:selected.quoteId}
  const answer={...cupReplyExample.line,supply_terms:{...cupReplyExample.line.supply_terms,valid_until:'2099-12-31'}}
  const quote={...reply,status:'drafting',source_type:'rfq_response',factory_unit_price_usd:answer.unit_price_usd,
    line:answer,invitation:id(31)}
  const user={id:sales.actorId,role:'sales'}
  const deal={id:dealId,sales_user_id:String(user.id),client_id:buyer.clientId,archived_at:null}
  const variant={id:variantId,product_id:productId,spec_revision:paperCup.specRevision,quantity_unit:'個',
    requested_quantities:[100],specification:structuredClone(paperCup.specification)}
  const state={latestId:id(32),revision:id(33),current:true,stale:false,items:[{variant_id:variantId,
    spec_revision:paperCup.specRevision,quantity_unit:'個',quantities:[100],
    specification:structuredClone(paperCup.specification),diagram:structuredClone(original.drawing)}]}
  const rows={profiles:user,deals:deal,deal_quotes:quote,deal_product_variants:variant}
  const staff={auth:{getUser:async()=>({data:{user}})},
    from:(table:keyof typeof rows)=>({select(){return this},eq(){return this},count:1,data:[rows[table]]}),
    rpc:(name:string)=>{assert.equal(name,'phase1_confirmation_state');return {data:state}},
  } as unknown as SupabaseClient
  let retained=false,referenceChanged=false
  const store:CupCatalogStore={
    proposal:async key=>key===proposal.id?proposal:null,
    read:async key=>records.get(key)??null,
    async transaction({id,registrationId},select){
      const entry=records.get(id)??null
      const registration=registrationId?records.get(registrationId)??null:null
      const change=await select({actor:{role:'admin',actorId:actor},proposal,entry,
        registration:referenceChanged?{original:{...base,minimumUnits:200},decision:null}:registration})
      if(!change)return 'conflict'
      if(change.kind==='register'){
        assert.equal(entry,null)
        records.set(id,{original:structuredClone(proposal),decision:null})
      }else{
        assert.ok(entry)
        assert.equal(change.decision.actorId,actor)
        records.set(id,{...entry,decision:change.decision})
      }
      return 'saved'
    },
    async forQuote(){
      const decision=records.get(next.id)?.decision
      return linked&&decision?[{key:line,originalId:next.id,decisionId:decision.id,
        packingRevision:next.carton.packing.packingRevision,...(retained?{reply:pinReply}:{})}]:null
    },
  }
  const {candidate,review}=bindCupCatalog(db,store)
  for(const item of [base,next]){
    const inspect={id:item.id,action:'inspect'} as const
    if(item===next){
      proposal={...next,material:{...material,revision:'other'},studio:undefined,
        carton:{...next.carton,materialRevision:'other'}}
      assert.equal((await candidate(inspect)).state,'held')
      proposal={...next,rights:null}
      assert.equal((await candidate(inspect)).state,'held')
    }
    proposal=item
    const preview=await candidate(inspect)
    assert.equal(preview.state,'candidate')
    assert.equal((await candidate({id:item.id,action:'register',candidateKey:preview.candidateKey})).state,'registered')
    assert.equal(records.get(item.id)?.decision,null)
  }
  const check=await review({id:next.id,action:'inspect'})
  assert.equal(check.state,'review')
  assert.equal(check.checked.state,'checked')
  const adopt={id:next.id,action:'adopt',reviewKey:check.reviewKey} as const
  role='sales'
  assert.equal((await review(adopt)).state,'held')
  assert.equal(records.get(next.id)?.decision,null)
  role='admin'
  referenceChanged=true
  assert.equal((await review(adopt)).state,'held')
  assert.equal(records.get(next.id)?.decision,null)
  referenceChanged=false
  assert.equal((await review(adopt)).state,'adopted')
  assert.deepEqual(records.get(base.id),{original:base,decision:null})
  const decision=records.get(next.id)?.decision
  assert.ok(decision)
  const pin={decision,shapeRevision:studio.shapeRevision}
  assert.equal(await readPrintAdoption(store,line,pin),null)
  linked=true
  const checkReply=()=>bindCupCatalog(staff,store).read(selection)
  assert.equal((await checkReply()).state,'held')
  retained=true
  assert.equal((await bindCupCatalog(db,store).read(selection)).state,'held')
  const matched=await checkReply()
  assert.equal(matched.state,'adopted')
  assert.equal(matched.decisionId,decision.id)
  assert.deepEqual([matched.manufacture,matched.purchase,matched.publish],[false,false,false])
  assert.doesNotMatch(JSON.stringify(matched),/invitation|factoryId|unit_price|named_place|sha256|salesId/)
  for(const [record,patch] of [[quote,{invitation:id(34)}],[quote,{price_revision:id(35)}],
    [quote,{factory_unit_price_usd:0.2}],[answer,{gross_weight_kg:1.39}],[answer,{carton_w_cm:24}],
    [state,{revision:id(36)}],[state,{latestId:id(37)}],[pinReply,{salesId:id(38)}],
    [deal,{sales_user_id:id(39)}]] as const){
    const before={...record}
    Object.assign(record,patch)
    assert.equal((await checkReply()).state,'held')
    Object.assign(record,before)
  }
  assert.deepEqual(await checkReply(),matched)
  const proof=await readPrintAdoption(store,line,pin)
  assert.ok(proof)
  assert.deepEqual(proof.master.carton,base.carton)
  assert.deepEqual(proof.master.detail.material,material)
  assert.equal(await proof.recheck(),true)

  // The registered item is also independently authorised for one internal
  // review. Neither this product selection nor the quote supplies a grant.
  const viewer={role:'admin',actorId:id(41)} as const,campaignId=id(42)
  const subject={sku:paperCup.sku,specRevision:paperCup.specRevision,clientId:buyer.clientId,dealId,
    campaignId,requestId:id(43),draftRevision:2,adoptedVersion:5,adoptedSeal:'e'.repeat(64)}
  const file={kind:'3d' as const,reference:id(44),sha256:'a'.repeat(64),revision:2,permissionRevision:3}
  const grant={actorId:viewer.actorId,subject,invalidated:new AbortController().signal,
    materials:[{...file,use:'internal-review' as const,approved:true,validUntil:next.expiresAt}]}
  assert.ok(next.drawing)
  const use={scope:'internal-review' as const,state:'approved' as const,validFrom:next.validFrom,
    validUntil:next.expiresAt,subject:structuredClone(subject),materials:[structuredClone(file)],
    adoption:structuredClone(pin),drawing:structuredClone(next.drawing),materialRevision:material.revision,
    materialReference:material.basis.reference,invalidated:new AbortController().signal}
  const registration=new AbortController()
  const source={catalog:{async read(originalId:string){
    const entry=await store.read(originalId)
    return entry&&originalId===base.id?{...entry,invalidated:registration.signal}:entry
  }},current:async()=>[use]}
  const reviewUse=bindCupReviewUse(paperCup,source)
  const checkUse=()=>reviewUse(viewer,dealId,campaignId,grant)
  const permitted=await checkUse()
  assert.ok(permitted)
  assert.doesNotMatch(JSON.stringify(permitted),/materialReference|drawing|decision|catalogId/)
  assert.equal(await bindCupReviewUse({...paperCup,catalogId:id(45)},source)(viewer,dealId,campaignId,grant),null)
  use.materialReference='other'
  assert.equal(await checkUse(),null)
  use.materialReference=material.basis.reference
  records.set(base.id,{original:{...base,pdf:null},decision:null})
  assert.equal((await checkReply()).state,'held')
  assert.equal(await proof.recheck(),false)
  assert.equal(await checkUse(),null)
  records.set(base.id,{original:base,decision:null})
  registration.abort()
  assert.equal(permitted.invalidated.aborted,true)
  assert.equal(await checkUse(),null)
  records.set(base.id,{original:{...base,current:false},decision:null})
  assert.equal(await readPrintAdoption(store,line,pin),null)
})

test('本人の紙カップ | 管理者採用版と有効な表示許可から3Dと見積のみ。版差し替え・失効・会社変更は保留',async()=>{
  const {id,basis,row,drawing,rights,studio,key,period,original,entry:adopted,adoption}=await adoptedCup()
  let entry=adopted
  assert.ok(entry.decision)
  const grant=structuredClone({...period,...key,buyer,purpose:'quote-preview' as const,decision:entry.decision,
    factoryId:row.factoryId,catalogId:paperCup.catalogId,drawing,rightsId:rights.id,shapeRevision:studio.shapeRevision,
    materialRevision:studio.detail.material.revision,packingRevision:factoryPacking.packing.packingRevision})
  let company:string=buyer.clientId,role='client',reads=0
  const db={auth:{getUser:async()=>({data:{user:{id:buyer.actorId}}})},rpc:(name:string)=>{
    assert.equal(name,'phase1_customer_workspace')
    const account={id:'account',ordinal:0,section:'account',company_id:company,payload:{id:buyer.actorId,role,
      profileId:buyer.actorId,company:'試験会社',orders:[],dateMode:'unavailable',dates:null}}
    return {order(){return this},range(){return {count:1,data:[account],error:null}}}
  }} as unknown as SupabaseClient
  const source:CustomerCupStudioSource={read:async value=>value===original.id?entry:null,forBuyer:async(scope,selected)=>{
    reads++
    return scope.actorId===buyer.actorId&&scope.clientId===buyer.clientId&&selected.sku===key.sku?[grant]:null
  }}
  const open=(changes:Partial<CustomerCupStudioSource>={})=>readCustomerCupStudio(db,key,{...source,...changes})
  const result=await open()
  assert.equal(result.state,'quote')
  assert.equal(result.purchase||result.manufacture||result.publish,false)
  const props:Parameters<typeof CupDesigner>[0]=result.props
  const {offer,detail,scope}=props
  assert.equal(props.quoteOnly,true)
  assert.equal(offer.price,null)
  assert.deepEqual(scope,buyer)
  const serialized=JSON.stringify(props)
  for(const privateField of [row.factoryId,drawing.id,drawing.sha256,rights.id,row.sha256,adoption.decisionId,
    entry.decision.content,basis.reference])assert.ok(!serialized.includes(privateField))
  const item=inspectQuoteCup(offer,detail)
  const mesh=cupMesh(item.dimensions)
  assert.ok(mesh.triangles.length>0)
  assert.equal(mesh.dimensions.rollRadius,1.9)
  assert.equal(mesh.dimensions.floorInset,4.5)
  assert.equal(item.materialRevision,studio.detail.material.revision)
  assert.equal(reviewTier(offer,buyer.clientId,100,Date.now(),'approved').state,'quote')
  assert.throws(()=>inspectQuoteCup({...offer,price:priceBook},detail))
  assert.throws(()=>inspectCup(offer,detail))
  assert.throws(()=>inspectQuoteCup(offer,sampleD1))
  assert.throws(()=>revise(scope,item.product,'green'))
  const draft=quoteArtwork.revise(scope,item.product,'green')
  const declared={...draft,declared:true}
  assert.throws(()=>quoteArtwork.designForQuote(scope,item.product,'green',draft,draft.ref.revision))
  assert.throws(()=>designForQuote(scope,paperCup,'green',declared,draft.ref.revision))
  assert.equal(quoteArtwork.designForQuote(scope,item.product,'green',declared,draft.ref.revision).rights,'pending')
  const request={...key,edition:result.props.quoteEdition,quantity:item.carton.unitsPerCarton+1}
  const review=(overrides:Partial<CustomerCupStudioSource>={})=>readCustomerCupQuote(db,request,{...source,...overrides})
  const blocked={state:'held',manufacture:false,purchase:false,publish:false}
  assert.deepEqual(await review(),{state:'draft',...request,unit:item.carton.unit,cartons:2,partial:true,
    manufacture:false,purchase:false,publish:false})
  assert.deepEqual(await readCustomerCupQuote(db,{...request,quantity:0},source),blocked)
  assert.deepEqual(await readCustomerCupQuote(db,{...request,quantity:1,design:declared} as typeof request,source),blocked)
  assert.deepEqual(await review({forBuyer:async()=>[]}),blocked)
  assert.deepEqual(await review({forBuyer:async()=>[{...grant,expiresAt:period.validFrom}]}),blocked)
  assert.deepEqual(await readCustomerCupQuote(db,{...request,edition:'0'.repeat(64)},source),blocked)
  const held={state:'held',props:null,manufacture:false,purchase:false,publish:false}
  assert.deepEqual(await readCustomerCupStudio(db,key),held)
  assert.deepEqual(await open({forBuyer:async()=>[grant,grant]}),held)
  for(const patch of [{materialRevision:'stale'},{shapeRevision:'stale'},{rightsId:id(12)},
    {buyer:{...buyer,actorId:id(7)}},{expiresAt:period.validFrom},{decision:{...grant.decision,content:'old'}}])
    assert.deepEqual(await open({forBuyer:async()=>[{...grant,...patch}]}),held)
  for(const patch of [{drawing:null},{rights:null},{studio:undefined},{published:false},
    {studio:{...studio,detail:{...studio.detail,rollRadiusMm:1.85}}}]){
    entry={...adopted,original:{...original,...patch}}
    assert.deepEqual(await open(),held)
  }
  entry=adopted
  let n=0
  assert.deepEqual(await open({forBuyer:async()=>++n===1?[grant]:null}),held)
  assert.deepEqual(await open({read:async()=>{company=id(8);return entry}}),held)
  company=buyer.clientId
  role='factory'
  const seen=reads
  assert.deepEqual(await open(),held)
  assert.equal(reads,seen)
})

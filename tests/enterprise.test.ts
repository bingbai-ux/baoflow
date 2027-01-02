import test from 'node:test'
import assert from 'node:assert/strict'
import { approveEnterprise, enterpriseConsent, enterpriseEvents, enterpriseHistory, enterpriseProgress, enterpriseSample, enterpriseTaxSample, reviewEnterprise,
  type EnterpriseCase } from './fixtures/enterprise'
import { cupOffer, priceBook } from './fixtures/standard-cup'

const other='aaaaaaaa-0000-4000-8000-000000000123'

test('法人専用の500個の契約を申請し、別の責任者の社内決裁まで進む',()=>{
  const c=enterpriseSample()
  const {lines,clientId,dealId,requestId}=structuredClone(c.intent)
  const review=reviewEnterprise(c,{lines,clientId,dealId,requestId})
  assert.deepEqual([review.state,review.quantity,review.cartons,review.amountJpy,review.contractVersion],
    ['review',500,5,13200,1])
  assert.deepEqual(review.sites.map(s=>[s.label,s.quantity,s.cartons,s.dueOn]),
    [['拠点A',200,2,'2027-01-18'],['拠点B',300,3,'2027-01-25']])
  const result=approveEnterprise(c,review,c.approver)
  assert.equal(result.state,'approved')
  assert.equal(result.approverId,c.approver.actorId)
  assert.equal(result.approvedAt,c.nowMs)
  assert.equal(result.revision,c.revision)
  assert.equal('agreementId' in result,false)
  assert.equal('reservation' in result,false)
  assert.equal(enterpriseProgress(c,result,[]).shipped,0)
  assert.deepEqual(c,enterpriseSample())
})

test('配分の行順だけが違う場合は同じ審査・決裁・分納履歴を保ち、数量の入れ替えは拒否する',()=>{
  const c=enterpriseSample(),review=reviewEnterprise(c)
  const approved=approveEnterprise(c,review,c.approver)
  const consent=enterpriseConsent(c,approved)
  c.allocations.reverse()
  const supplied=structuredClone(c.allocations)
  assert.deepEqual(reviewEnterprise(c),review)
  assert.deepEqual(enterpriseHistory(c,review),enterpriseEvents())
  assert.equal(approveEnterprise(c,review,c.approver),approved)
  assert.deepEqual(enterpriseConsent(c,approved),consent)
  assert.deepEqual(c.allocations,supplied)
  c.allocations[0].quantity-=100
  c.allocations[1].quantity+=100
  assert.throws(()=>enterpriseConsent(c,approved),/元の決裁/)
  assert.throws(()=>enterpriseHistory(c,reviewEnterprise(c)),/履歴/)
})

test('別会社・本人決裁・退職・期限切れ・重複委任では審査を進めない',()=>{
  const c=enterpriseSample()
  const review=reviewEnterprise(c)
  for(const scope of [c.applicant,c.siteA,{...c.approver,clientId:other},{...c.approver,actorId:other}])
    assert.throws(()=>approveEnterprise(c,review,scope),/委任/)
  const mutations:((d:EnterpriseCase)=>void)[]=[
    d=>{d.intent={...d.intent,clientId:other}},
    d=>{d.sites[1].clientId=other},
    d=>{d.contract.clientId=other},
    d=>{d.approver=d.applicant; d.contract.approverId=d.grants[1].actorId=d.applicant.actorId},
    d=>{d.approver={...d.approver,actorId:other.toUpperCase()}; d.contract.approverId=d.grants[1].actorId=d.approver.actorId
      d.applicant={...d.applicant,actorId:other}; d.grants[0].actorId=other},
    d=>{d.grants[1].active=false},
    d=>{d.grants[0].clientId=other},
    d=>{d.grants[1].until=new Date(d.nowMs).toISOString()},
    d=>{d.grants[1].from='2027-01-10T00:00:00Z'},
    d=>{d.grants[1].until='2027-02-29T00:00:00Z'},
    d=>{d.grants.push(d.grants[0])},
    d=>{d.grants[0].sites.pop()},
    d=>{d.grants[1].sites.shift()},
    d=>{d.contract.siteIds.pop()},
  ]
  for(const change of mutations){
    const d=enterpriseSample()
    change(d)
    assert.throws(()=>reviewEnterprise(d),/法人|委任|承認者|拠点/,change.toString())
  }
})

test('価格の推定・二重候補・未確定デザイン・数量・分納先の不一致を拒否する',()=>{
  const c=enterpriseSample()
  const line=c.intent.lines[0]
  assert.ok(line.design&&line.delivery.kind==='store'&&c.offer.price)
  const delivery=line.delivery,design=line.design,price=c.offer.price,tier=price.tiers[0]
  for(const lines of [[],[line,line],[{...line,sku:'DEMO-CUP-OTHER'}],[{...line,priceRevision:other}],
    [{...line,packingRevision:other}],[{...line,specRevision:other}],[{...line,quantity:100}],
    [{...line,delivery:{...delivery,planRevision:other}}],[{...line,delivery:{...delivery,addressId:other}}],
    [{...line,design:null}],[{...line,design:{...design,rights:'pending' as const}}],
    [{...line,design:{...design,clientId:other}}],[{...line,design:{...design,revision:other}}]])
    assert.throws(()=>reviewEnterprise(c,{...c.intent,lines}),/申請|契約/)
  assert.throws(()=>reviewEnterprise(c,{...c.intent,dealId:other}),/新しい申請/)
  for(const quote of [null,priceBook,{...price,clientId:other},{...price,expiresAt:new Date(c.nowMs).toISOString()},
    {...price,expiresAt:'2027-02-30T00:00:00Z'},{...price,tiers:[tier,tier]},
    {...price,tiers:[{...tier,quoteId:other}]},{...price,tiers:[{...tier,grossJpy:13201}]},
    {...price,tiers:[{...tier,netJpy:12001}]}])
    assert.throws(()=>reviewEnterprise({...c,offer:{...c.offer,price:quote}}),/価格/)
  for(const term of [{overdue:true},{minimumUnits:501},{remainingAnnual:499},{creditJpy:13199},{budgetJpy:13199},
    {taxRate:8},{taxRate:NaN},{creditJpy:NaN},{budgetJpy:Infinity},{until:'2027-01-20T00:00:00+09:00'},{currency:'USD'},{coverage:'pending'}])
    assert.throws(()=>reviewEnterprise({...c,contract:{...c.contract,...term}}),/契約|拠点|税率/)
  const [a,b]=c.allocations
  for(const allocations of [[a,a],[a,{...b,addressVersion:2}],[{...a,addressId:b.addressId},b],
    [a,{...b,dueOn:'2027-02-30'}],[a,{...b,dueOn:'2027-01-01'}],[a,{...b,quantity:200}],
    [{...a,quantity:201},{...b,quantity:299}],[{...a,quantity:0},{...b,quantity:500}]])
    assert.throws(()=>reviewEnterprise({...c,allocations}),/拠点/)
})

test('決裁直前に内容・版・根拠・期限・委任を再照合し、内容が有効でも旧版は却下する',()=>{
  const changes:((d:EnterpriseCase)=>void)[]=[
    d=>{d.revision++},
    d=>{d.intent={...d.intent,requestId:other}},
    d=>{d.contract.remainingAnnual--},
    d=>{d.allocations[0].dueOn='2027-01-19'},
    d=>{d.allocations[0].quantity=300; d.allocations[1].quantity=200},
  ]
  for(const change of changes){
    const c=enterpriseSample(),review=reviewEnterprise(c)
    change(c)
    assert.doesNotThrow(()=>reviewEnterprise(c))
    assert.throws(()=>approveEnterprise(c,review,c.approver),/新しい版/,change.toString())
  }
  const c=enterpriseSample(),review=reviewEnterprise(c)
  assert.throws(()=>approveEnterprise(c,{...review,amountJpy:1},c.approver),/新しい版/)
  c.nowMs=Date.parse(c.offer.price!.expiresAt)
  assert.throws(()=>approveEnterprise(c,review,c.approver),/価格|希望日/)
})

test('見積と申請を同時に変更しても、登録済みの数量・税別金額・税込金額・版を書き換えない',()=>{
  const changes:((c:EnterpriseCase)=>void)[]=[
    c=>{Object.assign(c.intent.lines[0],{quantity:400})
      Object.assign(c.offer.price!.tiers[0],{quantity:400,unitJpy:30})
      c.allocations[1].quantity=200},
    c=>{Object.assign(c.offer.price!.tiers[0],{unitJpy:1,netJpy:500,grossJpy:550})
      c.contract.amountJpy=550},
    c=>{Object.assign(c.offer.price!.tiers[0],{unitJpy:26,netJpy:13000,grossJpy:14300})
      c.contract.amountJpy=14300},
    c=>{Object.assign(c.offer.price!.tiers[0],{unitJpy:1})},
    c=>{Object.assign(c.offer,{claimedTotal:550})},
    c=>{Object.assign(c.offer.price!.tiers[0],{quantity:'500'})},
    c=>{Object.assign(c.offer.price!.tiers[0],{quoteId:other});c.contract.quoteId=other},
    c=>{Object.assign(c.offer.price!.basis,{reference:'別の価格表'})},
    c=>{Object.assign(c.offer.price!,{expiresAt:'2027-03-15T00:00:00Z'})},
    c=>{c.contract.version++},
    c=>{c.contract.minimumUnits=1},
    c=>{c.contract.budgetJpy++},
    c=>{c.contract.creditJpy++},
    c=>{c.contract.remainingAnnual++},
    c=>{Object.assign(c.contract,{taxRate:'10'})},
    c=>{Object.assign(c.intent.lines[0],{quantity:'500'})},
    c=>{Object.assign(c.intent.lines[0],{quantity:500.1})},
  ]
  for(const change of changes){
    const c=enterpriseSample(),review=reviewEnterprise(c)
    change(c)
    assert.throws(()=>reviewEnterprise(c),/法人|申請/,change.toString())
    assert.throws(()=>approveEnterprise(c,review,c.approver),/法人|申請/,change.toString())
  }
  assert.equal(reviewEnterprise(enterpriseSample()).amountJpy,13200)
})

test('配送先と委任を同じ版のまま差し替えず、決裁後の拠点照会でも登録内容を読み直す',()=>{
  const changes:((c:EnterpriseCase)=>void)[]=[
    c=>{c.allocations[0].addressId=c.sites[0].addressId=other},
    c=>{c.allocations[0].addressVersion=c.sites[0].addressVersion=2},
    c=>{c.sites[0].label='他の拠点'},
    c=>{c.grants[1].version++},
    c=>{c.approver={...c.approver,actorId:other}; c.contract.approverId=c.grants[1].actorId=other},
    c=>{c.siteA={...c.siteA,actorId:other}; c.grants[2].actorId=other},
    c=>{c.siteA=c.siteB},
    c=>{c.grants[2].sites=[c.sites[1].siteId]},
    c=>{c.grants[0].until='2031-12-31T12:00:00Z'},
  ]
  for(const change of changes){
    const c=enterpriseSample(),review=reviewEnterprise(c),approved=approveEnterprise(c,review,c.approver)
    change(c)
    assert.throws(()=>reviewEnterprise(c),/法人|委任/,change.toString())
    assert.throws(()=>approveEnterprise(c,review,c.approver),/法人|委任/,change.toString())
    assert.throws(()=>enterpriseProgress(c,approved,enterpriseEvents(),c.siteA),/委任/,change.toString())
  }
  for(const patch of [{addressId:other},{planId:other},{planRevision:other}]){
    const c=enterpriseSample()
    Object.assign(c.contract.delivery,patch)
    Object.assign(c.intent.lines[0].delivery,patch)
    assert.throws(()=>reviewEnterprise(c),/契約/)
  }
  const c=enterpriseSample()
  c.sites.reverse()
  c.grants.reverse()
  assert.equal(approveEnterprise(c,reviewEnterprise(c),c.approver).quantity,500)
})

test('申請明細と配送・委任は欠落や重複のない配列だけを受け付ける',()=>{
  const changes:((c:EnterpriseCase)=>void)[]=[
    c=>{Object.assign(c.intent,{lines:{0:c.intent.lines[0],length:1}})},
    c=>{Object.assign(c.intent,{lines:[null]})},
    c=>{Object.assign(c.intent,{lines:Array(1)})},
    c=>{Object.assign(c.intent.lines,{amount:550})},
    c=>{Object.assign(c.contract,{siteIds:c.contract.siteIds.join(',')})},
    c=>{c.contract.siteIds.push(c.contract.siteIds[0])},
    c=>{c.sites.push(c.sites[0])},
    c=>{Object.assign(c,{sites:{...c.sites,length:2}})},
    c=>{Object.assign(c,{allocations:{...c.allocations,length:2}})},
    c=>{Object.assign(c,{allocations:[c.allocations[0],null]})},
    c=>{c.allocations.length=1;c.allocations.length=2;c.allocations[0].quantity=500
      Object.defineProperty(c.allocations,'extra',{value:true})},
    c=>{Object.assign(c.allocations[0],{quantity:'200'})},
    c=>{Object.assign(c.allocations[0],{additionalAddress:other})},
    c=>{Object.assign(c.grants[1],{sites:c.grants[1].sites.join(',')})},
    c=>{c.grants[1].sites.push(c.grants[1].sites[0])},
    c=>{Object.assign(c,{grants:[...c.grants,c.grants[2]]})},
    c=>{Object.assign(c.offer.price!,{tiers:{0:c.offer.price!.tiers[0],length:1}})},
  ]
  for(const change of changes){
    const c=enterpriseSample()
    change(c)
    assert.throws(()=>reviewEnterprise(c),/申請|法人|拠点|委任/,change.toString())
  }
})

test('拠点別に分納の未着100個を残し、受領後の返品を同じ検収に結びつける',()=>{
  const c=enterpriseSample(),a=approveEnterprise(c,reviewEnterprise(c),c.approver),events=enterpriseEvents()
  // Later comparison prices do not overwrite the reviewed quantities or original amount.
  c.offer=cupOffer
  const partial=enterpriseProgress(c,a,events.slice(0,4))
  assert.deepEqual([partial.quantity,partial.shipped,partial.accepted,partial.pending],[500,500,400,100])
  const done=enterpriseProgress(c,a,events)
  assert.deepEqual([done.accepted,done.pending,done.returned,done.retained],[500,0,100,400])
  assert.deepEqual(enterpriseProgress(c,a,[...events,...structuredClone(events)]),done)
  assert.equal(a.amountJpy,13200)
  const siteA=enterpriseProgress(c,a,events,c.siteA)
  const siteB=enterpriseProgress(c,a,events,c.siteB)
  assert.deepEqual([siteA.quantity,siteA.accepted,siteA.returned,siteA.retained],[200,200,0,200])
  assert.deepEqual([siteB.quantity,siteB.accepted,siteB.returned,siteB.retained],[300,300,100,200])
  assert.equal(siteA.sites.length,1)
  assert.equal(JSON.stringify(siteA).includes(c.sites[1].siteId),false)
  assert.equal(JSON.stringify(siteB).includes(c.sites[0].siteId),false)
  assert.throws(()=>enterpriseProgress(c,a,events,{...c.siteA,clientId:other}),/承認記録/)
  assert.throws(()=>enterpriseProgress(c,a,events,c.applicant),/委任/)
  c.grants[2].until='2027-02-02T00:00:00Z'
  assert.throws(()=>enterpriseProgress(c,a,events,c.siteA),/委任/)
  c.sites[1].clientId=other
  assert.throws(()=>enterpriseProgress(c,a,events,c.siteB),/委任/)
})

test('便の流用、過剰出庫・検収・返品、日付の逆転、未確認の決裁は拒否する',()=>{
  const c=enterpriseSample(),a=approveEnterprise(c,reviewEnterprise(c),c.approver)
  const ev=enterpriseEvents(),[dispatch,receive,,,last,ret]=ev
  for(const list of [[{...dispatch,quantity:101}],[{...dispatch,quantity:300}],
    [{...dispatch,clientId:other}],[{...dispatch,requestId:other}],[{...dispatch,revision:2}],
    [{...dispatch,on:'2027-01-04'}],[{...dispatch,on:'2027-02-04'}],[dispatch,{...dispatch,quantity:100}],
    [dispatch,{...receive,on:'2027-01-15'}],[dispatch,{...receive,quantity:201}],[dispatch,{...receive,quantity:-1}],
    [dispatch,{...receive,siteId:last.siteId}],[receive,dispatch],[dispatch,{...ret,source:dispatch.id}],
    [...ev,{...last,id:other}],[...ev,{...ret,id:other}],[...ev,{...ret,quantity:90}]])
    assert.throws(()=>enterpriseProgress(c,a,list),/出庫数|照合|検収数/)
  assert.throws(()=>enterpriseProgress(c,structuredClone(a),ev),/承認記録/)
  a.sites[0].quantity++
  assert.throws(()=>enterpriseProgress(c,a,ev),/承認記録/)
})

test('同一申請・同一版の再送は元の決裁を返し、同じ版での差し替えと旧版の復活を止める',()=>{
  const c=enterpriseSample(),v1=approveEnterprise(c,reviewEnterprise(c),c.approver)
  c.nowMs+=1000
  assert.equal(approveEnterprise(c,reviewEnterprise(c),c.approver),v1)
  const original=structuredClone(c.allocations)
  c.allocations[0].quantity=300
  c.allocations[1].quantity=200
  assert.throws(()=>approveEnterprise(c,reviewEnterprise(c),c.approver),/訂正/)
  c.revision++
  const v2=approveEnterprise(c,reviewEnterprise(c),c.approver)
  assert.equal(v2.revision,2)
  assert.throws(()=>enterpriseProgress(c,v1,[]),/承認記録/)
  c.revision=1
  c.allocations=original
  assert.throws(()=>approveEnterprise(c,reviewEnterprise(c),c.approver),/訂正/)
})

test('通常カートの料金や確認属性の混入、図面の欠落、別単位の提示を拒否する',()=>{
  const c=enterpriseSample(),l=c.intent.lines[0]
  assert.ok(l.design&&c.offer.packing&&c.offer.price)
  for(const line of [{...l,amount:1},{...l,design:{...l.design,confirmed:true}},{...l,delivery:{...l.delivery,fee:1980}}])
    assert.throws(()=>reviewEnterprise(c,{...c.intent,lines:[line]}),/申請/)
  const {product,price,packing}=c.offer
  assert.throws(()=>reviewEnterprise({...c,offer:{...c.offer,product:{...product,
    specification:{...product.specification,drawing:null}}}}),/申請/)
  for(const unit of ['kg','巻','m'] as const){
    const offer={product:{...product,unit},packing:{...packing,unit},
      price:{...price,unit,tiers:price.tiers.map(t=>({...t,unit}))}}
    assert.throws(()=>reviewEnterprise({...c,offer}),/申請/)
  }
})

test('税抜1億円の別契約と別価格版に10%の税を一度だけ適用し、1円の差を決裁しない',()=>{
  const regular=enterpriseSample(),large=enterpriseTaxSample()
  assert.notEqual(large.contract.id,regular.contract.id)
  assert.notEqual(large.contract.quoteId,regular.contract.quoteId)
  assert.notEqual(large.contract.priceRevision,regular.contract.priceRevision)
  assert.equal(approveEnterprise(large,reviewEnterprise(large),large.approver).amountJpy,110000000)
  const changed=enterpriseTaxSample()
  changed.contract.amountJpy++
  Object.assign(changed.offer.price!.tiers[0],{grossJpy:changed.contract.amountJpy})
  assert.throws(()=>reviewEnterprise(changed),/契約価格/)
  assert.throws(()=>reviewEnterprise(regular,large.intent),/申請/)
  assert.throws(()=>reviewEnterprise(large,regular.intent),/申請/)
  assert.equal(reviewEnterprise(regular).amountJpy,13200)
})

test('紙カップの工場梱包と商品表示を同じ版で書き換えても、箱数を増減して承認しない',()=>{
  const c=enterpriseSample(),{product,packing}=c.offer
  assert.ok(packing)
  const other={...product,specification:{...product.specification,
    fields:{...product.specification.fields,packing:'20個箱入り'}}}
  for(const offer of [
    {...c.offer,product:other},{...c.offer,product:other,packing:{...packing,unitsPerCarton:20}},
    ...[{unitsPerCarton:20},{unitsPerCarton:50},{grossGrams:10000},
      {outerMm:{...packing.outerMm,width:300}}].map(update=>({...c.offer,packing:{...packing,...update}}))
  ]) assert.throws(()=>reviewEnterprise({...c,offer}),/梱包/)
  const copy=reviewEnterprise(c)
  c.offer={...c.offer,packing:{...packing,unitsPerCarton:50}}
  assert.throws(()=>approveEnterprise(c,copy,c.approver),/梱包/)
})

test('決裁前に元の申請と履歴を照合する。別番号・別契約・訂正・配分違いに検収と返品を移さない',()=>{
  const c=enterpriseSample(),review=reviewEnterprise(c)
  const events=enterpriseHistory(c,review)
  assert.deepEqual(events,enterpriseEvents())
  const approved=approveEnterprise(c,review,c.approver)
  assert.deepEqual([0,4,5,6].map(n=>{
    const {accepted,pending,returned,retained}=enterpriseProgress(c,approved,events.slice(0,n))
    return [accepted,pending,returned,retained]
  }),[[0,500,0,0],[400,100,0,400],[500,0,0,500],[500,0,100,400]])
  const wrong=enterpriseSample()
  wrong.intent={...wrong.intent,requestId:other}
  const v2=enterpriseSample()
  v2.revision++
  const moved=enterpriseSample()
  moved.allocations[0].quantity=300
  moved.allocations[1].quantity=200
  const rescheduled=enterpriseSample()
  rescheduled.allocations[0].dueOn='2027-01-19'
  for(const example of [wrong,enterpriseTaxSample(),v2,moved,rescheduled]){
    const own=reviewEnterprise(example)
    assert.throws(()=>enterpriseHistory(example,own),/履歴/)
    assert.throws(()=>enterpriseHistory(example,review),/履歴/)
    // The failed lookup cannot have decided the request. A separate later
    // approval records that later time and cannot adopt relabelled events.
    example.nowMs+=1000
    const decision=approveEnterprise(example,own,example.approver)
    assert.equal(decision.approvedAt,example.nowMs)
    const copied=events.map(e=>({...e,requestId:own.requestId,revision:decision.revision}))
    assert.throws(()=>enterpriseProgress(example,decision,copied),/照合/)
  }
  const early=enterpriseSample()
  early.recordedAt=Date.parse('2027-01-25T00:00:00Z')
  assert.throws(()=>enterpriseHistory(early,reviewEnterprise(early)),/照合/)
  events[1]={...events[1],quantity:100}
  assert.throws(()=>enterpriseProgress(c,approved,events.slice(0,2)),/照合/)
  assert.equal(enterpriseEvents()[1].quantity,200)
})

test('決裁の控えは同額の再作成で代えず、期限・契約・希望日・委任・改版後の旧決裁を再利用しない',()=>{
  const c=enterpriseSample()
  const approved=approveEnterprise(c,reviewEnterprise(c),c.approver)
  const terms=enterpriseConsent(c,approved)
  assert.equal(terms.expiresAt,c.offer.price!.expiresAt)
  assert.throws(()=>enterpriseConsent(c,structuredClone(approved)),/承認記録/)
  assert.throws(()=>enterpriseConsent(enterpriseSample(),approved),/承認記録/)
  const changes:((x:EnterpriseCase)=>void)[]=[
    x=>{x.allocations[0].dueOn='2027-01-19'},
    x=>{x.allocations[0].quantity=300;x.allocations[1].quantity=200},
    x=>{x.contract.version++},x=>{x.contract.creditJpy--},
    x=>{x.grants[1].active=false},x=>{x.revision++},x=>{x.nowMs--},
    x=>{x.offer={...x.offer,price:{...x.offer.price!,expiresAt:'2027-02-03T00:00:00Z'}}},
  ]
  for(const change of changes){
    const row=enterpriseSample()
    const old=approveEnterprise(row,reviewEnterprise(row),row.approver)
    change(row)
    assert.throws(()=>enterpriseConsent(row,old),/決裁|登録版|契約|委任/,change.toString())
  }
  c.revision++
  const next=approveEnterprise(c,reviewEnterprise(c),c.approver)
  assert.throws(()=>enterpriseConsent(c,approved),/承認記録/)
  assert.notEqual(terms.stamp,enterpriseConsent(c,next).stamp)
})

import assert from 'node:assert/strict'
import test from 'node:test'
import {bindBuyerSession,buyerSessionSql,issuedReceiptSql,type BuyerConnection} from '../src/lib/commerce/buyer-session'
import {checkoutBuyerSql} from '../src/lib/commerce/checkout-originals'
import {portalConfirmationSql} from '../src/lib/commerce/portal-issuer'
import {portalBuyerSql,portalOrderSql} from '../src/lib/commerce/portal-originals'
import {confirmedReorderLine,type ReorderRecords} from '../src/lib/commerce/confirmed-line'
import {createConfirmedReorderReader,readConfirmedReorderPair,type ConfirmedReorderQuery,
  type ConfirmedReorderSources} from '../src/lib/commerce/confirmed-reorders'
import {buyer,lead,order100,paperCup,priceBook,sales} from './fixtures/standard-cup'
import {confirmedReorderExample,originalLine,saved} from './fixtures/commerce-confirmed-reorders'

const {expected,id,revision,purchaseId,factoryId,variantId,tier,option}=originalLine
const {invoice}=order100
const read=(rows:ReorderRecords)=>confirmedReorderLine(buyer,expected,'synthetic',rows)
test('confirmed history takes one chosen option, not an equal amount or a sum of choices',()=>{
  const rows=saved(),before=structuredClone(rows)
  const line=read(rows)
  assert.deepEqual(line,{order:order100,tier,revision,productId:paperCup.catalogId,
    variantId,purchaseId,factoryId,offeredUntil:priceBook.expiresAt,agreementUntil:rows.agreement.expires_at})
  assert.deepEqual(rows,before)
  assert.ok(!JSON.stringify(line).includes('staff-only'))
  rows.offer.expires_at='2020-02-29T00:00:00Z'
  assert.equal(read(rows).offeredUntil,rows.offer.expires_at,'carry the past deadline; never mint a new one')
  rows.agreement.snapshot.payment_conditions.upfront_jpy='1'
  assert.equal(line.order.invoice.payment_conditions.upfront_jpy,'1394')
  assert.throws(()=>read(rows))
})
test('archived, incomplete, cancelled or cross-company and cross-case records do not authorize a history line',()=>{
  const rows=saved()
  assert.throws(()=>confirmedReorderLine({...buyer,clientId:id(218)},expected,'synthetic',rows))
  for(const change of [
    {clientId:id(218)}, {dealId:id(222)}, {seq:2}, {round:2}, {offerId:id(223)}, {agreementId:id(224)},
  ])assert.throws(()=>confirmedReorderLine(buyer,{...expected,...change},'synthetic',rows))
  for(const key of ['agreement','offer','quote','purchase'] as const){
    const other=saved()
    other[key].deal_id=id(218)
    assert.throws(()=>read(other))
    const cancelled=saved()
    cancelled[key].status='cancelled'
    assert.throws(()=>read(cancelled))
  }
  rows.deal.archived_at='2027-01-08T00:00:00Z'
  assert.throws(()=>read(rows))
  rows.deal.archived_at=null
  rows.deal.simple_status='quoting'
  assert.throws(()=>read(rows))
})
test('do not infer a signed line from an equal total, duplicate, changed packing source or missing version',()=>{
  const changes:((r:ReturnType<typeof saved>)=>void)[]=[
    r=>r.offer.choices=[id(215)],
    r=>r.offer.choices.push(id(215)),
    r=>r.offer.snapshot.items[0].options.push(option),
    r=>r.offer.snapshot.items[0].options[1].unit_jpy++,
    r=>r.offer.snapshot.items[0].options[1].spec_revision=null,
    r=>r.offer.snapshot.items[0].options[1].tax_jpy=invoice.tax_jpy,
    r=>r.offer.snapshot.tax_rate++,
    r=>r.agreement.snapshot.lines[0].price_revision=id(220),
    r=>r.agreement.snapshot.lines[0].quantity_unit='枚',
    r=>r.agreement.snapshot.lines.push(r.agreement.snapshot.lines[0]),
    r=>r.agreement.snapshot.revision=id(222),
    r=>r.offer.expires_at='2027-02-29T00:00:00Z',
    r=>r.agreement.expires_at='2027-01-01',
    r=>r.quote.variant_id=id(217),
    r=>r.quote.price_revision=id(218),
    r=>r.quote.selling_price_jpy++,
    r=>{
      // A rounded display value is not the unrounded Phase 1 quote.
      r.quote.selling_price_jpy=25.3
      r.offer.snapshot.items[0].options[1].unit_jpy=25.3
      r.agreement.snapshot.lines[0].unit_jpy=25.3
    },
    r=>{
      r.quote.selling_price_jpy=100
      r.offer.snapshot.items[0].options[1].unit_jpy=100
      r.agreement.snapshot.lines[0].unit_jpy=100
    },
    r=>r.purchase.factory_id=id(218),
    r=>r.purchase.source_quote_id=id(215),
    r=>r.purchase.snapshot.agreement_revision=id(217),
    r=>r.purchase.snapshot.quantity_unit='枚',
    r=>r.purchase.snapshot.quantity++,
    r=>r.variant.spec_revision=id(219),
  ]
  for(const [i,change] of changes.entries()){
    const rows=saved()
    change(rows)
    assert.throws(()=>read(rows),/照合/,'mismatch '+i)
  }
})

test('本人の再注文は別々に確定した2つの単一明細と自力注文の対応が揃うときだけ返す',async()=>{
  const {first,second,next,recorded,repeat,control,source,read}=confirmedReorderExample()
  control.assigned=false
  assert.equal(await read(),null)
  control.assigned=true
  const joined=await read()
  assert.ok(joined)
  assert.deepEqual([joined.initial.ref,joined.initial.from,joined.repeat.ref,joined.repeat.from],[first,null,second,first])
  assert.deepEqual(joined.repeat.line,{quote_id:id(236),price_revision:id(243),spec_revision:paperCup.specRevision,
    quantity:100,quantity_unit:'個',unit_jpy:25.33,net_jpy:2533})
  assert.doesNotMatch(JSON.stringify(joined),/factory|staff-only|packing|notes|address|purchaseId|proof|requestId/)
  assert.equal(await readConfirmedReorderPair({...buyer,clientId:id(245)},second,source),null)
  control.approvedBy=id(239)
  assert.equal(await read(),null)
  control.approvedBy=buyer.actorId
  recorded.buyer.actorId=id(240)
  assert.equal(await read(),null)
  recorded.buyer.actorId=buyer.actorId
  Object.assign(recorded.from,second)
  assert.equal(await read(),null)
  Object.assign(recorded.from,first)
  repeat.product.sku=repeat.price.sku='OTHER'
  assert.equal(await read(),null)
  repeat.product.sku=repeat.price.sku=paperCup.sku
  next.agreement.status='sent'
  assert.equal(await read(),null)
  next.agreement.status='agreed'
  control.withdraw=true
  assert.equal(await read(),null)
  assert.ok(joined.initial.invalidated.aborted&&joined.repeat.invalidated.aborted)
})

test('初回と再注文の各20個×5箱を照合。原本不一致でも注文事実は残し、再注文の成立判定だけ保留',async()=>{
  for(const first of [true,false]){
    const f=confirmedReorderExample()
    const rows=first?f.origin:f.next,approval=first?f.initial:f.repeat
    const {line}=rows.quote.factory_response,po=rows.purchase.snapshot
    const {packing}=approval.factory
    const pair=await f.read()
    assert.ok(pair)
    assert.equal((first?pair.initial:pair.repeat).line.quantity,5*packing.unitsPerCarton)
    line.pcs_per_carton=25
    assert.equal(await f.read(),null)
    line.pcs_per_carton=20
    po.carton_depth_cm=23
    assert.equal(await f.read(),null)
    po.carton_depth_cm=27.5
    line.spec_revision=id(271)
    assert.equal(await f.read(),null)
    line.spec_revision=paperCup.specRevision
    packing.packingRevision=id(272)
    assert.equal(await f.read(),null)
    packing.packingRevision=approval.price.packingRevision
    assert.ok(await f.read())
    // An internally consistent replacement of the order and reply still
    // cannot substitute for the independently retained adoption.
    po.pcs_per_carton=line.pcs_per_carton=25
    po.specification.fields.packing=rows.variant.specification.fields.packing='25個箱入り'
    assert.equal(await f.read(),null)
    assert.equal(confirmedReorderLine(buyer,approval.ref,'record',rows).tier.quantity,100)
    assert.equal(f.issued.rows[0].status,'accepted')
  }
})

test('営業本人と個別に任命済みの管理者だけが初回または再注文から同じ2件を照会',async()=>{
  const f=confirmedReorderExample()
  const manager={role:'admin',actorId:id(246)} as const
  const assigned={owner:sales,lead,requestId:id(247),evidenceVersion:2}
  const personal={...assigned,viewer:sales,dealId:f.second.dealId}
  const accounting={...assigned,viewer:manager,dealId:f.first.dealId}
  const duty=new AbortController()
  let subjects:ConfirmedReorderQuery[]=[structuredClone(personal)]
  let calls=0
  const read=createConfirmedReorderReader(async query=>{
    calls++
    const subject=subjects.find(row=>row.viewer.actorId===query.viewer.actorId)
    return subject?{subject,buyer:f.buyer,repeat:f.second,source:f.source,invalidated:duty.signal}:null
  })
  assert.equal(await createConfirmedReorderReader(null)(personal),null)
  assert.equal(await read({...personal,viewer:{...sales,actorId:id(248)}}),null)
  assert.equal(await read({...accounting,owner:manager}),null)
  assert.equal(calls,0)
  assert.equal(await read(accounting),null)
  const pair=await read(personal)
  assert.ok(pair)
  assert.deepEqual([pair.initial.ref,pair.repeat.ref,pair.repeat.from],[f.first,f.second,f.first])
  subjects.push(structuredClone(accounting))
  const report=await read(accounting)
  assert.ok(report)
  assert.deepEqual(report.repeat.line,pair.repeat.line)
  for(const change of [{owner:{...sales,actorId:id(249)}},{requestId:id(250)},{evidenceVersion:3},
    {lead:{...lead,version:2}},{lead:{...lead,contactId:id(251)}},{dealId:f.second.dealId}]){
    assert.equal(await read({...accounting,...change}),null)
  }
  const other={...accounting,lead:{...lead,clientId:id(252)}}
  const unrelated={...accounting,dealId:id(253)}
  for(const query of [other,unrelated]){
    subjects=[structuredClone(query)]
    assert.equal(await read(query),null)
  }
  subjects=[structuredClone(personal)]
  f.control.assigned=false
  assert.equal(await read(personal),null)
  f.control.assigned=true
  duty.abort()
  assert.ok(pair.initial.invalidated.aborted&&report.repeat.invalidated.aborted)
  assert.equal(await read(personal),null)
})

test('閲覧任命・対象版を途中で差し替えられず、成約側の撤回も両明細を失効させる',async()=>{
  const f=confirmedReorderExample()
  const query={viewer:sales,owner:sales,lead,requestId:id(254),dealId:f.first.dealId,evidenceVersion:1}
  const duty=new AbortController()
  const subject=structuredClone(query)
  let changed=()=>{},lines=0
  const source:ConfirmedReorderSources={...f.source,
    async selfOrder(...args){
      const origin=await f.source.selfOrder(...args)
      changed()
      return origin
    },
    async agreedLine(...args){lines++;return f.source.agreedLine(...args)},
  }
  const read=createConfirmedReorderReader(async()=>({subject,buyer,repeat:f.second,source,invalidated:duty.signal}))
  changed=()=>{subject.evidenceVersion++}
  assert.equal(await read(query),null)
  assert.equal(lines,0)
  subject.evidenceVersion=query.evidenceVersion
  changed=()=>{}
  const result=await read(query)
  assert.ok(result)
  assert.equal(lines,2)
  changed=()=>duty.abort()
  assert.equal(await read(query),null)
  assert.equal(lines,2)
  const current=createConfirmedReorderReader(async()=>({subject,buyer,repeat:f.second,source:f.source,
    invalidated:new AbortController().signal}))
  const latest=await current(query)
  assert.ok(latest)
  f.earlier.abort()
  assert.ok(latest.initial.invalidated.aborted&&latest.repeat.invalidated.aborted)
  assert.equal(await current(query),null)
})

function consentedBuyer(){
  const f=confirmedReorderExample()
  const subject={viewer:sales,owner:sales,lead,requestId:id(255),dealId:f.second.dealId,evidenceVersion:1}
  const consent=new AbortController(),login=new AbortController(),appointment=new AbortController()
  type Sql=Parameters<ConfirmedReorderSources['selfOrder']>[0]
  const state={actor:String(buyer.actorId),version:1,logins:0,sql:[] as string[],commits:0,rollbacks:0,onIssued:()=>{},
    provider:async(sql:Sql)=>{assert.ok(shared.owns(sql))}}
  const db={auth:{async getUser(){
    state.logins++
    return {data:{user:{id:state.actor}},error:null}
  }}} as unknown as Parameters<typeof bindBuyerSession>[0]
  const connection:BuyerConnection={
    invalidated:login.signal,now:()=>0,async begin(){},async commit(){state.commits++},
    async rollback(){state.rollbacks++},discard(){assert.fail('unexpected discard')},
    async query<T>(sql:string,args?:unknown[]){
      state.sql.push(sql)
      if(sql===buyerSessionSql)return {rows:[{...buyer,profileVersion:String(state.version),backend:1,started:'same'} as T]}
      if(sql===issuedReceiptSql){
        assert.deepEqual(args,[f.first.dealId,buyer.clientId,buyer.actorId,f.second.dealId,purchaseId,
          f.first.agreementId,revision,variantId,paperCup.specRevision,tier.quoteId])
        state.onIssued()
        return {rows:structuredClone(f.issued.rows) as T[]}
      }
      const records=args?.[0]===f.second.dealId?f.next:f.origin
      assert.deepEqual(args,[records.deal.id,buyer.clientId,buyer.actorId])
      if(sql===portalBuyerSql)return {rows:[{actorId:buyer.actorId,clientId:buyer.clientId,sourceId:records.deal.id,
        agreementId:records.agreement.id,agreementRevision:records.agreement.snapshot.revision} as T]}
      assert.equal(sql,portalOrderSql)
      return {rows:[{records:structuredClone(records)} as T]}
    },
  }
  const shared=bindBuyerSession(db,connection)
  const source:ConfirmedReorderSources={
    async ownerDb(){assert.fail('別の購入者接続を使用しない')},
    async selfOrder(...args){await state.provider(args[0]);return f.source.selfOrder(...args)},
    readIssued:f.source.readIssued,
    async agreedLine(...args){assert.ok(shared.owns(args[0]));return f.source.agreedLine(...args)},
  }
  const grant={subject,buyer,repeat:f.second,source,consent:consent.signal,invalidated:appointment.signal}
  const reader=shared.confirmedReorder(async()=>grant)
  return {f,subject,consent,login,appointment,state,shared,source,read:()=>reader(subject)}
}

test('同じ購入者接続で元案件の受付を再読し、取消と失効を区別して成約経路から外す',async()=>{
  const {f,state,shared,source,read}=consentedBuyer()
  const sourceId=f.first.dealId,dealId=f.second.dealId
  const assignment={actorId:buyer.actorId,clientId:buyer.clientId,sourceId,dealId}
  const subject={...f.initial.subject,assignment}
  const load=()=>shared.issuedReceipt({subject,invalidated:f.receipt.signal})
  assert.equal(shared.issuedReceipt(null),null)
  assert.equal(shared.issuedReceipt({subject,invalidated:undefined!}),null)
  const readIssued=load()
  assert.ok(readIssued)
  source.readIssued=readIssued
  assert.equal(await readIssued({...buyer,actorId:id(267)},sourceId,dealId),null)
  assert.equal(await readIssued(buyer,sourceId,id(268)),null)
  assert.deepEqual(state.sql,[])
  const pair=await read()
  assert.ok(pair)
  assert.deepEqual(state.sql.slice(4,8),[buyerSessionSql,portalBuyerSql,issuedReceiptSql,buyerSessionSql])
  assert.deepEqual([state.logins,state.commits,state.rollbacks],[6,3,0])
  f.receipt.abort()
  assert.ok(pair.initial.invalidated.aborted&&pair.repeat.invalidated.aborted)
  assert.equal(load(),null)
  assert.equal(await readIssued(buyer,sourceId,dealId),null)
  const after=new AbortController()
  const reread=shared.issuedReceipt({subject,invalidated:after.signal})
  assert.ok(reread)
  f.issued.rows[0]={...f.issued.rows[0],status:'cancelled'}
  assert.deepEqual((await reread(buyer,sourceId,dealId))?.record,f.issued)
  source.readIssued=reread
  assert.equal(await read(),null)
  state.actor=id(269)
  assert.equal(await reread(buyer,sourceId,dealId),null)
  state.actor=buyer.actorId
  state.onIssued=()=>after.abort()
  assert.equal(await reread(buyer,sourceId,dealId),null)
  assert.equal(state.rollbacks,1)
})

test('本人が許可した成約でも、受付の取消・別の発行・同額の合意改版はセルフ経路の根拠にならない',async()=>{
  const {f,read}=consentedBuyer()
  const accepted=f.issued.rows[0]
  for(const change of [{status:'cancelled' as const},{clientId:id(264)},{proof:'c'.repeat(64)},{requestId:id(265)}]){
    f.issued.rows[0]={...accepted,...change}
    assert.equal(await read(),null)
  }
  f.issued.rows[0]=accepted
  f.issued.count=2
  assert.equal(await read(),null)
  f.issued.count=1
  const pair=await read()
  assert.ok(pair)
  f.receipt.abort()
  assert.ok(pair.initial.invalidated.aborted&&pair.repeat.invalidated.aborted)
  assert.equal(await read(),null)
  for(const which of ['origin','next'] as const){
    const run=consentedBuyer()
    const {agreement,offer,purchase}=run.f[which]
    agreement.snapshot.revision=offer.snapshot.revision=purchase.snapshot.agreement_revision=id(266)
    assert.equal(await run.read(),null)
  }
})

test('本人の許諾がある担当照会は初回と再注文の各接続でログイン・承認・明細を照合し、撤回は両方に反映',async()=>{
  const {f,state,read,consent}=consentedBuyer()
  const result=await read()
  assert.ok(result)
  assert.deepEqual([result.initial.ref,result.repeat.ref],[f.first,f.second])
  const sequence=[buyerSessionSql,portalBuyerSql,portalOrderSql,buyerSessionSql]
  assert.deepEqual(state.sql,[...sequence,...sequence])
  assert.deepEqual([state.logins,state.commits,state.rollbacks],[4,2,0])
  consent.abort()
  assert.ok(result.initial.invalidated.aborted&&result.repeat.invalidated.aborted)
  assert.equal(await read(),null)
  assert.equal(state.logins,4)
  const next=consentedBuyer(),prior=await next.read()
  next.login.abort()
  assert.ok(prior?.repeat.invalidated.aborted)
  assert.equal(await next.read(),null)
})

test('本人相違・任命失効・所属版変更では成約を渡さず、別案件・他人・購入確認の照会や変更を接続へ渡さない',async()=>{
  const {state,read,appointment,subject}=consentedBuyer()
  state.actor=id(256)
  assert.equal(await read(),null)
  assert.deepEqual(state.sql,[])
  state.actor=buyer.actorId
  state.provider=async()=>{state.version++}
  assert.equal(await read(),null)
  state.provider=async()=>appointment.abort()
  assert.equal(await read(),null)
  assert.deepEqual([state.commits,state.rollbacks],[0,2])
  const {clientId,actorId}=buyer,{dealId}=subject
  for(const [sql,args] of [
    [portalOrderSql,[id(257),clientId,actorId]],
    [portalOrderSql,[dealId,clientId,id(258)]],
    [checkoutBuyerSql,[dealId,clientId,actorId]],
    [issuedReceiptSql,[dealId,clientId,actorId]],
    [portalConfirmationSql,[dealId,id(259),'read',null,null,null]],
    [portalConfirmationSql,[dealId,id(259),'cancel','a'.repeat(64),null,null]],
  ] as const){
    const run=consentedBuyer()
    run.state.provider=async handle=>{await assert.rejects(handle.query(sql,[...args]))}
    assert.equal(await run.read(),null)
    assert.deepEqual(run.state.sql,[buyerSessionSql,portalBuyerSql])
    assert.deepEqual([run.state.commits,run.state.rollbacks],[0,1])
  }
})

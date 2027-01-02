import assert from 'node:assert/strict'
import test from 'node:test'
import { readActualUsage, type ActualUsageSource } from '../src/lib/finance/actual-usage'
import { buyer, carton, paperCup } from './fixtures/standard-cup'

// Isolated example of already approved revisions. No real sale, customer
// permission, price or catalog entry is created by this fixture.
function example(){
  const approved={kind:'approved' as const,reference:'synthetic approval'}
  const offer={product:{...paperCup,basis:approved},packing:{...carton,basis:approved},price:null}
  const {sku,specRevision,packingRevision,unit}=carton
  const key={actorId:buyer.actorId,clientId:buyer.clientId,sku,specRevision,packingRevision,unit}
  const period={from:'2026-01-30',through:'2026-02-01'}
  const edition={...period,consentId:'permission',consentRevision:2,evidenceId:'statement',revision:3,sitesRevision:4}
  const grant={...edition,scope:'all-sites' as const,purpose:'quantity-comparison' as const,
    active:true,fromMs:Date.parse('2026-01-01'),untilMs:Date.now()+60000}
  const roster={...period,revision:4,complete:true,ids:['A','B']}
  const rows=roster.ids.map((siteId,i)=>({...period,clientId:buyer.clientId as string,sku,specRevision,
    packingRevision,unit,siteId,complete:true,lines:[{evidenceId:'sale-'+i,kind:'sale' as const,
      on:i?period.through:period.from,quantity:i?3:1}]}))
  const records={...edition,source:'pos' as const,rows}
  const consent=new AbortController(),list=new AbortController(),register=new AbortController()
  let requests=0
  const source:ActualUsageSource={
    permission:async()=>({key,record:grant,invalidated:consent.signal}),
    sites:async()=>({key,record:roster,invalidated:list.signal}),
    sales:async()=>{
      requests++
      return {key,record:records,invalidated:register.signal}
    },
  }
  return {offer,source,rows,grant,roster,records,consent,list,register,requests:()=>requests,
    read:()=>readActualUsage(buyer,offer,source)}
}

test('本人の数量比較 | 2店舗の販売数と暦日数のみ。訂正で失効し、販売ゼロと記録欠落を区別',async()=>{
  const f=example()
  const result=await f.read()
  assert.ok(result&&result.active())
  const {invalidated,active,...display}=result
  assert.deepEqual(display,{quantity:4,days:3,from:'2026-01-30',through:'2026-02-01'})
  f.register.abort()
  assert.ok(invalidated.aborted&&!active())
  assert.equal(await f.read(),null)
  const empty=example()
  for(const row of empty.rows)row.lines=[]
  assert.equal((await empty.read())?.quantity,0)
  empty.rows.pop()
  assert.equal(await empty.read(),null)
})

test('本人と許可の照合前や拠点の版が違う場合は販売記録を読まない。途中の撤回にも旧数値を返さない',async()=>{
  const f=example()
  assert.equal(await readActualUsage({...buyer,actorId:'other'},f.offer,f.source),null)
  assert.equal(await readActualUsage({...buyer,clientId:'other'},f.offer,f.source),null)
  assert.equal(await readActualUsage(buyer,{...f.offer,packing:carton},f.source),null)
  f.roster.revision++
  assert.equal(await f.read(),null)
  f.roster.revision--
  f.grant.active=false
  assert.equal(await f.read(),null)
  assert.equal(f.requests(),0)
  const g=example(),sales=g.source.sales
  g.source.sales=async key=>{g.consent.abort();return sales(key)}
  assert.equal(await g.read(),null)
})

test('別会社、期間違い、不完全・重複店舗、同じ販売、撤回前の版、出庫・移動・返品を合算しない',async()=>{
  type Example=ReturnType<typeof example>
  const changes:((f:Example)=>void)[]=[
    f=>f.rows[1].clientId='other',f=>f.rows[0].packingRevision='older',f=>f.rows[1].through='2026-01-31',
    f=>f.rows[1].complete=false,f=>f.roster.ids.push('A'),f=>f.rows.push(f.rows[0]),
    f=>f.rows[1].lines[0].evidenceId='sale-0',f=>f.records.revision--,f=>f.records.consentRevision--,
    f=>f.rows[0].lines[0].on='2026-01-29',f=>f.list.abort(),
    ...['dispatch','transfer','return'].map(kind=>(f:Example)=>Object.assign(f.rows[0].lines[0],{kind})),
  ]
  for(const change of changes){
    const f=example()
    change(f)
    assert.equal(await f.read(),null)
  }
})

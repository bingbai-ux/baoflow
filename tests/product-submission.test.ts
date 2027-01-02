import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Proof } from '../src/lib/process/artwork'
import { revise } from '../src/lib/product/artwork'
import { centred } from '../src/lib/product/placement'
import { cupChecks, reviewedCup, type RecordOfReview } from '../src/lib/product/revision'
import { readCupSubmission, type CupSubmissionSource } from '../src/lib/product/submission'
import { cupReplyExample } from './fixtures/product-reply'
import { buyer, exerciseNow, paperCup, priceBook } from './fixtures/standard-cup'

const id=(i:number)=>'30000000-0000-4000-8000-'+String(i).padStart(12,'0')
const {dealId,variantId,productId,selected}=cupReplyExample
const key={dealId,variantId,orderId:id(1)}
const denied={state:'blocked',upload:false,manufacture:false}
const quote=(reason:string,missing=Object.keys(cupChecks))=>({state:'quote',reason,missing,upload:false,manufacture:false})

// Independently retained synthetic review, current case, and customer RPC row.
// Production code never manufactures this correspondence from PO data.
function sample() {
  const master=structuredClone(cupReplyExample.master)
  const draft={...revise(buyer,paperCup,'green'),declared:true}
  const artwork={draft,digest:'a'.repeat(64),originalWidth:600,originalHeight:400,placement:{...centred}}
  const pin={...reviewedCup(master),designId:draft.ref.id,designRevision:draft.ref.revision,clientId:buyer.clientId}
  const records:RecordOfReview[]=(['drawing','material','packing','food','rights'] as const).map((item,i)=>({
    ...pin,item,state:'verified',recordId:id(i+20),reviewerId:id(i+30)}))
  const proof:Proof={...key,revision:paperCup.specRevision,label:'紙カップ (350ml)',role:'client',started:false,
    diagram:structuredClone(master.diagram),history:[{id:id(2),version:'V1',digest:'c'.repeat(64),at:exerciseNow,
      decisions:(['client','factory'] as const).map(party=>({party,verdict:'approve',basis:'合成確認',at:exerciseNow}))}]}
  const link={...pin,...key,proofId:proof.history[0].id,digest:proof.history[0].digest,proof:structuredClone(proof)}
  const line={quote_id:selected.quoteId,price_revision:priceBook.priceRevision,quantity:100,quantity_unit:'個',
    name:paperCup.name,variant_label:'350ml',unit_jpy:25.33,net_jpy:2533}
  const agreement={id:id(3),deal_id:dealId,status:'agreed' as const,seq:1,snapshot:{revision:id(4),lines:[line]}}
  const variant={id:variantId,product_id:productId,spec_revision:paperCup.specRevision,
    quantity_unit:paperCup.unit,specification:structuredClone(paperCup.specification)}
  const order={id:key.orderId,deal_id:dealId,source_quote_id:selected.quoteId,factory_id:master.carton.factoryId,
    status:'ordered' as const,quantity:100,snapshot:{
      variant_id:variant.id,spec_revision:variant.spec_revision,quantity_unit:variant.quantity_unit,quantity:100,
      specification:structuredClone(variant.specification),diagram:structuredClone(proof.diagram),item_name:proof.label,
      agreement_revision:agreement.snapshot.revision,pcs_per_carton:100,carton_width_cm:23,carton_depth_cm:23,
      carton_height_cm:33,gross_weight_kg:1.38}}
  const evidence={productId,agreementId:agreement.id,seq:1,agreementRevision:agreement.snapshot.revision,
    line:structuredClone(line),artwork:structuredClone(artwork),records,link}
  const source={viewer:{...buyer},deal:{id:dealId,client_id:buyer.clientId,archived_at:null},
    product:{id:productId,deal_id:dealId},variant,order,agreement,master,artwork,evidence} satisfies CupSubmissionSource
  return {source,proof}
}

const inspect=(source:CupSubmissionSource, ...rows:Proof[])=>readCupSubmission(buyer,key,{
  load:async()=>source,readProofs:async()=>({rows,error:null}),
})

test('only a matching client proof and a separate review can account for all seven checks, never a release',async()=>{
  const {source,proof}=sample()
  const original=structuredClone({source,proof})
  const reads:string[]=[]
  const result=await readCupSubmission(buyer,key,{
    load:async request=>{ assert.deepEqual(request,key); reads.push('case'); return structuredClone(source) },
    readProofs:async(deal,order)=>{
      assert.deepEqual([deal,order],[dealId,key.orderId])
      reads.push('proofs')
      return {rows:[proof],error:null}
    },
  })
  assert.deepEqual(reads,['case','proofs','case','proofs'])
  assert.deepEqual(result,quote('matched',[]))
  assert.deepEqual({source,proof},original)
})

test('standard Phase 1 case without an independent link remains unconfirmed even with both approvals',async()=>{
  const {source,proof}=sample()
  const unlinked={...source,artwork:null,master:null,agreement:null,evidence:null}
  assert.deepEqual(await inspect(unlinked,proof),quote('unlinked'))
  assert.deepEqual(await inspect(unlinked,{...proof,history:[]}),quote('unlinked'))
  for (const field of ['master','artwork','agreement','evidence'] as const)
    assert.deepEqual(await inspect({...source,[field]:null},proof),quote('unlinked'))
  assert.deepEqual(await inspect({...source,master:{...source.master,diagram:null}},proof),quote('changed'))
  assert.deepEqual(await inspect({...source,agreement:{...source.agreement,status:'cancelled'}},proof),quote('changed'))
  assert.deepEqual(await inspect(source,{...proof,started:true}),quote('started'))
})

test('empty client RPC on archive, staff reads, ambiguity, unrelated orders and read failures cannot count',async()=>{
  const {source,proof}=sample()
  assert.deepEqual(await inspect(source),denied)
  assert.deepEqual(await inspect(source,proof,proof),denied)
  for (const changes of [{role:'staff'},{role:'factory'},{dealId:id(6)},{variantId:id(6)},{orderId:id(6)}] as const)
    assert.deepEqual(await inspect(source,{...proof,...changes}),denied)
  for (const readProofs of [async()=>({rows:[proof],error:'denied'}),async()=>{throw Error('read failed')}])
    assert.deepEqual(await readCupSubmission(buyer,key,{load:async()=>source,readProofs}),denied)
  let readCount=0
  for (const value of [null,
    {...source,viewer:{...buyer,clientId:id(7)}},{...source,viewer:{...buyer,actorId:id(7)}},
    {...source,deal:{...source.deal,client_id:id(7)}},{...source,deal:{...source.deal,archived_at:exerciseNow}},
    {...source,product:{...source.product,deal_id:id(7)}},{...source,variant:{...source.variant,product_id:id(7)}},
    {...source,order:{...source.order,id:id(7)}},{...source,order:{...source.order,status:'cancelled' as const}}]) {
    assert.deepEqual(await readCupSubmission(buyer,key,{load:async()=>value,
      readProofs:async()=>{ readCount++; return {rows:[proof],error:null} }}),denied)
  }
  assert.equal(readCount,0)
})

test('same revision cannot cover a different specification, drawing, carton, factory, invoice, image or proof',async()=>{
  type Example=ReturnType<typeof sample>
  const changes:((s:Example['source'],p:Proof)=>void)[]=[
    s=>{s.variant.specification.fields.capacity=250},
    s=>{s.order.snapshot.specification.fields.capacity=250},
    s=>{s.order.snapshot.pcs_per_carton=20},
    s=>{s.order.snapshot.gross_weight_kg=1.39},
    s=>{s.order.factory_id=id(8)},
    s=>{s.order.snapshot.agreement_revision=id(8)},
    s=>{s.agreement.id=id(8)},
    s=>{s.agreement.seq++},
    s=>{s.agreement.snapshot.lines[0].price_revision=id(8)},
    s=>{s.agreement.snapshot.lines[0].quantity=200},
    s=>{s.agreement.snapshot.lines[0].net_jpy++},
    s=>{s.agreement.snapshot.lines.push(s.agreement.snapshot.lines[0])},
    s=>{s.master.diagram.sha256='d'.repeat(64)},
    s=>{s.artwork.digest='d'.repeat(64)},
    s=>{s.artwork.draft={...s.artwork.draft,ink:'indigo'}},
    s=>{s.artwork.placement.downMm++},
    s=>{s.artwork.draft.declared=false},
    (_,p)=>{p.history[0].digest='d'.repeat(64)},
    (_,p)=>{p.history[0].decisions[0].basis='変更'},
  ]
  for (const change of changes) {
    const {source,proof}=sample()
    change(source,proof)
    assert.deepEqual(await inspect(source,proof),quote('changed'),String(change))
  }
})

test('ownership declaration, review of rights and client/factory decisions remain distinct',async()=>{
  const {source,proof}=sample()
  const rights=source.evidence.records.find(row=>row.item==='rights')!
  const review={...source.evidence,records:[...source.evidence.records.filter(r=>r!==rights),{...rights,state:'waiting' as const}]}
  assert.deepEqual(await inspect({...source,evidence:review},proof),quote('pending',['rights']))
  for (const party of ['client','factory']) {
    const copy=structuredClone(proof)
    copy.history[0].decisions=copy.history[0].decisions.filter(answer=>answer.party!==party)
    const evidence={...source.evidence,link:{...source.evidence.link,proof:structuredClone(copy)}}
    assert.deepEqual(await inspect({...source,evidence},copy),quote('pending',[party+'Proof']))
  }
  const missing={...source.evidence,records:source.evidence.records.filter(row=>row.item!=='drawing')}
  assert.deepEqual(await inspect({...source,evidence:missing},proof),quote('pending',['drawing']))
})

test('a return supersedes approval and a new proof requires a fresh independent review of that file',async()=>{
  const {source,proof}=sample()
  const previous=structuredClone(source)
  proof.history[0].decisions[1].verdict='return'
  assert.deepEqual(await inspect(source,proof),quote('returned'))
  const latest={...structuredClone(previous.evidence.link.proof.history[0]),at:'2027-01-06T00:00:00Z',
    version:'V2',id:id(50),digest:'d'.repeat(64)}
  latest.decisions.forEach(d=>{d.at=latest.at})
  proof.history.unshift(latest)
  assert.deepEqual(await inspect(source,proof),quote('changed'))
  const link={...source.evidence.link,proof:structuredClone(proof),digest:latest.digest,proofId:latest.id}
  assert.deepEqual(await inspect({...source,evidence:{...source.evidence,link}},proof),quote('matched',[]))
  assert.deepEqual(source,previous)
})

test('a case is re-read after fetching the proof and does not reuse a stale viewer or changed artwork',async()=>{
  for(const change of ['actor','artwork','unavailable']) {
    const {source,proof}=sample()
    let current:CupSubmissionSource|null=source
    const result=await readCupSubmission(buyer,key,{load:async()=>current,readProofs:async()=>{
      if(change==='actor') current={...source,viewer:{...buyer,actorId:id(53)}}
      if(change==='artwork') source.artwork.digest='d'.repeat(64)
      if(change==='unavailable') current=null
      return {rows:[proof],error:null}
    }})
    assert.deepEqual(result,change==='artwork'?quote('changed'):denied)
  }
})

test('a production start, return or replacement while reloading the order invalidates the earlier proof',async()=>{
  for (const change of ['started','return','V2','decision','revision','diagram','removed']) {
    const {source,proof}=sample()
    const before=structuredClone(source)
    let loads=0,reads=0
    const result=await readCupSubmission(buyer,key,{
      async load(){
        if(++loads===2){
          const first=proof.history[0]
          if(change==='started')proof.started=true
          if(change==='return')first.decisions[0].verdict='return'
          if(change==='V2')proof.history.unshift({...first,id:id(55),version:'V2',digest:'e'.repeat(64),decisions:[]})
          if(change==='decision')first.decisions.pop()
          if(change==='revision')proof.revision=id(56)
          if(change==='diagram')proof.diagram=null
          if(change==='removed')proof.history=[]
        }
        return source
      },
      async readProofs(deal,order){
        assert.deepEqual([deal,order],[key.dealId,key.orderId])
        reads++
        return {rows:[proof],error:null}
      },
    })
    assert.deepEqual(result,quote('changed'),change)
    assert.deepEqual([loads,reads],[2,2])
    assert.deepEqual(source,before)
  }
})

test('either customer proof read must uniquely match this case and order, with no fallback on error',async()=>{
  const {source,proof}=sample()
  for(const failOn of [1,2]){
    for(const change of ['missing','duplicate','role','deal','variant','order','error','offline']){
      let calls=0
      const result=await readCupSubmission(buyer,key,{
        load:async()=>source,
        async readProofs(){
          if(++calls!==failOn)return {rows:[proof],error:null}
          if(change==='offline')throw Error('unavailable')
          const next=structuredClone(proof)
          if(change==='role')next.role='staff'
          if(change==='deal')next.dealId=id(58)
          if(change==='variant')next.variantId=id(59)
          if(change==='order')next.orderId=id(60)
          return {rows:change==='missing'?[]:change==='duplicate'?[proof,proof]:[next],
            error:change==='error'?'internal diagnostic':null}
        },
      })
      assert.deepEqual(result,denied,change)
      assert.equal(calls,failOn)
    }
  }
})

test('a simultaneous change to the customer and version takes priority over any proof guidance',async()=>{
  for(const step of ['case','proof']){
    const {source,proof}=sample()
    const owner={...buyer,actorId:String(buyer.actorId)}
    let calls=0,reads=0
    const result=await readCupSubmission(owner,key,{
      async load(){
        if(++calls===2 && step==='case'){
          source.agreement.seq++
          return {...source,viewer:{...buyer,actorId:id(61)}}
        }
        return source
      },
      async readProofs(){
        if(++reads===2 && step==='proof'){
          owner.actorId=id(62)
          proof.revision=id(63)
        }
        return {rows:[proof],error:null}
      },
    })
    assert.deepEqual(result,denied,step)
    assert.equal(reads,step==='case'?1:2)
  }
})

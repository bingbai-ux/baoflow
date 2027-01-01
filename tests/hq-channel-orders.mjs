// One disposable #9 CRM. Project IDs, assignments and channels come from
// the existing lead commands. The two order documents, buyer publications,
// return and staff session are synthetic. No payment record is issued.
import assert from 'node:assert/strict'
import test from 'node:test'
import {PGlite} from '@electric-sql/pglite'
import {prepareGrowthCrm} from './fixtures/growth-crm.ts'
import {referralCase} from './fixtures/growth-crm-referral.ts'
import {confirmedReorderExample} from './fixtures/commerce-confirmed-reorders.ts'
import {sales} from './fixtures/standard-cup.ts'
import {id} from './fixtures/growth.ts'
import {assignedCrmTarget} from '../src/lib/growth/crm-account.ts'
import {readCrmFields} from '../src/lib/growth/crm.ts'
import {createPartnerDesk} from '../src/lib/growth/partner.ts'
import {readSalesOrder} from '../src/lib/growth/partner-orders.ts'

async function documents(db,example){
  // Extend only the blank surrounding tables from prepareGrowthCrm.
  await db.exec(`reset role;
    alter table price_offers add column id uuid,add column choices jsonb,
      add column snapshot jsonb,add column decided_at timestamptz;
    alter table order_agreements add column snapshot jsonb,add column created_at timestamptz;`)
  for(const {offer,agreement} of [example.origin,example.next]){
    await db.query(`insert into price_offers(deal_id,id,status,round,choices,snapshot,decided_at)
      values($1,$2,$3,$4,$5,$6,statement_timestamp())`,[offer.deal_id,offer.id,offer.status,
      offer.round,JSON.stringify(offer.choices),JSON.stringify(offer.snapshot)])
    await db.query(`insert into order_agreements(deal_id,id,status,seq,snapshot,created_at,agreed_at)
      values($1,$2,$3,$4,$5,statement_timestamp(),statement_timestamp())`,[agreement.deal_id,
      agreement.id,agreement.status,agreement.seq,JSON.stringify(agreement.snapshot)])
  }
  await db.exec('set role authenticated')
}

test('紹介で初回を支援、本人が再注文、一部返品と別商品の相談。担当の履歴から再集計',async()=>{
  const db=new PGlite()
  try{
    const crm=await prepareGrowthCrm(db)
    const referral=await referralCase(crm,'referral')
    const {clientId,contactId}=referral.currentLead()
    const {deal_id:repeat}=await referral.save({action:'project',client_id:clientId,contact_id:contactId,
      deal_name:'合成の紙カップ再購入',channel:'self'})
    const enquiry=await referral.sibling()
    const first=referral.dealId
    assert.ok(repeat&&new Set([first,repeat,enquiry]).size===3)
    const f=confirmedReorderExample({first,repeat})
    await documents(db,f)
    const assigned=deal=>assignedCrmTarget(db,sales.actorId,deal)
    let returned=0
    async function sale(ref,document,isFirst){
      const target=await assigned(ref.dealId)
      const {lead}=target
      const {observation}=await readCrmFields(db,sales,target)
      assert.notEqual(observation.result,'missing')
      const edition={invoiceRevision:document.agreement.snapshot.revision,saleRevision:isFirst||!returned?1:2}
      const {order}=await readSalesOrder(db,sales.actorId,{target,edition},ref)
      const returnedNetJpy=isFirst?0:returned
      return {target,edition,purchase:null,recipient:null,outcome:{
        ref,lead,order,wonOn:observation.result.wonOn,first:isFirst,state:'recognized',
        link:{deal_id:ref.dealId,client_id:clientId,lead_id:lead.leadId,lead_version:lead.version,
          agreement_id:ref.agreementId,seq:ref.seq,agreed:true,archived:false,mismatched:false,
          missing_evidence:false,term_revision:null,referral_check:null},
        bookedJpy:order.invoice.subtotal_jpy-returnedNetJpy,returnedNetJpy,costJpy:null,freightNetJpy:0,allocations:[],
      }}
    }
    const initial=await sale(f.first,f.origin,true)
    const followUp={target:await assigned(enquiry),purchase:null,outcome:null,recipient:null,
      enquiryProduct:{sku:'DEMO-CUP-400',specRevision:id(107)}}
    const profile={from(table){
      assert.equal(table,'profiles')
      return {select(field){
        assert.equal(field,'role')
        return {eq(key,actor){
          assert.equal(key,'id')
          return {async maybeSingle(){
            const data=await crm.one('select role from profiles where id=$1 and id=auth.uid()',[actor])
            return {data,error:null}
          }}
        }}
      }}
    }}
    const login=async()=>({actor:sales.actorId,db:profile})
    const reader={
      ownerDb:async actor=>actor===sales.actorId?db:null,
      async history(actor,target){
        assert.deepEqual(actor,sales)
        assert.equal(target.dealId,repeat)
        return {acquisition:f.first,cases:[initial,await sale(f.second,f.next,false),followUp],
          invalidated:new AbortController().signal,reorder:await f.read()}
      },
      async agreement(actor,ref){
        const project=await assigned(ref.dealId)
        const invoiceRevision=ref.dealId===first?f.origin.agreement.snapshot.revision:f.next.agreement.snapshot.revision
        const row=await readSalesOrder(db,actor.actorId,{target:project,edition:{invoiceRevision,saleRevision:1}},ref)
        return row?.order??null
      },
    }
    const desk=createPartnerDesk(reader,login)
    const before=await desk(repeat)
    assert.deepEqual([before.status,before.acquired,before.bookedJpy,before.selfJpy],
      ['observed','referral',5066,2533])
    returned=100
    const after=await desk(repeat)
    assert.deepEqual([after.recognized,after.bookedJpy,after.selfJpy,after.canPay,after.grossProfitJpy],
      [2,4966,2433,false,null])
    assert.deepEqual(after.orders.map(o=>[o.state,o.channel,o.bookedJpy,o.reward]),[
      ['recognized','assisted',2533,'unknown'],['recognized','self',2433,'unknown'],
      ['enquiry','unknown',null,'unknown']])
    assert.equal(after.orders[1].partialReturn,true)
    assert.equal(after.orders[2].product,'different')
    assert.deepEqual(await desk(repeat),after)
    f.later.abort()
    const withheld=await desk(repeat)
    assert.deepEqual([withheld.bookedJpy,withheld.selfJpy,withheld.orders[1].channel,withheld.canPay],
      [4966,null,'unknown',false])
    await referral.stop()
    assert.equal((await desk(repeat)).status,'hold')
  }finally{await db.close()}
})

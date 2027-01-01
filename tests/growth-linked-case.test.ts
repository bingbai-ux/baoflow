import test from 'node:test'
import assert from 'node:assert/strict'
import { PGlite } from '@electric-sql/pglite'
import { CrmReadError, readCrmFields } from '../src/lib/growth/crm'
import { readLinkedCase, type LinkedTarget } from '../src/lib/growth/linked-case'
import { id, pilot, reviewer } from './fixtures/growth'
import { setupArchive } from './fixtures/growth-archive'
import { prepareGrowthCrm } from './fixtures/growth-crm'
import { nextFollow, openCrmDraft } from './fixtures/growth-crm-save'
import { sales } from './fixtures/standard-cup'

test('営業 | 既存案件の後付けは本人の社内照合だけに限る',async t=>{
  const db=new PGlite()
  try{
    const crm=await prepareGrowthCrm(db)
    const sample=await openCrmDraft(crm)
    const prior=sample.target
    const {leadId,clientId,contactId}=prior.lead
    const dealId=id(812),agreementId=id(813),linkRequestId=id(814),otherClient=id(815),otherContact=id(816)
    const login=(actor:string)=>db.query("select set_config('test.actor',$1,false)",[actor])
    await db.exec('reset role')
    await setupArchive(db,pilot)
    await sample.claim(db)
    const worker=sample.worker(db)
    const draft=await worker.prepare()
    const verdict=await worker.review()
    const previous=await sample.receipt(db)
    assert.deepEqual(previous.draft,draft)
    assert.deepEqual(previous.original,verdict)
    await db.query("insert into clients(id,company_name) values($1,'合成の別法人')",[otherClient])
    await db.query(`insert into client_contacts(id,client_id,name,email,is_primary)
      values($1,$2,'別窓口','alternate@example.invalid',false)`,[otherContact,clientId])
    await db.query(`insert into deals(id,deal_code,deal_name,client_id,contact_id,sales_user_id,created_at)
      values($1,'OLD-CUP','以前の紙カップ案件',$2,$3,$4,now()-interval '2 days')`,[dealId,clientId,contactId,sales.actorId])
    await db.query(`insert into order_agreements(id,deal_id,status,agreed_at,seq)
      values($1,$2,'agreed',now()-interval '1 day',1)`,[agreementId,dealId])
    await db.exec('set role authenticated')
    // A real #9 link by a different staff member. It does not transfer ownership.
    await login(reviewer.actorId)
    const linked=await crm.save({action:'link',lead_id:leadId,version:String(prior.lead.version),
      client_id:clientId,deal_id:dealId,channel:'assisted'},linkRequestId)
    assert.equal(linked.deal_id,dealId)
    const lead={...prior.lead,version:linked.version}
    const target:LinkedTarget={...prior,lead,dealId,linkRequestId,linkVersion:linked.version}
    const read=()=>readLinkedCase(db,sales,target)
    const expected={kind:'link',status:'hold',leadVersion:lead.version,linkVersion:linked.version,
      canContact:false,canOrder:false,wonOn:null,referral:null}
    const mismatch=(e:unknown)=>e instanceof CrmReadError&&e.reason==='mismatch'
    async function variant(run:()=>Promise<void>){
      await db.exec('begin')
      try{await run()}finally{await db.exec('rollback')}
    }
    async function altered(sql:string,values:unknown[],check:()=>Promise<void>){
      await variant(async()=>{
        // Corrupt only this in-memory snapshot, then restore the normal role.
        await db.exec('reset role')
        const changed=await db.query(sql,values)
        assert.equal(changed.affectedRows,1)
        await db.exec('set role authenticated')
        await check()
      })
    }

    await t.test('結合した管理者にも担当を名乗る別人にも返さない',async()=>{
      await assert.rejects(read(),mismatch)
      await assert.rejects(readLinkedCase(db,reviewer,target),mismatch)
      await login(sales.actorId)
      await assert.rejects(readLinkedCase(db,{...sales,role:'admin'},target),mismatch)
      assert.deepEqual(await read(),expected)
    })
    await t.test('受付より前の作成・合意を照合。新規作成の読取や旧審査と置き換えない',async()=>{
      const mark=await crm.evidence(leadId,clientId)
      assert.equal(mark.decision,'allowed')
      assert.deepEqual(await read(),expected)
      await assert.rejects(readCrmFields(db,sales,target),mismatch)
      await assert.rejects(readLinkedCase(db,sales,{...target,dealId:prior.dealId}),mismatch)
      assert.equal((await readCrmFields(db,sales,{...prior,lead})).observation.result,'missing')
      assert.deepEqual(await crm.evidence(leadId,clientId),mark)
      await db.exec('reset role')
      try{
        assert.deepEqual(await sample.receipt(db),previous)
        await assert.rejects(worker.handoff(),CrmReadError)
        assert.deepEqual(await sample.receipt(db),{...previous,held:true})
      }finally{await db.exec('set role authenticated')}
    })
    await t.test('紐付けと同時の合意・紐付け後の合意・合意なしでも結果を成約にしない',async()=>{
      for(const change of ["agreed_at=(select linked_at from sales_lead_deals where deal_id=order_agreements.deal_id)",
        'agreed_at=clock_timestamp()',"status='cancelled'"]){
        await altered('update order_agreements set '+change+' where id=$1',[agreementId],async()=>{
          assert.deepEqual(await read(),expected)
          await assert.rejects(readCrmFields(db,sales,target),mismatch)
        })
      }
    })
    await t.test('合意記録に依存せず案件作成は紐付けと同時まで、1マイクロ秒後なら拒否',()=>variant(async()=>{
      await db.exec('reset role')
      await db.query("update order_agreements set status='cancelled' where id=$1",[agreementId])
      for(const delay of [0,1]){
        await db.exec('reset role')
        await db.query(`update deals d set created_at=ld.linked_at+$2::integer*interval '1 microsecond'
          from sales_lead_deals ld where d.id=ld.deal_id and d.id=$1`,[dealId,delay])
        await db.exec('set role authenticated')
        if(delay===0)assert.deepEqual(await read(),expected)
        else await assert.rejects(read(),mismatch)
      }
    }))
    await t.test('固定された過去の読取結果では再確認と見なさない',async()=>{
      await db.exec('begin isolation level repeatable read')
      try{await assert.rejects(read(),mismatch)}finally{await db.exec('rollback')}
    })
    await t.test('他法人・別連絡先・別受付・古い版・許諾根拠なしを拒否',async()=>{
      for(const wrong of [{lead:{...lead,clientId:otherClient}},{lead:{...lead,contactId:otherContact}},
        {lead:prior.lead},{requestId:id(817)},{linkRequestId:id(818)},{linkVersion:target.linkVersion-1},
        {evidenceVersion:0},{evidenceVersion:target.evidenceVersion+1}])
        await assert.rejects(readLinkedCase(db,sales,{...target,...wrong}),mismatch)
      await altered('update deals set contact_id=$1 where id=$2',[otherContact,dealId],async()=>{
        await assert.rejects(read(),mismatch)
        await assert.rejects(readLinkedCase(db,sales,{...target,lead:{...lead,contactId:otherContact}}),CrmReadError)
      })
    })

    const anomalies:[string,string,unknown[]][]=[
      ['法人変更','update deals set client_id=$1 where id=$2',[otherClient,dealId]],
      ['連絡先欠落','update deals set contact_id=null where id=$1',[dealId]],
      ['担当履歴不一致','update sales_lead_events set owner_id=$1 where request_id=$2',[reviewer.actorId,linkRequestId]],
      ['初回実行者不一致','update sales_lead_events set actor_id=$1 where request_id=$2',[reviewer.actorId,prior.requestId]],
      ['結合実行者不一致','update sales_lead_events set actor_id=$1 where request_id=$2',[sales.actorId,linkRequestId]],
      ['初回処理不一致',"update sales_lead_events set action='follow' where request_id=$1",[prior.requestId]],
      ['途中履歴欠落',"delete from sales_lead_events where lead_id=$1 and action='start'",[leadId]],
      ['商談開始の欠落','update sales_leads set qualified_at=null where id=$1',[leadId]],
      ['結合時刻不一致',"update sales_lead_events set created_at=created_at-interval '1 microsecond' where request_id=$1",[linkRequestId]],
      ['結合後の案件作成',"update deals set created_at=now()+interval '1 minute' where id=$1",[dealId]],
      ['受付の時刻が不定',"update sales_leads set created_at='infinity' where id=$1",[leadId]],
      ['未来の合意',"update order_agreements set agreed_at=now()+interval '1 day' where id=$1",[agreementId]],
      ['案件作成前の合意',"update order_agreements set agreed_at=now()-interval '3 days' where id=$1",[agreementId]],
      ['合意時刻欠落','update order_agreements set agreed_at=null where id=$1',[agreementId]],
    ]
    for(const [name,sql,args] of anomalies)
      await t.test(name+'は照合不成立',()=>altered(sql,args,()=>assert.rejects(read(),mismatch)))

    await t.test('移管後は新担当本人と新版だけを確認し、結合時の担当とは区別する',()=>variant(async()=>{
      const next=await crm.save({...nextFollow,action:'follow',lead_id:leadId,version:String(lead.version),
        owner_id:reviewer.actorId,note:'担当交替'})
      const updated={...target,lead:{...lead,version:next.version}}
      await assert.rejects(readLinkedCase(db,sales,updated),mismatch)
      await login(reviewer.actorId)
      await assert.rejects(readLinkedCase(db,reviewer,target),mismatch)
      assert.deepEqual(await readLinkedCase(db,reviewer,updated),{...expected,leadVersion:next.version})
    }))
    for(const change of ['停止','移管','許諾版更新','同版の合意日時変更','ログイン交替','照合中断'])
      await t.test('読取中の'+change+'で旧結果を返さない',()=>variant(async()=>{
        let reads=0
        const changing={
          async query<T>(sql:string,values:(string|number)[]){
            if(++reads===2&&change==='照合中断')throw Error('合成の中断')
            const response=await db.query<T>(sql,values)
            if(reads===1){
              assert.equal(response.rows.length,1)
              if(change==='移管')await crm.save({...nextFollow,action:'follow',lead_id:leadId,
                version:String(lead.version),owner_id:reviewer.actorId,note:'読取時の担当交替'})
              else if(change==='ログイン交替')await login(reviewer.actorId)
              else if(change==='同版の合意日時変更'){
                await db.exec('reset role')
                await db.query("update order_agreements set agreed_at=agreed_at+interval '1 microsecond' where id=$1",[agreementId])
                await db.exec('set role authenticated')
              }else await crm.record(lead,1,{...sample.evidence,stopped:change==='停止'})
            }
            return response
          },
        }
        await assert.rejects(readLinkedCase(changing,sales,target),e=>e instanceof CrmReadError&&
          e.reason===(change==='照合中断'?'unavailable':'mismatch'))
        assert.equal(reads,2)
        if(change==='停止')await assert.rejects(readLinkedCase(db,sales,{...target,evidenceVersion:2}),
          e=>e instanceof CrmReadError&&e.reason==='permission')
      }))
    assert.deepEqual(await read(),expected)
  }finally{await db.close()}
})

import assert from 'node:assert/strict'
import test from 'node:test'
import { PGlite } from '@electric-sql/pglite'
import { createClient } from '@supabase/supabase-js'
import { createCaseInbox } from '../src/lib/growth/case-inbox'
import { CrmReadError } from '../src/lib/growth/crm'
import { compareCrmReferral, readCrmAllocation, readCrmReferral } from '../src/lib/growth/crm-referral'
import { partnerShare, projectOutcome, ReferralAuthority, type Outcome, type ReferralReview } from '../src/lib/growth/outcome'
import { adviseGrowth } from '../src/lib/growth/director'
import type { Source } from '../src/lib/leads/lead'
import { conditions, director, facts, id, referralRecord, reviewer } from './fixtures/growth'
import { prepareGrowthCrm } from './fixtures/growth-crm'
import { nextFollow } from './fixtures/growth-crm-save'
import { referralCase } from './fixtures/growth-crm-referral'
import { sales } from './fixtures/standard-cup'

const refused=(reason:CrmReadError['reason'])=>(error:unknown)=>error instanceof CrmReadError&&error.reason===reason

test('G03 | #9の案件だけで参照版と保留根拠を確認。紹介・代行の確定はしない',async t=>{
  const db=new PGlite()
  try{
    const crm=await prepareGrowthCrm(db)
    async function scenario(source:Source){
      const c=await referralCase(crm,source)
      const {dealId}=c
      const read=(key=dealId)=>readCrmReferral(db,sales,key)
      // Only the in-memory fixture's synthetic prerequisite to #9's view.
      async function agreement(key=dealId,missing=false){
        await db.exec('reset role')
        await db.query(`insert into order_agreements values ($1,$2,'agreed',
          case when $3 then null else now() end,1)`,[id(key===dealId?998:999),key,missing])
        await db.exec('set role authenticated')
      }
      return {...c,read,agreement}
    }
    type Case=Awaited<ReturnType<typeof scenario>>
    const check=(name:string,source:Source,run:(c:Case)=>Promise<void>)=>t.test(name,async()=>{
      await db.exec('begin')
      try{await run(await scenario(source))}finally{await db.exec('rollback')}
    })
    const client=createClient('https://referral.invalid','local-only',{accessToken:async()=>null,
      global:{fetch:async()=>assert.fail('紹介の確認に外部照会は不要')}})
    const login=async()=>({actor:sales.actorId,db:client})
    const access={ownerDb:async(actor:string)=>actor===sales.actorId?db:null}
    const inbox=createCaseInbox(access,login)
    const denied={status:'hold',canContact:false,canOrder:false,canPay:false}
    const blocked=(reason:string)=>({...denied,reason,next:null})
    const proposed=(source:Source,selectedRevision:number|null,next:string)=>
      ({...denied,source,selectedRevision,cancelledRevision:null,next})
    const waiting='受注前の候補です。契約後に対象期間を照合します。'
    const verify='案件の指定版と紹介先・配分の独立した審査記録を照合してください'
    await check('案件番号だけで本人の代行候補を確認。別案件の版・新規停止・個別取消を混同しない','agency',async c=>{
      const read=(key=c.dealId)=>inbox.referralTask(key)
      assert.deepEqual(await read(),proposed('agency',null,'紹介・代行の条件が未登録です'))
      await c.terms()
      assert.deepEqual(await read(),proposed('agency',null,'この案件の条件版が未指定です'))
      await c.assign('1')
      const other=await c.sibling()
      await c.terms('including_repeats')
      await c.assign('2',other)
      await c.save({action:'retire',note:'新規のみ停止'})
      const history=()=>db.query('select version,term_revision,action from sales_lead_events order by version')
      const before=await history()
      assert.deepEqual(await read(),proposed('agency',1,waiting))
      assert.deepEqual(await read(other),proposed('agency',2,waiting))
      assert.deepEqual(await history(),before)
      await c.cancel()
      assert.deepEqual(await read(),{...blocked('cancelled'),source:'agency',selectedRevision:null,cancelledRevision:1})
      assert.deepEqual(await read(other),proposed('agency',2,waiting))
      await c.stop()
      assert.deepEqual(await read(),blocked('permission'))
      assert.deepEqual(await read(other),blocked('permission'))
    })
    await check('紹介先・審査者の割当や報酬を推定しない。独立審査と初回限定の確認は各1件','referral',async c=>{
      await c.terms()
      await c.assign('1')
      await c.agreement()
      assert.deepEqual(await inbox.referralTask(c.dealId),proposed('referral',1,verify))
      const other=await c.sibling()
      await c.agreement(other)
      assert.deepEqual(await inbox.referralTask(c.dealId),
        proposed('referral',1,'初回限定です。先行または同日の受注を確認してください。'))
      assert.deepEqual(await inbox.referralTask(other),proposed('referral',null,'この案件の条件版が未指定です'))
    })
    await check('紹介の確認は案件の営業本人だけ。相談番号・管理者・別の営業・許諾不明は候補も非開示','referral',async c=>{
      await c.terms()
      await c.assign('1')
      assert.deepEqual(await inbox.referralTask(c.currentLead().leadId),blocked('mismatch'))
      assert.deepEqual(await createCaseInbox(null,login).referralTask(c.dealId),blocked('unavailable'))
      assert.deepEqual(await createCaseInbox(access,async()=>null).referralTask(c.dealId),blocked('unassigned'))
      await c.unknown()
      assert.deepEqual(await inbox.referralTask(c.dealId),blocked('permission'))
      await db.exec('reset role')
      await db.query("insert into profiles values($1,'sales','合成・別担当')",[id(960)])
      await db.exec('set role authenticated')
      for(const actor of [reviewer.actorId,id(960)]){
        await db.query("select set_config('test.actor',$1,true)",[actor])
        const other=createCaseInbox({ownerDb:async()=>db},async()=>({actor,db:client}))
        assert.deepEqual(await other.referralTask(c.dealId),blocked('mismatch'))
      }
    })
    for(const change of ['本人','ログアウト','本人交替','別接続','役割変更','移管','許諾停止','読取障害','取消','条件追加'])
      await check('案件の紹介を2回の照合で確認 | '+change,'referral',async c=>{
        await c.terms()
        await c.assign('1')
        await c.agreement()
        let logins=0,connections=0
        const reads=[0,0]
        const reader=createCaseInbox({async ownerDb(actor){
          assert.equal(actor,sales.actorId)
          const index=connections++
          if(index===1&&change==='別接続')await db.query("select set_config('test.actor',$1,true)",[reviewer.actorId])
          return {async query<T>(sql:string,args:(string|number)[]){
            reads[index]++
            assert.deepEqual(args,[c.dealId,sales.actorId])
            assert.doesNotMatch(sql,/bao_jobs|test_growth|reviewerActive|attribution/)
            if(index===1&&change==='読取障害')throw Error('非公開の接続診断')
            return db.query<T>(sql,args)
          }}
        }},async()=>{
          if(++logins===2){
            if(change==='ログアウト')return null
            if(change==='本人交替')return {actor:reviewer.actorId,db:client}
            if(change==='役割変更'){
              await db.exec('reset role')
              await db.query("update profiles set role='admin' where id=$1",[sales.actorId])
              await db.exec('set role authenticated')
            }
            if(change==='移管')await c.save({action:'follow',...nextFollow,owner_id:reviewer.actorId,note:'合成移管'})
            if(change==='許諾停止')await c.stop()
            if(change==='取消')await c.cancel()
            if(change==='条件追加')await c.terms('including_repeats')
          }
          return login()
        })
        const result=await reader.referralTask(c.dealId)
        const switched=change==='ログアウト'||change==='本人交替'
        assert.deepEqual([logins,connections,reads],[2,switched?1:2,[1,switched?0:1]])
        assert.deepEqual(result,change==='本人'?proposed('referral',1,verify):
          blocked(change==='許諾停止'?'permission':change==='読取障害'?'unavailable':'mismatch'))
      })
    // Independent, synthetic review. Use the transaction's clock and the
    // recorded identifiers, never copy the current CRM term into its proof.
    async function reviewFor(c:Case){
      const review=facts.referralReview
      assert.ok(review?.kind==='allocated')
      const entry=review.entries[0]
      const clock=await crm.one<{created_at:string;wonOn:string}>(`select to_jsonb(now()) as created_at,
        (now() at time zone 'Asia/Tokyo')::date::text as "wonOn"`)
      const lead=c.currentLead()
      const ref={clientId:lead.clientId,dealId:c.dealId,agreementId:id(998),seq:1}
      const term={...entry.term,starts_on:'2020-01-01',ends_on:'2099-12-31',created_at:clock.created_at}
      return {...review,lead,ref,wonOn:clock.wonOn,entries:[{...entry,term}]}
    }
    async function assigned(c:Case){
      await c.terms()
      await c.assign('1')
      await c.agreement()
      return reviewFor(c)
    }
    const held=(comparison:string)=>({status:'hold',terms:comparison,canContact:false,canOrder:false,canPay:false})

    type Review=Awaited<ReturnType<typeof reviewFor>>
    type Reviewers=NonNullable<ConstructorParameters<typeof ReferralAuthority>[2]>
    // Synthetic staff assignment, separate from #9's creators and the
    // approval itself. No reviewer directory exists in the CRM fixture.
    function independent(review:Review,reviewerId=reviewer.actorId){
      const signed=structuredClone({...review,reviewerId})
      const {lead,ref,evidenceId,entries:[entry]}=signed
      const records:{decision:ReferralReview|null;assignment:ReturnType<Reviewers['assigned']>;
        staff:ReturnType<Reviewers['current']>}={
        decision:structuredClone(signed),
        assignment:structuredClone({reviewerId,evidenceId,lead,ref,termRevision:entry.term.revision,
          confirmationId:entry.confirmationId,active:true}),
        staff:{role:'admin',actorId:reviewerId},
      }
      const authority=new ReferralAuthority(signed,()=>records.decision,{
        assigned:()=>records.assignment,current:()=>records.staff,
      })
      return {records,proof:{referralReview:signed,referralAuthority:authority}}
    }
    function assignment(review:Review,proof=independent(review).proof){
      const {ref,lead,wonOn}=review
      const row=facts.allocations[0]
      const term={...row.term,starts_on:'2020-01-01',ends_on:'2099-12-31',created_at:review.entries[0].term.created_at}
      const outcome:Outcome={...facts,ref,lead,wonOn,order:{...facts.order,...ref},
        link:{...facts.link,lead_id:lead.leadId,lead_version:lead.version,client_id:lead.clientId,
          deal_id:ref.dealId,agreement_id:ref.agreementId,seq:ref.seq},
        allocations:[{...row,term}],...proof}
      const recipient={role:'partner' as const,actorId:row.actorId,partnerId:row.partnerId,contractId:row.contractId}
      return {recipient,facts:outcome}
    }
    const restricted={status:'hold',revision:1,canContact:false,canOrder:false,canPay:false}
    await check('審査割当の失効後は帰属条件が一致しても、旧配分の再表示と紹介費の集計を保留','referral',async c=>{
      const review=await assigned(c)
      const costs={...conditions,agreementId:review.ref.agreementId}
      for(const field of ['assignment','staff'] as const){
        const {records,proof}=independent(review)
        const input=assignment(review,proof)
        const report=()=>adviseGrowth(director,review.lead,input.facts,costs)
        const read=()=>readCrmAllocation(db,sales,c.dealId,()=>input)
        assert.deepEqual(await read(),restricted)
        const original=projectOutcome(review.lead,input.facts)
        assert.equal(partnerShare(input.recipient,original)?.amount,'60円')
        assert.equal(report().referralJpy,60)
        const before=structuredClone(records)
        records[field]=null
        assert.equal(await read(),null)
        assert.deepEqual(await compareCrmReferral(db,sales,c.dealId,proof),held('matched'))
        assert.equal(partnerShare(input.recipient,original),null)
        const result=report()
        assert.deepEqual([result.referralJpy,result.contributionJpy,result.proposalJpy],[null,null,null])
        Object.assign(records,before)
        assert.equal(report().referralJpy,null)
        assert.equal(original.shares[0].whole,60)
        assert.deepEqual(records.decision,proof.referralReview)
      }
    })
    await check('審査者を指定しても割当根拠なし・受取人の自己審査なら配分額なし','agency',async c=>{
      const review=await assigned(c)
      const input=assignment(review)
      for(const proof of [referralRecord(input.facts.referralReview!),independent(review,input.recipient.actorId).proof]){
        const outcome={...input.facts,...proof}
        assert.equal(await readCrmAllocation(db,sales,c.dealId,()=>({...input,facts:outcome})),null)
        assert.deepEqual(projectOutcome(review.lead,outcome).shares,[])
      }
    })
    await check('配分の再計算中に審査担当が交代。旧配分を復活させない','agency',async c=>{
      const review=await assigned(c)
      const {records,proof}=independent(review)
      const input=assignment(review,proof)
      assert.deepEqual(await readCrmAllocation(db,sales,c.dealId,()=>input),restricted)
      const original=projectOutcome(review.lead,input.facts)
      const decision=records.decision
      let changed=false
      Object.defineProperty(records,'decision',{get(){
        records.assignment={...records.assignment!,reviewerId:id(977)}
        changed=true
        return decision
      }})
      assert.equal(partnerShare(input.recipient,original),null)
      assert.equal(changed,true)
      assert.deepEqual(projectOutcome(review.lead,input.facts).shares,[])
    })
    for(const origin of ['agency','referral'] as const)
      await check(origin+' | 審査と配分先が一致した版のみ返す。取消・同じ条件の再指定でも旧審査は失効',origin,async c=>{
        const original=assignment(await assigned(c))
        const read=(input=original)=>readCrmAllocation(db,sales,c.dealId,()=>input)
        assert.deepEqual(await read(),restricted)
        const {recipient,facts:outcome}=original
        const [a]=outcome.allocations
        for(const changed of [{actorId:id(910)},{partnerId:id(911)},{contractId:id(912)}])
          assert.equal(await read({...original,recipient:{...recipient,...changed}}),null)
        for(const changed of [{active:false},{eligibleJpy:1400},{confirmationId:id(914)},{actorId:id(915)}])
          assert.equal(await read({recipient,facts:{...outcome,allocations:[{...a,...changed}]}}),null)
        for(const changed of [{allocations:[]},{allocations:[a,facts.allocations[1]]},{referralAuthority:undefined},
          {state:'cancelled' as const,bookedJpy:null},{referralReview:undefined}])
          assert.equal(await read({recipient,facts:{...outcome,...changed}}),null)
        assert.deepEqual(await read(),restricted)
        await c.cancel()
        let calls=0
        assert.equal(await readCrmAllocation(db,sales,c.dealId,()=>{calls++;return original}),null)
        assert.equal(calls,0)
        await c.assign('1')
        assert.equal(await read(),null)
        const fresh=assignment({...await reviewFor(c),evidenceId:id(916)})
        assert.deepEqual(await read(fresh),restricted)
        await c.terms('including_repeats')
        assert.equal(await read(fresh),null)
      })
    await check('読取中に独立した配分原本で同額の担当変更。新しい審査に旧担当は使えない','agency',async c=>{
      const review=await assigned(c)
      const original=assignment(review)
      const changed={actorId:id(920),confirmationId:id(921)}
      const replacement={recipient:{...original.recipient,actorId:changed.actorId},
        facts:{...original.facts,allocations:[{...original.facts.allocations[0],...changed}],
          ...independent({...review,evidenceId:id(922),entries:[{...review.entries[0],...changed}]}).proof}}
      let live=original,reads=0
      const reader:Parameters<typeof readCrmAllocation>[0]={async query<T>(sql:string,args:(string|number)[]){
        const result=await db.query<T>(sql,args)
        if(++reads===2)live=replacement
        return result
      }}
      assert.equal(await readCrmAllocation(reader,sales,c.dealId,()=>live),null)
      assert.equal(reads,2)
      assert.equal(await readCrmAllocation(db,sales,c.dealId,()=>({...live,recipient:original.recipient})),null)
      assert.deepEqual(await readCrmAllocation(db,sales,c.dealId,()=>live),restricted)
    })
    await check('配分先の再読で独立審査を撤回。元に戻しても同じ審査の再表示を拒否','referral',async c=>{
      const review=await assigned(c)
      const {proof,records}=independent(review)
      const live=assignment(review,proof)
      let reads=0
      assert.equal(await readCrmAllocation(db,sales,c.dealId,()=>{
        if(++reads===2)records.decision=null
        return live
      }),null)
      assert.equal(reads,2)
      records.decision=proof.referralReview
      assert.equal(await readCrmAllocation(db,sales,c.dealId,()=>live),null)
    })
    await check('営業・受取人の自己審査、独立原本なしでは版を返さず、条件比較は維持','agency',async c=>{
      const review=await assigned(c)
      const read=(source:ReturnType<typeof assignment>)=>readCrmAllocation(db,sales,c.dealId,()=>source)
      assert.deepEqual(await read(assignment(review)),restricted)
      for(const id of [sales.actorId,review.entries[0].actorId]){
        assert.equal(await read(assignment(review,independent(review,id).proof)),null)
      }
      for(const bare of [review,{...review,reviewerId:reviewer.actorId}]){
        const input=assignment(review)
        const proof=referralRecord(bare)
        assert.equal(await read({...input,facts:{...input.facts,...proof}}),null)
        assert.deepEqual(await compareCrmReferral(db,sales,c.dealId,proof),held('matched'))
      }
    })
    await check('審査記録側に管理者とあっても、台帳に存在しない人と権限を失った人では配分版を開かない','agency',async c=>{
      const review=await assigned(c)
      const original=assignment(review)
      const missing=assignment(review,independent(review,id(975)).proof)
      assert.equal(await readCrmAllocation(db,sales,c.dealId,()=>missing),null)
      assert.deepEqual(await readCrmAllocation(db,sales,c.dealId,()=>original),restricted)
      let reads=0
      const directory:Parameters<typeof readCrmAllocation>[0]={async query<T>(sql:string,args:(string|number)[]){
        const result=await db.query<T>(sql,args)
        if(++reads===1){
          await db.exec('reset role')
          try{
            const lost=await db.query("update profiles set role='sales' where id=$1 returning id",[reviewer.actorId])
            assert.deepEqual(lost.rows,[{id:reviewer.actorId}])
          }finally{await db.exec('set role authenticated')}
        }
        return result
      }}
      assert.equal(await readCrmAllocation(directory,sales,c.dealId,()=>original),null)
      assert.equal(reads,2)
      assert.deepEqual(await compareCrmReferral(db,sales,c.dealId,original.facts),held('matched'))
    })
    for(const action of ['terms','candidate']){
      await check(action+' | 別の担当が登録した条件・候補でもその登録者は審査できない','agency',async c=>{
        // Exercise #9's existing commands as the other synthetic staff member.
        const asAuthor=async(run:()=>Promise<unknown>)=>{
          await db.query("select set_config('test.actor',$1,true)",[reviewer.actorId])
          try{await run()}finally{await db.query("select set_config('test.actor',$1,true)",[sales.actorId])}
        }
        if(action==='terms')await asAuthor(()=>c.terms())
        else await c.terms()
        if(action==='candidate')await asAuthor(()=>c.assign('1'))
        else await c.assign('1')
        await c.agreement()
        const review=await reviewFor(c),input=assignment(review)
        assert.deepEqual(await compareCrmReferral(db,sales,c.dealId,input.facts),held('matched'))
        assert.equal(await readCrmAllocation(db,sales,c.dealId,()=>input),null)
      })
    }
    await check('独立審査の証跡・対象・担当が別、割当なし、権限変更・失効では版を保留','referral',async c=>{
      const review=await assigned(c)
      const read=(source:ReturnType<typeof assignment>)=>readCrmAllocation(db,sales,c.dealId,()=>source)
      for(const changed of [{evidenceId:id(970)},{confirmationId:id(971)},{termRevision:2},
        {reviewerId:id(972)},{lead:{...review.lead,version:review.lead.version+1}},
        {ref:{...review.ref,seq:2}},{active:false}]){
        const {proof,records}=independent(review)
        records.assignment={...records.assignment!,...changed}
        assert.equal(await read(assignment(review,proof)),null)
      }
      for(const field of ['assignment','staff'] as const){
        const {proof,records}=independent(review)
        records[field]=null
        assert.equal(await read(assignment(review,proof)),null)
      }
      const {proof,records}=independent(review)
      records.staff={...reviewer,role:'sales'}
      assert.equal(await read(assignment(review,proof)),null)
    })
    await check('配分先の再読中の取消・別人交代・証跡差替え。古い審査は再使用しない','agency',async c=>{
      const review=await assigned(c)
      for(const change of ['inactive','officer','newAssignment','approval'] as const){
        const {proof,records}=independent(review)
        const before=structuredClone(records)
        const input=assignment(review,proof)
        let reads=0
        assert.equal(await readCrmAllocation(db,sales,c.dealId,()=>{
          if(++reads===2){
            if(change==='inactive')records.assignment={...records.assignment!,active:false}
            if(change==='officer')records.staff={...reviewer,actorId:id(973)}
            if(change==='newAssignment')records.assignment={...records.assignment!,reviewerId:id(974)}
            if(change==='approval')records.decision={...proof.referralReview,reviewerId:id(975)}
          }
          return input
        }),null)
        assert.equal(reads,2)
        Object.assign(records,before)
        assert.equal(await readCrmAllocation(db,sales,c.dealId,()=>input),null)
      }
    })
    await check('最終の審査原本を照合する間に割当が失効。版を返さない','agency',async c=>{
      const review=await assigned(c)
      const {proof,records}=independent(review)
      const input=assignment(review,proof)
      let reads=0,revoked=false
      const decision=records.decision
      Object.defineProperty(records,'decision',{get(){
        if(reads===2){
          records.assignment={...records.assignment!,active:false}
          revoked=true
        }
        return decision
      }})
      const view=await readCrmAllocation(db,sales,c.dealId,()=>{reads++;return input})
      assert.equal(revoked,true)
      assert.equal(view,null)
    })
    await check('営業本人と許諾を照合してから配分原本を読む。取得不能と欠測を区別する','referral',async c=>{
      const original=assignment(await assigned(c))
      let calls=0
      const live=()=>{calls++;return original}
      for(const actor of [reviewer,{...sales,actorId:id(992)}])
        await assert.rejects(readCrmAllocation(db,actor,c.dealId,live),refused('mismatch'))
      const actor:{actorId:string;role:'sales'}={...sales}
      let reads=0
      await assert.rejects(readCrmAllocation(db,actor,c.dealId,()=>{
        if(++reads===2)actor.actorId=id(992)
        return original
      }),refused('mismatch'))
      assert.equal(reads,2)
      assert.equal(await readCrmAllocation(db,sales,c.dealId,()=>null),null)
      await assert.rejects(readCrmAllocation(db,sales,c.dealId,()=>{throw Error('内部の原本診断')}),refused('unavailable'))
      await c.stop()
      await assert.rejects(readCrmAllocation(db,sales,c.dealId,live),refused('permission'))
      assert.equal(calls,0)
    })

    for(const origin of ['agency','referral'] as const)
      await check(origin+' | 選択は1版、最新は2版。新規停止後も指定版だけを照合し支払も開示もしない',origin,async c=>{
        const old=await assigned(c)
        const compare=(review:ReferralReview)=>compareCrmReferral(db,sales,c.dealId,referralRecord(review))
        assert.deepEqual(await compare(old),held('matched'))
        await c.terms('including_repeats')
        await c.save({action:'retire',note:'合成の新規候補を停止'})
        assert.deepEqual(await compare(old),held('different'))
        const review=await reviewFor(c)
        const entry=review.entries[0]
        const pointer=await c.read()
        assert.deepEqual([pointer.selectedRevision,pointer.latestRevision,pointer.retiredForNew],[1,2,true])
        assert.deepEqual(await compare(review),held('matched'))
        for(const changed of [{revision:2},{rate_bps:600},{coverage:'including_repeats' as const},{partner:'別の紹介元'},
          {exclusions:'対象外なし'},{cancelled_when:'取消不可'},{evidence:'別契約'},{created_at:'2020-01-01T00:00:00Z'}])
          assert.deepEqual(await compare({...review,entries:[{...entry,term:{...entry.term,...changed}}]}),held('different'))
        assert.deepEqual(await c.read(),pointer)
      })
    await check('合意・法人・案件・相談・窓口・日本日付・初回のどれかが違えば不一致','referral',async c=>{
      const review=await assigned(c)
      const {lead,ref}=review
      for(const changed of [
        ...[{clientId:id(901)},{dealId:id(902)},{agreementId:id(904)},{seq:2}].map(v=>({ref:{...ref,...v}})),
        ...[{clientId:id(905)},{leadId:id(906)},{contactId:id(907)},{version:lead.version-1}].map(v=>({lead:{...lead,...v}})),
        {wonOn:'2020-01-01'},{first:false},
      ])assert.deepEqual(await compareCrmReferral(db,sales,c.dealId,referralRecord({...review,...changed})),held('different'))
      const other=await c.sibling()
      const fresh=referralRecord(await reviewFor(c))
      assert.deepEqual(await compareCrmReferral(db,sales,other,fresh),held('unknown'))
      await c.agreement(other)
      assert.deepEqual(await compareCrmReferral(db,sales,c.dealId,fresh),held('different'))
    })
    await check('契約時点・独立原本・分配の特定が欠けると照合できない','agency',async c=>{
      await c.terms()
      await c.assign('1')
      const review=await reviewFor(c)
      const proof=referralRecord(review)
      assert.deepEqual(await compareCrmReferral(db,sales,c.dealId,proof),held('unknown'))
      await c.agreement()
      for(const missing of [null,{referralReview:review},{referralAuthority:proof.referralAuthority},
        referralRecord({...review,kind:'none'}),referralRecord({...review,entries:[]}),
        referralRecord({...review,entries:[...review.entries,...review.entries]}),structuredClone(proof)])
        assert.deepEqual(await compareCrmReferral(db,sales,c.dealId,missing),held('unknown'))
      assert.deepEqual(await compareCrmReferral(db,sales,c.dealId,proof),held('matched'))
      await c.cancel()
      assert.deepEqual(await compareCrmReferral(db,sales,c.dealId,proof),held('cancelled'))
      await c.assign('1')
      assert.deepEqual(await compareCrmReferral(db,sales,c.dealId,proof),held('different'))
    })
    await check('審査・契約・配分確認に同じ証拠を二重使用できない','agency',async c=>{
      const review=await assigned(c)
      const entry=review.entries[0]
      for(const changed of [{confirmationId:entry.contractId},{contractId:review.evidenceId},{confirmationId:review.evidenceId}]){
        const proof=referralRecord({...review,entries:[{...entry,...changed}]})
        assert.deepEqual(await compareCrmReferral(db,sales,c.dealId,proof),held('unknown'))
      }
    })
    for(const permission of ['unknown','stop'] as const)
      await check('営業担当外と許諾 '+permission+' は審査原本を照会しない','referral',async c=>{
        const review=await assigned(c)
        let count=0
        const proof={referralReview:review,referralAuthority:new ReferralAuthority(review,()=>{count++;return review})}
        for(const actor of [reviewer,{...sales,actorId:id(992)}])
          await assert.rejects(compareCrmReferral(db,actor,c.dealId,proof),refused('mismatch'))
        await c[permission]()
        await assert.rejects(compareCrmReferral(db,sales,c.dealId,proof),refused('permission'))
        assert.equal(count,0)
      })
    for(const change of ['審査撤回','取消','停止','同版の料率差替え','最新条件追加'] as const)
      await check('照合中の'+change+'は一致としない','agency',async c=>{
        const review=await assigned(c)
        let approved:ReferralReview|null=review,reads=0
        const proof={referralReview:review,referralAuthority:new ReferralAuthority(review,()=>approved)}
        const reader:Parameters<typeof compareCrmReferral>[0]={async query<T>(sql:string,args:(string|number)[]){
          const result=await db.query<T>(sql,args)
          if(++reads===1){
            if(change==='取消')await c.cancel()
            if(change==='停止')await c.stop()
            if(change==='最新条件追加')await c.terms('including_repeats')
          }else if(change==='審査撤回')approved=null
          else if(change==='同版の料率差替え'){
            // Simulate a corrupted second response without altering the immutable CRM history.
            const row=result.rows[0] as {attribution:{term:{rate_bps:number}}}
            row.attribution.term.rate_bps=600
          }
          return result
        }}
        const comparison=compareCrmReferral(reader,sales,c.dealId,proof)
        if(change==='審査撤回'){
          assert.deepEqual(await comparison,held('unknown'))
          approved=review
          assert.deepEqual(await compareCrmReferral(db,sales,c.dealId,proof),held('unknown'))
        }else await assert.rejects(comparison,refused(change==='停止'?'permission':'mismatch'))
        assert.equal(reads,2)
      })

    for(const source of ['web','unknown','referral','agency'] as const)
      await check('相談の流入元 '+source,source,async({read})=>{
        const result=await read()
        assert.deepEqual(result,{source,status:'hold',leadVersion:3,evidenceVersion:1,
          selectedRevision:null,latestRevision:null,retiredForNew:false,cancelledRevision:null,
          coverage:null,check:null,reason:source==='web'?'紹介・代行の登録なし。紹介料の有無は未確認です':
            source==='unknown'?'相談の流入元を確認してください':'紹介・代行の条件が未登録です'})
      })

    await check('同一相談の2件に別版。新規適用の停止は既存候補を取り消さない','agency',async c=>{
      await c.terms()
      assert.match((await c.read()).reason,/未指定/)
      await c.assign('1')
      const other=await c.sibling()
      await c.terms('including_repeats')
      await c.assign('2',other)
      await c.save({action:'retire',note:'新規のみ停止'})
      const before=await db.query('select version,term_revision,action from sales_lead_events order by version')
      assert.deepEqual(await c.read(),{source:'agency',status:'hold',leadVersion:9,evidenceVersion:1,
        selectedRevision:1,latestRevision:2,retiredForNew:true,cancelledRevision:null,coverage:'first',
        check:'waiting',reason:'受注前の候補です。契約後に対象期間を照合します。'})
      const next=await c.read(other)
      assert.deepEqual([next.selectedRevision,next.coverage,next.check],[2,'including_repeats','waiting'])
      assert.deepEqual(await db.query('select version,term_revision,action from sales_lead_events order by version'),before)
      await c.cancel()
      const cancelled=await c.read()
      assert.deepEqual([cancelled.selectedRevision,cancelled.cancelledRevision,cancelled.latestRevision],[null,1,2])
      assert.match(cancelled.reason,/取消済/)
      assert.equal((await c.read(other)).selectedRevision,2)
    })

    await check('合意後も独立審査なし。再登録時は別版の相談、同日受注で初回を再確認','referral',async c=>{
      await c.terms()
      await c.assign('1')
      await c.agreement()
      const applied=await c.read()
      assert.equal(applied.check,'verify')
      assert.match(applied.reason,/独立/)
      await c.cancel()
      assert.equal((await c.read()).cancelledRevision,1)
      await c.assign('1')
      const again=await c.read()
      assert.deepEqual(again,{...applied,leadVersion:applied.leadVersion+2})
      const other=await c.sibling()
      await c.agreement(other)
      const first=await c.read()
      assert.equal(first.check,'first')
      assert.match(first.reason,/初回限定/)
      assert.equal((await c.read(other)).check,null)
    })

    await check('合意時点欠落は確認待ち','referral',async c=>{
      await c.terms()
      await c.assign('1')
      await c.agreement(c.dealId,true)
      const result=await c.read()
      assert.equal(result.check,'conflict')
      assert.match(result.reason,/契約日時/)
    })
    await check('許諾未確認の案件、欠落した取消履歴と候補の食い違いを受け入れない','agency',async c=>{
      await c.terms()
      await c.assign('1')
      await c.cancel()
      // Simulate the transport losing the previous revision. A blank
      // assignment on its own cannot establish that there was no candidate.
      const incomplete:Parameters<typeof readCrmReferral>[0]={async query<T>(sql:string,args:(string|number)[]){
        const result=await db.query<T>(sql,args)
        return {rows:result.rows.map(row=>({...row,lastRevision:null}))}
      }}
      await assert.rejects(readCrmReferral(incomplete,sales,c.dealId),refused('mismatch'))
      await c.unknown()
      await assert.rejects(c.read(),refused('permission'))
    })
    await check('現担当以外・未割当・停止後は版も返さない','referral',async c=>{
      await assert.rejects(readCrmReferral(db,reviewer,c.dealId),refused('mismatch'))
      await assert.rejects(readCrmReferral(db,{...sales,actorId:id(998)},c.dealId),refused('mismatch'))
      await assert.rejects(c.read(id(998)),refused('mismatch'))
      await c.stop()
      await assert.rejects(c.read(),refused('permission'))
    })
    for(const change of ['取消','停止','担当移管','取得不能'] as const)
      await check('再読中の'+change+'で旧版を出さない','referral',async c=>{
        await c.terms()
        await c.assign('1')
        let count=0
        const reader:Parameters<typeof readCrmReferral>[0]={async query<T>(sql:string,args:(string|number)[]){
          const result=await db.query<T>(sql,args)
          if(++count===1){
            if(change==='取消')await c.cancel()
            if(change==='停止')await c.stop()
            if(change==='担当移管')await c.save({action:'follow',...nextFollow,owner_id:reviewer.actorId,note:'引継ぎ'})
            if(change==='取得不能')throw Error('非公開')
          }
          return result
        }}
        const reason=change==='取得不能'?'unavailable':change==='停止'?'permission':'mismatch'
        await assert.rejects(readCrmReferral(reader,sales,c.dealId),refused(reason))
        assert.equal(count,change==='取得不能'?1:2)
      })
  }finally{await db.close()}
})

import assert from 'node:assert/strict'
import test from 'node:test'
import { PGlite } from '@electric-sql/pglite'
import { createClient } from '@supabase/supabase-js'
import type { CrmTarget } from '../src/lib/growth/crm'
import { createCaseInbox, type CaseDrafts } from '../src/lib/growth/case-inbox'
import { readSalesIntake } from '../src/lib/growth/intake'
import { createSalesCase, type SalesCaseCommand, type SalesCaseFactory } from '../src/lib/growth/sales-case'
import type { DraftLease } from '../src/lib/growth/engine'
import type { FollowAuthority } from '../src/lib/growth/sales-follow'
import { createSalesRuntime } from '../src/lib/growth/sales-runtime'
import { createSalesWorkflow } from '../src/lib/growth/workflow'
import { pageSize } from '../src/lib/leads/lead'
import { archiveFor, currentRecord, setupArchive } from './fixtures/growth-archive'
import { accepted, id, mockPlanner, pilot, reviewer } from './fixtures/growth'
import { workflowStore } from './fixtures/growth-workflow'
import { prepareGrowthCrm } from './fixtures/growth-crm'
import { referralCase } from './fixtures/growth-crm-referral'
import { nextFollow, openCrmDraft } from './fixtures/growth-crm-save'
import { paperCup, sales } from './fixtures/standard-cup'

// The existing Supabase client builds the requests. Its transport is replaced
// entirely: only selected #9 reads, using the authenticated in-memory role.
function transport(pg:PGlite){
  const calls:string[]=[],errors:unknown[]=[]
  const controls={fail:'',noCount:false,account:false,afterGrowth:undefined as (()=>Promise<void>)|undefined}
  const fetch:typeof globalThis.fetch=async(input,init)=>{
    try{
      const url=new URL(String(input)), params=url.searchParams
      const source=url.pathname.slice('/rest/v1/'.length)
      calls.push(source)
      if(source===controls.fail)return Response.json({message:'合成・読取エラー・非公開'},{status:403})
      if(source.startsWith('rpc/')){
        assert.equal(init?.method,'POST')
        const p=JSON.parse(String(init.body))
        if(source==='rpc/sales_lead_companies_v1'){
          assert.ok(controls.account)
          assert.equal(params.get('select'),'id')
          const filter=params.get('id')!
          assert.match(filter,/^eq\.[a-f0-9-]+$/)
          const {rows}=await pg.query('select id from sales_lead_companies_v1($1) where id=$2',[p.p_name,filter.slice(3)])
          return Response.json(rows[0]??null)
        }
        const evidence=source==='rpc/phase1_lead_evidence'
        if(evidence){
          if(controls.account&&p.p_before===null)calls.push('directory')
          else assert.equal(p.p_before,1)
          assert.equal(p.p_request_id,null)
        }else assert.equal(source,'rpc/phase1_lead_growth')
        const {rows}=await pg.query<{value:unknown}>(evidence?
          'select phase1_lead_evidence($1,$2,$3,null) as value':'select phase1_lead_growth($1,$2,$3) as value',
          [p.p_lead_id,p.p_client_id,evidence?p.p_before:p.p_contact_id])
        if(!evidence)await controls.afterGrowth?.()
        return Response.json(rows[0].value)
      }
      assert.equal(init?.method,'GET')
      assert.ok(['sales_lead_queue','profiles','sales_leads','sales_lead_events','sales_lead_deals',
        'sales_lead_cases','deals'].includes(source))
      const fields=params.get('select')!
      assert.match(fields,/^[a-z_,]+$/)
      assert.doesNotMatch(fields,/\b(request|note|next_action|title|contact_name|email|company_name)\b/)
      assert.doesNotMatch(fields,/potential|acquisition|address|phone/)
      if(!controls.account)assert.doesNotMatch(fields,/company_key|brand_id/)
      const bindings:string[]=[]
      const clauses:string[]=[]
      for(const [key,value] of params){
        if(['select','order','limit'].includes(key))continue
        assert.match(key,/^[a-z_]+$/)
        if(key==='action'){
          assert.ok(['in.(open,start)','in.(project,link)'].includes(value))
          clauses.push('action in ('+value.slice(4,-1).split(',').map(v=>'$'+bindings.push(v)).join(',')+')')
        }else{
          const op=value.slice(0,value.indexOf('.'))
          assert.ok(['eq','gte','lte'].includes(op))
          clauses.push(key+(op==='eq'?'=':op==='gte'?'>=':'<=')+'$'+bindings.push(value.slice(op.length+1)))
        }
      }
      const order=params.get('order'),limit=params.get('limit')
      assert.ok(!order||order==='version.asc'||order==='version.desc')
      assert.ok(!limit||limit==='1'||limit==='2')
      const sql='select to_jsonb(t) as value from (select '+fields+' from '+source+' where '+clauses.join(' and ')+
        (order?' order by version '+(order.endsWith('desc')?'desc':'asc'):'')+') t'
      const {rows}=await pg.query<{value:unknown}>(sql,bindings)
      const count=new Headers(init?.headers).get('prefer')?.includes('count=exact')
      const data=rows.slice(0,limit?Number(limit):rows.length).map(r=>r.value)
      const headers=new Headers()
      if(count&&!controls.noCount)headers.set('Content-Range','0-'+(data.length-1)+'/'+rows.length)
      return Response.json(data,{headers})
    }catch(error){errors.push(error);throw error}
  }
  const db=createClient('https://crm.invalid','local-only',{global:{fetch},accessToken:async()=>null})
  return {db,calls,controls,errors}
}

const restricted={canContact:false,canOrder:false}
const held=(reason:string)=>({...restricted,status:'hold',permission:null,reason})
const noAccount=(reason:string)=>({...restricted,status:'hold',next:null,reason})
const noTask=(reason:string)=>({action:null,reason})
const checked=(permission:string,evidenceVersion:number,leadVersion=3,dueOn:string|null=null)=>({
  ...restricted,status:'checked',permission,phase:'deal',dueOn,leadVersion,evidenceVersion,
})

// The existing workflowStore is gated to isolated runs. Its temporary table
// survives these independent request handlers only on this in-memory database.
test('営業相談 | 新しい認証ごとに開く、引取、次の対応、応答不明後の照会と停止・移管',
  {skip:process.env.BAO_TEST_STACK!=='isolated'},async()=>{
  const pg=new PGlite()
  try{
    const crm=await prepareGrowthCrm(pg),record=currentRecord()
    const {target,event,evidence}=await openCrmDraft(crm,record.guide.validUntil)
    const {lead,dealId}=target
    const assignment={target,ownerId:sales.actorId,reviewerId:reviewer.actorId,requestId:event.eventId}
    await pg.exec('reset role')
    await setupArchive(pg,pilot)
    const storage=await workflowStore(pg,assignment,pilot)
    const revoked=new AbortController()
    const runtime=()=>createSalesRuntime({
      ownerDb:async actor=>actor===sales.actorId?pg:null,storage,policy:pilot,planner:mockPlanner,
      async assignment(key){
        return ('requestId' in key?key.requestId===event.eventId:key.dealId===dealId)?
          {assignment,revoked:revoked.signal}:null
      },
      async evidence(){return {assignment,record,product:paperCup,authorizationStamp:crm.authorizationStamp}},
    })
    // The separate worker and reviewer prepare one ticket. None of these
    // commands is available on the sales endpoint.
    const setup=transport(pg)
    const work=createSalesWorkflow(runtime(),async()=>({actor:sales.actorId,db:setup.db}))
    assert.equal((await work.request(dealId)).state,'queued')
    const claim=await crm.one<DraftLease>('select owner_id,request_id,kind,source_id,revision,status,attempts,lease_until::text,result_id from bao_jobs.claim()')
    assert.equal((await work.processClaim(dealId,claim)).state,'saved')
    const reviewDb=createClient('https://review.invalid','local-only',{accessToken:async()=>null,
      global:{async fetch(input){
        assert.equal(new URL(String(input)).pathname,'/rest/v1/rpc/phase1_lead_growth')
        return Response.json(await crm.growth(reviewer,lead))
      }}})
    const independent=createSalesWorkflow(runtime(),async()=>({actor:reviewer.actorId,db:reviewDb}))
    const review=await independent.inbox.openReview(dealId)
    assert.ok('draftVersion' in review)
    assert.equal((await independent.inbox.review(dealId,{draftVersion:review.draftVersion,
      revision:review.revision},accepted)).state,'saved')
    let writes=0,uncertain=false
    const follow:FollowAuthority={
      async inspect(){return uncertain||writes?'unknown':'unsent'},
      async begin(){writes++;return new AbortController().signal},
    }
    const factory:SalesCaseFactory=async staff=>staff.actor===sales.actorId?{runtime:runtime(),follow}:null
    async function request(input:SalesCaseCommand,actor:string=sales.actorId,loseResponse=false,
      connect:SalesCaseFactory|null=factory){
      const before=writes
      const session=transport(pg)
      const handle=createSalesCase(connect,async()=>loseResponse&&writes>before?null:{actor,db:session.db})
      const result=await handle(input)
      assert.deepEqual(session.errors,[])
      return result
    }
    const open={dealId,action:'open'} as const,lookup={dealId,action:'lookup'} as const
    const hold={state:'hold',action:null},unknown={state:'unknown',action:'lookup'}
    assert.deepEqual(await request(open,reviewer.actorId),hold)
    assert.deepEqual(await request(lookup),{state:'ready',action:'open'})
    const view=await request(open)
    assert.equal(view.state,'draft')
    assert.deepEqual(Object.keys(view).sort(),['state','text','version'])
    assert.ok(view.text)
    const take={dealId,action:'handoff',version:view.version} as const
    assert.deepEqual(await request(take,sales.actorId,false,null),hold)
    const readOnly:SalesCaseFactory=async()=>({runtime:runtime(),follow:null})
    assert.deepEqual(await request(take,sales.actorId,false,readOnly),hold)
    const extra={...take,review:accepted}
    assert.deepEqual(await request(extra),hold)
    assert.deepEqual(await request(take),{state:'saved',action:'lookup'})
    assert.deepEqual(await request(open),hold)
    const edit=await request(lookup)
    assert.equal(edit.state,'follow')
    const entry={nextAction:'納品予定を社内で確認',dueOn:'2027-01-08'}
    const save={action:'record',dealId,version:edit.version,...entry} as const
    assert.deepEqual(await request(save,sales.actorId,false,readOnly),hold)
    uncertain=true
    assert.deepEqual(await request(save),unknown)
    assert.deepEqual(await request(lookup),unknown)
    assert.equal(writes,0)
    uncertain=false
    assert.deepEqual(await request(save,sales.actorId,true),unknown)
    assert.deepEqual(await request(lookup),{state:'recorded',...entry})
    assert.deepEqual(await request(lookup,sales.actorId,false,readOnly),{state:'recorded',...entry})
    assert.deepEqual(await request(save),hold)
    assert.equal(writes,1)
    assert.equal((await crm.one<{n:number}>("select count(*)::integer n from sales_lead_events where action='follow' and lead_id=$1",
      [lead.leadId])).n,1)
    for(const change of ['stop','transfer']){
      await pg.exec('begin')
      try{
        if(change==='stop')await crm.record({...lead,version:lead.version+1},1,{...evidence,stopped:true})
        else await crm.save({action:'follow',lead_id:lead.leadId,version:String(lead.version+1),
          ...nextFollow,owner_id:reviewer.actorId,note:'合成の移管'})
        assert.deepEqual(await request(lookup),hold)
        assert.deepEqual(await request(open),hold)
        assert.deepEqual(await request(save),hold)
      }finally{await pg.exec('rollback')}
    }
    assert.equal(writes,1)
  }finally{await pg.close()}
})

test('営業 | 受付は現担当だけが閲覧し、原稿・連絡・受注へ変換しない',async t=>{
  const pg=new PGlite()
  try{
    const crm=await prepareGrowthCrm(pg)
    const {db,calls,controls,errors}=transport(pg)
    const signIn=async()=>({actor:sales.actorId,db})
    const read=(target:CrmTarget)=>readSalesIntake(target,signIn)
    const inbox=createCaseInbox(null,signIn)
    const sample=await openCrmDraft({...crm,async record(lead,revision,data){
      const ids=await crm.one<{dealId:string;requestId:string}>(`select d.deal_id as "dealId",e.request_id as "requestId"
        from sales_lead_deals d join sales_lead_events e using(lead_id)
        where d.lead_id=$1 and e.action='open'`,[lead.leadId])
      await t.test('許諾記録前は0版の未確認。同じ案件に許可を補わない',async()=>{
        assert.deepEqual(await read({...ids,lead,evidenceVersion:0}),checked('unknown',0))
        assert.deepEqual(await inbox.intake(ids.dealId),checked('unknown',0))
        assert.deepEqual(await inbox.next(ids.dealId),noTask('営業案内は保留'))
        controls.account=true
        assert.deepEqual(await inbox.accountTask(ids.dealId),noAccount('permission'))
        assert.ok(!calls.includes('directory'))
        controls.account=false
        assert.deepEqual(await read({...ids,lead,evidenceVersion:1}),held('stale'))
      })
      return crm.record(lead,revision,data)
    }})
    const {target,evidence}=sample
    const {lead}=target
    const {leadId,clientId,contactId}=lead
    const before=await crm.evidence(leadId,clientId)
    async function variant(run:()=>Promise<void>){
      await pg.exec('begin')
      try{await run()}finally{
        controls.fail='';controls.noCount=false;controls.account=false;controls.afterGrowth=undefined
        await pg.exec('rollback')
      }
    }
    const follow=(version:number,owner:string=sales.actorId)=>crm.save({action:'follow',lead_id:leadId,
      version:String(version),...nextFollow,owner_id:owner,note:'合成の対応・非公開'})

    const accountTask=()=>inbox.accountTask(target.dealId)
    const update=async(sql:string,values:string[])=>{
      await pg.exec('reset role')
      try{await pg.query(sql,values)}finally{await pg.exec('set role authenticated')}
    }
    await t.test('企業確認 | #9の営業本人と案件だけ。金額・住所・宛先・原稿を返さない',()=>variant(async()=>{
      controls.account=true
      calls.length=0
      const ok={...restricted,status:'hold',companyNameMatched:true,contact:'matched'}
      assert.deepEqual(await accountTask(),{...ok,brand:'unspecified',site:'unspecified',next:'法人番号を確認する'})
      assert.equal(calls.filter(c=>c==='directory').length,1)
      assert.equal(calls.filter(c=>c==='rpc/phase1_lead_growth').length,1)
      assert.deepEqual(await crm.evidence(leadId,clientId),before)
      const brand=id(731),other=id(732),site=id(734)
      await update("insert into brands(id,client_id,name) values ($1,$3,'店舗A'),($2,$3,'店舗B')",[brand,other,clientId])
      await update("insert into client_addresses values ($1,$2,'非公開の住所')",[site,clientId])
      await crm.record(lead,1,{...evidence,brand_id:brand,address_id:site})
      assert.deepEqual(await accountTask(),{...ok,brand:'evidenceOnly',site:'evidenceOnly',
        next:'許諾に記録したブランドが今回の案件に当てはまるか確認する'})
      const setBrand=(value:string)=>update('update deals set brand_id=$1 where id=$2',[value,target.dealId])
      await setBrand(brand)
      assert.deepEqual(await accountTask(),{...ok,brand:'matched',site:'evidenceOnly',
        next:'許諾に記録した拠点が今回の届け先か確認する'})
      controls.afterGrowth=()=>setBrand(other)
      assert.deepEqual(await accountTask(),noAccount('stale'))
      controls.afterGrowth=undefined
      assert.deepEqual(await accountTask(),{...restricted,status:'hold',brand:'different',
        next:'案件と許諾記録のブランドを照合する'})
      await setBrand(brand)
      controls.afterGrowth=()=>update("update client_addresses set label='差替え' where id=$1",[site])
      assert.deepEqual(await accountTask(),noAccount('stale'))
    }))
    await t.test('企業確認 | 失権・本人変更・名寄せ不能・提供済み接続の障害で確認先を切り替えない',()=>variant(async()=>{
      controls.account=true
      const other=async()=>({actor:reviewer.actorId,db})
      assert.deepEqual(await createCaseInbox(null,other).accountTask(target.dealId),noAccount('unassigned'))
      let loggedIn=true
      controls.afterGrowth=async()=>{loggedIn=false}
      const expired=createCaseInbox(null,()=>loggedIn?signIn():other())
      assert.deepEqual(await expired.accountTask(target.dealId),noAccount('unassigned'))
      controls.afterGrowth=undefined
      const count=calls.length
      assert.deepEqual(await createCaseInbox({ownerDb:async()=>null},signIn).accountTask(target.dealId),
        noAccount('unavailable'))
      assert.equal(calls.length,count)
      controls.fail='rpc/sales_lead_companies_v1'
      assert.deepEqual(await accountTask(),noAccount('unavailable'))
      controls.fail=''
      controls.afterGrowth=()=>update("update clients set company_name='別組織' where id=$1",[clientId])
      assert.deepEqual(await accountTask(),noAccount('mismatch'))
    }))
    await t.test('企業確認 | 参照中の停止・許諾更新・担当移管・失権で次の操作を出さない',async()=>{
      for(const change of ['停止','同じ許可の新版','移管','役割変更'])await variant(async()=>{
        controls.account=true
        controls.afterGrowth=async()=>{
          if(change==='移管')await follow(lead.version,reviewer.actorId)
          else if(change==='役割変更')await update("update profiles set role='admin' where id=$1",[sales.actorId])
          else await crm.record(lead,1,{...evidence,stopped:change==='停止'})
        }
        // A transfer increments the lead version and removes the old owner.
        // Either simultaneous guard may fail first. Both must hide the task.
        const result=await accountTask()
        if(change==='移管'){
          assert.ok('reason' in result&&(result.reason==='stale'||result.reason==='unassigned'))
          assert.deepEqual(result,noAccount(result.reason))
          controls.afterGrowth=undefined
          assert.deepEqual(await accountTask(),noAccount('unassigned'))
        }else assert.deepEqual(result,noAccount(change==='役割変更'?'unassigned':'stale'))
        if(change==='停止'){
          controls.afterGrowth=undefined
          calls.length=0
          assert.deepEqual(await accountTask(),noAccount('permission'))
          assert.ok(!calls.includes('directory'))
        }
      })
    })

    await t.test('同じ新規案件は現在の営業許可と段階だけを返す',async()=>{
      assert.deepEqual(await read(target),checked('allowed',1))
      assert.deepEqual(await read(target),checked('allowed',1))
      assert.deepEqual(await crm.evidence(leadId,clientId),before)
    })
    await t.test('案件のみで受付を参照。#11未提供でも調査でき、原稿なしとは判断しない',async()=>{
      calls.length=0
      assert.deepEqual(await inbox.intake(target.dealId),checked('allowed',1))
      for(const source of ['sales_lead_deals','rpc/phase1_lead_growth'])
        assert.equal(calls.filter(c=>c===source).length,1)
      // First resolve the unpinned contact, then verify the assignment on
      // both sides of the contact-specific decision.
      assert.equal(calls.filter(c=>c==='deals').length,3)
      assert.equal(calls.filter(c=>c==='rpc/phase1_lead_evidence').length,2)
      const count=calls.length
      assert.deepEqual(await inbox.open(target.dealId),{...restricted,state:'hold',next:null,reason:'unavailable'})
      assert.deepEqual(await inbox.intake(target as never),held('mismatch'))
      assert.deepEqual(await inbox.next(target as never),noTask('案件と相談の照合が必要です'))
      assert.equal(calls.length,count)
      const intakeCalls=calls.splice(0)
      assert.deepEqual(await inbox.next(target.dealId),{action:'案件で次の工程を確認',reason:null})
      assert.deepEqual(calls.slice().sort(),intakeCalls.sort())
      calls.length=0
      assert.deepEqual(await inbox.brief(target.dealId),{
        intake:checked('allowed',1),projectPhase:'deal',referral:null,
        next:{action:'案件で次の工程を確認',reason:null},
      })
      assert.deepEqual(calls.slice().sort(),intakeCalls.sort())
      assert.deepEqual(await inbox.brief(target as never),{
        intake:held('mismatch'),projectPhase:null,referral:null,next:noTask('案件と相談の照合が必要です'),
      })
      assert.deepEqual(await crm.evidence(leadId,clientId),before)
    })
    await t.test('許諾の応答待ちに見積が届いたら見積前の案内を返さない',()=>variant(async()=>{
      controls.afterGrowth=async()=>{
        await pg.exec('reset role')
        await pg.query("insert into price_offers(deal_id,status,round) values($1,'sent',1)",[target.dealId])
        await pg.exec('set role authenticated')
      }
      assert.deepEqual(await inbox.next(target.dealId),noTask('照会中に記録が変わりました'))
      controls.afterGrowth=undefined
      assert.deepEqual(await inbox.next(target.dealId),{action:'見積への回答を確認',reason:null})
    }))
    await t.test('許諾の応答待ちに案件が保管済みになれば受付も次の操作も保留',()=>variant(async()=>{
      controls.afterGrowth=async()=>{
        await pg.exec('reset role')
        await pg.query("update deals set archived_at=now() where id=$1",[target.dealId])
        await pg.exec('set role authenticated')
      }
      assert.deepEqual(await inbox.intake(target.dealId),held('stale'))
      controls.afterGrowth=undefined
      assert.deepEqual(await inbox.next(target.dealId),noTask('案件と相談の照合が必要です'))
    }))
    await t.test('次の操作は対象案件の見積だけで判断。相談全体の見積段階を流用しない',()=>variant(async()=>{
      const other=await crm.save({action:'project',lead_id:leadId,version:String(lead.version),client_id:clientId,
        contact_id:contactId,deal_name:'同じ相談で見積を提示した別案件',channel:'assisted'})
      assert.ok(other.deal_id)
      await pg.exec('reset role')
      await pg.query("insert into price_offers(deal_id,status,round) values($1,'sent',1)",[other.deal_id])
      await pg.exec('set role authenticated')
      const summary=await inbox.intake(target.dealId)
      assert.ok(summary.status==='checked'&&summary.phase==='quote')
      assert.deepEqual(await inbox.brief(target.dealId),{intake:summary,projectPhase:'deal',referral:null,
        next:{action:'案件で次の工程を確認',reason:null}})
      assert.deepEqual(await inbox.next(target.dealId),{action:'案件で次の工程を確認',reason:null})
      assert.deepEqual(await inbox.next(other.deal_id),{action:'見積への回答を確認',reason:null})
      controls.account=true
      assert.deepEqual(await accountTask(),noAccount('mismatch'))
      assert.deepEqual(await inbox.accountTask(other.deal_id),noAccount('mismatch'))
      controls.account=false
      await pg.exec('reset role')
      await pg.query("insert into order_agreements(id,deal_id,status,agreed_at,seq) values($1,$2,'agreed',now(),1)",
        [id(828),target.dealId])
      await pg.exec('set role authenticated')
      const agreed=await inbox.intake(other.deal_id)
      assert.ok(agreed.status==='checked'&&agreed.phase==='contract')
      assert.deepEqual(await inbox.next(target.dealId),{action:'案件で次の工程を確認',reason:null})
      assert.deepEqual(await inbox.next(other.deal_id),{action:'見積への回答を確認',reason:null})
    }))
    await t.test('対応の自由文・日付・連絡先を出さず、相談での確認だけを案内',()=>variant(async()=>{
      await crm.save({action:'follow',lead_id:leadId,version:String(lead.version),...nextFollow,
        next_action:'合成の非公開予定 private@example.invalid',note:'合成の未公開メモ'})
      assert.deepEqual(await inbox.next(target.dealId),{action:'相談に記録した次の対応を確認',reason:null})
    }))
    await t.test('社内利用のみ、または元の連絡先が変わり許可を確認できない場合は操作なし',async()=>{
      for(const mode of ['internal','changed'])await variant(async()=>{
        if(mode==='internal')await crm.record(lead,1,{...evidence,purpose:'internal'})
        else{
          await pg.exec('reset role')
          const updated=await pg.query("update client_contacts set email='changed@example.invalid' where id=$1",[contactId])
          assert.equal(updated.affectedRows,1)
          await pg.exec('set role authenticated')
        }
        assert.deepEqual(await inbox.next(target.dealId),noTask('営業案内は保留'))
      })
    })
    await t.test('照合中の停止と確定した停止を区別し、予定があっても案内を止める',()=>variant(async()=>{
      const current=await follow(lead.version)
      const ref={...lead,version:current.version}
      controls.afterGrowth=async()=>{await crm.record(ref,1,{...evidence,stopped:true})}
      assert.deepEqual(await inbox.next(target.dealId),noTask('照会中に記録が変わりました'))
      controls.afterGrowth=undefined
      assert.deepEqual(await inbox.next(target.dealId),noTask('連絡停止中'))
    }))
    await t.test('未認証、別担当、照合中の本人変更、担当になった管理者にも原稿・受付を返さない',()=>variant(async()=>{
      const viewer=async()=>({actor:reviewer.actorId,db})
      const prior=calls.length
      assert.deepEqual(await readSalesIntake(target,async()=>null),held('unassigned'))
      assert.deepEqual(await createCaseInbox(null,async()=>null).next(target.dealId),noTask('担当を確認できません'))
      assert.equal(calls.length,prior)
      assert.deepEqual(await readSalesIntake(target,viewer),held('unassigned'))
      let attempt=0
      assert.deepEqual(await readSalesIntake(target,()=>++attempt===1?signIn():viewer()),held('unassigned'))
      const moved=await follow(lead.version,reviewer.actorId)
      assert.deepEqual(await read(target),held('unassigned'))
      assert.deepEqual(await inbox.intake(target.dealId),held('unassigned'))
      assert.deepEqual(await inbox.next(target.dealId),noTask('担当を確認できません'))
      await pg.query("select set_config('test.actor',$1,true)",[reviewer.actorId])
      const current={...target,lead:{...lead,version:moved.version}}
      assert.deepEqual(await readSalesIntake(current,viewer),held('unassigned'))
      assert.deepEqual(await createCaseInbox(null,viewer).next(target.dealId),noTask('担当を確認できません'))
    }))
    await t.test('別の受付、法人、案件、宛先、古い版を拒否',async()=>{
      for(const change of [{requestId:sample.event.eventId},{dealId:id(821)},
        {lead:{...lead,clientId:id(822)}},{lead:{...lead,contactId:id(823)}}])
        assert.deepEqual(await read({...target,...change}),held('mismatch'))
      for(const change of [{lead:{...lead,version:lead.version-1}},{evidenceVersion:0},{evidenceVersion:2}])
        assert.deepEqual(await read({...target,...change}),held('stale'))
    })
    await t.test('後付けは同一法人・同じ連絡先でも新規営業にしない',()=>variant(async()=>{
      await pg.exec('reset role')
      const prior=id(831)
      await pg.query(`insert into deals(id,deal_code,deal_name,client_id,contact_id,sales_user_id)
        values($1,'PAST-CUP','以前の紙カップ',$2,$3,$4)`,[prior,clientId,contactId,sales.actorId])
      await pg.exec('set role authenticated')
      const linked=await crm.save({action:'link',lead_id:leadId,version:String(lead.version),
        client_id:clientId,deal_id:prior,channel:'assisted'})
      const current={...target,lead:{...lead,version:linked.version}}
      assert.deepEqual(await read({...current,dealId:prior}),held('linked'))
      assert.deepEqual(await inbox.intake(prior),held('linked'))
      assert.deepEqual(await inbox.next(prior),noTask('後から関連付けた案件です'))
      assert.deepEqual(await read(current),checked('allowed',1,linked.version))
    }))
    await t.test('履歴の1ページちょうどと超過。途中の活動が1件欠ければ保留',()=>variant(async()=>{
      for(let version=lead.version;version<=pageSize;version++){
        const saved=await follow(version)
        if(saved.version>=pageSize)assert.deepEqual(await read({...target,lead:{...lead,version:saved.version}}),
          checked('allowed',1,saved.version,nextFollow.due_on))
      }
      await pg.exec('reset role')
      const deleted=await pg.query('delete from sales_lead_events where lead_id=$1 and version=4',[leadId])
      assert.equal(deleted.affectedRows,1)
      await pg.exec('set role authenticated')
      assert.deepEqual(await read({...target,lead:{...lead,version:pageSize+1}}),held('mismatch'))
    }))
    for(const during of [false,true])await t.test('案件だけの担当交替を確認'+(during?'中':'前')+'に検出',()=>variant(async()=>{
      const move=async()=>{
        await pg.exec('reset role')
        const changed=await pg.query('update deals set sales_user_id=$1 where id=$2 and sales_user_id=$3',
          [reviewer.actorId,target.dealId,sales.actorId])
        assert.equal(changed.affectedRows,1)
        await pg.exec('set role authenticated')
      }
      if(during)controls.afterGrowth=move
      else await move()
      assert.deepEqual(await read(target),held('unassigned'))
      controls.afterGrowth=undefined
      assert.deepEqual(await inbox.next(target.dealId),noTask('担当を確認できません'))
    }))
    await t.test('照会中に同じ会社の別窓口だけが許諾。元の窓口の許諾に読み替えない',()=>variant(async()=>{
      await pg.exec('reset role')
      await pg.query("insert into client_contacts(id,client_id,name,email,is_primary) values($1,$2,'別窓口','alternate@example.invalid',false)",
        [id(866),clientId])
      await pg.exec('set role authenticated')
      const contact=await crm.one<{id:string;tag:string}>(`select c->>'id' as id,c->>'tag' as tag
        from jsonb_array_elements(phase1_lead_evidence($1,$2,null,null)->'contacts') c where c->>'id'=$3`,
        [leadId,clientId,id(866)])
      controls.afterGrowth=async()=>{
        controls.afterGrowth=undefined
        assert.equal(await crm.record(lead,1,{...evidence,contact_id:contact.id,contact_tag:contact.tag}),2)
      }
      assert.deepEqual(await inbox.intake(target.dealId),held('stale'))
      assert.equal(await crm.growth(sales,lead),'unknown')
      assert.equal(await crm.growth(sales,{...lead,contactId:contact.id}),'allowed')
      assert.deepEqual(await inbox.next(target.dealId),noTask('営業案内は保留'))
    }))
    await t.test('許可の照合中に停止。旧版を拒否し、新版は停止、再開後も旧版を使わない',()=>variant(async()=>{
      controls.afterGrowth=async()=>{await crm.record(lead,1,{...evidence,stopped:true})}
      assert.deepEqual(await read(target),held('stale'))
      controls.afterGrowth=undefined
      assert.deepEqual(await read({...target,evidenceVersion:2}),checked('stopped',2))
      assert.deepEqual(await inbox.intake(target.dealId),checked('stopped',2))
      await crm.record(lead,2,{...evidence,resume_reason:'当該相談で再許諾を確認（合成）'})
      assert.deepEqual(await read(target),held('stale'))
      assert.deepEqual(await read({...target,evidenceVersion:3}),checked('allowed',3))
    }))
    await t.test('許可の照合中に担当が移れば表示を止める',()=>variant(async()=>{
      controls.afterGrowth=async()=>{await follow(lead.version,reviewer.actorId)}
      assert.deepEqual(await read(target),held('stale'))
    }))
    await t.test('件数欠落、権限・案件・許諾取得失敗は未確認と区別し、エラー本文を返さない',()=>variant(async()=>{
      for(const source of ['profiles','sales_leads','sales_lead_cases','rpc/phase1_lead_growth','rpc/phase1_lead_evidence']){
        controls.fail=source
        assert.deepEqual(await read(target),held('unavailable'))
        assert.deepEqual(await inbox.intake(target.dealId),held('unavailable'))
        assert.deepEqual(await inbox.next(target.dealId),noTask('受付を取得できません'))
      }
      controls.fail=''
      controls.noCount=true
      assert.deepEqual(await read(target),held('unavailable'))
    }))
    assert.deepEqual(errors,[])
    assert.deepEqual(await crm.evidence(leadId,clientId),before)
    assert.deepEqual(await read(target),checked('allowed',1))
  }finally{await pg.close()}
})

// One consultation, two new projects and one completed job. The job source
// alone cannot tell which of the two projects the receipt belongs to.
test('営業 | 紹介の対象候補は該当の案件だけ。取消と停止を確認して個人名や料率は返さない',async()=>{
  const pg=new PGlite()
  try{
    const crm=await prepareGrowthCrm(pg)
    const {db,errors}=transport(pg)
    const inbox=createCaseInbox(null,async()=>({actor:sales.actorId,db}))
    const c=await referralCase(crm,'agency')
    await c.terms()
    await c.assign('1')
    const other=await c.sibling()
    const view=await inbox.brief(c.dealId)
    assert.equal(view.intake.permission,'allowed')
    assert.deepEqual(view.referral,{revision:1,check:'waiting'})
    assert.equal((await inbox.brief(other)).referral,null)
    await c.cancel()
    assert.equal((await inbox.brief(c.dealId)).referral,null)
    await c.assign('1',other)
    assert.deepEqual((await inbox.brief(other)).referral,view.referral)
    await c.stop()
    const stopped=await inbox.brief(other)
    assert.equal(stopped.intake.permission,'stopped')
    assert.deepEqual(stopped,{intake:stopped.intake,projectPhase:null,referral:null,next:noTask('連絡停止中')})
    assert.deepEqual(errors,[])
  }finally{await pg.close()}
})

test('営業 | 案件から原稿を開いても初回受付をジョブに変えず、同じ案件の既存原稿だけを返す',async t=>{
  const pg=new PGlite()
  try{
    const crm=await prepareGrowthCrm(pg)
    const {db,calls,errors}=transport(pg)
    const base=currentRecord(),linked=id(832)
    let sibling=''
    const sample=await openCrmDraft({...crm,async save(command,request){
      if(command.action!=='project')return crm.save(command,request)
      await pg.exec('reset role')
      await pg.query(`insert into deals(id,deal_code,deal_name,client_id,contact_id,sales_user_id)
        values($1,'LINKED-CUP','別の既存案件',$2,$3,$4)`,[linked,command.client_id,command.contact_id,sales.actorId])
      await pg.exec('set role authenticated')
      const prior=await crm.save({action:'link',lead_id:command.lead_id,version:command.version,
        client_id:command.client_id,deal_id:linked,channel:'assisted'})
      const first=await crm.save({...command,version:String(prior.version),deal_name:'同じ相談の別仕様'})
      assert.ok(first.deal_id)
      sibling=first.deal_id
      return crm.save({...command,version:String(first.version)},request)
    }},base.guide.validUntil)
    const {target,event,evidence}=sample
    const {dealId,lead}=target
    assert.notEqual(target.requestId,event.eventId)
    const record={...base,ref:lead,evidence,evidenceVersion:target.evidenceVersion}
    const task={event,target,ownerDb:pg,archive:archiveFor(pg),authorizationStamp:crm.authorizationStamp,
      current:async()=>({record,product:paperCup})}
    let generated=0,reads=0,lookups=0
    const resolved:string[]=[]
    const identify=async()=>{reads++;return {actor:sales.actorId,db}}
    const source:CaseDrafts={
      policy:pilot,
      planner:{...mockPlanner,async generate(){generated++;throw Error('原稿の新規作成は禁止')}},
      ownerDb:async()=>{lookups++;return pg},
      async resolve(request){resolved.push(request);return task},
    }
    const inbox=createCaseInbox(source,identify)
    const block=(reason:string)=>({...restricted,state:'hold',next:null,reason})
    const alternate=(change:Partial<CaseDrafts>)=>createCaseInbox({...source,...change},identify)
    await t.test('本人以外、無効な指定、ジョブ読取の権限不足・未接続は原稿保留',async()=>{
      assert.deepEqual(await createCaseInbox(source,async()=>null).open(dealId),block('access'))
      assert.deepEqual(await inbox.open({dealId,requestId:event.eventId} as never),block('input'))
      assert.equal(lookups,0)
      assert.deepEqual(await inbox.open(dealId),block('unavailable'))
      assert.deepEqual(await alternate({ownerDb:async()=>null}).open(dealId),block('unavailable'))
      assert.deepEqual(resolved,[])
    })

    await pg.exec('reset role')
    await setupArchive(pg,pilot)
    await t.test('ジョブが未照合なら保留。検索でジョブも下書きも生成しない',async()=>{
      await pg.exec('set role authenticated')
      try{assert.deepEqual(await inbox.open(dealId),block('unavailable'))}finally{await pg.exec('reset role')}
      assert.deepEqual(await inbox.open(dealId),block('verification'))
      assert.deepEqual((await pg.query('select id from bao_jobs.work')).rows,[])
      assert.deepEqual((await pg.query('select request from test_growth.drafts')).rows,[])
      assert.deepEqual(resolved,[])
    })
    // Seed only through the existing isolated writer. The inbox never owns it.
    await sample.claim(pg)
    const owner=sample.worker(pg)
    const draft=await owner.prepare()
    const initial=await sample.receipt(pg)
    await t.test('受付確認と原稿確認を分け、原稿を開く時だけ同じ営業本人とジョブを照合',async()=>{
      const before=lookups
      assert.deepEqual(await inbox.intake(dealId),checked('allowed',1,lead.version))
      assert.equal(lookups,before)
      calls.length=0
      reads=0
      assert.deepEqual(await inbox.open(dealId),
        {...restricted,state:'review',next:'reviewer',revision:lead.version,text:draft.text})
      assert.equal(reads,2)
      assert.equal(lookups,before+1)
      assert.deepEqual(resolved,[event.eventId,event.eventId])
      assert.ok(calls.length>0&&calls.every(c=>c==='rpc/phase1_lead_growth'))
      assert.deepEqual(await sample.receipt(pg),initial)
    })
    await t.test('後付けや複数候補のまま原稿を特定しない。照会中に別の案件に変わっても本文を出さない',async()=>{
      const count=resolved.length
      assert.deepEqual(await inbox.open(linked),block('verification'))
      const ambiguous=alternate({ownerDb:async()=>({
        async query<T>(sql:string,args:(string|number)[]){
          const {rows}=await pg.query<T>(sql,args)
          return {rows:[...rows,...rows]}
        },
      })})
      assert.deepEqual(await ambiguous.open(dealId),block('verification'))
      assert.equal(resolved.length,count)
      const changed=alternate({async resolve(){
        const mutable={...target,dealId:sibling}
        return {...task,target:mutable,async current(){
          mutable.dealId=dealId
          return task.current()
        }}
      }})
      const result=await changed.open(sibling)
      assert.equal('text' in result,false)
      assert.equal(result.state,'hold')
      assert.deepEqual(await sample.receipt(pg),initial)
    })
    await t.test('同じ相談の別案件、初回受付との混同、版不明、本人変更を拒否',async()=>{
      assert.deepEqual(await inbox.open(sibling),block('verification'))
      for(const changed of [{...target,requestId:event.eventId},{...target,evidenceVersion:0},
        {...target,lead:{...lead,version:lead.version-1}}])
        assert.deepEqual(await alternate({resolve:async()=>({...task,target:changed})}).open(dealId),block('verification'))
      assert.deepEqual(await alternate({resolve:async()=>null}).open(dealId),block('unavailable'))
      let n=0
      const swapped=createCaseInbox(source,async()=>({actor:++n===1?sales.actorId:reviewer.actorId,db}))
      assert.deepEqual(await swapped.open(dealId),block('access'))
      assert.deepEqual(await sample.receipt(pg),initial)
    })
    await t.test('別会社や担当外・相談の移管を検出し、ジョブの解決に進まない',async()=>{
      const prior=resolved.length
      await pg.query("insert into clients(id,company_name) values($1,'合成の別会社')",[id(920)])
      for(const change of ['client','owner','transfer']){
        await pg.exec('begin')
        try{
          if(change==='transfer')await crm.save({...nextFollow,owner_id:reviewer.actorId,action:'follow',
            lead_id:lead.leadId,version:String(lead.version),note:'合成の担当移管'})
          else if(change==='client')await pg.query('update deals set client_id=$1 where id=$2',[id(920),dealId])
          else await pg.query('update deals set sales_user_id=$1 where id=$2',[reviewer.actorId,dealId])
          assert.equal((await inbox.intake(dealId)).status,'hold')
          assert.deepEqual(await inbox.open(dealId),block('verification'))
        }finally{await pg.exec('rollback')}
      }
      assert.equal(resolved.length,prior)
      assert.deepEqual(await sample.receipt(pg),initial)
    })
    await t.test('審査後も同じ保存済み原稿だけを表示。停止時は原判定を変えずに保留',async()=>{
      await owner.review()
      const approved=await sample.receipt(pg)
      assert.ok(approved.original)
      const opened=await inbox.open(dealId)
      assert.ok('draftVersion' in opened)
      assert.match(opened.draftVersion,/^[a-f0-9]{64}$/)
      assert.deepEqual(opened,{...restricted,state:'ready',next:'sales',revision:lead.version,text:draft.text,
        draftVersion:opened.draftVersion})
      assert.deepEqual(await sample.receipt(pg),approved)
      await crm.record(lead,1,{...evidence,stopped:true})
      const withheld=await inbox.open(dealId)
      assert.equal(withheld.state,'hold')
      assert.equal('text' in withheld,false)
      assert.deepEqual(await sample.receipt(pg),{...approved,held:true})
      assert.deepEqual((await pg.query('select kind,status,attempts from bao_jobs.work')).rows,
        [{kind:'draft',status:'done',attempts:1}])
    })
    assert.equal(generated,0)
    assert.deepEqual(errors,[])
  }finally{await pg.close()}
})

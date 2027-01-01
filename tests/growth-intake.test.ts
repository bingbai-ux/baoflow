import assert from 'node:assert/strict'
import test from 'node:test'
import { PGlite } from '@electric-sql/pglite'
import { createClient } from '@supabase/supabase-js'
import type { CrmTarget } from '../src/lib/growth/crm'
import { readSalesIntake } from '../src/lib/growth/intake'
import { pageSize } from '../src/lib/leads/lead'
import { id, reviewer } from './fixtures/growth'
import { prepareGrowthCrm } from './fixtures/growth-crm'
import { nextFollow, openCrmDraft } from './fixtures/growth-crm-save'
import { sales } from './fixtures/standard-cup'

// The existing Supabase client builds the requests. Its transport is replaced
// entirely: only selected #9 reads, using the authenticated in-memory role.
function transport(pg:PGlite){
  const calls:string[]=[],errors:unknown[]=[]
  const controls={fail:'',noCount:false,afterGrowth:undefined as (()=>Promise<void>)|undefined}
  const fetch:typeof globalThis.fetch=async(input,init)=>{
    try{
      const url=new URL(String(input)), params=url.searchParams
      const source=url.pathname.slice('/rest/v1/'.length)
      calls.push(source)
      if(source===controls.fail)return Response.json({message:'合成・読取エラー・非公開'},{status:403})
      if(source.startsWith('rpc/')){
        assert.equal(init?.method,'POST')
        const p=JSON.parse(String(init.body))
        const evidence=source==='rpc/phase1_lead_evidence'
        if(evidence){
          assert.equal(p.p_before,1)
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
const checked=(permission:string,evidenceVersion:number,leadVersion=3,dueOn:string|null=null)=>({
  ...restricted,status:'checked',permission,phase:'deal',dueOn,leadVersion,evidenceVersion,
})

test('営業 | 受付は現担当だけが閲覧し、原稿・連絡・受注へ変換しない',async t=>{
  const pg=new PGlite()
  try{
    const crm=await prepareGrowthCrm(pg)
    const {db,calls,controls,errors}=transport(pg)
    const signIn=async()=>({actor:sales.actorId,db})
    const read=(target:CrmTarget)=>readSalesIntake(target,signIn)
    const sample=await openCrmDraft({...crm,async record(lead,revision,data){
      const ids=await crm.one<{dealId:string;requestId:string}>(`select d.deal_id as "dealId",e.request_id as "requestId"
        from sales_lead_deals d join sales_lead_events e using(lead_id)
        where d.lead_id=$1 and e.action='open'`,[lead.leadId])
      await t.test('許諾記録前は0版の未確認。同じ案件に許可を補わない',async()=>{
        assert.deepEqual(await read({...ids,lead,evidenceVersion:0}),checked('unknown',0))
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
        controls.fail='';controls.noCount=false;controls.afterGrowth=undefined
        await pg.exec('rollback')
      }
    }
    const follow=(version:number,owner:string=sales.actorId)=>crm.save({action:'follow',lead_id:leadId,
      version:String(version),...nextFollow,owner_id:owner,note:'合成の対応・非公開'})

    await t.test('同じ新規案件は現在の営業許可と段階だけを返す',async()=>{
      assert.deepEqual(await read(target),checked('allowed',1))
      assert.deepEqual(await read(target),checked('allowed',1))
      assert.deepEqual(await crm.evidence(leadId,clientId),before)
    })
    await t.test('未認証、別担当、照合中の本人変更、担当になった管理者にも原稿・受付を返さない',()=>variant(async()=>{
      const viewer=async()=>({actor:reviewer.actorId,db})
      const prior=calls.length
      assert.deepEqual(await readSalesIntake(target,async()=>null),held('unassigned'))
      assert.equal(calls.length,prior)
      assert.deepEqual(await readSalesIntake(target,viewer),held('unassigned'))
      let attempt=0
      assert.deepEqual(await readSalesIntake(target,()=>++attempt===1?signIn():viewer()),held('unassigned'))
      const moved=await follow(lead.version,reviewer.actorId)
      assert.deepEqual(await read(target),held('unassigned'))
      await pg.query("select set_config('test.actor',$1,true)",[reviewer.actorId])
      const current={...target,lead:{...lead,version:moved.version}}
      assert.deepEqual(await readSalesIntake(current,viewer),held('unassigned'))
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
    await t.test('許可の照合中に停止。旧版を拒否し、新版は停止、再開後も旧版を使わない',()=>variant(async()=>{
      controls.afterGrowth=async()=>{await crm.record(lead,1,{...evidence,stopped:true})}
      assert.deepEqual(await read(target),held('stale'))
      controls.afterGrowth=undefined
      assert.deepEqual(await read({...target,evidenceVersion:2}),checked('stopped',2))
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

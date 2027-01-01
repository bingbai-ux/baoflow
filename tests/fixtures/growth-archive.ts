// Disposable PGlite or isolated PostgreSQL exercise only. No live adapter or migration.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { bindingRecord, inOrder, receiptInOrder, stableRecord, type Assessment, type Binding, type Draft, type GrowthArchive, type Reservation, type Saved } from '../../src/lib/growth/archive'
import { crmDecisions } from '../../src/lib/growth/crm-save'
import { canonicalId, type Assignment, type LeadEvent } from '../../src/lib/growth/lead'
import { AgentExercise, type DraftLease, type ExerciseModel, type PilotPolicy } from '../../src/lib/growth/engine'
import { SalesFlow, type DraftInput, type SalesSource } from '../../src/lib/growth/sales'
import { sales, paperCup } from './standard-cup'
import { event, example, pilot } from './growth'

type Transaction={query<T>(sql:string,params?:unknown[]):Promise<{rows:T[]}>}
export type ExerciseDB=Transaction & {
  exec(sql:string):Promise<unknown>
  transaction<T>(run:(tx:Transaction)=>Promise<T>):Promise<T>
}

const digest=(text:string)=>createHash('sha256').update(text).digest('hex')

export async function setupJobs(db:ExerciseDB) {
  const sql=execFileSync('git',['show','e101c8297b90c0f60157662c3f9fb981ac2296c7:scripts/perf/jobs/candidate.sql'],{encoding:'utf8'})
  if(digest(sql)!=='39d6c8f22642e242a60c552f8d80a93da77378dc3d91963924af9f165db7e475')
    throw Error('共通ジョブの検証対象版が違います')
  await db.exec(sql)
}

export async function setupArchive(db:ExerciseDB,policy:PilotPolicy) {
  await setupJobs(db)
  await db.exec(`create schema test_growth;
    revoke all on schema test_growth from public;
    create table test_growth.limits(singleton boolean primary key check(singleton),
      policy jsonb not null, stopped boolean not null default false);
    create table test_growth.drafts(
      request uuid primary key, job bigint unique not null references bao_jobs.work(id), attempt integer not null,
      binding text not null, client uuid not null, contact text not null, source_hash text not null, assignment text not null,
      previous uuid unique references test_growth.drafts(request),
      state text not null check(state in ('reserved','received','hold')),
      units integer not null check(units>=0), draft jsonb, assessment jsonb, draft_hash text not null, assessment_hash text,
      handed_at timestamptz,
      check((draft is not null)=(state='received')), check(assessment is null or draft is not null),
      check(handed_at is null or (assessment->>'decision') is not distinct from 'recommend')
    );
    create table test_growth.verdicts(
      request uuid primary key references test_growth.drafts(request), original jsonb not null,
      recorded_at timestamptz not null default clock_timestamp()
    );
    create table test_growth.withdrawals(request uuid primary key references test_growth.drafts(request));
    create unique index first_client on test_growth.drafts(client) where previous is null;
    create unique index first_contact on test_growth.drafts(contact) where previous is null;
    revoke all on all tables in schema test_growth from public;`)
  await db.query('insert into test_growth.limits(singleton,policy) values(true,$1)',[policy])
}

function key(b:Binding){
  return digest(bindingRecord(b))
}

// Bind the amount used by the budget calculation to the same reservation
// and result. A changed amount, even for another job, must stop the exercise.
type Charge={request:string;attempt:number;binding:string;client:string;contact:string;previous:string|null
  source_hash:string;assignment:string;units:number;draft:unknown}
function seal(entry:Charge){
  return digest(stableRecord([entry.request,entry.attempt,entry.binding,entry.client,entry.contact,entry.previous,
    entry.source_hash,entry.assignment,entry.units,entry.draft]))
}
function recorded(e:Reservation,units:number,draft:unknown){
  return seal({request:e.job.request_id,attempt:e.attempt,binding:key(e),client:e.clientId,contact:e.contactTag,
    source_hash:digest(e.stamp),assignment:e.assignment,previous:e.prior?.requestId??null,units,draft})
}
async function lock(tx:Transaction,b:Binding){
  if(![b.job.owner_id,b.reviewerId,b.job.source_id,b.job.request_id].every(canonicalId) ||
     b.reviewerId===b.job.owner_id)throw Error('受付と独立審査の担当を確認してください')
  const limits=await tx.query(`select singleton from test_growth.limits where not stopped and policy=$1
    and current_setting('transaction_isolation')='read committed' for update`,[b.policy])
  if(limits.rows.length!==1 || b.policy.disabled!==false)throw Error('実行停止中または設定版が異なります')
  const charges=await tx.query<Charge&{draft_hash:string}>(`select
    request,attempt,binding,client,contact,previous,source_hash,assignment,units,draft,draft_hash from test_growth.drafts for update`)
  if(charges.rows.some(row=>seal(row)!==row.draft_hash))
    throw Error('原稿または利用量が異なる受付です。再実行せず照合してください')
  const expired=await tx.query(`select 1 from test_growth.drafts d join bao_jobs.work w on d.job=w.id
    where d.state='reserved' and (w.status<>'running' or w.attempts<>d.attempt or w.lease_until<=clock_timestamp())`)
  if(expired.rows.length)throw Error('予約結果が不明です。処理を停止して確認してください')
}
async function current(tx:Transaction,b:Binding) {
  const {request_id}=b.job
  const result=await tx.query<Saved & {binding:string;state:string;valid:boolean;assessment_hash:string|null;prior_hash:string|null}>(`
    select d.binding,d.state,d.attempt,d.draft,d.assessment,d.previous,p.assessment as prior,
      jsonb_build_object('started',floor(extract(epoch from w.started_at)*1000),
        'finished',floor(extract(epoch from w.updated_at)*1000),
        'recorded',floor(extract(epoch from v.recorded_at)*1000),
        'handed',floor(extract(epoch from d.handed_at)*1000),
        'read',floor(extract(epoch from clock_timestamp())*1000)) as times,
      d.assessment_hash,p.assessment_hash as prior_hash,
      (w.attempts=d.attempt and w.result_id=d.request and w.status='done' and w.request_id=d.request
       and w.owner_id=$2 and w.source_id=$3 and w.revision=$4 and w.kind='draft'
       and d.assessment is not distinct from v.original and p.assessment is not distinct from pv.original
       and not exists(select 1 from test_growth.withdrawals where request in (d.request,d.previous))
       and (d.previous is null or (p.state='received' and p.previous is null and p.assessment->>'decision'='revise'
         and p.assessment->>'requestId'=p.request::text and p.assessment->>'reviewerId'=$5
         and pw.attempts=p.attempt and pw.result_id=p.request and pw.request_id=p.request and pw.status='done'
         and pw.owner_id=w.owner_id and pw.source_id=w.source_id and pw.revision<w.revision and pw.kind='draft'))) as valid
    from test_growth.drafts d left join test_growth.drafts p on d.previous=p.request
    left join test_growth.verdicts v on d.request=v.request
    left join test_growth.verdicts pv on p.request=pv.request
    left join bao_jobs.work pw on p.job=pw.id
    join bao_jobs.work w on d.job=w.id where d.request=$1`,[request_id,b.job.owner_id,b.job.source_id,b.job.revision,b.reviewerId])
  const row=result.rows[0]
  if(!row)return null
  if(row.binding!==key(b) || row.state!=='received' || !row.valid ||
     row.assessment_hash!==(row.assessment?digest(stableRecord(row.assessment)):null) ||
     row.prior_hash!==(row.prior?digest(stableRecord(row.prior)):null))
    throw Error('結果不明・停止中または異なる受付です。再実行せず照合してください')
  return {attempt:row.attempt,draft:row.draft,assessment:row.assessment,previous:row.previous,prior:row.prior,
    times:row.times}
}

async function storeAssessment(tx:Transaction,b:Binding,result:Assessment){
  await tx.query('insert into test_growth.verdicts(request,original) values($1,$2)',[b.job.request_id,result])
  await tx.query('update test_growth.drafts set assessment=$1,assessment_hash=$3 where request=$2',
    [result,b.job.request_id,digest(stableRecord(result))])
}

async function withdraw(tx:Transaction,requestId:string){
  await tx.query('insert into test_growth.withdrawals(request) values($1) on conflict do nothing',[requestId])
}

async function finish(tx:Transaction,e:Reservation,draft:Draft,used:number){
  await lock(tx,e)
  const saved=await tx.query<{job:string}>(`update test_growth.drafts set units=$1,draft=$2,state='received',draft_hash=$6
    where request=$3 and binding=$4 and state='reserved' and attempt=$5 and units>=$1 returning job`,
    [used,draft,e.job.request_id,key(e),e.attempt,recorded(e,used,draft)])
  if(saved.rows.length!==1||draft.requestId!==e.job.request_id||draft.writerId!==e.job.owner_id ||
     draft.revision!==e.job.revision||draft.assignment!==e.assignment)
    throw Error('処理量と受付が照合できません')
  await tx.query("select bao_jobs.finish($1,$2,'done',$3)",[saved.rows[0].job,e.attempt,draft.requestId])
}

export function archiveFor(db:ExerciseDB):GrowthArchive {
  const readLocked:GrowthArchive['decide']=(binding,check)=>db.transaction(async tx=>{
    await lock(tx,binding)
    return check(await current(tx,binding))
  })
  return {
    forCrm:(target,actor)=>crmDecisions(db,{
      // Only #11's isolated candidate serializes all enqueue calls on this
      // key. Production needs an agreed, narrower writer contract.
      initialReceipt:[813732,1],
      finish,reread:current,
      async load(tx,b){
        await lock(tx,b)
        return current(tx,b)
      },
      assess:storeAssessment,
      withdraw:(tx,b)=>withdraw(tx,b.job.request_id),
      async handoff(tx,b){
        const result=await tx.query(`update test_growth.drafts set handed_at=coalesce(handed_at,clock_timestamp())
          where request=$1 and binding=$2 and assessment->>'decision'='recommend' returning request`,
          [b.job.request_id,key(b)])
        if(result.rows.length!==1)throw Error('引渡し対象の照合に失敗しました')
      },
    },target,actor),
    async observe(job,assignment,stamp){
      // Commit a withdrawal even when the caller must return an error. A
      // different actor, purpose or request cannot revoke another record.
      const changed=await db.transaction(async tx=>{
        await tx.query('select singleton from test_growth.limits for update')
        const found=await tx.query<{source_hash:string;withdrawn:boolean}>(`select d.source_hash,
          exists(select 1 from test_growth.withdrawals where request=d.request) as withdrawn
          from test_growth.drafts d join bao_jobs.work w on w.id=d.job
          where d.request=$1 and w.request_id=d.request and w.owner_id=$2 and w.source_id=$3
          and w.revision=$4 and w.kind='draft' and d.assignment=$5`,
          [job.request_id,job.owner_id,job.source_id,job.revision,assignment])
        const row=found.rows[0]
        // current() also checks existing withdrawals after the integrity check.
        if(!row||row.withdrawn)return false
        if(stamp!==null && row.source_hash===digest(stamp))return false
        await withdraw(tx,job.request_id)
        return true
      })
      if(changed && stamp!==null)throw Error('受付後に内容が変わりました。再審査まで保留です')
    },
    read:b=>readLocked(b,saved=>saved),
    async decide(b,check){
      if(b.crmTarget)throw Error('営業の許諾照合が必要です')
      return readLocked(b,check)
    },
    async reserved(e){
      // Same sealed reservation as reserve(), no lock, charge or draft read.
      const j=e.job
      if(e.prior!==null||!e.crmTarget||e.assignment!=='sales'||j.kind!=='draft'||
        e.policy.disabled!==false||e.reviewerId===j.owner_id)return false
      const {rows}=await db.query<{state:string}>(`select d.state from test_growth.drafts d
        join bao_jobs.work j on d.job=j.id and j.request_id=d.request and j.attempts=d.attempt
        join test_growth.limits p on p.policy=$8
        where d.request=$1 and d.attempt=$2 and d.binding=$3 and d.client=$4 and d.contact=$5
          and d.assignment=$6 and d.units=$7 and d.previous is null
          and d.draft_hash=$9 and d.source_hash=$10 and d.draft is null and d.assessment is null
          and d.assessment_hash is null and d.handed_at is null
          and j.owner_id=$11 and j.source_id=$12 and j.revision=$13 and j.kind='draft'
          and j.result_id is null and j.attempts between 1 and 3
          and ((d.state='reserved' and not p.stopped and j.status='running' and j.lease_until>clock_timestamp())
            or (d.state='hold' and p.stopped and j.status='review' and j.lease_until is null))
          and current_setting('transaction_isolation')='read committed'
          and not exists(select 1 from test_growth.verdicts where request=d.request)
          and not exists(select 1 from test_growth.withdrawals where request=d.request)`,
        [j.request_id,e.attempt,key(e),e.clientId,e.contactTag,e.assignment,e.policy.unitsPerCall,
          e.policy,recorded(e,e.policy.unitsPerCall,null),digest(e.stamp),j.owner_id,j.source_id,j.revision])
      return rows.length===1&&(rows[0].state==='hold'?'held':rows[0].state==='reserved')
    },
    reserve:e=>db.transaction(async tx=>{
      await lock(tx,e)
      const j=e.job
      const result=await tx.query<{id:string}>(`select id from bao_jobs.work where owner_id=$1 and kind='draft'
        and request_id=$2 and source_id=$3 and revision=$4 and status='running' and attempts=$5
        and lease_until>clock_timestamp() for update`,[j.owner_id,j.request_id,j.source_id,j.revision,e.attempt])
      if(result.rows.length!==1 || j.kind!=='draft')throw Error('処理期限と担当を確認してください')
      const previous=e.prior?.requestId??null
      if(e.prior){
        const prior=await tx.query(`select d.request from test_growth.drafts d join bao_jobs.work w on d.job=w.id
          join test_growth.verdicts v on d.request=v.request
          where d.request=$1 and d.client=$2 and d.contact=$3 and d.previous is null and d.state='received'
          and d.assessment->>'decision'='revise' and d.assessment->>'reviewerId'=$4
          and d.draft->>'assignment'=$5 and w.owner_id=$6 and w.source_id=$7 and w.revision<$8
          and w.status='done' and w.result_id=$1 and w.request_id=$1 and w.kind='draft' and w.attempts=d.attempt
          and d.assessment=v.original and v.original=$9 and d.assessment_hash=$10
          and not exists(select 1 from test_growth.withdrawals where request=d.request)`,
          [previous,e.clientId,e.contactTag,e.reviewerId,e.assignment,j.owner_id,j.source_id,j.revision,
            e.prior,digest(stableRecord(e.prior))])
        if(prior.rows.length!==1)throw Error('修正前の審査結果が異なります')
      }
      const limit=await tx.query(`select 1 from test_growth.drafts having count(*)<$1
        and coalesce(sum(units),0)+$2::integer<=$3 and count(*) filter(where state='hold')=0`,
        [e.policy.maxCalls,e.policy.unitsPerCall,e.policy.maxUnits])
      if(!limit.rows.length)throw Error('保留中の処理、回数または利用枠の上限です')
      const reserved=recorded(e,e.policy.unitsPerCall,null)
      await tx.query(`insert into test_growth.drafts(request,job,attempt,binding,client,contact,previous,state,units,draft_hash,source_hash,assignment)
        values($1,$2,$3,$4,$5,$6,$7,'reserved',$8,$9,$10,$11)`,
        [j.request_id,result.rows[0].id,e.attempt,key(e),e.clientId,e.contactTag,previous,e.policy.unitsPerCall,reserved,
          digest(e.stamp),e.assignment])
    }),
    finish:(e,draft,used)=>db.transaction(tx=>finish(tx,e,draft,used)),
    hold:e=>db.transaction(async tx=>{
      // Use the same lock order even during recovery. A policy stop must
      // never prevent us from preserving an unknown result.
      await tx.query('select singleton from test_growth.limits for update')
      // If COMMIT succeeded but the acknowledgement was lost, keep its result intact.
      const row=await tx.query<{job:string}>(`update test_growth.drafts set state='hold'
        where request=$1 and binding=$2 and attempt=$3 and state='reserved' returning job`,
        [e.job.request_id,key(e),e.attempt])
      if(row.rows.length){
        await tx.query('update test_growth.limits set stopped=true')
        await tx.query(`select bao_jobs.finish(id,attempts,'review',null) from bao_jobs.work
          where id=$1 and attempts=$2 and status='running' and lease_until>clock_timestamp()`,[row.rows[0].job,e.attempt])
      }
    }),
    async assess(b,result){
      if(b.crmTarget)throw Error('営業の許諾照合が必要です')
      const ok=await db.transaction(async tx=>{
        await lock(tx,b)
        const row=await current(tx,b)
        if(!row || row.assessment || b.reviewerId!==result.reviewerId || b.job.request_id!==result.requestId ||
           b.job.owner_id===result.reviewerId)throw Error('審査済みまたは審査担当・受付が違います')
        if(b.assignment==='sales'&&(!receiptInOrder(row)||!inOrder(row.draft,result,row.times!.read))){
          await withdraw(tx,b.job.request_id)
          return false
        }
        await storeAssessment(tx,b,result)
        return true
      })
      if(!ok)throw Error('審査時刻を照合できません。保留です')
    },
  }
}

export function isolatedJob(db:ExerciseDB,record:typeof example,model:ExerciseModel<DraftInput>,policy=pilot,
  assignment:Assignment='marketing') {
  const source:SalesSource={
    now:Date.now,archive:archiveFor(db),growth:async()=> 'allowed',
    authorizationStamp:()=>stableRecord([record,paperCup]),
    current:async()=>({record:structuredClone(record),product:structuredClone(paperCup)}),
    lookup:async r=>(await db.query<{value:DraftLease}>(`select to_jsonb(w) as value from bao_jobs.work w
      where owner_id=$1 and request_id=$2 and kind=$3`,[r.owner_id,r.request_id,r.kind])).rows[0]?.value??null,
  }
  return {flow:new SalesFlow(new AgentExercise(policy),source,model,assignment),source}
}

export async function claimDraft(db:ExerciseDB,input:LeadEvent){
  await db.query("select bao_jobs.enqueue($1,'draft',$2,$3,$4)",[sales.actorId,input.eventId,input.sourceId,input.revision])
  const result=await db.query<{request_id:string}>('select request_id from bao_jobs.claim()')
  assert.equal(result.rows[0].request_id,input.eventId)
}

export const currentEvent=()=>({...event,occurredAt:new Date(Date.now()-5000).toISOString()})
export const currentRecord=()=>({...example,evidence:{...example.evidence,acquired_on:'2020-01-01'},
  guide:{...example.guide,validUntil:new Date(Date.now()+86400000).toISOString()}})

// Internal, synthetic fixture inputs only. Keep the same queries for PGlite
// and the two independent psql processes. No environment or endpoint lookup.
export function exerciseConnection(run:(statement:string)=>Promise<string>):ExerciseDB {
  async function query<T>(sql:string,values:unknown[]=[]):Promise<{rows:T[]}>{
    const statement=sql.replace(/\$(\d+)/g,(_,index)=>{
      const value=values[Number(index)-1]
      if(value===null)return 'null'
      if(typeof value==='number'&&Number.isSafeInteger(value))return String(value)
      const text=typeof value==='string'?value:typeof value==='object'?JSON.stringify(value):null
      if(!text||/[\u0000-\u001f\\]/.test(text))throw Error('合成試験の固定値を確認してください')
      return "'"+text.replaceAll("'","''")+"'"
    })
    if(sql==='savepoint growth_permission'||sql==='rollback to savepoint growth_permission'||
       sql==='lock table only bao_evidence.entries in share mode'||
       (/^\s*(insert|update)\b/i.test(sql)&&!/\breturning\b/i.test(sql))){
      await run(statement)
      return {rows:[]}
    }
    const output=await run("with q as ("+statement+") select coalesce(jsonb_agg(q),'[]')::text as result from q")
    const rows=JSON.parse(output)
    if(!Array.isArray(rows))throw Error('試験の参照結果を確認してください')
    return {rows}
  }
  return {exec:run,query,async transaction<T>(execute:(tx:Transaction)=>Promise<T>){
    await run('begin isolation level read committed')
    try{
      const result=await execute({query})
      await run('commit')
      return result
    }catch(error){
      await run('rollback')
      throw error
    }
  }}
}

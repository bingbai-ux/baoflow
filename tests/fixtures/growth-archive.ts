// Isolated PGlite exercise only. No migration, live credentials, or queue implementation.
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import type { PGlite, Transaction } from '@electric-sql/pglite'
import { stableRecord, type Binding, type GrowthArchive, type Saved } from '../../src/lib/growth/archive'
import { canonicalId } from '../../src/lib/growth/lead'
import type { PilotPolicy } from '../../src/lib/growth/engine'

const digest=(text:string)=>createHash('sha256').update(text).digest('hex')

export async function setupArchive(db:PGlite,policy:PilotPolicy) {
  const sql=execFileSync('git',['show','e101c8297b90c0f60157662c3f9fb981ac2296c7:scripts/perf/jobs/candidate.sql'],{encoding:'utf8'})
  if(digest(sql)!=='39d6c8f22642e242a60c552f8d80a93da77378dc3d91963924af9f165db7e475')
    throw Error('共通ジョブの検証対象版が違います')
  await db.exec(sql)
  await db.exec(`create schema test_growth;
    revoke all on schema test_growth from public;
    create table test_growth.limits(singleton boolean primary key check(singleton),
      policy jsonb not null, stopped boolean not null default false);
    create table test_growth.drafts(
      request uuid primary key, job bigint unique not null references bao_jobs.work(id), attempt integer not null,
      binding text not null, client uuid not null, contact text not null,
      previous uuid unique references test_growth.drafts(request),
      state text not null check(state in ('reserved','received','hold')),
      units integer not null check(units>=0), draft jsonb, assessment jsonb, draft_hash text, assessment_hash text,
      check((draft is not null)=(state='received')), check(assessment is null or draft is not null)
    );
    create unique index first_client on test_growth.drafts(client) where previous is null;
    create unique index first_contact on test_growth.drafts(contact) where previous is null;
    revoke all on all tables in schema test_growth from public;`)
  await db.query('insert into test_growth.limits(singleton,policy) values(true,$1)',[policy])
}

function key(b:Binding){
  const j=b.job
  return digest(stableRecord([b.stamp,b.policy,b.assignment,b.reviewerId,j.kind,j.owner_id,j.request_id,j.source_id,j.revision]))
}

async function lock(tx:Transaction,b:Binding){
  if(![b.job.owner_id,b.reviewerId,b.job.source_id,b.job.request_id].every(canonicalId) ||
     b.reviewerId===b.job.owner_id)throw Error('受付と独立審査の担当を確認してください')
  const limits=await tx.query('select singleton from test_growth.limits where not stopped and policy=$1 for update',[b.policy])
  if(limits.rows.length!==1 || b.policy.disabled!==false)throw Error('実行停止中または設定版が異なります')
  const expired=await tx.query(`select 1 from test_growth.drafts d join bao_jobs.work w on d.job=w.id
    where d.state='reserved' and (w.status<>'running' or w.attempts<>d.attempt or w.lease_until<=clock_timestamp())`)
  if(expired.rows.length)throw Error('予約結果が不明です。処理を停止して確認してください')
}
async function current(tx:Transaction,b:Binding) {
  const {request_id}=b.job
  const result=await tx.query<Saved & {binding:string;state:string;valid:boolean;draft_hash:string;assessment_hash:string|null;prior_hash:string|null}>(`
    select d.binding,d.state,d.attempt,d.draft,d.assessment,p.assessment as prior,
      d.draft_hash,d.assessment_hash,p.assessment_hash as prior_hash,
      (w.attempts=d.attempt and w.result_id=d.request and w.status='done' and w.request_id=d.request) as valid
    from test_growth.drafts d left join test_growth.drafts p on d.previous=p.request
    join bao_jobs.work w on d.job=w.id where d.request=$1`,[request_id])
  const row=result.rows[0]
  if(!row)return null
  if(row.binding!==key(b) || row.state!=='received' || !row.valid ||
     row.draft_hash!==digest(stableRecord(row.draft)) ||
     row.assessment_hash!==(row.assessment?digest(stableRecord(row.assessment)):null) ||
     row.prior_hash!==(row.prior?digest(stableRecord(row.prior)):null))
    throw Error('結果不明・停止中または異なる受付です。再実行せず照合してください')
  return {attempt:row.attempt,draft:row.draft,assessment:row.assessment,prior:row.prior}
}

export function archiveFor(db:PGlite):GrowthArchive {
  return {
    read:b=>db.transaction(async tx=>{
      await lock(tx,b)
      return current(tx,b)
    }),
    reserve:e=>db.transaction(async tx=>{
      await lock(tx,e)
      const j=e.job
      const result=await tx.query<{id:string}>(`select id from bao_jobs.work where owner_id=$1 and kind='draft'
        and request_id=$2 and source_id=$3 and revision=$4 and status='running' and attempts=$5
        and lease_until>clock_timestamp() for update`,[j.owner_id,j.request_id,j.source_id,j.revision,e.attempt])
      if(result.rows.length!==1 || j.kind!=='draft')throw Error('処理期限と担当を確認してください')
      if(e.previous!==null){
        const prior=await tx.query(`select d.request from test_growth.drafts d join bao_jobs.work w on d.job=w.id
          where d.request=$1 and d.client=$2 and d.contact=$3 and d.previous is null and d.state='received'
          and d.assessment->>'decision'='revise' and d.assessment->>'reviewerId'=$4
          and d.draft->>'assignment'=$5 and w.owner_id=$6 and w.source_id=$7 and w.revision<$8
          and w.status='done' and w.result_id=$1`,
          [e.previous,e.clientId,e.contactTag,e.reviewerId,e.assignment,j.owner_id,j.source_id,j.revision])
        if(prior.rows.length!==1)throw Error('修正前の審査結果が異なります')
      }
      const limit=await tx.query(`select 1 from test_growth.drafts having count(*)<$1
        and coalesce(sum(units),0)+$2::integer<=$3 and count(*) filter(where state='hold')=0`,
        [e.policy.maxCalls,e.policy.unitsPerCall,e.policy.maxUnits])
      if(!limit.rows.length)throw Error('保留中の処理、回数または利用枠の上限です')
      await tx.query(`insert into test_growth.drafts(request,job,attempt,binding,client,contact,previous,state,units)
        values($1,$2,$3,$4,$5,$6,$7,'reserved',$8)`,
        [j.request_id,result.rows[0].id,e.attempt,key(e),e.clientId,e.contactTag,e.previous,e.policy.unitsPerCall])
    }),
    finish:(e,draft,used)=>db.transaction(async tx=>{
      await lock(tx,e)
      const saved=await tx.query<{job:string}>(`update test_growth.drafts set units=$1,draft=$2,state='received',draft_hash=$6
        where request=$3 and binding=$4 and state='reserved' and attempt=$5 and units>=$1 returning job`,
        [used,draft,e.job.request_id,key(e),e.attempt,digest(stableRecord(draft))])
      if(saved.rows.length!==1||draft.requestId!==e.job.request_id||draft.writerId!==e.job.owner_id ||
         draft.revision!==e.job.revision||draft.assignment!==e.assignment)
        throw Error('処理量と受付が照合できません')
      await tx.query("select bao_jobs.finish($1,$2,'done',$3)",[saved.rows[0].job,e.attempt,draft.requestId])
    }),
    hold:e=>db.transaction(async tx=>{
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
    assess:(b,result)=>db.transaction(async tx=>{
      await lock(tx,b)
      const row=await current(tx,b)
      if(!row || row.assessment || b.reviewerId!==result.reviewerId || b.job.request_id!==result.requestId ||
         b.job.owner_id===result.reviewerId)throw Error('審査済みまたは審査担当・受付が違います')
      await tx.query('update test_growth.drafts set assessment=$1,assessment_hash=$3 where request=$2',
        [result,result.requestId,digest(stableRecord(result))])
    }),
  }
}

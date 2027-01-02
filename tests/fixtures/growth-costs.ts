// Disposable test databases only. No proposal, balancing entry, spend or allocation is saved.
import assert from 'node:assert/strict'
import { readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PGlite } from '@electric-sql/pglite'
import { dateInJapan } from '../../src/lib/leads/lead'
import { jobFor } from '../../src/lib/growth/sales'
import { stableRecord } from '../../src/lib/growth/archive'
import { adviseCurrentGrowth, type CampaignCosts, type Conditions } from '../../src/lib/growth/director'
import { accepted, conditions, datedOutcome, director, event, mockPlanner, pilot, reviewer } from './growth'
import { archiveFor, claimDraft, currentRecord, isolatedJob, setupArchive } from './growth-archive'
import { sales } from './standard-cup'

// Same shared cap and synthetic control as the two-connection rehearsal.
export const limits={...pilot,maxUnits:5}
export const funds:Conditions={...conditions,paidMediaJpy:620,
  comparison:{evidence:'合成の対照',baselineGrossJpy:100,trialGrossJpy:700}}
export function sample(anchor:number){
  const midnight=Date.parse(dateInJapan(new Date(anchor))+'T00:00:00+09:00')+86400000
  const day=dateInJapan(new Date(midnight)),expires=midnight+3600000
  const started={...event,occurredAt:new Date(anchor-5000).toISOString()}
  const record=currentRecord()
  record.guide.validUntil=new Date(expires).toISOString()
  return {started,record,day,at:midnight,expires,job:jobFor(started,sales)}
}
type Evidence={revision:number;terms:Conditions}
type ExerciseDB=Parameters<typeof isolatedJob>[0]
export function costStore(db:Pick<ExerciseDB,'query'>,{job,day}:Trial){
  if(!job?.owner_id || !job.request_id || !day)throw Error('費用原本の日付と担当・受付を確認してください')
  const key=[job.request_id,job,day,conditions.directorId,conditions.agreementId]
  const match="request=$1 and job=$2 and checked_on=$3 and terms->>'directorId'=$4 and terms->>'agreementId'=$5"
  return {
    async read(){
      const {rows}=await db.query<Evidence>('select revision,terms from test_growth.costs where '+match,key)
      if(rows.length!==1)throw Error('日付・担当・受付に合う費用原本がありません')
      return rows[0]
    },
    async replace(prior:Evidence,budget:0|600){
      const {rows}=await db.query<Evidence>(`update test_growth.costs set revision=revision+1,
        terms=jsonb_set(terms,'{availableBudgetJpy}',to_jsonb($8::int))
        where ${match} and revision=$6 and terms=$7 returning revision,terms`,
      [...key,prior.revision,prior.terms,budget])
      if(rows.length!==1)throw Error('費用原本の改訂が必要です')
      return rows[0]
    },
  }
}

type Trial=ReturnType<typeof sample>
export function reopen(db:ExerciseDB,trial:Trial){
  const worker=isolatedJob(db,trial.record,{...mockPlanner,async generate(){
    throw Error('保存済みの原稿を再作成できません')
  }},limits)
  worker.source.now=()=>trial.at
  return worker
}

// The synchronous CampaignCosts reader has no cross-process notification.
// On the final archive read, check the stored revision before returning to SalesFlow.
export async function propose(db:ExerciseDB,trial:Trial,expected:number,
  afterCommit?:(worker:ReturnType<typeof reopen>)=>Promise<void>){
  const worker=reopen(db,trial),{flow,source}=worker
  await flow.prepare(trial.started,sales)
  const store=costStore(db,trial)
  let current=await store.read()
  if(current.revision!==expected || trial.day!==dateInJapan(new Date(source.now())) ||
    stableRecord(trial.job)!==stableRecord(jobFor(trial.started,sales)))
    throw Error('費用原本の日付と改訂番号を確認してください')
  const input=current,valid=new AbortController()
  let reads=0
  const costs:CampaignCosts={
    revision:()=>current.revision,
    read(){
      assert.equal(++reads,1)
      return {revision:input.revision,conditions:input.terms,invalidated:valid.signal,
        facts:datedOutcome(trial.day,'original')}
    },
  }
  const archive=source.archive!
  const {decide,read}=archive
  archive.decide=async(binding,check)=>{
    const result=await decide(binding,check)
    if(reads)await afterCommit?.(worker)
    return result
  }
  let confirmed=false
  const finalRead=archiveFor({
    query:(sql,params)=>db.query(sql,params),exec:sql=>db.exec(sql),
    transaction:run=>db.transaction(async tx=>{
      const saved=await run(tx)
      current=await costStore(tx,trial).read()
      if(stableRecord(current)!==stableRecord(input))valid.abort()
      confirmed=true
      return saved
    }),
  })
  archive.read=binding=>reads?finalRead.read(binding):read(binding)
  const result=await adviseCurrentGrowth(director,flow,sales,trial.started.eventId,costs)
  assert.ok(confirmed && !valid.signal.aborted)
  return result
}

export async function seedCosts(db:PGlite,anchor:number) {
  const trial=sample(anchor)
  const {started,record}=trial
  await setupArchive(db,limits)
  await claimDraft(db,started)
  const {flow,source}=isolatedJob(db,record,mockPlanner,limits)
  source.now=()=>anchor
  await flow.prepare(started,sales)
  await flow.review(reviewer,started.eventId,accepted)
  await installCosts(db,trial)
}

export async function installCosts(db:ExerciseDB,{started,job,day}:Trial){
  await db.exec(`create table test_growth.costs(
    request uuid primary key references test_growth.verdicts(request),
    job jsonb not null, checked_on date not null, revision integer not null check(revision>0), terms jsonb not null)`)
  await db.query('insert into test_growth.costs values ($1,$2,$3,1,$4)',[started.eventId,job,day,funds])
}

// Only the isolated test starts a writer. It passes a fresh, empty temporary directory.
if(process.argv[1]===fileURLToPath(import.meta.url)){
  const dir=resolve(process.argv[2]),anchor=Number(process.argv[3])
  assert.equal(dirname(dir),resolve(tmpdir()))
  assert.match(basename(dir),/^bao-growth-costs-[A-Za-z0-9]{6}$/)
  assert.ok(Number.isSafeInteger(anchor))
  void readdir(dir).then(async entries=>{
    assert.deepEqual(entries,[])
    const db=new PGlite(join(dir,'isolated'))
    try{await seedCosts(db,anchor)}finally{await db.close()}
  }).catch(()=>{console.error('費用原本の初期保存を確認してください');process.exitCode=1})
}

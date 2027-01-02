// One already authenticated, exclusively leased PostgreSQL connection.
// The driver must acknowledge the actual command (including COMMIT vs
// ROLLBACK), never reconnect within a lease, and destroy it on discard.
// No connection string, identity switch, or automatic retry belongs here.
import { stableRecord } from './archive'
import { databaseTime } from './clock'
import { requireActive } from './job-store'
import type { Database, Transaction } from './crm-save'

export type CreativeSession=Transaction & {
  exec(command:'begin isolation level read committed'|'commit'|'rollback'):Promise<void>
  discard():void
}
// Only source coordinates leave the readers. No copy, contact, expense
// amount, or authority to appoint someone travels with a commit request.
type CampaignKey=Readonly<{campaignId:string;campaignRevision:number}>
type RecordKey=CampaignKey & Readonly<
  | {kind:'assignment';dealId:string;requestId:string;salesRequestId:string;revision:number}
  | {kind:'rights';permitId:string;permitRevision:number;validUntil:string}
  | {kind:'quota';requestId:string;reservationId:string;revision:number;termsRevision:number;
    expenseId:string|null;expenseRevision:number|null;validUntil:number;initialFor?:string}
  | {kind:'recovery';dealId:string;requestId:string;rootId:string;jobId:string;revision:number;attempt:number;
    operatorId:string;writerId:string;appointmentId:string;appointmentRevision:number;
    action:'lookup'|'recover';validUntil:string|null;stopped:boolean}
>
// Supplied by the existing record owners. Verify the pins already acquired
// by their readers on THIS transaction, including withdrawal order and term.
// They must survive until the database decides, even on connection loss.
// No external I/O, new authority or process-local substitute for DB locks.
// confirmed() reads the owner's latched result after the driver ACK. A
// missing or uncertain result must never be treated as a successful write.
export type RetainCreativeSources=(tx:Transaction,records:readonly RecordKey[])=>Promise<Readonly<{
  transaction:Transaction;records:readonly RecordKey[];invalidated:AbortSignal
  confirmed():boolean|null
}>|null>

type ClaimGuard=Readonly<{invalidated:AbortSignal;beforeCommit():void;confirmed():boolean}>
type Pins={records:Map<RecordKey['kind']|'initialQuota',RecordKey>;signals:Set<AbortSignal>;claim?:ClaimGuard;rehearsal?:string}
const pending=new WeakMap<object,Pins>()
export function trackCreativeSource(tx:object,key:RecordKey,...signals:AbortSignal[]){
  const pins=pending.get(tx)
  // Nontransactional preview reads and low-level stores do not own COMMIT.
  if(!pins)return
  requireActive(...signals)
  // The initial receipt is a second pin for a correction, never a
  // replacement for the current job's reservation.
  const slot=key.kind==='quota'&&key.initialFor!==undefined?'initialQuota':key.kind
  const prior=pins.records.get(slot)
  if(prior&&stableRecord(prior)!==stableRecord(key))throw Error('制作の原受付が変わりました')
  pins.records.set(slot,structuredClone(key))
  signals.forEach(signal=>pins.signals.add(signal))
}

// Transaction-scoped callbacks only. The independent owner, never this
// process-local collection, holds the retirement and appointment records.
export function retainCreativeClaim(tx:Transaction,key:Readonly<{dealId:string;sourceId:string;
  campaignRevision:number;requestId:string;revision:number}>,guard:ClaimGuard){
  const pins=pending.get(tx)
  const assignment=pins?.records.get('assignment')
  if(!pins||pins.claim||!finalChecks.has(tx)||assignment?.kind!=='assignment'||
    assignment.dealId!==key.dealId||assignment.campaignId!==key.sourceId||
    assignment.campaignRevision!==key.campaignRevision||assignment.requestId!==key.requestId||
    assignment.revision!==key.revision)return false
  requireActive(guard.invalidated)
  pins.claim=guard
  pins.signals.add(guard.invalidated)
  checkCreativeCommit(tx,()=>guard.beforeCommit())
  return true
}

// Only the isolated claim_draft path may record a successful synthetic
// acquisition. An environment flag alone never identifies a reservation.
export function recordRehearsalClaim(tx:Transaction,requestId:string){
  const pins=pending.get(tx)
  if(!pins)return
  const assignment=pins.records.get('assignment')
  if(process.env.BAO_TEST_STACK!=='isolated'||pins.claim||pins.rehearsal!==undefined||
    assignment?.kind!=='assignment'||assignment.requestId!==requestId)
    throw Error('制作の試験受付を再確認してください')
  pins.rehearsal=requestId
}

async function retainSources(tx:Transaction,pins:Pins,retain:RetainCreativeSources){
  const quota=pins.records.get('quota')
  if(pins.claim&&(!pins.records.has('rights')||quota?.kind!=='quota'||quota.expenseId!==null))
    throw Error('制作の取得には許諾と未使用の予約が必要です')
  const records=[...pins.records.values()]
  const root=pins.records.get('recovery')??pins.records.get('assignment')
  const first=pins.records.get('initialQuota')
  // Acquisition retains the settled first charge alongside the unused
  // correction reservation. Settlement and review require two expenses.
  const reserving=quota?.kind==='quota'&&quota.expenseId===null&&quota.expenseRevision===null&&
    pins.records.has('rights')&&(!!pins.claim||pins.rehearsal===quota.requestId)
  if(first&&(first.kind!=='quota'||quota?.kind!=='quota'||first.initialFor!==quota.requestId||
    first.requestId===quota.requestId||first.reservationId===quota.reservationId||
    first.termsRevision!==quota.termsRevision||first.validUntil!==quota.validUntil||
    !first.expenseId||(!reserving&&!quota.expenseId)||first.expenseId===quota.expenseId))
    throw Error('初稿と改稿の費用記録を照合してください')
  if(!root||root.kind==='recovery'&&records.length!==1||records.some(r=>
    r.campaignId!==root.campaignId||r.campaignRevision!==root.campaignRevision||
    r.kind==='quota'&&(root.kind!=='assignment'||(r.initialFor??r.requestId)!==root.requestId)))
    throw Error('制作の原受付と担当を確認してください')
  const expected=stableRecord(records)
  const held=await retain(tx,structuredClone(records))
  if(!held||typeof held.confirmed!=='function')throw Error('制作の確定条件を保持できません')
  const {invalidated,confirmed}=held
  function current(){
    requireActive(invalidated,...pins.signals)
    if(!held||held.transaction!==tx||held.invalidated!==invalidated||held.confirmed!==confirmed||
      stableRecord(held.records)!==expected)
      throw Error('制作の原受付と確定条件を再照会してください')
  }
  return (committed:boolean)=>{
    current()
    if(!committed)return
    if(held.confirmed()!==true||pins.claim&&pins.claim.confirmed()!==true)
      throw Error('制作の原受付と確定条件を再照会してください')
    // The acknowledgement itself may observe a withdrawal or transfer.
    current()
  }
}

type Check=(at:number)=>void
const finalChecks=new WeakMap<Transaction,Set<Check>>()
const busy=new WeakSet<CreativeSession>()
const retired=new WeakSet<CreativeSession>()

// Other low-level stores own their own transaction boundary. This adapter
// accepts no operation without a registered check on its exact transaction.
export function checkCreativeCommit(tx:Transaction,verify:Check){
  finalChecks.get(tx)?.add(verify)
}

export class CreativeCommitUnconfirmed extends Error {
  readonly next='lookup'
  constructor(){super('原受付の確定結果を照会してください')}
}

export function creativeWriter(session:CreativeSession,retain:RetainCreativeSources):Database & Transaction{
  if(typeof window!=='undefined'||typeof session.discard!=='function'||typeof session.exec!=='function'||
    typeof session.query!=='function'||typeof retain!=='function')throw Error('制作の専用接続が必要です')
  const db:Transaction={query:session.query.bind(session)}
  function enter(){
    if(busy.has(session)||retired.has(session))throw Error('制作の接続を確認してください')
    busy.add(session)
  }
  function discard(){
    retired.add(session)
    session.discard()
  }
  return {
    async query<T>(sql:string,args?:unknown[]){
      enter()
      try{return await db.query<T>(sql,args)}
      finally{busy.delete(session)}
    },
    async transaction<T>(run:(tx:Transaction)=>Promise<T>){
      enter()
      const checks=new Set<Check>()
      const pins:Pins={records:new Map(),signals:new Set()}
      let open=false,submitted=false
      const tx:Transaction={
        async query<R>(sql:string,args?:unknown[]){
          if(!finalChecks.has(tx))throw Error('制作の取引は終了しました')
          return db.query<R>(sql,args)
        },
      }
      try{
        await session.exec('begin isolation level read committed')
        open=true
        finalChecks.set(tx,checks)
        pending.set(tx,pins)
        const result=await run(tx)
        pending.delete(tx)
        if(!checks.size)throw Error('制作の確定条件がありません')
        const retained=await retainSources(tx,pins,retain)
        finalChecks.delete(tx)
        // CRM rows and the independent assignment owner must continue
        // holding their locks through the server decision. The signals
        // below cover withdrawal up to dispatch, not after submission.
        const at=await databaseTime(db)
        for(const verify of checks)verify(at)
        retained(false)
        submitted=true
        await session.exec('commit')
        retained(true)
        return result
      }catch(error){
        pending.delete(tx)
        finalChecks.delete(tx)
        if(submitted){
          try{discard()}catch{throw new CreativeCommitUnconfirmed()}
          throw new CreativeCommitUnconfirmed()
        }
        if(!open)discard()
        else{
          try{await session.exec('rollback')}
          catch{discard()}
        }
        throw error
      }finally{
        checks.clear()
        busy.delete(session)
      }
    },
  }
}

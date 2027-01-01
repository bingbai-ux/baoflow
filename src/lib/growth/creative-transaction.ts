// One already authenticated, exclusively leased PostgreSQL connection.
// The driver must acknowledge the actual command (including COMMIT vs
// ROLLBACK), never reconnect within a lease, and destroy it on discard.
// No connection string, identity switch, or automatic retry belongs here.
import { databaseTime } from './clock'
import type { Database, Transaction } from './crm-save'

export type CreativeSession=Transaction & {
  exec(command:'begin isolation level read committed'|'commit'|'rollback'):Promise<void>
  discard():void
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

export function creativeWriter(session:CreativeSession):Database & Transaction{
  if(typeof window!=='undefined'||typeof session.discard!=='function'||typeof session.exec!=='function'||
    typeof session.query!=='function')throw Error('制作の専用接続が必要です')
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
        const result=await run(tx)
        finalChecks.delete(tx)
        if(!checks.size)throw Error('制作の確定条件がありません')
        // CRM rows and the independent assignment owner must continue
        // holding their locks through the server decision. The signals
        // below cover withdrawal up to dispatch, not after submission.
        const at=await databaseTime(db)
        for(const verify of checks)verify(at)
        submitted=true
        await session.exec('commit')
        return result
      }catch(error){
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

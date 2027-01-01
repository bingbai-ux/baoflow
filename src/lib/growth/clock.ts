import { validTime } from './archive'

type ClockReader={query<T>(sql:string,args:[]):Promise<{rows:T[]}>}

// Read the same PostgreSQL clock used by #11 and the archive. Never derive
// a timestamp by adding an offset to the worker's clock or mutating history.
export async function databaseTime(db:ClockReader){
  const {rows}=await db.query<{at:number}>(
    'select floor(extract(epoch from clock_timestamp())*1000)::double precision as at',[])
  if(rows.length!==1||!validTime(rows[0].at))throw Error('保存時刻を取得できません')
  return rows[0].at
}

export function salesClock(db:ClockReader){
  let observed:number|undefined
  let current=false
  const observe=(at:number)=>{
    current=false
    if(!validTime(at)||(observed!==undefined && at<observed))throw Error('保存時刻が不明または逆行しています')
    observed=at
    current=true
  }
  return {
    now(){
      if(!current||observed===undefined)throw Error('営業の基準時刻が未確認です')
      return observed
    },
    clock:{observe,async read(){current=false;observe(await databaseTime(db))}},
  }
}

// In-process counters only. The collector never receives the request, a URL,
// headers, an error object, credentials, a user ID, form values or response data.
// Each middleware/renderer reports its own observations, not a global SLA.
type Source='identity'|'profile'|'data'
type Outcome=number|'aborted'|'busy'|'network'

function windowTotals(){
  return {
    requests:0, slow:0, queued:0, busy:0, throttled:0, server:0, network:0, denied:0, aborted:0,
    maxQueueMs:0, maxHeadersMs:0, missedReports:0,
  }
}
function interval(){
  return {identity:windowTotals(),profile:windowTotals(),data:windowTotals()}
}
export type ReadReport={event:'bao.read.health';windowMs:number;counts:ReturnType<typeof interval>}

export function createReadHealth(emit:(event:ReadReport)=>void,now=()=>performance.now()){
  let start=now(), nextWarning=start, affected=false, counts=interval()
  return (source:Source,wait:number,headers:number,outcome:Outcome)=>{
    const row=counts[source]
    row.requests++
    if(outcome==='aborted'){row.aborted++}
    else {
      row.maxQueueMs=Math.max(row.maxQueueMs,Math.round(wait))
      row.maxHeadersMs=Math.max(row.maxHeadersMs,Math.round(headers))
      if(wait>=500)row.queued++
      if(wait+headers>=1000)row.slow++
      if(outcome==='busy')row.busy++
      else if(outcome==='network')row.network++
      else if(outcome===429)row.throttled++
      else if(outcome>=500)row.server++
      else if(outcome===401||outcome===403)row.denied++
      if(row.slow||row.queued||row.busy||row.throttled||row.server||row.network)affected=true
    }
    const end=now()
    // One immediate alert, then at most one per minute on a subsequent read.
    // Do not create a timer to keep an otherwise idle process alive.
    if(affected && end>=nextWarning){
      nextWarning=end+60_000
      try{emit({event:'bao.read.health',windowMs:Math.round(end-start),counts})}
      catch{
        // A logging failure must not replay a request or mask an authorization
        // error. Keep the unreported counts for the next reporting interval.
        row.missedReports++
        return
      }
      start=end
      counts=interval()
      affected=false
    } else if(!affected && end-start>=60_000) {
      start=end
      counts=interval()
    }
  }
}

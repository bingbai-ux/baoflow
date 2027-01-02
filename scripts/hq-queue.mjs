// Durations for one completed page. No requests, identifiers or clock reads.
export function queueIntervals(total,reads){
  if(!Number.isFinite(total)||total<=0||!Array.isArray(reads)||!reads.length)return null
  const edges=[]
  let readCount=0,handoffCount=0
  for(const row of reads){
    if(!Array.isArray(row)||row.length!==6)return null
    const [lane,begin,grant,dispatch,finish,outcome]=row
    if(outcome!=='ok'||![begin,grant,dispatch,finish].every(Number.isFinite)||
       begin<0||begin>grant||grant>dispatch||dispatch>finish||finish>total)return null
    if(lane==='read')readCount++
    else if(lane==='handoff')handoffCount++
    else return null
    // Deltas in the counts waiting for a permit, resuming and in flight.
    edges.push([begin,1,0,0],[grant,-1,1,0],[dispatch,0,-1,1],[finish,0,0,-1])
  }

  let last=0,pending=0,resuming=0,running=0
  let wait=0,work=0,both=0,other=0,queued=0,resume=0
  for(const [at,q,r,w] of edges.sort((a,b)=>a[0]-b[0])){
    const elapsed=at-last
    // queued and resume can overlap each other across concurrent reads.
    if(pending)queued+=elapsed
    if(resuming)resume+=elapsed
    if(pending||resuming){
      if(running)both+=elapsed
      else wait+=elapsed
    }else if(running)work+=elapsed
    else other+=elapsed
    pending+=q
    resuming+=r
    running+=w
    last=at
  }
  other+=total-last
  return {wait,work,both,other,queued,resume,readCount,handoffCount}
}

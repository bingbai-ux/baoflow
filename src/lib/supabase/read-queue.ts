// Per-runtime FIFO. A waiting entry only resolves a permit. It never owns
// a database client, token, request or result to hand to another caller.
export function createReadQueue(parallel:number, maxWaiting:number, waitMs:number, busy:()=>Error){
  if (![parallel,maxWaiting,waitMs].every(Number.isSafeInteger) || parallel < 1 || maxWaiting < 0 || waitMs < 1) {
    throw new RangeError('Invalid read limits')
  }
  let active=0
  const waiting=new Set<() => boolean>()

  function release(){
    for(const wake of waiting){
      waiting.delete(wake)
      if(wake())return
    }
    active--
  }

  function acquire(signal?:AbortSignal|null) {
    if(signal?.aborted)throw signal.reason
    if(active<parallel){
      active++
      return
    }
    if(waiting.size>=maxWaiting)throw busy()
    const end=performance.now()+waitMs
    return new Promise<void>((resolve,reject)=>{
      const timeout=setTimeout(()=>remove(busy()),waitMs)
      const abort=()=>remove(signal?.reason)
      function cleanup(){
        clearTimeout(timeout)
        signal?.removeEventListener('abort',abort)
      }
      function remove(reason:unknown){
        if(!waiting.delete(wake))return
        cleanup()
        reject(reason)
      }
      function wake(){
        cleanup()
        if(signal?.aborted || performance.now()>=end){
          reject(signal?.aborted ? signal.reason : busy())
          return false
        }
        resolve()
        return true
      }
      waiting.add(wake)
      signal?.addEventListener('abort',abort,{once:true})
    })
  }

  return async function read<T>(request:()=>PromiseLike<T>,signal?:AbortSignal|null):Promise<T>{
    const ready=acquire(signal)
    if(ready)await ready
    try {
      if(signal?.aborted)throw signal.reason
      return await request()
    } finally {
      release()
    }
  }
}

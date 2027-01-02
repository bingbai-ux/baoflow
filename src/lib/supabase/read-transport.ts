import {createReadHealth} from './read-health'
import {createReadQueue,readConcurrency} from './read-queue'

// PostgREST uses POST for calls to SQL functions, including these reads.
// Classify only the reviewed read paths. Never replay an HTTP request or
// queue a session refresh, a storage transfer or a business update here.
const reads=new Set([
  // phase1_customer_dates and phase1_handoff_summaries already have an
  // independent readHandoffPage limit and timeout. Do not queue them twice.
  'phase1_followup_review','phase1_page_actor','phase1_customer_workspace','phase1_customer_documents','portal_factory_rfqs',
  'phase1_shared_finance','phase1_factory_work','phase1_shipping_queue','my_shipment_orders','phase1_warehouse_directory',
])

export function createReadTransport(limit:ReturnType<typeof createReadQueue>,send:typeof fetch,observe?:ReturnType<typeof createReadHealth>):typeof fetch {
  return function request(input,init){
    const message=typeof input==='object' && 'url' in input ? input : null
    const path=new URL(message?.url ?? String(input)).pathname
    const method=(init?.method ?? message?.method ?? 'GET').toUpperCase()
    const get=(method==='GET'||method==='HEAD') && (path==='/auth/v1/user'||path.startsWith('/rest/v1/'))
    const rpc=method==='POST' && path.startsWith('/rest/v1/rpc/') && reads.has(path.slice('/rest/v1/rpc/'.length))
    if(!get&&!rpc)return send(input,init)
    const signal=init?.signal ?? message?.signal
    if(!observe)return limit(()=>send(input,init),signal)
    const source=path==='/auth/v1/user'?'identity':path==='/rest/v1/profiles'?'profile':'data'
    const start=performance.now()
    let dispatched:number|undefined
    const mark=(outcome:number|'aborted'|'busy'|'network')=>{
      const end=performance.now(), sent=dispatched??end
      observe(source,sent-start,end-sent,outcome)
    }
    return limit(()=>{
      dispatched=performance.now()
      return send(input,init)
    },signal).then(response=>{
      mark(response.status)
      return response
    },error=>{
      mark(signal?.aborted?'aborted':dispatched===undefined?'busy':'network')
      throw error
    })
  }
}

// The middleware and page server can run in separate runtimes. Each has its
// own budget. Fetch is resolved on use so that Next's request context and
// the caller's AbortSignal always belong to the current request.
const permits=createReadQueue(readConcurrency,1100,15000,()=>new Error('読み込みが集中しています。少し待ってからもう一度お試しください。'))
const health=createReadHealth(summary=>console.warn(JSON.stringify(summary)))
export const serverReadFetch=createReadTransport(permits,(input,init)=>fetch(input,init),health)

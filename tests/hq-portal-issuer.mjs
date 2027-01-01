// Test-only projection. The customer never supplies signed records or a
// connection. The isolated server can only reopen a prepared synthetic case.
import {lstatSync,realpathSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {basename,dirname,join} from 'node:path'
import {createConnection} from 'node:net'
import {createInterface} from 'node:readline'
import {createPortalOwnerSource,portalBuyerSql,portalOrderSql} from '../src/lib/commerce/portal-originals.ts'
import {stableStamp} from '../src/lib/commerce/checkout.ts'
import {caseTransaction,caseId} from './fixtures/commerce-db.ts'

const same=(a,b)=>stableStamp([a])===stableStamp([b])
function requireCase(ok){
  if(!ok)throw Error('No active isolated checkout')
}
export function issuerPath(){
  const root=realpathSync(process.cwd())
  const run=process.env.BAO_TEST_PROJECT
  requireCase(process.env.BAO_TEST_STACK==='isolated' && process.env.BAO_TEST_BUILT==='1' &&
    process.env.BAO_TEST_REVIEW==='fixture' && /^bao-check-[a-f0-9]{12}$/.test(run) &&
    process.env.NEXT_PUBLIC_APP_URL==='http://127.0.0.1:3200' &&
    process.env.NEXT_PUBLIC_SUPABASE_URL==='http://127.0.0.1:56081' &&
    dirname(root)===realpathSync(tmpdir()) && basename(root).startsWith('bao-hq-review-'))
  const folder=realpathSync(tmpdir())
  requireCase((lstatSync(folder).mode & 0o077)===0)
  return join(folder,run)
}

// The existing exercise_review is the only store for the draft and issuance.
// No production connector, application route or Supabase schema is installed.
export function exerciseIssuer(store){
  return {async transact(owner,id,run){
    const db=await store.open()
    try{
      return await db.transaction(async sql=>{
        const current=async()=>{
          const {rows}=await sql.query('select observed,authority from exercise_inspection where id=$1 and active for update',[id])
          return rows.length===1?rows[0]:null
        }
        const claim=await current()
        requireCase(claim && claim.observed.sourceId===id && same(claim.observed.owner,owner))
        const {records,signed,shop,basis}=await store.evidence(sql,claim,owner)
        const {d,a,o,q,v,f}=records
        requireCase(same(owner,shop.scope) && d.id===id && owner.clientId===d.client_id &&
          claim.observed.orderId===f.id && claim.authority.proofId===signed.line.design.id)
        const join=caseTransaction({transaction:operation=>operation(sql)},
          {scope:owner,catalog:()=>[shop],factoryNow:()=>Date.now(),issueWithDraft:true})
        return join(async tx=>{
          const result=await run({...tx,source:'record',records:{deal:d,agreement:a,offer:o,quote:q,variant:v,purchase:f},
            lockDelivery:async()=>(await current())?.observed??null,
            basis:async(scope,key)=>same(scope,owner)&&key===id?basis:null,
            agreedLine:async(scope,ref)=>same(scope,owner)&&same(ref,signed.ref)?signed:null,
            offer:async(scope,key)=>same(scope,owner)&&key.sku===shop.offer.product.sku&&
              key.specRevision===shop.offer.product.specRevision?shop.offer:null,
            async readIssued(scope,key){
              if(!same(scope,owner)||key!==id)return null
              const {rows}=await sql.query('select request_id,issued from exercise_review for update')
              if(rows.some(r=>!r.issued||r.request_id!==r.issued.requestId||r.issued.actorId!==owner.actorId||
                r.issued.clientId!==owner.clientId||r.issued.sourceId!==id))return null
              return {count:rows.length,rows:rows.map(r=>r.issued)}
            },
            async save(draft,issued){
              requireCase(draft.dealId===caseId && draft.actorId===owner.actorId && issued.requestId===draft.requestId &&
                issued.sourceId===id && issued.status==='accepted')
              await tx.save(draft,issued)
              if(store.onSave)await store.onSave(sql,id)
            },
            async cancelIssued(expected){
              const {rows}=await sql.query('update exercise_review set issued=$1 where request_id=$2 and issued=$3 returning request_id',
                [{...expected,status:'cancelled'},expected.requestId,expected])
              return rows.length===1
            },
          })
          if(store.check)await store.check()
          return result
        })
      })
    }finally{if(store.close)await store.close(db)}
  }}
}

// Only the disposable checkout patch imports this transport. The isolated
// browser server may send fixed operations to its test process over a private
// local socket. It never accepts a database address, query or credentials.
const statement='select bao_spec.purchase_confirmation($1,$2,$3,$4,$5,$6) as confirmation'
// Never use a publication from another SQL connection. Read the four
// complete sets through #18's normal source, not a pre-computed cart.
const connections=new WeakMap()
/** @type {import('../src/lib/commerce/portal-originals.ts').PortalPublications} */
export const checkoutPublications={
  async ownerDb(owner,run,validate){
    const channel=createConnection(issuerPath())
    const stop=new AbortController()
    channel.on('error',()=>stop.abort())
    channel.on('close',()=>stop.abort())
    channel.setTimeout(14000,()=>channel.destroy())
    const input=createInterface({input:channel})
    const lines=input[Symbol.asyncIterator]()
    async function call(method,values){
      requireCase(!stop.signal.aborted)
      channel.write(JSON.stringify([method,values])+'\n')
      const line=await lines.next()
      requireCase(!line.done)
      const response=JSON.parse(line.value)
      requireCase(response.ok===true)
      return response.value
    }
    try{
      const origin=await call('begin',owner)
      requireCase(origin.actorId===owner.actorId&&origin.clientId===owner.clientId)
      /** @type {Parameters<typeof run>[0]} */
      const connection={
        async query(sql,values){
          if(sql===portalOrderSql||sql===portalBuyerSql){
            requireCase(same(values,[origin.sourceId,origin.clientId,origin.actorId]))
            return {rows:[await call(sql===portalBuyerSql?'buyer':'order',null)]}
          }
          requireCase(sql===statement)
          return {rows:[{confirmation:await call('pair',values)}]}
        },
      }
      connections.set(connection,{sourceId:origin.sourceId,call,invalidated:stop.signal})
      let result
      try{
        result=await run(connection)
        validate()
      }catch(error){
        // A known refusal is rolled back. Never retry or cancel a commit
        // whose reply was lost: only a fresh receipt lookup may follow.
        if(!stop.signal.aborted)await call('rollback',null)
        throw error
      }finally{connections.delete(connection)}
      await call('commit',null)
      return result
    }finally{
      // Server-side close without an explicit commit always rolls back.
      input.close()
      channel.destroy()
    }
  },
  async current(sql,kind,sourceId){
    const bound=connections.get(sql)
    requireCase(bound&&sourceId===bound.sourceId&&['destination','adoption','pricing','reuse'].includes(kind))
    const page=await bound.call(kind,null)
    return {complete:page.complete,rows:page.rows,invalidated:bound.invalidated}
  },
  now:()=>Date.now(),
}
export const checkoutSource=createPortalOwnerSource(checkoutPublications)

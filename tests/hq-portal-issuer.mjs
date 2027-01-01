// Test-only projection. The customer never supplies signed records or a
// connection. The isolated server can only reopen a prepared synthetic case.
import {lstatSync,mkdirSync,realpathSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {basename,dirname,join} from 'node:path'
import {stableStamp} from '../src/lib/commerce/checkout.ts'
import {caseTransaction,caseId} from './fixtures/commerce-db.ts'

const same=(a,b)=>stableStamp([a])===stableStamp([b])
function requireCase(ok){
  if(!ok)throw Error('No active isolated checkout')
}
export function issuerPath(seed=false){
  const root=realpathSync(process.cwd())
  const run=process.env.BAO_TEST_PROJECT
  requireCase(process.env.BAO_TEST_STACK==='isolated' && process.env.BAO_TEST_BUILT==='1' &&
    process.env.BAO_TEST_REVIEW==='fixture' && /^bao-check-[a-f0-9]{12}$/.test(run) &&
    process.env.NEXT_PUBLIC_APP_URL==='http://127.0.0.1:3200' &&
    process.env.NEXT_PUBLIC_SUPABASE_URL==='http://127.0.0.1:56081' &&
    dirname(root)===realpathSync(tmpdir()) && basename(root).startsWith('bao-hq-review-'))
  const file=join(root,'.hq-issuer-'+run)
  if(seed)mkdirSync(file,{mode:0o700})
  requireCase(lstatSync(file).isDirectory() && realpathSync(file)===file &&
    (lstatSync(file).mode & 0o077)===0)
  return file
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

// One temporary database, transferred between a synthetic fixture and the
// local Next server. Never open the same PGlite directory concurrently.
let active=false
export const checkoutFixture=exerciseIssuer({
  async open(){
    const dir=issuerPath()
    requireCase(!active)
    active=true
    try{
      // The same native Node package used by the isolated fixture must
      // resolve its own WASM. A browser bundle rewrites its file URLs.
      const fromWorkspace=process.getBuiltinModule('node:module').createRequire(join(process.cwd(),'package.json'))
      const {PGlite}=fromWorkspace('@electric-sql/pglite')
      const db=new PGlite(dir)
      await db.waitReady
      return db
    }catch(error){active=false;throw error}
  },
  async evidence(sql,claim){
    const {rows}=await sql.query('select sample from exercise_inspection where id=$1 and active',[claim.observed.sourceId])
    const source=rows.length===1 && rows[0].sample
    requireCase(source && same(source.authority,claim.authority))
    return {...source,shop:{...source.shop,nowMs:Date.now()}}
  },
  async close(db){
    await db.close()
    active=false
  },
})

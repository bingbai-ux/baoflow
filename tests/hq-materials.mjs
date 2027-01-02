// Only the isolated, registered V2 case. The catalog review and packaging
// licence are synthetic. No value is added to the order or the variant.
import {isDeepStrictEqual as same} from 'node:util'
import {checkedTarget} from '../scripts/local-supabase-target.cjs'
import {openProofMaterials,readProofMaterialCheck} from '../src/lib/product/material-proof.ts'

/** @typedef {import('../src/lib/product/material-proof.ts').CupMaterialSource} Source */
/** @typedef {import('@supabase/supabase-js').SupabaseClient} Db */
/** @param {unknown} ok @param {string} step @returns {asserts ok} */
function check(ok,step){
  if(!ok)throw Error('HQ materials: '+step)
}

/** @param {Db} staff @param {Db} client @param {Parameters<Source['read']>[0]} key @param {Source} source */
export async function verifyMaterials(staff,client,key,source){
  const {url}=checkedTarget(process.env)
  check(process.env.BAO_TEST_STACK==='isolated'&&process.env.BAO_TEST_BUILT==='1'&&
    process.env.BAO_TEST_REVIEW==='fixture'&&/^bao-check-[a-f0-9]{12}$/.test(process.env.BAO_TEST_PROJECT||'')&&
    process.env.NODE_OPTIONS?.includes('local-mailpit-fetch.cjs')&&process.env.NEXT_PUBLIC_APP_URL==='http://127.0.0.1:3200'&&
    url==='http://127.0.0.1:56081'&&[staff,client].every(db=>Reflect.get(db,'supabaseUrl')?.replace(/\/$/,'')===url),
    'local exercise only')
  const [sales,buyer]=await Promise.all([staff.auth.getUser(),client.auth.getUser()])
  check(!sales.error&&!buyer.error&&sales.data.user?.id===key.actorId&&buyer.data.user?.id!==key.actorId&&
    [sales,buyer].every(result=>result.data.user?.email?.endsWith('@example.test')),'distinct synthetic accounts')
  const page={id:key.dealId,order:key.orderId}
  const held={state:'held',reuseBaseModel:false,manufacture:false,purchase:false,upload:false}
  const {catalog}=source
  const requests={count:0}
  /** @type {Source['read']} */
  const read=async selected=>{
    requests.count++
    return source.read(selected)
  }
  check(same(await readProofMaterialCheck(client,page,{catalog,read}),held)&&!requests.count,'no customer access')
  let missing=false
  check(same(await readProofMaterialCheck(staff,page,{catalog,async read(selected){
    missing=same(selected,key)
    return null
  }}),held)&&missing,'drawing alone gives no packaging right')

  const {data,error}=await staff.rpc('phase1_proofs',{p_deal_id:key.dealId,p_order_id:key.orderId})
  check(!error&&Array.isArray(data)&&data.length===1&&data[0].role==='staff'&&
    data[0].history[0].version==='V2'&&data[0].history[0].id===key.proofId,'registered V2')
  const proof=data[0]
  const entry=await source.read(key)
  check(entry&&entry.current.buyer.actorId===buyer.data.user?.id&&entry.current.buyer.clientId===key.companyId&&
    entry.current.purpose==='合成商品包装の印刷見本'&&same(entry.current,entry.adopted),'independent synthetic permission')
  // The order and variant have null processing and print_method (asserted
  // in the #17 fixture). A matched use still cannot authorise reuse.
  const use=await openProofMaterials(source,key,proof)
  check(use?.valid()&&use.changes.surface==='same'&&use.changes.design==='same'&&
    use.changes.lighting==='unknown'&&!use.complete,'matched V2 before approval')
  check(same(await readProofMaterialCheck(staff,page,{catalog,read}),held)&&requests.count===2,
    'assigned sales rechecked the grant but the order lacks printing terms')
  const expired={...entry,current:{...entry.current,validUntil:proof.history[0].at}}
  const ended=await openProofMaterials({catalog,read:async()=>expired},key,proof)
  check(ended&&!ended.valid(),'expired grant')
  const changed={...entry,current:{...entry.current,surface:{...entry.current.surface,version:'F2'}}}
  const replacement=await openProofMaterials({catalog,read:async()=>changed},key,proof)
  check(replacement?.valid()&&replacement.changes.surface==='changed','changed print surface')
  console.log('PASS HQ materials / Assigned sales matched V2, synthetic packaging scope and drawing. Customer denied. Missing, expired and changed use distinguished. Reuse held for missing printing terms.')
  // Keep the V2 publisher attached to this exact order. Nothing here
  // permits reuse, and no upload bytes or database client leave this reader.
  return async()=>{
    const live=await source.read(key)
    check(live&&live.invalidated===entry.invalidated&&!live.invalidated.aborted&&
      same(live.key,key)&&same(live.adopted,entry.adopted)&&same(live.current,entry.current),'current V2 print evidence')
    return {key:live.key,adopted:live.adopted,current:live.current}
  }
}

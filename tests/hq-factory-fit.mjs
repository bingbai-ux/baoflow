// Isolated #9 case. The authenticated quote, confirmation, factory hold and
// review versions exist in the exercise. The linked technical evidence below
// is synthetic only, never a factory decision or a purchase authorisation.
import {createHash,randomUUID} from 'node:crypto'
import {isDeepStrictEqual as same} from 'node:util'
import {checkedTarget} from '../scripts/local-supabase-target.cjs'
import {todayInJapan} from '../src/lib/process/stages.ts'
import {readCupFactoryFit} from '../src/lib/product/quality-quote.ts'

/** @typedef {import('../src/lib/product/quality-quote.ts').ReadCupFactoryEvidence} Read */
/** @typedef {import('@supabase/supabase-js').SupabaseClient} Db */
/** @typedef {import('../src/lib/process/factory-review.ts').ReviewHistory} History */
/** @param {unknown} ok @param {string} step @returns {asserts ok} */
function check(ok,step){
  if(!ok)throw Error('HQ factory fit: '+step)
}

/** @param {{staff:Db,client:Db,dealId:string,companyId:string,quoteId:string,factoryId:string,
 *   productId:string,variantId:string,specRevision:string,invitationId:string,confirmationId:string,
 *   agreement:{revision:string,lines:{quote_id:string,price_revision:string,quantity:number,quantity_unit:string}[]}}} input */
export async function checkFactorySuspension(input){
  const {staff,client,companyId,dealId,quoteId,factoryId,productId,variantId,
    specRevision,invitationId,confirmationId,agreement}=input
  const {url}=checkedTarget(process.env)
  check(process.env.BAO_TEST_STACK==='isolated'&&process.env.BAO_TEST_BUILT==='1'&&
    process.env.BAO_TEST_REVIEW==='fixture'&&/^bao-check-[a-f0-9]{12}$/.test(process.env.BAO_TEST_PROJECT||'')&&
    process.env.NODE_OPTIONS?.includes('local-mailpit-fetch.cjs')&&process.env.NEXT_PUBLIC_APP_URL==='http://127.0.0.1:3200'&&
    url==='http://127.0.0.1:56081'&&[staff,client].every(db=>Reflect.get(db,'supabaseUrl')?.replace(/\/$/,'')===url),
    'local exercise only')
  const [sales,buyer]=await Promise.all([staff.auth.getUser(),client.auth.getUser()])
  check(!sales.error&&!buyer.error&&sales.data.user?.id&&buyer.data.user?.id!==sales.data.user.id&&
    [sales,buyer].every(r=>r.data.user?.email?.endsWith('@example.test')),'distinct synthetic actors')
  const actorId=sales.data.user.id,selection={id:dealId,quote:quoteId}
  const restricted={purchase:false,manufacture:false,publish:false}
  /** @param {string} reason */
  const held=reason=>({state:'held',reason,priceComparison:false,...restricted})
  check(same(await readCupFactoryFit(staff,selection),held('suspended')),'site hold before release')

  // Pin the signed price and the RFQ invitation before reading the new
  // assessment. Do not copy the target supplied by the function under test.
  const [line]=agreement.lines
  check(agreement.lines.length===1&&line.quote_id===quoteId&&line.quantity===100&&
    line.quantity_unit==='個'&&line.price_revision&&agreement.revision,'signed cup line')
  const priceRevision=line.price_revision,quantity=line.quantity
  const key={companyId,dealId,quoteId,factoryId,productId,variantId,specRevision,priceRevision,quantity}
  const confirmationRevision=agreement.revision
  /** @param {History} assessment */
  return async function verifyFactoryFit(assessment){
    const [cup,site,hold]=assessment.history
    check(assessment.revision===5&&cup.revision===5&&cup.kind==='cup'&&cup.decision==='approved'&&
      cup.capacity===1200&&cup.unit==='個'&&cup.orders===0&&cup.valid_through&&
      cup.equipment==='合成カップ工場 1号成形機'&&cup.checks==='合成350ml・漏れの検査'&&
      site.revision===4&&site.kind==='all'&&site.decision==='cleared'&&
      hold.revision===3&&hold.kind==='all'&&hold.decision==='hold','recorded factory reviews before purchase')
    check(same(await readCupFactoryFit(staff,selection),held('unknown')),'no independent originals')
    const target={key,unit:/** @type {const} */ ('個'),invitationId,confirmationId,confirmationRevision,
      factoryReview:cup.revision,siteReview:site.revision}
    /** @param {string} kind */
    const evidence=(kind,basis=target)=>({id:randomUUID(),revision:1,
      sha256:createHash('sha256').update(JSON.stringify(['synthetic only',kind,basis])).digest('hex')})
    const audit=evidence('audit')
    const issued={status:/** @type {const} */ ('verified'),issuedOn:cup.reviewed_on}
    /** @type {NonNullable<Awaited<ReturnType<Read>>>[number]} */
    const fixture={target,audit:{...audit,...issued,validThrough:cup.valid_through,fit:'confirmed'},
      equipment:{...evidence('equipment'),...issued,audit,equipmentId:randomUUID(),validThrough:cup.valid_through},
      correction:{...evidence('correction'),...issued,audit,outcome:'closed'}}
    let calls=0
    /** @type {Read} */
    const read=async request=>{
      calls++
      return same(request,{actorId,target})?[structuredClone(fixture)]:null
    }
    const hidden=await readCupFactoryFit(client,selection,read)
    check(hidden.state==='held'&&!hidden.priceComparison&&!calls,'no customer access to technical review')
    check(same(await readCupFactoryFit(staff,selection,async()=>[{...fixture,correction:'open'}]),held('correction')),
      'site release alone cannot resolve an open technical action')
    check(same(await readCupFactoryFit(staff,selection,read),{state:'matched',quoteId,priceRevision,quantity,
      unit:'個',priceComparison:true,...restricted})&&calls===2,'assigned quote and synthetic technical review')
    console.log('PASS HQ factory fit / Site hold, then reviewed cup before purchase. Missing or open evidence held. Synthetic documents only, comparison only. No customer access.')
    // Carry the exact synthetic dossier in this test invocation, across the
    // two loaders. No shared cache, PO field or read from another session.
    return async function retainedFactory(){
      const login=await staff.auth.getUser()
      check(!login.error&&login.data.user?.id===actorId,'same assigned sales login')
      const marks=await staff.rpc('phase1_factory_choices',{}, {count:'exact'})
        .select('id,marks').eq('id',factoryId)
      const row=marks.data?.[0]
      check(!marks.error&&marks.count===1&&row?.id===factoryId&&row.marks?.cup?.revision===target.factoryReview&&
        row.marks.all?.decision==='hold'&&row.marks.all.revision===6&&target.siteReview===4,
        'existing site suspension after placement')
      // Only the isolated, fully received case can move beyond the hold.
      // A site decision supersedes the site hold, never the order approval.
      const releaseSite=async()=>{
        const auth=await staff.auth.getUser()
        check(!auth.error&&auth.data.user?.id===actorId,'same sales owner for site release')
        const clear=await staff.rpc('phase1_record_factory_review',{p_factory:factoryId,p_id:randomUUID(),
          p_revision:7,p_review:{kind:'all',decision:'cleared',reviewed_on:todayInJapan(),
            evidence:'SYNTH-SITE-ONLY',action:'SYNTH-RELEASE'}})
        check(!clear.error&&clear.data===8,'record a separate synthetic site clearance')
        const latest=await staff.rpc('phase1_factory_choices',{}, {count:'exact'})
          .select('id,marks').eq('id',factoryId)
        const current=latest.data?.[0]?.marks
        check(!latest.error&&latest.count===1&&current?.all?.revision===8&&current.all.decision==='cleared'&&
          current.cup?.revision===target.factoryReview,'read back the site and retained cup reviews')
        const updated={...target,siteReview:current.all.revision}
        const audit=evidence('second audit',updated)
        return {target:updated,audit:{...fixture.audit,...audit},
          equipment:{...fixture.equipment,...evidence('current equipment',updated),audit},
          correction:{...fixture.correction,...evidence('closed technical review',updated),audit}}
      }
      return {actorId,selected:structuredClone(fixture),current:read,releaseSite}
    }
  }
}

// Synthetic cost originals for the disposable case and the offline attribution
// example. No service credentials, provider actions, mutable DB or real approvals.
import assert from 'node:assert/strict'
import {createHash,randomUUID} from 'node:crypto'
import {publishedCostAccess,publishedOrderCosts} from '../src/lib/finance/case-cost.ts'

export function exerciseInspection(actor,scope,approved,invalidated,visit){
  const approvedMs=Date.now(),approvalId=randomUUID()
  const purpose=/** @type {const} */('case-contribution')
  // Each source supplies the revision it retained. Neither is given the
  // proof returned by the other, or a journal, a payment or a campaign grant.
  return publishedCostAccess({
    async decision(viewer,selection){
      assert.deepEqual([viewer,selection],[actor,scope])
      visit()
      return {actor,purpose,approvalId,release:structuredClone(approved),approvedMs,status:'approved',invalidated}
    },
    async current(viewer,selection){
      assert.deepEqual([viewer,selection],[actor,scope])
      return {actor,purpose,approvalId,release:structuredClone(approved),checkedMs:Date.now(),
        fromMs:approvedMs-1000,untilMs:approvedMs+3600000,direct:true,complete:true,withdrawnMs:null,invalidated}
    },
  })
}

/**
 * @param {import('@supabase/supabase-js').SupabaseClient} db
 * @param {NonNullable<Awaited<ReturnType<import('../src/lib/growth/order-cost.ts').ReadIssuedOrderCosts>>>} sample
 */
export function exerciseIssuedCosts(db,sample){
  assert.equal(process.env.BAO_TEST_STACK,'isolated')
  assert.deepEqual(process.argv.slice(2),['--creative-revision'])
  const {invalidated,lines}=sample
  let visits=0
  const read=publishedExample(db,sample,()=>{visits++})
  return async(actor,target)=>{
    const before=visits
    const result=await read(actor,target)
    if(invalidated.aborted)assert.equal(result,null)
    else{
      assert.ok(result)
      assert.deepEqual(result.lines,lines)
      assert.ok(Number.isSafeInteger(result.accessUntilMs)&&result.accessUntilMs>Date.now())
      assert.equal(visits-before,2)
      console.log('PASS HQ campaign sources / original manager login plus the same signed invoice. Two rights checks. Synthetic posting only.')
    }
    return result
  }
}

// Same synthetic finance publishers for the in-memory CRM and the
// disposable server. Only #19 determines the access deadline from both
// retained approvals. No date from the sales sample can authorize a view.
/**
 * @param {import('@supabase/supabase-js').SupabaseClient} db
 * @param {Omit<NonNullable<Awaited<ReturnType<import('../src/lib/growth/order-cost.ts').ReadIssuedOrderCosts>>>,'accessUntilMs'>} sample
 * @param {()=>void} visit
 */
export function publishedExample(db,sample,visit){
  const {directorId,ownerId,companyId,ref,period,invoiceRevision,statementRevision,
    evidenceId,revision,saleRevision,invalidated,lines}=sample
  assert.equal(lines.length,1)
  const [line]=lines
  assert.equal(line.state,'confirmed')
  const {orderId,quoteId,priceRevision,costJpy}=line
  const director=/** @type {const} */({actorId:directorId,role:'admin'})
  const publisherId=randomUUID(),officeId=randomUUID(),invoiceId=randomUUID(),issueId=randomUUID()
  const scope={ref,period,invoiceRevision,statementRevision,companyId}
  const release={...scope,directorId,ownerId,officeId,publisherId,saleRevision,evidenceId,revision}
  const authorized=structuredClone(release)
  const posted=/** @type {const} */({orderId,quoteId,invoiceId,invoiceVersion:1,revision:1,
    invoiceDigest:createHash('sha256').update(JSON.stringify(['exercise',invoiceId,quoteId,costJpy])).digest('hex'),
    journalId:randomUUID(),settlementId:randomUUID(),netJpy:costJpy,postedOn:period.through,status:'posted'})
  const coverage=/** @type {const} */({...scope,directorId,officeId,saleRevision,complete:true,
    kind:'cost-of-sales',currency:'JPY',tax:'excluded'})
  const original={...coverage,publisherId,versions:[{issueId,replaces:null,
    status:/** @type {const} */('issued'),line:structuredClone(posted)}]}
  return publishedOrderCosts(db,{
    access:exerciseInspection(director,scope,authorized,invalidated,visit),
    async publication(){return {release,state:'issued',orders:[{issueId,orderId,quoteId,priceRevision,costJpy}],invalidated}},
    async costs(){return {...coverage,lines:[posted],invalidated}},
    publisher:{id:publisherId,async originals(){return {...original,invalidated}}},
  })
}

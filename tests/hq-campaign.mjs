// @ts-check
// runJourney after checkIntake and the existing confirmed order projection.
// Reuse the disposable #9 login and records. A factory proof is not a G06
// approval. There is no signed-in director or independent media, expense or
// conversion evidence here. Never substitute the fixture's service client.
import {isDeepStrictEqual as same} from 'node:util'
import {checkedTarget} from '../scripts/local-supabase-target.cjs'
import {createPartnerDesk} from '../src/lib/growth/partner.ts'
import {createCaseOutcome} from '../src/lib/growth/case-outcome.ts'
import {summarizeCaseOperations} from './fixtures/growth-crm-fields.ts'

/** @param {unknown} ok @param {string} step @returns {asserts ok} */
function check(ok,step){
  if(!ok)throw Error('HQ authenticated reorder: campaign '+step)
}

/**
 * @typedef {typeof import('../src/lib/leads/repository.ts').staffForLeads} Login
 * @typedef {NonNullable<Awaited<ReturnType<Login>>>['db']} Db
 * @param {{staff:Db,colleague:Db,foreign:Db,original:boolean,company:string,dealId:string,leadId:string,
 *   asOf:string,agreementId:string,orderId:string,quoteId:string}} ctx
 * @param {(db:Db)=>Login} staffSession
 * @param {import('../src/lib/contracts/operations.ts').OrderRef} ref
 */
export async function verifyCampaign(ctx,staffSession,ref){
  const {staff,colleague,foreign,company,dealId,leadId,asOf,agreementId,orderId,quoteId}=ctx
  const local='http://127.0.0.1:56081'
  check(ctx.original===false&&process.env.BAO_TEST_STACK==='isolated'&&process.env.BAO_TEST_BUILT==='1'&&
    process.env.BAO_TEST_REVIEW==='fixture'&&/^bao-check-[a-f0-9]{12}$/.test(process.env.BAO_TEST_PROJECT??'')&&
    checkedTarget(process.env).url===local&&process.env.NEXT_PUBLIC_APP_URL==='http://127.0.0.1:3200'&&
    [staff,colleague,foreign].every(db=>db&&[local,local+'/'].includes(Reflect.get(db,'supabaseUrl'))),'isolation')

  const owner=staffSession(staff),other=staffSession(colleague),outside=staffSession(foreign)
  const [sales,peer,customer]=await Promise.all([owner(),other(),foreign.auth.getUser()])
  check(sales&&peer&&sales.actor!==peer.actor&&customer.data.user&&!customer.error&&
    ![sales.actor,peer.actor].includes(customer.data.user.id)&&await outside()===null,'separate logins')
  const route=await createPartnerDesk(null,owner)(dealId)
  check(same(route,{status:'registered',source:'referral',recordedChannel:'assisted',referral:null,
    acquired:'unknown',bookedJpy:null,selfJpy:null,grossProfitJpy:null,additionalJpy:null,
    canPay:false,canContact:false,canOrder:false,next:'初回の合意と今回の購入記録を照合'}),'registered route only')

  const [link,agreement,purchase,work]=await Promise.all([
    staff.from('sales_lead_deals').select('lead_id,channel,term_revision').eq('deal_id',dealId).single(),
    staff.from('order_agreements').select('id,seq').eq('deal_id',dealId).eq('status','agreed').single(),
    staff.from('factory_purchase_orders').select('id,source_quote_id,quantity').eq('deal_id',dealId)
      .eq('status','ordered').single(),
    staff.rpc('phase1_operation_case',{p_deal:dealId,p_before:null}),
  ])
  check(!link.error&&link.data?.lead_id===leadId&&link.data.channel==='assisted'&&
    link.data.term_revision===null,'no selected referral terms')
  check(ref.dealId===dealId&&ref.clientId===company&&ref.agreementId===agreementId&&
    !agreement.error&&agreement.data?.id===ref.agreementId&&agreement.data.seq===ref.seq&&
    !purchase.error&&purchase.data?.id===orderId&&purchase.data.source_quote_id===quoteId&&
    purchase.data.quantity===100,'same signed case and purchase')
  check(!work.error&&work.data,'case operations')
  const totals=summarizeCaseOperations({dealId,revision:7},{dealId,ledger:work.data})
  check(totals.minutes===30&&totals.actualJpy===2330&&totals.humanSeconds===null&&
    totals.costJpy===null&&totals.expenses===null,'corrected case work is not marketing evidence')

  for(const identify of [other,outside]){
    const hidden=await createPartnerDesk(null,identify)(dealId)
    check(hidden.status==='hold'&&!('source' in hidden)&&!('recordedChannel' in hidden)&&
      !('bookedJpy' in hidden)&&!hidden.canPay,'assigned owner only')
  }
  // No mock administrator, signed attribution, booked revenue or model cost.
  // Any access past the role check is an error, even if it later returns hold.
  let reads=0
  const denied=async()=>{reads++;return null}
  const blocked={ownerDb:denied,agreement:denied,history:denied,statement:denied,revision:denied}
  for(const identify of [owner,other,outside]){
    const result=await createCaseOutcome(blocked,identify)(dealId,{from:asOf,through:asOf})
    check(reads===0&&result.status==='hold'&&!('bookedJpy' in result)&&!('minutes' in result)&&
      !result.canPay&&result.proposalJpy===null,'director check before financial access')
  }
  check((await owner())?.actor===sales.actor&&same(await createPartnerDesk(null,owner)(dealId),route),
    'same owner and referral on reopen')
  console.log('PASS HQ G03 / referral, assisted order and 30 corrected case minutes. No terms, revenue or campaign attribution inferred. G07 denied before source access.')
}

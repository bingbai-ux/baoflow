// @ts-check
// --business uses the real disposable #9 seller, consent and two orders.
// This journey has no #11 draft owner or independent factory authorisation.
// Do not transplant a handoff from the separate --sales-assigned case.
import {isDeepStrictEqual as same} from 'node:util'
import {isolated} from './hq-pair-shipment.mjs'
import {createCaseInbox} from '../src/lib/growth/case-inbox.ts'
import {readSalesIntake} from '../src/lib/growth/intake.ts'
import {createAssignedSalesCase} from '../src/lib/growth/sales-owner.ts'
import {talkStatus} from '../src/lib/process/talk-receipts.ts'

/** @param {unknown} ok @param {string} step @returns {asserts ok} */
function check(ok,step){
  if(!ok)throw Error('HQ pair contact: '+step)
}

/**
 * @typedef {typeof import('../src/lib/leads/repository.ts').staffForLeads} Login
 * @typedef {NonNullable<Awaited<ReturnType<Login>>>['db']} Db
 * @param {{staff:Db,dealId:string,company:string,leadId:string,contactId:string,supplier:string,
 *   orders:readonly {orderId?:string,quoteId?:string}[]}} input
 */
export async function verifyPairContact({staff,dealId,company,leadId,contactId,supplier,orders}){
  const {url}=isolated()
  check([url,url+'/'].includes(Reflect.get(staff,'supabaseUrl')),'local seller only')
  /** @type {Login} */
  const identify=async()=>{
    const {data:{user},error}=await staff.auth.getUser()
    if(error||!user||!/^cup-[a-f0-9-]{36}@example\.test$/.test(user.email??''))return null
    const role=await staff.from('profiles').select('role').eq('id',user.id).single()
    return !role.error&&role.data?.role==='sales'?{actor:user.id,db:staff}:null
  }
  const seller=await identify()
  check(seller,'signed-in synthetic salesperson')
  const inbox=createCaseInbox(null,identify)
  const [intake,opening,pair]=await Promise.all([
    inbox.intake(dealId),
    staff.from('sales_lead_events').select('request_id').eq('lead_id',leadId)
      .eq('action','open').eq('version',1).single(),
    staff.from('factory_purchase_orders').select('id,source_quote_id,factory_id,status').eq('deal_id',dealId),
  ])
  check(intake.status==='checked'&&intake.permission==='allowed'&&!intake.canContact&&!intake.canOrder&&
    !opening.error&&opening.data?.request_id,'customer sales consent only')
  const target={dealId,requestId:opening.data.request_id,evidenceVersion:intake.evidenceVersion,
    lead:{leadId,contactId,clientId:company,version:intake.leadVersion}}
  check(same(await readSalesIntake(target,identify),intake),'same enquiry, contact, company and edition')
  check(!pair.error&&pair.data?.length===2&&orders.length===2&&orders[0].orderId!==orders[1].orderId&&
    orders[0].quoteId!==orders[1].quoteId&&pair.data.every(p=>p.status==='ordered'&&p.factory_id===supplier&&
      orders.some(o=>o.orderId===p.id&&o.quoteId===p.source_quote_id)),'two ordered lines at the same factory')

  // Require the normal assigned-sales gate to reach the owner resolver.
  // Only absence of the private service is expected here. A failed login
  // or an unreadable consent record must not pass as an unissued handoff.
  let unavailable=false
  const desk=createAssignedSalesCase(async(session,id)=>{
    if(session.actor!==seller.actor||id!==dealId||session.db!==staff)return null
    const receipt=await inbox.salesResult(id)
    unavailable=same(receipt,{state:'hold',reason:'unavailable',next:null,canContact:false,canOrder:false})
    return null
  },identify)
  const result=await desk({action:'communication',dealId})
  check(unavailable&&same(result,{state:'hold',action:null}),'no factory reply or dispatch authority')
  const [links,receipts]=await Promise.all([
    staff.from('talk_links').select('id',{count:'exact',head:true}).eq('deal_id',dealId).eq('factory_id',supplier),
    talkStatus(staff,dealId),
  ])
  check(!links.error&&links.count===0&&receipts?.length===0,'no factory link or submission')
  check((await identify())?.actor===seller.actor&&same(await readSalesIntake(target,identify),intake),
    'same owner and current sales consent')
  console.log('PASS HQ pair contact / two orders, customer sales consent only. Handoff unavailable, no link, dispatch or reply shown.')
}

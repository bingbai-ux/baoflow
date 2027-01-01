import assert from 'node:assert/strict'
import { isPartner, type Source } from '../../src/lib/leads/lead'
import { facts } from './growth'
import { openCrmDraft, type CrmCommands } from './growth-crm-save'

// All writes through the same #9 commands in the disposable fixtures.
export async function referralCase(crm:CrmCommands,source:Source){
  const term=facts.allocations[0].term
  const {target:{lead,dealId},evidence}=await openCrmDraft({...crm,save:(input,key)=>
    crm.save(input.action==='open'?{...input,source,...(isPartner(source)?
      {partner:term.partner,introduced_on:'2020-01-01'}:{})}:input,key)})
  let version=lead.version
  async function save(command:Record<string,string>){
    const result=await crm.save({...command,lead_id:lead.leadId,version:String(version)})
    version=result.version
    return result
  }
  const terms=(coverage='first')=>save({action:'terms',coverage,rate:String(term.rate_bps/100),
    starts_on:'2020-01-01',ends_on:'2099-12-31',tax_basis:term.tax_basis,freight_basis:term.freight_basis,
    exclusions:term.exclusions,earned_when:term.earned_when,cancelled_when:term.cancelled_when,
    payment_terms:term.payment_terms,evidence:term.evidence})
  const assign=(revision:string,key=dealId)=>save({action:'candidate',deal_id:key,revision,note:'合成・候補'})
  const cancel=()=>save({action:'cancel_candidate',deal_id:dealId,revision:'1',note:'合成・取消'})
  async function sibling(){
    const another=await save({action:'project',client_id:lead.clientId,contact_id:lead.contactId,
      deal_name:'合成の別案件',channel:'assisted'})
    assert.ok(another.deal_id&&another.deal_id!==dealId)
    return another.deal_id
  }
  const stop=()=>crm.record({...lead,version},1,{...evidence,stopped:true})
  const unknown=()=>crm.record({...lead,version},1,{...evidence,consent:'unknown'})
  return {dealId,save,terms,assign,cancel,sibling,stop,unknown,currentLead:()=>({...lead,version})}
}

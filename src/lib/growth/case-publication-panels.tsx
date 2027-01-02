import 'server-only'
import { CampaignLedger } from '../../components/growth/campaign-summary'
import { CreativeRecheck } from '../../components/growth/creative-recheck'
import { caseCampaign } from './campaign-case'
import { casePublications } from './case-publications'
import { caseRecheck } from './creative-recheck'
import { canonicalId } from './lead'
import type { Review } from './review'

// Only the case page supplies the signed-in actor and the archived state.
// Actions capture the displayed IDs, never the login, issuer or a past result.
export function casePublicationPanels(dealId:string,actorId:string,archived:boolean,check?:string|string[]){
  const empty={review:null,ledger:null}
  if(archived!==false||!canonicalId(dealId)||!canonicalId(actorId)||Array.isArray(check))return empty

  if(check==='creative'){
    if(!casePublications.review)return empty
    async function lookupAction(){
      'use server'
      const source=casePublications.review
      if(!source)return {state:'blocked'} as const
      return caseRecheck(dealId,actorId,source).lookup()
    }
    async function submitAction(stamp:string,version:string,decision:Review){
      'use server'
      const source=casePublications.review
      if(!source)return {state:'blocked'} as const
      return caseRecheck(dealId,actorId,source).submit(stamp,version,decision)
    }
    return {review:<CreativeRecheck key={dealId} lookupAction={lookupAction} submitAction={submitAction}/>,ledger:null}
  }

  if(!casePublications.campaign)return empty
  async function campaignAction(){
    'use server'
    const source=casePublications.campaign
    if(!source)return {state:'hidden'} as const
    return caseCampaign(dealId,actorId,source)
  }
  return {review:null,ledger:<CampaignLedger key={dealId} lookupAction={campaignAction}/>}
}

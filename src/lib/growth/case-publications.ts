import type { CampaignSummarySource } from './campaign-case'
import { createIssuedCampaignSource } from './creative-issuer'
import { createIssuedReviewSource, type ReviewSource } from './creative-recheck'

export type CasePublications=Readonly<{
  review:ReviewSource|null
  campaign:CampaignSummarySource|null
}>

// Server composition only. Each caseRecheck / caseCampaign call verifies
// the viewer and obtains its own appointment. No desk or result is shared.
export function bindCasePublications({review,campaign}:Readonly<{
  review:Parameters<typeof createIssuedReviewSource>[0]|null
  campaign:Parameters<typeof createIssuedCampaignSource>[0]|null
}>,identify?:Parameters<typeof createIssuedReviewSource>[1]):CasePublications{
  if(typeof window!=='undefined')throw Error('案件の照会元はサーバーで指定してください')
  return Object.freeze({
    review:review&&createIssuedReviewSource(review,identify),
    campaign:campaign&&createIssuedCampaignSource(campaign,identify),
  })
}

// Enable each source independently once its owner is confirmed.
export const casePublications:CasePublications=bindCasePublications({review:null,campaign:null})

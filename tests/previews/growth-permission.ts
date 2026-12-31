import { draftInput } from '../../src/lib/growth/editorial'
import { requireConsent, type LeadEvent } from '../../src/lib/growth/lead'
import { reviewer, type exercise } from '../fixtures/growth'
import { sales } from '../fixtures/standard-cup'

// Derive the display from the same synthetic reader and rules as SalesFlow.
// The CRM decision alone does not grant the right to use a campaign brief.
export async function previewPermission(session:ReturnType<typeof exercise>,event:LeadEvent,marketing:boolean,review=false) {
  const {source,engine}=session
  const {record,product}=await source.current()
  await requireConsent(event,record,review?reviewer:sales,source,source.now(),review)
  draftInput(product,record,marketing?'marketing':'sales',engine.policy.knowledge,source.now())
  if(engine.stopped)throw Error('利用停止中です')
  return marketing
    ? {label:'集客原稿は社内利用のみ許可',basis:record.guide.basis}
    : {label:'営業案内の同意あり',basis:record.evidence.provider!}
}

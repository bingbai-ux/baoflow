import type { PortalDeal } from '../actions/portal-data'
import type { customerWorkspace } from '../portal/customer-workspace'
import { validDue } from '../portal/document-review'

type Dates = Pick<Awaited<ReturnType<typeof customerWorkspace>>, 'dates'>['dates']

// The caller binds the signed-in customer and the one visible source deal.
// A legacy arrival can have a date but no plans. For a typed plan, only
// customerShipments' stage 9 information row represents full inspection.
export function canReorder(deal:PortalDeal,dates:Dates|undefined):boolean {
  if(deal.simple_status!=='delivered' || dates?.error!==null) return false
  const day=dates.rows[deal.id]
  if(!day || !validDue(day.actualOn) || day.proposedOn!==null || day.risk!==false ||
    day.partial!==false || day.receivedCount!==day.planCount || day.openCount!==0 ||
    day.next!==null || day.dateIssue!==undefined || day.awaitingPlan) return false
  const {document,jobs}=deal
  if(document!==null && (document?.deal!==deal.id ||
    (document.stage!=='settled' && document.stage!=='approved'))) return false
  return !!jobs?.length && jobs.length===day.planCount &&
    jobs.every(job=>job.stage===9 && job.priority==='information')
}

import type { PGlite } from '@electric-sql/pglite'
import type { Shop } from '../../src/lib/commerce/checkout'
import type { ClientScope } from '../../src/lib/contracts/work'
import { draftReceiver, reviewFingerprint, type CheckedDraft, type DraftContext, type DraftTransaction, type ReceiptRef } from '../../src/lib/commerce/draft'
import type { HistoryTransaction, IssuedReceipt } from '../../src/lib/commerce/history'
import { buyer } from './standard-cup'
import { sampleChoices } from './commerce'

// Existing fictitious case, deliberately different from the already agreed order100.
// Use isolated PGlite or the disposable, schema-scoped PostgreSQL test session only.
export const caseId = '10000000-0000-4000-8000-000000000140'

export async function prepareCase(db: PGlite, viewer: ClientScope = buyer) {
  await db.exec(`
    create table deals (id uuid primary key, client_id uuid not null, simple_status text not null, archived_at timestamptz);
    create table exercise_access (actor_id uuid primary key, client_id uuid not null, deal_id uuid not null references deals);
    create table exercise_review (
      request_id uuid primary key, deal_id uuid not null references deals, selection_digest text not null,
      draft jsonb not null, issued jsonb, unique (deal_id, selection_digest)
    );`)
  await db.query("insert into deals values ($1,$2,'quoting',null)", [caseId, viewer.clientId])
  await db.query('insert into exercise_access values ($1,$2,$3)', [viewer.actorId, viewer.clientId, caseId])
}

type CaseOptions = {
  scope?: ClientScope; catalog?: () => readonly Shop[]; failBeforeCommit?: boolean
  issueWithDraft?:true
  readFactoryOffer?: DraftContext['readFactoryOffer']; factoryNow?: () => number
  factoryVersions?: DraftTransaction['factoryVersions']
}
type CaseTransaction=Omit<DraftTransaction,'save'> & Pick<HistoryTransaction,'readIssued'|'issueWithDraft'> & {
  save(draft:CheckedDraft,issued?:IssuedReceipt):Promise<void>
}

export function caseReceiver(db: PGlite, options?: CaseOptions) {
  return draftReceiver(caseTransaction(db, options))
}

export function caseTransaction(db: PGlite, {
  scope = buyer, catalog = () => sampleChoices, failBeforeCommit = false, readFactoryOffer, factoryNow, factoryVersions, issueWithDraft,
}: CaseOptions = {}): <T>(operation:(tx:CaseTransaction)=>Promise<T>)=>Promise<T> {
  // In the standalone synthetic scenarios the test advances time through
  // catalogAt(). Re-read that fixture clock, never the browser's saved time.
  // A factory or dedicated capacity scenario must supply its own clock.
  const standaloneClock = () => {
    const shops = catalog()
    if (!shops.length || shops.some(s => s.offer.price?.factoryReviewId !== undefined || s.storage || s.plans.some(p=>p.storage)))
      throw Error('単独価格用の合成時計を適用できません')
    return shops[0].nowMs
  }
  return operation => db.transaction(async tx => {
    const find = async (where: string, values: string[]) =>
      (await tx.query<{draft: ReceiptRef}>('select draft from exercise_review where ' + where, values)).rows[0]?.draft ?? null
    // One synthetic assigned case. Include cancellations and fail closed on
    // an older or unrelated row. This uses the same transaction as current().
    const readIssued:NonNullable<HistoryTransaction['readIssued']>=async(owner,sourceId,dealId)=>{
      if(owner.actorId!==scope.actorId || owner.clientId!==scope.clientId || dealId!==caseId)return null
      const {rows}=await tx.query<{request_id:string;issued:IssuedReceipt|null}>(
        'select request_id, issued from exercise_review where deal_id=$1 for update',[dealId])
      const found:IssuedReceipt[]=[]
      for(const {request_id,issued} of rows){
        if(!issued || issued.requestId!==request_id || issued.dealId!==dealId || issued.sourceId!==sourceId ||
          issued.actorId!==scope.actorId || issued.clientId!==scope.clientId)return null
        found.push(issued)
      }
      return {count:found.length,rows:found}
    }
    return operation({
      ...(issueWithDraft?{issueWithDraft,readIssued}:{}),
      factoryNow:factoryNow ?? (readFactoryOffer || factoryVersions ? undefined : standaloneClock),factoryVersions,
      current: async () => {
        const row = (await tx.query<DraftContext['deal'] & { actor_id:string }>(`
          select d.id, d.client_id, d.simple_status, d.archived_at, a.actor_id
          from exercise_access a join deals d on d.id=a.deal_id and d.client_id=a.client_id
          where a.actor_id=$1 and a.client_id=$2 for update of a,d`, [scope.actorId, scope.clientId])).rows[0]
        return row && { scope, deal:row, choices:catalog(), readFactoryOffer,
          assignment:{actorId:row.actor_id, clientId:row.client_id, dealId:row.id} }
      },
      byRequest: id => find('request_id=$1', [id]),
      bySelection: async (dealId, key) => find('deal_id=$1 and selection_digest=$2',
        [dealId, await reviewFingerprint({stamp:key})]),
      save: async (draft,issued) => {
        if(!!issued!==!!issueWithDraft)throw Error('synthetic issuer mismatch')
        const values=[draft.requestId,draft.dealId,await reviewFingerprint({stamp:draft.selectionKey}),draft]
        if(issued)await tx.query('insert into exercise_review values ($1, $2, $3, $4, $5)',[...values,issued])
        else await tx.query('insert into exercise_review (request_id,deal_id,selection_digest,draft) values ($1, $2, $3, $4)',values)
        if (failBeforeCommit) throw Error('synthetic interruption')
      },
    })
  })
}

// Disposable --sales-assigned only. The fixture writer creates no request,
// recipient address, notification, provider result or inbound message.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { bindCommunicationRecords, type CommunicationReader, type CommunicationSources } from '../../src/lib/growth/communication'
import type { ExerciseDB } from './growth-archive'

type Original=CommunicationReader['original']
type Attempt=NonNullable<Awaited<ReturnType<CommunicationSources['attribution']>>>['attempt']

export async function withAcceptedCommunication(db:ExerciseDB,key:Parameters<Original>[0],original:Original,
  verify:(read:Original,withdraw:()=>void)=>Promise<void>){
  const {actorId,target:{dealId,lead},receivedAt}=key
  const receipt=randomUUID(),message=randomUUID()
  // The login reads on a separate connection. Commit only the two synthetic
  // rows and retire this isolated branch before testing the unsent follow-up.
  const attempt=await db.transaction(async tx=>{
    const sent=await tx.query(`insert into public.deal_communications
      (id,deal_id,author_user_id,author_role,channel,body,occurred_at)
      select $1,d.id,d.sales_user_id,'staff','email','隔離確認用の架空の受付',clock_timestamp()
      from public.deals d where d.id=$2 and d.sales_user_id=$3 and auth.uid()=$3
        and d.client_id=$4 and d.contact_id=$5 and d.archived_at is null
        and not exists(select from public.phase1_talk_receipts r where r.deal_id=d.id)
      returning id`,[message,dealId,actorId,lead.clientId,lead.contactId])
    assert.deepEqual(sent.rows,[{id:message}])
    const {rows}=await tx.query<NonNullable<Attempt>>(`insert into public.phase1_talk_receipts
      (id,deal_id,created_by,created_at,party,status,finished_at,communication_id)
      select $1,m.deal_id,m.author_user_id,m.created_at,'client','accepted',m.occurred_at,m.id
      from public.deal_communications m where m.id=$2 and m.deal_id=$3 and m.author_user_id=$4
        and m.created_at>=to_timestamp($5::double precision/1000)
      returning id,revision,communication_id`,[receipt,message,dealId,actorId,receivedAt])
    assert.equal(rows.length,1)
    const [row]=rows
    assert.ok(row.id===receipt&&row.communication_id===message&&Number.isSafeInteger(row.revision)&&row.revision>0)
    return row
  })
  const stop=new AbortController()
  try{
    const read=bindCommunicationRecords({
      async attribution(request){
        assert.deepEqual(request,key)
        const before=await original(request)
        if(!before||before.attempt!==null||before.reply!==null||before.arrival!==null)return null
        return {...before,version:before.version+1,attempt:structuredClone(attempt),
          invalidated:AbortSignal.any([stop.signal,before.invalidated])}
      },
    })
    await verify(read,()=>stop.abort())
  }finally{
    stop.abort()
    await db.transaction(async tx=>{
      const removed=await tx.query(`delete from public.phase1_talk_receipts where id=$1 and deal_id=$2
        and created_by=$3 and communication_id=$4 and revision=$5 and status='accepted' returning id`,
      [receipt,dealId,actorId,message,attempt.revision])
      assert.deepEqual(removed.rows,[{id:receipt}])
      const retired=await tx.query(`delete from public.deal_communications
        where id=$1 and deal_id=$2 and author_user_id=$3 and author_role='staff' and channel='email' returning id`,
      [message,dealId,actorId])
      assert.deepEqual(retired.rows,[{id:message}])
    })
  }
}

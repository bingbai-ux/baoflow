// Disposable --sales-assigned only. No send or receive function is called,
// and neither an address nor a notification is created.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import type { CommunicationIssuers, CommunicationReader, CommunicationSources } from '../../src/lib/growth/communication'
import type { ExerciseDB } from './growth-archive'

type Original=CommunicationReader['original']
type Attempt=NonNullable<Awaited<ReturnType<CommunicationSources['attribution']>>>['attempt']

export async function withAcceptedCommunication(db:ExerciseDB,key:Parameters<Original>[0],original:Original,
  verify:(source:()=>CommunicationIssuers|Pick<CommunicationIssuers,'attribution'>,withdraw:()=>void,issued:{arrive():void;link():void;revokeMatch():void})=>Promise<void>){
  const {actorId,target:{dealId,lead},receivedAt}=key
  const receipt=randomUUID(),message=randomUUID()
  const incoming=randomUUID(),mailId=randomUUID(),emailId=randomUUID()
  // The login reads on a separate connection. Retire only the synthetic
  // rows belonging to this branch before testing the unsent follow-up.
  const laterReceipt=randomUUID(),laterMessage=randomUUID()
  const {attempt,at,mail,updatedAt,laterRevision}=await db.transaction(async tx=>{
    const sent=await tx.query(`insert into public.deal_communications
      (id,deal_id,author_user_id,author_role,channel,body,occurred_at)
      select $1,d.id,d.sales_user_id,'staff','email','隔離確認用の架空の受付',clock_timestamp()
      from public.deals d where d.id=$2 and d.sales_user_id=$3 and auth.uid()=$3
        and d.client_id=$4 and d.contact_id=$5 and d.archived_at is null
        and not exists(select from public.phase1_talk_receipts r where r.deal_id=d.id)
      returning id`,[message,dealId,actorId,lead.clientId,lead.contactId])
    assert.deepEqual(sent.rows,[{id:message}])
    const {rows}=await tx.query<NonNullable<Attempt> & {at:number}>(`insert into public.phase1_talk_receipts
      (id,deal_id,created_by,created_at,party,status,finished_at,communication_id)
      select $1,m.deal_id,m.author_user_id,m.created_at,'client','accepted',m.occurred_at,m.id
      from public.deal_communications m where m.id=$2 and m.deal_id=$3 and m.author_user_id=$4
        and m.created_at>=to_timestamp($5::double precision/1000)
      returning id,revision,communication_id,floor(extract(epoch from clock_timestamp())*1000)::bigint as at`,
    [receipt,message,dealId,actorId,receivedAt])
    assert.equal(rows.length,1)
    const [{at,...row}]=rows
    assert.ok(row.id===receipt&&row.communication_id===message&&Number.isSafeInteger(row.revision)&&row.revision>0)
    const inbound=await tx.query<{id:string;updated_at:string}>(`insert into public.deal_communications
      (id,deal_id,author_user_id,author_role,channel,body,is_read,occurred_at,updated_at)
      values($1,$2,null,'client','email','隔離確認用の架空の返信',false,clock_timestamp(),clock_timestamp())
      returning id,updated_at`,[incoming,dealId])
    assert.equal(inbound.rows[0].id,incoming)
    const received=await tx.query<{id:string;email_id:string;communication_id:string}>(`insert into public.inbound_mails
      (id,email_id,deal_id,party,communication_id,received_at) values($1,$2,$3,'client',$4,clock_timestamp())
      returning id,email_id,communication_id`,[mailId,emailId,dealId,incoming])
    assert.deepEqual(received.rows,[{id:mailId,email_id:emailId,communication_id:incoming}])
    // #9 returns just the newest receipt per destination. Keep a second
    // accepted message with no attribution. The assigned reader must still
    // consult the original receipt for its arrival and human reply match.
    // The exercise driver wraps each returned result in a top-level CTE.
    // Keep both writes inside this transaction without nesting a modifying CTE.
    const mailPost=await tx.query(`insert into public.deal_communications
      (id,deal_id,author_user_id,author_role,channel,body,occurred_at)
      values ($1,$2,$3,'staff','email','隔離確認用の別の受付',clock_timestamp()) returning id`,
    [laterMessage,dealId,actorId])
    assert.deepEqual(mailPost.rows,[{id:laterMessage}])
    const newer=await tx.query<{id:string;revision:number}>(`insert into public.phase1_talk_receipts
      (id,deal_id,created_by,created_at,party,status,finished_at,communication_id)
      select $1,deal_id,author_user_id,occurred_at,'client','accepted',occurred_at,id
      from public.deal_communications where id=$2 and deal_id=$3 and author_user_id=$4
      returning id,revision`,[laterReceipt,laterMessage,dealId,actorId])
    assert.equal(newer.rows.length,1)
    const [last]=newer.rows
    assert.ok(last.id===laterReceipt&&Number.isSafeInteger(last.revision)&&last.revision>row.revision)
    return {attempt:row,at,mail:received.rows[0],updatedAt:inbound.rows[0].updated_at,laterRevision:last.revision}
  })
  const stop=new AbortController(),submission=new AbortController(),event=new AbortController(),reply=new AbortController()
  try{
    // Independent synthetic issuer records. The inbound rows already exist
    // before the match is published. Their presence alone proves no reply.
    const providerId=randomUUID()
    const dispatch={key:structuredClone(key),attempt:structuredClone(attempt),attributionVersion:2,
      request:{id:randomUUID(),receipt_id:receipt,provider_id:providerId},revision:1,invalidated:submission.signal}
    const outcome={revision:1,invalidated:event.signal,result:{provider_id:providerId,
      state:'delivered' as const,resultRef:randomUUID(),at}}
    const match={key:structuredClone(key),attempt:structuredClone(attempt),attributionVersion:2,mail,updatedAt,
      matchedBy:actorId,revision:1,invalidated:reply.signal}
    const attribution:CommunicationSources['attribution']=async request=>{
      assert.deepEqual(request,key)
      const before=await original(request)
      if(!before||before.attempt!==null||before.reply!==null||before.arrival!==null)return null
      return {...before,version:before.version+1,attempt:structuredClone(attempt),
        invalidated:AbortSignal.any([stop.signal,before.invalidated])}
    }
    // First consult with no registered issuers. Only the explicit arrival
    // step connects the separate synthetic result and reply readers.
    let arrived=false,linked=false
    const registered:CommunicationIssuers={
      attribution,
      async dispatch(selected){assert.deepEqual(selected,key);return dispatch},
      async outcome(id){assert.equal(id,providerId);return outcome},
      async match(selected){assert.deepEqual(selected,key);return linked?match:null},
    }
    const receiptOnly={attribution}
    await verify(()=>arrived?registered:receiptOnly,()=>stop.abort(),{
      arrive(){arrived=true},link(){linked=true},revokeMatch(){reply.abort()},
    })
  }finally{
    stop.abort()
    submission.abort()
    event.abort()
    reply.abort()
    await db.transaction(async tx=>{
      const mail=await tx.query(`delete from public.inbound_mails where id=$1 and email_id=$2
        and deal_id=$3 and communication_id=$4 and party='client' returning id`,[mailId,emailId,dealId,incoming])
      assert.deepEqual(mail.rows,[{id:mailId}])
      const inbound=await tx.query(`delete from public.deal_communications
        where id=$1 and deal_id=$2 and author_user_id is null and author_role='client' and channel='email' returning id`,
      [incoming,dealId])
      assert.deepEqual(inbound.rows,[{id:incoming}])
      for(const [id,post,revision] of [[receipt,message,attempt.revision],[laterReceipt,laterMessage,laterRevision]] as const){
        const removed=await tx.query(`delete from public.phase1_talk_receipts where id=$1 and deal_id=$2
          and created_by=$3 and communication_id=$4 and revision=$5 and status='accepted' returning id`,
        [id,dealId,actorId,post,revision])
        assert.deepEqual(removed.rows,[{id}])
        const retired=await tx.query(`delete from public.deal_communications
          where id=$1 and deal_id=$2 and author_user_id=$3 and author_role='staff' and channel='email' returning id`,
        [post,dealId,actorId])
        assert.deepEqual(retired.rows,[{id:post}])
      }
    })
  }
}

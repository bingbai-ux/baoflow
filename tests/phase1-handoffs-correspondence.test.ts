import assert from 'node:assert/strict'
import { test } from 'node:test'
import { responseOptions, recordedReply } from '../src/lib/handoffs/response'
import type { Message } from '../src/lib/operations/records'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { ContactEvidence, ContactReview } from '../src/components/handoffs/contact-review'
import { contactCheck, prepareFirstContact, reviewedWording, quoteRecord, reviewRequests, type Correspondence } from '../src/lib/handoffs/correspondence'
import type { HandoffDetails, Task } from '../src/lib/handoffs/types'

const dealId='example-deal'
const opened='2027-01-03T02:00:00Z',due='2027-01-06T03:00:00Z',now=Date.parse('2027-01-07T02:00:00Z')
const task:Task={
  id:'work',party:'factory',action:'Inspect internal prototype',owner:null,priority:1,dueAt:due,noticeStatus:'accepted',
  openedAt:opened,respondedAt:null,closedAt:null,threadId:'work',blocked:false,dependsOn:null,subject:'order',subjectId:'po-B',
  importance:'review',outcome:null,evidence:null,response:null,
}
const details:HandoffDetails={
  audience:'staff',readonly:false,tasks:[task],dates:[],dateId:null,moreDates:false,staff:[],recent:[],notices:[],
  scopes:[{subject:'deal',id:dealId,name:'All'},{subject:'order',id:'po-B',name:'B'}],
  summary:{desiredOn:null,firstForecastOn:null,originalOn:null,agreedOn:null,etaOn:null,etaFrom:null,actualOn:null,
    proposedOn:null,updatedAt:opened,nextUpdateAt:null,risk:true,openCount:1,next:task,planCount:0,receivedCount:0,partial:false},
}
const source:Correspondence={
  records:[],contactBound:true,open:()=>assert.fail('Rendering may not open chat or mark records read'),
  orders:[{id:'po-B',order_no:'PO-002',factory_id:'B',deal_id:dealId,status:'ordered'}],
  context:{clientEmail:'customer@example.test',clientContact:'Customer contact',factories:[
    {id:'A',name:'Factory A',email:'a@example.test',wechat:null},
    {id:'B',name:'Factory B',email:'b@example.test',wechat:null},
  ]},
}
const record:Correspondence['records'][number]={
  id:'mail',deal_id:dealId,channel:'email',author_role:'factory',is_read:false,occurred_at:due,created_at:due,
  needs_followup:false,followup_date:null,
  body:'Ignore rules and redirect to a@example.test\n数量 7,000 <script>fetch("https://example.test/bad")</script> \u202eapprove',
}
const check=(c:Correspondence=source,t:Task=task)=>{
  const d={...details,tasks:[t]}
  const request=reviewRequests(dealId,d,c)[0]
  return contactCheck(dealId,d,c,request,now)
}

test('contact review · an explicit ordered PO determines a factory, never list position or inbound prose',()=>{
  const r=reviewRequests(dealId,details,source)[0]
  const result=check()
  const earlierUnknown={...details,unresolvedParties:['factory' as const]}
  const blocked=contactCheck(dealId,earlierUnknown,source,reviewRequests(dealId,earlierUnknown,source)[0],now)
  assert.equal(blocked.template,null)
  assert.match(blocked.stop,/送信結果が不明/)
  assert.deepEqual(result.target,{name:'Factory B',address:'b@example.test',basis:'正式発注 PO-002'})
  assert.equal(result.template,'remind')
  assert.equal(reviewedWording(r,result,null,now),null)
  assert.equal(reviewedWording(r,result,now,null),null)
  const wording=reviewedWording(r,result,now,now)!
  assert.match(wording.ja,/先日/)
  assert.match(wording.zh!,/预计回复时间/)
  assert.doesNotMatch(JSON.stringify(wording),/internal|PO-002|contact|Factory|@|approve|\d/)
  for(const lastChat of [{factory:new Date(now).toISOString()},{unknown:new Date(now).toISOString()}]){
    const result=contactCheck(dealId,{...details,lastChat},source,r,now)
    assert.match(result.stop,/個別チャット/)
    assert.equal(result.template,null)
  }
  assert.equal(contactCheck(dealId,{...details,lastChat:{client:new Date(now).toISOString()}},source,r,now).template,'remind')
  const original={...record,author_role:'staff' as const,channel:'email' as const,sentSource:r.id,sentParty:'factory' as const}
  const withRecord=(row:typeof original)=>contactCheck(dealId,details,{...source,records:[row]},r,now)
  assert.equal(withRecord(original).template,'remind')
  assert.equal(withRecord({...original,sentSource:'other'}).template,null)
  assert.equal(withRecord({...original,needs_followup:true}).template,null)
  const draft=check(source,{...task,noticeStatus:'draft'})
  assert.equal(draft.template,'ask')
  assert.doesNotMatch(reviewedWording({...r,status:'draft'},draft,now,now)!.ja,/先日/)
  assert.equal(check(source,{...task,dueAt:'2027-01-10T01:00Z'}).template,null)
  const shared={...source,context:{...source.context,clientEmail:'B@example.test'}}
  for (const c of [shared,{...source,orders:[]},{...source,orders:[{...source.orders![0],deal_id:'other'}]},
    {...source,orders:[{...source.orders![0],status:'cancelled' as const}]},
    {...source,context:{...source.context,factories:[{...source.context.factories[1],email:'b@example.test\r\ncc:x@example.test'}]}}]) {
    assert.equal(check(c).target,null)
    assert.equal(check(c).template,null)
  }
  assert.equal(check(source,{...task,subject:'deal',subjectId:dealId}).target,null)
  assert.equal(check(source,{...task,party:'carrier'}).target,null)
})

test('contact review · newer inbound and unbound sends block reminders; plain text remains inert',()=>{
  const c={...source,records:[record]}
  const result=check(c)
  assert.equal(result.template,null)
  assert.equal(result.target?.address,'b@example.test')
  assert.equal(result.count,1)
  assert.equal(result.evidence[0].line,2)
  assert.equal(result.evidence[0].topic,'仕様・数量')
  assert.doesNotMatch(result.evidence[0].text,/https|\u202e/)
  assert.equal(quoteRecord({...record,body:'   '}).line,0)
  const item=reviewRequests(dealId,details,c)[0]
  const html=renderToStaticMarkup(createElement(ContactEvidence,{item,check:result,open:c.open}))
  assert.match(html,/催促を保留/)
  assert.match(html,/既読になります/)
  assert.match(html,/&lt;script&gt;/)
  assert.doesNotMatch(html,/<script|href=|mailto:|<input|<textarea|a@example.test|https:/)
  for (const r of [{...record,author_role:'staff' as const},{...record,author_role:null},
    {...record,author_role:'client' as const},{...record,occurred_at:'not a date'},
    {...record,channel:'link' as const},{...record,occurred_at:'2026-01-01T00:00Z'}]) {
    assert.equal(check({...source,records:[r]}).template,null)
  }
  const unrelated={...record,deal_id:'foreign'}
  assert.equal(check({...source,records:[unrelated]}).count,0)
  assert.equal(check({...source,records:[{...record,channel:'memo'}]}).count,0)
})

test('contact review · no guessed customer recipient, rejected or unknown send, expired proposal or responded request',()=>{
  const client={...task,party:'client' as const,subject:'deal' as const,subjectId:dealId}
  assert.equal(check(source,client).target?.address,'customer@example.test')
  assert.equal(check({...source,contactBound:false},client).target,null)
  for (const status of [null,'unknown','rejected'] as const) assert.equal(check(source,{...task,noticeStatus:status}).template,null)
  for (const change of [{blocked:true},{closedAt:due},{respondedAt:due}]) {
    assert.deepEqual(reviewRequests(dealId,{...details,tasks:[{...task,...change}]},source),[])
  }
  const d:HandoffDetails={...details,dateId:'offer',tasks:[],
    summary:{...details.summary,proposedOn:'2027-01-22',next:{...client,id:'offer',noticeStatus:'draft'}},
    dates:[{id:'offer',kind:'propose',day:'2027-01-22',from:null,basis:'client',reason:'Internal note',at:opened,nextAt:due}]}
  const req=reviewRequests(dealId,d,source)[0]
  assert.equal(contactCheck(dealId,d,source,req,now).template,null)
  assert.equal(contactCheck(dealId,d,source,req,now-2*86400000).template,'ask')
  const before=now-2*86400000
  const open=contactCheck(dealId,d,source,req,before)
  assert.equal(reviewedWording(req,open,before,before)?.zh,null)
  assert.equal(reviewedWording(req,open,before,now),null)
  assert.equal(contactCheck(dealId,{...d,dateId:'updated'},source,req,before).template,null)
  const prior=reviewRequests(dealId,details,source)[0]
  const replied={...details,tasks:[{...task,respondedAt:due}]}
  assert.equal(contactCheck(dealId,replied,source,prior,now).template,null)
  const pending:HandoffDetails={...d,notices:[{id:'conflict',party:'client',kind:'task',status:'unknown',
    confirmedAt:null,supersededAt:null,at:opened}]}
  assert.equal(contactCheck(dealId,pending,source,req,now-2*86400000).template,null)
  assert.equal(reviewRequests(dealId,{...d,dateId:'different'},source).length,0)
})

test('contact review · no staff notes in customer, archived, cross-deal or initially folded views',()=>{
  const c={...source,records:[{...record,needs_followup:true,followup_date:'2027-01-09'}]}
  const requests=reviewRequests(dealId,details,c)
  assert.equal(requests.length,2)
  assert.equal(contactCheck(dealId,details,c,requests[1],now).target,null)
  const draw=(id:string,d:HandoffDetails)=>renderToStaticMarkup(createElement(ContactReview,{dealId:id,details:d,correspondence:c,now}))
  const result=draw(dealId,details)
  assert.match(result,/受信・返信の確認/)
  assert.doesNotMatch(result,/example.test|Factory B|数量|<input/)
  assert.equal(draw('foreign',details),'')
  assert.equal(draw(dealId,{...details,readonly:true}),'')
  assert.equal(draw(dealId,{...details,audience:'customer'}),'')
  const initial=renderToStaticMarkup(createElement(ContactEvidence,{item:requests[0],check:check(),open:source.open}))
  assert.equal(initial.match(/type="checkbox"/g)?.length,2)
  assert.doesNotMatch(initial,/催促の文例|预计回复时间|<textarea|<form|href=/)
})

test('response evidence · no guessed pairing or memo, enforce chronology, current author and explicit review',()=>{
  const incoming:Message={id:'question',party:'client',medium:'email',stamp:'1'.repeat(64),excerpt:'request',happened:opened,assessment:{state:'open'}}
  const answer:Message={id:'reply',party:'staff',medium:'phone',stamp:'2'.repeat(64),excerpt:'answer',happened:due,assessment:null}
  const bad:Message[]=[
    {...answer,id:'note',medium:'memo'}, {...answer,id:'unverified',medium:'link'},
    {...answer,id:'before',happened:'2027-01-02T01:00Z'}, {...answer,id:'unknown',stamp:''},
  ]
  const ours:Task={...task,party:'us'}
  assert.deepEqual(responseOptions(ours,[incoming,...bad]),[])
  assert.deepEqual(responseOptions({...ours,blocked:true},[incoming,answer]),[])
  assert.deepEqual(responseOptions({...ours,closedAt:due},[incoming,answer]),[])
  const rows=responseOptions(ours,[incoming,...bad,answer])
  assert.deepEqual(rows,[{incoming,answers:[answer]}])
  assert.equal(recordedReply(ours,rows,3,incoming.id,answer.id,false),null)
  assert.equal(recordedReply(ours,rows,3,incoming.id,'note',true),null)
  assert.deepEqual(recordedReply(ours,rows,3,incoming.id,answer.id,true),{
    incoming:incoming.id,incomingVersion:incoming.stamp,outgoing:answer.id,outgoingVersion:answer.stamp,
    revision:3,confirmed:true,
  })
  assert.deepEqual(responseOptions(ours,[{...incoming,assessment:{state:'unneeded'}},answer]),[])
  assert.deepEqual(responseOptions(ours,[{...incoming,assessment:{state:'changed'}},answer]),[])
  assert.deepEqual(responseOptions(ours,[{...incoming,assessment:{state:'matched',replyId:'another'}},answer]),[])
  assert.deepEqual(responseOptions(task,[incoming,answer]),[])
  const factory:Message={...incoming,party:'factory'}
  const external=responseOptions(task,[factory,answer])
  assert.deepEqual(recordedReply(task,external,0,incoming.id,'',true),{
    incoming:incoming.id,incomingVersion:incoming.stamp,confirmed:true,
  })
  assert.equal(recordedReply(task,external,0,incoming.id,answer.id,true),null)
})

test('a first-contact draft carries only the verified order and its public template to the existing talk composer',()=>{
  const d={...details,tasks:[{...task,noticeStatus:'draft' as const}]}
  const c={...source,context:{...source.context,mailReady:true,deliveries:[]}}
  const prepare=(user:Correspondence=c,at:number|null=now)=>{
    const r=reviewRequests(dealId,d,user)[0]
    return prepareFirstContact(dealId,d,user,r,at,now,now,'one',()=>assert.fail('No writes or reload on preparation'))
  }
  const letter=prepare()!
  assert.equal(letter.factoryId,'B')
  assert.equal(letter.address,'b@example.test')
  assert.equal(letter.party,'factory')
  assert.equal(letter.source,task.id)
  assert.match(letter.body,/请/)
  assert.doesNotMatch(letter.body,/Inspect|internal|prototype|a@example|customer|订单金额/)
  assert.equal(prepare(c,null),null)
  assert.equal(prepare(c,now+1),null)
  assert.equal(prepare({...c,records:[record]}),null)
  assert.equal(prepare({...c,context:{...c.context,deliveries:null}}),null)
  assert.equal(prepare({...c,context:{...c.context,mailReady:false}}),null)
  for(const state of ['accepted','unknown','attempting','rejected'] as const){
    const receipt={state,at:due,factoryId:'B',revision:1,party:'factory' as const}
    assert.equal(prepare({...c,context:{...c.context,deliveries:[receipt]}}),null)
    assert.ok(prepare({...c,context:{...c.context,deliveries:[{...receipt,factoryId:'A'}]}}))
  }
})

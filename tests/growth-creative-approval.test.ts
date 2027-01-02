import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import type { StaffScope } from '../src/lib/contracts/work'
import type { CaseCreativeStore } from '../src/lib/growth/case-creative'
import type { CreativeApprovalReader } from '../src/lib/growth/creative-approval'
import type { CreativeAssetReader } from '../src/lib/growth/creative-assets'
import { createCreativeLibrary } from '../src/lib/growth/creative-library'
import { createCaseCreativeHandoff } from '../src/lib/growth/creative-handoff'
import { creativeTicket } from '../src/lib/growth/creative-receipt'
import { AgentExercise } from '../src/lib/growth/engine'
import { SalesFlow } from '../src/lib/growth/sales'
import { accepted, director, event, id, mockPlanner, MockSales, pilot, reviewer } from './fixtures/growth'
import { advertisingDuty, archiveFor, pair } from './fixtures/growth-creative'
import { sales } from './fixtures/standard-cup'

type Assignment=NonNullable<Awaited<ReturnType<CaseCreativeStore['current']>>>
const limits={canPublish:false,canContact:false,canOrder:false,canSpend:false,canApprove:false}
const hold={...limits,state:'hold'},missing={...limits,state:'unconfirmed'}

// Exercise the real handoff and stored assessment against memory only.
// The publication records are independent of the campaign report and grant.
async function adoptedCase(){
  const {left,right,choice}=await pair()
  const live=new MockSales(),campaignId=id(910),dealId=id(911),intake=id(912)
  const draft={...event,eventId:id(913),revision:2,sourceId:id(914),
    lead:{...event.lead,leadId:id(914),version:2}}
  const target={lead:draft.lead,dealId,requestId:intake,evidenceVersion:1}
  const {archive,source:base,store:saved}=archiveFor(live)
  const source={...base,campaignId}
  live.record={...live.record,ref:draft.lead}
  const invalidated=new AbortController().signal,at=live.now()
  let now=at,actor=director,version=1,reportReads=0
  let link:Assignment['link']=null,production:Assignment['campaign']['production']=null
  const ownerDb={async query<T>(sql:string){
    if(sql.startsWith('select floor(extract(epoch'))return {rows:[{at:now} as T]}
    if(sql.includes('d.brand_id is not distinct'))return {rows:[{} as T]}
    if(sql.includes('bao_jobs.work'))return {rows:[{...creativeTicket(draft,sales.actorId,campaignId),
      id:'1',attempts:1,status:'done',lease_until:null,result_id:draft.eventId,matched:true} as T]}
    assert.match(sql,/phase1_lead_growth/)
    return {rows:[{owner:sales.actorId,intakeOwner:sales.actorId,intakeOn:'2027-01-04',
      permission:live.decision,evidenceVersion:1,recordedAt:event.occurredAt,agreed:false} as T]}
  }}
  const medium='web'
  const plan={dealId,campaignId,directorId:director.actorId,revision:1,medium,
    selectedRequestId:choice.baseline,permitId:id(915),permitRevision:1,invalidated}
  const {sku,specRevision,purpose,brandVersion}=choice
  const {clientId,contactId,leadId}=draft.lead
  const permit={sku,specRevision,purpose,brandVersion,dealId,clientId,contactId,leadId,medium,invalidated,
    id:plan.permitId,revision:1,assignment:'marketing',decision:'allowed',validUntil:choice.validUntil,
    use:choice.use,intakeId:intake,evidenceVersion:1,authorizationRevision:1} as const
  const store:CaseCreativeStore={
    async resolve(actor,id){
      return id===dealId?{ownerDb,target,source,event:draft,campaignId,invalidated,
        planning:{actor,reader:{plan:async()=>plan,permit:async()=>permit}}}:null
    },
    async current(_,id){
      return id===campaignId?{writerId:sales.actorId,reviewerId:reviewer.actorId,version,link,
        campaign:{id,revision:1,directorId:director.actorId,invalidated,baseline:left.receipt,
          trial:right.receipt,choice,original:left.original,production}}:null
    },
    async commit(_,expected,decide){
      assert.equal(expected.version,version)
      const change=decide(at)
      if(change.review)await archive.assess(change.review.binding,change.review.assessment)
      version++
      return link=structuredClone(change.link)
    },
    async report(){reportReads++;return null},
  }
  const login=async()=>({actor:actor.actorId,db:{from(){
    return {select(){return this},eq(){return this},async single(){return {data:{role:actor.role},error:null}}}
  }}})
  const desk=(reader?:CreativeApprovalReader,assets?:CreativeAssetReader)=>createCaseCreativeHandoff(store,
    login as unknown as Parameters<typeof createCaseCreativeHandoff>[1],undefined,assets,reader)
  async function save(user:StaffScope,command:Parameters<ReturnType<typeof desk>['save']>[2]){
    actor=user
    const current=await desk().open(dealId)
    assert.ok('version' in current&&current.version,command.action)
    assert.equal((await desk().save(dealId,current.version,command)).state,'saved')
  }
  await save(director,{action:'brief'})
  live.lease={...live.lease!,...creativeTicket(draft,sales.actorId,campaignId)}
  await new SalesFlow(new AgentExercise(pilot),source,mockPlanner,'marketing').prepare(draft,sales)
  production={basedOn:choice,owner:sales,event:draft,source,policy:pilot,previous:null,outcome:null}
  await save(sales,{action:'submit'})
  actor=director
  assert.deepEqual(await desk().publication(dealId),hold)
  await save(reviewer,{action:'adopt',review:accepted})
  const adopted=await store.current(director,campaignId)
  assert.ok(adopted?.link?.stage==='adopted')
  const subject={sku,specRevision,purpose,brandVersion,dealId,clientId,brandId:null,medium,campaignId,revision:1,
    directorId:director.actorId,writerId:sales.actorId,reviewerId:reviewer.actorId,requestId:draft.eventId,
    draftRevision:draft.revision,adoptedVersion:version,adoptedSeal:adopted.link.edition.seal}
  const fromMs=at,untilMs=at+1000
  const permission={subject:structuredClone(subject),id:id(916),revision:2,use:'advertising',
    decision:'allowed',revoked:false,fromMs,untilMs,invalidated:new AbortController().signal} as const
  const appointment={subject:structuredClone(subject),id:id(926),revision:4,use:'advertising',action:'approve',
    actorId:director.actorId,decision:'allowed',revoked:false,fromMs,untilMs,invalidated:new AbortController().signal} as const
  const approvedBy={actorId:director.actorId,appointmentId:id(926),appointmentRevision:4}
  const approval={subject,id:id(917),revision:3,use:'advertising',decision:'approved',approvedAt:at,revoked:false,
    approvedBy,permissionId:permission.id,permissionRevision:permission.revision,fromMs,untilMs,invalidated:new AbortController().signal} as const
  const duty=(approvalRevision:number,permissionRevision:number)=>advertisingDuty({
    subject,approvedAt:at,fromMs,untilMs,appointmentId:id(926),appointmentRevision:4,
    approvalId:id(917),approvalRevision,permissionId:id(916),permissionRevision},()=>now)
  const historical=duty(3,2)
  let reads=0
  const reader:CreativeApprovalReader={
    authority:historical.authority,
    async approval(user,deal,campaign){
      assert.deepEqual([user,deal,campaign],[director,dealId,campaignId])
      reads++
      return approval
    },
    async appointment(user,deal,campaign){
      assert.deepEqual([user,deal,campaign],[director,dealId,campaignId])
      reads++
      return appointment
    },
    async permission(user,deal,campaign){
      assert.deepEqual([user,deal,campaign],[director,dealId,campaignId])
      reads++
      return permission
    },
  }
  actor=director
  return {dealId,desk,approval,permission,appointment,duty,historical,reader,at,untilMs,live,stats:()=>({reads,reportReads}),
    identify:(user:StaffScope)=>{actor=user},clock:(time:number)=>{now=time},
    read:(source=reader)=>desk(source).publication(dealId),snapshot:()=>structuredClone({link,version,row:saved.row})}
}

test('G05/K05 社内採用と広告掲載の照会を分離。本人の一致だけを返し、権限も保存も増やさない',async()=>{
  const x=await adoptedCase()
  const before=x.snapshot()
  assert.equal((await x.desk(x.reader).open(x.dealId)).state,'adopted')
  assert.deepEqual(await x.desk().publication(x.dealId),missing)
  assert.deepEqual(await x.desk(x.reader).publication(id(918)),hold)
  for(const user of [sales,reviewer,{...director,actorId:id(919)}]){
    x.identify(user)
    assert.deepEqual(await x.read(),hold)
  }
  x.identify(director)
  assert.deepEqual(x.stats(),{reads:0,reportReads:1})
  assert.deepEqual(await x.read(),{...limits,state:'matched',medium:'web',purpose:'CREATE',adoptedRevision:2,
    fromMs:x.at,untilMs:x.untilMs})
  assert.deepEqual(x.stats(),{reads:4,reportReads:1})
  assert.deepEqual(x.snapshot(),before)
})

test('掲載承認の決定者と任命を発行元で再読。署名時の対象外、停止、再任、読取中の失効も保留',async()=>{
  const {reader,approval,appointment,permission,read,at,clock}=await adoptedCase()
  const {approvedBy}=approval
  assert.deepEqual(await read({...reader,approval:async()=>({...approval,approvedBy:undefined})}),missing)
  assert.deepEqual(await read({...reader,appointment:undefined}),missing)
  assert.deepEqual(await read({...reader,appointment:async()=>null}),missing)
  for(const change of [{decision:'unknown' as const},{revoked:null}])
    assert.deepEqual(await read({...reader,appointment:async()=>({...appointment,...change})}),missing)
  for(const change of [{actorId:reviewer.actorId},{appointmentId:id(927)},{appointmentRevision:3}]){
    const signed={...approval,approvedBy:{...approvedBy,...change}}
    assert.deepEqual(await read({...reader,approval:async()=>signed}),hold)
  }
  clock(at+4)
  for(const change of [{id:id(928)},{revision:5},{actorId:sales.actorId},{fromMs:at+1},{untilMs:at+4},
    {revoked:true},{decision:'stopped' as const},...[
      {dealId:id(929)},{clientId:id(930)},{medium:'other'},{adoptedSeal:'previous'},{specRevision:id(931)},
    ].map(fields=>({subject:{...appointment.subject,...fields}}))])
    assert.deepEqual(await read({...reader,appointment:async()=>({...appointment,...change})}),hold)
  const stop=new AbortController()
  assert.deepEqual(await read({...reader,appointment:async()=>({...appointment,invalidated:stop.signal}),
    permission:async()=>{stop.abort();return permission}}),hold)
  let first=true
  assert.deepEqual(await read({...reader,appointment:async()=>{
    if(!first)return {...appointment,revision:5}
    first=false
    return appointment
  }}),hold)
  assert.deepEqual(await read({...reader,appointment:async()=>({...appointment,untilMs:at+5}),
    permission:async()=>{clock(at+5);return permission}}),hold)
  assert.equal((await read()).state,'matched')
})

test('K05 | 現行の任命だけでは照合せず、承認当時の直接任命と取消履歴を最後まで確認する',async()=>{
  const x=await adoptedCase(),before=x.snapshot()
  const {reader,read,at,dealId,historical}=x
  x.clock(at+10)
  assert.deepEqual(await read({...reader,authority:undefined}),missing)
  assert.deepEqual(await read({...reader,authority:async()=>null}),missing)
  const original=await historical.authority(director,dealId,x.approval.subject.campaignId)
  assert.ok(original)
  for(const change of [{approvedAt:at-1},{approvalRevision:4},{permissionRevision:3},
    {actor:sales},{actor:{...director,actorId:reviewer.actorId}},{direct:false},
    {appointmentId:id(929)},{appointmentRevision:5},{fromMs:at+1},{untilMs:at+9},
    {subject:{...original.subject,medium:'banner'}},{subject:{...original.subject,adoptedVersion:1}},
    {checkedMs:at+9},{checkedMs:at+11},{withdrawnMs:at},{withdrawnMs:at+5}]){
    assert.deepEqual(await read({...reader,authority:async()=>({...original,...change})}),hold)
  }
  assert.equal((await read()).state,'matched')
  let reads=0
  assert.deepEqual(await read({...reader,appointment:async()=>{
    if(++reads===2)historical.stop.abort()
    return x.appointment
  }}),hold)
  assert.equal(reads,2)
  assert.deepEqual(await read(),hold)
  assert.deepEqual(x.snapshot(),before)
})

test('広告原本の不足は未確認、別案件・旧版・媒体・目的・期間・撤回の不一致は保留',async()=>{
  const {approval,permission,reader,read,at}=await adoptedCase()
  for(const change of [{approval:async()=>null},{permission:async()=>null},
    {approval:async()=>({...approval,revoked:null})},{permission:async()=>({...permission,decision:'unknown' as const})}])
    assert.deepEqual(await read({...reader,...change}),missing)
  for(const change of [{dealId:id(920)},{directorId:id(921)},{clientId:id(922)},{campaignId:id(923)},
    {adoptedVersion:1},{adoptedSeal:'prior'},{requestId:id(924)},{draftRevision:1},
    {medium:'banner'},{purpose:'MANAGE' as const}]){
    const subject={...approval.subject,...change}
    // Agreement between both external sources does not replace the case match.
    assert.deepEqual(await read({approval:async()=>({...approval,subject}),permission:async()=>({...permission,subject})}),hold)
  }
  for(const change of [{fromMs:at-1},{untilMs:at+500},{revoked:true},{revision:3},{decision:'stopped' as const}])
    assert.deepEqual(await read({...reader,permission:async()=>({...permission,...change})}),hold)
  for(const change of [{permissionId:id(925)},{permissionRevision:1},{approvedAt:at-1},{approvedAt:at+1},
    {id:permission.id},{revoked:true},{decision:'rejected' as const}])
    assert.deepEqual(await read({...reader,approval:async()=>({...approval,...change})}),hold)
})

test('掲載照会の終了時に期限到達、担当交替、許可撤回、同版の差替えがあれば保留',async()=>{
  const x=await adoptedCase()
  const {reader,permission,approval,read,clock,untilMs}=x
  clock(untilMs-1)
  assert.equal((await read()).state,'matched')
  assert.deepEqual(await read({...reader,permission:async()=>{clock(untilMs);return permission}}),hold)
  clock(x.at)
  assert.deepEqual(await read({...reader,permission:async()=>{x.identify(reviewer);return permission}}),hold)
  x.identify(director)
  const revoked=new AbortController()
  assert.deepEqual(await read({...reader,approval:async()=>({...approval,invalidated:revoked.signal}),
    permission:async()=>{revoked.abort();return permission}}),hold)
  const changed={...approval}
  assert.deepEqual(await read({...reader,approval:async()=>changed,permission:async()=>{
    changed.subject={...changed.subject,medium:'banner'}
    return permission
  }}),hold)
  assert.deepEqual(await read({...reader,permission:async()=>{x.live.decision='stopped';return permission}}),hold)
})

test('担当照会で写真・動画・3Dの原本と広告許諾、掲載承認を照合。改版後の再承認と撤回を再読',async()=>{
  const x=await adoptedCase(),before=x.snapshot()
  const subject=structuredClone(x.approval.subject)
  const body=(name:string)=>Buffer.from('synthetic-'+name)
  const digest=(name:string)=>createHash('sha256').update(body(name)).digest('hex')
  const files=(['photo','video','3d'] as const).map((kind,i)=>({
    reference:id(931+i),kind,revision:i+1,permissionRevision:4,sha256:digest(kind),
  }))
  let approved=structuredClone(files),permitted=structuredClone(files).reverse()
  let edition=1,readCount=0
  let duty=x.duty(1,1)
  const withdraw=new AbortController()
  const source:CreativeApprovalReader={
    appointment:x.reader.appointment,
    authority:(...args)=>duty.authority(...args),
    async approval(){return {...x.approval,revision:edition,permissionRevision:edition,
      materials:approved,invalidated:withdraw.signal}},
    async permission(){return {...x.permission,revision:edition,materials:permitted}},
  }
  const validUntil=new Date(x.untilMs).toISOString()
  const grants=()=>files.map(f=>({...f,approved:true,validUntil,use:'internal-review' as const}))
  const right=new AbortController()
  const index=new AbortController()
  const name=(f:typeof files[number])=>f.kind==='video'&&f.revision>2?'corrected':f.kind
  const path=(f:typeof files[number])=>x.dealId+'/work/'+f.reference
  let corrupt=false,stopOnRead=false
  // Synthetic staff registry and bytes only. The actual library reader
  // verifies the generation at both ends of every authorised read.
  const db={
    from(table:string){
      let key=''
      return {select(){return this},eq(field:string,value:string){if(field==='id')key=value;return this},
        async single(){
          if(table==='profiles')return {data:{role:'admin'}}
          assert.equal(table,'deal_design_files')
          const f=files.find(i=>i.reference===key)!
          return {data:{id:key,deal_id:x.dealId,storage_path:path(f),version_number:f.revision,
            category:f.kind==='photo'?'photo':'other',file_size_bytes:body(name(f)).length}}
        }}
    },
    async rpc(method:string,{p_id}:{p_id:string}){
      assert.equal(method,'phase1_case_file')
      const f=files.find(i=>i.reference===p_id)!
      return {data:{valid:true,path:path(f),digest:f.sha256,bytes:body(name(f)).length}}
    },
    storage:{from(bucket:string){
      assert.equal(bucket,'bao-work-files')
      return {async download(location:string){
        const f=files.find(i=>path(i)===location)!
        const bytes=body(name(f))
        if(corrupt)bytes[0]++
        if(stopOnRead)withdraw.abort()
        readCount++
        return {data:new Blob([new Uint8Array(bytes)])}
      }}
    }},
  }
  const library=createCreativeLibrary({
    async permissions(){return {subject,actorId:director.actorId,materials:grants(),invalidated:right.signal}},
    async originals(){return {subject,materials:structuredClone(files),invalidated:index.signal}},
  },(async()=>({actor:director.actorId,db})) as unknown as Parameters<typeof createCreativeLibrary>[1])
  const desk=x.desk(source,library)
  const read=()=>desk.publication(x.dealId)
  const matched=()=>({...limits,state:'matched',adoptedRevision:2,medium:'web',purpose:'CREATE',
    fromMs:x.at,untilMs:x.untilMs,materials:files.map(({kind,revision})=>({kind,revision}))})
  assert.deepEqual(await x.desk(source).publication(x.dealId),missing)
  assert.deepEqual(await x.desk(x.reader,library).publication(x.dealId),missing)
  x.identify(reviewer)
  assert.deepEqual(await read(),hold)
  x.identify(director)
  assert.equal(readCount,0)
  assert.deepEqual(await read(),matched())
  assert.equal(readCount,3)
  files[1]={...files[1],revision:3,permissionRevision:5,sha256:digest('corrected')}
  assert.deepEqual(await read(),hold)
  permitted=structuredClone(files)
  assert.deepEqual(await read(),hold)
  approved=structuredClone(files)
  approved[1].permissionRevision--
  assert.deepEqual(await read(),hold)
  assert.equal(readCount,3)
  edition++
  approved=structuredClone(files)
  assert.deepEqual(await read(),hold)
  duty=x.duty(2,2)
  assert.deepEqual(await read(),matched())
  corrupt=true
  assert.deepEqual(await read(),hold)
  corrupt=false
  stopOnRead=true
  const prior=readCount
  assert.deepEqual(await read(),hold)
  assert.deepEqual(await read(),hold)
  assert.equal(readCount,prior+1)
  assert.deepEqual(x.snapshot(),before)
})

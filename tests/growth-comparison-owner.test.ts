import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import type { StaffScope } from '../src/lib/contracts/work'
import { bindingRecord,stableRecord,type Binding,type GrowthArchive,type Saved } from '../src/lib/growth/archive'
import type { CaseCreativeStore } from '../src/lib/growth/case-creative'
import { comparisonEdition,connectComparisonRecords,type ComparisonJournal,type ComparisonRecords } from '../src/lib/growth/comparison-owner'
import { creativeSelection } from '../src/lib/growth/creative-handoff'
import { creativeTicket } from '../src/lib/growth/creative-receipt'
import { renderPlan,type DraftInput } from '../src/lib/growth/editorial'
import { jobFor,type SalesSource } from '../src/lib/growth/sales'
import { accepted,director,event,example,id,pilot,reviewer } from './fixtures/growth'
import { fixedExamples } from './fixtures/growth-comparison'
import { exerciseNow,paperCup,sales } from './fixtures/standard-cup'

type Permission=NonNullable<Awaited<ReturnType<ComparisonRecords['permissions']>>>[number]
type Original=NonNullable<Awaited<ReturnType<ComparisonRecords['original']>>>
type Session=NonNullable<Awaited<ReturnType<ComparisonRecords['current']>>>
type Assigned=NonNullable<Awaited<ReturnType<CaseCreativeStore['current']>>>
const at=Date.parse(exerciseNow),comparisonId=id(3100)
const digest=(value:unknown)=>createHash('sha256').update(stableRecord(value)).digest('hex')
const spec={writerId:sales.actorId,reviewerId:director.actorId,models:['mockOne','mockTwo'],
  knowledge:pilot.knowledge,prompt:pilot.prompt,evaluation:pilot.evaluation} as const
const login=(staff:StaffScope)=>(async()=>({actor:staff.actorId,db:{from:()=>({
  select(){return this},eq(){return this},async single(){return {data:{role:staff.role},error:null}},
})}})) as unknown as ComparisonRecords['writer']

// An already reviewed archive and a separate, pre-approved snapshot.
// No generation, adoption, registration, actual evaluation or training.
function sample(index:number){
  const known=fixedExamples[index],capacityMl=index<3?350:400
  const input:DraftInput={...known.input,capacityMl}
  const purpose=input.purpose??'CREATE'
  const lead={...event.lead,leadId:id(3110+index),version:2}
  const selected={...event,eventId:id(3120+index),lead,sourceId:lead.leadId,revision:lead.version}
  const target={dealId:id(3130+index),requestId:id(3140+index),lead,evidenceVersion:1}
  const product={...paperCup,specRevision:id(3150+index),specification:{...paperCup.specification!,
    fields:{...paperCup.specification!.fields,capacity:capacityMl}}}
  const record={...example,ref:lead,signal:input.signal??'opening',segment:{...example.segment,purpose},
    guide:{...example.guide,audience:purpose,specRevision:product.specRevision}}
  const controller=new AbortController(),invalidated=controller.signal,assignmentPin=new AbortController()
  const campaignId=id(3160+index)
  const job=input.signal?jobFor(selected,sales):creativeTicket(selected,sales.actorId,campaignId)
  const assignment=input.signal?'sales':'marketing'
  const binding:Binding={job,policy:pilot,stamp:stableRecord([record,product]),assignment,
    reviewerId:reviewer.actorId,...(input.signal?{crmTarget:target}:{})}
  const original={requestId:selected.eventId,revision:selected.revision}
  const draft={...original,writerId:sales.actorId,score:null,at,assignment,
    text:renderPlan(input,{topic:input.signal??purpose},false)} as const
  const assessment={...accepted,reviewerId:reviewer.actorId,at,requestId:selected.eventId}
  const saved:Saved={draft,assessment,previous:null,prior:null,attempt:1,
    times:{started:at,finished:at,read:at,recorded:at,handed:null}}
  let stored:Saved|null=structuredClone(saved),reads=0
  async function read(key:Binding){
    assert.equal(bindingRecord(key),bindingRecord(binding))
    reads++
    return structuredClone(stored)
  }
  const archive={read:input.signal?assert.fail:read,
    forCrm(t,actor){
      assert.deepEqual(t,target)
      assert.deepEqual(actor,sales)
      return {async readAssigned(key,verify){
        const pin=await verify({query:assert.fail})
        assert.equal(pin,assignmentPin.signal)
        return read(key)
      }} as ReturnType<NonNullable<GrowthArchive['forCrm']>>
    },
  } as GrowthArchive
  const lease={...job,status:'done' as const,attempts:1,result_id:selected.eventId,lease_until:null}
  const source:SalesSource={archive,authorizationStamp:()=>binding.stamp,now:()=>at,
    async growth(){return 'allowed'},async current(){return {record,product}},async lookup(){return lease},
    ...(input.signal?{crmTarget:target,reviewAssignment:async()=>assignmentPin.signal}:{campaignId})}
  let origin:Original={kind:'sales',source,event:selected,policy:pilot},adoption:string|null=null
  let assigned:Assigned|undefined
  if(!input.signal){
    const receipt=(n:number)=>({requestId:id(n+index),owner:sales,ref:lead,flow:{reviews:[accepted]}})
    const baseline=receipt(3170),trial=receipt(3180)
    const choice={...record.guide,option:'baseline',action:'brief',baseline:baseline.requestId,trial:trial.requestId,
      revision:1,purpose,brandVersion:record.brandVersion,use:record.guide.rights}
    const campaign={id:campaignId,revision:1,directorId:director.actorId,invalidated,baseline,trial,choice,
      original:{source,policy:pilot},production:{source,policy:pilot,owner:sales,event:selected,previous:null,
        basedOn:choice,outcome:null}} as unknown as Assigned['campaign']
    const base={campaign,writerId:sales.actorId,reviewerId:reviewer.actorId,version:4,link:null}
    const series=[target.dealId,target.requestId,selected.eventId,lead.leadId,lead.clientId,lead.contactId,1,1]
    const selection=digest([creativeSelection(base),series])
    const edition={...original,series:digest([lead.leadId,lead.clientId,lead.contactId,pilot]),
      seal:digest([bindingRecord(binding),1,draft,null,at])}
    const step={stage:'adopted',edition,assessment:digest(assessment)} as const
    const link={...step,selection,history:[
      {actorId:director.actorId,at,fromVersion:1,step:{stage:'briefed'}},
      {actorId:sales.actorId,at,fromVersion:2,step:{stage:'submitted',edition}},
      {actorId:reviewer.actorId,at,fromVersion:3,step},
    ]} as const
    assigned={...base,link}
    adoption=stableRecord([target,campaign.revision,assigned.version,link])
    const ownerDb={async query<T>(sql:string){
      const row=sql.includes('bao_jobs.work')?{...lease,id:'1',matched:true}:
        {owner:sales.actorId,intakeOwner:sales.actorId,intakeOn:'2027-01-04',permission:'allowed',
          recordedAt:event.occurredAt,evidenceVersion:1,agreed:false}
      return {rows:[row as T]}
    }}
    origin={kind:'marketing',store:{
      async resolve(){return {campaignId,target,event:selected,source,ownerDb,invalidated}},
      async current(){return assigned??null},async commit(){assert.fail('比較では採用しない')},
    }}
  }
  const permission:Permission={comparisonId,revision:1,spec,use:'blind-comparison',approved:true,invalidated,
    validUntil:'2027-01-06T00:00:00Z',dealId:target.dealId,edition:comparisonEdition(binding,saved,adoption),
    example:{original,revision:1,reference:'private-'+index,sample:{...known,id:'case-'+index,input},
      responses:[{requestId:id(3190+index),revision:1},{requestId:id(3200+index),revision:1}]}}
  return {permission,origin,controller,assignmentPin,saved,record,reads:()=>reads,replace:(value:Saved|null)=>{stored=value},
    clearLink:()=>{if(assigned)assigned={...assigned,link:null}}}
}

function rehearsal(){
  const rows=fixedExamples.map((_,i)=>sample(i))
  const permissions=rows.map(row=>row.permission)
  const examples=structuredClone(permissions.map(p=>p.example))
  const reservations=examples.slice(3).map(e=>({comparisonId,revision:1,reference:e.reference,
    original:e.original,invalidated:new AbortController().signal}))
  let session:Session={plan:{mode:'independent',id:comparisonId,revision:1,spec,examples},
    invalidated:new AbortController().signal,version:1,decisions:[]}
  let onSave=()=>{}
  const records:ComparisonRecords={
    writer:login(sales),async current(){return session},async permissions(){return permissions},
    async reserved(_,key){return reservations.find(r=>r.reference===key)??null},
    async original(_,id){return rows.find(r=>r.permission.example.original.requestId===id)?.origin??null},
    async now(){return at},async commit(_,expected,decide){
      assert.equal(expected.version,session.version)
      onSave()
      const row=decide(at)
      session={...session,version:session.version+1,decisions:[...session.decisions,row]}
      return row
    },
  }
  return {records,rows,permissions,reservations,session:()=>session,beforeSave:(f:()=>void)=>{onSave=f},
    desk:(actor=director)=>connectComparisonRecords(records,login(actor))}
}

test('合成の匿名比較 | 営業の独立審査と制作の採用版を再読し、片方の模擬回答を記録して再開',async()=>{
  const {desk,rows,session}=rehearsal()
  const page=await desk().open(comparisonId)
  assert.ok(page.state==='review'&&page.options.length===2&&page.set==='calibration')
  assert.doesNotMatch(JSON.stringify(page),/mockOne|mockTwo|private-|actorId|reviewerId|requestId|20000000-|10000000-|note|edition/)
  assert.ok(rows.every(row=>row.reads()>0))
  assert.equal((await desk().save(comparisonId,page.version,0,accepted)).state,'saved')
  const again=await desk().open(comparisonId)
  assert.ok(again.state==='review'&&again.completed===1&&!again.modelApproved)
  assert.equal(session().decisions.length,1)
})

test('本人・比較専用許可・未使用予約・原本・採用履歴のいずれが欠けても保留',async()=>{
  assert.equal((await connectComparisonRecords(null,login(director)).open(comparisonId)).state,'hold')
  for(const change of ['担当','許可','未使用','原本','採用','停止','別の受付'] as const){
    const {records,desk,rows,permissions,reservations}=rehearsal()
    if(change==='担当')records.writer=login(reviewer)
    if(change==='許可')permissions[0]={...permissions[0],approved:false}
    if(change==='未使用')reservations.pop()
    if(change==='原本')rows[0].replace(null)
    if(change==='採用')rows[1].clearLink()
    if(change==='停止')rows[0].record.doNotContact=true
    if(change==='別の受付')reservations[0].original=reservations[1].original
    assert.equal((await desk().open(comparisonId)).state,'hold',change)
  }
  const {rows,desk}=rehearsal()
  assert.equal((await desk(reviewer).open(comparisonId)).state,'hold')
  assert.ok(rows.every(row=>row.reads()===0))
})

test('同じ版の審査差替えと保存直前の撤回は採点しない',async()=>{
  const {rows,desk,session,beforeSave}=rehearsal()
  const page=await desk().open(comparisonId)
  assert.ok(page.state==='review')
  const first=rows[0]
  first.replace({...first.saved,assessment:{...first.saved.assessment!,note:'同じ推奨の別の記録'}})
  assert.equal((await desk().open(comparisonId)).state,'hold')
  first.replace(first.saved)
  beforeSave(()=>rows[1].controller.abort())
  assert.equal((await desk().save(comparisonId,page.version,0,accepted)).state,'hold')
  assert.equal(session().decisions.length,0)
})

test('保存を待つ間の営業の審査割当取消と未使用の予約変更を拒否',async()=>{
  for(const change of ['割当','予約']){
    const {rows,reservations,desk,session,beforeSave}=rehearsal()
    const page=await desk().open(comparisonId)
    assert.ok(page.state==='review')
    beforeSave(()=>{
      if(change==='割当')rows[0].assignmentPin.abort()
      else reservations[0].revision++
    })
    assert.equal((await desk().save(comparisonId,page.version,0,accepted)).state,'hold')
    assert.equal(session().decisions.length,0)
  }
})

// Stage a private append on one synthetic owner. No persistence, external
// reviewer, reservation creation or change to an original archive.
function journal(){
  const source=rehearsal()
  let stored=source.session()
  const permission=new AbortController()
  const control={reviewer:director as StaffScope,lose:false,at,append:0,commits:0,
    before:()=>{},stage:(row:Session)=>row,finish:()=>{}}
  const {writer,permissions,reserved,original,now}=source.records
  const reads={writer,permissions,reserved,original,now}
  const records:ComparisonJournal={...reads,async current(){return stored},
    async transaction(actor,id,run){
      assert.deepEqual(actor,director)
      assert.equal(id,comparisonId)
      const prior=stored
      let pending=prior
      control.before()
      const validate=await run({...reads,invalidated:permission.signal,
        reviewer:()=>login(control.reviewer)(),async current(){return pending},
        async append(version,entry){
          assert.equal(version,prior.version)
          assert.equal(pending,prior)
          control.append++
          pending=control.stage({...prior,version:version+1,decisions:[...prior.decisions,structuredClone(entry)]})
        },
      })
      control.finish()
      validate(control.at)
      assert.equal(stored,prior)
      stored=pending
      control.commits++
      if(control.lose)throw Error('合成の保存応答喪失')
    },
  }
  return {...source,permission,control,stored:()=>stored,open:(actor=director)=>connectComparisonRecords(records,login(actor))}
}

test('比較の保存 | 応答が途切れても本人だけが確定済みの判断と版から続行し、同じ版では再登録しない',async()=>{
  const {open,stored,control}=journal()
  const first=await open().open(comparisonId)
  assert.ok(first.state==='review')
  control.lose=true
  assert.deepEqual(await open().save(comparisonId,first.version,0,accepted),
    {state:'unconfirmed',action:'open',modelApproved:false})
  assert.equal((await open(reviewer).open(comparisonId)).state,'hold')
  assert.equal((await open().save(comparisonId,first.version,0,accepted)).state,'hold')
  const second=await open().open(comparisonId)
  assert.ok(second.state==='review'&&second.completed===1&&second.version!==first.version)
  assert.doesNotMatch(JSON.stringify(second),/mockOne|mockTwo|private-|actorId|requestId|edition|note|reviewerId/)
  const prior=structuredClone(stored().decisions[0])
  assert.deepEqual(prior.review,accepted)
  control.lose=false
  assert.deepEqual(await open().save(comparisonId,second.version,1,accepted),
    {state:'saved',action:'open',modelApproved:false})
  assert.deepEqual([control.append,control.commits,stored().version,stored().decisions.length],[2,2,3,2])
  assert.deepEqual(stored().decisions[0],prior)
})

test('比較の保存 | 既存の判断、原本、許可、審査担当、未使用予約のどれが変わっても確定しない',async()=>{
  type Context=ReturnType<typeof journal>
  const changes:Record<string,(c:Context)=>void>={
    reviewer:c=>c.control.before=()=>{c.control.reviewer=reviewer},
    otherRound:c=>c.control.before=()=>{c.reservations[0].comparisonId=id(3250)},
    archive:c=>c.control.stage=row=>{c.rows[0].replace(null);return row},
    reason:c=>c.control.stage=row=>({...row,decisions:row.decisions.map(entry=>({...entry,
      review:{...entry.review,note:'合成・異なる審査理由'}}))}),
    assignment:c=>c.control.finish=()=>c.permission.abort(),
    originalReview:c=>c.control.finish=()=>c.rows[0].assignmentPin.abort(),
    approval:c=>c.control.finish=()=>{c.permissions[1]={...c.permissions[1],approved:false}},
    reservation:c=>c.control.finish=()=>{c.reservations[0].revision++},
    expired:c=>c.control.at=Date.parse('2027-01-07T00:00:00Z'),
  }
  for(const [label,change] of Object.entries(changes)){
    const c=journal()
    const view=await c.open().open(comparisonId)
    assert.ok(view.state==='review')
    change(c)
    const saved=await c.open().save(comparisonId,view.version,0,accepted)
    const initial=label==='reviewer'||label==='otherRound'
    assert.equal(saved.state,initial?'hold':'unconfirmed',label)
    assert.deepEqual([c.control.append,c.control.commits,c.stored().version,c.stored().decisions.length],
      [initial?0:1,0,1,0],label)
  }
})

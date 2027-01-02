import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'
import { stableRecord } from '../src/lib/growth/archive'
import { checkCreativeAssets } from '../src/lib/growth/creative-assets'
import { createCreativeLibrary, type CreativeLibraryRecords } from '../src/lib/growth/creative-library'

// No network or file system. Match the #9 staff-file projection, including
// work_stamp's generation verdict, and use independent synthetic grants.
const id=(n:number)=>'10000000-0000-4000-8000-'+String(n).padStart(12,'0')
const reviewer={actorId:id(2),role:'admin'} as const
const writerId=id(3),directorId=id(4),dealId=id(5),clientId=id(6),campaignId=id(7),requestId=id(8)
const at=Date.parse('2027-01-01T00:00:00Z'),validUntil='2027-01-10T00:00:00Z'
const choice={sku:'EXAMPLE',specRevision:id(9),purpose:'CREATE' as const,brandVersion:'guide-1'}
const medium='sample',seal='e'.repeat(64)
const subject={...choice,medium,brandId:null,dealId,clientId,campaignId,requestId,directorId,writerId,
  reviewerId:reviewer.actorId,adoptedSeal:seal,revision:3,draftRevision:2,adoptedVersion:7}
type Arguments=Parameters<typeof checkCreativeAssets>

function exercise(kind:'photo'|'video'|'3d'='photo'){
  const reference=id(10),bytes=Buffer.from('synthetic-'+kind)
  const sha256=createHash('sha256').update(bytes).digest('hex')
  const item={reference,permissionRevision:4,revision:5,sha256,kind}
  const grant=new AbortController(),library=new AbortController()
  const rights={actorId:reviewer.actorId,subject:structuredClone(subject),invalidated:grant.signal,
    materials:[{...item,approved:true,validUntil,use:'internal-review' as const}]}
  const index={subject:structuredClone(subject),invalidated:library.signal,materials:[{...item}]}
  const records:CreativeLibraryRecords={
    async permissions(){return rights},async originals(){return index},
  }
  const path=dealId+'/work/'+reference
  const file={id:reference,deal_id:dealId,storage_path:path,category:kind==='photo'?'photo':'other',
    version_number:5,file_size_bytes:bytes.length}
  const info={valid:true,path,digest:sha256,bytes:bytes.length}
  const state={actor:reviewer.actorId,role:'admin',at,bytes,lookups:0,downloads:0,after:()=>{}}
  const db={
    from(table:string){
      const where:Record<string,string>={}
      return {
        select(){return this},eq(field:string,value:string){where[field]=value;return this},
        async single(){
          if(table==='profiles'){
            assert.deepEqual(where,{id:reviewer.actorId})
            return {data:{role:state.role},error:null}
          }
          assert.equal(table,'deal_design_files')
          assert.deepEqual(where,{deal_id:dealId,id:reference})
          return {data:structuredClone(file),error:null}
        },
      }
    },
    async rpc(name:string,params:unknown){
      assert.equal(name,'phase1_case_file')
      assert.deepEqual(params,{p_id:reference})
      state.lookups++
      return {data:structuredClone(info),error:null}
    },
    storage:{from(bucket:string){
      assert.equal(bucket,'bao-work-files')
      return {async download(key:string){
        assert.equal(key,path)
        state.downloads++
        state.after()
        return {data:new Blob([new Uint8Array(state.bytes)]),error:null}
      }}
    }},
  }
  type Session=NonNullable<Parameters<typeof createCreativeLibrary>[1]>
  const login=(async()=>({actor:state.actor,db})) as unknown as Session
  const assets=createCreativeLibrary(records,login)
  const record={evidence:{brand_id:null}},product={sku:choice.sku}
  const scope={target:{dealId,lead:{clientId}},source:{current:async()=>({record,product})},
    ownerDb:{async query(sql:string){
      if(sql.includes('clock_timestamp()'))return {rows:[{at:state.at}]}
      assert.ok(sql.includes('phase1_lead_evidence'))
      return {rows:[{}]}
    }}} as unknown as Arguments[2]
  const assigned={writerId,reviewerId:reviewer.actorId,version:7,campaign:{choice:{...choice,validUntil},
    directorId,id:campaignId,revision:3},link:{stage:'adopted',edition:{requestId,revision:2,seal}}} as unknown as Arguments[3]
  const inspect=(reader=assets)=>checkCreativeAssets(reader,reviewer,scope,assigned,
    stableRecord([record,product]),{medium,validUntil})
  return {inspect,state,grant,rights,index,info,file,assets,library,records,
    connect:(source:CreativeLibraryRecords)=>createCreativeLibrary(source,login)}
}

test('private staff generation, grant and bytes must match the adopted edition for this reviewer',async()=>{
  for(const kind of ['photo','video','3d'] as const){
    const {inspect,state,assets,index,grant}=exercise(kind)
    await assert.rejects(assets.content(reviewer,index,index.materials[0]))
    assert.equal(state.downloads,0)
    const confirm=await inspect()
    assert.deepEqual(confirm(at),{state:'available',use:'internal-review',adoptedRevision:2,
      validUntil,materials:[{kind,revision:5}]})
    assert.deepEqual([state.downloads,state.lookups],[1,2])
    grant.abort()
    assert.throws(()=>confirm(at))
  }
})

test('a missing or unrelated grant, foreign file or production attachment stops before download',async()=>{
  const empty=exercise()
  await assert.rejects(empty.inspect(createCreativeLibrary(null)))
  for(const change of [
    ({state})=>state.actor=writerId,({state})=>state.role='sales',({rights})=>rights.actorId=directorId,
    ({rights})=>rights.subject.clientId=id(88),({rights})=>rights.materials[0].approved=false,
    ({index})=>index.materials[0].permissionRevision=3,({index})=>index.subject.adoptedVersion++,
    ({file})=>file.deal_id=id(99),({file})=>file.category='intake_artwork',({file})=>file.category='sample_r1',
    ({file})=>file.category='ship_done',({info})=>info.path=info.path.replace('/work/','/mail/'),
    ({info})=>info.valid=false,({file})=>file.version_number++,({grant})=>grant.abort(),
  ] satisfies ((x:ReturnType<typeof exercise>)=>unknown)[]){
    const x=exercise()
    change(x)
    await assert.rejects(x.inspect())
    assert.equal(x.state.downloads,0)
  }
})

test('same size substitute, restored generation, expiry and withdrawal during review all stop',async()=>{
  for(const change of [
    ({state})=>state.bytes[0]++,({info})=>info.valid=false,({file})=>file.version_number++,
    ({state})=>state.actor=directorId,({state})=>state.at=Date.parse(validUntil),({grant})=>grant.abort(),
    ({library})=>library.abort(),
  ] satisfies ((x:ReturnType<typeof exercise>)=>unknown)[]){
    const x=exercise()
    x.state.after=()=>change(x)
    await assert.rejects(x.inspect())
    assert.equal(x.state.downloads,1)
  }
})

// The product owner supplies only a restriction on this exact manuscript.
// The historical grant and the separate use decision both remain revocable.
function restricted(){
  const x=exercise('video')
  const cancelled=new AbortController(),until=new Date(at+1000).toISOString()
  const selected={...structuredClone({subject:x.rights.subject,materials:x.rights.materials}),
    actorId:reviewer.actorId,invalidated:cancelled.signal}
  selected.materials[0].validUntil=until
  const counts={uses:0,files:0}
  let current:typeof selected|null=selected
  const source:CreativeLibraryRecords={
    ...x.records,
    async reviewUse(actor,deal,campaign,right){
      assert.deepEqual([actor,deal,campaign],[reviewer,dealId,campaignId])
      assert.equal(right,x.rights)
      counts.uses++
      return current
    },
    async originals(...key){counts.files++;return x.records.originals(...key)},
  }
  const library=x.connect(source)
  return {...x,selected,cancelled,source,counts,until,open:()=>x.inspect(library),
    replace:(row:typeof current|null)=>{current=row}}
}

test('K02 素材の利用期間で社内審査を制限。元の許可と商品側の利用記録の双方を最後まで照合',async()=>{
  for(const stop of ['grant','cancelled'] as const){
    const x=restricted()
    const confirm=await x.open()
    assert.deepEqual(confirm(at),{state:'available',use:'internal-review',adoptedRevision:2,validUntil:x.until,
      materials:[{kind:'video',revision:5}]})
    assert.deepEqual(x.counts,{uses:3,files:1})
    assert.equal(x.state.downloads,1)
    assert.throws(()=>confirm(Date.parse(x.until)))
    x[stop].abort()
    assert.throws(()=>confirm(at))
  }
  const x=restricted()
  x.state.after=()=>x.cancelled.abort()
  await assert.rejects(x.open())
  assert.equal(x.state.downloads,1)
})

test('K02 取消通知がなくても、登録資料を開く直前と返す直前に商品側の同じ版と利用期限を確認',async()=>{
  const before=restricted()
  const original=before.source.originals
  before.source.originals=async(...args)=>{
    before.replace(null)
    return original(...args)
  }
  await assert.rejects(before.open())
  assert.deepEqual([before.counts.uses,before.state.downloads,before.cancelled.signal.aborted],[2,0,false])

  for(const change of ['withdrawn','viewer','revision','deadline','current']){
    const x=restricted(),live=new AbortController()
    const next={...x.selected,materials:[{...x.selected.materials[0]}],invalidated:live.signal}
    if(change==='viewer')next.actorId=directorId
    if(change==='revision')next.materials[0].permissionRevision++
    if(change==='deadline')next.materials[0].validUntil=new Date(at+500).toISOString()
    x.state.after=()=>x.replace(change==='withdrawn'?null:next)
    if(change==='current'){
      const confirm=await x.open()
      assert.equal(confirm(at).validUntil,x.until)
      live.abort()
      assert.throws(()=>confirm(at))
    }else await assert.rejects(x.open(),change)
    assert.deepEqual([x.counts.uses,x.state.downloads,x.cancelled.signal.aborted],[3,1,false])
  }
  const generic=restricted()
  await generic.inspect({...generic.source,async content(_actor,_files,_item,verify){
    await verify?.()
    return (async function*(){yield generic.state.bytes})()
  }})
  assert.equal(generic.counts.uses,1)
})

test('K02 利用記録なし・別人・旧採用版・不一致・期限延長は原本を開く前に保留',async()=>{
  for(const mutate of [
    x=>x.selected.actorId=directorId,x=>x.selected.subject.adoptedVersion++,
    x=>x.selected.subject.adoptedSeal='a'.repeat(64),x=>x.selected.subject.specRevision=id(80),
    x=>x.selected.materials[0].revision++,x=>x.selected.materials[0].permissionRevision++,
    x=>x.selected.materials[0].sha256='b'.repeat(64),x=>x.selected.materials[0].reference=id(81),
    x=>x.selected.materials[0].validUntil='2027-01-11T00:00:00Z',
    x=>x.selected.materials.push({...x.selected.materials[0]}),
    x=>x.rights.materials.push({...x.rights.materials[0],reference:id(82)}),
    x=>Object.assign(x.selected.materials[0],{use:'advertising'}),
    x=>x.cancelled.abort(),x=>delete x.source.reviewUse,x=>x.source.reviewUse=async()=>null,
    x=>x.rights.materials[0].approved=false,
  ] satisfies ((x:ReturnType<typeof restricted>)=>unknown)[]){
    const x=restricted()
    mutate(x)
    await assert.rejects(x.open())
    assert.deepEqual([x.counts.files,x.state.downloads],[0,0])
  }
  const x=exercise()
  await assert.rejects(x.inspect(x.connect({...x.records,reviewUse:null})))
  await assert.rejects(x.inspect(x.connect({...x.records,reviewUse:async()=>null})))
  assert.equal(x.state.downloads,0)
})

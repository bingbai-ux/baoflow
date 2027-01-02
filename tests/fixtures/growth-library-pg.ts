// Only the existing --creative-revision sandbox supplies these logins.
// Registration uses the staff RPCs and the uploader's own Storage session.
import assert from 'node:assert/strict'
import { createHash,randomUUID } from 'node:crypto'
import type { StaffScope } from '../../src/lib/contracts/work'
import type { CreativeAssetReader } from '../../src/lib/growth/creative-assets'
import { createCreativeLibrary, type CreativeLibraryRecords } from '../../src/lib/growth/creative-library'
import { canonicalId } from '../../src/lib/growth/lead'
import { director,reviewer } from './growth'
import { sales } from './standard-cup'

type Login=NonNullable<Parameters<typeof createCreativeLibrary>[1]>
type Subject=NonNullable<Awaited<ReturnType<CreativeLibraryRecords['originals']>>>['subject']
type Inspect=(login:Login,actor:StaffScope,assets:CreativeAssetReader)=>Promise<unknown>

async function register(operator:Login,dealId:string){
  const owner=await operator()
  assert.ok(owner&&owner.actor===sales.actorId&&canonicalId(dealId))
  const {db}=owner
  // Same one-pixel test image as phase1-staff-files. No file or URL input.
  const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==','base64')
  const digest=createHash('sha256').update(png).digest('hex')
  const request={p_deal:dealId,p_request:randomUUID(),p_attributes:{name:'exercise-internal.png',type:'image/png',
    category:'photo',extension:'png',size:png.length,digest,comment:null}}
  const plan=()=>db.rpc('phase1_plan_staff_file',request)
  const {data:slot,error}=await plan()
  assert.ok(!error&&slot&&canonicalId(slot.id)&&slot.actor===owner.actor&&slot.complete===false&&
    slot.stamp===null&&slot.path===dealId+'/work/'+slot.id)
  const bucket=db.storage.from('bao-work-files')
  const upload=await bucket.upload(slot.path,png,{contentType:'application/octet-stream',metadata:{sha256:digest},upsert:false})
  assert.ok(!upload.error&&upload.data?.path===slot.path)
  const pinned=await plan()
  const current=pinned.data
  assert.ok(!pinned.error&&current?.id===slot.id&&current.actor===owner.actor&&current.path===slot.path&&
    current.complete===false&&canonicalId(current.stamp?.object)&&current.stamp.generation)
  const stored=await bucket.download(slot.path)
  assert.ok(!stored.error&&stored.data?.size===png.length&&
    createHash('sha256').update(new Uint8Array(await stored.data.arrayBuffer())).digest('hex')===digest)
  const committed=await db.rpc('phase1_commit_staff_file',{p_id:slot.id,p_digest:digest,p_stamp:current.stamp,p_restore_version:null})
  const file=committed.data
  assert.ok(!committed.error&&file?.id===slot.id&&file.deal_id===dealId&&file.category==='photo'&&
    file.storage_path===slot.path&&file.file_size_bytes===png.length&&Number.isSafeInteger(file.version_number)&&file.version_number>0)
  return {reference:slot.id as string,revision:file.version_number as number,sha256:digest}
}

export async function verifyStaffLibrary(subject:Subject,validUntil:string,
  {operator,admin,manager}:{operator:Login;admin:Login;manager:Login},inspect:Inspect){
  assert.ok(process.env.BAO_TEST_STACK==='isolated'&&process.argv.length===3&&
    process.argv[1].endsWith('/tests/growth-postgres.integration.mjs')&&process.argv[2]==='--creative-revision')
  assert.deepEqual([subject.writerId,subject.reviewerId,subject.directorId],[sales.actorId,reviewer.actorId,director.actorId])
  const file=await register(operator,subject.dealId)
  // Only the association with this adoption and the reviewer-specific
  // permission are synthetic. The edition and bytes must exist in #9.
  const revoked=new AbortController(),index=new AbortController()
  const grant={subject:structuredClone(subject),actorId:reviewer.actorId,invalidated:revoked.signal,
    materials:[{...file,permissionRevision:1,kind:'photo',use:'internal-review',approved:true,validUntil}]} as const
  const enrolled={subject:structuredClone(subject),invalidated:index.signal,
    materials:[{...file,permissionRevision:1,kind:'photo'}]} as const
  const checked:string[]=[]
  let reads=0
  const originals:CreativeLibraryRecords={
    async permissions(actor,deal,campaign){
      assert.deepEqual([deal,campaign],[subject.dealId,subject.campaignId])
      checked.push(actor.actorId)
      return actor.actorId===reviewer.actorId?grant:null
    },
    async originals(actor,deal,campaign){
      assert.deepEqual([actor,deal,campaign],[reviewer,subject.dealId,subject.campaignId])
      reads++
      return enrolled
    },
  }
  const open=(login:Login,actor:StaffScope)=>inspect(login,actor,createCreativeLibrary(originals,login))
  const limits={canPrint:false,canReuse:false,canSpend:false,canOrder:false,canPublish:false,canContact:false}
  const held={...limits,state:'hold'}
  assert.deepEqual(await open(manager,director),held)
  assert.equal(reads,0)
  assert.deepEqual(await open(admin,reviewer),{...limits,state:'available',use:'internal-review',validUntil,
    adoptedRevision:subject.draftRevision,materials:[{kind:'photo',revision:file.revision}]})
  revoked.abort()
  assert.deepEqual(await open(admin,reviewer),held)
  assert.equal(reads,1)
  assert.deepEqual(checked,[director.actorId,reviewer.actorId,reviewer.actorId])
}

// The private work-file registry proves the stored bytes and generation. It
// has no campaign assignment, medium licence or per-person review grant.
import type { StaffScope } from '../contracts/work'
import { staffForLeads } from '../leads/repository'
import { stableRecord } from './archive'
import { verifyLibraryRead, type CreativeAssetReader } from './creative-assets'
import { canonicalId } from './lead'

type Login=typeof staffForLeads
type Db=NonNullable<Awaited<ReturnType<Login>>>['db']
type Files=NonNullable<Awaited<ReturnType<CreativeAssetReader['originals']>>>
type FileRef=Files['materials'][number]
// Both independent publications must use the registered file UUID as
// reference and version_number as revision. Withdrawal or a new edition
// invalidates the old signal even if the same file is later restored.
export type CreativeLibraryRecords=Pick<CreativeAssetReader,'permissions'|'originals'|'reviewUse'>
function check(ok:unknown):asserts ok{
  if(!ok)throw Error('社内審査用の登録資料と閲覧権限を確認してください')
}
const same=(a:unknown,b:unknown)=>stableRecord(a)===stableRecord(b)

async function registered(db:Db,dealId:string,item:FileRef){
  const id=item.reference
  check(canonicalId(dealId)&&canonicalId(id))
  const path=dealId+'/work/'+id
  const {data:file,error}=await db.from('deal_design_files')
    .select('id,deal_id,storage_path,category,version_number,file_size_bytes')
    .eq('deal_id',dealId).eq('id',id).single()
  // Never fall back to mail, public gallery URLs, QC, proof or sample slots.
  check(!error&&file?.id===id&&file.deal_id===dealId&&file.storage_path===path&&
    (file.category==='photo'||file.category==='other')&&file.version_number===item.revision)
  // #9 checks that the saved object ID and generation still match the
  // private bucket in bao_files.work_stamp. A restore changes version_number.
  const current=await db.rpc('phase1_case_file',{p_id:id})
  const info=current.data
  check(!current.error&&info?.valid===true&&info.path===path&&info.digest===item.sha256&&
    Number.isSafeInteger(info.bytes)&&info.bytes>0&&info.bytes<=52428800&&info.bytes===file.file_size_bytes)
  return {path,size:info.bytes,category:file.category}
}

/** Bind only on the server as AssignedCreative.assets. The authenticated
 * viewer opens the bytes, not the writer connection used for CRM evidence. */
export function createCreativeLibrary(records:CreativeLibraryRecords|null,identify:Login=staffForLeads):CreativeAssetReader{
  const configured=records&&'reviewUse' in records
  const review=records?.reviewUse
  const bound=review?.bind(records)
  async function session(actor:StaffScope){
    check(typeof window==='undefined'&&canonicalId(actor.actorId)&&(actor.role==='admin'||actor.role==='sales'))
    const person=await identify()
    check(person&&person.actor===actor.actorId)
    const profile=await person.db.from('profiles').select('role').eq('id',person.actor).single()
    check(!profile.error&&profile.data?.role===actor.role)
    return person.db
  }
  return {
    // Preserve the exact optional registration across the whole read.
    // Losing a required product reader must not reopen the ordinary grant.
    get reviewUse(){
      if(!records||!configured&&!('reviewUse' in records))return undefined
      return configured&&records.reviewUse===review?bound??null:null
    },
    async permissions(actor,dealId,campaignId){
      if(!records)return null
      await session(actor)
      return records.permissions(actor,dealId,campaignId)
    },
    async originals(actor,dealId,campaignId){
      if(!records)return null
      await session(actor)
      return records.originals(actor,dealId,campaignId)
    },
    async content(actor,files,item,verify){
      // checkCreativeAssets verifies the entire selected set, deadlines
      // against the DB clock, and the SHA-256 of these bytes before use.
      const confirm=verifyLibraryRead(this,actor,files,item,verify)
      const {dealId}=files.subject
      const db=await session(actor)
      const source=await registered(db,dealId,item)
      await confirm()
      const download=await db.storage.from('bao-work-files').download(source.path)
      const blob=download.data
      check(!download.error&&blob&&blob.size===source.size)
      const bytes=new Uint8Array(await blob.arrayBuffer())
      check(bytes.length===source.size)
      check(same(source,await registered(await session(actor),dealId,item)))
      await confirm()
      return (async function*(){yield bytes})()
    },
  }
}

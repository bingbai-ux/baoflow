import { artworkDigest, artworkId, type Proof } from '../process/artwork'

const id=(value:unknown):value is string=>typeof value==='string'&&artworkId.test(value)
const text=(value:unknown):value is string=>typeof value==='string'&&!!value.trim()

// #9 trims the multipart field before comparing the stored label. A lone
// surrogate or a non-CRLF line break would arrive as a different string.
export function versionLabel(value:unknown){
  if(!text(value))return null
  const label=value.trim()
  if(label.length>80 || /:\/\/|[<>]/.test(label) || !label.isWellFormed() ||
    label.includes('\0') || label.replace(/\r\n?|\n/g,'\r\n')!==label)return null
  return label
}

// Preserve PostgreSQL microseconds when comparing the replies and their replacement.
function instant(value:string){
  const parts=typeof value==='string' && /^(\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d)(?:\.(\d{1,6}))?(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(value)
  if(!parts)return NaN
  const day=value.slice(0,10),time=Date.parse(parts[1]+parts[3])*1000+Number((parts[2]??'').padEnd(6,'0'))
  return Number.isSafeInteger(time) && new Date(day).toISOString().slice(0,10)===day?time:NaN
}

// #9 returns newest first. Only a returned proof can have a successor.
export function checkHistory(history:Proof['history']):'missing'|'duplicate'|'changed'|null{
  const ids=new Set<string>(),versions=new Set<string>()
  let next=Infinity
  for(const file of history){
    if(!id(file?.id)||!text(file.version)||versionLabel(file.version)!==file.version||
      typeof file.digest!=='string'||!artworkDigest.test(file.digest)||!Array.isArray(file.decisions))return 'missing'
    if(ids.has(file.id)||versions.has(file.version))return 'duplicate'
    const at=instant(file.at)
    if(!Number.isFinite(at))return 'missing'
    if(at>=next)return 'changed'
    const parties=new Set<string>()
    let last=at,returned=false
    for(const decision of file.decisions){
      if(!decision || !['client','factory'].includes(decision.party) ||
        !['approve','return'].includes(decision.verdict)||!text(decision.basis))return 'missing'
      if(parties.has(decision.party))return 'duplicate'
      const when=instant(decision.at)
      if(!Number.isFinite(when))return 'missing'
      if(returned || when<last || when>next)return 'changed'
      parties.add(decision.party)
      last=when
      returned=decision.verdict==='return'
    }
    if(ids.size && !returned)return 'changed'
    ids.add(file.id)
    versions.add(file.version)
    next=at
  }
  return null
}

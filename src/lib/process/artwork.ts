// No network or database dependencies. These checks also apply to direct requests.
export const MAX_ARTWORK_BYTES = 4 * 1024 * 1024
export const artworkId = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/
export const artworkDigest = /^[a-f0-9]{64}$/
export const artworkTypes = {pdf:'application/pdf',png:'image/png',jpg:'image/jpeg'} as const
export function artworkFormat(bytes:Uint8Array, mime?:string) {
  if(bytes.length<16||bytes.length>MAX_ARTWORK_BYTES) return null
  const start=(...prefix:number[])=>prefix.every((n,i)=>bytes[i]===n)
  const end=(...suffix:number[])=>suffix.every((n,i)=>bytes[bytes.length-suffix.length+i]===n)
  let format:keyof typeof artworkTypes|null=null
  if(start(137,80,78,71,13,10,26,10)&&end(73,69,78,68,174,66,96,130)) format='png'
  if(start(255,216,255)&&end(255,217)) format='jpg'
  if(start(37,80,68,70,45)){
    // Reject common embedded actions and encrypted documents. Never render an
    // uploaded document as HTML or inline inside the application's origin.
    const source=new TextDecoder('latin1').decode(bytes)
    if(!/%%EOF\s*$/.test(source)||/\/(?:JavaScript|JS|OpenAction|Launch|EmbeddedFile|RichMedia|XFA|SubmitForm|Encrypt|AA)\b/i.test(source))return null
    format='pdf'
  }
  return format&&(mime===undefined||mime===artworkTypes[format])?format:null
}
export type Drawing = {id:string; version:string; sha256:string}
export type DocumentScope = {dealId:string; variantId:string; revision:string; orderId:string|null}
export interface Proof extends DocumentScope {
  orderId:string
  label:string
  role:'staff'|'factory'|'client'
  started:boolean
  diagram:Drawing|null
  history:Array<{
    id:string;version:string;digest:string;at:string
    decisions:Array<{party:'factory'|'client';verdict:'approve'|'return';basis:string;at:string}>
  }>
}
export function proofState(row:Proof){
  const latest=row.history[0]
  const returned=!!latest?.decisions.some(d=>d.verdict==='return')
  const waiting=(['client','factory'] as const).filter(role=>!latest?.decisions.some(d=>d.party===role&&d.verdict==='approve'))
  const canUpload=!row.started&&(!latest||returned)
  return {latest,returned,waiting,canUpload,
    complete:!!latest&&!returned&&waiting.length===0,
    canReview:!!latest&&!returned&&!row.started&&row.role!=='staff'&&waiting.some(p=>p===row.role)}
}

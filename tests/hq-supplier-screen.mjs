// Disposable, signed-in two-order exercise only. No route, payment command
// or browser parameter can select an owner, journal or approval.
import {closeSync,constants,fstatSync,lstatSync,openSync,readFileSync,unlinkSync,writeFileSync} from 'node:fs'
import {issuerPath} from './hq-portal-issuer.mjs'
import {SettlementCheck as OwnerCheck} from '../src/lib/finance/settlement-check.tsx'
import {stableSnapshot} from '../src/lib/finance/check.ts'
import {todayInJapan} from '../src/lib/process/stages.ts'

const path=()=>issuerPath()+'-supplier'
const same=(a,b)=>stableSnapshot(a)===stableSnapshot(b)
const settlementParts=['file','destination','decision','authority','lookup','bank']
const closingParts=['approvals','periods','corrections']
function check(ok){
  if(!ok)throw Error('Expected a private, current two-order supplier exercise')
}
function content(file,expected){
  const fd=openSync(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
  try{
    const stat=fstatSync(fd)
    check(stat.isFile()&&stat.nlink===1&&stat.uid===process.getuid?.()&&(stat.mode&0o777)===0o600&&
      stat.size>0&&stat.size<=100000&&stat.dev===expected.dev&&stat.ino===expected.ino&&
      stat.ctimeMs===expected.ctimeMs&&stat.size===expected.size)
    const text=readFileSync(fd,'utf8')
    check(Buffer.byteLength(text)===stat.size)
    return text
  }finally{closeSync(fd)}
}

// Snapshot the already checked, synthetic documents. Never infer the second
// approval from the posted entries. Signals belong to the original process.
async function capture(owner,names,asOf){
  const parts=new Map()
  for(const name of names){
    // Only the original request key selects the independent source.
    const file=parts.get('file')
    const entry=name==='authority'?await owner.authority(file.key,file.requests[0],asOf):await owner[name]()
    check(entry)
    const {invalidated,...value}=entry
    check(invalidated instanceof AbortSignal&&!invalidated.aborted)
    parts.set(name,value)
  }
  return Object.fromEntries(parts)
}
function validate({version,asOf,ref,rows,complete}){
  check(version===1&&asOf===todayInJapan()&&typeof complete==='boolean'&&rows.length===2&&
    new Set(rows.map(r=>r.settlement.file.key.orderId)).size===2)
  for(const [i,{settlement,closing}] of rows.entries()){
    const {file,decision,bank}=settlement,{key,record,invoiceDigest}=file
    const {orderId,termsId,supplierId}=key
    const requestId='synthetic-request-'+orderId
    check(orderId&&termsId&&supplierId&&same(key,{...ref,orderId,termsId,supplierId})&&
      settlementParts.every(name=>same(settlement[name].key,key))&&
      same(file.requests,[requestId])&&record.intent.requestId===requestId&&
      record.bill.invoiceId==='synthetic-invoice-'+orderId&&record.bill.version===1&&
      record.bill.digest===invoiceDigest&&decision.asOf===asOf&&decision.requestId===requestId&&
      decision.accountRevision===file.accountRevision&&decision.termsVersion>0&&
      settlement.authority.asOf===asOf&&settlement.authority.requestId===requestId&&
      settlement.lookup.current.revision===bank.debit.version&&
      bank.officeId==='synthetic-books'&&bank.debit.requestId===requestId)
    if(!complete&&i===1){check(closing===null);continue}
    const invoice={...key,kind:'supplier-settlement',invoiceId:record.bill.invoiceId,invoiceVersion:1,invoiceDigest}
    check(closingParts.every(name=>same(closing[name].key,invoice)&&closing[name].asOf===asOf&&
      closing[name].officeId===bank.officeId&&closing[name].complete===true))
    const {statements}=closing.approvals,{corrections}=closing.corrections
    check(statements.length===1&&statements[0].statementId===bank.debit.statementId&&
      statements[0].versions.length===2&&corrections.length===1&&
      same(statements[0].versions,[corrections[0].before,corrections[0].after])&&
      corrections[0].evidenceId==='synthetic-correction-'+orderId)
  }
}
export async function withSupplierScreen({ref,asOf,owners},inspect){
  const file=path()
  const rows=await Promise.all(owners.map(async owner=>({
    settlement:await capture(owner.settlement,settlementParts,asOf),closing:await capture(owner.closing,closingParts,asOf),
  })))
  for(const complete of [false,true]){
    const sample={version:1,ref,asOf,complete,
      rows:complete?rows:[rows[0],{settlement:rows[1].settlement,closing:null}]}
    validate(sample)
    const body=JSON.stringify(sample)
    check(Buffer.byteLength(body)<=100000)
    writeFileSync(file,body,{flag:'wx',mode:0o600})
    const stat=lstatSync(file)
    try{
      check(content(file,stat)===body)
      await inspect(complete)
    }finally{
      check(content(file,stat)===body)
      unlinkSync(file)
    }
  }
}

export async function SettlementCheck({db,dealId}){
  const file=path(),stat=lstatSync(file,{throwIfNoEntry:false})
  if(!stat)return OwnerCheck({db,dealId})
  const guard=new AbortController()
  let body,sample
  // The owner resolves order IDs only after its normal administrator,
  // assignment, invoice and agreement checks. No pre-login sample read.
  function current(){
    try{if(content(file,stat)!==body)guard.abort()}catch{guard.abort()}
    return !guard.signal.aborted
  }
  /** @returns {import('../src/lib/finance/case-accounting.ts').SupplierRecords|null} */
  function supplierRecords(orderId){
    if(!body){
      body=content(file,stat)
      sample=JSON.parse(body)
      check(sample.ref.dealId===dealId&&JSON.stringify(sample)===body)
      validate(sample)
    }
    const row=sample.rows.find(r=>r.settlement.file.key.orderId===orderId)
    if(!row||!current())return null
    const {settlement:s,closing:c}=row
    const request=s.file.requests[0]
    const take=(part,key,ok=true)=>ok&&same(part.key,key)&&current()?
      {...structuredClone(part),invalidated:guard.signal}:null
    return {
      settlement:{
        file:async key=>take(s.file,key),
        destination:async key=>take(s.destination,key),
        decision:async(key,id,day)=>take(s.decision,key,id===request&&day===sample.asOf),
        authority:async(key,id,day)=>take(s.authority,key,id===request&&day===sample.asOf),
        lookup:async(key,id)=>take(s.lookup,key,id===request),
        bank:async(key,id)=>take(s.bank,key,id===request),
      },
      closing:c&&{
        approvals:async(key,day)=>take(c.approvals,key,day===sample.asOf),
        periods:async(key,day)=>take(c.periods,key,day===sample.asOf),
        corrections:async(key,day)=>take(c.corrections,key,day===sample.asOf),
      },
    }
  }
  const result=await OwnerCheck({db,dealId,supplierRecords})
  if(body)check(current())
  return result
}

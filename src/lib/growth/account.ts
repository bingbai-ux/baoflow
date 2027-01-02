import { sameProduct, type Product, type ProductKey } from '../contracts/catalog'
import { dateInJapan } from '../leads/lead'
import { stableRecord } from './archive'
import { canonicalId, discover, type Opportunity, type Segment, type Trigger } from './lead'

// The cleared directory is independent of the observations and is never
// disclosed. Existing draft generation remains synthetic-only.
type Document = Readonly<ProductKey & {
  id:string; revision:number; checkedOn:string
  access:'public'|'permitted'; clearanceId:string; purpose:'internal-sales'; stopped:boolean
  clientId:string; corporationNumber:string; unit:'個'
}>
type Research<T extends Document> = Readonly<{
  directory:Parameters<typeof discover>[1]
  // Independent copies cleared by staff, never supplied by the model.
  cleared:readonly T[]
  signal:T & {trigger:Exclude<Trigger,'repeat'>}
  annual:T & {units:number}|null
  reference:T & {units:number;netJpy:number}|null
}>

export type CompanyResearch=Research<Document & {kind:'synthetic'}>
export type CompanyDocuments=Research<Document & {updatedOn:string}>

const fields=['id','revision','checkedOn','access','clearanceId','purpose','stopped',
  'clientId','corporationNumber','sku','specRevision','unit']
const positive=(n:number)=>Number.isSafeInteger(n)&&n>0

// Called after the existing consent and assignment checks. No company size
// or estimate is an eligibility rule, price, actual purchase or score.
export function companyBrief(record:Opportunity,product:Product,research:CompanyResearch,now:number){
  const {signal,annual,reference,potentialJpy}=verifyCompany(record,product,research,now,'synthetic')
  const actual=record.segment.annualSpendJpy
  if(actual!==null && (!Number.isSafeInteger(actual)||actual<0))throw Error('年間購入実績を確認してください')
  const scale:Pick<Segment,'annualSpendJpy'|'potentialJpy'|'ordered'>={
    annualSpendJpy:actual,potentialJpy,ordered:record.segment.ordered,
  }
  return structuredClone({clientId:record.ref.clientId,segment:scale,signal,annual,reference})
}

export function validCompanyDay(day:string,through:string){
  return typeof day==='string'&&/^\d{4}-\d\d-\d\d$/.test(day)&&!day.startsWith('0000')&&
    Number.isFinite(Date.parse(day))&&new Date(day).toISOString().slice(0,10)===day&&day<=through
}

// An update date is distinct from the clearance date. No observed spend
// or ordering channel is required to verify these documents.
export function verifyCompany<T extends Document>(record:Pick<Opportunity,'ref'|'identity'|'signal'>,
  product:Pick<Product,'sku'|'specRevision'|'unit'>,research:Research<T>,now:number,mode:'synthetic'|'record'){
  const {identity}=record
  if(identity.state!=='matched'||identity.clientId!==record.ref.clientId||!Array.isArray(research.directory)||!Array.isArray(research.cleared)||
    Object.keys(research).some(k=>!['directory','signal','annual','reference','cleared'].includes(k))||
    discover({...identity.registered,clientId:record.ref.clientId},research.directory).state!=='matched')
    throw Error('会社の正式名・法人番号・重複候補を再照合してください')
  const {corporationNumber}=identity.registered
  const today=dateInJapan(new Date(now))
  const {signal,annual,reference}=research
  function verify(doc:T,extra:string[]){
    const cleared=research.cleared.filter(row=>row?.id===doc?.id)
    const field=mode==='synthetic'?'kind':'updatedOn'
    if(!doc||Object.keys(doc).some(k=>!fields.includes(k)&&!extra.includes(k)&&k!==field)||
        cleared.length!==1||stableRecord(cleared[0])!==stableRecord(doc)||
        (mode==='synthetic'?(!('kind' in doc)||doc.kind!=='synthetic'):
          (!('updatedOn' in doc)||typeof doc.updatedOn!=='string'||!validCompanyDay(doc.updatedOn,doc.checkedOn)))||
        !canonicalId(doc.id)||!positive(doc.revision)||
        !canonicalId(doc.clearanceId)||doc.clearanceId===doc.id||
        (doc.access!=='public'&&doc.access!=='permitted')||doc.stopped!==false||doc.purpose!=='internal-sales'||
        doc.clientId!==record.ref.clientId||doc.corporationNumber!==corporationNumber||
        !sameProduct(doc,product)||doc.unit!=='個'||doc.unit!==product.unit||
        !validCompanyDay(doc.checkedOn,today))
      throw Error('企業資料の出典・版・対象法人・利用許諾を照合するまで保留です')
  }
  verify(signal,['trigger'])
  if(signal.trigger!==record.signal||!['opening','rebrand','new-product'].includes(signal.trigger))
    throw Error('企業の動きと営業のきっかけを照合してください')
  if(annual!==null)verify(annual,['units'])
  if(reference!==null)verify(reference,['units','netJpy'])
  if((annual&&!positive(annual.units))||(reference&&(!positive(reference.units)||!positive(reference.netJpy))))
    throw Error('企業資料の数量と参考総額を照合してください')
  let potentialJpy:number|null=null
  if(annual&&reference){
    const amount=BigInt(annual.units)*BigInt(reference.netJpy)
    const lot=BigInt(reference.units)
    if(amount%lot===BigInt(0)&&amount/lot<=BigInt(Number.MAX_SAFE_INTEGER))potentialJpy=Number(amount/lot)
  }
  return {signal,annual,reference,potentialJpy}
}

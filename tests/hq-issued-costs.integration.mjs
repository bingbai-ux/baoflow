// Offline integration only. All identities, postings and signed decisions
// are synthetic. Nothing here supplies a deployment or an authenticated app.
import assert from 'node:assert/strict'
import test from 'node:test'
import {exerciseInspection} from './hq-cost-review.mjs'
import {publishedOrderCosts} from '../src/lib/finance/case-cost.ts'
import {readCampaignDisplay,readCampaignOutcome} from '../src/lib/growth/campaign-outcome.ts'
import {scenario} from './fixtures/growth-campaign-records.ts'
import {director,id,reviewer} from './fixtures/growth.ts'
import {sales} from './fixtures/standard-cup.ts'

test('原価外の紹介費は広告・制作費と一度だけ照合し、各訂正は再確認',()=>verifyCase('additional'))
test('紹介費を既に原価に含むときは重ねて控除しない',()=>verifyCase('inGross'))

async function verifyCase(basis){
  const s=await scenario(true,basis)
  const {referral}=s
  assert.ok(referral)
  const p=s.placement()
  p.issue()
  const {bill,order,records,conversion:{ref,wonOn},signed}=s
  const {dealId,clientId}=ref,ownerId=sales.actorId,directorId=director.actorId
  const {accounting}=records,companyId=id(971),officeId=id(972),publisherId=id(973)
  const period={from:wonOn,through:wonOn},invoiceRevision=bill.revision,saleRevision=5
  const [line]=bill.lines
  bill.issuer=companyId
  const tables={
    profiles:{id:directorId,role:'admin'},
    deals:{id:dealId,sales_user_id:ownerId,client_id:clientId,archived_at:null},
    order_agreements:{...structuredClone(bill),status:'agreed'},
  }
  const db={auth:{getUser:async()=>({data:{user:{id:directorId}},error:null})},
    from(name){
      const row=tables[name]
      assert.ok(row)
      return {select(){return this},eq(key,value){assert.equal(value,row[key]);return this},
        async single(){return {data:structuredClone(row),error:null}}}
    }}
  const scope={ref,period,invoiceRevision,statementRevision:1,companyId}
  const release={...scope,ownerId,directorId,officeId,saleRevision,publisherId,evidenceId:id(974),revision:1}
  const approved=structuredClone(release)
  const covered={...scope,officeId,directorId,saleRevision,kind:'cost-of-sales',complete:true,currency:'JPY',tax:'excluded'}
  const posting={orderId:id(975),quoteId:line.quote_id,invoiceId:id(976),invoiceVersion:1,invoiceDigest:'a'.repeat(64),
    settlementId:id(977),journalId:id(978),postedOn:wonOn,status:'posted',revision:1,netJpy:1800}
  const history=[{issueId:id(979),status:'issued',replaces:null,line:structuredClone(posting)}]
  const purchase={orderId:posting.orderId,quoteId:posting.quoteId,priceRevision:line.price_revision,costJpy:1800,issueId:id(979)}
  const access=new AbortController()
  let retained=new AbortController(),visits=0
  const costs=publishedOrderCosts(db,{
    access:exerciseInspection(director,scope,approved,access.signal,()=>{visits++}),
    async publication(){return {release,state:'issued',orders:[purchase],invalidated:retained.signal}},
    async costs(){return {...covered,lines:[posting],invalidated:retained.signal}},
    publisher:{id:publisherId,async originals(){return {...covered,publisherId,versions:history,invalidated:retained.signal}}},
  })
  const costIssue={companyId,evidenceId:id(974),revision:1,saleRevision,
    mediaEvidenceId:signed.conversion.media.evidenceId,costRevision:1,wonOn,
    expenses:structuredClone(s.accountingExpenses)}
  signed.costIssue=structuredClone(costIssue)
  const approvedOrder={...ref,offerId:order.offerId,round:order.round,invoice:order.invoice,invoiceRevision,
    offerRevision:invoiceRevision,choices:[line.quote_id],lines:bill.lines,selected:[bill.lines]}
  const inputs={
    issuedCosts:costs,partner:referral.records,
    async writer(){
      return {actor:ownerId,db:{from(table){
        assert.equal(table,'profiles')
        return {select(){return this},eq(key,value){assert.deepEqual([key,value],['id',ownerId]);return this},
          async single(){return {data:{role:'sales'},error:null}}}
      }}}
    },
    async ownerDb(owner){
      const writer=await accounting.ownerDb(owner)
      assert.ok(writer)
      return {query(sql,args){
        if(!sql.includes('public.price_offers'))return writer.query(sql,args)
        assert.deepEqual(args.slice(0,2),[dealId,ownerId])
        return {rows:[structuredClone(approvedOrder)]}
      }}
    },
    async history(manager,owner,key){
      assert.deepEqual([manager,owner,key],[director,sales,signed.conversion.target])
      const h=await accounting.history(owner,key)
      h.cases[0].edition={invoiceRevision,saleRevision}
      return h
    },
    accounting:{revision:accounting.revision,
      async statement(...args){return {...await accounting.statement(...args),costIssue,saleRevision}}},
    attribution:accounting.signedConversion,
  }
  const source={scope,store:p.store,records,outcome:inputs,approval:p.approvalReader,assets:p.assets}
  const read=(actor=director)=>readCampaignOutcome(dealId,source,p.identify(actor))
  const display=(actor=director)=>readCampaignDisplay(dealId,source,p.identify(actor))
  const denied=async actor=>{
    const result=await read(actor)
    assert.equal(result.state,'hold')
    assert.deepEqual([result.observation,result.costs],[null,null])
    const summary=await display(actor)
    assert.equal(summary.state,'hold')
    assert.doesNotMatch(JSON.stringify(summary),/Jpy|companyId|attribution|period/)
  }
  await denied(sales)
  await denied(reviewer)
  assert.deepEqual([visits,referral.reads.payment],[0,0])
  const reconcile=async()=>{
    const result=await read()
    const fee=basis==='additional'?60:0
    assert.deepEqual(result.observation?.values,{grossProfitJpy:733,acquisitionJpy:112+fee,contributionJpy:621-fee})
    assert.equal(result.observation.accounting.bookedJpy,2533)
    assert.equal(result.costs.productionJpy,20)
    assert.equal(result.costs.additionalProductionJpy,12)
    assert.deepEqual(await display(),{state:'matched',companyId,period,attribution:{basis:'signed',medium:'web',wonOn},
      measurement:{executedOn:wonOn,observedOn:wonOn,impressions:28,clicks:2,visits:2,discussions:1},
      actual:{bookedJpy:2533,returnedNetJpy:0,grossProfitJpy:733,acquisitionJpy:112+fee,contributionJpy:621-fee,caseMinutes:30},
      estimate:null,costs:{media:{additionalJpy:100,inGrossJpy:0},production:{additionalJpy:12,inGrossJpy:8},
        referral:{additionalJpy:fee,inGrossJpy:60-fee}}})
    assert.ok(!result.canPublish&&!result.canSpend&&!result.canOrder&&!result.canContact)
    assert.doesNotMatch(JSON.stringify(result),/orderId|journalId|invoiceDigest|publisherId|officeId|settlementId|receiptId|scheduleId|contractId|partnerId|approvalId|checkedMs|accessUntilMs|displayForMs/)
  }
  await reconcile()
  assert.ok(visits>0&&referral.reads.payment>0)
  if(basis==='inGross'){s.unchanged();return}
  referral.payment.revision++
  await denied()
  referral.posting.paymentRevision++
  await denied()
  referral.signature.paymentRevision++
  await reconcile()
  // A second publication for 1,800 yen has new journal and approval IDs.
  retained.abort()
  retained=new AbortController()
  posting.revision++
  posting.journalId=id(980)
  purchase.issueId=id(981)
  history.push({issueId:id(981),replaces:id(979),status:'issued',line:structuredClone(posting)})
  release.revision++
  await denied()
  approved.revision++
  await denied()
  costIssue.revision++
  await denied()
  signed.costIssue.revision++
  await reconcile()
  const attribution=inputs.attribution
  inputs.attribution=undefined
  await denied()
  inputs.attribution=attribution
  access.abort()
  await denied()
  s.unchanged()
}

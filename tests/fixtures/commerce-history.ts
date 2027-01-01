import assert from 'node:assert/strict'
import { customerWorkspace } from '../../src/lib/portal/customer-workspace'
import { selectLine, type Shop } from '../../src/lib/commerce/checkout'
import type { AgreedLine, HistoryBasis, HistoryTransaction } from '../../src/lib/commerce/history'
import { buyer, factoryPacking, order100, paperCup, priceBook } from './standard-cup'
import { sampleChoices, sampleShop } from './commerce'

const {clientId,dealId,agreementId,seq,offerId,round}=order100

// Feed the existing customer-facing projection two synthetic rows, without
// a database. It must not be a source of private order terms or design rights.
async function workspace(actorId:string,companyId:string,visible:boolean){
  const account={section:'account',id:'account',company_id:companyId,ordinal:0,
    payload:{id:actorId,profileId:actorId,role:'client',company:'DEMO',orders:[],dateMode:'unavailable'}}
  const deal={section:'deal',id:'deal:'+dealId,company_id:companyId,ordinal:1,
    payload:{id:dealId,deal_name:paperCup.name,document:null,invoice:'not a basis',rights:'cleared'}}
  const rows=visible?[account,deal]:[account]
  return customerWorkspace({rpc(name:string){
    assert.equal(name,'phase1_customer_workspace')
    return {order(){return this},range(from:number,to:number){
      return {data:rows.slice(from,to+1),count:rows.length,error:null}
    }}
  }} as unknown as Parameters<typeof customerWorkspace>[0])
}

// No assigned case, receipt store or SQL connection here. Both test adapters
// use these same five synthetic readers alongside their own draft transaction.
export function historyFixture(){
  const previous=selectLine(sampleShop,100,null)
  assert.equal(previous.state,'line')
  const basis:HistoryBasis={ref:{clientId,dealId,agreementId,seq,offerId,round},line:previous.selection,
    factory:factoryPacking,currentFactoryId:factoryPacking.factoryId,product:paperCup,rates:sampleShop.rates}
  // Independent fixture for the accepted version, not a read of basis.line.
  const signed:AgreedLine={ref:{clientId,dealId,agreementId,seq,offerId,round},
    product:paperCup,factory:factoryPacking,price:priceBook,rates:sampleShop.rates,
    line:{sku:paperCup.sku,specRevision:paperCup.specRevision,unit:paperCup.unit,quantity:100,
      packingRevision:factoryPacking.packing.packingRevision,priceRevision:priceBook.priceRevision,
      design:sampleShop.design,delivery:{kind:'bulk',addressId:sampleShop.addressId}}}
  const state={
    actorId:String(buyer.actorId),companyId:String(clientId),visible:true,
    order:structuredClone(order100),basis:structuredClone(basis),choices:structuredClone(sampleChoices),
    signed:structuredClone(signed) as AgreedLine|null,
    supply:structuredClone(sampleShop.offer) as Shop['offer']|null,now:sampleShop.nowMs,
  }
  const counts={workspace:0,basis:0,agreement:0,agreedLine:0,supply:0}
  const sources={
    isolatedDraftRecovery:true,
    workspace:async()=>{
      counts.workspace++
      return workspace(state.actorId,state.companyId,state.visible)
    },
    basis:async(scope,id)=>{
      counts.basis++
      assert.deepEqual([scope,id],[buyer,dealId])
      return structuredClone(state.basis)
    },
    agreement:async(scope,ref)=>{
      counts.agreement++
      assert.deepEqual([scope,ref],[buyer,{clientId,dealId,agreementId,seq}])
      return structuredClone(state.order)
    },
    agreedLine:async(scope,ref)=>{
      counts.agreedLine++
      assert.deepEqual([scope,ref],[buyer,{clientId,dealId,agreementId,seq,offerId,round}])
      return structuredClone(state.signed)
    },
    offer:async(scope,key)=>{
      counts.supply++
      assert.deepEqual([scope,key],[buyer,{sku:paperCup.sku,specRevision:paperCup.specRevision}])
      return structuredClone(state.supply)
    },
  } satisfies Pick<HistoryTransaction,'isolatedDraftRecovery'|'workspace'|'basis'|'agreement'|'agreedLine'|'offer'>
  return {sourceId:dealId,state,counts,sources}
}

export function setDeadline(state:ReturnType<typeof historyFixture>['state'],expiresAt:string){
  const offer={...sampleShop.offer,price:{...priceBook,expiresAt}}
  state.choices=sampleChoices.map(c=>c.offer.price?.priceRevision===priceBook.priceRevision?{...c,offer}:c)
  state.supply=offer
}

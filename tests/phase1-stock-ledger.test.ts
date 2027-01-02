import assert from 'node:assert/strict'
import {test} from 'node:test'
import {randomUUID} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {runInNewContext} from 'node:vm'
import ts from 'typescript'
import {readPages} from '../src/lib/supabase/read-pages'
import {quantityGroups,stockResult,stockVersion} from '../src/lib/warehouse/stock-ledger'

test('入出庫 · 巻と個を合計せず、未確認の単位も別にする',()=>{
  assert.deepEqual(quantityGroups([
    {unit:'巻',quantity_on_hand:1},{unit:'個',quantity_on_hand:45},
    {unit:'巻 ',quantity_on_hand:7},{unit:'',quantity_on_hand:0},
  ]),[{unit:'巻',quantity:8},{unit:'個',quantity:45},{unit:'（単位未確認）',quantity:0}])
})

function source(name:string,table:string){
  const rows=Array.from({length:1001},(_,i)=>({id:'log'+i,item_id:'item',deal_id:'case'}))
  let fault='',count=0
  const db={from:(target:string)=>{
    assert.equal(target,table)
    const sort:string[]=[],filter:string[]=[]
    return {
      select(_fields:string,flags:{count:string}){assert.equal(flags.count,'exact');return this},
      order(col:string){sort.push(col);return this},
      eq(col:string,id:string){filter.push(col+'='+id);return this},
      range(from:number,to:number){
        count++
        assert.equal(sort.at(-1),'id')
        assert.equal(to-from,199)
        assert.deepEqual(filter,table==='inventory_transactions'?['item_id=item']:['deal_id=case'])
        const data=rows.slice(from,to+1)
        if(from>0&&fault==='duplicate')data[0]=rows[0]
        if(from>0&&fault==='scope')data[0]={...data[0],item_id:'foreign',deal_id:'foreign'}
        return {returns:async()=>({data,count:rows.length+(from&&fault==='drift'?1:0),
          error:from&&fault==='denied'?{message:'DENIED'}:null})}
      },
    }
  }}
  const modules:Record<string,unknown>={
    '@/lib/supabase/server':{createClient:async()=>db},'@/lib/supabase/read-pages':{readPages},
    'next/cache':{},'./deal-access':{},'./inbound':{},'@/lib/utils/inventory-validation':{},
    '@/lib/process/item-image':{},'node:crypto':{},
  }
  const output:Record<string,unknown>={}
  runInNewContext(ts.transpileModule(readFileSync('src/lib/actions/'+name+'.ts','utf8'),{
    compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022},
  }).outputText,{exports:output,require:(key:string)=>{
    if(!Object.hasOwn(modules,key))assert.fail('Unexpected dependency '+key)
    return modules[key]
  }})
  return {output,set:(condition:string)=>{fault=condition},requests:()=>count}
}

test('工場発注と在庫履歴 · 1001件目まで照合し、途中の障害や対象違いを0件の成功に変えない',async()=>{
  const factory=source('factory-orders','factory_purchase_orders')
  const stock=source('inventory','inventory_transactions')
  const getOrders=factory.output.listFactoryOrders as typeof import('../src/lib/actions/factory-orders').listFactoryOrders
  const getHistory=stock.output.listItemTransactions as typeof import('../src/lib/actions/inventory').listItemTransactions
  assert.equal((await getOrders('case')).orders.at(-1)?.id,'log1000')
  assert.equal((await getHistory('item')).txs.length,1001)
  assert.equal(factory.requests(),6)
  assert.equal(stock.requests(),6)
  for(const fault of ['drift','duplicate','denied','scope']){
    factory.set(fault);stock.set(fault)
    const order=await getOrders('case'),history=await getHistory('item')
    assert.ok(order.error)
    assert.equal(order.orders.length,0)
    assert.ok(history.error)
    assert.equal(history.txs.length,0)
  }
})

test('受付結果 · 読み戻しは正しい記録と入出庫番号が必要。変更・応答不明・再照合を区別する',()=>{
  const id=randomUUID()
  const movementId=randomUUID()
  const row={id,client_id:randomUUID(),deal_id:null,unit:'巻',quantity_on_hand:12,cartons_on_hand:null,updated_at:'2027-01-02T04:00Z'}
  assert.deepEqual(stockVersion({...row,secret:'internal'} as unknown as Parameters<typeof stockVersion>[0]),
    {id,client:row.client_id,deal:null,unit:'巻',quantity:12,cartons:null,updatedAt:row.updated_at})
  const valid={state:'recorded',itemId:id,movementId,createdAt:row.updated_at}
  for(const check of [true,false]){
    assert.deepEqual(stockResult({...valid,private:'omit'},null,check),valid)
    for(const data of [null,{},[],{...valid,movementId:undefined},{...valid,itemId:'bad'},{...valid,createdAt:'yesterday'}])
      assert.equal(stockResult(data,null,check).state,'unknown')
    for(const message of ['lost','STOCK_REQUEST_CHANGED','aborted']){
      assert.equal(stockResult(valid,{message},check).state,'unknown')
    }
  }
  assert.equal(stockResult({state:'unconfirmed'},null,false).state,'unknown')
  assert.equal(stockResult({state:'unconfirmed'},null,true).state,'unconfirmed')
  assert.match(stockResult(null,{message:'STOCK_CHANGED'},false).state,/rejected/)
  assert.deepEqual(['STOCK_CHANGED','STOCK_DEAL_CHANGED','STOCK_DENIED'].map(message=>{
    const result=stockResult(null,{message},false)
    return result.state==='rejected'?result.review:null
  }),['stock','deal',undefined])
  for(const message of ['STOCK_CHANGED','STOCK_DEAL_CHANGED','STOCK_DENIED','在庫が足りません']){
    assert.equal(stockResult(null,{code:'P0001',message},false).state,'rejected')
    assert.equal(stockResult(null,{code:'P0001',message},true).state,'unknown')
  }
})

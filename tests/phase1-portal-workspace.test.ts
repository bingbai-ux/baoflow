import { test } from 'node:test'
import assert from 'node:assert/strict'
import {customerWorkspace} from '../src/lib/portal/customer-workspace'
import {documentList, documentPointer} from '../src/lib/portal/document-list'

const actor='11111111-1111-4111-8111-111111111111'
const account={id:'account',section:'account',company_id:'client',ordinal:0,
  payload:{id:actor,profileId:actor,role:'client',dateMode:'inline',dates:{},company:'青空',label:'検証担当',email:'INTERNAL'}}
const inventory=Array.from({length:402},(_,i)=>({id:'stock:'+i,section:'stock',company_id:'client',ordinal:i+1,
  payload:{id:String(i),quantity_on_hand:i,item_name:'紙カップ',note:'INTERNAL'}}))
const source=[account,...inventory]
type Page=Parameters<typeof customerWorkspace>[0]
function runtime(rows:unknown[],calls:number[],errorAt=-1){
  return {rpc(name:string,params:object,option:object){
    assert.equal(name,'phase1_customer_workspace')
    assert.deepEqual(params,{p_dates:calls.length===0})
    assert.deepEqual(option,{count:'exact'})
    return {order(){return this},range(start:number,end:number){
      calls.push(start)
      return {data:rows.slice(start,end+1),count:rows.length,error:start===errorAt?{message:'unavailable'}:null}
    }}
  }} as unknown as Page
}

const dealId='11111111-1111-4111-8111-222222222222'
const entry={id:'deal:'+dealId,section:'deal',ordinal:1,company_id:'client',payload:{id:dealId,deal_name:'紙カップ',document:null}}
const summary={desiredOn:null,firstForecastOn:'2027-01-18',originalOn:'2027-01-20',agreedOn:'2027-01-23',
  etaOn:'2027-01-20',etaFrom:null,actualOn:null,proposedOn:'2027-01-25',updatedAt:null,nextUpdateAt:null,
  risk:false,openCount:0,next:null,partial:false,planCount:0,receivedCount:0}

test('customer calendar is bound to visible cases, strips secrets, and missing dates remain unavailable',async()=>{
  const load=(dates:unknown,dateMode='inline')=>customerWorkspace(runtime([
    {...account,payload:{...account.payload,dateMode,dates}},entry,inventory[0]],[]))
  const joined=await load({[dealId]:{...summary,staffName:'INTERNAL'},[actor]:summary})
  assert.deepEqual(joined.dates,{rows:{[dealId]:summary},error:null})
  assert.doesNotMatch(JSON.stringify(joined),/INTERNAL/)
  for(const data of [await load(null,'unavailable'),await load({}),await load({[dealId]:{...summary,signalCount:1}}),
    await load({[dealId]:{...summary,openCount:1}}),await load({[actor]:summary})]){
    assert.match(data.dates.error!,/再読み込み/)
    assert.deepEqual(data.dates.rows,{})
    assert.equal(data.items[0].quantity_on_hand,0)
    assert.equal(data.deals.length,1)
  }
})

test('more than 200 deals use separate scoped calendars in bounded chunks, keeping verified earlier pages',async()=>{
  const cases=Array.from({length:201},(_,i)=>{
    const id='11111111-1111-4111-8111-'+String(i+1).padStart(12,'0')
    return {...entry,id:'deal:'+id,ordinal:i+1,payload:{...entry.payload,id}}
  })
  const pages:number[]=[],counts:number[]=[]
  const base=runtime([{...account,payload:{...account.payload,dateMode:'separate'}},...cases],pages)
  const db={rpc(name:string,params:{p_deal_ids:string[]},options:object){
    if(name==='phase1_customer_workspace')return (base.rpc as unknown as (...args:unknown[])=>unknown)(name,params,options)
    assert.equal(name,'phase1_customer_dates')
    counts.push(params.p_deal_ids.length)
    return {data:counts.length===1?Object.fromEntries(params.p_deal_ids.map(id=>[id,summary])):null,error:null}
  }} as unknown as Page
  const data=await customerWorkspace(db)
  assert.deepEqual(pages,[0,200])
  assert.deepEqual(counts,[200,1])
  assert.equal(data.deals.length,201)
  assert.equal(Object.keys(data.dates.rows).length,200)
  assert.match(data.dates.error!,/再読み込み/)
})

test('large customer view checks every page, keeps zero, removes unneeded data before returning browser props',async()=>{
  const calls:number[]=[]
  const data=await customerWorkspace(runtime(source,calls))
  assert.deepEqual(calls,[0,200,400])
  assert.equal(data.items.length,402)
  assert.equal(data.items[0].quantity_on_hand,0)
  assert.equal(data.items.at(-1)?.quantity_on_hand,401)
  assert.doesNotMatch(JSON.stringify(data),/INTERNAL/)
  const unlinked=await customerWorkspace(runtime([{...account,company_id:null,payload:{...account.payload,company:null}}],[]))
  assert.equal(unlinked.company,null)
})
test('changed actor, tenant, missing page, unknown row, bad quantity or noncumulative ordinal fail closed', async()=>{
  const load=(data:unknown[],error=-1)=>customerWorkspace(runtime(data,[],error))
  for(const patch of [{profileId:'different'},{id:null},{role:'admin'},{dateMode:null},{dateMode:'separate'}])
    await assert.rejects(load([{...account,payload:{...account.payload,...patch}},...inventory]))
  await assert.rejects(load(source,200))
  for(const change of [{company_id:'other'},{section:'private'},{ordinal:1},{id:'stock:foreign'},
    {payload:{...inventory[399].payload,quantity_on_hand:null}}]){
    const altered=[...source]
    altered[400]={...inventory[399],...change} as typeof inventory[number]
    await assert.rejects(load(altered))
  }
  await assert.rejects(load([{...account,company_id:null},...inventory]))
})

test('顧客画面では別案件の見積導線と不明な状態を拒否し、リンク情報以外を渡さない',async()=>{
  const pointer={id:actor,deal:dealId,stage:'reply'}
  const cases=(document:unknown)=>customerWorkspace(runtime([account,{...entry,payload:{...entry.payload,document}}],[]))
  const task=(await cases({...pointer,token:'HIDDEN',snapshot:{internal:'never'}})).deals[0].document
  assert.deepEqual(task,pointer)
  assert.equal(documentPointer(null,dealId),null)
  for(const value of [undefined,{}, {...pointer,stage:'history'},{...pointer,stage:'__proto__'},
    {...pointer,id:'../admin'},{...pointer,deal:actor}]){
    await assert.rejects(cases(value),/対応状況/)
  }
})

test('帳票が1001件でも古い未回答の見積を先頭にし、ページの欠落、別会社、金額不明を空や0円に置き換えない',async()=>{
  const posted=Array.from({length:1001},(_,n)=>({
    id:'12345678-1111-4111-a111-'+String(n+1).padStart(12,'0'),company_id:'client',deal_id:dealId,
    title:'コーヒー豆',document_type:'quotation',status:n===1000?'active':'superseded',
    stage:n===1000?'reply':'history',number:'QT-'+n,due:null,total:'100',created_at:'2026-11-10',token:'PRIVATE',
  }))
  const load=async(rows:unknown[],errorAt=-1)=>{
    const calls:number[]=[]
    const db={rpc(name:string,args:{p_from:number;p_size:number}){
      assert.equal(name,'phase1_customer_documents')
      const start=args.p_from
      assert.deepEqual(args,{p_active_only:false,p_from:start,p_size:200})
      calls.push(start)
      return {data:rows.slice(start,start+args.p_size).map(row=>({record_count:rows.length,...row as object})),
        error:start===errorAt?{message:'no'}:null}
    }} as unknown as Page
    return {found:await documentList(db,'client'),calls}
  }
  const {found,calls}=await load(posted)
  assert.deepEqual(calls,[0,200,400,600,800,1000])
  assert.equal(found.length,1001)
  assert.equal(found[0].number,'QT-1000')
  assert.ok(!JSON.stringify(found).includes('PRIVATE'))
  await assert.rejects(load(posted,800))
  await assert.rejects(load([...posted,posted[0]]))
  for(const patch of [{company_id:'other'},{stage:'invoice'},{stage:'history'},{document_type:'other'},
    {record_count:null},{record_count:0},{record_count:2},{total:null},{total:''},{total:'1e2'},{due:'明日'},{due:'2027-02-29'},{due:'2026-13-01'},{status:'cancelled'}]){
    await assert.rejects(load([{...posted[1000],...patch}]))
  }
  const partial=await load([posted[1000],{...posted[0],stage:'hold',status:'active',number:null,total:null}])
  assert.equal(partial.found[1].total,null)
  assert.equal(partial.found[0].stage,'reply')
  assert.deepEqual((await load([])).found,[])
})

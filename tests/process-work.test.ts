import test from 'node:test'
import assert from 'node:assert/strict'
import { caseAction, safeCaseReturn } from '../src/lib/deals/case-workspace'
import { nextWork, invoiceTotal, inventoryProgress, isComplete, workStage, type Progress } from '../src/lib/process/work'
import { daysLeft } from '../src/lib/process/stages'
import { calcLine } from '../src/components/process/price-offer-panel'

const evidence = { products:1, variants:1, rfqs:0, pricedQuotes:0, approvedQuotes:0,
  missingAmounts:0, quotationDocs:0, invoiceDocs:0 }
const base = caseAction('quoting', evidence)
const action = (facts:Progress) => nextWork('quoting',base,facts)
const sent = { status:'sent', sendStatus:'accepted' }
const invoice = {status:'agreed'}
const done = {template_received:null, template_sent:null, artwork_received:null, artwork_sent:null, factory_ok:null}

test('担当と操作は送信・返答記録で決まる。画面上の9工程だけでは完了にしない', () => {
  assert.equal(workStage(9,action({})),9)
  assert.equal(isComplete('quoting',{}),false)
  assert.equal(action({}).party,'us')
  assert.equal(action({confirmation:{...sent,status:'pending'}}).party,'client')
  assert.equal(action({offer:sent}).party,'client')
  for(const sendStatus of ['rejected','unknown',null]) {
    const work = action({ offer:{...sent,sendStatus} })
    assert.equal(work.party,'us')
    assert.match(work.label,/送付を確認/)
  }
  assert.equal(action({offer:{status:'returned'}}).step,6)
  assert.equal(action({offer:{status:'approved'}}).step,8)
  assert.equal(action({invoice:sent}).step,8)
  assert.equal(action({invoice}).step,9)
  const older = caseAction('quoting',{ ...evidence, approvedQuotes:1, pricedQuotes:1 })
  assert.equal(nextWork('quoting',older,{}).step,7)
})

test('印刷データを顧客と工場の間で渡し、工場確認と前払いを経てサンプルと本製造へ', () => {
  const intake: NonNullable<Progress['intake']> = {pattern:'template',done:{...done},prepayPaidOn:null}
  const facts:Progress = {invoice,intake}
  assert.equal(action(facts).party,'factory')
  intake.done.template_received = 'received'
  assert.equal(action(facts).party,'us')
  intake.done.template_sent = 'sent'
  assert.equal(action(facts).party,'client')
  intake.done.artwork_received = 'received'
  assert.match(action(facts).label,/工場へ渡す/)
  intake.done.artwork_sent = 'sent'
  assert.equal(action(facts).party,'factory')
  intake.done.factory_ok = 'ok'
  assert.match(action(facts).label,/前払い/)
  intake.prepayPaidOn='2026-12-01'
  assert.equal(action(facts).step,9)
  facts.started = true
  facts.sampleRequired = true
  assert.equal(action(facts).step,10)
  facts.sample = {completedAt:null,sharedAt:null,result:null}
  assert.equal(action(facts).party,'factory')
  facts.sample.completedAt='done'
  assert.equal(action(facts).party,'us')
  facts.sample.sharedAt='shared'
  assert.equal(action(facts).party,'client')
  facts.sample.result='revise'
  assert.match(action(facts).label,/修正/)
  facts.sample.result='approved'
  assert.match(action(facts).label,/本製造/)
  assert.equal(action({...facts,producing:true}).party,'factory')
  assert.equal(action({...facts,finished:true}).step,11)
})

test('梱包、配送、倉庫での検収、顧客受領が別の記録。倉庫に入れない直送も扱う', () => {
  assert.equal(action({requested:true}).party,'factory')
  assert.equal(action({requested:true,packed:true}).party,'us')
  const facts:Progress = { shipped:true }
  assert.equal(action(facts).party,'carrier')
  assert.equal(action(facts).step,12)
  facts.inbound=inventoryProgress([{status:'in_transit'},{status:'received'},{status:'cancelled'}])
  assert.deepEqual(facts.inbound,{pending:1,received:1})
  assert.equal(action(facts).party,'warehouse')
  facts.inbound=inventoryProgress([{status:'received'}])
  assert.equal(action(facts).party,'us')
  facts.receipt=sent
  assert.equal(action(facts).party,'client')
  assert.equal(isComplete('delivered',facts),false)
  assert.equal(daysLeft('2026-12-06','2026-12-09',isComplete('quoting',facts)).tone,'over')
  facts.receipt={status:'received'}
  assert.equal(isComplete('quoting',facts),true)
  assert.equal(daysLeft('2026-12-06','2026-12-09',isComplete('quoting',facts)).tone,'done')
  assert.equal(isComplete('delivered',{}),true)
})

test('金額なしや不正な諸費用を0円扱いしない。戻り先は同じサイトの一覧のみ', () => {
  for (const value of ['', ' ',null, undefined,'NaN',false,'-1',3.4,[],{},'1e3']) assert.equal(invoiceTotal(value),null)
  assert.equal(invoiceTotal('12345'),12345)
  assert.equal(invoiceTotal(0),0)
  for(const fees of ['-1','×','10,9']) assert.equal(calcLine(200,{unit:'0.2',fees,freight:'',sell:'60'},150,10).net,null)
  assert.equal(calcLine(200,{unit:'0.2',fees:'',freight:'',sell:'60'},150,10).taxIn,13200)
  assert.equal(safeCaseReturn('/?scope=late'),'/?scope=late')
  assert.equal(safeCaseReturn('/deals?scope=done'),'/deals?scope=done')
  for(const path of ['//evil.example/','https://evil.example/','/inventory','/deals/1']) assert.equal(safeCaseReturn(path),'/deals')
})

test('一覧は最後のページまで読み、件数変更・重複・途中失敗は部分的な合計にしない',async()=>{
  const {readPages} = await import('../src/lib/supabase/read-pages')
  const values=Array.from({length:413},(_,i)=>({id:String(i)}))
  const pages=await readPages(async(from,to)=>({data:values.slice(from,to+1),count:values.length,error:null}))
  assert.equal(pages.error,null)
  assert.deepEqual(pages.rows,values)
  for (const second of [
    {data:values.slice(200,401),count:412,error:null},
    {data:values.slice(199,399),count:413,error:null},
    {data:[],count:413,error:null},
    {data:null,count:null,error:{message:'接続エラー'}},
  ]) {
    const invalid=await readPages(async(from,to)=>from ? second : {data:values.slice(0,to+1),count:413,error:null})
    assert.ok(invalid.error)
    assert.deepEqual(invalid.rows,[])
  }
})

test('取引先一覧は500件単位で上限縮小・境界・重複を検査する', async () => {
  const { readPages } = await import('../src/lib/supabase/read-pages')
  for (const size of [0,401,500,501,1201]) {
    const values = Array.from({length:size},(_,id)=>({id:String(id)}))
    for (const cap of [100,500]) {
      let calls=0
      const result=await readPages(async(from,to)=>{
        calls++
        assert.equal(to-from+1,500)
        return {data:values.slice(from,from+cap),count:size,error:null}
      },500)
      assert.deepEqual(result.rows,values)
      assert.equal(result.error,null)
      assert.equal(calls,Math.max(1,Math.ceil(size/cap)))
    }
  }
  const dup=await readPages(async()=>({data:[{id:'a'}],count:2,error:null}),500)
  assert.ok(dup.error)
  assert.deepEqual(dup.rows,[])
})

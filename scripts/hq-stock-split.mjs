// Run one branch of #9's isolated synthetic example. Never edit the
// original tests or include these additions in a normal customer build.
import {execFileSync,spawnSync} from 'node:child_process'
import {existsSync,readFileSync,realpathSync,unlinkSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {basename,dirname,join} from 'node:path'
import {buildSync,transformSync} from 'esbuild'
import {cupForms,shippingForms} from './hq-five.mjs'

const root=realpathSync(process.cwd())
const base='tests/local/phase1-paper-cup.spec.ts',flow='tests/local/phase1-fulfillment-flow.ts'
const leads='tests/local/phase1-leads-flow.ts',freight='tests/local/phase1-freight-flow.ts'
const file='tests/local/hq-stock-split.spec.ts',delivery='tests/local/hq-stock-delivery.ts'
const clock='tests/local/hq-stock-close.mjs'
const git=(...args)=>execFileSync('git',args,{encoding:'utf8',stdio:['ignore','pipe','ignore']}).trim()
const resume=process.argv.length===3 && process.argv[2]==='--resume'
const direct=process.argv.length===3 && process.argv[2]==='--direct'
const unsaved=process.argv.length===3 && process.argv[2]==='--partial-unsaved'
const handback=unsaved||process.argv.length===3 && process.argv[2]==='--partial-return'
const reload=handback||process.argv.length===3 && process.argv[2]==='--partial-reload'
const versioned=reload||process.argv.length===3 && process.argv[2]==='--partial'
const five=direct||resume||versioned||process.argv.length===3 && process.argv[2]==='--five'
const ceiling=process.argv.length===3 && process.argv[2]==='--partial-limit'
const cancel=process.argv.length===3 && process.argv[2]==='--partial-cancel'
const short=cancel||process.argv.length===3 && process.argv[2]==='--partial-short'
const usage=ceiling||short||five||process.argv.length===3 && process.argv[2]==='--usage'
const trial=process.argv.length===3 && process.argv[2]==='--trial'
const business=usage||trial||process.argv.length===3 && process.argv[2]==='--business'
const screens=[
  ['src/components/portal/client-portal.tsx',usage?'e7634c2dd541856e9044d989a232e5d8aa75bdb5':'c4ecdc222bfff38d4997c6fbb79d293a2a29f12f'],
  ['src/lib/commerce/stock-action.ts',usage?'4f17dd445c2518b90f2f9323885c676f51bb2c54':
    trial?'78c9184736a08f84be8f04614f67ee1461c71918':'22fc7376f1dfa4ca92fb6b01528274e0bc1a626c'],
  ['src/lib/growth/case-publications.ts','e3ec61ce240510c4b99d282a51b6e00a1ee2dd85'],
  ['src/app/(main)/deals/[id]/page.tsx','85bc887a2bca8be7e3fa64f0fade72e81d65bb48'],
  ['src/app/(main)/deals/[id]/production/page.tsx','38672732de30e48d1db9ebdbed85a3189eb60a93'],
  ['src/app/(main)/deals/[id]/settlement/page.tsx','057c5bef236fa6dd9b0dcc9ecc0e3a108e274988'],
]
if((process.argv.length!==2 && !business) || process.env.BAO_TEST_STACK!=='isolated' ||
  dirname(root)!==realpathSync(tmpdir()) || !basename(root).startsWith('bao-hq-review-') ||
  realpathSync('tests/local')!==join(root,'tests/local') || git('rev-parse','--show-toplevel')!==root ||
  git('log','-1','--format=%s')!=='Ephemeral offline BAO review only' || git('diff','--name-only','HEAD') ||
  git('diff','--name-only','HEAD^','HEAD','--','tests/local','tests/e2e','scripts/measure-phase1-browser.mjs',
    'src/components/process/invoice-panel.tsx',...(business?[]:['src/components/portal/client-portal.tsx'])) ||
  git('hash-object',base)!=='ddffc34debbd5aac314987a2c67bbdb4d92dfd2b' ||
  git('hash-object',flow)!=='5268fb4d5a8a478cba828f70a8860e075037c0b4' ||
  (five && git('hash-object',freight)!=='fe5f3f469fc45fe2d05df67b1d9f0e9470f5ee18') ||
  (five && git('hash-object',leads)!=='26b76f808c5177c034147618e842d29ed299a3fb') ||
  (business?screens.some(([path,hash])=>git('hash-object',path)!==hash):
    git('hash-object','src/components/portal/client-portal.tsx')!=='a59593781ace199103e81bb82f8c62c70d2517be') ||
  [file,delivery,clock,'.next',...(business?['stock-inbound.png','stock-received.png','stock-reserved.png','stock-outbound.png']:[]),'.env','.env.local','.env.production','.env.production.local','.env.test','.env.test.local'].some(f=>existsSync(f)))
  throw Error('Expected the pinned isolated review workspace')
for(const path of ['src/lib/finance/delivery-balance.ts','src/lib/finance/stock-source.ts','src/lib/finance/storage-bill.ts',
  'src/lib/commerce/usage.ts','src/lib/finance/supply-records.ts','src/lib/finance/replenishment.ts','tests/hq-order-stock.mjs','tests/hq-supply.mjs']){
  if(!existsSync(path)||realpathSync(path)!==join(root,path)||!git('ls-files','--',path))
    throw Error('Assemble the assigned finance readers first')
}
function change(input,anchor,replacement){
  if(input.split(anchor).length!==2)throw Error('Check the pinned paper cup example')
  return input.replace(anchor,()=>replacement)
}
function before(input,anchor){
  const parts=input.split(anchor)
  if(parts.length!==2)throw Error('Check the pinned delivery steps')
  return parts[0]
}

// Keep the original synthetic accounts, commercial terms, two-sided proof
// and production checks. The split branch ends at partial deliveries, never at a
// "delivered" transition or the collection of a final payment.
let example=before(readFileSync(base,'utf8'),'  const shippedDocs=await runFulfillmentFlow(')
example=change(example,"from './phase1-fulfillment-flow'","from './hq-stock-delivery'")
example=change(example,'"packing":"100個箱入り"','"packing":"20個箱入り"')
// Assign only the newly created synthetic company. The example rate is
// for a current stock reference, never a billing or payment instruction.
example=change(example,"const staff=await actor('staff','sales'),client=",'const client=')
example=change(example,"  await ok(admin.from('clients').insert([{id:company,company_name:companyName,email:customerMail}",
  `  const staff=await actor('staff','sales')
  const salesId=sessions.get('staff')?.user.id
  if(!salesId)throw Error('Missing synthetic salesperson')
  await ok(admin.from('clients').insert([{id:company,company_name:companyName,email:customerMail,
    assigned_sales_ids:[salesId],uses_storage_service:true,storage_rate_config:{monthly_per_carton:125}}`)
example=change(example,'合成紙カップをリードから版の固定、半額前受、工場の両者校正、製造、分便の検収まで進める',
  '紙カップ100個の直送と保管を分け、再検収、確保、出庫と残数を照合する')
example+=`  await runFulfillmentFlow({orderId,admin,staff,client,factory,page})
  const colleague=await actor('colleague','sales')
  const {verifyOrderStock}=await import('../hq-order-stock.mjs')
  const {readAtClose}=await import('./hq-stock-close.mjs')
  const inspect=${business}?async(stage:string,units:number,fee:string,eta?:string)=>{
    await role('staff')
    await view(detail+'/production?order='+orderId)
    await page.getByRole('link',{name:'在庫・保管料を確認'}).click()
    const panel=page.getByRole('region',{name:'在庫・保管料'})
    const reserved=stage==='reserved'?10:0
    await expect(panel).toContainText('帳簿 '+units+'個　確保済み '+reserved+'個　利用可能 '+(units-reserved)+'個')
    if(stage==='inbound'){
      await expect(panel).not.toContainText('直送検収')
      await expect(panel).not.toContainText('倉庫出庫')
    }else{
      const dispatch=stage==='outbound'?'10個（顧客の検収は未確認）':'0個'
      await expect(panel.getByText('直送検収 60個／60個　入庫 40個　倉庫出庫 '+dispatch,{exact:true})).toBeVisible()
    }
    await expect(panel).toContainText('実棚と消費は未確認')
    await expect(panel).toContainText('法人の保管料目安　'+fee)
    if(eta)await expect(panel).toContainText('未入庫 20個　到着予定 '+eta)
    else await expect(panel).not.toContainText('未入庫')
    await expect(panel.getByRole('button')).toHaveCount(0)
    await panel.screenshot({path:${JSON.stringify(root)}+'/stock-'+stage+'.png'})
    console.log('PASS HQ sales stock',stage,units,fee)
  }:undefined
  const workdir=process.cwd()
  try{
    process.chdir(resolve(testInfo.file,'../../..'))
    const inspectTrial=${trial}?async context=>{
      await role('client')
      await view('/portal?tab=stock')
      const {showTrial}=await import('../hq-usage-browser.mjs')
      await showTrial({context,page,expect,folder:process.cwd()})
    }:undefined
    const inspectUsage=${usage}?async context=>{
      await role('client')
      await view('/portal?tab=stock')
      const {showUsage}=await import('../hq-usage-browser.mjs')
      await showUsage({context,page,expect,folder:process.cwd()})
    }:undefined
    await verifyOrderStock({staff,quoteId:quote.id,colleague,client,foreign,orderId,company,dealId,agreementId:contract.id,today:date(),uuid,inspect,inspectUsage,
      order:orders[0].snapshot,other,readAtClose,inspectTrial,versioned:${versioned}})
  }finally{process.chdir(workdir)}
  verifyRender()
})
`

// Reuse the QC, lot, operators and transport evidence. Deliver only 3 x 20.
// The original (20, 20, 60) case is tested separately without this split.
const source=readFileSync(flow,'utf8')
let partial=before(source,"  expect((await execute(staff,'advance_shipped',{plan_id:planIds[0]})).error).not.toBeNull()")
partial=change(partial,'release(60,60)','release(20,60)')
partial=change(partial,'[20,20,60]','[20,20,20]')
partial=change(partial,'cartons:2,shipping_ref','cartons:1,shipping_ref')
const start='  for (const [index,p] of planned.entries()) {'
const path=before(source,"    if (index===0) {")
if(path.split(start).length!==2)throw Error('Check delivery inspection anchor')
const inspection=five?`    const {inspectShipment}=await import('../hq-five-inspect')
    await inspectShipment(page,role,orderId,p,index,received_on,sessions.get('client')?.user.id,()=>context(client),
      ()=>checked(staff.from('fulfillment_inspections')
        .select('id,plan_id,created_by,received_on,accepted,defective,resolves,evidence').eq('plan_id',pid)))
`:`    if(index===0){
      const pending=uuid()
      await checked(execute(client,'inspect',{...receipt,accepted:19,defective:1,evidence:'Synthetic damaged rim'},pending))
      await checked(execute(client,'inspect',{...receipt,accepted:1,expected_accepted:19,expected_defective:1,
        resolves:pending,evidence:'Synthetic rim rechecked'}))
    }else await checked(execute(client,'inspect',receipt))
`
partial+=`  for(const p of planned)await checked(execute(factory,'report',{
    plan_id:p.id,kind:'factory_dispatched',clearance_id:p.clearance_id,occurred_at,source:'Synthetic dispatch',reference:'CN-'+uuid(),
  }))
`+start+path.split(start)[1]+`${inspection}  }
  expect((await current()).deal_status).toBe('in_production')
}
`
// Separate allocation boundary. Submit 92 through the same QC command;
// never change the 100-unit order or edit an existing approval or posting.
if(ceiling){
  partial=change(partial,'quantity:100,completed_on:qcInfo.today','quantity:92,completed_on:qcInfo.today')
  partial=change(partial,'quantity:100,expected_allocated:0','quantity:92,expected_allocated:0')
  for(const [left,occurrences] of [[100,3],[80,2],[60,1]]){
    const call='release(20,'+left+')'
    if(partial.split(call).length!==occurrences+1)throw Error('Review the approved lot balance')
    partial=partial.replaceAll(call,'release(20,'+(left-8)+')')
  }
}
// Test a short first receipt on a separate, fully approved lot. A hold
// must not be explained by the lower QC ceiling from the other fixture.
if(short||ceiling){
  const verify=short?'verifyPartialShort':'verifyPartialLimit'
  example=before(example,"  const {verifyOrderStock}=await import('../hq-order-stock.mjs')")+`
  const {${verify}}=await import('../hq-order-stock.mjs')
  const workdir=process.cwd()
  try{
    process.chdir(resolve(testInfo.file,'../../..'))
    await ${verify}({staff,colleague,client,foreign,dealId,company,orderId,${cancel?'cancel:true,':''}
      agreementId:contract.id,quoteId:quote.id})
  }finally{process.chdir(workdir)}
  verifyRender()
})
`
  example=change(example,'紙カップ100個の直送と保管を分け、再検収、確保、出庫と残数を照合する',
    cancel?'直送60個、未受領の倉庫予定20個を取り消し、再利用せずに保留する':
    short?'工場検品100個、最初の倉庫予定20個に対し実入庫19個で次便を保留する':
    '工場検品92個、直送60個の同じ発注で倉庫予定20個の二重割当と自動減数を拒否する')
}

// Bind a synthetic close only inside the finance reader. The existing
// authenticated clients, DB, Playwright and the rest of this test keep
// their real clocks. No edits to a posting, JWT or the production reader.
const built=buildSync({entryPoints:['src/lib/finance/supply-records.ts'],platform:'node',bundle:true,
  write:false,format:'iife',globalName:'financeReader',define:{Date:'ClosingDate'}})
const closedReader=`
export function readAtClose(asOf){
  const fixed=Date.parse(asOf+'T01:00:00Z')
  class ClosingDate extends Date {
    constructor(value=fixed){super(value)}
    static now(){return fixed}
  }
  ${built.outputFiles[0].text}
  return financeReader.readPurchaseSupply
}
`


// The split uses each owner's signed-in desk. Synthetic carrier identities
// must be ready before the sales operator opens the order. Keep the rejected
// release attempts. The separate direct run retains the release race checks.
function splitTransfers(input){
  let flow=input
  function edit(from,to){flow=change(flow,from,to)}
  edit(`  const lotId=uuid()
  await checked(execute(staff,'lot',lot,lotId))`,'')
  edit('  const foodId=uuid()',`  const {openLotDesk}=await import('../hq-five-lot')
  const {approveCartons}=await import('../hq-five-allocation')
  await role('staff')
  const {lotId,food}=await openLotDesk(page,deal,orderId,lot,current)
  const origin=await checked(staff.from('fulfillment_lots')
    .select('order_id,submission_id,created_by').eq('id',lotId).single())
  expect(origin).toEqual({order_id:orderId,submission_id:submission.submission_id,created_by:sessions.get('staff')?.user.id})
  let foodId:string=uuid()`)
  edit(`  await checked(execute(staff,'food',{
    expected_revision:0,approved:true,inspection_required:true,filing_required:true,certificate:'Synthetic food cert 1',
    manufacturer:'Synthetic manufacturer',material_scope:'Cup and coating',examiner:'Synthetic examiner',
  },foodId))`,'  foodId=await food()')
  const race=flow.slice(flow.indexOf('  const first=release(20,100),key=uuid()'),flow.indexOf('  const planned=(await current()).plans'))
  if(!race.includes("await checked(execute(staff,'release',release(20,60)))")||!race.includes('const competing=await Promise.all('))
    throw Error('Review original approval and allocation checks')
  edit(race,'  await approveCartons(page,initial,release,current)\n')
  edit(`  for(const p of planned)await checked(execute(factory,'report',{
    plan_id:p.id,kind:'factory_dispatched',clearance_id:p.clearance_id,occurred_at,source:'Synthetic dispatch',reference:'CN-'+uuid(),
  }))`,`  const {dispatchPlans}=await import('../hq-five-dispatch')
  await role('factory')
  await dispatchPlans(page,orderId,planned,stamp,current)
  const issued=await checked(staff.from('fulfillment_reports').select('plan_id,created_by')
    .in('plan_id',planIds).eq('kind','factory_dispatched'))
  expect(issued?.map(r=>r.plan_id).sort()).toEqual([...planIds].sort())
  expect(issued?.every(r=>r.created_by===sessions.get('factory')?.user.id)).toBe(true)`)
  return flow
}

// Keep terms, money and proof on the login of their owner. This fixture is
// pinned above. Refuse to produce a synthetic success for an unrecognised path.
function supplierAndProof(input){
  let example=input
  const edit=(from,to)=>{example=change(example,from,to)}
  edit("  const proposal=await ok(factoryAction(factory,'propose_terms',{total_usd:'10',upfront_usd:'10',lead_days:20,payment_mode:'full_prepaid',\n    balance_due:'before_shipment',expected_bank:(await workflow(factory)).registered_bank}))",`  const {proposeSupplier,ackSupplier}=await import('../hq-five-supplier')
  const {agreeSupplier,reportSupplier}=await import('../hq-five-supplier-staff')
  const {openProofDesk,continueProduction,openManufacture}=await import('../hq-five-proof-entry')
  await role('factory')
  const proposal=await proposeSupplier(page,orderId,()=>workflow(factory))`)
  edit("  await ok(factoryAction(staff,'agree_terms',{terms_id:proposal.terms_id,expected_terms:(await workflow(staff)).terms[0],bank_verified:true,bank_evidence:'合成原本を照合',note:'合成合意'}))",
    "  await role('staff')\n  await agreeSupplier(page,dealId,orderId,proposal.terms_id,()=>workflow(staff))")
  edit("  const transfer=await ok(factoryAction(staff,'report_transfer',{amount_usd:10,sent_on:days.start,reference:'TEST-'+uuid(),sent_confirmed:true}))",
    '  const transfer=await reportSupplier(page,orderId,days.start,()=>workflow(staff))')
  edit("  await ok(factoryAction(factory,'ack_receipt',{report_id:transfer.report_id,amount_usd:10,received_on:days.start,bank_reference:'TEST-'+uuid(),bank_confirmed:true}))",
    "  await role('factory')\n  await ackSupplier(page,orderId,transfer.report_id,days.start,()=>workflow(factory))")
  edit("  expect(await nextFactory()).toBe('upload')",`  expect(await nextFactory()).toBe('upload')
  await role('staff')
  await openProofDesk(page,dealId,orderId,'V1')`)
  edit("  await role('staff');await view(detail+'?step=9')","  await role('staff')\n  await openProofDesk(page,dealId,orderId,'V2')")

  // Identity changes and damaged originals are exercised by the direct case.
  // In this case the same five desks keep their original roles across the job.
  edit("  await originalRecovery(finalProof.id,revisedBytes,bytes,()=>blocked(answer(factory,finalProof.id,'approve',revisedSha),/校正の原本/))",'')
  const switched=example.slice(example.indexOf("  // The same identity cannot reuse"),example.indexOf("  await role('client');await view('/portal')"))
  if(!switched.includes('finally{await changeProfile')||!switched.includes('別の担当者'))throw Error('Missing original proof guards')
  edit(switched,`  expect(await nextFactory()).toBe('client')
  expect((await getProofs(staff,orderId))[0].history[0].decisions).toHaveLength(1)
`)
  edit("  await view('/portal')\n  await expect(page.locator('a[href*=\"'+orderId+'\"]')).toHaveCount(0)","  await expect(page.locator('a[href*=\"'+orderId+'\"]')).toHaveCount(0)")
  edit("  await view('/portal')\n  const proofLink=page.getByRole('link',{name:/校正を確認して回答/})","  const proofLink=page.getByRole('link',{name:/校正を確認して回答/})")
  edit("  await view('/factory')\n  const reviewLink=page.getByRole('link',{name:'查看最新校样并答复 →'})","  const reviewLink=page.getByRole('link',{name:'查看最新校样并答复 →'})")
  edit("  await role('client');await view('/portal')","  await role('client')")
  edit("  await view('/portal')\n  await expect(proofLink).toHaveCount(0)",`  const home=page.getByRole('navigation',{name:'作業メニュー',exact:true}).getByRole('link',{name:'案件・在庫',exact:true})
  await expect(home).toHaveAttribute('href','/portal')
  await home.click()
  await expect(page).toHaveURL('http://127.0.0.1:3200/portal')
  await expect(proofLink).toHaveCount(0)`)
  edit("  await view(detail+'?step=9')","  const handOver=await continueProduction(page,dealId,orderId,9)")
  edit("  expect(await nextFactory()).toBe('start')","  expect(await nextFactory()).toBe('start')\n  await handOver()")
  edit("  await view('/factory/orders/'+orderId)",'  await openManufacture(page,orderId)')
  edit("  await view(detail+'?step=10')","  const onStart=await continueProduction(page,dealId,orderId,10)")
  edit("  await expect(page.getByRole('link',{name:'検品・出荷条件を確認',exact:true})).toBeVisible()","  await expect(page.getByRole('link',{name:'検品・出荷条件を確認',exact:true})).toBeVisible()\n  await onStart()")
  return example
}
const helpers=[]
if(five){
  example=cupForms(example,true)
  // The signed-in home already lists the same pending quote. Open it once
  // for the decision. The direct trial retains the separate keyboard tour.
  example=change(example,"  await view('/portal')\n  const caseMenu=",`  const {fivePortal}=await import('../hq-five-portal')
  const portal=await fivePortal(page,signed.id)
  const caseMenu=`)
  const tour=example.slice(example.indexOf("  await answerQuote.press('Enter')"),example.indexOf("  const progress=page.getByRole('list',{name:'案件の進捗'})"))
  if(!tour.includes("  await view('/portal?tab=deals')"))throw Error('Check the original quote tour')
  example=change(example,tour,'')
  const tabs=example.slice(example.indexOf("  await caseMenu.getByRole('button',{name:'在庫 ・ 出荷'}).press('Enter')"),
    example.indexOf('  const poArgs='))
  if(!tabs.includes("  await expect(answerQuote).toBeInViewport()"))throw Error('Check the original home tabs')
  example=change(example,tabs,'')
  example=change(example,"  await view('/portal/documents')",'  await portal.billing()')

  // First assessment, without staging the other test case's five historical
  // category, suspension and appeal events. Negative access checks stay in place.
  const assess=example.slice(example.indexOf("  const key=uuid()\n  const wrong="),
    example.indexOf("  await expect(page.getByText(/紙カップの設備・品質を承認済み/))"))
  if(!assess.includes("  await image('factory-review')")||!assess.includes('第5版'))throw Error('Check the original assessment version')
  example=change(example,assess,`  const {recordFiveReview}=await import('../hq-five-review')
  await recordFiveReview(page,staff,dealId,supplier,quote.id,image)
  await blocked(audit(staff,0,evaluation),/更新されました/)
`)
  example=change(example,"  await ok(audit(staff,5,{...site,reviewed_on:date()}))",'')
  example=change(example,"=>r.revision===5).orders).toBe(1)","=>r.revision===1).orders).toBe(1)")
  example=supplierAndProof(example)
  example=change(example,"  const issued=await ok(staff.rpc('save_issuer_company',{p_payload:issuer}))",'')
  example=change(example,'  await openFiveIntake(page,staff)',`  const {prepareIssuer}=await import('../hq-five-issuer')
  const issued=await prepareIssuer(page,staff,issuer)
  await openFiveIntake(page,staff)`)
  // Keep the original promised date in the ordinary case. The standalone
  // #9 example still exercises a separate date change on a signed order.
  example=change(example,"  await ok(staff.from('deals').update({desired_delivery_date:date(46)}).eq('id',dealId))",
    "  expect((await ok(staff.from('deals').select('desired_delivery_date').eq('id',dealId).single())).desired_delivery_date).toBe(date(45))")
  // The operator is already on this quote. Use this panel's own refresh
  // rather than opening a second copy of the case to record the same freight.
  example=change(example,"import {enterFreight,reconcileFreight} from './phase1-freight-flow'",
    "import {enterFreight,reconcileFreight} from './hq-stock-freight'")
  example=change(example,'  await enterFreight(page,dealId)','  await enterFreight(page,dealId,quote.id)')
  example=change(example,'issueSalesOffer(page,dealId,customerMail,verify)',
    'issueSalesOffer(page,dealId,customerMail,verify,true)')
  let shipping=change(readFileSync(freight,'utf8'),
    "  const path=target(dealId)+'?step='+step\n  await page.goto(path)",
    "  const path=target(dealId)+'?step='+step+(step===6?'&from=%2F':'')\n  if(step===13)await page.goto(path)")
  shipping=change(shipping,'export async function enterFreight(page:Page,dealId:string) {',
    'export async function enterFreight(page:Page,dealId:string,quoteId:string) {')
  shipping=change(shipping,'  const panel=await openPanel(page,dealId,6)',`  const panel=await openPanel(page,dealId,6)
  const active=panel.getByRole('combobox',{name:'商品・数量別の見積',exact:true})
  await expect(active).toHaveValue(quoteId)`)
  shipping=change(shipping,'  const saved=await openPanel(page,dealId,6)',`  await panel.getByRole('button',{name:'最新に更新',exact:true}).click()
  await expect(panel.getByText('記録しました。',{exact:true})).toHaveCount(0)
  await expect(active).toHaveValue(quoteId)
  await expect(active.locator('option:checked')).toContainText('100個')
  await expect(panel.getByText('保存送料 ／ 1 USD',{exact:true})).toBeVisible()
  const saved=panel`)
  helpers.push(['tests/local/hq-stock-freight.ts',shipping])
  // openFiveIntake already reached this list from the mobile menu. Reuse
  // #9's form and guards in the generated spec, which imports the same helpers.
  const intake=change(readFileSync(leads,'utf8'),"  await page.goto('/leads')",
    "  expect(page.url()).toBe('http://127.0.0.1:3200/leads')")
  example=change(example,"import {leadToProject} from './phase1-leads-flow'",'')+
    '\n'+intake.slice(intake.indexOf('async function leadToProject('))
  partial=splitTransfers(shippingForms(partial,true))
  if(reload)partial=change(partial,"index,planned,actorId:sessions.get(part)?.user.id,",
    "index,planned,actorId:sessions.get(part)?.user.id,"+(unsaved?'reloadBeforeSave':'reloadAfterSave')+":index===1 && part==='export' && kind==='china_received',")
  example=change(example,"    await view(detail+'/production?order='+orderId)",`    const {openSupply}=await import('../hq-five-stock-entry')
    await openSupply(page,dealId,orderId)`)
  example=change(example,`      await view('/portal?tab=stock')
      const {showUsage}`,`      const {openMyStock}=await import('../hq-five-stock-entry')
      await openMyStock(page,orders[0].snapshot.item_name)
      const {showUsage}`)
  // The factory attaches all three originals on its order, with a fourth
  // label only after staff approved this same submission. No batch upload.
  const fixture=partial.slice(partial.indexOf('  const upload=async (kind:string,bytes:Buffer)=>{'),
    partial.indexOf("  const overall=await upload("))
  if(!fixture.includes("qc(factory,'register_asset'")||!fixture.includes("Customer could access a private QC file"))
    throw Error('Check the pinned QC file handling')
  partial=change(partial,fixture,`  const {fiveAssets}=await import('../hq-five-assets')
  const upload=fiveAssets(page,role,orderId,factory,client)
`)
  partial=change(partial,'import { createHash, randomUUID as uuid }','import { randomUUID as uuid }')
  partial=change(partial,"    ()=>checked(factory.rpc('factory_qc_context',{p_order_id:orderId})))",
    "    ()=>checked(factory.rpc('factory_qc_context',{p_order_id:orderId})),'uploaded')")
}
// Keep the real link and login tab for both the one-quote journey and
// the equal-amount case. The signed-in sales page remains separate.
const buyerMenu="  await role('client')\n  await page.setViewportSize({width:360,height:800})\n  const {fivePortal}="
if(five){
  example=change(example,'  await guest.close()','  // Keep the recipient on the original sign-in screen.')
  const enter="  await buyerPage.getByRole('link',{name:'顧客ポータルで支払条件を確認'}).press('Enter')"
  example=change(example,enter,`  await expect(buyerPage.getByText('番号 '+contract.snapshot.invoice_number+' ・ 発行日',{exact:false})).toBeVisible()
  const {prepareContractReturn}=await import('../hq-five-login')
  const destination=await prepareContractReturn(buyerPage)
${enter}`)
  example=change(example,'  const quoteList=await ok(shared(client))',`  destination.ready()
  await expect(buyerPage.getByRole('heading',{name:'クライアント様ログイン'})).toBeVisible()
  const quoteList=await ok(shared(client))`)
}
if(five&&!resume){
  const start=before(example,buyerMenu).length
  const transfer="  await role('staff')\n  await page.setViewportSize({width:1366,height:900})\n  await blocked(finance(staff,'advance_paid',inv)"
  const end=before(example,transfer).length
  if(end<=start)throw Error('Check the signed customer segment')
  const original=example.slice(start,end)
  let signed=change(original,buyerMenu,`  await buyerPage.setViewportSize({width:360,height:800})
  expect(signed.snapshot.number===contract.snapshot.invoice_number+'-Q').toBe(true)
  await access.continueBuyer(buyerPage,sessions.get('client')?.user.id,company,1)
  await observeDesk(buyerPage)
  const {fivePortal}=`)
  signed=change(signed,'fivePortal(page,signed.id)','fivePortal(buyerPage,signed.id)')
  signed=change(signed,'approveQuote(page,approved,','approveQuote(buyerPage,approved,')
  signed=change(signed,'pay.report(1394)','pay.report(1394,buyerPage)')
  // Only the original sales page can process the report that follows.
  signed=signed.replace(/\bpage\./g,'buyerPage.')
  if((signed.match(/\bpage\b/g)??[]).length!==1||!signed.includes('paymentFlow(page,role,dealId,invoice.id,'))
    throw Error('Check the signing and settlement pages')
  example=change(example,original,signed+`  destination.verify()
  buyerCheck()
  await guest.close()
  console.log('PASS HQ buyer return / same tab from agreement through login, approval, invoice and pending report')
`)
}
// A second quotation with the same amount. Stop at the first pending report.
if(resume){
  const first='  const poArgs=',last='  const report=await pay.report(1394)',tail='async function leadToProject('
  let prefix=before(example,buyerMenu)
  prefix=change(prefix,'紙カップ100個の直送と保管を分け、再検収、確保、出庫と残数を照合する',
    '契約からログインし、同額の2案件から対象の見積を承認して前金を申告する')
  const start=before(example,first).length,end=before(example,last).length+last.length,footer=before(example,tail).length
  if(start<=prefix.length||end<=start||footer<=end)throw Error('Check the signed quote boundary')
  let answer=example.slice(start,end)
  answer=change(answer,'approveQuote(page,approved,','approveQuote(buyerPage,approved,')
  answer=change(answer,'revision:contract.snapshot.revision,quoteId:quote.id}', 'revision:contract.snapshot.revision,quoteId:quote.id,pendingQuotes:2}')
  const invoice=before(answer,'  const inv={packet_id:invoice.id}').length
  const billing=before(answer,'  await portal.billing()').length
  if(invoice<=billing)throw Error('Check the signed billing boundary')
  answer=change(answer,answer.slice(billing,invoice),'  await check.toInvoice(invoice.id)\n')
  answer=change(answer,'paymentFlow(page,role,dealId,invoice.id,','paymentFlow(buyerPage,role,dealId,invoice.id,')
  example=prefix+`  const {prepareOtherQuote}=await import('../hq-pair-agreement.mjs')
  const {watchOtherQuote}=await import('../hq-five-resume')
  const otherQuote=await prepareOtherQuote({staff,client,external,supplier,company,dealId,cup,issuer,sellerId:issued.id,date,uuid})
  const actorId=sessions.get('client')?.user.id
  const check=await watchOtherQuote(buyerPage,staff,client,{company,actorId,dealId,signed,invoiceNumber:contract.snapshot.invoice_number,other:otherQuote})
  await buyerPage.setViewportSize({width:390,height:844})
  await access.continueBuyer(buyerPage,actorId,company)
  await observeDesk(buyerPage)
${answer}
  await check.verify(report.report_id,invoice.id)
  await width(buyerPage)
  destination.verify()
  buyerCheck()
  await guest.close()
  verifyRender()
  console.log('PASS HQ matched original contract / second of two equal quotes, answered edition reopened, one pending 1394, other unchanged')
})

`+example.slice(footer)
}
// A separate complete direct order. No warehouse fixture, earlier receipt or
// historical purchase can satisfy this branch. Use the three actual plan IDs,
// the signed-in work queues and the existing local-only note/PDF checks.
if(direct){
  partial=change(partial,'cartons:1,shipping_ref','cartons:quantity/20,shipping_ref')
  partial=change(partial,"await approveCartons(page,initial,release,current)","await approveCartons(page,initial,release,current,'direct')")
  partial=change(partial,'[20,20,20]','[20,20,60]')
  partial=change(partial,"await dispatchPlans(page,orderId,planned,stamp,current)","await dispatchPlans(page,orderId,planned,stamp,current,'direct')")
  partial=change(partial,"index,planned,actorId:sessions.get(part)?.user.id,","index,planned,actorId:sessions.get(part)?.user.id,mode:'direct',")
  partial=change(partial,".eq('plan_id',pid)))",".eq('plan_id',pid)),'direct')")
  partial=change(partial,start,`  expect(await task()).toBe('tracking')
  const {directDelivery}=await import('../hq-five-delivery')
  const delivery=directDelivery(page,initial,company.client_id,planned,current)
  await role('staff')
  await delivery.ship()
  expect((await current()).deal_status).toBe('shipped')
  const documents:string[]=[]
${start}`)
  const send="    await panel.getByRole('checkbox',{name:/顧客が全数を検収/}).check()"
  const end="  }\n  expect((await current()).deal_status).toBe('in_production')\n}\n"
  partial=change(partial,end,`    expect((await execute(client,'inspect',receipt)).error).not.toBeNull()
    await role('staff')
    await delivery.note(pid)
`+source.slice(before(source,send).length))
  const original=readFileSync(base,'utf8')
  const section=(first,last)=>{
    const a=before(original,first).length,b=before(original,last).length
    if(a>=b)throw Error('Review the signed-in settlement steps')
    return original.slice(a,b)
  }
  const prefix=before(example,'  await runFulfillmentFlow({orderId,admin,staff,client,factory,page})')
  const footer=before(example,'async function leadToProject(').length
  if(footer<=prefix.length)throw Error('Missing direct order prefix')
  example=change(prefix,'紙カップ100個の直送と保管を分け、再検収、確保、出庫と残数を照合する',
    '紙カップ100個の3便を全量直送し、検収、納品書、残額と前回の金額を照合する')+
    section('  const shippedDocs=await runFulfillmentFlow(', '  expect(evidence.current.all.decision)')+`
  const {openSettledCase}=await import('../hq-five-settled')
  const {readCustomerInspection,readDeliveredSource}=await import('../../src/lib/commerce/delivered-source')
  const acceptedDirect=async(stage:'before'|'pending'|'settled')=>{
    const inspected=await readCustomerInspection(client,dealId,orderId)
    expect(inspected,'signed inspection at '+stage).toEqual({state:'read',quantity:100,unit:'個',
      directAccepted:100,canReorder:false})
    expect(await readDeliveredSource(client,dealId)).toEqual(stage==='settled'?
      {state:'read',quantity:100,unit:'個',receivedCount:3,previousTotalJpy:2787,canReorder:false}:{state:'held'})
    console.log('PASS HQ customer inspection / 100 received before any reorder, balance '+stage)
  }
  await acceptedDirect('before')
  for(const viewer of [staff,foreign])expect(await readCustomerInspection(viewer,dealId,orderId)).toEqual({state:'held'})
  await role('staff')
  await openSettledCase(page,dealId,company,false)
`+section("  const agenda=page.getByRole('region',{name:'次の対応'})",'  await reconcileFreight(page,dealId)')+`
  const last=await pay.report(1393)
  await acceptedDirect('pending')
  await blocked(close(),/残額/)
  const final=await pay.confirm(last.report_id)
  expect(final.paid_in_full).toBe(true)
  await acceptedDirect('settled')
  await role('staff')
  await openSettledCase(page,dealId,company,true)
`+section("  await expect(agenda).toContainText('納品書・再注文を確認')\n  const completed=",'  await ok(close())')+`
  await role('client')
  await page.setViewportSize({width:390,height:820})
  const past=measureTask(page,'client-previous-order')
  const historyTab=page.getByRole('navigation',{name:'お客様の表示'}).getByRole('button',{name:/^案件の進捗/})
  await expect(historyTab).toBeVisible()
  if(await historyTab.getAttribute('aria-pressed')!=='true')await historyTab.click()
  await expect(historyTab).toHaveAttribute('aria-pressed','true')
  const list=page.getByRole('list',{name:'案件の進捗',exact:true})
  await expect(list).toContainText('コーヒースタンド 紙カップ')
  const one=list.locator('details').filter({has:page.getByText('前回の注文内容を確認',{exact:true})})
  await one.locator('summary').click()
  await expect(one).toContainText('100個　商品計（税込） 2,787円')
  await expect(one).toContainText('前回の金額です')
  await expect(one).toContainText('現在の価格と受付を確認するまで再注文は保留です。')
  await expect(page.getByRole('button',{name:'もう一度注文する'})).toHaveCount(0)
  await past()
  verifyRender()
  console.log('PASS HQ direct / 20 + 20 + 60 accepted, 3 matching local PDFs, 1394 + 1393 matched. Prior total only, no reorder or warehouse.')
})

`+example.slice(footer)
}
if(handback){
  // Stop before any further logistics entry, regardless of the buttons
  // available on a newly signed-in desk. Retain intake and render checks.
  const event="    await assigned('export','china_received')"
  partial=change(partial,event,event+`
    if(index===1){
      const {observeDeliveryHold}=await import('../hq-five-return')
      await observeDeliveryHold(page,role,initial,company.client_id,planned,current,${!unsaved})
      return 'observed-hold'
    }`)
  const prefix=before(example,'  await runFulfillmentFlow({orderId,admin,staff,client,factory,page})')
  const footer=before(example,'async function leadToProject(').length
  if(footer<=prefix.length)throw Error('Review return to the assigned shipment')
  example=change(prefix,'紙カップ100個の直送と保管を分け、再検収、確保、出庫と残数を照合する',
    unsaved?'第2便を保存する前に通信が切れた場合の営業と輸出担当を照合し、再入力はしない':
    '第2便の受領応答が消えた後で営業と輸出担当の通常入口を照合し、次の記録前に止める')+`
  expect(await runFulfillmentFlow({orderId,admin,staff,client,factory,page})).toBe('observed-hold')
  verifyRender()
})

`+example.slice(footer)
}
// Report observed interactions only after the scenario's final readback.
// Credentials, inbox navigation and direct fixture setup are not app events.
if(five)example=change(example,'  verifyRender()',`  verifyRender()
  const {reportJourney}=await import('../hq-five-counts')
  await reportJourney(page)`)
const generated=[[delivery,partial],[file,example],[clock,closedReader],...helpers]
for(const [path,content] of generated)transformSync(content,{sourcefile:path,loader:'ts',logLevel:'silent'})
const created=[]
try{
  for(const [path,content] of generated){
    writeFileSync(path,content,{flag:'wx',mode:0o600})
    created.push([path,content])
  }
  const run=spawnSync(process.execPath,['scripts/run-local-supabase-e2e.mjs',
    '--isolated','--built','--review-fixture','--reporter=list',basename(file)],{stdio:'inherit'})
  if(run.error||run.status!==0)process.exitCode=1
}finally{
  for(const [path,content] of created){
    if(readFileSync(path,'utf8')!==content)throw Error('Unexpected change to the temporary split test')
    unlinkSync(path)
  }
}

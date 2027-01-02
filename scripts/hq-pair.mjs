// Run the paired cup order, or the multi-product film example. Never edit the
// original tests or include these additions in a normal customer build.
import {execFileSync,spawnSync} from 'node:child_process'
import {existsSync,readFileSync,realpathSync,unlinkSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {basename,dirname,join} from 'node:path'
import {buildSync,transformSync} from 'esbuild'

const root=realpathSync(process.cwd())
const base='tests/local/phase1-paper-cup.spec.ts',flow='tests/local/phase1-fulfillment-flow.ts'
const file='tests/local/hq-pair.spec.ts'
const multi='tests/local/phase1-multi.spec.ts'
const film=process.argv.length===3 && process.argv[2]==='--film'
const collectionsScreen=process.argv.length===3 && process.argv[2]==='--collections-screen'
const supplierScreen=process.argv.length===3 && process.argv[2]==='--supplier-screen'
const accounts=supplierScreen||collectionsScreen||process.argv.length===3 && process.argv[2]==='--accounts'
const referral=process.argv.length===3 && process.argv[2]==='--referral'
const operationsScreen=process.argv.length===3 && process.argv[2]==='--operations-screen'
const business=accounts||referral||operationsScreen||process.argv.length===3 && process.argv[2]==='--business'
const supplyScreen=process.argv.length===3 && process.argv[2]==='--supply-screen'
const supply=supplyScreen||process.argv.length===3 && process.argv[2]==='--supply'
const clock='tests/local/hq-pair-close.mjs'
const journal='tests/local/hq-pair-journal.cjs'
const integrated=business||supply
const screens=[
  ['src/lib/finance/purchase-stock.tsx',supplyScreen?'891442061eb8d4882cb3e9e22258033d701aa156':'073b6e0ee94c96376ab4490b4607aed6da291e3b'],
  ['src/lib/growth/case-operations.ts',operationsScreen?'b755ab9b54da4399713131969ceb42eda2c258a1':'ba66da694ed3bb7af70a5b4bda039ee4deea3502'],
  ['src/lib/finance/settlement-check.tsx',collectionsScreen?'81f38c842b787264549c5e8df3edc36b3dffe4ce':
    supplierScreen?'1cfb12385b872d8e247d2c885dd06f969d5ab37c':'431b01d2c2ee8fd009c07f309ea27211fc3d7699'],
  ['src/components/portal/client-portal.tsx','c4ecdc222bfff38d4997c6fbb79d293a2a29f12f'],
  ['src/lib/growth/case-publications.ts','e3ec61ce240510c4b99d282a51b6e00a1ee2dd85'],
  ['src/app/(main)/deals/[id]/page.tsx','85bc887a2bca8be7e3fa64f0fade72e81d65bb48'],
  ['src/app/(main)/deals/[id]/production/page.tsx','38672732de30e48d1db9ebdbed85a3189eb60a93'],
  ['src/app/(main)/deals/[id]/settlement/page.tsx','057c5bef236fa6dd9b0dcc9ecc0e3a108e274988'],
]
const git=(...args)=>execFileSync('git',args,{encoding:'utf8',stdio:['ignore','pipe','ignore']}).trim()
if((process.argv.length!==2 && !film && !integrated) || process.env.BAO_TEST_STACK!=='isolated' ||
  dirname(root)!==realpathSync(tmpdir()) || !basename(root).startsWith('bao-hq-review-') ||
  realpathSync('tests/local')!==join(root,'tests/local') || git('rev-parse','--show-toplevel')!==root ||
  git('log','-1','--format=%s')!=='Ephemeral offline BAO review only' || git('diff','--name-only','HEAD') ||
  git('diff','--name-only','HEAD^','HEAD','--','tests/local','tests/e2e','scripts/measure-phase1-browser.mjs',
    'src/components/process/invoice-panel.tsx',...(integrated?[]:['src/components/portal/client-portal.tsx'])) ||
  (film && git('hash-object',multi)!=='6c0b2a8448c10d36c463fc9409474eea381556cb') ||
  git('hash-object',base)!=='ddffc34debbd5aac314987a2c67bbdb4d92dfd2b' ||
  git('hash-object',flow)!=='5268fb4d5a8a478cba828f70a8860e075037c0b4' ||
  (integrated?screens.some(([path,hash])=>git('hash-object',path)!==hash):
    git('hash-object','src/components/portal/client-portal.tsx')!=='a59593781ace199103e81bb82f8c62c70d2517be') ||
  [file,'.next',...(business?[journal]:[]),...(supplierScreen?['supplier.png']:[]),...(supply?[clock]:[]),...(referral?['referral.png']:[]),...(supplyScreen?['replenishment.png']:[]),...(business?['finance.png','quality.png','purchases.png','account.png','handoff.png','shipment.png']:[]),'.env','.env.local','.env.production','.env.production.local','.env.test','.env.test.local'].some(f=>existsSync(f)))
  throw Error('Expected the pinned isolated integration workspace')
for(const path of [...(film?[multi,'src/lib/product/film-order.ts','src/lib/product/catalog-adoption.ts',
  'tests/hq-catalog.mjs','tests/fixtures/product-adoption.ts']:[]),
  ...(business&&!accounts?['src/lib/product/shipment.ts']:[]),
  ...(process.argv[2]==='--business'?['tests/hq-pair-contact.mjs','src/lib/growth/communication.ts']:[]),
  ...(operationsScreen?['tests/hq-operations-screen.mjs','tests/hq-operations-source.mjs']:[]),
  ...(referral?['tests/hq-case-referral.mjs']:[]),
  ...(supply?['tests/hq-five-login.ts','src/lib/product/shipment.ts','tests/hq-order-stock.mjs','tests/hq-supply.mjs','src/lib/finance/supply-records.ts',
    'src/lib/finance/stock-source.ts','src/lib/finance/delivery-balance.ts','src/lib/finance/replenishment.ts',
    'src/lib/finance/storage-bill.ts']:[]),
  ...(business?['tests/hq-journal.mjs','tests/hq-catalog.mjs','src/lib/finance/case-accounting.ts','src/lib/finance/closing-records.ts',
    'src/lib/finance/purchase-settlement.ts','src/lib/finance/delivery-balance.ts']:[]),
  ...(supplierScreen?['tests/hq-supplier-screen.mjs']:[]),
  ...(collectionsScreen?['tests/hq-collection-screen.mjs','src/lib/finance/provider-collections.ts','src/lib/finance/issued-collections.ts']:[]),
  ...(accounts?['tests/hq-deposit.mjs','src/lib/finance/case-collections.ts','src/lib/finance/collections.ts','src/lib/finance/exercise.ts']:[]),
  'src/lib/commerce/delivered-source.ts','src/lib/product/packing-check.ts',
  'src/lib/product/customer-proof.ts','src/lib/finance/customer-receipts.ts','tests/hq-pair-agreement.mjs','tests/hq-pair-shipment.mjs']){
  if(!existsSync(path)||realpathSync(path)!==join(root,path)||!git('ls-files','--',path))
    throw Error('Assemble the customer and production readers first')
}

// Both source files are pinned above. Reuse the original session guards,
// customer sign-in, proof download, production dates and local media builder.
// No edits to the original owner files or shared customer page.
const source=readFileSync(base,'utf8').split('\n')
const lines=(from,to=from)=>source.slice(from-1,to).join('\n')
const original=lines(1,80).replace(/^test\('[^']+',async/m,"test('合成紙カップ2規格の個別校正と両便検収',async")
const media=readFileSync(flow,'utf8').split('\n').slice(21,53).join('\n')
const commands=[lines(455,456),lines(463,464),lines(466),lines(468,470)].join('\n')
const factory=commands.split('\n').map(line=>'  '+line).join('\n')
const example=media+'\n'+original+'\n'+`
  const {preparePair}=await import('../hq-pair-agreement.mjs')
  const {deliverPair}=await import('../hq-pair-shipment.mjs')
  const {readCustomerDocumentHistory,readCustomerDocumentTotals,readDeliveredSource}=await import('../../src/lib/commerce/delivered-source')
  const {readPurchaseReceipts}=await import('../../src/lib/finance/customer-receipts')
  const {readProductionCheck,readCupMaterialCheck}=await import('../../src/lib/product/packing-check')
  const {openCustomerProofSelection,preflightCustomerForm}=await import('../../src/lib/product/customer-proof')
  const BUSINESS=${business}
  if(BUSINESS){
    const scope={p_lead_id:leadId,p_client_id:company}
    const state=await ok(staff.rpc('phase1_lead_evidence',scope))
    const record=state.contacts.find((item:{id:string})=>item.id===contactId)
    if(!record?.tag||state.revision!==0)throw Error('Expected the initial synthetic consultation')
    await ok(staff.rpc('phase1_save_lead_evidence',{...scope,p_actor_id:sessions.get('staff')!.user.id,
      p_lead_version:state.leadVersion,p_revision:state.revision,p_request_id:uuid(),p_data:{
        contact_id:contactId,contact_tag:record.tag,brand_id:null,address_id:null,acquired_on:date(),
        provider:'合成相談フォーム',basis:'合成の社内案内確認',confidence:'verified',
        consent:'granted',purpose:'growth',restriction:null,stopped:false,resume_reason:null}}))
    // Without an appointed desk a review URL must still open this case.
    await view(detail+${process.argv[2]==='--business'?"'?check=creative'":"''"})
    const facts=page.locator('#case-info')
    if(!await facts.isVisible())await page.locator('[aria-controls="case-info"]').click()
    if(${process.argv[2]==='--business'}){
      await expect(page.getByRole('heading',{name:'原稿の再審査'})).toHaveCount(0)
      await expect(page.locator('details.deal-ledger > span[hidden],.impact-case')).toHaveCount(0)
      await expect(facts.locator('nav[aria-label="案件の業務台帳"]')).toHaveCount(1)
      console.log('PASS HQ ordinary case / No appointment, existing ledger only. Review URL stays on the case.')
    }
    await facts.getByText('営業の確認事項',{exact:true}).click()
    await expect(facts.getByRole('link',{name:'相談記録を確認'})).toHaveAttribute('href','/leads/'+leadId)
    await expect(facts).toContainText('法人番号を確認する')
    await expect(facts).not.toContainText('引き継ぎ状況を確認できません')
    await expect(facts).toContainText('受注経路の登録')
    await facts.screenshot({path:${JSON.stringify(join(root,'account.png'))}})
    console.log('PASS HQ sales / signed-in salesperson opened the linked case and the next account check.')
    const taskId=uuid(),handoffTitle=${operationsScreen?"'合成 紙カップの納期を確認'":"'合成 紙カップの規格を確認'"}
    const handover=(id:string,input:object)=>ok(staff.rpc('phase1_handoff_apply',
      {...deal,p_request_id:id,p_input:input}))
    await handover(taskId,{kind:'add',subject:'deal',subjectId:dealId,dependsOn:null,
      action:handoffTitle,party:'us',ownerId:sessions.get('staff')!.user.id,importance:'review',
      dueAt:new Date(Date.now()+86400000).toISOString()})
    const reopen=async()=>{
      await view(detail)
      if(!await facts.isVisible())await page.locator('[aria-controls="case-info"]').click()
    }
    await reopen()
    const intake=facts.getByText('営業の確認事項',{exact:true})
    const follow=facts.getByText('引き継ぎの確認事項',{exact:true})
    await expect(intake).toHaveCount(0)
    await follow.click()
    const openTask=facts.getByRole('link',{name:'引き継ぎ内容を確認'})
    await expect(openTask).toHaveAttribute('href','#handoff-'+dealId)
    await expect(facts).toContainText('（日本時間）')
    await facts.screenshot({path:${JSON.stringify(join(root,'handoff.png'))}})
    ${operationsScreen?`const before=process.cwd()
    try{
      process.chdir(${JSON.stringify(root)})
      const {verifyOperationsScreen}=await import('../hq-operations-screen.mjs')
      await verifyOperationsScreen({page,staff,dealId,taskId,leadId,handoffTitle,reopen,facts,folder:process.cwd()})
    }finally{process.chdir(before)}`:''}
    if(!${operationsScreen}){
      await openTask.click()
      const work=page.locator('#handoff-'+dealId).getByRole('region',{name:'並行して進める作業'})
      await expect(work).toBeVisible()
      await expect(work.getByRole('listitem').filter({hasText:handoffTitle})).toBeVisible()
      await handover(uuid(),{kind:'complete',taskId,evidence:'合成 規格を照合済み'})
    }
    await reopen()
    await expect(follow).toHaveCount(0)
    await intake.click()
    await expect(facts.getByRole('link',{name:'相談記録を確認'})).toHaveAttribute('href','/leads/'+leadId)
    console.log('PASS HQ handoff / assigned work opened in the case. Once complete, the same consultation was next.')
    if(${operationsScreen}){
      verifyRender()
      return
    }
    if(${referral}){
      const {checkReferral}=await import('../hq-case-referral.mjs')
      await checkReferral({page,expect,leadId,facts,reopen,intake,capture:${JSON.stringify(join(root,'referral.png'))}})
      verifyRender()
      return
    }
  }
  const {orders,subtotalJpy,taxJpy,totalJpy}=await preparePair({staff,client,external,supplier,company,dealId,cup,issuer,date,uuid})
  if(${process.argv[2]==='--business'}){
    const {verifyPairContact}=await import('../hq-pair-contact.mjs')
    await verifyPairContact({staff,dealId,company,leadId,contactId,supplier,orders})
  }
  expect([orders.length,subtotalJpy,taxJpy,totalJpy]).toEqual([2,5066,507,5573])
  console.log('PASS HQ pair agreement / two signed lines, two orders, one settlement, total tax rounded once.')
  const held={state:'held'}
  const history=()=>readCustomerDocumentHistory(client,dealId)
  expect(await history()).toEqual(held)
  const totals=()=>readCustomerDocumentTotals(client,dealId)
  expect(await totals()).toEqual(held)
  const starts=[]
  const purchase=(db:SupabaseClient,order:string,today:string)=>readPurchaseReceipts(db,{id:dealId,order},today)
  const verifyPurchase=async(index:number,today:string,received:boolean)=>{
    const result=await purchase(staff,orders[index].orderId,today)
    expect(result).toEqual({state:'read',canPay:false,bankDebitJpy:null,customer:null,peakAdvanceJpy:null,
      supplier:{currency:'USD',orders:1,unreportedOrders:0,agreedUsd:'10.0000',reportedUsd:'10.0000',
        unreportedUsd:'0.0000',receivedUsd:received?'10.0000':null,unconfirmedUsd:received?'0.0000':null,
        unconfirmedReports:received?0:1}})
  }
  for(const [index,{orderId}] of orders.entries()){
    // The original fixture uses the same synthetic USD 10 terms for each
    // independent factory order. No real bank, recipient or transfer exists.
${factory}
    if(index===1){
      // The other order is already confirmed. Same factory and amount
      // do not imply that this order's payment has been received too.
      await verifyPurchase(0,days.start,true)
      await verifyPurchase(1,days.start,false)
      expect((await purchase(staff,orders[0].variantId,days.start)).state).toBe('held')
      expect((await purchase(foreign,orderId,days.start)).state).toBe('held')
    }
  ${lines(473)}
    if(index===1)await verifyPurchase(1,days.start,true)
    await blocked(start(),/校正/)
    starts.push(start)
  }
  console.log('PASS HQ pair supplier / two equal USD 10 reports, one pending then confirmed. No customer split or bank proof.')
  const rights={upload:false,manufacture:false,rights:'unknown'}
  const restriction={manufacture:false,purchase:false}
  const packing={state:'match',unit:'個',requested:20,reply:20,ordered:20,...restriction}
  async function proof(index:number,state:string){
    const order=orders[index].orderId
    const waiting=state==='review'?{waiting:['client','factory']}:{}
    expect(await readProductionCheck(staff,{id:dealId,order}),'production selection '+index+' '+state)
      .toEqual({packing,proof:{state,...waiting,...restriction,upload:false}})
    const target={id:order}
    const opening=await openCustomerProofSelection(client,target)
    expect(opening.guidance,'customer selection '+index+' '+state).toEqual({state,...rights,
      next:state==='initial'||state==='review'?'client':null})
    return opening
  }
  const key=(index:number)=>({id:orders[index].orderId})
  const first=await proof(0,'initial')
  const secondOpening=await proof(1,'initial')
  expect((await openCustomerProofSelection(foreign,key(0))).guidance).toEqual({...rights,state:'blocked',next:null})
  const invalid=await readProductionCheck(staff,{id:dealId,order:orders[1].quoteId})
  expect(invalid.packing.state).toBe('held')
  for(const {orderId:order} of orders){
    const selected={id:dealId,order}
    expect(await readCupMaterialCheck(staff,selected)).toMatchObject({
      state:'unlinked',reuseBaseModel:false,physicalSample:'pending',...restriction,
    })
    expect(await readCupMaterialCheck(foreign,selected)).toEqual({state:'held',reuseBaseModel:false,upload:false,...restriction})
  }
  console.log('PASS HQ materials / separate purchases, catalogue records missing. Model reuse held for both.')
  await role('staff')
  await page.setViewportSize({width:1366,height:900})
  await view(detail+'?step=9')
  const denied={state:'held',...rights,details:null,printFit:'unknown'}
  const files=[]
  for(const [index,{orderId}] of orders.entries()){
    const size=index?32:16
    const bytes=await page.screenshot({caret:'initial',clip:{x:0,y:0,width:size,height:16}})
    const pick={version:'V1',file:new File([Uint8Array.from(bytes)],'cup.png',{type:'image/png'})}
    const current=index?secondOpening:first
    const expected={state:'initial',...rights,printFit:'unknown',
      details:{kind:'imageHeader',format:'png',unit:'px',width:size,height:16}}
    if(!index)expect(await current.preflight(client,key(index),pick)).toEqual(expected)
    const lookedUp:{dealId:string,orderId:string,variantId:string}[]=[]
    const reviewed=await current.preflightWithReview(client,key(index),pick,async selected=>{
      lookedUp.push(selected)
      return []
    })
    expect(lookedUp).toEqual([{dealId,orderId,variantId:orders[index].variantId}])
    expect(reviewed).toEqual({...denied,rightsRecord:'held'})
    const separate=await openCustomerProofSelection(client,key(index))
    expect(await separate.preflight(client,key(1-index),pick)).toEqual(denied)
    const label=page.locator('a[href="/deals/'+dealId+'/production?order='+orderId+'"]')
    let panel=page.getByRole('region',{name:'発注ごとの確認'}).locator(':scope > div').filter({has:label})
    let checked=false
    if(index){
      // Use the real customer panel on the second purchase. Inspect just the
      // local upload body before it reaches the existing isolated route.
      await role('client')
      await view('/portal/shipments/'+orderId)
      panel=page.getByRole('region',{name:'入稿・校正',exact:true})
      const signed=await client.auth.getUser()
      const actorId=signed.data.user?.id
      if(signed.error||!actorId)throw Error('Expected signed-in buyer for the selected proof')
      const displayed={dealId,actorId,companyId:company,orderId,variantId:orders[index].variantId,
        specRevision:orders[index].specRevision,proofId:null}
      const url=new URL('/external/packaging-file',page.url())
      await page.route(url.href,async route=>{
        const request=route.request()
        try{
          const body=request.postDataBuffer(),type=await request.headerValue('content-type')
          if(request.method()!=='POST' || !body || !type?.startsWith('multipart/form-data;'))throw Error('form')
          const form=await new Response(Uint8Array.from(body),{headers:{'content-type':type}}).formData()
          expect(await preflightCustomerForm(client,{...displayed,orderId:orders[0].orderId},form)).toEqual(denied)
          expect(await preflightCustomerForm(client,displayed,form)).toEqual(expected)
          const originals=await getProofs(client,orderId)
          expect(originals).toHaveLength(1)
          expect(originals[0].history).toHaveLength(0)
          checked=true
        }finally{
          if(checked)await route.continue()
          else await route.abort()
        }
      },{times:1})
    }
    await expect(panel).toHaveCount(1)
    await panel.getByLabel('校正版番号').fill('V1')
    await panel.getByLabel('校正ファイル').setInputFiles({name:'cup.png',mimeType:'image/png',buffer:bytes})
    await panel.getByRole('button',{name:'校正版を登録',exact:true}).click()
    await expect(panel.getByRole('button',{name:'校正をダウンロード · V1'})).toBeVisible()
    if(index){
      expect(checked).toBe(true)
      console.log('PASS HQ preflight / buyer multipart, selected PO only. No write before the normal local submission.')
    }
    const rows=await getProofs(staff,orderId)
    expect(rows).toHaveLength(1)
    expect(rows[0].history).toHaveLength(1)
    const latest=rows[0].history[0],digest=createHash('sha256').update(bytes).digest('hex')
    expect(latest.version).toBe('V1')
    expect(latest.digest).toBe(digest)
    expect(await current.preflight(client,key(index),pick)).toEqual(denied)
    files.push({id:latest.id,digest})
    await proof(0,'review')
    await proof(1,index?'review':'initial')
  }
  expect(files[0].id).not.toEqual(files[1].id)
  expect(files[0].digest).not.toEqual(files[1].digest)
  console.log('PASS HQ pair proof / two V1 files distinguished. Other order, prior opening and unrelated login held.')
  for(const [name,db] of [['factory',factory],['client',client]] as const){
    await role(name)
    for(const {id,digest} of files){
      const file=await fileRequest(page,id)
      expect(file.status()).toBe(200)
      expect(createHash('sha256').update(await file.body()).digest('hex')).toBe(digest)
      await ok(db.rpc('phase1_review_proof',{p_file_id:id,p_digest:digest,p_decision:'approve',p_basis:'確認'}))
    }
  }
  for(const index of [0,1])await proof(index,'approved')
${lines(592,597)}
  for(const start of starts)await ok(start())
${lines(604,608)}
  for(const index of [0,1])await proof(index,'started')
  console.log('PASS HQ pair production / two independent proofs, factory and buyer decisions, two starts, one case.')
  const {readCaseShipment}=await import('../../src/lib/product/shipment')
  let pending=0
  const afterFirst=async()=>{
    expect(await history()).toEqual(held)
    expect(await totals()).toEqual(held)
    expect(await readDeliveredSource(client,dealId)).toEqual(held)
    const partial=await readCaseShipment(staff,{id:dealId})
    expect(partial).toMatchObject({state:'read',schedule:{partial:true,acceptedOn:null}})
    pending++
  }
  const {planIds,documents}=await deliverPair({admin,staff,client,factory,page,company,dealId,orders,media,uuid,date,afterFirst${business&&!accounts?',checkSchedule:true':''}})
  expect([pending,planIds.length,documents.length]).toEqual([1,2,2])
  expect(await totals()).toEqual({state:'read',scope:'documents',subtotalJpy,taxJpy,totalJpy,canReorder:false})
  expect(await readDeliveredSource(client,dealId)).toEqual(held)
  expect(await readCustomerDocumentTotals(foreign,dealId)).toEqual(held)
  expect(await readCustomerDocumentHistory(foreign,dealId)).toEqual(held)
  const received=await readCaseShipment(staff,{id:dealId})
  expect(received).toMatchObject({state:'read',schedule:{partial:false}})
  if(received.state!=='read')throw Error('Delivery handoff did not match')
  const completed=received.orders.flatMap(o=>o.plans.map(p=>p.acceptedOn))
  expect(completed).toHaveLength(2)
  expect(completed.every(Boolean)).toBe(true)
  expect(received.schedule.acceptedOn).toBe(completed.sort().at(-1))
  expect((await readCaseShipment(client,{id:dealId})).state).toBe('held')
  console.log('PASS HQ shipping / last acceptance after the second delivery, never after the first.')
  const lines=[350,400].map(capacity=>({
    name:'紙カップ / '+capacity+'ml入り / 紙 / 1色',variant:'標準',quantity:100,unit:'個',
  }))
  expect(await history()).toEqual({state:'read',scope:'documents',lines,subtotalJpy,taxJpy,totalJpy,canReorder:false})
  console.log('PASS HQ pair history / 350 ml and 400 ml in issued order. No per-line allocation, no reorder.')
  for(const [index,plan] of planIds.entries()){
    const own=await openCustomerProofSelection(client,{...key(index),plan})
    expect(own.guidance).toEqual({state:'started',next:null,...rights})
    const crossed=await openCustomerProofSelection(client,{...key(1-index),plan})
    expect(crossed.guidance).toEqual({state:'blocked',next:null,...rights})
  }
  if(BUSINESS){
    await role('staff')
    await view(detail+'/production?order='+orders[0].orderId+'&check=stock')
    await page.getByText('紙カップの梱包・校正を確認',{exact:true}).click()
    await expect(page.getByText('1箱 20個',{exact:false})).toBeVisible()
    const inspection=page.locator('details').filter({has:page.getByText('検品と製造ロットを確認',{exact:true})})
    await inspection.locator('summary').click()
    await expect(inspection).toContainText('検品承認 100個')
    await expect(inspection).toContainText('ロット登録 100個')
    await inspection.screenshot({path:${JSON.stringify(join(root,'quality.png'))}})
    const leg=page.locator('details').filter({has:page.getByText('配送と検収を確認',{exact:true})})
    await leg.locator('summary').click()
    await expect(leg).toContainText('検収済み 100個')
    await expect(leg).toContainText('全便の検収日')
    await leg.screenshot({path:${JSON.stringify(join(root,'shipment.png'))}})
    const {readPurchaseQuality}=await import('../../src/lib/product/quality')
    const selected={id:dealId,order:orders[0].orderId}
    expect(await readPurchaseQuality(staff,selected)).toMatchObject({
      state:'read',inspection:{approved:100},lots:{allocated:100,recheck:0},ship:false})
    expect(await readPurchaseQuality(client,selected)).toMatchObject({state:'held',ship:false})
    console.log('PASS HQ quality / approved and allocated 100 for the selected lot. No shipment permission.')
    await expect(page.getByRole('region',{name:'在庫・保管料'})).toContainText('入庫と出荷依頼')
    await view(detail+'/settlement')
    await expect(page.getByText('前払・残額と入出金を照合',{exact:true})).toHaveCount(0)
    console.log('PASS HQ purchase / the current cup and packing, no stock assumption or administrator view for sales.')
    await role('client')
    await page.setViewportSize({width:390,height:844})
    await view('/portal?tab=deals')
    const previous=page.locator('details').filter({has:page.getByText('前回の注文内容を確認',{exact:true})})
    await previous.locator('summary').click()
    await expect(previous).toContainText('350ml入り')
    await expect(previous).toContainText('400ml入り')
    await expect(previous).toContainText('5,573円')
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth+1)).toBe(true)
    await previous.screenshot({path:${JSON.stringify(join(root,'purchases.png'))}})
    console.log('PASS HQ portal / two inspected lines and tax-inclusive sum in mobile purchase history.')
  }
  verifyRender()
  console.log('PASS HQ pair shipment / one inspection held. Both delivered, 5066 + 507 = 5573 JPY. No single-line reorder.')
})
`
// Retain the exact #9 selection before the customer looks at the offer.
// A pending request must still stop before the quotation and PO reads.
function filmExample(){
  const source=readFileSync(multi,'utf8')
  const anchor='  const otherOrder=issued.find(o=>o.factory_id===factories[0])!'
  const draft='  await expect(sendPrice).toBeEnabled()'
  if([draft,anchor].some(key=>source.split(key).length!==2))throw Error('Expected the original quote and purchase')
  return source.replace(draft,draft+`
  const {readFilmOrderCheck}=await import('../../src/lib/product/film-order')
  const {retainFilmSelection}=await import('../hq-catalog.mjs')
  const registrar=await account('catalog','admin')
  const roll=variants[5],chosen=selected[2]
  const replies=late.filter(line=>line.variant_id===roll.variant_id&&line.quantity===300)
  expect(replies).toHaveLength(1)
  const confirmedFilm=await checked(sales.rpc('phase1_confirmation_state',{p_deal_id:deal}))
  expect(confirmedFilm).toMatchObject({current:true,stale:false})
  expect(chosen).toMatchObject({quantity:300,moq:100,quantity_unit:'kg',
    factory_response:{line:replies[0],invitation_id:invitation(1).invitationId}})
  const keyAtQuote={dealId:deal,companyId:company,factoryId:factories[1],quoteId:chosen.id,
    productId:roll.product_id,variantId:roll.variant_id,specRevision:roll.spec_revision,priceRevision:chosen.price_revision,
    quantity:300,quantityUnit:'kg',invitationId:invitation(1).invitationId,
    confirmationId:confirmedFilm.latestId,revision:confirmedFilm.revision}
  const filmSource=await retainFilmSelection({staff:registrar,client:customer,actorId:sessions.get('catalog')!.user.id,
    salesId:sessions.get('sales')!.user.id,key:keyAtQuote,supply:replies[0].supply_terms,
    diagram:{id:drawing.id,version:'B',sha256:drawing.sha256}})
  const proposed={id:deal,quote:chosen.id}
  const compared=await readFilmOrderCheck(sales,proposed,filmSource.catalog)
  expect(compared).toMatchObject({state:'questions',catalog:'adopted',quantity:300,unit:'kg',
    manufacture:false,purchase:false,publish:false,rightsVerified:false,drawingVerified:false,physicalVerified:false})
  expect(await readFilmOrderCheck(customer,proposed,filmSource.catalog)).toMatchObject({state:'held'})
  console.log('PASS HQ film quote / synthetic F1 page 1 row 2 and uploaded drawing B retained before customer review.')
`).replace(anchor,anchor+`
  const filmKey={id:deal,order:filmOrder.id}
  const noPermission={manufacture:false,purchase:false}
  const hidden={state:'held',...noPermission}
  expect(await readFilmOrderCheck(customer,filmKey)).toEqual(hidden)
  expect(await readFilmOrderCheck(factoryB,filmKey)).toEqual(hidden)
  expect(await readFilmOrderCheck(sales,{id:deal,order:otherOrder.id})).toEqual(hidden)
  expect(await readFilmOrderCheck(sales,filmKey)).toMatchObject({
    state:'questions',...noPermission,quantity:300,unit:'kg',
    machine:{widthMm:350,coreMm:76,thicknessMicrons:60},print:{side:'外巻き',pitchMm:200},
    roll:{spliceLimit:0,tape:'なし'}
  })
  expect(await readFilmOrderCheck(sales,filmKey,filmSource.catalog)).toEqual(compared)
  expect(await readFilmOrderCheck(sales,{id:deal,order:otherOrder.id},filmSource.catalog)).toEqual(hidden)
  expect(await readFilmOrderCheck(factoryB,filmKey,filmSource.catalog)).toEqual(hidden)
  filmSource.revoke()
  expect(await readFilmOrderCheck(sales,filmKey,filmSource.catalog)).toEqual(hidden)
  expect(await readFilmOrderCheck(sales,proposed,filmSource.catalog)).toEqual(hidden)
  console.log('PASS HQ film / 300 kg, width 350 mm, pitch 200 mm. Same comparison in offer and PO. Revocation hides both.')
`)
}
// A second case belongs to a separate, newly created synthetic administrator.
// No role change is ever made to a sales user or to an existing account.
function adminCase(){
  const start=original.indexOf("test('合成紙カップ2規格")
  if(start<0||original.split("actor('staff','sales')").length!==2)throw Error('Expected the isolated customer fixture')
  // Request Tokyo dates on this synthetic case's own PostgREST calls.
  // No database timezone or default on the application client is changed.
  const readers=lines(17,19).replace('createClient(url,key,{auth:',
    'createClient(url,key,{global:{fetch:businessDate},auth:')
  if(!readers.includes('fetch:businessDate'))throw Error('Missing isolated accounting client')
  const setup=original.slice(start).replace('合成紙カップ2規格の個別校正と両便検収','担当管理者が既存請求と仕入受付を照会')
    .replace("actor('staff','sales')","actor('staff','admin')")
    // The case close and invoice screen use the Japanese business date.
    // Keep the dated inputs on that same day across the UTC date boundary.
    .replace('testInfo)=>{',`testInfo)=>{
  const date=(n=0)=>new Date(Date.now()+n*86400000).toLocaleDateString('sv-SE',{timeZone:'Asia/Tokyo'})
  // Read the isolated service's own current_date once, on a read-only
  // RPC. Never infer a finance setting from a test request preference.
  let defaultDay=false
  const businessDate:typeof fetch=async(input,init)=>{
    const to=new URL(input instanceof Request?input.url:String(input))
    if(to.origin!=='http://127.0.0.1:56081')throw Error('Expected the local accounting service')
    if(!to.pathname.startsWith('/rest/v1/'))return fetch(input,init)
    const headers=new Headers(init?.headers??(input instanceof Request?input.headers:undefined))
    if(defaultDay&&to.pathname==='/rest/v1/rpc/factory_qc_context'){
      if(/timezone=/i.test(headers.get('Prefer')??''))throw Error('Expected the default date')
      return fetch(input,init)
    }
    const zone='timezone=Asia/Tokyo'
    headers.append('Prefer',zone)
    const result=await fetch(input,{...init,headers})
    if(result.ok&&to.pathname.startsWith('/rest/v1/rpc/')&&
      ['client_finance_command','factory_workflow_command'].includes(to.pathname.split('/').at(-1)??'')&&
      !result.headers.get('Preference-Applied')?.split(',').some(s=>s.trim()===zone))
      throw Error('Accounting request did not confirm the business timezone')
    return result
  }
  ${readers}`)
  if(!setup.includes("timeZone:'Asia/Tokyo'"))throw Error('Missing accounting clock')
  return setup+'\n'+`
  const {preparePair}=await import('../hq-pair-agreement.mjs')
  const {readCaseCollections}=await import('../../src/lib/finance/case-collections')
  const {readPurchaseSettlement}=await import('../../src/lib/finance/purchase-settlement')
  const {readCaseFinance}=await import('../../src/lib/finance/customer-receipts')
  const {orders:prepared,totalJpy,agreementId}=await preparePair({staff,client,external,supplier,company,dealId,cup,issuer,date,uuid,finance:true})
  const orders=prepared.map(item=>{
    if(!('orderId' in item)||typeof item.orderId!=='string'||!item.orderId)throw Error('Missing issued purchase order')
    return {orderId:item.orderId}
  })
  expect(totalJpy).toBe(5573)
  const dayAtStart=date()
  const serverDay=async()=>{
    const {data,error}=await staff.rpc('factory_qc_context',{p_order_id:orders[0].orderId})
    if(error||typeof data?.today!=='string'||!/^\\d{4}-\\d{2}-\\d{2}$/.test(data.today))throw Error('Missing local database day')
    return data.today
  }
  defaultDay=true
  let observed:string
  try{observed=await serverDay()}finally{defaultDay=false}
  expect(await serverDay()).toBe(dayAtStart)
  expect(date()).toBe(dayAtStart)
  console.log('HQ local database day / default '+observed+' Japan '+dayAtStart+
    (observed===dayAtStart?' same calendar day, timezone unproved':' DIFFERENT, default finance date unresolved'))
  const {tsImport:loadClock}=await import('tsx/esm/api')
  const {withInvoiceClock}=await loadClock(resolve(testInfo.file,'../../hq-checkout-session.mjs'),testInfo.file)
  const {verifyPairJournals}=await import('./hq-pair-journal.cjs')
  const invoice=await readCaseCollections(staff,dealId,date(),null)
  expect(invoice).toMatchObject({state:'held',invoice:{totalJpy,upfrontJpy:5573,balanceJpy:0,
    netJpy:5573,pendingReports:0},payment:null})
  if(${accounts}){
    const {collectionInvoice}=await import('../../src/lib/finance/customer-receipts')
    const {CollectionObservations,mockSources}=await import('../../src/lib/finance/collections')
    const {paidAttempt,confirmed}=await import('../../src/lib/finance/exercise')
    const day=date()
    const {order,key,data}=await collectionInvoice(staff,dealId,day)
    expect(key).toMatchObject({agreementId,dealId,clientId:company,actorId:sessions.get('staff')!.user.id})
    expect(data.reports).toHaveLength(1)
    expect(data.receipts).toHaveLength(1)
    const [report]=data.reports
    expect(report).toMatchObject({packet_id:key.invoiceId,status:'confirmed',amount_jpy:5573})
    expect(data.receipts[0]).toMatchObject({report_id:report.id,packet_id:key.invoiceId,amount_jpy:5573})
    // Keep the recorded receipt and its zero refund untouched. Only the
    // external statement, revisions and request window are synthetic.
    const openedMs=Date.parse(report.paid_on+'T00:00:00+09:00')
    const request={order,requestId:'exercise-'+uuid(),method:'bank' as const,expectedJpy:totalJpy,
      openedMs,expiresMs:openedMs+86400000}
    const revision=(revision:number,refundJpy:number,disputedJpy:number)=>{
      const fact=paidAttempt(request,{version:revision,refundJpy,disputedJpy,bankNetJpy:totalJpy-refundJpy-disputedJpy})
      const statement={...confirmed(fact),reportId:report.id}
      return {revision,requests:[request],sources:mockSources([],[],[statement])}
    }
    const collections={...revision(3,250,75),prior:[revision(1,0,0),revision(2,200,50)]}
    const evidence={key,revision:3,requestIds:[request.requestId],collections,account:null,
      observations:new CollectionObservations(order),invalidated:new AbortController().signal}
    let reads=0
    const source={read:async()=>{reads++;return evidence}}
    expect((await readCaseCollections(client,dealId,day,source)).invoice).toBeNull()
    expect(reads).toBe(0)
    const disputed=await readCaseCollections(staff,dealId,day,source)
    expect(reads).toBe(1)
    expect(disputed).toMatchObject({state:'held',invoice:{receivedJpy:5573,refundedJpy:0,netJpy:5573},
      payment:{revision:3,matched:false,differenceJpy:null,bank:null,holds:['dispute','reversed'],
        adjustments:{refundJpy:250,disputedJpy:75,undisputedJpy:5248,refundTotalMatches:false}},
      canPay:false,canConfirm:false,canPost:false,canRelease:false})
    console.log('PASS HQ assigned admin / recorded 5573 unchanged. Synthetic refund 250 and dispute 75 held.')${collectionsScreen?`
    const {withCollectionScreen}=await import('../hq-collection-screen.mjs')
    const cwd=process.cwd()
    try{
      process.chdir(${JSON.stringify(root)})
      await withCollectionScreen({key,report,staff,withInvoiceClock,request:{...request,method:'checkout'}},async(status:string)=>{
        await view(detail+'/settlement')
        const item=page.locator('details').filter({has:page.getByText('前払・残額と入出金を照合',{exact:true})})
        await expect(item.locator('summary')).toBeVisible()
        if(status==='current')return
        await item.locator('summary').click()
        if(status==='booked'){
          await expect(item).toContainText('オンライン決済の受付額 5,573円')
          await expect(item).toContainText('差引入金記録 5,573円')
          await expect(item).toContainText('銀行明細と仕訳の照合額 5,531円')
          await expect(item).toContainText('経理担当　発注ごとの原価と訂正履歴を確認してください')
          await item.screenshot({path:${JSON.stringify(join(root,'case-collection.png'))}})
          await expect(item).not.toContainText('trial-')
          await expect(item.getByRole('button')).toHaveCount(0)
          console.log('PASS HQ invoice / bank, journal and closing 5531 versus 5573 checkout. Missing cost owner: one follow-up, verified receipts retained.')
          return
        }
        await expect(item).toContainText('オンライン決済の受付は未確認です。')
        await expect(item).toContainText('差引入金記録 5,573円')
        await expect(item).toContainText('銀行明細と仕訳は未確認です。')
        await expect(item).not.toContainText('決済元の返金')
        await expect(item).not.toContainText('異議 75円')
        await expect(item.getByRole('button')).toHaveCount(0)
      })
    }finally{process.chdir(cwd)}`:''}
  }else expect((await readCaseCollections(client,dealId,date(),null)).invoice).toBeNull()
  ${collectionsScreen?'':"await view(detail+'/settlement')"}
  const panel=page.locator('details').filter({has:page.getByText('前払・残額と入出金を照合',{exact:true})})
  await panel.locator('summary').click()
  await expect(panel).toContainText('合意時の前払額 5,573円')
  await expect(panel).toContainText('差引入金記録 5,573円')
  await expect(panel).toContainText('銀行明細と仕訳は未確認です')${collectionsScreen?`
  await expect(panel).toContainText('オンライン決済の受付額 5,573円')
  await expect(panel).toContainText('決済元の返金 250円')
  await expect(panel).toContainText('異議 75円')
  await expect(panel).toContainText('請求と決済元の返金額の違いを確認してください')
  await expect(panel).not.toContainText('5,248円')
  await expect(panel.getByRole('button')).toHaveCount(0)
  console.log('PASS HQ collection / missing provider and withdrawn bank held. Duplicate delivery, latest correction and dispute in the signed-in invoice panel. No bank credit inferred.')`:''}
  await panel.screenshot({path:${JSON.stringify(join(root,'finance.png'))}})
  console.log('PASS HQ admin / invoice and recorded receipts 5573. No bank posting inferred.')
  const journalIds:{orderId:string;termsId:string;reportId:string;receiptId:string}[]=[]
  for(const {orderId} of orders){
${factory}
    const ack=${lines(473).trim()}
    journalIds.push({orderId,termsId:proposal.terms_id,reportId:transfer.report_id,receiptId:ack.acknowledgment_id})
  }
  const finance=await readCaseFinance(staff,dealId,date(),null)
  expect(finance.receipts).toMatchObject({state:'read',canPay:false,customer:{netJpy:5573},supplier:{orders:2}})
  expect(finance.review?.schedule).toHaveLength(2)
  const picked={id:dealId,order:orders[0].orderId}
  const settlement=await readPurchaseSettlement(staff,picked,date(),null)
  expect(settlement).toMatchObject({state:'held',review:null,canPay:false,canRetry:false,canPost:false,
    purchase:{agreedUsd:'10.0000',reportedUsd:'10.0000',receivedUsd:'10.0000'}})
  expect((await readPurchaseSettlement(client,picked,date(),null)).purchase).toBeNull()
  ${supplierScreen?'const showSupplier=':''}await (async()=>{
    const cwd=process.cwd()
    try{
      process.chdir(${JSON.stringify(root)})
      return await verifyPairJournals({staff,client,supplier,company,dealId,agreementId,journalIds,asOf:date(),withInvoiceClock})
    }finally{process.chdir(cwd)}
  })()${supplierScreen?`
  const previous=process.cwd()
  try{
    process.chdir(${JSON.stringify(root)})
    await showSupplier(async (complete:boolean)=>{
      await view(detail+'/settlement')
      await panel.locator('summary').click()
      await expect(panel).toContainText(complete?'工場への支払い・仕訳　2件照合済み（訂正反映 2件）':'工場への支払い・仕訳　1件照合済み（訂正反映 1件）　未確認 1件')
      await expect(panel.getByRole('button')).toHaveCount(0)
      if(complete)await panel.screenshot({path:${JSON.stringify(join(root,'supplier.png'))}})
    })
    console.log('PASS HQ supplier screen / two corrected payments and postings, missing source held. No new command.')
  }finally{process.chdir(previous)}`:''}${accounts?`
  const {verifyAssignedStorage}=await import('../hq-order-stock.mjs')
  await verifyAssignedStorage({staff,client,dealId,orders,asOf:date()})`:''}
  verifyRender()
  console.log('PASS HQ supplier / assigned admin checked the selected purchase and both orders. No transfer, retry or posting authority.')
})
`
}

// The normal two deliveries consume both orders in full. Branch at QC in
// a separate case so no approved unit is also allocated to direct delivery.
function supplyExample(){
  const parts=example.split("  const {readCaseShipment}=")
  const pair='const {orders,subtotalJpy,taxJpy,totalJpy}=await preparePair('
  if(parts.length!==2||parts[0].split(pair).length!==2)throw Error('Expected two unallocated purchases')
  const actor='    sessions.set(name,login.data.session)'
  const role='  const role=localRole(page,sessions)'
  if([actor,role].some(anchor=>parts[0].split(anchor).length!==2))throw Error('Expected local synthetic user creation')
  return parts[0].replace(pair,'const {agreementId,orders,subtotalJpy,taxJpy,totalJpy}=await preparePair(')
    .replace(role,role+"\n  const {fiveLogin,limitDesk}=await import('../hq-five-login')\n  const access=fiveLogin(page)")
    .replace(actor,actor+"\n    if(name==='staff')access.remember(name,email,password)")
    .replace('合成紙カップ2規格の個別校正と両便検収','合成紙カップ2規格の個別校正と発注別入庫照会')+`
  const {verifyPairStock}=await import('../hq-order-stock.mjs')
  const {readCaseAtClose}=await import('./hq-pair-close.mjs')
  const colleague=await actor('colleague','sales')
  await deliverPair({admin,staff,client,factory,page,company,dealId,orders,media,uuid,date,warehouse:true,
    afterFirst:async()=>{throw Error('Unexpected direct delivery')}})
  async function compareScreens(rows:{id:string;order_no:string;snapshot:{item_name:string}}[]){
    // Fresh form login. All warehouse bookings here have already been
    // supplied by the isolated fixture. This route only reads the balances.
    await limitDesk(context)
    await access.role('staff')
    const item=page.getByRole('table',{name:'案件一覧',exact:true}).locator('a#case-'+dealId)
    await expect(item).toHaveAccessibleName('コーヒースタンド 紙カップ')
    const root='http://127.0.0.1:3200',path=detail+'?step=11&from=%2F'
    await expect(item).toHaveAttribute('href',path)
    await item.click()
    await expect(page).toHaveURL(root+path)
    const account=page.locator('header.work-top summary[aria-label="アカウント"]')
    await expect(account).toHaveAttribute('title','合成 staff')
    const desk=page.getByRole('group',{name:'発注ごとに検品・出荷を確認',exact:true})
    await expect(desk.getByRole('article')).toHaveCount(2)
    const route=(i:number)=>detail+'/shipping?order='+rows[i].id
    for(const [index,row] of rows.entries()){
      const card=desk.getByRole('article').filter({hasText:row.order_no})
      await expect(card.getByRole('link',{name:'出荷条件・便・検収を開く',exact:true})).toHaveAttribute('href',route(index))
    }
    await expect(desk.getByRole('button',{name:/入庫予定/})).toHaveCount(0)
    await desk.locator('a[href="'+route(1)+'"]').click()
    const menu=page.getByRole('navigation',{name:'発注を選択',exact:true})
    const panel=page.getByRole('region',{name:'製造ロット・出荷・検収',exact:true})
    async function selected(index:number,reserved:number){
      await expect(page).toHaveURL(root+route(index))
      await expect(account).toHaveAttribute('title','合成 staff')
      const active=menu.locator('a[aria-current="page"]')
      await expect(active).toHaveAttribute('href',route(index))
      await expect(active).toHaveText(rows[index].order_no+'・'+rows[index].snapshot.item_name)
      await expect(panel).toContainText('発注 100個 ／ 検品承認 100個 ／ 配送・倉庫への割当 '+reserved+'個')
      await expect(panel.getByRole('button',{name:/入庫予定/})).toHaveCount(0)
    }
    await selected(1,100)
    await menu.locator('a[href="'+route(0)+'"]').click()
    await selected(0,80)
    await menu.locator('a[href="'+route(1)+'"]').click()
    await selected(1,100)
    console.log('PASS HQ same case / normal staff login, two purchases, selected allocated 100, 80, 100. No booking button.')
  }
  const stock=await verifyPairStock({staff,colleague,client,foreign,company,dealId,agreementId,orders,today:date(),uuid,readCaseAtClose,compareScreens})${supplyScreen?`
  const {withStockScreen}=await import('../hq-supply.mjs')
  await role('staff')
  const cwd=process.cwd()
  try{
    process.chdir(${JSON.stringify(root)})
    await withStockScreen(stock,async()=>{
      for(const [i,{purchase,plan}] of stock.entries()){
        expect(purchase.orderId).toBe(orders[i].orderId)
        await view(detail+'/production?order='+purchase.orderId+'&check=stock')
        const card=page.getByRole('region',{name:'在庫・保管料'})
        await expect(card).toContainText('実棚 100個')
        await expect(card).toContainText('実消費 '+(i?5:8)+'個')
        await expect(card).toContainText('補充の目安 '+plan.quantity+'個')
        await expect(card.getByRole('button')).toHaveCount(0)
        if(!i)await card.screenshot({path:${JSON.stringify(join(root,'replenishment.png'))}})
      }
    })
  }finally{process.chdir(cwd)}
  console.log('PASS HQ stock screen / selected 350ml and 400ml orders, two independent usage records, no dispatch or ordering action.')`:''}
  verifyRender()
})
`
}

const content=film?filmExample():supply?supplyExample():accounts?original.slice(0,original.indexOf("test('合成紙カップ2規格"))+adminCase():
  operationsScreen?example.replace('合成紙カップ2規格の個別校正と両便検収','既存案件で専任審査の保留・納期確認・担当交代を照合'):
  referral?example.replace('合成紙カップ2規格の個別校正と両便検収','紹介条件の登録と取消を案件から商談履歴まで確認'):
  business?example+'\n'+adminCase():example
const generated=[[file,content]]
if(business){
  // Use the server JSX runtime, not the browser runner's component transform.
  // Include the journal and its readers together so their class identities
  // (CashPositionReader and CollectionObservations) agree at every boundary.
  const built=buildSync({entryPoints:['tests/hq-journal.mjs'],bundle:true,platform:'node',packages:'external',
    write:false,format:'cjs',jsx:'automatic'})
  generated.push([journal,built.outputFiles[0].text])
}
if(supply){
  // As in hq-stock-split, only the isolated calculation advances to the
  // next close. The auth client, records and browser keep their own clocks.
  const built=buildSync({entryPoints:['src/lib/finance/supply-records.ts'],platform:'node',bundle:true,
    write:false,format:'iife',globalName:'financeReader',define:{Date:'ClosingDate'}})
  generated.push([clock,`
export function readCaseAtClose(asOf){
  const fixed=Date.parse(asOf+'T01:00:00Z')
  class ClosingDate extends Date {
    constructor(value=fixed){super(value)}
    static now(){return fixed}
  }
  ${built.outputFiles[0].text}
  return financeReader.readCaseSupply
}
`])
}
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
    if(readFileSync(path,'utf8')!==content)throw Error('Unexpected change to the temporary pair test')
    unlinkSync(path)
  }
}

// The unpatched workspace checks the original 100-vs-20 mismatch. Only the
// dedicated reorder candidate uses matching 20-unit cartons from the start.
// Neither generated example edits the original customer or sales flow.
import {transformSync} from 'esbuild'
import {cupForms,shippingForms} from './hq-five.mjs'
import {execFileSync,spawnSync} from 'node:child_process'
import {existsSync,readFileSync,realpathSync,unlinkSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

const root=realpathSync(process.cwd())
const git=(...args)=>execFileSync('git',args,{encoding:'utf8'}).trim()
const base='tests/local/phase1-paper-cup.spec.ts',file='tests/local/hq-reorder-auth.spec.ts'
const purchaseRecovery=process.argv.length===3 && process.argv[2]==='--purchase-recovery'
const five=process.argv.length===3 && process.argv[2]==='--five'
const flow='tests/local/phase1-fulfillment-flow.ts',delivery='tests/local/hq-five-fulfillment.ts'
const factoryScreen=five||process.argv.length===3 && process.argv[2]==='--factory-screen'
const cupStudio=process.argv.length===3 && process.argv[2]==='--print-studio'
const printing=cupStudio||factoryScreen||process.argv.length===3 && process.argv[2]==='--print-purchase'
const approved=printing||purchaseRecovery||process.argv.length===3 && process.argv[2]==='--purchase'
const screens=[
  ['src/lib/product/purchase-spec.tsx',factoryScreen?'97158adecb675006e02fbd28cd3d68291385cae2':'304e737f785dc81cdfa7393d08edcc064d5aa53c'],
  ['src/lib/product/quality.ts',factoryScreen?'53d7b2bf9c8c94860effcdff838da4affbd60b06':'631149e28b086b138d2735319d2a367f7d69eebe'],
  ['src/components/portal/client-portal.tsx','c4ecdc222bfff38d4997c6fbb79d293a2a29f12f'],
  ['src/lib/growth/case-publications.ts','e3ec61ce240510c4b99d282a51b6e00a1ee2dd85'],
  ['src/app/(main)/deals/[id]/page.tsx','85bc887a2bca8be7e3fa64f0fade72e81d65bb48'],
  ['src/app/(main)/deals/[id]/production/page.tsx','38672732de30e48d1db9ebdbed85a3189eb60a93'],
  ['src/app/(main)/deals/[id]/settlement/page.tsx','057c5bef236fa6dd9b0dcc9ecc0e3a108e274988'],
]
const business=approved||process.argv.length===3 && process.argv[2]==='--business'
if(approved)screens.push(
  ['src/lib/commerce/portal-originals.ts','0ed2a8c6694cc70c720568154d6fec25c2534a92'])
screens.push(['src/lib/commerce/portal-purchase.ts',approved?'9ea7efbb897a107c744ebc04d08f7c2ccbfd8c32':'9fbf70ae0f1665ef8ca43686e8531df0034ef5aa'])
screens.push(['src/lib/product/print-upload.ts',printing?'ce421982bdb7460861628a5c237ceca391682f63':'a2b21af6f0b8516a4bef1f2ca8ae5925694b3e6c'])
screens.push(['src/lib/product/print-studio.ts',cupStudio?'d333328200c108018008b5ab95f317c425651c76':'04d245e649853d6ef2e032afbc7b9e2ad140373c'])
screens.push(['src/app/external/packaging-file/route.ts',printing?'775997f10fdee71bccf20443b74e188234af6823':'4c45de19130207baf66bbce3add623f25f19c0f5'])
screens.push(['src/app/portal/shipments/[id]/page.tsx','b055017ea60fbcd80d77054a178b6a73066a9f51'])
const original=process.argv.length===3 && process.argv[2]==='--original-packing'
const portal=original?'a59593781ace199103e81bb82f8c62c70d2517be':'0e8d89b4774d8d8a2e3b01987e05e5119709bd78'
if((!original && !business && process.argv.length!==2) || process.env.BAO_TEST_STACK!=='isolated' ||
  !root.startsWith(join(realpathSync(tmpdir()),'bao-hq-review-')) ||
  realpathSync('tests/local')!==join(root,'tests/local') || git('rev-parse','--show-toplevel')!==root ||
  git('hash-object',base)!=='ddffc34debbd5aac314987a2c67bbdb4d92dfd2b' ||
  (business?screens.some(([path,hash])=>git('hash-object',path)!==hash):
    git('hash-object','src/components/portal/client-portal.tsx')!==portal) ||
  git('log','-1','--format=%s')!=='Ephemeral offline BAO review only' || git('diff','--name-only','HEAD') ||
  (five&&git('hash-object',flow)!=='5268fb4d5a8a478cba828f70a8860e075037c0b4')||
  [file,'.next',...(five?[delivery]:[]),...(cupStudio?['cup-quote-wide.png','cup-quote-mobile.png']:[]),...(factoryScreen?['factory.png','purchase-spec.png','purchase-before.png']:[]),...(business?['history-line.png']:[]),...(approved?['history-cart.png','history-confirm.png','history-saved.png']:[]),'.env','.env.local','.env.production','.env.production.local','.env.test','.env.test.local'].some(f=>existsSync(f)))
  throw Error('Use the pinned isolated workspace for the original carton, or the reorder candidate for matching cartons')

let contents=readFileSync(base,'utf8')
function replaceOnce(anchor,next) {
  if(contents.split(anchor).length!==2)throw Error('Review isolated order fixture input before use')
  contents=contents.replace(anchor,()=>next)
}
const received="  await image('cup-received')"
const packing=original?100:20
// Only the generated journey observes the actual transitions. The portal
// comparison runs after receipt, when the intervening stages are gone.
const upload="  expect(await nextFactory()).toBe('upload')"
replaceOnce(upload,`${upload}
  const {isDeepStrictEqual}=await import('node:util')
  const {readPackingCheck,readProductionCheck}=await import('../../src/lib/product/packing-check')
  const pageKey={id:dealId,order:orderId}
  const packHold={state:'held',manufacture:false,purchase:false}
  const expectedPacking={...packHold,state:'${original?'mismatch':'match'}',unit:'個',requested:${packing},reply:20,ordered:20}
  const checkProduction=async(step:string,proof:object,viewer:SupabaseClient=staff)=>{
    const expected={packing:viewer===staff?expectedPacking:packHold,proof:{...proof,upload:false,manufacture:false,purchase:false}}
    if(!isDeepStrictEqual(await readProductionCheck(viewer,pageKey),expected))
      throw Error('Unexpected production comparison at '+step)
  }
  await checkProduction('initial',{state:'initial'})
  await checkProduction('other company',{state:'held'},foreign)`)
for(const [anchor,stage,proof] of [
  ["const firstProof=await submitVersion('V1')",'V1',"{state:'review',waiting:['client','factory']}"],
  ["expect(await nextFactory()).toBe('returned')",'V1 returned',"{state:'returned',returnedBy:'client',reasonAt:'入稿・校正'}"],
  ["const finalProof=await submitVersion('V2')",'V2',"{state:'review',waiting:['client','factory']}"],
  ["expect(await nextFactory()).toBe('client')",'factory approval',"{state:'review',waiting:['client']}"],
  ["expect(await nextFactory()).toBe('release')",'both approvals',"{state:'approved'}"],
  ["expect(await nextFactory()).toBe('submit')",'started',"{state:'started'}"],
])replaceOnce('  '+anchor,`  ${anchor}
  await checkProduction('${stage}',${proof})`)
replaceOnce(received,`${received}
  await checkProduction('after delivery',{state:'started'})
  await checkProduction('unassigned sales',{state:'held'},colleague)
  console.log('PASS HQ production / requested ${packing} vs 20. V1 return, V2, factory and both approvals, start. Other firm and unassigned sales held. No release.')
  const packRef={dealId,companyId:company,agreementId:contract.id,quoteId:quote.id,orderId,specRevision:restored.spec_revision}
  const staffCheck=await readPackingCheck(staff,packRef)
  if(!isDeepStrictEqual(await readPackingCheck(staff,pageKey),staffCheck))
    throw Error('Production order and explicitly pinned carton disagree')
  if(!isDeepStrictEqual(staffCheck,expectedPacking))
    throw Error('Unexpected packing comparison')
  if(!isDeepStrictEqual(await readPackingCheck(foreign,packRef),packHold) ||
     !isDeepStrictEqual(await readPackingCheck(foreign,pageKey),packHold) ||
     !isDeepStrictEqual(await readPackingCheck(staff,{...pageKey,order:uuid()}),packHold) ||
     !isDeepStrictEqual(await readPackingCheck(staff,{...packRef,specRevision:save.spec_revision}),packHold))
    throw Error('Stale or unrelated packing must be held')
  console.log('PASS HQ production page / selected order matched six pinned references. Foreign login and different order held.')
  console.log('PASS HQ packing / requested ${packing}, quoted and purchased in cartons of 20. No approval, unrelated and stale held.')`)

if(!original){
// The candidate checks a chosen file before the original fixture registers
// its own synthetic V1 and V2. No upload or approval is delegated to it.
replaceOnce("  const firstProof=await submitVersion('V1')",`  const {openCustomerProofSelection}=await import('../../src/lib/product/customer-proof')
  const proofKey={dealId,orderId,variantId:save.variantId,specRevision:restored.spec_revision,proofId:null}
  const chosen=(version:string,buffer:Uint8Array)=>({version,file:new File([Uint8Array.from(buffer)],'cup.png',{type:'image/png'})})
  const finding=(state:string)=>({state,rights:'unknown',upload:false,manufacture:false})
  const pageRef={id:orderId}
  const initial=await openCustomerProofSelection(client,proofKey)
  const pageInitial=await openCustomerProofSelection(client,pageRef)
  expect(pageInitial.guidance).toEqual(initial.guidance)
  expect(await pageInitial.check(client,pageRef,chosen('V1',bytes))).toEqual(finding('initial'))
  const measured=(state:string,details:unknown)=>({...finding(state),details,printFit:'unknown'})
  const pngSize=(width:number,height:number)=>({kind:'imageHeader',format:'png',unit:'px',width,height})
  expect(await pageInitial.preflight(client,pageRef,chosen('V1',bytes)))
    .toEqual(measured('initial',pngSize(16,16)))
  const {PDFDocument}=await import('pdf-lib')
  const booklet=await PDFDocument.create()
  booklet.addPage([360,180])
  booklet.addPage([180,240])
  const bookletFile={version:'Layout A',file:new File([Uint8Array.from(await booklet.save())],
    'sample.pdf',{type:'application/pdf'})}
  expect(await pageInitial.preflight(client,pageRef,bookletFile)).toEqual(measured('initial',
    {kind:'pdf',pageCount:2,unit:'pt',mediaBoxes:[{width:360,height:180},{width:180,height:240}]}))
  const anotherLogin=await openCustomerProofSelection(client,pageRef)
  expect(await anotherLogin.preflight(foreign,pageRef,bookletFile)).toEqual(measured('held',null))
  expect(initial.guidance).toEqual({...finding('initial'),next:'client'})
  expect(await initial.check(client,proofKey,chosen('V1',bytes))).toEqual(finding('initial'))
  const otherProof=await openCustomerProofSelection(foreign,proofKey)
  expect(await otherProof.check(foreign,proofKey,chosen('V1',bytes))).toEqual(finding('held'))
  const firstProof=await submitVersion('V1')
  expect(await pageInitial.preflight(client,pageRef,bookletFile)).toEqual(measured('held',null))
  expect(await pageInitial.check(client,pageRef,chosen('V2',revisedBytes))).toEqual(finding('held'))
  expect(await initial.check(client,proofKey,chosen('V2',revisedBytes))).toEqual(finding('held'))`)
replaceOnce("  const finalProof=await submitVersion('V2')",`  const returnedKey={...proofKey,proofId:firstProof.id}
  const correction=await openCustomerProofSelection(client,returnedKey)
  const pageReturn=await openCustomerProofSelection(client,pageRef)
  expect(pageReturn.guidance).toEqual(correction.guidance)
  expect(await pageReturn.check(client,pageRef,chosen('V2',revisedBytes))).toEqual(finding('replacement'))
  expect(await pageReturn.preflight(client,pageRef,chosen('V2',bytes))).toEqual(measured('sameContent',null))
  expect(await pageReturn.preflight(client,pageRef,chosen('V2',revisedBytes)))
    .toEqual(measured('replacement',pngSize(32,24)))
  expect(correction.guidance).toEqual({...finding('returned'),next:'client'})
  expect(await correction.check(client,returnedKey,chosen('V1',revisedBytes))).toEqual(finding('duplicateVersion'))
  expect(await pageReturn.check(client,pageRef,chosen('V2\\ncopy',revisedBytes))).toEqual(finding('invalidVersion'))
  expect(await correction.check(client,returnedKey,chosen('V2',bytes))).toEqual(finding('sameContent'))
  expect(await correction.check(client,returnedKey,chosen('V2',revisedBytes))).toEqual(finding('replacement'))
  const finalProof=await submitVersion('V2')
  expect(await pageReturn.check(client,pageRef,chosen('V3',bytes))).toEqual(finding('held'))
  expect(await correction.check(client,returnedKey,chosen('V3',bytes))).toEqual(finding('held'))`)
replaceOnce("  await ok(start())",`  await ok(start())
  const startedKey={...proofKey,proofId:finalProof.id}
  const locked=await openCustomerProofSelection(client,startedKey)
  expect(locked.guidance).toEqual({...finding('started'),next:null})
  expect((await openCustomerProofSelection(client,pageRef)).guidance).toEqual(locked.guidance)
  expect((await openCustomerProofSelection(foreign,pageRef)).guidance).toEqual({...finding('blocked'),next:null})
  console.log('PASS HQ order page / signed-in order ID resolved initial, returned and started stages. Old selections and another firm held.')
  expect(await locked.check(client,startedKey,chosen('V3',bytes))).toEqual(finding('held'))
  expect(await locked.preflight(client,startedKey,bookletFile)).toEqual(measured('held',null))
  console.log('PASS HQ file preflight / PNG header and two PDF pages read. Wrong buyer, duplicate, stale or started held. No registration or print decision by preflight.')
  console.log('PASS HQ file selection / initial and replacement distinguished. Old version, identical bytes, other firm and production checked. Rights unknown.')`)
replaceOnce('"packing":"100個箱入り"','"packing":"20個箱入り"')
replaceOnce('合成紙カップをリードから','再注文用の合成紙カップをリードから')
// Lose only the opening response in the generated example. The original
// fixture and its normal browser journey remain unmodified.
const opening=contents.match(/^  const \{dealId,leadId\}=await (leadToProject\(page,\{.+\}\))$/m)
if(!opening)throw Error('Review the paper cup lead before use')
replaceOnce(opening[0],`  const {openWithLostReply}=await import('../hq-sales-receipt.mjs')
  const {dealId,leadId}=await openWithLostReply({page,staff,company},()=>${opening[1]})
  console.log('PASS HQ lead receipt / empty before, 1 original intake after the lost browser reply, 1 lookup, 0 resends, 1 linked project.')`)
}
replaceOnce('  async function actor(',`  let loginAgain:(()=>Promise<SupabaseClient>)|undefined
  async function actor(`)
replaceOnce('    sessions.set(name,login.data.session)',`    sessions.set(name,login.data.session)
    if(name==='client')loginAgain=async()=>{
      const next=anon()
      const session=await next.auth.signInWithPassword({email,password})
      if(session.error||session.data.user?.id!==response.data.user?.id||!session.data.session)
        throw Error('Isolated customer login failed')
      return next
    }`)
replaceOnce("  await image('cup-received')",`  await image('cup-received')
  if(!loginAgain)throw Error('Missing isolated customer login')
  const showPortal=async(db:SupabaseClient,step:'read'|'save'|'lookup'='read')=>{
    const {data,error}=await db.auth.getSession()
    if(error||!data.session)throw Error('Missing customer login')
    let probe='login'
    const authContext=await browser.newContext({baseURL:'http://127.0.0.1:3200',serviceWorkers:'block'})
    try{
      await authContext.route('**/*',r=>new URL(r.request().url()).hostname==='127.0.0.1'?r.continue():r.abort())
      const review=await authContext.newPage()
      await localRole(review,new Map([['client',data.session]]))('client')
      const response=await review.goto('/portal?tab=deals')
      if(response?.status()!==200||new URL(review.url()).pathname!=='/portal')throw Error('Customer route unavailable')
      await expect(review.getByRole('list',{name:'案件の進捗'})).toContainText('コーヒースタンド 紙カップ')
      await expect(review.getByRole('button',{name:'もう一度注文する'})).toHaveCount(0)
      if(${business}){
        await review.setViewportSize({width:390,height:820})
        const one=review.locator('details').filter({has:review.getByText('前回の注文内容を確認',{exact:true})})
        await one.locator('summary').click()
        await expect(one).toContainText('100個　商品計（税込） 2,787円')
        await expect(one).toContainText('前回の金額です')
        if(step==='read'){
          await one.screenshot({path:${JSON.stringify(join(root,'history-line.png'))}})
          return
        }
        if(!${approved})throw Error('Missing isolated receipt provider')
        const key=(name:string)=>review.getByRole('button',{name,exact:true})
        if(step==='save'){
          probe='initial price'
          await key('もう一度注文する').click({timeout:12000})
          probe='confirmed selection'
          await key('同じ仕様でカートに入れる').click({timeout:12000})
          probe='cart'
          const cart=review.getByRole('main',{name:'再注文の確認'})
          await expect(cart.locator('.co-total strong')).toHaveText('¥2,787')
          probe='cart width'
          const fits=()=>review.evaluate(()=>[document.documentElement,...document.querySelectorAll('dialog[open]')]
            .every(el=>el.scrollWidth<=el.clientWidth+1))
          expect(await fits()).toBe(true)
          await review.screenshot({path:${JSON.stringify(join(root,'history-cart.png'))}})
          probe='review'
          await key('注文内容を確認').click()
          probe='confirmation values'
          await expect(cart.getByRole('heading',{name:'注文内容の確認'})).toBeVisible()
          await expect(cart).toContainText('注文・決済は発生しません。')
          await expect(cart.locator('.co-total strong')).toHaveText('¥2,787')
          probe='confirmation width'
          expect(await fits()).toBe(true)
          await review.screenshot({path:${JSON.stringify(join(root,'history-confirm.png'))}})
          probe='save'
          await key('確認を完了').click()
          if(${purchaseRecovery}){
            probe='lost response / read only'
            await expect(review.getByRole('heading',{name:'下書きの受付を確認中です',exact:true})).toBeVisible({timeout:12000})
            await expect(review.getByText('結果が不明なため、同じ内容は再送しません。',{exact:true})).toBeVisible()
            await expect(key('確認を完了')).toHaveCount(0)
            await expect(key('もう一度注文する')).toHaveCount(0)
            await key('受付記録を確認').click()
          }
        }
        probe='read receipt'
        await expect(review.getByRole('heading',{name:'購入確認の控え',exact:true})).toBeVisible({timeout:12000})
        await expect(key('もう一度注文する')).toHaveCount(0)
        const saved=review.locator('.co-reference bdi')
        const id=await saved.textContent()
        if(!id||!(/^[0-9a-f-]{36}$/.test(id)))throw Error('Missing isolated receipt number')
        if(step==='lookup'){
          await review.setViewportSize({width:1280,height:900})
          await saved.scrollIntoViewIfNeeded()
          await review.screenshot({path:${JSON.stringify(join(root,'history-saved.png'))}})
        }
        return id
      }
    }catch{
      throw Error('HQ authenticated reorder: '+step+' / '+probe)
    }finally{await authContext.close()}
  }
  const {tsImport}=await import('tsx/esm/api')
  ${factoryScreen?`const showQuality=async (phase:'stopped'|'cleared'|'approved'|'withdrawn')=>{
    const authContext=await browser.newContext({baseURL:'http://127.0.0.1:3200',serviceWorkers:'block'})
    try{
      await authContext.route('**/*',r=>['http://127.0.0.1:3200','http://127.0.0.1:56081'].includes(new URL(r.request().url()).origin)?r.continue():r.abort())
      const review=await authContext.newPage()
      await localRole(review,sessions)('staff')
      const response=await review.goto('/deals/'+dealId+'/production?order='+orderId)
      expect(response?.status()).toBe(200)
      const receipt=review.locator('details').filter({has:review.getByText('紙カップの梱包・校正を確認',{exact:true})})
      await receipt.locator('summary').click()
      await expect(receipt).toContainText('1箱 20個　規格・工場回答・発注が一致')
      await expect(receipt).toContainText(phase==='withdrawn'?'発注の規格と担当を確認してください。':'製造を開始しています。')
      if(phase==='approved')await receipt.screenshot({path:${JSON.stringify(join(root,'purchase-spec.png'))}})
      await receipt.locator('summary').click()
      const panel=review.locator('details').filter({has:review.getByText('検品と製造ロットを確認',{exact:true})})
      await panel.locator('summary').click()
      await expect(panel).toContainText('検品承認 100個 ／ 発注 100個')
      await expect(panel).toContainText('この発注の工場技術審査　'+(phase==='approved'||phase==='withdrawn'?'全1ロット・3便を照合済み':'再審査待ち'))
      if(phase==='stopped')await expect(panel).toContainText('工場全体で新規発注を停止中')
      await expect(panel).toContainText('製造・出荷には別途許可が必要です。')
      await expect(panel.getByRole('button')).toHaveCount(0)
      if(phase==='approved')await panel.screenshot({path:${JSON.stringify(join(root,'factory.png'))}})
    }finally{await authContext.close()}
  }`:''}
  const {verifyReorder}=await tsImport(resolve(testInfo.file,'../../hq-portal-auth.mjs'),testInfo.file)
  const workdir=process.cwd()
  try{
    process.chdir(resolve(testInfo.file,'../../..'))
    await verifyReorder({${factoryScreen?'showQuality,purchase:printer.purchase,issuedMaterial,':''}${printing?'retainedFactory,':''}staff,colleague,company,dealId,leadId,contactId,foreign,loginAgain,showPortal,purchaseRecovery:${purchaseRecovery},proofId:finalProof.id,original:${original},business:${business},approved:${approved},
      asOf:date(),factoryDate:days.start,
      agreementId:contract.id,offerId:offer.id,orderId,quoteId:quote.id})
  }finally{process.chdir(workdir)}`)
// Only the dedicated print snapshot can call the pinned POST with the
// review resolver. Keep the original sales submission in the other modes.
if(printing){
  const suspension='  await ok(audit(staff,2,site))'
  replaceOnce(suspension,`${suspension}
  const {checkFactorySuspension}=await import('../hq-factory-fit.mjs')
  const verifyFactoryFit=await checkFactorySuspension({staff,client,dealId,companyId:company,
    factoryId:supplier,quoteId:quote.id,variantId:save.variantId,productId:save.productId,
    specRevision:restored.spec_revision,invitationId:created.invitations[0].invitationId,
    confirmationId:(await state()).latestId,agreement:contract.snapshot})`)
  const assessed="  await image('factory-review')"
  replaceOnce(assessed,`${assessed}
  const retainedFactory=await verifyFactoryFit(await ok(inspector(staff)))`)
  const issued="  const inv={packet_id:invoice.id}"
  replaceOnce(issued,`${issued}
  const {verifyInstalments}=await import('../hq-instalments.mjs')
  const {tsImport:loadInvoice}=await import('tsx/esm/api')
  const {withInvoiceClock}=await loadInvoice(resolve(testInfo.file,'../../hq-checkout-session.mjs'),testInfo.file)
  const holdTerms=await (async()=>{
    const priorRoot=process.cwd()
    try{
      process.chdir(resolve(testInfo.file,'../../..'))
      return await verifyInstalments({staff,client,foreign,dealId,company,date,withInvoiceClock,
    invoiceId:invoice.id,approvalId:signed.id,agreementId:contract.id,offerId:offer.id,quoteId:quote.id,
    specRevision:restored.spec_revision,variantId:save.variantId,productId:save.productId})
    }finally{process.chdir(priorRoot)}
  })()`)
  const pending="  await blocked(finance(staff,'advance_paid',inv),/Confirmed agreed/)"
  replaceOnce(pending,`${pending}
  await holdTerms('pending')`)
  const paid="  await ok(finance(staff,'advance_paid',inv))"
  replaceOnce(paid,`${paid}
  await holdTerms('partial')`)
  const register="    await btn('校正版を登録').click()"
  replaceOnce(register,`    if(version==='V2'){
      const endpoint='http://127.0.0.1:3200/external/packaging-file'
      const prior=(await getProofs(client,orderId))[0].history
      expect(prior).toMatchObject([{version:'V1',digest:sha,decisions:[{party:'client',verdict:'return'}]}])
      const stored=async()=>{
        const {data,error}=await objects.list(dealId+'/'+save.variantId,{limit:4,sortBy:{column:'name',order:'asc'}})
        if(error||data?.length!==3||data.some(row=>!row.id||!row.updated_at))
          throw Error('Expected the diagram, V1 and V2 only')
        return data.map(({id,name,updated_at})=>({id,name,updated_at}))
      }
      // Deliver the real POST once. Drop only its success response after
      // registration, leaving the customer's existing form and key intact.
      let lostId=''
      await page.route(endpoint,async route=>{
        const req=route.request()
        if(req.method()!=='POST'||req.headers()['x-bao-file']!=='upload')throw Error('Expected proof upload')
        const sent=await route.fetch({maxRedirects:0,maxRetries:0})
        try{
          if(sent.status()!==200)throw Error('Expected a registered V2 before dropping the response')
          const saved=await sent.json()
          if(!saved.id||saved.version!=='V2'||saved.sha256!==revisedSha)throw Error('Unexpected V2 receipt')
          lostId=saved.id
          await route.abort('failed')
        }finally{await sent.dispose()}
      },{times:1})
  ${register}
      await expect(page.getByRole('alert').filter({hasText:'登録結果が不明です。同じ内容で再試行してください。'})).toBeVisible({timeout:12000})
      const before=(await getProofs(client,orderId))[0].history
      expect(before).toEqual([expect.objectContaining({id:lostId,version:'V2',digest:revisedSha,decisions:[]}),...prior])
      const files=await stored()
      expect(files.map(row=>row.name)).toEqual([diagram.id,prior[0].id,lostId].map(id=>id+'.png').sort())
      const [receipt]=await Promise.all([page.waitForResponse(r=>r.url()===endpoint&&
        r.request().headers()['x-bao-file']==='upload'),btn('校正版を登録').click()])
      expect(receipt.status()).toBe(200)
      expect(await receipt.json()).toEqual({id:lostId,version:'V2',sha256:revisedSha})
      expect((await getProofs(client,orderId))[0].history).toEqual(before)
      expect(await stored()).toEqual(files)
    }else{
  ${register}
    }`)
  const first="  const firstProof=await submitVersion('V1')"
  const second="  const finalProof=await submitVersion('V2')"
  replaceOnce(first,`  const {tsImport:loadPrint}=await import('tsx/esm/api')
  const {servePrintCase}=await loadPrint(resolve(testInfo.file,'../../product-print-source.ts'),testInfo.file)
  const printer=await (async()=>{
    const priorRoot=process.cwd()
    try{
      process.chdir(resolve(testInfo.file,'../../..'))
      const files=Object.freeze({rpc:admin.rpc.bind(admin),storage:admin.storage,
        supabaseUrl:Reflect.get(admin,'supabaseUrl')})
      return await servePrintCase({files,staff,client,company,dealId,orderId,quoteId:quote.id,
        agreementId:contract.id,variantId:save.variantId,specRevision:restored.spec_revision,
        diagram,sha,revisedSha})
    }finally{process.chdir(priorRoot)}
  })()
  try{
  await role('client')
  await view('/portal/shipments/'+orderId)
${first}
  await printer.verify('V1',firstProof.id)
  await role('staff')`)
  replaceOnce(second,`  await role('client')
  await view('/portal/shipments/'+orderId)
${second}
  const {verifyMaterials}=await loadPrint(resolve(testInfo.file,'../../hq-materials.mjs'),testInfo.file)
  let issuedMaterial:(()=>Promise<unknown>)|undefined
  await printer.verify('V2',finalProof.id,async(...args:unknown[])=>{
    issuedMaterial=await verifyMaterials(staff,client,...args)
  })
  expect(typeof issuedMaterial).toBe('function')
${cupStudio?`
  const priorSize=page.viewportSize()!
  const openStudio=(id:string)=>view('/portal/shipments/'+orderId+'?quote='+encodeURIComponent(id))
  const scene=page.getByRole('region',{name:'紙カップのカスタマイズ'})
  await openStudio(firstProof.id)
  await expect(scene).toHaveCount(0)
  await view('/portal')
  await proofLink.click()
  const previewLink=page.getByRole('link',{name:'V2の規格で見積条件を確認'})
  await expect(previewLink).toHaveAttribute('href','/portal/shipments/'+orderId+'?quote='+finalProof.id)
  await previewLink.click()
  await expect(page.getByText('V2の規格を使います。登録した画像は表示されません。',{exact:false})).toBeVisible()
  await expect(scene).toBeVisible({timeout:12000})
  await expect(scene).toContainText('見積専用・製造不可')
  await scene.getByRole('button',{name:/素材・梱包の詳細/}).click()
  const details=page.getByRole('dialog',{name:'素材・梱包の詳細'})
  await expect(details).toContainText('20 個')
  await expect(details).toContainText('実物の色・質感は未確認')
  await details.getByRole('button',{name:'素材・梱包の詳細を閉じる'}).click()
  await expect(scene.getByRole('button',{name:/購入|注文を確定/})).toHaveCount(0)
  await scene.screenshot({path:resolve(testInfo.file,'../../../cup-quote-wide.png')})
  await page.setViewportSize({width:390,height:844})
  await scene.getByRole('button',{name:'画像なしで見積へ'}).click()
  await scene.getByLabel(/希望数量/).fill('101')
  await scene.getByRole('button',{name:'見積条件を確認'}).click()
  await expect(scene).toContainText('見積依頼の下書き')
  await expect(scene).toContainText('101個')
  await expect(scene).toContainText('6箱分')
  await expect(scene).toContainText('端数の梱包は要確認です。希望数量はそのままです。')
  await expect(scene).toContainText('画像も依頼も送信していません')
  await expect(scene.getByRole('button',{name:/購入|注文を確定/})).toHaveCount(0)
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true)
  await scene.screenshot({path:resolve(testInfo.file,'../../../cup-quote-mobile.png')})
  await page.getByRole('link',{name:'入稿・校正に戻る',exact:true}).click()
  await expect(page).toHaveURL(new RegExp('/portal/shipments/'+orderId+'$'))
  expect((await getProofs(client,orderId))[0].history.map((r:{id:string})=>r.id)).toEqual([finalProof.id,firstProof.id])
  await page.setViewportSize(priorSize)
  console.log('PASS HQ print studio / customer portal to proof and current V2, material and carton terms, unsent 101 units in 6 cartons. V1 withheld, both original versions retained. No purchase.')`:''}
  console.log('PASS HQ print / client V1 return and V2. Lost V2 response recovered by receipt only. Same customer history, three unchanged originals including the diagram. Synthetic rights and material only.')`)
  if(factoryScreen){
    const ready="  expect(await nextFactory()).toBe('start')"
    replaceOnce(ready,`${ready}
  // Examine the existing production record before the factory starts.
  // The only available rights are this run's exact submitted V2.
  {
    if(!issuedMaterial)throw Error('missing V2 material issuer')
    const {withQualityScreen}=await loadPrint(resolve(testInfo.file,'../../hq-screen-records.mjs'),testInfo.file)
    const scope={actorId:printer.purchase.actorId,dealId,orderId}
    const priorRoot=process.cwd()
    try{
      process.chdir(resolve(testInfo.file,'../../..'))
      await withQualityScreen({scope,spec:printer.purchase,material:await issuedMaterial(),stage:'print-only'},async()=>{
        await view(detail+'/production?order='+orderId)
        const proof=page.locator('details').filter({has:page.getByText('紙カップの梱包・校正を確認',{exact:true})})
        await proof.locator('summary').click()
        await expect(proof).toContainText('1箱 20個　規格・工場回答・発注が一致')
        await expect(proof).toContainText('営業担当　校正の最新版を確認してください。')
        await expect(proof).not.toContainText('製造を開始しています')
        await proof.screenshot({path:resolve(testInfo.file,'../../../purchase-before.png')})
        console.log('PASS HQ print before production / logged-in reviewer held the missing print terms after both V2 reviews. Order, packing and proof intact.')
      })
    }finally{process.chdir(priorRoot)}
    await checkProduction('before start after print review',{state:'approved'})
  }`)
  }
  const finish='  verifyRender()\n})'
  replaceOnce(finish,'  verifyRender()\n  }finally{await printer.close()}\n})')
}
// No imported credentials. The temporary composition is pinned above. The
// existing runner performs all stack guards, build, providers and teardown.
// Check the generated names against the original fixture before building a database.
const generated=five?[[delivery,shippingForms(readFileSync(flow,'utf8'))],[file,cupForms(contents,false)]]:[[file,contents]]
for(const [name,text] of generated)transformSync(text,{sourcefile:name,loader:'ts',logLevel:'silent'})
const created=[]
try{
  for(const [name,text] of generated){
    writeFileSync(name,text,{flag:'wx',mode:0o600})
    created.push([name,text])
  }
  const run=spawnSync(process.execPath,['scripts/run-local-supabase-e2e.mjs',
    '--isolated','--built','--review-fixture','--observe-actions','--reporter=list','hq-reorder-auth.spec.ts'],
    {stdio:'inherit'})
  if(run.error || run.status!==0)process.exitCode=1
}finally{
  for(const [name,text] of created){
    if(readFileSync(name,'utf8')!==text)throw Error('Unexpected change in temporary test input')
    unlinkSync(name)
  }
}

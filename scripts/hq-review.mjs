// Review immutable snapshots without updating a branch, PR, remote, live DB or deployment.
// Run from the detached #15 checkout or its clean branch. Paths are allowlisted per owner.
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {existsSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'

const [mode,product,commerce,finance,growth,enterprise,out]=process.argv.slice(2)
const tracks={product,commerce,finance,growth,enterprise}
const base='87483f88980ba9a2ce25ae975ea8410ca56094b1'
const perf='e101c8297b90c0f60157662c3f9fb981ac2296c7'
const phase1='d3c60a9815b451a95325f0e14e1181233a575f2b'
// New, explicitly assigned slices of #9 and #11. Keep the inherited base
// and performance snapshots intact. Pin both sides of every replacement.
const owners=[
  [phase1,'d21a5f6cfd54bec149eba80c31e6f54cd0c5c90f',{
    'scripts/phase1/partial-inbound.sql':'3ff97601a174f8570ea98a7d55b5cb861f4b1391',
    'scripts/phase1/purchase-confirmation.sql':'0ecf3aa18fd7bb02964a2a1d1bb0e6c273259dfd',
    'scripts/phase1/sales-scope.sql':'ac7360d5390c036f7fd1fab292faaed56585a69c',
    'src/components/fulfillment/panel.tsx':'ef8d7f20b7a6fae8abc4115573176c728aa76434',
    'src/components/fulfillment/plan.tsx':'2e551eb0a67e5ba19e90759c3309ffc0227d5edd',
    'src/lib/actions/fulfillment.ts':'21b22277d0280e0e9482c530c9fa97b65bc7053d',
    'src/lib/actions/partial-inbound.ts':'532893fbb2447ec5101c4dc4f4c3fad2ff53dad1',
    'src/lib/fulfillment/receipt.ts':'c1bc1c2c1077a92fcfff8e22000c0517c5552e45',
    'src/lib/process/reply-notices.ts':'d4641ef1f0915c8282b384125d488655b88334ed',
    'tests/phase1-fulfillment-receipt.test.ts':'4d5cf3357e803a1a107926f4b121ada955eeb903',
    'tests/phase1-partial-inbound.test.ts':'1f0b4858cd1f2c801a7dfa336c228155f90fc3ab',
    'tests/phase1-purchase-confirmation.test.mjs':'02fca130c42c5f246ca9a675a4928a5ad3a81dba',
    'tests/phase1-reply-notices.test.ts':'58a1787d8c9cd73c58365a7c3e6148026ed82ae8',
  },{
    'src/components/fulfillment/panel.tsx':'f8b6472c81883153f023db128e8f4d778add9517',
    'src/components/fulfillment/plan.tsx':'136bddc545a052bef9a8b0d7ea6dd3a569b12e4e',
    'src/lib/actions/fulfillment.ts':'f44830a6bd0d4ce15eeca8cbafa768501e553e7e',
    'src/lib/process/reply-notices.ts':'f89f0cecaa90eb9823df3a0b6e8b20e600971ce8',
    'tests/phase1-reply-notices.test.ts':'d9d844385670e69ddd4fc753efff4487b3f1039c',
  }],
  [perf,'1bd3d2785090d9af22d24858928c69584e3dc780',{
    'docs/Production_Readiness_Standard.md':'4b26a8468fddaee71eab6c30aa5c62568d939a84',
    'scripts/perf/jobs/dispatch.mjs':'55f28ce912ec7fed866d2ed5f29e5d69a54b6f22',
    'scripts/perf/jobs/draft.sql':'58da0f054246babe4cc0af71082b561b41c5549b',
    'tests/performance-draft.test.mjs':'cf53aca7e2abe8406c42b7e3a97bd831531ea8e0',
  },{
    'docs/Production_Readiness_Standard.md':'ebafa303f2066afa67e0c20aa34e6627ca708d7b',
  }],
]
const fixed=/^[a-f0-9]{40}$/
const isSample=['--html','--history','--sales','--creative','--outcome','--usage','--five'].includes(mode)
if(!['--tree','--workspace','--invoice-candidate','--ui-candidate','--intake-candidate','--journey-candidate','--journey-ui-candidate','--talk-probe','--talk-candidate','--action-probe','--action-candidate','--reorder-candidate','--business-candidate','--creative-candidate','--factory-candidate','--studio-candidate','--operations-candidate','--assigned-candidate','--supplier-candidate','--collections-candidate','--supply-candidate','--usage-candidate','--trial-candidate','--purchase-candidate','--print-candidate','--timing-candidate','--admission-candidate','--queue-candidate','--html','--history','--sales','--creative','--outcome','--usage','--five'].includes(mode)||!Object.values(tracks).every(id=>fixed.test(id))||
    process.argv.length!==(isSample?9:8)||isSample&&!out?.endsWith('.html')){
  throw Error('Use node scripts/hq-review.mjs --tree|--workspace|--invoice-candidate|--ui-candidate|--intake-candidate|--journey-candidate|--journey-ui-candidate|--talk-probe|--talk-candidate|--action-probe|--action-candidate|--reorder-candidate|--business-candidate|--creative-candidate|--factory-candidate|--studio-candidate|--operations-candidate|--assigned-candidate|--supplier-candidate|--collections-candidate|--supply-candidate|--usage-candidate|--trial-candidate|--purchase-candidate|--print-candidate|--timing-candidate|--admission-candidate|--queue-candidate|--html|--history|--sales|--creative|--outcome|--usage|--five <#17 SHA> <#18 SHA> <#19 SHA> <#16 SHA> <#20 SHA> [new file.html]')
}
const env={PATH:process.env.PATH,HOME:process.env.HOME,TMPDIR:process.env.TMPDIR,LANG:process.env.LANG,
  NEXT_TELEMETRY_DISABLED:'1',SUPABASE_TELEMETRY_DISABLED:'1',GIT_TERMINAL_PROMPT:'0'}
const git=(args,options={})=>execFileSync('git',args,{env,encoding:'utf8',maxBuffer:8*1024*1024,...options}).trim()
const gate=git(['rev-parse','HEAD'])
assert.equal(realpathSync(process.cwd()),realpathSync(git(['rev-parse','--show-toplevel'])))
assert.equal(git(['status','--porcelain','--untracked-files=no']),'','Commit or preserve tracked edits separately first')
assert.equal(git(['merge-base',gate,base]),base)
assert.equal(git(['merge-base',base,phase1]),phase1)
const files=(a,b)=>git(['diff','--no-renames','--name-only',a,b]).split('\n')
const images=/^docs\/(?:hq\/(?:cup-wide|cup-phone|compare|cart|growth|guide|case|portal|stock|finance|receipt|sites)|hq-five\/(?:case-wide|spec-wide|customer-phone|changes-phone|invite-phone|factory-phone|quote-wide|quote-phone|export-phone|release-phone|recover-phone|direct-phone|sign-phone|handover-phone|inbound-phone|contract-phone|report-small|lost-phone|reopened-phone|reopened-wide|schedule-phone|shortage-phone|returned-phone)|hq-history\/(?:order|expiry|portal-wide|repeat-wide|review-mobile|quote-mobile)|hq-sales\/(?:review-wide|plan-mobile|lookup-mobile)|hq-creative\/(?:review-wide|decision-mobile|breakdown-mobile|active-wide|active-mobile|active-breakdown|outcome-wide|outcome-detail|outcome-pending|campaign-wide|campaign-mobile|campaign-breakdown)|hq-checkout\/(?:cart-mobile|confirm-mobile|receipt-wide|cup-quote-mobile|cup-quote-wide|usage-wide|usage-confirm|usage-saved|usage-input|usage-agree|usage-current|trial-wide|trial-phone))\.png$/
const changed=files(base,gate)
for(const file of changed.filter(f=>images.test(f))){
  assert.match(git(['ls-tree',gate,'--',file]),/^100644 blob /)
  assert.ok(Number(git(['cat-file','-s',gate+':'+file]))<500000,'Oversized sample')
}
// The administrator-cost projection is a type-only contract owned by #15.
// #16 and #19 need the identical blob for standalone typechecking.
const orderCost='src/lib/contracts/order-cost.ts'
for(const ref of [gate,growth,finance]){
  assert.equal(git(['rev-parse',ref+':'+orderCost]),'ea842dbf6feca8bc4d9a02852f103ca9c149c65b','Order cost contract drift')
  assert.match(git(['ls-tree',ref,'--',orderCost]),/^100644 blob /)
}
// Shared price validation is owned here. Limit the extra path to the reviewed calendar guard.
const catalog='src/lib/contracts/catalog.ts'
const approvedDeadline=git(['rev-parse',gate+':'+catalog])==='628f63dc6c1e1bc88d340f77f29d585170ec9bcd'
assert(changed.every(f=>images.test(f)||f===orderCost||(f===catalog&&approvedDeadline)||/^(?:docs\/(?:ADR-001-gate0|BAO_HQ_ACCEPTANCE)\.md|src\/lib\/contracts\/operations\.ts|tests\/gate0-contracts\.test\.ts|scripts\/hq-[\w-]+\.mjs|tests\/(?:previews\/(?:handoff|preview|hq-)|hq-)[\w.-]+)$/.test(f)), 'Inspect a new shared change')
const occupied=new Set(git(['ls-tree','-r','--name-only',gate]).split('\n'))
const result=git(['merge-tree','--write-tree',gate,perf])
assert.match(result,fixed)
const temp=realpathSync(mkdtempSync(join(tmpdir(),'bao-hq-index-')))
const index={env:{...env,GIT_INDEX_FILE:join(temp,'index')}}
// Pass large binary diffs as files. The synchronous pipe occasionally blocked
// waiting for EOF while composing snapshots on macOS. Keep one patch at most
// inside this disposable index, never in an owner's checkout.
function applyDiff(contents){
  const file=join(temp,'review.patch')
  writeFileSync(file,contents,{flag:'wx',mode:0o600})
  try{
    git(['apply','--cached','--whitespace=error','--',file],{...index,timeout:30000})
  }finally{rmSync(file)}
}
let tree
try{
  git(['read-tree',result],index)
  const assigned=new Set()
  for (const [original,sha,expected,previous] of owners){
    assert.equal(git(['merge-base',original,sha]),original)
    assert.deepEqual(files(original,sha).sort(),Object.keys(expected).sort())
    for(const file of Object.keys(previous))assert(Object.hasOwn(expected,file),'Missing approved replacement '+file)
    for (const [file,hash] of Object.entries(expected)){
      assert(!assigned.has(file),'Shared owner change '+file)
      assigned.add(file)
      if (Object.hasOwn(previous,file)) {
        // A track cannot replace another owner's additions. The inherited
        // file and the composed image must both be the exact reviewed blob.
        for (const ref of [original,result]) {
          assert.match(git(['ls-tree',ref,'--',file]),/^100644 blob /)
          assert.equal(git(['rev-parse',ref+':'+file]),previous[file],'Review original '+file)
        }
      } else {
        assert(!occupied.has(file)&&!git(['ls-tree',result,'--',file])&&!git(['ls-tree',original,'--',file]),'Owner collision '+file)
      }
      assert.match(git(['ls-tree',sha,'--',file]),/^100644 blob /)
      assert.equal(git(['rev-parse',sha+':'+file]),hash,'Review owner file '+file)
      occupied.add(file)
    }
    applyDiff(execFileSync('git',['diff','--binary','--no-ext-diff',original,sha,'--'],{env,maxBuffer:1024*1024}))
    for(const [file,hash] of Object.entries(expected))
      assert.equal(git(['rev-parse',':'+file],index),hash,'Applied owner file '+file)
  }
  for (const [name,sha] of Object.entries(tracks)){
    assert.equal(git(['merge-base',sha,base]),base)
    assert.equal(git(['merge-base',sha,gate]),base,'A track now shares later commits with the integration branch')
    const scope=['--','.']
    for (const file of files(base,sha)){
      if(file===orderCost&&['finance','growth'].includes(name)){
        scope.push(':(exclude)'+file)
        continue
      }
      // Standalone downstream reviews need the exact shared calculation.
      // HQ owns this Git blob. Do not let a different path, mode or byte through.
      if (['commerce','finance','growth','enterprise'].includes(name)&&file==='src/lib/contracts/operations.ts'){
        assert.equal(git(['diff','--name-only',gate,sha,'--',file]),'','Shared invoice check drift')
        scope.push(':(exclude)'+file)
        continue
      }
      const owned=file==='docs/'+name+'.md'||file.startsWith('src/lib/'+name+'/')||
        file.startsWith('src/components/'+name+'/')||
        new RegExp('^tests/(?:previews/|fixtures/)?'+name+'(?:[.-][a-z0-9]+)*\\.(?:ts|tsx|mjs|sql)$').test(file)
      assert(owned&&!occupied.has(file)&&/^100644 blob /.test(git(['ls-tree',sha,'--',file])), 'Unexpected or overlapping file '+file)
      occupied.add(file)
    }
    const diff=execFileSync('git',['diff','--binary','--no-ext-diff',base,sha,...scope],{env,maxBuffer:8*1024*1024})
    applyDiff(diff)
  }
  tree=git(['write-tree'],index)
  if(mode==='--timing-candidate'||mode==='--admission-candidate'||mode==='--queue-candidate'){
    // Optional test-only observations. Neither application code nor the
    // existing performance scripts in their owner branches are changed.
    const unmodified=tree
    const checked=[
      ['scripts/measure-phase1-browser.mjs','725e339ab6b4c1e1f732abbcd9edccda5c0baab4','4182aa096f616a32dc437343a954518beb39b71a'],
      ['scripts/measure-phase1-observe.cjs','4326fa8d0fb7b4a349844cd47640d76d426d8d41','8adcf06f857c464a883cccc992ec71e2a885ddaf'],
      ['scripts/measure-phase1-replicas.cjs','7c8140e0b97beb0be043262cc3b7083c00e7c231','e23ca11591b0d697820d93969f7d89212d45ec83'],
      ['scripts/measure-phase1-mixed.mjs','225315e8121c03209369961bbb81e7b4c6a694c4','ad526c6d8926db8c3827fe3f65fa6023921936c6'],
    ]
    for(const [path,before] of checked){
      assert.equal(git(['rev-parse',tree+':'+path]),before,'Review upstream changes in '+path)
    }
    applyDiff(execFileSync('git',['show',gate+':tests/hq-timing.patch'],{env}))
    tree=git(['write-tree'],index)
    assert.deepEqual(files(unmodified,tree).sort(),checked.map(([path])=>path).sort())
    for(const [path,,after] of checked){
      assert.equal(git(['rev-parse',tree+':'+path]),after,'Review probe in '+path)
      assert.match(git(['ls-tree',tree,'--',path]),/^100644 blob /)
    }
    if(mode==='--admission-candidate'||mode==='--queue-candidate'){
      // Only the request schedule in the local driver changes. The server,
      // reader limits and published timing experiment must remain intact.
      const baseline=tree
      const script='scripts/measure-phase1-mixed.mjs'
      applyDiff(execFileSync('git',['show',gate+':tests/hq-admission.patch'],{env}))
      tree=git(['write-tree'],index)
      assert.deepEqual(files(baseline,tree),[script])
      assert.match(git(['ls-tree',tree,'--',script]),/^100644 blob /)
      assert.equal(git(['rev-parse',tree+':'+script]),'aa41f18988b2155ccac178cb59fbb6c54b2caa6e','Review admission experiment')
      console.log('Isolated admission comparison. Timing tree',baseline)
    }
    if(mode==='--queue-candidate'){
      // Add clock observations only to this disposable admission comparison.
      const prior=tree
      const probes=[
        ['src/lib/supabase/read-queue.ts','45f956b637ff549ac36edc4d482a2a8a6e339d76','25a922a4719e0713e94c7db842d069cbfe94f560'],
        ['src/lib/supabase/read-transport.ts','660a0a8a813abb7ecbd334435c135dfe417c3227','09965bb75bdc4f41c141aafe42c9ef768af30211'],
        ['src/lib/handoffs/read-limit.ts','b1758ff1806658905f90ea0734df7815cc0485dd','0c6e14459151a4332846917976d85f000d587ec7'],
        ['scripts/measure-phase1-observe.cjs','8adcf06f857c464a883cccc992ec71e2a885ddaf','3488725f01d576d957cdd6efb78761be8f717469'],
        ['scripts/measure-phase1-mixed.mjs','aa41f18988b2155ccac178cb59fbb6c54b2caa6e','e732125f760f7bab4ffec42b2fe62c5092c1bdb4'],
      ]
      for(const [file,expected] of probes)
        assert.equal(git(['rev-parse',prior+':'+file]),expected,'Review the timed source '+file)
      applyDiff(execFileSync('git',['show',gate+':tests/hq-queue.patch'],{env}))
      tree=git(['write-tree'],index)
      assert.deepEqual(files(prior,tree).sort(),probes.map(([file])=>file).sort())
      for(const [file,,after] of probes){
        assert.equal(git(['rev-parse',tree+':'+file]),after,'Review the read timing probe '+file)
        assert.match(git(['ls-tree',tree,'--',file]),/^100644 blob /)
      }
      console.log('Isolated queue timings. Admission tree',prior)
    }
    console.log('Isolated timing only. Original tree',unmodified)
  }else if(mode==='--talk-probe'||mode==='--action-probe'||mode.endsWith('-candidate')){
    const unmodified=tree
    // Never stack an observation on top of an unrelated UI comparison.
    const actions=mode==='--action-probe'||mode==='--action-candidate'
    const talk=mode==='--talk-probe'||mode==='--talk-candidate'
    const factory=mode==='--factory-candidate'
    const supplier=mode==='--supplier-candidate'
    const studio=mode==='--studio-candidate'
    const printing=studio||factory||mode==='--print-candidate'
    const purchase=printing||mode==='--purchase-candidate'
    const stock=mode==='--supply-candidate'
    const collections=mode==='--collections-candidate'
    const recheck=mode==='--creative-candidate'
    const operations=mode==='--operations-candidate'
    const usage=mode==='--usage-candidate'
    const trial=mode==='--trial-candidate'
    const business=purchase||stock||usage||trial||collections||recheck||supplier||operations||mode==='--business-candidate'
    const reorder=mode==='--reorder-candidate'||business
    const checks=mode==='--assigned-candidate'?[
      ['worker-login','tests/growth-postgres.integration.mjs','5b3a5fc84a513d011156dff481912e503f9be3f2','12e43bf6fbf656710488f520ea23ec72ae910a51'],
      ['worker-binding','tests/fixtures/growth-creative-pg.ts',
      'bca81963c7b77e18b57d239e9d03b40dd3a229cc','73d9e7bd19a432ce7dc865f607d88d2113b01dc7'],
    ]:actions||talk||reorder||mode==='--journey-candidate'?[]:mode==='--intake-candidate'?[
      ['intake','tests/e2e/process-stage6.spec.ts','d1df640f261188598ccce9637a6a79d18236e899'],
    ]:[
      ['invoice','src/components/process/invoice-panel.tsx','5f112010e78da6ad2f0972b1e6c5f2b7923d7a27'],
      ['chat','src/components/chat/case-chat.tsx','7e47176e197dfe282d3ba2c9b95657d7501a771d'],
      ['tax','src/lib/process/invoice-format.ts','dd2d5cc8bb39bbc788b2fb47c31d53d0d0bd6012'],
    ]
    if(reorder){
      const portal='src/components/portal/client-portal.tsx'
      const original='a59593781ace199103e81bb82f8c62c70d2517be'
      assert.equal(git(['rev-parse',phase1+':'+portal]),original)
      assert.match(git(['ls-tree',tree,'--',portal]),/^100644 blob /)
      checks.push(['portal-reorder',portal,original,'0e8d89b4774d8d8a2e3b01987e05e5119709bd78'])
    }
    // Only this isolated composition includes the normal read integrations.
    // The source and destination blobs are pinned, including the approved
    // customer history slot above. No owner branch or DB is updated.
    if(business){
      checks.push(['purchase-history','src/components/portal/client-portal.tsx','0e8d89b4774d8d8a2e3b01987e05e5119709bd78','32b0be1ab26a49c6c8f6e8fc23dc894484afe1f8'])
      // Approved stock entry, without an illustration, access to a statement
      // or a substitute for a missing publication on an ordinary portal.
      checks.push(['usage-entry','src/components/portal/client-portal.tsx','32b0be1ab26a49c6c8f6e8fc23dc894484afe1f8','4e9228989c1db40e5e2ebbd5847903adbc5fda63'])
      assert.equal(git(['rev-parse',tree+':src/lib/commerce/stock-action.ts']),'22fc7376f1dfa4ca92fb6b01528274e0bc1a626c')
      // The same approved history and quote entries are used with or
      // without an issuer. No test issuer is installed by this section.
      checks.push(['checkout-entry','src/components/portal/client-portal.tsx','4e9228989c1db40e5e2ebbd5847903adbc5fda63','c4ecdc222bfff38d4997c6fbb79d293a2a29f12f'])
      assert.equal(git(['rev-parse',tree+':src/lib/commerce/portal-purchase.ts']),'9fbf70ae0f1665ef8ca43686e8531df0034ef5aa')
      assert.equal(git(['rev-parse',tree+':src/lib/product/print-studio.ts']),'04d245e649853d6ef2e032afbc7b9e2ad140373c')
      const pin='b055017ea60fbcd80d77054a178b6a73066a9f51'
      assert.ok(git(['show',gate+':scripts/hq-reorder-auth.mjs']).includes("['src/app/portal/shipments/[id]/page.tsx','"+pin+"']"))
      checks.push(['print-studio','src/app/portal/shipments/[id]/page.tsx','8fd3349076c8f07335dd43ae678c2325462ecdb5',pin])
      checks.push(['case-intake','src/app/(main)/deals/[id]/page.tsx','376cc22128573a21a4f03fe076ba1491f990e1b1','239211d86c88036ef43351a4efc5034706a2d895'])
      // Approved R100 and R105 entries are independent. No fixture or
      // private source can be selected by a query or a browser action.
      assert.equal(git(['rev-parse',tree+':src/lib/growth/case-publications.ts']),'e3ec61ce240510c4b99d282a51b6e00a1ee2dd85')
      assert.equal(git(['rev-parse',tree+':src/lib/growth/case-publication-panels.tsx']),'7258b42511b941b2b113a4f910322093e49565b9')
      assert.equal(git(['rev-parse',tree+':src/lib/product/quality.ts']),'631149e28b086b138d2735319d2a367f7d69eebe')
      assert.equal(git(['rev-parse',tree+':src/lib/finance/purchase-stock.tsx']),'073b6e0ee94c96376ab4490b4607aed6da291e3b')
      // The normal pages resolve the staff appointment and invoice provider
      // themselves. Only an isolated selection can supply a test publication.
      assert.equal(git(['rev-parse',tree+':src/lib/growth/case-operations.ts']),'ba66da694ed3bb7af70a5b4bda039ee4deea3502')
      assert.equal(git(['rev-parse',tree+':src/lib/finance/settlement-check.tsx']),'431b01d2c2ee8fd009c07f309ea27211fc3d7699')
      assert.equal(git(['rev-parse',tree+':src/lib/product/print-upload.ts']),'a2b21af6f0b8516a4bef1f2ca8ae5925694b3e6c')
      checks.push(['creative-entry','src/app/(main)/deals/[id]/page.tsx',
        '239211d86c88036ef43351a4efc5034706a2d895','85bc887a2bca8be7e3fa64f0fade72e81d65bb48'])
      checks.push(['purchase-check','src/app/(main)/deals/[id]/production/page.tsx','1d01cb6bb8032601ace613bf54619153a5626d8e','38672732de30e48d1db9ebdbed85a3189eb60a93'])
      checks.push(['payment-status','src/app/(main)/deals/[id]/settlement/page.tsx','aa9581dd55f1f3adce8cabfda266bac9a9cd0006','057c5bef236fa6dd9b0dcc9ecc0e3a108e274988'])
    }
    if(operations)checks.push(['operations-entry','src/lib/growth/case-operations.ts','ba66da694ed3bb7af70a5b4bda039ee4deea3502','b755ab9b54da4399713131969ceb42eda2c258a1'])
    if(factory)checks.push(['factory-screen','src/lib/product/quality.ts',
      '631149e28b086b138d2735319d2a367f7d69eebe','53d7b2bf9c8c94860effcdff838da4affbd60b06'])
    if(factory)checks.push(['spec-source','src/lib/product/purchase-spec.tsx',
      '304e737f785dc81cdfa7393d08edcc064d5aa53c','97158adecb675006e02fbd28cd3d68291385cae2'])
    if(supplier)checks.push(['supplier-screen','src/lib/finance/settlement-check.tsx',
      '431b01d2c2ee8fd009c07f309ea27211fc3d7699','1cfb12385b872d8e247d2c885dd06f969d5ab37c'])
    if(recheck){
      // Only this disposable server has the synthetic appointments.
      checks.push(['creative-issuer','src/lib/growth/case-publications.ts',
        'e3ec61ce240510c4b99d282a51b6e00a1ee2dd85','fd32558e224088e2ad4133a81ccbdbb72c63ed2f'])
      checks.push(['creative-material','tests/fixtures/growth-creative-pg.ts',
      'bca81963c7b77e18b57d239e9d03b40dd3a229cc','66b61582775d0423cb6ffe147487a9e9c60ad319'])
      checks.push(['creative-auth','tests/growth-postgres.integration.mjs',
        '5b3a5fc84a513d011156dff481912e503f9be3f2','2c00486a530a71178a9c26277076b5b739b0cf8f'])
      const verifier=git(['show',tree+':tests/hq-creative-screen.mjs'])
      for(const [name,path,,hash] of checks){
        if(name==='creative-auth'||name==='creative-entry'||name==='creative-issuer')
          assert.ok(verifier.includes("git('hash-object','"+path+"')==='"+hash+"'"),'Mismatched case reader pin')
      }
    }
    if(collections)checks.push(['payment-source','src/lib/finance/settlement-check.tsx',
      '431b01d2c2ee8fd009c07f309ea27211fc3d7699','81f38c842b787264549c5e8df3edc36b3dffe4ce'])
    if(trial)checks.push(['usage-trial','src/lib/commerce/stock-action.ts',
      '22fc7376f1dfa4ca92fb6b01528274e0bc1a626c','78c9184736a08f84be8f04614f67ee1461c71918'])
    if(usage){
      // Keep the approved entry independent from its private, temporary
      // issuer. A normal inventory row never imports the sample artwork.
      checks.push(['usage-sample','src/components/portal/client-portal.tsx','c4ecdc222bfff38d4997c6fbb79d293a2a29f12f','e7634c2dd541856e9044d989a232e5d8aa75bdb5'])
      checks.push(['usage-issuer','src/lib/commerce/stock-action.ts','22fc7376f1dfa4ca92fb6b01528274e0bc1a626c','4f17dd445c2518b90f2f9323885c676f51bb2c54'])
    }
    if(stock){
      // Disposable authenticated browser exercise only. No data provider
      // is installed on the production, business or purchase paths.
      checks.push(['purchase-supply','src/lib/finance/purchase-stock.tsx',
      '073b6e0ee94c96376ab4490b4607aed6da291e3b','891442061eb8d4882cb3e9e22258033d701aa156'])
    }
    if(studio)checks.push(['studio-issuer','src/lib/product/print-studio.ts',
      '04d245e649853d6ef2e032afbc7b9e2ad140373c','d333328200c108018008b5ab95f317c425651c76'])
    if(printing){
      assert.equal(git(['rev-parse',phase1+':src/app/external/packaging-file/route.ts']),'4c45de19130207baf66bbce3add623f25f19c0f5')
      checks.push(['print-route','src/app/external/packaging-file/route.ts','4c45de19130207baf66bbce3add623f25f19c0f5','775997f10fdee71bccf20443b74e188234af6823'])
      checks.push(['print-issuer','src/lib/product/print-upload.ts','a2b21af6f0b8516a4bef1f2ca8ae5925694b3e6c','ce421982bdb7460861628a5c237ceca391682f63'])
    }
    if(purchase){
      // The private test transport is never imported by an ordinary build.
      assert.equal(git(['rev-parse',tree+':src/lib/commerce/portal-originals.ts']),'0ed2a8c6694cc70c720568154d6fec25c2534a92')
      checks.push(['checkout-issuer','src/lib/commerce/portal-purchase.ts','9fbf70ae0f1665ef8ca43686e8531df0034ef5aa','9ea7efbb897a107c744ebc04d08f7c2ccbfd8c32'])
    }
    if(actions){
      const spec='tests/local/phase1-paper-cup.spec.ts'
      const original='ddffc34debbd5aac314987a2c67bbdb4d92dfd2b'
      const observed='7a6390f6cc5b33d25e10c4485136b3ff9907d8b9'
      assert.equal(git(['rev-parse',phase1+':'+spec]),original)
      assert.equal(git(['rev-parse',tree+':tests/local/local-session.ts']),'bbd99e991406fccb8ec54b1ec63353b96d1ee048')
      checks.push(['cup-actions',spec,original,observed])
      if(mode==='--action-candidate')checks.push(['cup-wait',spec,observed,'7faf62f4bec12fc195ef7be476a0045176b83919'])
    }
    if(talk){
      // The same early key event and original #9 markup are required on both sides.
      const probe=['talk-probe','tests/local/phase1-talk-mail.spec.ts','448953c251669930e49685b4847dbac488e31823','cd6ceb5b46afcfb22ff26a981cd1e15d0c6f579e']
      const focus=['talk-focus','src/components/deals/deal-flow.tsx','0f47e94e7d1a8274057f37ef133ac45550b6c0ef','8c8a7abfbb2e32a5af4e37b188a3470c01cbff35']
      for(const [,path,expected] of [probe,focus,['panel','src/components/process/talk-panel.tsx','998a5db61743a52c32cc9af047c43e707819791a']]){
        assert.equal(git(['rev-parse',phase1+':'+path]),expected)
        assert.equal(git(['rev-parse',tree+':'+path]),expected,'Review upstream changes in '+path)
      }
      checks.push(probe)
      if(mode==='--talk-candidate')checks.push(focus)
    }
    if(mode==='--journey-candidate'||mode==='--journey-ui-candidate'){
      checks.push(['journey','tests/e2e/invite-journey.spec.ts','0433a9cc22d4f942b52d03e6e1e02dab46dc13b2','3232c96d2da54c453f120f28f47faf58e92fce07'])
    }
    for(const [sample,path,expected,after] of checks.slice(0,mode==='--invoice-candidate'?1:checks.length)){
      assert.equal(git(['rev-parse',tree+':'+path]),expected,'Review upstream changes in '+path)
      if(sample==='journey'){
        assert.equal(git(['rev-parse',phase1+':'+path]),expected)
        console.log('Journey comparison base',tree)
      }
      const patch=execFileSync('git',['show',gate+':tests/hq-'+sample+'.patch'],{env})
      applyDiff(patch)
      const next=git(['write-tree'],index)
      assert.equal(git(['diff','--name-only',tree,next]),path)
      assert.match(git(['ls-tree',next,'--',path]),/^100644 blob /)
      if(after)assert.equal(git(['rev-parse',next+':'+path]),after,'Review the candidate change in '+path)
      tree=next
    }
    console.log('Isolated comparison',mode,'unmodified tree',unmodified)
  }
  assert.equal(git(['diff','--name-only',phase1,tree,'--','supabase']),'','Migration or policy set changed')
}finally{rmSync(temp,{recursive:true,force:true})}

console.log('Gate',gate,'tree',tree)
if(mode!=='--tree'){
  const deps=realpathSync('node_modules')
  assert(existsSync(join(deps,'tsx'))&&existsSync(join(deps,'esbuild')),'Install review dependencies first')
  const destination=out&&resolve(out)
  if(destination)assert(!existsSync(destination),'Choose a new file for the offline sample')
  const snapshot=git(['commit-tree',tree,'-p',gate,'-m','Ephemeral offline BAO review only'])
  const path=realpathSync(mkdtempSync(join(tmpdir(),'bao-hq-review-')))
  git(['worktree','add','--detach','--quiet',path,snapshot])
  let keep=false
  try{
    symlinkSync(deps,join(path,'node_modules'),'dir')
    if(mode==='--workspace'||mode==='--talk-probe'||mode==='--action-probe'||mode.endsWith('-candidate')){
      console.log('Review snapshot',snapshot,'at',path)
      console.log('After reviewing, remove only this temporary worktree and its dependency link.')
      keep=true
    }else{
      execFileSync(process.execPath,['--import','tsx','--input-type=module','-e',
        "import {writeFile} from 'node:fs/promises'; import {previewHtml} from './tests/previews/preview.ts'; "+
        "await writeFile(process.argv[1],await previewHtml(process.argv[2]),{flag:'wx'})",destination,
        mode==='--history'?'hq-history':mode==='--sales'?'hq-sales':mode==='--creative'?'hq-creative':mode==='--outcome'?'hq-outcome':mode==='--usage'?'hq-usage':mode==='--five'?'hq-five':'handoff'],
        {env,cwd:path,stdio:'inherit'})
      console.log('Offline file',destination)
    }
  }finally{
    if(!keep){
      assert.equal(git(['-C',path,'rev-parse','HEAD']),snapshot)
      assert.equal(git(['-C',path,'status','--porcelain','--untracked-files=no']),'')
      rmSync(join(path,'node_modules'),{force:true})
      git(['worktree','remove',path])
    }
  }
}

// One independent input for #9's isolated synthetic journey. Keep the original
// 100-vs-20 refusal and its assertions unchanged. This specimen starts with
// 20 units per carton, matching the synthetic factory reply from the outset.
import {execFileSync,spawnSync} from 'node:child_process'
import {existsSync,readFileSync,realpathSync,unlinkSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

const root=realpathSync(process.cwd())
const git=(...args)=>execFileSync('git',args,{encoding:'utf8'}).trim()
const base='tests/local/phase1-paper-cup.spec.ts',file='tests/local/hq-reorder-auth.spec.ts'
if(process.argv.length!==2 || process.env.BAO_TEST_STACK!=='isolated' ||
  !root.startsWith(join(realpathSync(tmpdir()),'bao-hq-review-')) ||
  realpathSync('tests/local')!==join(root,'tests/local') || git('rev-parse','--show-toplevel')!==root ||
  git('hash-object',base)!=='ddffc34debbd5aac314987a2c67bbdb4d92dfd2b' ||
  git('hash-object','src/components/portal/client-portal.tsx')!=='0e8d89b4774d8d8a2e3b01987e05e5119709bd78' ||
  [file,'.next','.env','.env.local','.env.production','.env.test'].some(f=>existsSync(f)))
  throw Error('Use a fresh, isolated --reorder-candidate with the pinned customer and paper cup tests')

let contents=readFileSync(base,'utf8')
function replaceOnce(anchor,next) {
  if(contents.split(anchor).length!==2)throw Error('Review isolated order fixture input before use')
  contents=contents.replace(anchor,next)
}
replaceOnce('"packing":"100個箱入り"','"packing":"20個箱入り"')
replaceOnce('合成紙カップをリードから','再注文用の合成紙カップをリードから')
// Lose only the opening response in the generated example. The original
// fixture and its normal browser journey remain unmodified.
const opening=contents.match(/^  const \{dealId,leadId\}=await (leadToProject\(page,\{.+\}\))$/m)
if(!opening)throw Error('Review the paper cup lead before use')
replaceOnce(opening[0],`  const {openWithLostReply}=await import('../hq-sales-receipt.mjs')
  const {dealId,leadId}=await openWithLostReply({page,staff,company},()=>${opening[1]})
  console.log('PASS HQ lead receipt / empty before, 1 original intake after the lost browser reply, 1 lookup, 0 resends, 1 linked project.')`)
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
  const showPortal=async(db:SupabaseClient)=>{
    const {data,error}=await db.auth.getSession()
    if(error||!data.session)throw Error('Missing customer login')
    const authContext=await browser.newContext({baseURL:'http://127.0.0.1:3200',serviceWorkers:'block'})
    try{
      await authContext.route('**/*',r=>new URL(r.request().url()).hostname==='127.0.0.1'?r.continue():r.abort())
      const review=await authContext.newPage()
      await localRole(review,new Map([['client',data.session]]))('client')
      const response=await review.goto('/portal?tab=deals')
      if(response?.status()!==200||new URL(review.url()).pathname!=='/portal')throw Error('Customer route unavailable')
      await expect(review.getByRole('list',{name:'案件の進捗'})).toContainText('コーヒースタンド 紙カップ')
      await expect(review.getByRole('button',{name:'もう一度注文する'})).toHaveCount(0)
    }finally{await authContext.close()}
  }
  const {tsImport}=await import('tsx/esm/api')
  const {verifyReorder}=await tsImport(resolve(testInfo.file,'../../hq-portal-auth.mjs'),testInfo.file)
  const workdir=process.cwd()
  try{
    process.chdir(resolve(testInfo.file,'../../..'))
    await verifyReorder({staff,company,dealId,leadId,contactId,foreign,loginAgain,showPortal,proofId:finalProof.id,
      asOf:date(),factoryDate:days.start,
      agreementId:contract.id,offerId:offer.id,orderId,quoteId:quote.id})
  }finally{process.chdir(workdir)}`)
// No imported credentials, patched application route or owner file. The
// existing runner performs all stack guards, build, providers and teardown.
writeFileSync(file,contents,{flag:'wx',mode:0o600})
try{
  const run=spawnSync(process.execPath,['scripts/run-local-supabase-e2e.mjs',
    '--isolated','--built','--review-fixture','--observe-actions','--reporter=list','hq-reorder-auth.spec.ts'],
    {stdio:'inherit'})
  if(run.error || run.status!==0)process.exitCode=1
}finally{
  if(readFileSync(file,'utf8')!==contents)throw Error('Unexpected change in temporary test input')
  unlinkSync(file)
}

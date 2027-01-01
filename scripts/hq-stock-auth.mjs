// Generate one temporary test in an unpatched --workspace. The original
// fixture owns every account, write and browser action. Add only reads.
import {execFileSync,spawnSync} from 'node:child_process'
import {existsSync,readFileSync,realpathSync,unlinkSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {basename,dirname,join} from 'node:path'

const root=realpathSync(process.cwd())
const base='tests/local/phase1-stock.spec.ts',file='tests/local/hq-stock-auth.spec.ts'
const source='src/lib/finance/stock-source.ts'
const git=(...args)=>execFileSync('git',args,{encoding:'utf8',stdio:['ignore','pipe','ignore']}).trim()
if(process.argv.length!==2 || process.env.BAO_TEST_STACK!=='isolated' ||
  dirname(root)!==realpathSync(tmpdir()) || !basename(root).startsWith('bao-hq-review-') ||
  realpathSync('tests/local')!==join(root,'tests/local') || git('rev-parse','--show-toplevel')!==root ||
  git('log','-1','--format=%s')!=='Ephemeral offline BAO review only' ||
  git('diff','--name-only','HEAD') ||
  git('diff','--name-only','HEAD^','HEAD','--','tests/local','tests/e2e','scripts/measure-phase1-browser.mjs',
    'src/components/portal/client-portal.tsx','src/components/process/invoice-panel.tsx') ||
  git('hash-object',base)!=='d5a90c66315a11740c40561cf463c30681f0b235' ||
  git('hash-object','src/lib/warehouse/stock-ledger.ts')!=='7683ad15ca431695f8dd656c5dca8502cc6a25ea' ||
  !existsSync(source) || realpathSync(source)!==join(root,source) || !git('ls-files','--',source) ||
  [file,'.next','.env','.env.local','.env.production','.env.production.local','.env.test','.env.test.local'].some(f=>existsSync(f)))
  throw Error('Use a clean isolated --workspace with the pinned stock fixture and finance reader')

let contents=readFileSync(base,'utf8')
function after(anchor,extra){
  if(contents.split(anchor).length!==2)throw Error('Review the stock fixture before use')
  contents=contents.replace(anchor,anchor+'\n'+extra)
}
after("import {localRole,watchRendering} from './local-session'",`import {isDeepStrictEqual} from 'node:util'
import {stockVersion} from '../../src/lib/warehouse/stock-ledger'
import {readStockSource} from '../../src/lib/finance/stock-source'`)
after('const {url}=checkedTarget(process.env)',`if(process.env.BAO_TEST_STACK!=='isolated'||process.env.BAO_TEST_BUILT!=='1'||
  process.env.BAO_TEST_REVIEW!=='fixture'||process.env.NEXT_PUBLIC_APP_URL!=='http://127.0.0.1:3200')
  throw Error('Isolated stock review build required')`)
after('  expect(await stock()).toMatchObject({quantity_on_hand:51})',`  const snapshot=async(movementCount:number,onHand:number)=>{
    const row=await stock()
    // The pinned stockVersion accepts a full inventory row but only uses this seven-column projection.
    if(!row || row.id!==item || row.client_id!==company || row.deal_id!==deal || row.unit!=='巻' ||
      row.quantity_on_hand!==onHand || !row.updated_at ||
      (row.cartons_on_hand!==null && !Number.isInteger(row.cartons_on_hand)))throw Error('Stock version unavailable')
    const seen=stockVersion(row as Parameters<typeof stockVersion>[0])
    const result=await readStockSource(staff,seen)
    if(!isDeepStrictEqual(result,{state:'read',unit:'巻',onHand,reserved:0,available:onHand,
      movementCount,consumed:null,counted:null,cartons:null}))throw Error('Stock evidence mismatch')
    return seen
  }
  const held=async(who:typeof staff,seen:ReturnType<typeof stockVersion>)=>{
    if(!isDeepStrictEqual(await readStockSource(who,seen),{state:'held'}))throw Error('Expected stock hold')
  }
  const initial=await snapshot(51,51)`)
after('  await expect.poll(receipts).toHaveLength(0)\n  expect(await stock()).toMatchObject({quantity_on_hand:56})',
  `  const recovered=await snapshot(52,56)
  await held(staff,initial)`)
after('  expect(await stock()).toMatchObject({quantity_on_hand:57})',
  `  const latest=await snapshot(53,57)
  await held(staff,recovered)`)
after("  const manager=await account('admin'), worker=await account('logistics'),customer=await account('client')",
  '  for(const who of [manager,worker,customer])await held(who,latest)')
after('  await expect.poll(stock).toMatchObject({quantity_on_hand:64,cartons_on_hand:2})',
  `  // The latest receipt records two cartons. Previous carton counts remain unknown.
  await snapshot(54,64)
  await held(staff,latest)`)
const marker='HQ stock source checks completed'
after('  verifyRender()',`  console.log('${marker}')`)

// Never forward Playwright assertion diffs, fixture identifiers or raw runner errors.
writeFileSync(file,contents,{flag:'wx',mode:0o600})
try{
  const run=spawnSync(process.execPath,['scripts/run-local-supabase-e2e.mjs',
    '--isolated','--built','--review-fixture','--reporter=list','hq-stock-auth.spec.ts'],
    {stdio:['ignore','pipe','ignore'],encoding:'utf8'})
  if(run.error || run.status!==0 || !run.stdout?.includes(marker))throw Error('Isolated stock review failed')
}finally{
  if(readFileSync(file,'utf8')!==contents)throw Error('Unexpected change in temporary stock test')
  unlinkSync(file)
}
console.log('PASS HQ stock source / 4 snapshots, 3 superseded versions, 3 non-sales roles held. Cartons, counts and consumption unconfirmed.')

// Same mock and test bodies in development and local built modes. No accounts,
// project credentials, public site, deployment, remote API or mail provider.
import {execFileSync} from 'node:child_process'
import {existsSync,realpathSync} from 'node:fs'
import {join,basename,resolve} from 'node:path'
import {tmpdir} from 'node:os'
import assert from 'node:assert/strict'

const [mode,group]=process.argv.slice(2)
const root=realpathSync('.')
const git=(...args)=>execFileSync('git',args,{encoding:'utf8'}).trim()
assert.ok(process.argv.length<=4&&['--built','--dev'].includes(mode)&&
  [undefined,'--issuer','--focused','--intake','--check-intake','--support','--auth','--journey','--check-journey'].includes(group)&&process.env.BAO_TEST_STACK==='isolated','Specify isolated test mode')
assert.ok(/^bao-hq-review-[a-zA-Z0-9]{6}$/.test(basename(root))&&
  root.startsWith(realpathSync(tmpdir())+'/')&&git('branch','--show-current')===''&&
  git('log','-1','--format=%s')==='Ephemeral offline BAO review only','A disposable #15 workspace is required')
assert.equal(git('status','--porcelain','--untracked-files=no'),'')
const intake='tests/e2e/process-stage6.spec.ts'
const check=group==='--check-intake'
const phase1='d3c60a9815b451a95325f0e14e1181233a575f2b'
const journey='tests/e2e/invite-journey.spec.ts'
const checkJourney=group==='--check-journey'
assert.equal(git('diff','--name-only',phase1,'HEAD','--',
  'playwright*.config.ts','tests/e2e','tests/fixtures/supabase.mjs',
  'tests/fixtures/auth-invite.mjs','tests/fixtures/invite-journey.mjs'),check?intake:checkJourney?journey:'')
if(check)assert.equal(git('rev-parse','HEAD:'+intake),'c7c5061e003c44468b5159bce8e9ef225ebc250e')
if(checkJourney){
  assert.equal(git('rev-parse',phase1+':'+journey),'0433a9cc22d4f942b52d03e6e1e02dab46dc13b2')
  assert.equal(git('ls-tree','HEAD','--',journey),'100644 blob 3232c96d2da54c453f120f28f47faf58e92fce07\t'+journey)
}
assert.ok(!['.env','.env.local','.env.production','.env.production.local','.env.development','.env.development.local',
  ...(mode==='--built'?['.next']:[])].some(f=>existsSync(f)))
// The support and preparation suites share a server configuration but reset
// their fixtures in separate processes. Invites have distinct browser origins,
// so they must be compiled with their own local URLs, even for a built run.
const plans=group==='--support'?['ordinary','preparation']:group==='--auth'?['auth']:
  group==='--journey'||checkJourney?['journey']:['process']
async function validate(plan){
  const suffix=plan==='ordinary'?'':plan+'.'
  const cfg=(await import('../playwright.'+suffix+'config.ts')).default
  const [mock,app]=(cfg.default||cfg).webServer
  const [fixture,port,db,host]=plan==='auth'?['auth-invite',3201,55442,'localhost']:
    plan==='journey'?['invite-journey',3202,55443,'localhost']:['supabase',3100,55440,'127.0.0.1']
  const loopback='http://127.0.0.1:'+db
  const origin='http://'+host+':'+port
  assert.equal(mock.command,'node tests/fixtures/'+fixture+'.mjs')
  assert.equal(mock.url,loopback+'/__state')
  assert.equal(app.command,'npm run dev -- --hostname 127.0.0.1 --port '+port)
  assert.equal(app.url,origin+'/login')
  assert.equal(app.env.NEXT_PUBLIC_SUPABASE_URL,loopback)
  assert.equal(app.env.NEXT_PUBLIC_APP_URL,origin)
  if(plan==='process')assert.equal(app.env.OPENAI_BASE_URL,loopback+'/openai/v1')
  else assert.ok(!app.env.OPENAI_API_KEY&&!app.env.OPENAI_BASE_URL)
  assert.ok(!app.env.RESEND_API_KEY&&!app.reuseExistingServer&&!mock.reuseExistingServer)
  return app.env
}
const settings=await Promise.all(plans.map(validate))
assert.ok(settings.every(s=>JSON.stringify(s)===JSON.stringify(settings[0])),'Separate builds required')
const {PATH,HOME,TMPDIR,USER,LANG}=process.env
const env={PATH,HOME,TMPDIR,USER,LANG,BAO_TEST_STACK:'isolated',BAO_HQ_SERVER:mode,NEXT_TELEMETRY_DISABLED:'1',
  SUPABASE_TELEMETRY_DISABLED:'1',NO_PROXY:'localhost,127.0.0.1',HTTP_PROXY:'http://127.0.0.1:9',HTTPS_PROXY:'http://127.0.0.1:9'}
if(mode==='--built')execFileSync(process.execPath,[resolve('node_modules/next/dist/bin/next'),'build'],
  {env:{...env,...settings[0]},stdio:'inherit',timeout:240000})
const tests=check?['process-stage6.spec.ts:103']:group==='--intake'?['hq-intake.spec.ts']:group==='--issuer'?['hq-issuer.spec.ts']:group==='--focused'?['hq-issuer.spec.ts','process-stage5.spec.ts',
  'process-guidance.spec.ts:194','process-workspace.spec.ts:54','process-workspace.spec.ts:162']:[]
for(const plan of plans){
  console.log('Isolated suite',plan,mode)
  execFileSync(process.execPath,[resolve('node_modules/@playwright/test/cli.js'),'test','--config','tests/hq-process.config.ts',
    '--output',join(tmpdir(),basename(root)+'-'+plan+'-results'),'--workers=1','--trace=off','--reporter=list',...tests],
    {env:{...env,BAO_HQ_PLAN:plan,BAO_HQ_INTAKE:group==='--intake'?'1':'0'},stdio:'inherit'})
}

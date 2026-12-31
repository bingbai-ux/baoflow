// Same mock and test bodies in development and local built modes. No accounts,
// project credentials, public site, deployment, remote API or mail provider.
import {execFileSync} from 'node:child_process'
import {existsSync,realpathSync} from 'node:fs'
import {join,basename,resolve} from 'node:path'
import {tmpdir} from 'node:os'
import cfg from '../playwright.process.config.ts'
import assert from 'node:assert/strict'

const [mode,group]=process.argv.slice(2)
const root=realpathSync('.')
const git=(...args)=>execFileSync('git',args,{encoding:'utf8'}).trim()
assert.ok(process.argv.length<=4&&['--built','--dev'].includes(mode)&&
  [undefined,'--issuer','--focused'].includes(group)&&process.env.BAO_TEST_STACK==='isolated','Specify isolated test mode')
assert.ok(/^bao-hq-review-[a-zA-Z0-9]{6}$/.test(basename(root))&&
  root.startsWith(realpathSync(tmpdir())+'/')&&git('branch','--show-current')===''&&
  git('log','-1','--format=%s')==='Ephemeral offline BAO review only','A disposable #15 workspace is required')
assert.equal(git('status','--porcelain','--untracked-files=no'),'')
assert.equal(git('diff','--name-only','d3c60a9815b451a95325f0e14e1181233a575f2b','HEAD','--',
  'playwright.process.config.ts','tests/e2e','tests/fixtures/supabase.mjs'),'')
assert.ok(!['.env','.env.local','.env.production','.env.production.local','.env.development','.env.development.local',
  ...(mode==='--built'?['.next']:[])].some(f=>existsSync(f)))
const [mock,app]=(cfg.default||cfg).webServer
assert.equal(mock.url,'http://127.0.0.1:55440/__state')
assert.equal(app.url,'http://127.0.0.1:3100/login')
assert.equal(app.env.NEXT_PUBLIC_SUPABASE_URL,'http://127.0.0.1:55440')
assert.equal(app.env.NEXT_PUBLIC_APP_URL,'http://127.0.0.1:3100')
assert.equal(app.env.OPENAI_BASE_URL,'http://127.0.0.1:55440/openai/v1')
assert.ok(!app.env.RESEND_API_KEY&&!app.reuseExistingServer&&!mock.reuseExistingServer)
const {PATH,HOME,TMPDIR,USER,LANG}=process.env
const env={PATH,HOME,TMPDIR,USER,LANG,BAO_TEST_STACK:'isolated',BAO_HQ_SERVER:mode,NEXT_TELEMETRY_DISABLED:'1',
  SUPABASE_TELEMETRY_DISABLED:'1',NO_PROXY:'localhost,127.0.0.1',HTTP_PROXY:'http://127.0.0.1:9',HTTPS_PROXY:'http://127.0.0.1:9'}
if(mode==='--built')execFileSync(process.execPath,[resolve('node_modules/next/dist/bin/next'),'build'],
  {env:{...env,...app.env},stdio:'inherit',timeout:240000})
const tests=group==='--issuer'?['hq-issuer.spec.ts']:group==='--focused'?['hq-issuer.spec.ts','process-stage5.spec.ts',
  'process-guidance.spec.ts:194','process-workspace.spec.ts:54','process-workspace.spec.ts:162']:[]
execFileSync(process.execPath,[resolve('node_modules/@playwright/test/cli.js'),'test','--config','tests/hq-process.config.ts',
  '--output',join(tmpdir(),basename(root)+'-process-results'),'--workers=1','--trace=off','--reporter=list',...tests],
  {env,stdio:'inherit'})

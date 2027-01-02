// Only disposable fixtures. Do not print CLI status, Docker environments or test credentials.
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { localTarget } from './local-supabase-target.cjs'
import { checkDocker, docker, sourceMigrations, startSandbox, supabase, testEnv } from './local-supabase-stack.mjs'

const args = process.argv.slice(2)
const provision = args[0] === '--isolated'
if (provision) args.shift()
const productionBuild=args.includes('--built')
if(productionBuild){
  if(!provision || ['.next','.env','.env.local','.env.production','.env.production.local'].some(p=>existsSync(p)))
    throw Error('A clean checkout and --isolated are required for the local release build')
  args.splice(args.indexOf('--built'),1)
}
const timing=args.includes('--observe-actions')
if(timing){
  if(!provision)throw Error('Action timing is restricted to isolated local tests')
  args.splice(args.indexOf('--observe-actions'),1)
}
const reviewFixture = args.includes('--review-fixture')
if (reviewFixture) {
  if (!provision) throw Error('Review fixture requires an isolated database')
  args.splice(args.indexOf('--review-fixture'),1)
}

export function inspectStack(workdir) {
  const base = join(workdir,'supabase')
  const project = readFileSync(join(base,'config.toml'),'utf8').match(/^project_id\s*=\s*"([^"]+)"/m)?.[1]
  const {url,mailpit,dbPort} = localTarget(project)
  const migrations = sourceMigrations()
  const local = readdirSync(join(base,'migrations')).filter(f=>f.endsWith('.sql')).sort()
  if (local.join() !== migrations.join()) throw Error('Unexpected migration set or seed data')
  for (const file of migrations) {
    if (!readFileSync(join('supabase/migrations',file)).equals(readFileSync(join(base,'migrations',file)))) {
      throw Error('Stale SQL in isolated environment: '+file)
    }
  }
  checkDocker()
  const services = ['kong','db','inbucket','auth','rest','storage']
  const containers = services.map(s => 'supabase_'+s+'_'+project)
  const inspected = JSON.parse(docker('inspect', ...containers))
  const bindings = {kong:['8000/tcp',new URL(url).port],db:['5432/tcp',dbPort],inbucket:['8025/tcp',new URL(mailpit).port]}
  for (const [i,c] of inspected.entries()) {
    if (c.Name !== '/'+containers[i] || !c.State.Running || c.Config.Labels['com.supabase.cli.project'] !== project ||
        realpathSync(c.Config.Labels['com.supabase.cli.workdir']) !== workdir) throw Error('Wrong test container or workdir')
    const ports = c.NetworkSettings.Ports || {}
    for (const b of Object.values(ports).flat().filter(Boolean)) {
      if (b.HostIp !== '127.0.0.1') throw Error('Test port bound beyond loopback')
    }
    const pair = bindings[services[i]]
    if (pair && (ports[pair[0]]?.length !== 1 || ports[pair[0]][0].HostPort !== pair[1])) throw Error('Wrong test port')
    if (services[i] === 'inbucket' && c.Config.Env.some(v=>/SMTP_RELAY|SMTP_FORWARD/.test(v))) throw Error('Mailpit relay not allowed')
  }
  const status = JSON.parse(supabase('status','--workdir',workdir,'-o','json'))
  if (status.API_URL !== url || (status.MAILPIT_URL ?? status.INBUCKET_URL) !== mailpit ||
      !status.SERVICE_ROLE_KEY || !status.ANON_KEY) throw Error('Refusing unexpected Supabase target')
  const sql = stmt => docker('exec',containers[1],'psql','-X','-U','postgres','-d','postgres','-At','-c',stmt)
  const versions = sql('select version from supabase_migrations.schema_migrations order by version').split('\n')
  if (versions.join() !== migrations.map(f=>f.split('_')[0]).join()) throw Error('Applied migrations do not match source')
  if (sql("select count(*) from pg_policies where schemaname='public' and policyname in ('rfq_creation_request_owner_read','document_issue_request_owner_read')") !== '2') {
    throw Error('Applied local recovery policies differ from source')
  }
  return {project,status}
}

function run(workdir) {
  const {project,status} = inspectStack(realpathSync(workdir))
  // Keep generated PDFs, error snapshots and screenshots out of the tracked artifacts folder.
  const out = mkdtempSync(join(tmpdir(),'bao-local-tests-'))
  const preload = fileURLToPath(new URL('local-mailpit-fetch.cjs',import.meta.url))
  try {
    const isolatedEnv={
      ...testEnv,BAO_TEST_PROJECT:project,LOCAL_SUPABASE_URL:status.API_URL,
      LOCAL_SUPABASE_SERVICE_KEY:status.SERVICE_ROLE_KEY,LOCAL_SUPABASE_ANON_KEY:status.ANON_KEY,
      NEXT_PUBLIC_SUPABASE_URL:status.API_URL,NEXT_PUBLIC_SUPABASE_ANON_KEY:status.ANON_KEY,
      SUPABASE_SERVICE_ROLE_KEY:status.SERVICE_ROLE_KEY,NEXT_PUBLIC_APP_URL:'http://127.0.0.1:3200',
      RESEND_API_KEY:'local-capture-only-no-provider-key',RFQ_MAIL_FROM:'Synthetic BAO <sender@example.test>',
      ...(provision?{RESEND_WEBHOOK_SECRET:randomBytes(32).toString('base64'),
        RESEND_API_BASE:'http://127.0.0.1:1/mail-fixture',MAIL_REPLY_DOMAIN:'reply.example.test'}:{}),
      ...(reviewFixture?{BAO_REVIEW_AI_APPROVED:'1',BAO_TEST_REVIEW:'fixture',
        OPENAI_BASE_URL:'http://127.0.0.1:1/fixture',OPENAI_API_KEY:'test-placeholder-in-memory'}:{}),
      NODE_OPTIONS:'--require='+JSON.stringify(preload),
      BAO_TEST_BUILT:productionBuild?'1':'0',BAO_TEST_TIMING:timing?'1':'0'
    }
    if(productionBuild){
      // compile with the same temporary credentials and loopback-only
      // provider adapters as the browser run. No environment files are read.
      const result=spawnSync(process.execPath,[resolve('node_modules/next/dist/bin/next'),'build'],
        {env:isolatedEnv,encoding:'utf8',timeout:240000})
      if(result.status!==0)throw Error('Isolated production build failed. Check type, lint and build independently.')
      console.log('PASS built local release with isolated database and synthetic providers')
    }
    const child = spawnSync(process.execPath, [
      resolve('node_modules/@playwright/test/cli.js'),'test','--config',resolve('playwright.local.config.ts'),
      '--output',join(out,'results'),...args
    ],{cwd:out,stdio:'inherit',env:isolatedEnv})
    return child.status ?? 1
  } finally {
    rmSync(out,{recursive:true,force:true})
  }
}

if (resolve(process.argv[1] || '') === fileURLToPath(import.meta.url)) {
  const sandbox = provision ? startSandbox() : null
  try {
    process.exitCode = run(sandbox?.workdir ?? 'local-supabase')
  } finally {
    sandbox?.close()
  }
}

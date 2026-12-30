// Disposable test database only. CLI output can include credentials, even on failure.
import { execFileSync, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { testEngine } from './local-supabase-target.cjs'

const { context, socket } = testEngine(process.env)
export const testEnv = { DOCKER_CONTEXT: context, NEXT_TELEMETRY_DISABLED: '1', SUPABASE_TELEMETRY_DISABLED: '1' }
for (const key of ['BAO_TEST_STACK', 'HOME', 'USER', 'PATH', 'TMPDIR', 'LANG', 'LC_ALL', 'TZ', 'SHELL']) {
  if (process.env[key]) testEnv[key] = process.env[key]
}
const offline = {
  ...testEnv, SUPABASE_DISABLE_TELEMETRY: '1', SUPABASE_CLI_TELEMETRY_DISABLED: 'true',
  HTTP_PROXY: 'http://127.0.0.1:9', HTTPS_PROXY: 'http://127.0.0.1:9', ALL_PROXY: 'http://127.0.0.1:9',
  NO_PROXY: 'localhost,127.0.0.1',
}
function capture(exe, args) {
  try {
    return execFileSync(exe, args, { env: exe === 'supabase' ? { ...offline, DOCKER_HOST: socket } : offline, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  } catch {
    throw Error(`Local ${exe} ${args[0]} failed. Check the dedicated test stack and installed tools.`)
  }
}
export const docker = (...args) => capture('docker', ['--context', context, ...args])
export const supabase = (...args) => capture('supabase', args)
export function checkDocker() {
  if (docker('context', 'inspect', context, '--format', '{{.Endpoints.docker.Host}}') !== socket) {
    throw Error('Local Docker only')
  }
}
export function sourceMigrations() {
  const files = readdirSync('supabase/migrations').filter(f => f.endsWith('.sql') &&
    !['011_seed_data.sql', '015_logistics_seed.sql'].includes(f)).sort()
  if (!files.length || files.some(f => /seed/i.test(f))) throw Error('Review migration set before starting synthetic tests')
  return files
}

// The generated TOML and the six cached image tags below belong to this CLI release.
function checkPrerequisites() {
  checkDocker()
  const ports = spawnSync('lsof', ['-nP', '-iTCP:56080-56089', '-iTCP:3200', '-sTCP:LISTEN'], { env: offline })
  if (ports.status !== 1 || ports.stderr.length || ports.stdout.length) {
    throw Error('Cannot confirm unused test ports 56080–56089 and 3200. No services were changed.')
  }
  if (supabase('--version') !== '2.117.0') throw Error('Isolated tests require Supabase CLI 2.117.0')
  for (const image of ['postgres:17.6.1.167', 'gotrue:v2.196.0', 'postgrest:v16.2', 'storage-api:v1.72.1', 'kong:2.8.1', 'mailpit:v1.30.2']) {
    docker('image', 'inspect', '--format', '{{.Id}}', 'public.ecr.aws/supabase/' + image)
  }
}
function configure(workdir, project, beforePhase1) {
  supabase('init', '--workdir', workdir, '--yes')
  const base = join(workdir, 'supabase')
  const config = join(base, 'config.toml')
  const toml = readFileSync(config, 'utf8')
    .replace(/^project_id = "[^"]+"/m, `project_id = "${project}"`)
    .replace(/^((?:shadow_)?port = )5432(\d)$/gm, (_, prefix, digit) => prefix + '5608' + digit)
    .replaceAll('127.0.0.1:3000', '127.0.0.1:3200')
    .replace(/^sign_in_sign_ups = \d+/m, 'sign_in_sign_ups = 200')
    .replace(/^(\[(?:studio|edge_runtime|analytics|db\.seed|storage\.vector|realtime)\]\n(?:#[^\n]*\n)*)enabled = true/gm, '$1enabled = false')
  for (const line of [`project_id = "${project}"`, 'port = 56081', 'port = 56082', 'port = 56084', 'sign_in_sign_ups = 200']) {
    if (!toml.split('\n').includes(line)) throw Error('Unexpected isolated Supabase configuration')
  }
  if (!/\[db\.seed\]\n(?:#[^\n]*\n)*enabled = false/.test(toml)) throw Error('Synthetic database must have seeding disabled')
  writeFileSync(config, toml)
  mkdirSync(join(base, 'migrations'), { recursive: true })
  const source = sourceMigrations()
  const gate = source.indexOf('20261230090000_phase1_specifications.sql')
  if (beforePhase1 && (gate !== 73 || !source[gate-1]?.startsWith('20261214210601_'))) {
    throw Error('Review the pre-upgrade migration boundary before rehearsing')
  }
  for (const f of beforePhase1 ? source.slice(0, gate) : source) {
    copyFileSync(join('supabase/migrations', f), join(base, 'migrations', f))
  }
}
function hasData(project) {
  return docker('ps', '-aq', '--filter', 'name=' + project) || docker('volume', 'ls', '-q', '--filter', 'name=' + project)
}

export function startSandbox({ beforePhase1 = false } = {}) {
  checkPrerequisites()
  const project = 'bao-check-' + randomBytes(6).toString('hex')
  if (hasData(project) || docker('network', 'ls', '-q', '--filter', 'name=' + project)) throw Error('Test project already exists')
  const workdir = realpathSync(mkdtempSync(join(tmpdir(), 'bao-sandbox-')))
  let networkId
  function close() {
    if (networkId) {
      const [network] = JSON.parse(docker('network', 'inspect', networkId))
      if (network.Name !== project || network.Labels['bao.synthetic'] !== project || network.Id !== networkId) {
        throw Error('Refusing to remove a network not created for this run')
      }
      if (hasData(project)) {
        const ids = docker('ps', '-aq', '--filter', 'name=' + project)
        if (ids) {
          const owners = docker('inspect', '--format', '{{index .Config.Labels "com.supabase.cli.workdir"}}', ...ids.split('\n'))
          if (owners.split('\n').some(dir => realpathSync(dir) !== workdir)) throw Error('Test directory mismatch at shutdown')
        }
        supabase('stop', '--workdir', workdir, '--project-id', project, '--no-backup', '--yes')
        if (hasData(project)) throw Error('Test containers or volumes remain for ' + project)
      }
      if (docker('network', 'ls', '-q', '--filter', 'id=' + networkId)) docker('network', 'rm', networkId)
    }
    rmSync(workdir, { recursive: true, force: true })
  }
  try {
    configure(workdir, project, beforePhase1)
    networkId = docker('network', 'create', '--driver', 'bridge', '--opt', 'com.docker.network.bridge.host_binding_ipv4=127.0.0.1',
      '--label', 'bao.synthetic=' + project, project)
    supabase('start', '--workdir', workdir, '--network-id', project, '--exclude',
      'realtime,imgproxy,postgres-meta,studio,edge-runtime,logflare,vector,supavisor', '--agent', 'no')
    const counts = docker('exec', 'supabase_db_' + project, 'psql', '-X', '-U', 'postgres', '-d', 'postgres', '-At', '-c',
      'select (select count(*) from auth.users), (select count(*) from clients), (select count(*) from factories), (select count(*) from deals)')
    if (counts !== '0|0|0|0') throw Error('Expected an empty synthetic database')
    return { workdir, close }
  } catch (error) {
    close()
    throw error
  }
}

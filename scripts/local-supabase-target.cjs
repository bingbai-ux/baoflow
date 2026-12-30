// Both modes use dedicated synthetic stacks. Never derive a URL from arbitrary input.
function localTarget(project) {
  if (project === 'baoflow-codex-20260930') {
    return { url: 'http://127.0.0.1:55321', mailpit: 'http://127.0.0.1:55324', dbPort: '55322' }
  }
  if (/^bao-check-[a-z0-9]{8,16}$/.test(project)) {
    return { url: 'http://127.0.0.1:56081', mailpit: 'http://127.0.0.1:56084', dbPort: '56082' }
  }
  throw Error('A dedicated local BAO test project is required')
}

function checkedTarget(env) {
  const target = localTarget(env.BAO_TEST_PROJECT)
  if (env.LOCAL_SUPABASE_URL !== target.url || env.NEXT_PUBLIC_SUPABASE_URL !== target.url ||
      env.RESEND_API_KEY !== 'local-capture-only-no-provider-key') {
    throw Error('Refusing non-synthetic database or mail configuration')
  }
  return target
}
// A dedicated disposable VM lets load tests run without competing with
// other local projects. Never accept a user-supplied endpoint or context.
function testEngine(env) {
  const mode = env.BAO_TEST_STACK
  if (mode !== undefined && mode !== 'isolated') throw Error('Unknown synthetic test stack')
  if (typeof env.HOME !== 'string' || !env.HOME.startsWith('/') || /[\r\n]/.test(env.HOME)) {
    throw Error('Local home directory required')
  }
  const isolated = mode === 'isolated'
  const context = isolated ? 'colima-bao-phase1' : 'colima'
  const socket = 'unix://' + env.HOME + '/.colima/' + (isolated ? 'bao-phase1' : 'default') + '/docker.sock'
  return { context, socket }
}
module.exports = { localTarget, checkedTarget, testEngine }

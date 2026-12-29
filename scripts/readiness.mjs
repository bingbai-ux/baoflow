import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {readFileSync} from 'node:fs'

const keys = 'performance database cache ui jobs integrity security scale operations recovery'.split(' ')
const required = new Set(['performance','integrity','security','recovery'])
const meaningful = s => typeof s==='string' && s.trim().length>=5 && !/^(?:todo|tbd|pending|unknown|not_tested|未検証|未確認|未実施|[-.]+)$/i.test(s.trim())
function check(report,sha) {
  assert.match(sha,/^[a-f0-9]{40}$/)
  assert.equal(report.sha,sha,'different release commit')
  for(const key of keys) {
    const item=report[key]
    if(item?.status==='N/A' && !required.has(key)) assert.ok(meaningful(item.reason),key)
    else assert.ok(item?.status==='PASS' && meaningful(item.evidence),key)
  }
}
const head=()=>execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim()
const template=sha=>({sha,...Object.fromEntries(keys.map(k=>[k,{status:'NOT_TESTED',evidence:'',reason:''}]))})
const [mode,file]=process.argv.slice(2)
if(mode==='--template') console.log(JSON.stringify(template(head()),null,2))
else if(mode==='--release' && file) {
  const sha=head()
  assert.equal(execFileSync('git',['status','--porcelain','--untracked-files=no'],{encoding:'utf8'}),'','modified tracked files')
  check(JSON.parse(readFileSync(file,'utf8')),sha)
  console.log('Evidence format OK. Manual review and release approval still required.')
} else if(mode==='--self-test') {
  const sha='1'.repeat(40), r=template(sha)
  const doc=readFileSync(new URL('../docs/Production_Readiness_Standard.md',import.meta.url),'utf8')
  for(const k of keys) {
    assert.ok(doc.includes('|'+k+'|'))
    r[k]={status:'PASS',evidence:'fixture only'}
  }
  check(r,sha)
  assert.throws(()=>check(r,'2'.repeat(40)))
  for(const k of keys) {
    for(const invalid of [undefined,{},...['FAIL','NOT_TESTED','N/A','PASS'].map(status=>({status,evidence:''}))])
      assert.throws(()=>check({...r,[k]:invalid},sha))
    const test=()=>check({...r,[k]:{status:'N/A',reason:'fixture only'}},sha)
    if(required.has(k)) assert.throws(test)
    else test()
  }
  console.log('Readiness checker self-test OK')
} else throw Error('Use --self-test, --template or --release <file>')

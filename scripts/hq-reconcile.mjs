// A Playwright reporter for the isolated #9 local suite, after browser assertions,
// before teardown. Never use this for preview or an existing database.
import {spawnSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {basename} from 'node:path'

export default class AfterPaperCup {
  passed=0
  onTestEnd(test,result) {
    if (basename(test.location.file)==='phase1-paper-cup.spec.ts' &&
        result.status==='passed' && result.retry===0) this.passed++
  }
  onEnd(result) {
    if(result.status!=='passed'||this.passed!==1) {
      console.error('HQ reconcile NOT_RUN. A single successful paper cup journey is required.')
      return {status:'failed'}
    }
    const child=spawnSync(process.execPath,['--import','tsx','tests/hq-reconcile.integration.mjs'],{
      cwd:fileURLToPath(new URL('..',import.meta.url)),env:process.env,
      stdio:['ignore','inherit','inherit'],timeout:45000,
    })
    if(child.error||child.status!==0){
      console.error('HQ reconcile failed. No approval, role or ledger updated.')
      return {status:'failed'}
    }
  }
}

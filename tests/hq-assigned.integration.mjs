import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {createRequire} from 'node:module'
import {test} from 'node:test'
import {claimAssignedDraft} from '../scripts/perf/jobs/dispatch.mjs'

assert.equal(process.env.BAO_TEST_STACK,'isolated')
const {verifyAssignedDraft}=createRequire(import.meta.url)('./growth-creative-assigned.test.ts')
const sql=file=>readFileSync(new URL('../scripts/perf/jobs/'+file+'.sql',import.meta.url),'utf8')
test('同一の制作受付を独立任命で一度だけ取得し、取消と再接続を照合',async()=>{
  await verifyAssignedDraft(sql('candidate'),sql('draft'),claimAssignedDraft)
})

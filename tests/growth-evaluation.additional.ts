// Separate from automated regression. Keep this one synthetic batch intact.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { FollowUp, Intake } from './fixtures/growth-evaluation'
import { compareAdditional } from './growth-evaluation.compare'

const protocol='1bab7166303686e5b8f5bcbec6bf5f238f1042ab'
// Counts out of 20 checks at intake, in the same factor order as Intake.
const counts=[
  [701,13,6,14,19,11],
  [702,12,8,19,8,8],
  [703,20,19,20,11,17],
  [704,15,20,null,16,1],
  [705,19,3,6,20,17],
  [706,20,12,9,4,2],
  [707,0,1,5,0,14],
  [708,17,12,9,13,8],
] as const

// Independent end-of-period observations. A date denotes a simulated win.
const outcomes=[
  [702,'2027-01-13'],
  [706,'2027-01-25'],
  [701,'2027-01-23'],
  [703,'2027-01-18'],
  [704,'lost'],
  [705,'lost'],
  [708,'lost'],
  [707,'pending'],
] as const

if(process.argv[1]===fileURLToPath(import.meta.url)){
  const hash=(s:string)=>createHash('sha256').update(s).digest('hex')
  const method=readFileSync(new URL('./growth-evaluation.compare.ts',import.meta.url),'utf8')
  assert.equal(hash(method),'4a0e681e588a3ef5b9bf904a2b13221ddc158655a08d0d0a45e880421d3de015','比較手順が異なります')
  const evidence=hash(JSON.stringify([counts,outcomes]))
  assert.equal(evidence,'ec54ded1fa69accddce67c9fb9247e74cc6ff374d33ac0c40144b309d3402d48','受付または結果の原本が異なります')
  const percentage=(count:number|null)=>count===null?null:count*5
  const intake=counts.map(([key,a,b,c,d,e]):Intake=>
    [key,percentage(a),percentage(b),percentage(c),percentage(d),percentage(e)])
  const followUp=outcomes.map(([key,decision]):FollowUp=>[key,
    decision==='lost'||decision==='pending'?decision:{wonOn:decision,bookedJpy:null,costJpy:null},null])
  console.log(JSON.stringify({protocol,evidence,intakeOn:'2027-01-04',from:'2027-01-05',through:'2027-01-31',
    zone:'Asia/Tokyo',...compareAdditional(intake,followUp)}))
}

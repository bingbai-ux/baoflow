// Explicit replay of the one GROWTH-003 exercise only. Never part of test discovery.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const digest=(bytes:Buffer|string)=>createHash('sha256').update(bytes).digest('hex')
async function run(){
  // The rule, intake, selection and synthetic observations were separately
  // versioned. A replay requires the exact same inputs and scoring code.
  for(const [file,expected] of [
    ['../tests/growth-priority.ts','d3befb9c319a2d430d907bc359f6dadf55546d95e158fa44bebefae1ead9ce04'],
    ['../tests/growth-priority.intake.ts','cefaf022cd676919c0d066acaf19d4fd5d6051332fe2a8b855a1eb1b48cdf5f8'],
    ['../tests/growth-priority.observations.ts','f35e97b01aa672afeb6792533de23f84d1da23151bc3921b4490fe2887a0c624'],
    ['../tests/fixtures/growth-evaluation.ts','79da71a898601f3f2edc46788fb83fa8518a6c1e68eb2d24900b43cabd75833b'],
    ['../src/lib/growth/lead.ts','dd15863ac92d027b9b6bb406dd2dab24f7c3a95f59d04e5c86f2bf08e8d8fecb'],
    ['../src/lib/growth/outcome.ts','5b0670b463e057819da74f731ce7a43dec772c4a679c5ebb049e95f5494dd8d7'],
    ['../tests/growth-evaluation.compare.ts','4a0e681e588a3ef5b9bf904a2b13221ddc158655a08d0d0a45e880421d3de015'],
  ])assert.equal(digest(readFileSync(new URL(file,import.meta.url))),expected,file)
  const {preparePriority,knownIntakes}=await import('./growth-priority')
  const {janIntake}=await import('./growth-priority.intake')
  const {selection,observe}=preparePriority(janIntake,knownIntakes())
  assert.equal(digest(JSON.stringify(selection)),'e50a2c8baede1bb98dd423484267dcf808116145d63432e5334613ad9de26fb7')
  // No outcomes are imported for selection.
  const {janObservations}=await import('./growth-priority.observations')
  const result=observe('2027-01-31',janObservations)
  console.log(JSON.stringify({selection,...result}))
}

if(process.argv[1]===fileURLToPath(import.meta.url)){
  assert.deepEqual(process.argv.slice(2),['--synthetic-only'])
  void run().catch(error=>{console.error(error);process.exitCode=1})
}

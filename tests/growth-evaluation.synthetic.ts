import { evaluateGrowth, type FollowUp, type Intake } from './fixtures/growth-evaluation'

// Synthetic only. Separate from automated tests. HQ records the first run
// against the pinned method and all eight cases, including incomplete ones.
const intake:readonly Intake[]=[
  [601,87,76,62,95,68],
  [602,51,64,78,75,57],
  [603,64,82,55,85,64],
  [604,92,70,44,90,82],
  [605,63,84,88,72,56],
  [606,47,78,61,60,null],
  [607,62,53,71,85,64],
  [608,78,68,77,76,72],
]

// Independently keyed end-of-month observations. Human seconds are stipulated
// active work only, never inferred from the runtime of the script.
const followUp:readonly FollowUp[]=[
  [608,{wonOn:'2027-01-05',bookedJpy:2533,costJpy:1910},85],
  [603,'lost',0],
  [606,{wonOn:'2027-01-18',bookedJpy:2533,costJpy:null},110],
  [601,'lost',194],
  [605,'pending',null],
  [607,{wonOn:'2027-01-31',bookedJpy:null,costJpy:2085},143],
  [604,{wonOn:'2027-01-23',bookedJpy:2533,costJpy:2570},209],
  [602,'lost',58],
]

console.log(JSON.stringify(evaluateGrowth(intake,followUp)))

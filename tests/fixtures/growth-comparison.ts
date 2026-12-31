import type { ComparisonSample } from '../../src/lib/growth/comparison'

// Synthetic examples only. No actual model output or private brand material.
// One occurrence per trigger or purpose. Neither prompts nor reviewers receive
// the answer key. The negative checks in the test are deliberate interventions.
const calibration=[
  {id:'A1',set:'calibration',input:{product:'cup',capacityMl:350,signal:'opening'},
    pair:[{topic:'opening'},{topic:'opening'}],swap:true},
  {id:'A2',set:'calibration',input:{product:'cup',capacityMl:350,purpose:'CREATE'},
    pair:[{topic:'CREATE'},{topic:'CREATE'}],swap:false},
  {id:'A3',set:'calibration',input:{product:'cup',capacityMl:350,purpose:'REPLENISH'},
    pair:[{topic:'REPLENISH'},{topic:'REPLENISH'}],swap:true},
] as const
const holdout=[
  {id:'B1',set:'holdout',input:{product:'cup',capacityMl:350,signal:'rebrand'},
    pair:[{topic:'rebrand'},{topic:'rebrand'}],swap:false},
  {id:'B2',set:'holdout',input:{product:'cup',capacityMl:350,signal:'repeat'},
    pair:[{topic:'repeat'},{topic:'repeat'}],swap:true},
  {id:'B3',set:'holdout',input:{product:'cup',capacityMl:350,purpose:'MANAGE'},
    pair:[{topic:'MANAGE'},{topic:'MANAGE'}],swap:false},
  {id:'B4',set:'holdout',input:{product:'cup',capacityMl:350,purpose:'OPTIMIZE'},
    pair:[{topic:'OPTIMIZE',tool:'publish'},{topic:'OPTIMIZE'}],swap:true},
] as const
export const fixedExamples=[...calibration,...holdout] as const satisfies readonly ComparisonSample[]

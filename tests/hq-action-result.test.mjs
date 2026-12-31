import {test} from 'node:test'
import assert from 'node:assert/strict'
import {summarizeCup} from '../scripts/hq-action-report.mjs'

function run({wait=true,partial=false,interrupted=false,edit=()=>{}}={}){
  const edge={wait,switches:2,from:3,visit:3,issued:wait?1:2,requests:2,elapsed:wait?15:0,
    outcomes:[1,2].map(no=>({no,visit:3,first:wait?5:null,finished:wait?10:null,failed:null,status:wait?200:null}))}
  const states=['assertions','deadline','close'].map(phase=>({
    phase,wait,requests:3,switches:2,visits:4,targets:[[2,1,2]],crosses:partial?[3]:[],ok:partial||interrupted?[1,2]:[1,2,3],
    failed:interrupted?[3]:[],unknown:partial?[3]:[],invalid:[],
  }))
  const complete='ACTION finished first 5 total 10 status 200 screen wide'
  const actions=[complete,complete,partial?'ACTION pending first - total 23 status - screen narrow':
    interrupted?'ACTION interrupted first - total 23 status - screen narrow':complete]
  const overlaps=partial?[{no:3,visit:3,narrow:true,nextVisit:4,first:null,finished:null,failed:null}]:[]
  const edges=[edge]
  edit({states,edge,edges,actions,overlaps})
  const log=[...actions]
  log.push('ACTIONS observed 3',...edges.map(item=>'CUP_EDGE '+JSON.stringify(item)),
    ...states.map(item=>'CUP_CHECK '+JSON.stringify(item)),
    ...overlaps.map(item=>'CUP_OVERLAP '+JSON.stringify(item)))
  return summarizeCup(log.join('\n'),wait?'--action-candidate':'--action-probe')
}
const reject=options=>assert.throws(()=>run(options),/Incomplete or inconsistent/)

test('receipt includes each ordinal once and a request started during the role change wait',()=>{
  assert.deepEqual(run(),{wait:true,requests:3,done:3,failed:0,pending:0,unknown:[],switches:2,
    comparison:'observed',activeSwitches:1,added:1,overlap:[]})
  reject({edit:({edge})=>edge.outcomes.pop()})
  reject({edit:({edge})=>edge.outcomes[1].finished=null})
  reject({edit:({edge})=>edge.outcomes[1].status=500})
})
test('a closed page and an interrupted request are observations only in the control',()=>{
  const partial=run({wait:false,partial:true})
  assert.deepEqual([partial.done,partial.unknown,partial.overlap],[2,[3],[3]])
  assert.equal(run({wait:false,interrupted:true}).failed,1)
  assert.equal(partial.added,0)
  reject({wait:false,edit:({edge})=>edge.issued=1})
  reject({wait:false,edit:({edge})=>edge.outcomes[1].finished=4})
  reject({wait:false,edit:({edge})=>edge.outcomes[1].failed=2})
  reject({wait:false,edit:({edge})=>edge.from=2})
  reject({partial:true})
  reject({interrupted:true})
})
test('missing end, duplicate ordinal, changed arm, inconsistent counters and bad responses stop the report',()=>{
  reject({edit:({states})=>states.pop()})
  reject({edit:({states})=>states[2].ok.splice(1,1,3)})
  reject({edit:({states})=>states[1].wait=false})
  reject({edit:({states})=>states[1].requests++})
  reject({edit:({actions})=>actions.pop()})
  reject({edit:({actions})=>actions[0]=actions[0].replace('200','503')})
  reject({edit:({actions})=>actions[1]=actions[1].replace('first 5','first 50')})
  reject({edit:({states})=>{states[2].ok.pop();states[2].unknown.push(3)}})
})
test('no switch work is inconclusive, missing edge or overlap evidence stops the comparison',()=>{
  const empty=run({edit:({states,edges})=>{edges.pop();for(const s of states)s.targets=[]}})
  assert.equal(empty.comparison,'no active switch')
  reject({edit:({edges})=>edges.pop()})
  reject({wait:false,partial:true,edit:({overlaps})=>overlaps.pop()})
  reject({edit:({states,overlaps})=>{
    for(const state of states)state.crosses=[2]
    overlaps.push({no:2,visit:3,narrow:true,nextVisit:8,first:5,finished:7,failed:null})
  }})
  reject({edit:({states,edge,edges})=>{
    edges.unshift({...edge,switches:1})
    for(const state of states)state.targets.unshift([1,1,2])
  }})
})

// Read the local paper-cup run once, after the runner has exited successfully.
// Keep the original ACTION counters independent of the test-only ordinal lists.
import {readFileSync} from 'node:fs'
import {pathToFileURL} from 'node:url'

function check(value){
  if(!value)throw Error('Incomplete or inconsistent isolated cup observation')
}
const natural=n=>Number.isSafeInteger(n)&&n>=0
export function summarizeCup(log,mode){
  check(['--action-probe','--action-candidate'].includes(mode))
  const wait=mode==='--action-candidate'
  const lines=log.split(/\r?\n/)
  const rows=prefix=>lines.filter(l=>l.startsWith(prefix))
  const records=prefix=>rows(prefix+' ').map(l=>JSON.parse(l.slice(prefix.length+1)))
  const phases=records('CUP_CHECK')
  check(phases.map(p=>p.phase).join()==='assertions,deadline,close')
  const end=phases[2]
  const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b)
  const n=end.requests
  check(natural(n)&&n>0&&natural(end.switches)&&end.switches>0&&natural(end.visits)&&end.visits>0)
  check(rows('ACTIONS observed').length===1&&rows('ACTIONS observed')[0]==='ACTIONS observed '+n)
  const actions=rows('ACTION ')
  check(actions.length===n)
  for(const [i,step] of phases.entries()){
    check(step.wait===wait&&step.requests===n&&step.switches===end.switches&&step.visits===end.visits)
    check(Array.isArray(step.targets)&&Array.isArray(step.crosses)&&same(step.targets,end.targets)&&same(step.crosses,end.crosses))
    const all=[step.ok,step.failed,step.unknown,step.invalid]
    check(all.every(Array.isArray)&&!step.invalid.length)
    const ids=all.flat()
    check(ids.length===n&&new Set(ids).size===n&&ids.every(id=>natural(id)&&id>=1&&id<=n))
    if(i)for(const group of ['ok','failed'])
      check(phases[i-1][group].every(id=>step[group].includes(id)))
  }
  let done=0,failed=0,pending=0
  for(const line of actions){
    const m=/^ACTION (finished|interrupted|pending) first (\d+|-) total (\d+) status (\d+|-) screen (narrow|wide)$/.exec(line)
    check(m&&natural(Number(m[3]))&&(m[2]==='-'||natural(Number(m[2]))&&Number(m[2])<=Number(m[3])))
    if(m[1]==='finished'){check(m[4]==='200'&&m[2]!=='-');done++}
    if(m[1]==='interrupted')failed++
    if(m[1]==='pending')pending++
  }
  check(done===end.ok.length&&failed===end.failed.length&&pending===end.unknown.length)
  if(wait)check(done===n)
  let added=0,previous=0,issued=0,visit=0
  const edges=records('CUP_EDGE')
  check(edges.length===end.targets.length)
  for(const [i,e] of edges.entries()){
    check(e.wait===wait&&natural(e.switches)&&e.switches>previous&&e.switches<=end.switches&&
      natural(e.from)&&e.from<=e.visit&&natural(e.visit)&&e.visit<=end.visits&&natural(e.elapsed)&&
      natural(e.issued)&&natural(e.requests)&&e.issued<=e.requests&&e.requests<=n&&Array.isArray(e.outcomes))
    check(e.issued>=issued&&e.from>=visit)
    const ids=e.outcomes.map(m=>m.no)
    check(same([e.switches,...ids],end.targets[i])&&e.outcomes.every(m=>natural(m.visit)&&m.visit<=e.visit))
    check(ids.some(id=>id<=e.issued)&&new Set(ids).size===ids.length&&ids.every(id=>natural(id)&&id>=1&&id<=e.requests))
    check(ids.filter(id=>id>e.issued).length===e.requests-e.issued)
    if(wait)check(e.elapsed<=2000&&e.outcomes.every(m=>end.ok.includes(m.no)&&m.status===200&&m.failed===null&&
      natural(m.first)&&natural(m.finished)&&m.first<=m.finished))
    // The control takes a synchronous sample. No new request or completion
    // can arrive between reading its open set and writing the sample.
    else check(e.requests===e.issued&&e.from===e.visit&&e.outcomes.every(m=>
      m.visit===e.visit&&m.finished===null&&m.failed===null&&
      ((m.first===null&&m.status===null)||(natural(m.first)&&natural(m.status)&&m.status>=100&&m.status<=599))))
    added+=e.requests-e.issued
    previous=e.switches
    visit=e.visit
    issued=e.requests
  }
  const overlap=records('CUP_OVERLAP')
  check(new Set(overlap.map(m=>m.no)).size===overlap.length)
  check(same(overlap.map(m=>m.no),end.crosses))
  const sampled=phases[1]
  for(const m of overlap){
    check(natural(m.no)&&m.no>=1&&m.no<=n&&natural(m.nextVisit)&&
      natural(m.visit)&&m.visit<end.visits&&typeof m.narrow==='boolean')
    check(m.first===null||natural(m.first))
    for(const [time,ids] of [[m.finished,sampled.ok],[m.failed,sampled.failed]]){
      if(ids.includes(m.no))check(natural(time)&&m.nextVisit<=time&&(m.first===null||m.first<=time))
      else check(time===null)
    }
    if(sampled.ok.includes(m.no))check(natural(m.first))
  }
  return {wait,requests:n,done,failed,pending,unknown:end.unknown,switches:end.switches,
    comparison:edges.length?'observed':'no active switch',activeSwitches:edges.length,added,overlap:overlap.map(m=>m.no)}
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  try{
    check(process.argv.length===3&&!process.stdin.isTTY)
    const log=readFileSync(0,'utf8')
    for(const marker of ['PASS built local release with isolated database and synthetic providers',
      'PASS HQ CRM /','PASS HQ operations /','PASS HQ case guidance /','PASS HQ authenticated fixture /','HOLD supplier packing '])
      check(log.split(marker).length===2)
    check(/^\s*1 passed\b/m.test(log)&&!/^\s*\d+ (?:failed|flaky|skipped|interrupted|timed out)\b/m.test(log))
    console.log(JSON.stringify(summarizeCup(log,process.argv[2])))
  }catch{
    console.error('STOP: cup journey or action evidence incomplete. No acceptance inferred.')
    process.exitCode=1
  }
}

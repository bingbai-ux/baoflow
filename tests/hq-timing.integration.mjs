// This test deliberately requires an isolated --timing-candidate snapshot.
// Synthetic counters alone may cross the process boundary, never a user ID.
import assert from 'node:assert/strict'
import {test} from 'node:test'
import {pairedIntervals} from '../scripts/measure-phase1-mixed.mjs'

const clients=[{reply:'3-2',ms:11},{reply:'1-7',ms:7},{reply:'4-1',ms:13}]
const intervals=[[12,1,10,1,8,'4-1'],[6,1,2,3,6,'3-2'],[9,3,2,4,7,'1-7']]
test('compute percentiles from matched local durations, including delayed finish events',()=>{
  assert.deepEqual(pairedIntervals(5,3,clients,intervals),{n:3,p50:1,p95:5,negative:1})
  assert.deepEqual(pairedIntervals(0,1,[{ms:5,reply:'0-2'}],[[5,2,1,2,1,'0-2']]),{n:1,p50:0,p95:0,negative:0})
})
test('refuse incomplete, duplicate, mismatched, unmeasured and cross-stage observations',()=>{
  for(const mutate of [
    c=>c.pop(),c=>c.push(c[0]),c=>{c[1]=c[0]},c=>{c[0].ms=NaN},c=>{c[1].ms=-1},
    c=>{[c[0],c[1]]=[c[1],c[0]]},
    (_,s)=>s.pop(),(_,s)=>s.push(s[2]),(_,s)=>{s[2]=s[1]},(_,s)=>{s[0][4]=5},(_,s)=>{s[0][4]=9},
    (_,s)=>{s[0][4]=6.5},(_,s)=>{s[0][3]=2},(_,s)=>{s[1][1]=Infinity},(_,s)=>{s[2]=[9]},
    (_,s)=>{s[0][5]=s[2][5]},(c,s)=>{c[0].reply=s[1][5]='not-a-counter'},
    (c,s)=>{c[2].reply=s[0][5]=c[1].reply},
  ]){
    const samples=structuredClone(clients),durations=structuredClone(intervals)
    mutate(samples,durations)
    assert.equal(pairedIntervals(5,3,samples,durations),null,String(mutate))
  }
})

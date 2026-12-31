import assert from 'node:assert/strict'
import test from 'node:test'
import { knownIntakes, preparePriority, type Lead, type Observation } from './growth-priority'

// Only the existing regression examples 101–106 go through selection.
const end='2027-01-31'
const sale={wonOn:'2027-01-05',bookedJpy:2533,costJpy:1800}
function lead(key:number,clientId=key):Lead{
  const p=key===102?60:key===103?69:key===104?90:0
  return {clientId,ownerId:1,dealId:key,intakeOn:'2027-01-04',allowed:'yes',validThrough:end,
    intake:key===101?[101,100,80,60,40,20]:key===105?[105,100,100,100,100,null]:[key,p,p,p,p,p]}
}
function observed({clientId,dealId}:Lead,result:Observation['result']='lost'):Observation{
  return {clientId,dealId,result,humanSeconds:0,expenses:[]}
}

test('既知16件は受付だけを照合し、同じ番号の値変更や回帰例の混入で選定前に停止',()=>{
  const previous=knownIntakes()
  assert.equal(previous.length,16)
  assert.deepEqual(previous[11],[704,75,100,null,80,5])
  const a=lead(101)
  assert.throws(()=>preparePriority([a],previous),/重複/)
  previous[0]=[601,0,0,0,0,0]
  assert.throws(()=>preparePriority([a],previous),/既知16件/)
  assert.throws(()=>preparePriority([{...a,intake:[101,90,80,60,70,20]}],[]),/回帰例/)
  for(const row of [{...a,result:'lost'},{...a,other:null},{...a,intake:Object.assign([...a.intake] as const,{result:0})}])
    assert.throws(()=>preparePriority([row],[]))
  assert.throws(()=>preparePriority(Object.assign([a],{humanSeconds:0}),[]))
})

test('同じ受付の担当交替は1件、法人・案件・受付値の差し替えは停止',()=>{
  const a=lead(101),b={...a,ownerId:2}
  const {selection}=preparePriority([b,a],[])
  assert.deepEqual([selection.distinctIntakes,selection.distinctDeals,selection.companies],[1,1,1])
  assert.deepEqual(selection,preparePriority([a,b],[]).selection)
  for(const change of [{clientId:102},{dealId:102},{intake:[101,90,80,60,70,20] as const}])
    assert.throws(()=>preparePriority([a,{...b,...change}],[]),/同じ受付/)
  for(const rows of [[a,{...b,ownerId:null}],[{...b,ownerId:null},a]])
    assert.deepEqual(preparePriority(rows,[]).selection.excluded,[101])
})

test('法人の複数担当・リード・案件をまとめ、代表の欠測は別の点で補わない',()=>{
  const a=lead(101),b={...lead(104,101),ownerId:2},also={...lead(103,101),dealId:101}
  const {selection,observe}=preparePriority([b,also,a,lead(105),lead(106,105)],[])
  assert.deepEqual([selection.companies,selection.distinctDeals,selection.pilot,selection.missingScores],[2,4,[101],[105]])
  assert.equal(selection.eligible[0].pilot,69)
  const out=observe(end,[observed(b,sale),observed(a,sale),observed(lead(106,105)),
    {...observed(lead(105),'missing'),humanSeconds:null,expenses:null}])
  assert.equal(out.pilot.wonCompanies,1)
  assert.equal(out.pilot.states.won,2)
  assert.equal(out.pilot.grossJpy.total,1466)
  assert.equal(out.pilot.contributionJpy.count,1)
  assert.equal(out.eligible.contributionJpy.unknown,1)
  assert.equal(out.next,'hold')
  assert.deepEqual(preparePriority([lead(106)],[]).selection.reference,[106])
})

test('受付日と期限、許可、担当を法人全体で照合し、別法人への案件転用や結果の混入を止める',()=>{
  const a=lead(101),b=lead(102,101)
  for(const change of [{ownerId:null},{validThrough:null},{validThrough:'2027-01-30'},
    ...(['unknown','declined','stopped'] as const).map(allowed=>({allowed}))]){
    assert.deepEqual(preparePriority([a,{...b,...change}],[]).selection.excluded,[101])
  }
  for(const change of [{intakeOn:'2027-01-05'},{validThrough:'2027-02-30'},{clientId:102,dealId:101}])
    assert.throws(()=>preparePriority([a,{...b,...change}],[]))
  assert.throws(()=>preparePriority([a],[a.intake]))
  const {observe}=preparePriority([a],[])
  const row=observed(a)
  assert.throws(()=>observe('2027-02-01',[row]))
  for(const bad of [[],[row,row],[{...row,clientId:102}],[{...row,dealId:102}],
    [observed(a,{...sale,wonOn:'2027-01-04'})],[observed(a,{...sale,wonOn:'2027-02-01'})]])
    assert.throws(()=>observe(end,bad))
})

test('受付だけで同じ3枠を固定し、同点は法人番号順。選定後の観測や配列の変更で補充しない',()=>{
  const a=lead(101,30),b=lead(102,20),c=lead(103,15),d=lead(104,40)
  const {selection,observe}=preparePriority([a,b,d,c],[])
  assert.deepEqual(selection.pilot,[40,15,30])
  assert.deepEqual(selection.reference,[40,15,20])
  selection.pilot.length=0
  const check=(one:Observation,two:Observation)=>observe(end,[one,two,observed(c),observed(d)])
  const win=observed(a,sale)
  assert.equal(check(win,observed(b)).next,'pilot')
  assert.equal(check(observed(a),observed(b,sale)).next,'reference')
  assert.equal(check(win,observed(b,sale)).next,'hold')
  for(const humanSeconds of [1,null])assert.equal(check({...win,humanSeconds},observed(b)).next,'hold')
  for(const state of ['pending','uncontacted','declined','stopped','cancelled','returned','missing'] as const){
    const row=observed(a,state)
    const out=check(state==='missing'?{...row,humanSeconds:null,expenses:null}:row,observed(b,sale))
    assert.equal(out.deals[0].state,state)
    assert.equal(out.pilot.states[state],1)
    assert.equal(out.pilot.states.lost,2)
    assert.deepEqual(out.pilot.ids,[40,15,30])
    assert.equal(out.pilot.contributionJpy.total,null)
    assert.equal(out.next,'hold')
  }
})

test('粗利の原価は再控除しない。確認済み0、失注費用、費用不明と人の介入を区別する',()=>{
  const a=lead(101),b=lead(102),{observe}=preparePriority([a,b],[])
  const cost={id:1,basis:'additional' as const,jpy:33}
  const win={...observed(a,sale),expenses:[{id:2,basis:'inGross' as const,jpy:100},cost]}
  const loss={...observed(b),expenses:[{...cost,id:3,jpy:10}],humanSeconds:null}
  const {pilot}=observe(end,[win,loss])
  assert.deepEqual([pilot.grossJpy.total,pilot.additionalJpy.total,pilot.contributionJpy.total],[733,43,690])
  assert.deepEqual(pilot.humanSeconds,{count:2,known:1,unknown:1,subtotal:0,total:null})
  const none=observe(end,[{...win,expenses:null},{...loss,expenses:null}]).pilot
  assert.deepEqual(none.contributionJpy,{count:2,known:0,unknown:2,subtotal:null,total:null})
  assert.deepEqual(none.additionalJpy,none.contributionJpy)
  for(const expenses of [null,[{...cost,jpy:null}]]){
    const result=observe(end,[{...win,expenses},loss]).pilot
    assert.deepEqual(result.contributionJpy,{count:2,known:1,unknown:1,subtotal:-10,total:null})
  }
  assert.throws(()=>observe(end,[win,{...loss,expenses:[cost]}]))
  assert.throws(()=>observe(end,[win,{...loss,expenses:[{...cost,id:4,basis:'inGross'}]}]))
})

import test from 'node:test'
import assert from 'node:assert/strict'
import {readSupply, supplyState, supplySummary, supplyToday} from '../src/lib/process/supply-terms'

const sample={incoterm:'FCA',named_place:'合成工場・第2引渡口',valid_until:'2028-02-29'}

test('見積有効期限は日本時間の指定日を含む。過去の引渡条件は期限後にも照会できる',()=>{
  const before=supplyToday(new Date('2028-02-29T14:59:59.999Z'))
  const after=supplyToday(new Date('2028-02-29T15:00:00.000Z'))
  assert.deepEqual([before,after],['2028-02-29','2028-03-01'])
  for(const incoterm of ['EXW','FCA']){
    const terms={...sample,incoterm}
    assert.deepEqual(readSupply(terms),terms)
    assert.equal(supplyState(terms,before),'valid')
    assert.equal(supplyState(terms,after),'expired')
    assert.match(supplySummary(terms,after),/第2引渡口.*2028-02-29.*期限切れ/)
  }
})

test('未確認と不正値を区別し、指定外条件・余分なキー・空白だけの引渡場所・実在しない日付を拒否する',()=>{
  for(const value of [undefined,null]){
    assert.equal(supplyState(value),'unconfirmed')
    assert.equal(supplySummary(value),'供給条件未確認')
  }
  const bad=[{incoterm:'FOB'},{incoterm:''},{incoterm:null},{named_place:'　\t '},{named_place:'A\nB'},
    {named_place:'a'.repeat(201)},{named_place:'<test>'},{named_place:{name:'A'}},{valid_until:false},
    {valid_until:'2027-02-29'},{valid_until:'2027-02-01T00:00:00Z'},{valid_until:'0000-01-01'},
    {valid_until:'2027-10-32'},{valid_until:'2027-2-2'},{secret:'unexpected'}]
  for(const value of [{},[],true,'FCA',...bad.map(patch=>({...sample,...patch}))]){
    assert.equal(readSupply(value),null)
    assert.equal(supplyState(value),'invalid')
  }
})

import {test} from 'node:test'
import assert from 'node:assert/strict'
import {matchesDisplayedDocument,type DocumentDraft} from '../src/lib/process/document-review'
import {agreementInput} from '../src/lib/process/contract-terms'

const current={latestId:null,amounts:{A:[120,2,240],B:[60,3,180],C:[120,2,240]},total:726}
const lines=[{id:'B',quantity:60,unit:3,net:180},{id:'C',quantity:120,unit:2,net:240},{id:'A',quantity:120,unit:2,net:240}]

test('the offer checks each quote ID and value even for equal quantities or amounts',()=>{
  const draft:DocumentDraft={kind:'offer',latestId:null,lines}
  assert.ok(matchesDisplayedDocument(draft,current))
  for(const patch of [{id:'changed'},{quantity:121},{unit:4},{net:241},{unit:null}]){
    assert.equal(matchesDisplayedDocument({...draft,lines:[{...lines[0],...patch},...lines.slice(1)]},current),false)
  }
  assert.equal(matchesDisplayedDocument(draft,{...current,latestId:'renewed'}),false)
  assert.equal(matchesDisplayedDocument({...draft,lines:lines.slice(1)},current),false)
})
test('invoice review preserves multiplicity, ignores order, and checks gross plus line values',()=>{
  const invoice:DocumentDraft={kind:'agreement',issueDate:'2027-01-01',dueDate:'2027-01-31',issuerId:'issuer',latestId:null,total:726,
    lines:lines.map(({quantity,unit,net})=>({quantity,unit,net}))}
  assert.ok(matchesDisplayedDocument(invoice,current))
  assert.equal(matchesDisplayedDocument({...invoice,total:725},current),false)
  assert.equal(matchesDisplayedDocument({...invoice,lines:[invoice.lines[0],invoice.lines[0],invoice.lines[1]]},current),false)
  assert.equal(matchesDisplayedDocument(invoice,{...current,amounts:{...current.amounts,C:[120,2,'wrong']}}),false)
  const terms=agreementInput('a','b','c',{choice:'half',freight:'  test ',schedule:' confirmed '})
  assert.ok(terms && 'p_scope' in terms && terms.p_scope==='test')
  assert.equal(agreementInput('a','b','c',{choice:'',freight:'test',schedule:'confirmed'}),null)
})
test('date receipt compares distinct quantities rather than only the sum and fails on missing rows',()=>{
  const draft:DocumentDraft={kind:'receipt',arrivedOn:'2027-02-01',quantities:[120,120,60],latestId:null}
  assert.ok(matchesDisplayedDocument(draft,current))
  assert.equal(matchesDisplayedDocument({...draft,quantities:[130,110,60]},current),false)
  for (const amounts of [{},null,[],{A:null},'unknown'])assert.equal(matchesDisplayedDocument(draft,{...current,amounts}),false)
})

// Only the opt-in #9 UI candidate has the integer-yen correction. Do not
// count a green run here as proof that the unmodified UI has it.
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {invoiceDraftTotals} from '../src/lib/process/invoice-format.ts'
import {taxOnSubtotal} from '../src/lib/contracts/operations.ts'
const line=netJpy=>({quantityUnit:'個',quantity:1,unitJpy:netJpy,netJpy})
test('display one ceiling on net yen, including large totals and two quote lines',()=>{
  for (const [net,rate,tax] of [[100000000,10,10000000],[100000000,8,8000000],[100000001,10,10000001],
    [2533,10,254],[0,0,0],[900000000,7.125,64125000]]) {
    assert.equal(taxOnSubtotal(net,rate),tax)
    if(net)assert.deepEqual(invoiceDraftTotals([line(net)],rate),{total:net+tax,subtotal:net,tax})
  }
  assert.deepEqual(invoiceDraftTotals([line(2533),line(2533)],10),{subtotal:5066,total:5573,tax:507})
  for (const amount of [1.5,Number.MAX_SAFE_INTEGER,Infinity,NaN,-1])
    assert.equal(invoiceDraftTotals([line(amount)],10),null)
})

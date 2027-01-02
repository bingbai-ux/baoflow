import type { episodes } from './finance-r3'

// One synthetic stock item per key. Days and receipt hours are offsets
// from this cutoff. Actual requests include demand the shop could not fill.
export const firstOpening='2028-02-07'
export const february:typeof episodes=[
  // Persistent change, late report, delayed start, no report.
  {id:'a1',free:141,input:{kind:'pos',past:[9,10,8,8,11,9,8]},
    requested:[9,26,28,24,27,29,26,28,25,28,25,21,17]},
  {id:'a2',free:157,input:{kind:'pos',past:[10,12,11,9,13,12,11]},
    requested:[10,12,26,29,31,28,24,23,25,26,22,17,18]},
  {id:'a3',free:174,input:{kind:'pos',past:[9,10,11,7,9,8,10]},
    requested:[11,9,9,8,10,12,28,31,29,30,26,27,24]},
  {id:'a4',free:128,input:{kind:'pos',past:[8,7,7,10,9,6,9]},
    requested:[8,10,8,23,25,21,24,27,23,21,19,20,14]},
  // Announced rise that never happens, one-day peak, lower use, wrong direction.
  {id:'b1',free:155,input:{kind:'pos',past:[10,12,9,10,10,11,8]},
    requested:[11,12,9,10,10,9,9,10,8,11,12,9,10]},
  {id:'b2',free:151,input:{kind:'pos',past:[8,10,11,9,10,9,9]},
    requested:[9,7,27,8,9,10,7,10,9,7,8,9,10]},
  {id:'b3',free:108,input:{kind:'pos',past:[14,15,16,13,14,15,15]},
    requested:[8,6,7,6,7,6,5,7,6,9,6,7,7]},
  {id:'b4',free:112,input:{kind:'pos',past:[16,12,15,16,14,15,16]},
    requested:[14,15,22,20,18,20,17,16,18,14,13,10,10]},
  // ETA moves out, ETA recovers, withdrawn permission, expired permission.
  {id:'c1',free:94,input:{kind:'pos',past:[10,10,9,11,9,11,11]},
    inbound:{units:87,confidence:'confirmed',knownEta:[4,4,6,6,8,8,8],received:9},
    requested:[9,11,19,25,28,21,24,20,18,15,12,11,13]},
  {id:'c2',free:89,input:{kind:'pos',past:[13,14,14,13,13,14,14]},
    inbound:{units:91,confidence:'confirmed',knownEta:[4,6,8,8,7,6,6],received:6},
    requested:[13,10,8,9,8,9,8,11,8,10,8,9,11]},
  {id:'c3',free:125,input:{kind:'pos',past:[10,8,9,8,10,8,8]},
    requested:[8,11,11,12,21,24,22,21,25,20,23,17,16]},
  {id:'c4',free:128,input:{kind:'pos',past:[18,17,17,18,16,17,16]},
    requested:[16,13,11,8,9,8,8,10,8,9,9,8,10]},
  // Missing POS, revoked POS, permission after receipt, no permission.
  {id:'d1',free:132,input:{kind:'pos',past:[11,8,9,10,8,9,9]},
    gates:['ok','missing','missing','ok','ok','ok','ok'],
    requested:[12,10,21,26,29,22,20,19,17,17,18,12,15]},
  {id:'d2',free:116,input:{kind:'pos',past:[9,11,12,10,9,11,10]},
    gates:['ok','ok','ok','revoked','revoked','revoked','revoked'],
    requested:[11,10,10,14,17,26,29,26,25,21,20,15,14]},
  {id:'d3',free:117,input:{kind:'pos',past:[15,17,15,14,16,17,15]},
    requested:[12,9,6,8,7,5,5,9,8,7,7,9,7]},
  {id:'d4',free:162,input:{kind:'pos',past:[9,8,7,9,10,11,10]},
    requested:[8,12,9,8,26,27,31,27,29,24,27,19,21]},
]

// Distinct receipts for permission, a one-off declaration and withdrawal.
// One item denotes one client, SKU, packing revision and location in this test.
type Envelope={item:string;hour:number;permission:string}
export type Notice=Envelope & (
  | {kind:'allow';purpose:'replenishment';until:number}
  | {kind:'withdraw'}
  | {kind:'plan';from:number;through:number;daily:number}
)
const allow=(item:string,hour=-48,until=336):Notice=>
  ({item,hour,permission:'permit-'+item,kind:'allow',purpose:'replenishment',until})
const plan=(item:string,hour:number,from:number,through:number,daily:number):Notice=>
  ({item,hour,permission:'permit-'+item,kind:'plan',from,through,daily})
export const inbox:readonly Notice[]=[
  allow('a1'),plan('a1',-3,1,9,25),
  allow('a2'),plan('a2',97,2,9,26),
  allow('a3'),plan('a3',-5,2,10,26),
  allow('b1'),plan('b1',-4,1,8,24),
  allow('b2'),plan('b2',6,2,9,22),
  allow('b3'),plan('b3',-2,0,10,7),
  allow('b4'),plan('b4',-6,1,7,8),
  allow('c1'),plan('c1',9,2,8,21),
  allow('c2'),plan('c2',-6,1,9,8),
  allow('c3'),plan('c3',-7,3,9,23),
  {item:'c3',hour:48,permission:'permit-c3',kind:'withdraw'},
  allow('c4',-48,72),plan('c4',-5,1,10,9),
  allow('d1'),plan('d1',-4,2,7,23),
  allow('d2'),plan('d2',24,3,9,24),
  allow('d3',3),plan('d3',-8,1,8,8),
  plan('d4',-5,3,10,27),
]

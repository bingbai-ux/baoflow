import type { Observation } from './growth-priority'

// Independently assigned after the selection commit d140328b2a139b7eb5ecb5c6bda401a044193d8f.
// No scores were provided. Omit deal 910 (fixed missing), sorted deal index i from 0.
// (3*i+4)%10 indexes [sale, unknown cost, unknown extra, lost, pending,
// uncontacted, declined, stopped, cancelled, returned]. All values synthetic.
export const janObservations:readonly Observation[]=[
  {"clientId":1,"dealId":901,"result":"pending","expenses":[],"humanSeconds":162},
  {"clientId":2,"dealId":902,"result":"stopped","expenses":[],"humanSeconds":80},
  {"clientId":3,"dealId":903,"result":{"wonOn":"2027-01-12","bookedJpy":2533,"costJpy":1490},"expenses":[{"id":1,"basis":"additional","jpy":180},{"id":2,"basis":"inGross","jpy":340}],"humanSeconds":340},
  {"clientId":4,"dealId":904,"result":"lost","expenses":[{"id":3,"basis":"additional","jpy":65}],"humanSeconds":210},
  {"clientId":5,"dealId":905,"result":"declined","expenses":[],"humanSeconds":60},
  {"clientId":6,"dealId":906,"result":"returned","expenses":[],"humanSeconds":274},
  {"clientId":7,"dealId":907,"result":{"wonOn":"2027-01-21","bookedJpy":2533,"costJpy":1620},"expenses":[{"id":4,"basis":"additional","jpy":null}],"humanSeconds":305},
  {"clientId":8,"dealId":908,"result":"uncontacted","expenses":[],"humanSeconds":0},
  {"clientId":9,"dealId":909,"result":"cancelled","expenses":[],"humanSeconds":145},
  {"clientId":10,"dealId":910,"result":"missing","expenses":null,"humanSeconds":null},
  {"clientId":2,"dealId":913,"result":{"wonOn":"2027-01-28","bookedJpy":2533,"costJpy":null},"expenses":[{"id":5,"basis":"additional","jpy":120}],"humanSeconds":248},
]

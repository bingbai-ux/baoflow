import {test} from 'node:test'
import assert from 'node:assert/strict'
import {completedNotes,type DeliveryNoteRow} from '../src/lib/shipping/completed-notes'

const order={id:'po',status:'ordered' as const,deal_id:'deal',quantity:100,snapshot:{quantity_unit:'個' as const,spec_revision:'v1'}}
const plan=(id:string,n:number)=>{
  const ref='JP-'+id
  return {id,deal_id:'deal',order_id:'po',client_id:'buyer',quantity:n,
    fulfillment_loads:{shipping_ref:ref},shipment_delivery_documents:{
      id:'doc-'+id,document_number:'DLV-'+id,client:'buyer',plan:id,units:'個',qty:String(n),ref,
    }}
}
const [first,next,last]=[plan('one',20),plan('two',20),plan('three',60)]
const verify=(rows:DeliveryNoteRow[])=>completedNotes('deal','buyer',[order],rows)

test('delivered order lists only the exact issued copies across all its shipments',()=>{
  const notes=verify([first,{...next,shipment_delivery_documents:[next.shipment_delivery_documents]},last])
  assert.deepEqual(notes?.map(n=>[n.id,n.reference,n.quantity]),[
    ['doc-one','JP-one',20],['doc-two','JP-two',20],['doc-three','JP-three',60],
  ])
  assert.equal(completedNotes('deal','buyer',[order,{...order,id:'missing'}],[first,next,last]),null)
  assert.equal(completedNotes('deal','buyer',[{...order,status:'cancelled'}],[first,next,last]),null)
})

test('wrong buyer, deal, unit, count, reference, missing or duplicate note cannot produce a partial shortcut',()=>{
  for(const row of [{...first,client_id:'other'},{...first,deal_id:'other'},{...first,order_id:'other'},
    {...first,fulfillment_loads:null},{...first,shipment_delivery_documents:null},
    {...first,shipment_delivery_documents:[first.shipment_delivery_documents,first.shipment_delivery_documents]},
    ...[{client:'other'},{plan:'two'},{qty:'10'},{units:'巻'},{ref:'JP-other'},{id:'doc-two'}].map(patch=>
      ({...first,shipment_delivery_documents:{...first.shipment_delivery_documents,...patch}}))])
    assert.equal(verify([row,next,last]),null)
  assert.equal(verify([first,last]),null)
  assert.equal(verify([first,first,last]),null)
  assert.equal(verify([first,next,plan('three',61)]),null)
})

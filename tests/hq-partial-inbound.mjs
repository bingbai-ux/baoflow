// Opt-in, disposable five-party review only. Install the exact reviewed
// private guards after provisioning. No business mutation uses this channel.
import {spawnSync} from 'node:child_process'
import {createHash,randomUUID} from 'node:crypto'
import {realpathSync,readFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {isDeepStrictEqual as same} from 'node:util'
import {checkedTarget} from '../scripts/local-supabase-target.cjs'
import {checkDocker,docker,testEnv} from '../scripts/local-supabase-stack.mjs'
import {partialBooking,checkWaitingCarton} from './hq-partial-booking.mjs'

function check(ok,detail){
  if(!ok)throw Error('HQ partial booking: '+detail)
}

function install(){
  const env=process.env,project=env.BAO_TEST_PROJECT
  const root=realpathSync(process.cwd()),temp=realpathSync(tmpdir())
  check(env.BAO_TEST_STACK==='isolated' && env.BAO_TEST_BUILT==='1' && env.BAO_TEST_REVIEW==='fixture' &&
    testEnv.DOCKER_CONTEXT==='colima-bao-phase1' && /^bao-check-[a-f0-9]{12}$/.test(project||'') &&
    checkedTarget(env).url==='http://127.0.0.1:56081' && env.NEXT_PUBLIC_APP_URL==='http://127.0.0.1:3200' &&
    env.NODE_OPTIONS?.includes('local-mailpit-fetch.cjs') && root.startsWith(temp+'/bao-hq-review-'),'isolated fixture')
  checkDocker()
  const container='supabase_db_'+project
  const label=key=>docker('inspect','--format','{{index .Config.Labels "com.supabase.cli.'+key+'"}}',container)
  const owner=realpathSync(label('workdir'))
  check(owner.startsWith(temp+'/bao-sandbox-') && label('project')===project &&
    docker('network','inspect',project,'--format','{{ index .Labels "bao.synthetic" }}')===project &&
    docker('port',container,'5432/tcp')==='127.0.0.1:56082','isolated project and port')
  const file=join(root,'scripts/phase1/partial-inbound.sql')
  check(realpathSync(file)===file,'verified candidate path')
  const input=readFileSync(file)
  check(createHash('sha256').update(input).digest('hex')===
    '3e4f68850b4783ca7977c8d80eb1771275744f666c819637423d61b1e78e30d7','reviewed SQL')
  const child=spawnSync('docker',['--context',testEnv.DOCKER_CONTEXT,'exec','-i',container,
    'psql','-XqAt','-v','ON_ERROR_STOP=1','-U','postgres','-d','postgres'],{
    env:testEnv,encoding:'utf8',timeout:15000,stdio:['pipe','pipe','pipe'],input})
  check(!child.error && child.status===0,'isolated install, line '+(child.stderr?.match(/line (\d+)/i)?.[1]??'unknown'))
}

const command='create_inbound_shipment_atomic'
const held={state:'held',canResend:false}
export function partialExercise(staff,colleague,actorId,afterRecord){
  install()
  let w01
  async function checkFirstCarton({dealId,orderId,company},next){
    const {receipt,requestKey,lookup}=w01
    const posted=!!next
    const expected=posted?{...receipt,status:'received',receivedQuantity:20}:receipt
    const original=async()=>{
      const {data,error}=await staff.from('inbound_shipments').select(
        'shipment_no,status,received_by,received_at,inbound_shipment_items(id,item_id,quantity_unit,expected_quantity,expected_cartons,received_quantity,received_cartons)')
        .eq('id',receipt.shipmentId).eq('source_request_key',requestKey).eq('created_by',actorId)
        .eq('deal_id',dealId).eq('purchase_order_id',orderId).eq('client_id',company).single()
      check(!error && data?.shipment_no?.startsWith('IB-P1-') && data.status===expected.status &&
        data.inbound_shipment_items.length===1 && same(await lookup(),expected),'exact dedicated W01 receipt')
      return data
    }
    const before=await original()
    const [line]=before.inbound_shipment_items
    check(line.id===receipt.lineId && line.quantity_unit==='個' && line.expected_quantity===20 &&
      line.expected_cartons===1 && line.received_quantity===expected.receivedQuantity &&
      line.received_cartons===(posted?1:null) && (posted?
        line.item_id && line.item_id===next.lines[0].item_id && next.partial.origin_line===line.id:
        line.item_id===null),'W01 carton and next source line')
    const change=posted?{received_cartons:2}:{expected_cartons:2}
    const reply=await staff.from('inbound_shipment_items').update(change)
      .eq('shipment_id',receipt.shipmentId).eq('id',line.id)
    check(!reply.data && reply.error?.message==='PARTIAL_INBOUND_IMMUTABLE' && same(await original(),before),
      posted?'W01 actual carton unchanged':'W01 planned carton unchanged')
  }
  return async (selection)=>{
    const {dealId,orderId,company,first,requestKey}=selection
    let writes=0,failure,stored=false
    // Only interrupt the response from this one authenticated sales login.
    // No replay, credential substitution or write fallback on an error.
    const db=new Proxy(staff,{get(source,prop){
      if(prop!=='rpc')return Reflect.get(source,prop,source)
      return async(name,args,...options)=>{
        if(name!==command)return source.rpc(name,args,...options)
        check(++writes===1 && args.p_shipment_no===null && args.p_input.request_key===requestKey,
          'one request, original key')
        const result=await source.rpc(name,args,...options)
        if(result.error){
          const {message,code}=result.error
          failure=/^PARTIAL_INBOUND_[A-Z_]+$/.test(message)?message:/^[0-9A-Z]{5}$/.test(code)?code:'unknown'
          return result
        }
        const {data,error}=await source.from('inbound_shipments').select('updated_at,shipped_on,eta_date')
          .eq('deal_id',dealId).eq('client_id',company).eq('purchase_order_id',orderId)
          .eq('source_request_key',requestKey).single()
        if(error || !data || data.shipped_on!==null || data.eta_date!==null)throw Error('Original plan not confirmed')
        await afterRecord(data.updated_at)
        stored=true
        if(first===null)throw Error('Withheld response after acceptance')
        return result
      }
    }})
    const prior=first===null?null:await w01.postedFirst()
    check(first===null||prior?.state==='posted'&&same(prior.first,first),'same original after a verified first receipt')
    const binding=await partialBooking({...selection,staff:db,actorId,first:prior?.first??null})
    const {input}=binding
    if(first!==null)await checkFirstCarton(selection,input)
    // Separate deliberately invalid synthetic attempts. They must leave
    // no reservation and must never reuse the buyer's or operator's key.
    const refuse=async(actor,partial,reason)=>{
      const rejected={...input,request_key:randomUUID(),partial}
      const reply=await actor.rpc(command,{p_input:rejected,p_shipment_no:null})
      check(!reply.data && reply.error?.message===reason,'rejected '+reason)
      const {count,error}=await staff.from('inbound_shipments').select('id',{count:'exact',head:true})
        .eq('source_request_key',rejected.request_key)
      check(!error && count===0,'failed validation left no header')
    }
    if(first===null)await refuse(colleague,input.partial,'PARTIAL_INBOUND_OWNER')
    const quality=input.partial.quality
    await refuse(staff,{...input.partial,quality:(quality[0]==='0'?'1':'0')+quality.slice(1)},'PARTIAL_INBOUND_CHANGED')
    const receipt=await binding.submit()
    check(stored && writes===1 && !failure && receipt.state==='read' && receipt.original==='matched' &&
      receipt.status==='in_transit' && !receipt.canResend && receipt.expectedQuantity===20 &&
      receipt.receivedQuantity===null,'exact committed request '+(failure??(stored?'readback':'submission')))
    check(same(receipt,await binding.lookup()) && writes===1,'read-only recovery')
    const wrong={...input,partial:{...input.partial,price_revision:randomUUID()}}
    const {readSubmittedInboundReceipt,readPurchaseInboundAllocation}=await import('../src/lib/finance/delivery-balance.ts')
    check(same(held,await readSubmittedInboundReceipt(staff,dealId,orderId,wrong)) &&
      same(held,await readSubmittedInboundReceipt(colleague,dealId,orderId,input)),'price and actor must match')
    if(first===null){
      w01={receipt:structuredClone(receipt),requestKey,lookup:binding.lookup,postedFirst:binding.postedFirst}
      check(same(await w01.postedFirst(),held),'no first source before warehouse receipt')
      await checkFirstCarton(selection,null)
      await checkWaitingCarton(staff,dealId,orderId)
      // A separate ordinary PO booking fits the remaining quantity but cannot mix methods with W01.
      const before=await readPurchaseInboundAllocation(staff,dealId,orderId)
      check(same(before,{state:'read',orderId,unit:'個',ordered:100,directPlanned:60,inboundBooked:20,unallocated:20}),
        'one carton booked, one still unallocated')
      const ordinary={request_key:randomUUID(),client_id:company,deal_id:dealId,purchase_order_id:orderId,lines:input.lines}
      check(ordinary.request_key!==requestKey,'distinct ordinary booking request')
      const day=new Date().toISOString().slice(0,10).replaceAll('-','')
      const reply=await staff.rpc(command,{p_input:ordinary,p_shipment_no:`IB-${day}-${randomUUID().slice(0,4).toUpperCase()}`})
      check(!reply.data && reply.error?.message==='PARTIAL_INBOUND_METHOD','ordinary booking held after W01')
      const {data,error}=await staff.from('inbound_shipments').select('id,source_request_key')
        .eq('purchase_order_id',orderId).single()
      check(!error && data?.id===receipt.shipmentId && data.source_request_key===requestKey &&
        same(await binding.lookup(),receipt) && writes===1 &&
        same(await readPurchaseInboundAllocation(staff,dealId,orderId),before),'only original W01 and unchanged totals')
    }
    console.log('PASS HQ versioned receipt /',first?'W02 posted source confirmed':'W01 response withheld',
      'one write, no retry, no dates, stale QC rejected')
    return {input,...receipt}
  }
}

// Separate fixture. Both selections must reach the real registration boundary
// before either proceeds. A stale draft held by a reader is not a DB refusal.
export async function partialCeiling({staff,actorId,dealId,company,orderId,agreementId,quoteId,afterRecord}){
  check(new URL(staff.supabaseUrl).href==='http://127.0.0.1:56081/' && typeof afterRecord==='function',
    'isolated sales fixture')
  install()
  const {readPurchaseInboundAllocation,preparePurchaseInboundInput}=await import('../src/lib/finance/delivery-balance.ts')
  const {readInboundQuality}=await import('../src/lib/product/shipment.ts')
  const {readPackingCheck}=await import('../src/lib/product/packing-check.ts')
  const plans=await staff.from('shipment_plans').select('quantity').eq('order_id',orderId)
    .eq('deal_id',dealId).eq('client_id',company)
  check(!plans.error && plans.data?.length===3 && plans.data.every(row=>row.quantity===20),'three direct plans of 20')

  async function balance(booked,evidence){
    const view=await readPurchaseInboundAllocation(staff,dealId,orderId,async(db,key)=>{
      const qc=await readInboundQuality(db,key)
      check(key.salesId===actorId && key.quoteId===quoteId && (!booked || qc.evidence===evidence),
        'unchanged sales, quote and QC evidence')
      return qc
    })
    check(view.state==='read' && view.orderId===orderId && view.unit==='個' && view.ordered===100 &&
      view.directPlanned===60 && view.inboundBooked===booked && view.unallocated===40-booked &&
      same(view.quality,{approved:92,current:true,available:32-booked}) && view.preparation,
      'assigned purchase and remaining QC quantity')
    return view
  }
  async function original(){
    const {data,error}=await staff.from('inbound_shipments').select(
      'id,deal_id,client_id,source_request_key,created_by,status,received_by,updated_at')
      .eq('purchase_order_id',orderId).single()
    check(!error && data?.deal_id===dealId && data.client_id===company && data.created_by===actorId,
      'exactly one original for this purchase')
    await afterRecord(data.updated_at)
    return data
  }
  const overLimit=reply=>reply?.data===null && reply.error?.code==='P0001' &&
    reply.error.message==='Allocation exceeds QC approved cumulative quantity'
  let release
  const ready=new Promise(resolve=>{release=resolve})
  const replies=new Map()
  let writes=0
  const db=new Proxy(staff,{get(source,prop){
    if(prop!=='rpc')return Reflect.get(source,prop,source)
    return async(name,args,...options)=>{
      if(name!==command)return source.rpc(name,args,...options)
      const key=args.p_input.request_key
      check(++writes<=2 && !replies.has(key) && args.p_shipment_no===null,'two distinct submissions only')
      replies.set(key,null)
      if(writes===2)release()
      await ready
      check(writes===2,'both selections reached registration')
      const result=await source.rpc(name,args,...options)
      if(!result.error)await original()
      replies.set(key,result)
      return result
    }
  }})
  const select=async()=>partialBooking({staff:db,actorId,dealId,company,orderId,agreementId,quoteId,
    requestKey:randomUUID(),quantity:20,view:await balance(0),first:null})
  const choices=await Promise.all([select(),select()])
  const [left,right]=choices.map(choice=>choice.input)
  check(left.request_key!==right.request_key && same({...left,request_key:right.request_key},right),
    'independent selections of the same carton')
  // Release the peer without writing if either selection stops before the gate.
  const receipts=await Promise.all(choices.map(choice=>choice.submit().finally(()=>release())))
  const winner=receipts.findIndex(receipt=>receipt.state==='read')
  check(writes===2 && winner>=0 && same(receipts[1-winner],held) &&
    overLimit(replies.get(choices[1-winner].input.request_key)),'one concurrent refusal at the QC limit')
  const accepted=choices[winner],receipt=receipts[winner],{input}=accepted
  const reply=replies.get(input.request_key),row=await original()
  check(!reply?.error && reply?.data?.success && reply.data.shipmentId===receipt.shipmentId &&
    row.id===receipt.shipmentId && row.source_request_key===input.request_key && row.status==='in_transit' &&
    receipt.original==='matched' && !receipt.canResend && receipt.expectedQuantity===20 &&
    receipt.receivedQuantity===null && same(await accepted.lookup(),receipt) && writes===2,
    'one accepted request and read-only recovery')

  const posted=await staff.rpc('receive_inbound_shipment_atomic',{p_shipment_id:receipt.shipmentId,
    p_received:[{line_id:receipt.lineId,quantity_unit:'個',received_quantity:20,received_cartons:1}]})
  check(!posted.error && posted.data?.success,'post the one accepted carton')
  const arrived=await original()
  check(arrived.id===row.id && arrived.status==='received' && arrived.received_by===actorId &&
    same(await accepted.lookup(),{...receipt,status:'received',receivedQuantity:20}) && writes===2,
    'same receipt after posting')
  const view=await balance(20,input.partial.quality)
  check(same(await preparePurchaseInboundInput(staff,dealId,orderId,view,20,readPackingCheck,readInboundQuality),
    {state:'held'}),'20 unallocated but only 12 approved')

  // Exercise the existing DB ceiling independently of the held preparation.
  const {line,...source}=view.preparation
  check(line.item_id && line.item_name===input.lines[0].item_name && line.quantity_unit==='個',
    'same received item on the second selection')
  const excess={...source,request_key:randomUUID(),lines:[{...line,expected_quantity:20,expected_cartons:1}],
    partial:{...input.partial,booked:20,origin_line:receipt.lineId}}
  check(overLimit(await staff.rpc(command,{p_input:excess,p_shipment_no:null})),'second carton rejected at the QC limit')
  check(same(await original(),arrived) && same(await balance(20,input.partial.quality),view),
    'no extra booking or changed reservation')
  console.log('PASS HQ isolated QC 92 / direct 60, concurrent 20 + 20 accepted once, received 20, remaining 12 blocked 20 twice')
}

// Separate isolated fixture. A short receipt fixes the actual units, not the
// box count or the quantity reserved on the purchase. Never submit W02 here.
export async function partialShort({staff,actorId,dealId,company,orderId,agreementId,quoteId,afterRecord,cancel=false}){
  check(new URL(staff.supabaseUrl).href==='http://127.0.0.1:56081/' && typeof afterRecord==='function',
    'isolated short receipt fixture')
  install()
  const {readPurchaseInboundAllocation,readCartonSelection}=await import('../src/lib/finance/delivery-balance.ts')
  const {readInboundQuality}=await import('../src/lib/product/shipment.ts')
  const {readPackingCheck}=await import('../src/lib/product/packing-check.ts')
  const plans=await staff.from('shipment_plans').select('quantity').eq('order_id',orderId)
    .eq('deal_id',dealId).eq('client_id',company)
  check(!plans.error && plans.data?.length===3 && plans.data.every(row=>row.quantity===20),'three direct plans of 20')
  let qualityKey
  const view=await readPurchaseInboundAllocation(staff,dealId,orderId,async(db,key)=>{
    qualityKey=key
    return readInboundQuality(db,key)
  })
  check(view.state==='read' && view.orderId===orderId && view.unit==='個' && view.ordered===100 &&
    view.directPlanned===60 && view.inboundBooked===0 && view.unallocated===40 &&
    same(view.quality,{approved:100,current:true,available:40}) && qualityKey?.salesId===actorId &&
    qualityKey.quoteId===quoteId && view.preparation?.line.item_id===null,'first carton on the assigned approved purchase')
  const requestKey=randomUUID()
  let db=staff,ordinary,race,readAt,writes=0
  if(cancel===true){
    const used=new Set([requestKey])
    ordinary=lines=>{
      const key=randomUUID()
      check(!used.has(key),'distinct ordinary request')
      used.add(key)
      const day=new Date().toISOString().slice(0,10).replaceAll('-','')
      return staff.rpc(command,{p_input:{request_key:key,client_id:company,deal_id:dealId,purchase_order_id:orderId,lines},
        p_shipment_no:`IB-${day}-${key.slice(0,4).toUpperCase()}`})
    }
    // Start both requests at the registration boundary, after the sales and QC reads.
    db=new Proxy(staff,{get(source,prop){
      // A read against the original header has an as-of cutoff no later
      // than this point. Observe time only, without request/response bodies.
      if(prop==='from' && race)return table=>{
        if(table==='inbound_shipments' && readAt===undefined)readAt=Date.now()
        return source.from(table)
      }
      if(prop!=='rpc')return Reflect.get(source,prop,source)
      return async(name,args,...options)=>{
        if(name!==command)return source.rpc(name,args,...options)
        check(++writes===1 && args.p_shipment_no===null && args.p_input.request_key===requestKey &&
          same(args.p_input,input),'one original dedicated submission')
        race=await Promise.all([source.rpc(name,args,...options),ordinary(input.lines)])
        return race[0]
      }
    }})
  }
  const booking=await partialBooking({staff:db,actorId,dealId,company,orderId,agreementId,quoteId,requestKey,
    quantity:20,view,first:null})
  const {input}=booking
  const methodHeld=reply=>reply?.data===null && reply.error?.message==='PARTIAL_INBOUND_METHOD'
  if(cancel===true){
    const empty=async()=>{
      const {error,count}=await staff.from('inbound_shipments').select('id',{count:'exact',head:true})
        .eq('purchase_order_id',orderId)
      check(!error && count===0,'no prior or rejected booking on this purchase')
    }
    await empty()
    check(methodHeld(await ordinary(input.lines)),'ordinary first carton held before W01')
    await empty()
  }
  async function original(){
    const {data,error}=await staff.from('inbound_shipments').select(
      'id,shipment_no,source_request_key,deal_id,client_id,created_by,status,received_by,received_at,updated_at,'+
      'inbound_shipment_items(id,item_id,item_name,quantity_unit,expected_quantity,expected_cartons,received_quantity,received_cartons)')
      .eq('purchase_order_id',orderId).single()
    check(!error && data?.shipment_no?.startsWith('IB-P1-') && data.source_request_key===requestKey &&
      data.deal_id===dealId && data.client_id===company && data.created_by===actorId &&
      data.inbound_shipment_items.length===1,'one dedicated W01 on this purchase')
    await afterRecord(data.updated_at)
    const [line]=data.inbound_shipment_items
    check(line.quantity_unit==='個' && line.item_name===input.lines[0].item_name &&
      line.expected_quantity===20 && line.expected_cartons===1,'planned units and carton')
    return {header:data,line}
  }
  // Resolve the first attempt by its exact receipt even if the immediate
  // result was held. Do not send a second registration or adjust a clock.
  const result=await booking.submit()
  const returned=Date.now()
  const planned=await original()
  if(cancel===true)check(writes===1 && race && !race[0].error && race[0].data?.success===true &&
    race[0].data.shipmentId===planned.header.id && methodHeld(race[1]),'only W01 accepted at registration')
  const receipt=await booking.lookup()
  check(receipt.state==='read' && receipt.original==='matched' && !receipt.canResend,'W01 original after recorded time')
  check(receipt.shipmentId===planned.header.id && receipt.lineId===planned.line.id,'W01 shipment and line')
  check(receipt.status==='in_transit' && receipt.expectedQuantity===20 && receipt.receivedQuantity===null &&
    planned.line.item_id===null && planned.line.received_cartons===null,'unposted W01')
  check(same(result,receipt)||same(result,held),'first response agrees or was explicitly held')
  console.log('PASS HQ W01 / initial',result.state,'recorded minus returned ms',
    Date.parse(planned.header.updated_at)-returned,'original read once after recorded time')
  check(typeof cancel==='boolean','explicit cancellation case')
  if(cancel){
    async function unposted(cancelled){
      const {header,line}=await original()
      const status=cancelled?'cancelled':'in_transit',booked=cancelled?0:20
      check(same(header,{...planned.header,status,updated_at:header.updated_at}) &&
        header.received_by===null && header.received_at===null && line.received_quantity===null &&
        line.received_cartons===null && line.item_id===null,'only W01, same original line and no receipt')
      const items=await staff.from('inventory_items').select('id',{count:'exact',head:true})
        .eq('deal_id',dealId).eq('client_id',company)
      const postings=await staff.from('inventory_transactions').select('id',{count:'exact',head:true}).eq('deal_id',dealId)
      check(!items.error && items.count===0 && !postings.error && postings.count===0,'no stock or ledger posting')
      const quantity=await readPurchaseInboundAllocation(staff,dealId,orderId)
      const qc=await readInboundQuality(staff,qualityKey)
      check(same(quantity,{state:'read',orderId,unit:'個',ordered:100,directPlanned:60,
        inboundBooked:booked,unallocated:40-booked}) && qc.state==='read' && qc.current && qc.approved===100 &&
        qc.reserved===60+booked && qc.available===40-booked && qc.evidence===input.partial.quality,
        'same approved edition and only active reservations')
      return {header,quantity,qc}
    }
    check(Number.isFinite(readAt),'observed first receipt lookup')
    console.log('PASS HQ W01 / recorded minus first header read ms',Date.parse(planned.header.updated_at)-readAt)
    const beforeChange=await unposted(false)
    const changed=await staff.from('inbound_shipments').update({purchase_order_id:null})
      .eq('id',receipt.shipmentId).eq('status','in_transit')
    check(!changed.data && changed.error?.message==='PARTIAL_INBOUND_ORIGINAL' &&
      same(beforeChange,await unposted(false)),'cannot disassociate a dedicated booking from its signed purchase')
    const cancelledRow=await staff.from('inbound_shipments').update({status:'cancelled'})
      .eq('id',receipt.shipmentId).eq('status','in_transit').select('id').single()
    check(!cancelledRow.error && cancelledRow.data?.id===receipt.shipmentId,'cancel only the original unposted W01')
    const cancelled=await unposted(true)
    check(methodHeld(await ordinary(input.lines)) && same(await unposted(true),cancelled),
      'ordinary method still held after cancellation, original and reservations unchanged')
    check(same(await booking.lookup(),held) && same(await booking.postedFirst(),held),
      'cancelled receipt cannot be reused or handed off')
    const next=await readCartonSelection(staff,dealId,orderId,readPackingCheck,readInboundQuality)
    check(writes===1 && same(next,{state:'held'}) && same(await unposted(true),cancelled),'no replacement or next carton')
    console.log('PASS HQ isolated cancellation / ordinary held before, alongside and after W01, only direct 60 reserved, no stock, W02 held')
    return
  }
  const posted=await staff.rpc('receive_inbound_shipment_atomic',{p_shipment_id:receipt.shipmentId,
    p_received:[{line_id:receipt.lineId,quantity_unit:'個',received_quantity:19,received_cartons:null}]})
  check(!posted.error && posted.data?.success,'post 19 units without carton evidence')
  async function recorded(){
    const {header,line}=await original()
    check(header.id===receipt.shipmentId && header.status==='received' && header.received_by===actorId &&
      line.id===receipt.lineId && line.item_id && line.received_quantity===19 && line.received_cartons===null &&
      same(await booking.lookup(),{...receipt,status:'received',receivedQuantity:19}),'original W01, short by one unit')
    const stock=await staff.from('inventory_items').select('id,item_name,unit,quantity_on_hand,cartons_verified,updated_at')
      .eq('id',line.item_id).eq('deal_id',dealId).eq('client_id',company).single()
    const movement=await staff.from('inventory_transactions').select(
      'id,tx_type,deal_id,created_by,created_at,quantity_unit,quantity_delta,cartons_delta').eq('item_id',line.item_id).single()
    const item=stock.data,entry=movement.data
    check(!stock.error && item?.item_name===line.item_name && item.unit==='個' && item.quantity_on_hand===19 &&
      item.cartons_verified===false && !movement.error && entry?.tx_type==='inbound' && entry.deal_id===dealId &&
      entry.created_by===header.received_by && entry.created_at===header.received_at && entry.quantity_unit==='個' &&
      entry.quantity_delta===19 && entry.cartons_delta===null,'one 19-unit posting, actual cartons unknown')
    const quantity=await readPurchaseInboundAllocation(staff,dealId,orderId)
    const qc=await readInboundQuality(staff,qualityKey)
    check(same(quantity,{state:'read',orderId,unit:'個',ordered:100,directPlanned:60,inboundBooked:20,unallocated:20}) &&
      qc.state==='read' && qc.current && qc.approved===100 && qc.reserved===80 && qc.available===20 &&
      qc.evidence===input.partial.quality,'unchanged QC edition and 20 units still unallocated')
    return {header,item,entry,quantity,qc}
  }
  const before=await recorded()
  const next=await readCartonSelection(staff,dealId,orderId,readPackingCheck,readInboundQuality)
  check(same(next,{state:'held'}) && same(await booking.postedFirst(),held) &&
    same(await recorded(),before),'W02 held without changing W01 or inventory')
  console.log('PASS HQ isolated short receipt / QC 100, direct 60, W01 planned 20, posted 19, cartons unknown, W02 held')
}

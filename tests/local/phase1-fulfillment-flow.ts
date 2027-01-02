import { createHash, randomUUID as uuid } from 'node:crypto'
import { expect, test, type Page } from '@playwright/test'
import { createClient, type Session, type SupabaseClient } from '@supabase/supabase-js'
import { checkedTarget } from '../../scripts/local-supabase-target.cjs'
import { localRole } from './local-session'
import { shipmentTimestamp } from './production-dates'
import { segments, type DeliveryPlan, type Queue, type Segment, type StaffOrder } from '../../src/lib/fulfillment/model'

type Inputs = {
  orderId: string; page: Page; admin: SupabaseClient
  staff: SupabaseClient; client: SupabaseClient; factory: SupabaseClient
}
type Data = Record<string,unknown>
async function checked<T>(request:PromiseLike<{data:T;error:{message:string}|null}>) {
  const {data,error}=await request
  if (error) throw Error(error.message)
  return data
}

// Synthetic evidence is generated in the isolated browser, never from the camera
// or user files. A distinct hash is required for the extra packing-label image.
async function media(page:Page) {
  return page.evaluate(async()=>{
    const canvas=document.createElement('canvas')
    canvas.width=64
    canvas.height=64
    const c=canvas.getContext('2d')!
    const images=[0,1,2].map(i=>{
      c.fillStyle='#D7EFFF'
      c.fillRect(0,0,64,64)
      c.fillStyle='#351E28'
      c.fillRect(4+i*8,8+i,24,32)
      return canvas.toDataURL('image/png').split(',')[1]
    })
    if (!MediaRecorder.isTypeSupported('video/mp4')) throw Error('Local Chrome MP4 recorder required')
    const stream=canvas.captureStream(6)
    try {
      const recorder=new MediaRecorder(stream,{mimeType:'video/mp4'})
      const chunks:Blob[]=[]
      recorder.ondataavailable=e=>{ if (e.data.size) chunks.push(e.data) }
      const done=new Promise<void>((resolve,reject)=>{
        recorder.onstop=()=>resolve()
        recorder.onerror=()=>reject(Error('Could not generate synthetic video'))
      })
      recorder.start()
      c.fillRect(1,1,8,8)
      await new Promise(resolve=>setTimeout(resolve,400))
      recorder.stop()
      await done
      return {images,video:Array.from(new Uint8Array(await new Blob(chunks).arrayBuffer()))}
    } finally { stream.getTracks().forEach(track=>track.stop()) }
  })
}

/** Integrate only with the synthetic 100-cup, single-PO journey on the disposable
 * local stack. Manufacturing and financial prerequisites must already be real
 * records on that isolated stack. No fallback to production or mock approvals. */
export async function runFulfillmentFlow({orderId,page,admin,staff,client,factory}: Inputs) {
  const {url,mailpit}=checkedTarget(process.env)
  if (!/^bao-check-[a-f0-9]{12}$/.test(process.env.BAO_TEST_PROJECT||'') ||
      !process.env.NODE_OPTIONS?.includes('local-mailpit-fetch.cjs') || process.env.NEXT_PUBLIC_APP_URL!=='http://127.0.0.1:3200') {
    throw Error('Only the disposable runner and loopback mail capture are allowed')
  }
  for (const db of [admin,staff,client,factory]) {
    if ((db as unknown as {supabaseUrl:string}).supabaseUrl.replace(/\/$/,'')!==url) throw Error('Unexpected test database')
  }
  const sessions=new Map<string,Session>()
  for (const [name,db] of Object.entries({staff,client,factory})) {
    const {data,error}=await db.auth.getSession()
    if (error || !data.session || !data.session.user.email?.endsWith('@example.test')) throw Error('Synthetic authenticated account required')
    sessions.set(name,data.session)
  }
  const role=localRole(page,sessions)
  await role('staff')
  const context=async (db:SupabaseClient)=>{
    const result:Queue=await checked(db.rpc('fulfillment_context_v1',{p_order_id:orderId}))
    if (!result.order || result.order.id!==orderId) throw Error('Missing scoped shipment order')
    return result.order
  }
  const current=async()=>await context(staff) as StaffOrder
  const initial=await current()
  expect(initial).toMatchObject({quantity:100,unit:'個',deal_status:'in_production',inspection_required:true,production:true,plans:[],lots:[]})
  const deal=initial.deal_id
  const company=await checked(staff.from('deals').select('client_id').eq('id',deal).single())
  if (!company?.client_id) throw Error('Synthetic deal has no client')
  const customer=await checked(staff.from('clients').select('email').eq('id',company.client_id).single())
  if (!customer?.email || !/^[^@\s,;<>]+@example\.test$/.test(customer.email)) throw Error('Synthetic recipient required')
  const execute=(db:SupabaseClient,op:string,input:Data,key:string=uuid())=>db.rpc('fulfillment_command_v1',{
    p_request_id:key,p_order_id:orderId,p_operation:op,p_input:{
      confirmed:true,evidence:'Synthetic verified custody record',unit:initial.unit,
      ...(db===staff?{spec_revision:initial.spec_revision}:{}),...input,
    },
  })
  const staffPath=(plan?:string)=>`/deals/${deal}/shipping?order=${orderId}${plan?'&plan='+plan:''}`
  const panel=page.getByRole('region',{name:'製造ロット・出荷・検収',exact:true})
  const proof=await media(page)
  const qc=(db:SupabaseClient,op:string,input:Data,key:string=uuid())=>db.rpc('factory_qc_command',{
    p_request_id:key,p_order_id:orderId,p_operation:op,p_input:input,
  })
  const upload=async (kind:string,bytes:Buffer)=>{
    const aid=uuid(),movie=kind==='video'
    const path=`${orderId}/${aid}.${movie?'mp4':'png'}`
    const sha256=createHash('sha256').update(bytes).digest('hex')
    await checked(factory.storage.from('factory-qc').upload(path,bytes,{
      contentType:movie?'video/mp4':'image/png',cacheControl:'0',upsert:false,metadata:{sha256},
    }))
    await checked(qc(factory,'register_asset',{kind,object_path:path,sha256},aid))
    const viewed=await page.context().request.get('/api/factory-qc-assets/'+aid)
    expect(viewed.status()).toBe(200)
    expect((await viewed.body()).equals(bytes)).toBe(true)
    const denied=await client.storage.from('factory-qc').download(path)
    if (!denied.error) throw Error('Customer could access a private QC file')
    return aid
  }
  const overall=await upload('overall_photo',Buffer.from(proof.images[0],'base64'))
  const packed=await upload('packing_photo',Buffer.from(proof.images[1],'base64'))
  const video=await upload('video',Buffer.from(proof.video))
  const task=async()=> (await checked(factory.rpc('phase1_factory_work',{p_ids:[orderId]})))[orderId].step
  const qcInfo=await checked(factory.rpc('factory_qc_context',{p_order_id:orderId}))
  const submission=await checked(qc(factory,'submit_qc',{
    asset_ids:[overall,packed,video],quantity:100,completed_on:qcInfo.today,note:'Synthetic production',completion_confirmed:true,
  }))
  expect(await task()).toBe('review')
  const lot={submission_id:submission.submission_id,lot_code:'SYNTH-'+uuid(),quantity:100,expected_allocated:0}
  expect((await execute(staff,'lot',lot)).error).not.toBeNull()
  const review={submission_id:submission.submission_id,decision:'approved',note:'Synthetic QC approved',evidence_checked:true}
  expect((await qc(factory,'review_qc',review)).error).not.toBeNull()
  await checked(qc(staff,'review_qc',review))
  expect(await task()).toBe('label')
  const label=await upload('packing_photo',Buffer.from(proof.images[2],'base64'))
  expect(await task()).toBe('allocate')
  expect((await current()).qc_current).toBe(true)
  const lotId=uuid()
  await checked(execute(staff,'lot',lot,lotId))

  const operators={} as Record<Segment,SupabaseClient>
  const legs={} as Record<Segment,Data>
  const jstDay=(add=0)=>new Date(Date.now()+(add*24+9)*3600000).toISOString().slice(0,10)
  for (const part of segments) {
    const partner=uuid()
    await checked(admin.from('logistics_partners').insert({
      id:partner,partner_kind:'shipping',company_name:'Synthetic '+part+' '+partner.slice(0,6),is_active:true,
    }))
    const email=`shipment-${part}-${uuid()}@example.test`,password=uuid()+uuid()
    const created=await admin.auth.admin.createUser({email,password,email_confirm:true})
    if (created.error || !created.data.user) throw Error('Could not create isolated carrier')
    const actor=created.data.user.id
    await checked(admin.from('profiles').update({role:'logistics',logistics_partner_id:partner,display_name:'Synthetic '+part}).eq('id',actor))
    const carrier=createClient(url,process.env.LOCAL_SUPABASE_ANON_KEY!,{auth:{persistSession:false,autoRefreshToken:false}})
    const auth=await carrier.auth.signInWithPassword({email,password})
    if (!auth.data.session) throw Error('No synthetic carrier session')
    sessions.set(part,auth.data.session)
    operators[part]=carrier
    legs[part]={actor_id:actor,partner_id:partner,due_on:jstDay(3),expires_at:jstDay(7)+'T23:59:59+09:00'}
  }

  const foodId=uuid()
  const release=(quantity:number,remaining:number)=>({
    expected_revision:0,submission_id:submission.submission_id,label_id:label,food_id:foodId,lot_id:lotId,
    method:'sea',pickup_on:jstDay(),cartons:2,shipping_ref:'SYN-'+uuid(),quantity,expected_remaining:remaining,
    china_address:'Synthetic export depot',destination_address:'Synthetic domestic destination',
    recipient:'Synthetic domestic recipient',phone:'000-0000',instruction_ref:'Synthetic instructions v1',legs,
  })
  expect((await execute(staff,'release',release(20,100))).error).not.toBeNull()
  await checked(execute(staff,'food',{
    expected_revision:0,approved:true,inspection_required:true,filing_required:true,certificate:'Synthetic food cert 1',
    manufacturer:'Synthetic manufacturer',material_scope:'Cup and coating',examiner:'Synthetic examiner',
  },foodId))
  expect((await execute(staff,'release',{...release(20,100),label_id:packed})).error).not.toBeNull()
  const first=release(20,100),key=uuid()
  const raced=await Promise.all([execute(staff,'release',first,key),execute(staff,'release',first,key)])
  if (raced.some(x=>x.error)) throw Error('Idempotent release failed')
  expect(raced[0].data).toEqual(raced[1].data)
  const competing=await Promise.all([execute(staff,'release',release(20,80)),execute(staff,'release',release(20,80))])
  expect(competing.filter(r=>!r.error)).toHaveLength(1)
  await checked(execute(staff,'release',release(60,60)))
  const planned=(await current()).plans
  expect(planned.map(p=>p.quantity)).toEqual([20,20,60])
  expect(await checked(staff.from('deal_shipments').select('deal_id').eq('deal_id',deal))).toEqual([])
  expect(JSON.stringify(await context(client))).not.toMatch(/Synthetic manufacturer|Synthetic export depot|unit_price_usd|Internal-PO/)
  expect(JSON.stringify(await context(factory))).not.toContain('Synthetic domestic recipient')
  expect(JSON.stringify(await context(operators.export))).not.toMatch(/Synthetic domestic destination|Synthetic manufacturer/)
  expect(JSON.stringify(await context(operators.domestic))).not.toMatch(/Synthetic export depot|Synthetic manufacturer/)
  expect(JSON.stringify(await context(operators.import))).toContain('Synthetic manufacturer')
  await role('client')
  expect((await page.context().request.get('/api/factory-qc-assets/'+label)).status()).not.toBe(200)


  const planIds=planned.map(p=>p.id)
  const created=await checked(staff.from('shipment_plans').select('id,created_at').eq('order_id',orderId).order('created_at',{ascending:false}))
  if (!created?.length) throw Error('Shipment plan timestamp not found')
  const stamp=await shipmentTimestamp(page,created[0].created_at)
  const occurred_at=await page.evaluate(local=>new Date(local).toISOString(),stamp)
  const legId=(plan:DeliveryPlan,part:Segment)=>{
    const leg=plan.legs.find(l=>l.segment===part)
    if (!leg) throw Error('Missing assigned leg')
    return leg.id
  }
  const event=(plan:DeliveryPlan,part:Segment,kind:string)=>execute(operators[part],'report',{
    plan_id:plan.id,leg_id:legId(plan,part),kind,occurred_at,source:'Synthetic logistics proof',reference:'REF-'+uuid(),
  })
  expect((await execute(staff,'advance_shipped',{plan_id:planIds[0]})).error).not.toBeNull()
  await role('factory')
  expect(await task()).toBe('dispatch')
  const factoryView=page.getByRole('region',{name:'出货与交接',exact:true})
  await page.goto(`/factory/orders/${orderId}/shipping?plan=${planIds[1]}`)
  await expect(factoryView.getByLabel('选择批次')).toHaveValue(planIds[1])
  await expect(factoryView).not.toContainText('Synthetic domestic recipient')
  await page.goto(`/factory/orders/${orderId}`)
  await expect(factoryView).toContainText(planned[0].shipping_ref)
  await factoryView.getByLabel('实际发货时间（设备当地时间）').fill(stamp)
  await factoryView.getByLabel('运单号').fill('SYN-'+uuid())
  await factoryView.getByLabel('信息来源或凭证名称').fill('Synthetic factory release')
  await factoryView.getByLabel('核对内容、凭证编号').fill('Synthetic factory handover')
  await factoryView.getByRole('checkbox',{name:/我已核对/}).check()
  await factoryView.getByRole('button',{name:'提交发货记录'}).click()
  await expect(factoryView.getByText('已保存。')).toBeVisible()
  for (const p of planned.slice(1)) await checked(execute(factory,'report',{
    plan_id:p.id,kind:'factory_dispatched',clearance_id:p.clearance_id,occurred_at,source:'Synthetic dispatch',reference:'CN-'+uuid(),
  }))
  expect(await task()).toBe('tracking')
  await checked(execute(staff,'advance_shipped',{plan_id:planIds[0]}))
  expect((await current()).deal_status).toBe('shipped')
  await role('export')
  await page.goto('/logistics/shipments')
  const listLinks=(root:'logistics'|'portal')=>page.locator(`a.partner-order[href^="/${root}/shipments/${orderId}?plan="]`)
  await expect(listLinks('logistics')).toHaveCount(3)
  await listLinks('logistics').filter({hasText:planned[1].shipping_ref}).click()
  const logisticsView=page.getByRole('region',{name:'担当便の進み方',exact:true})
  await expect(logisticsView.getByLabel('便を選択')).toHaveValue(planIds[1])
  await expect(logisticsView.getByRole('button',{name:'中国物流拠点で受領を記録'})).toBeVisible()
  await expect(logisticsView).not.toContainText('Synthetic domestic recipient')
  await page.goto(`/logistics/shipments/${orderId}?plan=${uuid()}`)
  await expect(page.getByText('この配送を確認できません。',{exact:false})).toBeVisible()
  await expect(logisticsView).toHaveCount(0)
  const documents:string[]=[]
  for (const [index,p] of planned.entries()) {
    const pid=p.id
    expect((await event(p,'international','china_received')).error).not.toBeNull()
    expect((await event(p,'import','import_permit')).error).not.toBeNull()
    await checked(event(p,'import','food_filed'))
    await checked(event(p,'export','china_received'))
    expect((await event(p,'international','international_departed')).error).not.toBeNull()
    await checked(event(p,'export','export_cleared'))
    await checked(event(p,'international','international_departed'))
    await checked(event(p,'international','japan_arrived'))
    expect((await event(p,'import','import_permit')).error).not.toBeNull()
    await checked(event(p,'import','food_cleared'))
    expect((await event(p,'domestic','out_for_delivery')).error).not.toBeNull()
    await checked(event(p,'import','import_permit'))
    await checked(event(p,'domestic','out_for_delivery'))
    const received_on=await page.evaluate(iso=>new Date(iso).toLocaleDateString('sv-SE',{timeZone:'Asia/Tokyo'}),occurred_at)
    const receipt={plan_id:pid,received_on,accepted:p.quantity,defective:0,expected_accepted:0,expected_defective:0}
    expect((await execute(client,'inspect',receipt)).error).not.toBeNull()
    await checked(event(p,'domestic','carrier_delivered'))
    expect((await execute(staff,'document',{plan_id:pid})).error).not.toBeNull()
    if (index===0) {
      await role('client')
      await page.goto('/portal/shipments')
      await expect(listLinks('portal')).toHaveCount(3)
      const here='/portal/shipments/'+orderId+'?plan='+pid
      await expect(listLinks('portal').filter({hasText:p.shipping_ref})).toHaveAttribute('href',here)
      await page.goto('/portal')
      const next=page.getByRole('link',{name:/受領した数量を記録/})
      await expect(next).toHaveAttribute('href',here)
      await expect(page.getByRole('list',{name:'案件の進捗'})).toContainText(p.shipping_ref)
      await expect(page.getByText('ほかの商品・便 2件',{exact:true})).toBeVisible()
      await page.screenshot({path:test.info().outputPath('customer-plan.png'),caret:'initial',animations:'disabled'})
      await next.press('Enter')
      await expect(page).toHaveURL(new RegExp(`/portal/shipments/${orderId}\\?plan=${pid}$`))
      await expect(page.getByText('校正版と回答履歴',{exact:true})).toBeVisible()
      const customerView=page.getByRole('region',{name:'お届けと検収'})
      await expect(customerView).toContainText('今回確認した分だけ')
      await customerView.getByLabel('実際の受領日').fill(received_on)
      await customerView.getByLabel('良品（個）').fill('9')
      await customerView.getByLabel('不良（個）').fill('1')
      await customerView.getByLabel('確認した内容・不良の詳細').fill('Synthetic damaged cup')
      await customerView.getByRole('checkbox',{name:/今回の受領日/}).check()
      await customerView.getByRole('button',{name:'確認した数量を記録'}).click()
      await expect(customerView).toContainText('不良保留中 1個')
      const held=(await context(client)).plans.find(item=>item.id===pid)?.open?.[0]
      if (!held) throw Error('Missing customer hold')
      await page.goto('/portal')
      await expect(page.getByRole('link',{name:/不良品の対応を確認/})).toHaveAttribute('href',here)
      await expect(page.getByText(/不良 1個 は対応中/)).toBeVisible()
      await expect(next).toHaveCount(0)
      await checked(execute(client,'inspect',{...receipt,accepted:10,expected_accepted:9,expected_defective:1}))
      expect((await execute(staff,'document',{plan_id:pid})).error).not.toBeNull()
      await checked(execute(client,'inspect',{...receipt,accepted:1,expected_accepted:19,expected_defective:1,resolves:held.id}))
    } else await checked(execute(client,'inspect',receipt))
    expect((await execute(client,'inspect',receipt)).error).not.toBeNull()
    await role('staff')
    await page.goto(staffPath(pid))
    const plansTab=panel.getByRole('button',{name:/配送・検収/})
    await expect(plansTab).toBeVisible()
    if (await plansTab.getAttribute('aria-pressed')!=='true') await plansTab.click()
    await panel.getByRole('combobox',{name:'便を選択'}).selectOption(pid)
    await panel.getByRole('checkbox',{name:/顧客が全数を検収/}).check()
    await panel.getByRole('button',{name:'この便の納品書を発行'}).click()
    const pdfLink=panel.getByRole('link',{name:/納品書 DLV-/})
    await expect(pdfLink).toBeVisible()
    const doc=await checked(staff.from('shipment_delivery_documents').select('id,snapshot').eq('plan_id',pid).single())
    if (!doc?.id || !doc.snapshot) throw Error('Delivery snapshot not found')
    documents.push(doc.id)
    expect(doc.snapshot).toMatchObject({quantity:p.quantity,quantity_unit:'個',shipping_ref:p.shipping_ref,recipient:'Synthetic domestic recipient'})
    expect(JSON.stringify(doc.snapshot)).not.toMatch(/unit_price_usd|bank_name|supplier|factory_id|Synthetic export depot/)
    const pdf=await page.context().request.get(`/api/delivery-notes/${doc.id}/pdf`)
    expect(pdf.status()).toBe(200)
    const pdfBytes=await pdf.body()
    expect(pdfBytes.subarray(0,4).toString()).toBe('%PDF')
    expect((await execute(staff,'advance_delivered',{plan_id:pid})).error).not.toBeNull()
    await panel.getByRole('button',{name:'納品書の送付先と内容を確認'}).click()
    await expect(panel).toContainText(customer.email)
    await expect(panel).not.toContainText('undefined')
    // The single existing send path is captured by local-mailpit-fetch.cjs.
    await panel.getByRole('checkbox',{name:'宛先と納品書を確認しました'}).check()
    await panel.getByRole('button',{name:'この宛先に納品書を送る'}).click()
    await expect(panel).toContainText('送付受付済みです。')
    const sent=await checked(staff.from('shipment_mail_receipts').select('provider_id,status').eq('event_key',pid+':delivery').single())
    if (!sent?.provider_id) throw Error('No local Mailpit delivery acknowledgement')
    expect(sent.status).toBe('accepted')
    const message=`${mailpit}/api/v1/message/${encodeURIComponent(sent.provider_id)}`
    const capture=await (await fetch(message,{redirect:'error'})).json()
    expect(capture.To.map((recipient:{Address:string})=>recipient.Address)).toEqual([customer.email])
    expect(doc.snapshot.customer_name?.trim()).toBeTruthy()
    expect(capture.Text).toContain(`${doc.snapshot.customer_name} 御中`)
    expect(capture.Text).toContain(`${p.quantity}個`)
    expect(capture.Text).toContain(`/portal/shipments/${orderId}?plan=${pid}`)
    const bytes=await (await fetch(`${message}/part/${encodeURIComponent(capture.Attachments[0].PartID)}`,{redirect:'error'})).arrayBuffer()
    expect(Buffer.from(bytes).equals(pdfBytes)).toBe(true)
  }
  await panel.getByRole('checkbox',{name:/他の発注も含む全便の検収/}).check()
  await panel.getByRole('button',{name:'全便の検収を案件に反映'}).click()
  await expect.poll(async()=>(await current()).deal_status).toBe('delivered')
  const accepted=await checked(staff.from('shipment_customer_receipts').select('quantity').in('plan_id',planIds))
  if (!accepted?.length) throw Error('No customer receipts found')
  expect(accepted.reduce((sum,row)=>sum+row.quantity,0)).toBe(100)
  expect(await checked(staff.from('deal_receipts').select('deal_id').eq('deal_id',deal))).toEqual([])
  expect(await checked(staff.from('deal_shipments').select('deal_id').eq('deal_id',deal))).toEqual([])
  return {planIds,documents}
}

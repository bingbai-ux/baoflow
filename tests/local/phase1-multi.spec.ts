import { expect, test } from '@playwright/test'
import { createClient, type Session } from '@supabase/supabase-js'
import { randomUUID as uuid } from 'node:crypto'
import { checkedTarget } from '../../scripts/local-supabase-target.cjs'
import { selectedOfferGross, type OfferSnapshot } from '../../src/lib/process/offer-format'
import type { PackageSpec, QuantityUnit } from '../../src/lib/process/package-spec'
import { localRole } from './local-session'

// 専用の隔離環境のみ。メール送信・外部通知処理は呼ばない。
const { url } = checkedTarget(process.env)
const auth = { persistSession:false, autoRefreshToken:false }
const admin = createClient(url, process.env.LOCAL_SUPABASE_SERVICE_KEY!, { auth })
const customerLink = () => createClient(url, process.env.LOCAL_SUPABASE_ANON_KEY!, { auth })
type DB = ReturnType<typeof customerLink>
type Choice = { product_id:string; variant_id:string; quantities:number[] }
type Variant = Choice & { spec_revision:string; quantity_unit:QuantityUnit; variant_label:string }
type Invitation = { invitationId:string; factoryId:string; formToken:string }
type Rfq = { rfqId:string; invitations:Invitation[] }
type Quote = {
  id:string; factory_id:string; variant_id:string; quantity:number; quantity_unit:string; spec_revision:string
  factory_unit_price_usd:number; moq:number; total_cost_usd:number|null; unit_cost_usd:number|null; exchange_rate:number|null
  cost_ratio:number|null; selling_price_jpy:number|null; total_billing_jpy:number|null; total_billing_tax_jpy:number|null
  factory_response:{line:Record<string,unknown>}; status:string; price_revision:string
}

async function checked<T>(result:PromiseLike<{data:T; error:{message:string}|null}>) {
  const {data,error}=await result
  if (error) throw Error(error.message)
  return data
}
async function required<T>(result:PromiseLike<{data:T; error:{message:string}|null}>) {
  const data=await checked(result)
  if (data==null) throw Error('確認に必要なデータを取得できません')
  return data
}
async function rejected(result:PromiseLike<{error:{message:string}|null}>, reason:RegExp) {
  const {error}=await result
  expect(error?.message).toMatch(reason)
}
async function privateRows(query:PromiseLike<{data:unknown; error:{code:string}|null}>) {
  const {data,error}=await query
  if (error) expect(error.code).toBe('42501')
  else expect(data).toEqual([])
}

function productSpec(template:'cup'|'bag'|'film', large:boolean):PackageSpec {
  const base={schema_version:1 as const,extra:[],drawing:null}
  if (template==='cup') return {...base,template,fields:{
    capacity:large?360:240,rim:90,base:60,height:large?120:90,thickness:0.35,basisWeight:300,coating:'片面PE',lid:'90mm',
    printing:'1色',foodContact:'あり',packing:'50個ずつ',
  }}
  if (template==='bag') return {...base,template,fields:{
    width:large?260:220,height:300,gusset:100,paper:'クラフト紙',basisWeight:120,handle:'紙紐',
    printing:'1色',load:2,packing:'50個ずつ',
  }}
  return {...base,template,drawing:{number:'ROLL-TEST',version:large?'B':'A',position:'正面左端'},fields:{
    layers:'PET/PE',width:large?350:300,thickness:60,pitch:200,length:500,weight:10,outer:230,core:76,
    side:'外巻き',winding:'図面で指定',view:'印刷面を上',seal:'内面PE',machine:'合成包装機',tape:'なし',
    splice:0,mark:'左端5mm',diagram:large?'ROLL-TEST-B':'ROLL-TEST-A',use:'焼菓子の個包装',
  }}
}

test('3商品・各2仕様・各3数量を2工場で比較し、顧客が選んだ3行だけを採用する',async({page,context})=>{
  await context.route('**/*',r=>['127.0.0.1','localhost'].includes(new URL(r.request().url()).hostname)?r.continue():r.abort())
  const deal=uuid(), company=uuid(), contact=uuid(), companyName='SYNTH-CLIENT-'+company
  const factories=[uuid(),uuid()], factoryNames=factories.map((id,i)=>`SYNTH-${i}-${id.slice(0,8)}`)
  const sessions=new Map<string,Session>()
  await checked(admin.from('clients').insert({id:company,company_name:companyName}))
  await checked(admin.from('client_contacts').insert({id:contact,client_id:company,name:'合成担当',email:'multi@example.test',is_primary:true}))
  await checked(admin.from('factories').insert(factories.map((id,i)=>({
    id,factory_name:factoryNames[i],basic_info_completed:true,contact_email:`multi-${id}@example.test`,
  }))))
  async function account(name:string,role:'sales'|'factory'|'client',factoryId:string|null=null) {
    const email=`multi-${name}-${uuid()}@example.test`,password=uuid()+uuid()
    const user=await admin.auth.admin.createUser({email,password,email_confirm:true})
    if (user.error||!user.data.user) throw Error('合成利用者を作成できません')
    await checked(admin.from('profiles').update({role,display_name:'合成 '+name,factory_id:factoryId,
      client_id:role==='client'?company:null}).eq('id',user.data.user.id))
    const db=customerLink()
    const login=await db.auth.signInWithPassword({email,password})
    if (login.error||!login.data.session) throw Error('合成利用者でログインできません')
    sessions.set(name,login.data.session)
    return db
  }
  const sales=await account('sales','sales'),customer=await account('customer','client')
  const factoryA=await account('first','factory',factories[0]),factoryB=await account('later','factory',factories[1])
  const anonymous=customerLink()
  await checked(admin.from('deals').insert({
    id:deal,deal_code:'MULTI-'+deal.slice(0,8),deal_name:'合成包装資材一式',client_id:company,client_name_text:companyName,
    contact_id:contact,sales_user_id:sessions.get('sales')!.user.id,waiting_on:'us',simple_status:'quoting',
  }))
  const variants:Variant[]=[], quantities=[100,200,300]
  const templates=['cup','bag','film'] as const
  const names=['紙カップ','紙袋','ロールフィルム']
  for (const [i,template] of templates.entries()) {
    for (const large of [false,true]) {
      const unit:QuantityUnit=template==='film'?(large?'kg':'巻'):'個'
      const label=large?'幅広・大容量':'標準'
      const specification=productSpec(template,large)
      const payload={
        deal_id:deal,category_l1:names[i],quantities,quantity_unit:unit,specification,shipping_mode:'sea',
        shipping_arranger:'partner',sample_required:false,food_inspection_required:false,accessories:[],
        memo:'INTERNAL-MULTI',material:template==='film'?'PET/PE':'紙',
        ...(template==='cup'?{size_mode:'round',diameter_mm:90,height_mm:specification.fields.height}:
          {size_mode:'box',width_mm:specification.fields.width,height_mm:template==='bag'?300:200}),
        ...(large?{alternative:true,product_id:variants[i*2].product_id,variant_label:label}:{}),
      }
      const args={p_request_id:uuid(),p_payload:payload}
      const saved=await checked(sales.rpc('phase1_save_product',args))
      expect(saved.success).toBe(true)
      expect(saved.spec_revision).toBeTruthy()
      if (!i&&!large) expect(await checked(sales.rpc('phase1_save_product',args))).toEqual(saved)
      variants.push({product_id:saved.productId,variant_id:saved.variantId,quantities,
        quantity_unit:unit,spec_revision:saved.spec_revision,variant_label:label})
    }
  }
  expect(new Set(variants.map(v=>v.product_id)).size).toBe(3)
  expect(new Set(variants.map(v=>v.variant_id)).size).toBe(6)
  const registered=await checked(sales.from('deal_quotes').select('id').eq('deal_id',deal))
  expect(registered).toHaveLength(18)
  const selection=variants.map(({product_id,variant_id,quantities})=>({product_id,variant_id,quantities}))
  const args={p_deal_id:deal,p_selection:selection,p_factory_ids:factories,p_message:'合成条件の数量別見積'}
  const preview=(db:DB,override:object={})=>db.rpc('phase1_preview_rfq',{...args,...override})
  await rejected(preview(sales),/顧客.*仕様/)
  const state=await checked(sales.rpc('phase1_confirmation_state',{p_deal_id:deal}))
  expect(state.items).toHaveLength(6)
  await checked(sales.rpc('phase1_customer_request',{p_request_id:uuid(),p_deal_id:deal,
    p_review_key:state.reviewKey,p_basis:'合成顧客と全6仕様、各3数量を確認'}))
  for (const db of [customer,factoryA,factoryB]) await rejected(preview(db),/Sales|営業/)
  await rejected(preview(sales,{p_message:companyName}),/顧客名/)
  await rejected(preview(sales,{p_message:'販売単価 123円'}),/販売情報/)
  await rejected(preview(sales,{p_selection:[{...selection[0],quantities:[100,101]}]}),/Quantity/)
  await rejected(preview(sales,{p_deadline:'2000-01-01'}),/回答期限/)
  const expected=await checked(preview(sales))
  expect(expected.requested_lines).toHaveLength(6)
  for (const v of variants) expect(expected.requested_lines).toContainEqual(expect.objectContaining({...v,pending_fields:[]}))
  const request={...args,p_request_id:uuid(),p_expected:expected}
  await rejected(sales.rpc('phase1_create_rfq',{...request,p_expected:{...expected,requested_lines:[]}}),/Preview changed/)
  const issue=()=>checked(sales.rpc('phase1_create_rfq',request)) as Promise<Rfq>
  const [rfq,retry]=await Promise.all([issue(),issue()])
  expect(rfq.rfqId).toBe(retry.rfqId)
  expect(rfq.invitations).toHaveLength(2)
  expect(await checked(sales.from('rfq_requests').select('id').eq('deal_id',deal))).toHaveLength(1)
  await rejected(sales.rpc('phase1_create_rfq',{...request,p_message:'変更'}),/同じ操作番号/)
  const invitation=(i:number)=>rfq.invitations.find(a=>a.factoryId===factories[i])!
  expect(invitation(0).formToken===invitation(1).formToken).toBe(false)
  const form=(i:number)=>checked(anonymous.rpc('phase1_rfq_context',{p_token:invitation(i).formToken}))
  const original=await form(1)
  expect(original.stale).toBe(false)
  expect(original.products).toHaveLength(3)
  for (const v of variants) expect(original.products).toContainEqual(expect.objectContaining({
    id:v.product_id,variants:expect.arrayContaining([expect.objectContaining({
      id:v.variant_id,label:v.variant_label,quantity_unit:v.quantity_unit,spec_revision:v.spec_revision,requested_quantities:quantities,supply_terms_required:true,
    })]),
  }))
  const validUntil=new Date(Date.now()+15*86400000).toISOString().slice(0,10)
  // 工場の合成下書き。入力途中の他行には一括コピーしない。実送信は下のRPCだけ。
  await page.setViewportSize({width:390,height:844})
  await page.goto(`/external/rfq-response/${invitation(0).formToken}`)
  const conditions=page.locator('[data-supply-row]')
  await expect(conditions).toHaveCount(18)
  const firstRow=conditions.first(), secondRow=conditions.nth(1)
  await expect(firstRow.getByRole('combobox')).toBeEnabled()
  await expect(firstRow.getByRole('combobox')).toHaveValue('')
  await secondRow.getByLabel(/Named place/).fill('SYNTH-PARTIAL')
  await firstRow.getByRole('combobox').selectOption('FCA')
  await firstRow.getByLabel(/Named place/).fill('SYNTH-HANDOVER-A')
  await firstRow.getByLabel(/Valid through/).fill(validUntil)
  await firstRow.getByRole('button',{name:/Copy terms to 16 empty rows/}).press('Enter')
  await expect(conditions.last().getByRole('combobox')).toHaveValue('FCA')
  await expect(secondRow.getByRole('combobox')).toHaveValue('')
  await expect(secondRow.getByLabel(/Named place/)).toHaveValue('SYNTH-PARTIAL')
  await page.getByRole('button',{name:/Save draft/}).click()
  await expect(page.getByText(/Draft saved on this device/)).toBeVisible()
  await page.reload()
  await expect(conditions.last().getByLabel(/Valid through/)).toHaveValue(validUntil)
  await expect(conditions.last().getByLabel(/Named place/)).toHaveValue('SYNTH-HANDOVER-A')
  await expect(secondRow.getByLabel(/Named place/)).toHaveValue('SYNTH-PARTIAL')
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth+1)).toBe(true)
  await page.goto('about:blank')
  const response=(i:number)=>variants.flatMap((v,j)=>quantities.map((quantity,k)=>({
    product_id:v.product_id,variant_id:v.variant_id,spec_revision:v.spec_revision,quantity_unit:v.quantity_unit,quantity,
    supply_terms:{incoterm:i===0?'FCA':'EXW',named_place:i===0?'SYNTH-HANDOVER-A':'SYNTH-HANDOVER-B',valid_until:validUntil},
    unit_price_usd:(i===0?[0.138,0.129,0.118]:[0.192,0.171,0.159])[k],moq:i===0&&j===0?200:100,
    pcs_per_carton:i===0?10:20,carton_w_cm:30,carton_h_cm:40,carton_d_cm:50,gross_weight_kg:8+i,production_lead_days:10+i,
  })))
  const send=(i:number,products:unknown[])=>anonymous.rpc('ext_submit_rfq',{
    p_token:invitation(i).formToken,p_payload:{products,general_notes:'PRIVATE-FACTORY-'+i},
  })
  const answers=async():Promise<Quote[]>=>required(sales.from('deal_quotes')
    .select('id,factory_id,variant_id,quantity,quantity_unit,spec_revision,factory_unit_price_usd,moq,total_cost_usd,unit_cost_usd,exchange_rate,cost_ratio,selling_price_jpy,total_billing_jpy,total_billing_tax_jpy,factory_response,status,price_revision')
    .eq('deal_id',deal).eq('source_type','rfq_response').order('id'))
  const status=async()=> (await required(sales.from('rfq_requests').select('status').eq('id',rfq.rfqId).single())).status
  const early=response(0),late=response(1)
  const invalid=(patch:object)=>send(0,[...early.slice(0,-1),{...early[17],...patch}])
  await rejected(invalid({quantity:101}),/Unrequested quantity/)
  await rejected(invalid({quantity:100}),/重複/)
  await rejected(invalid({variant_id:variants[0].variant_id}),/商品仕様/)
  await rejected(invalid({spec_revision:uuid()}),/仕様版/)
  await rejected(invalid({quantity_unit:'巻'}),/数量単位/)
  await rejected(invalid({unit_price_usd:null}),/単価/)
  await rejected(invalid({pcs_per_carton:0}),/入り数/)
  await rejected(invalid({supply_terms:null}),/供給条件/)
  for (const patch of [{incoterm:'FOB'},{named_place:'　 '},{valid_until:'2000-01-01'},{valid_until:'2027-02-29'}]) {
    await rejected(invalid({supply_terms:{...early[17].supply_terms,...patch}}),/供給条件|有効期限/)
  }
  await rejected(send(0,early.slice(0,-1)),/すべての仕様/)
  expect(await answers()).toHaveLength(0)
  expect(await status()).toBe('open')
  const first=await Promise.all([checked(send(0,early)),checked(send(0,early))])
  expect(first.map(a=>!!a.replayed).sort()).toEqual([false,true])
  await rejected(invalid({unit_price_usd:1}),/既に送信/)
  const initial=await answers()
  expect(initial).toHaveLength(18)
  expect(await status()).toBe('partially_responded')
  const pending=await form(1)
  expect(pending).toEqual(original)
  const exposed=JSON.stringify(pending)
  for (const forbidden of [companyName,'INTERNAL-MULTI',factories[0],factoryNames[0],'PRIVATE-FACTORY-0','SYNTH-HANDOVER-A',
    'unit_price_usd','factory_unit_price_usd','selling_price_jpy','cost_ratio','0.138']) expect(exposed.includes(forbidden)).toBe(false)
  for (const db of [factoryB,customer]) {
    await privateRows(db.from('deal_quotes').select('factory_unit_price_usd').eq('deal_id',deal))
    await privateRows(db.from('external_forms').select('submission_data').eq('related_id',invitation(0).invitationId))
  }
  await rejected(send(1,late.slice(1)),/すべての仕様/)
  expect(await answers()).toEqual(initial)
  expect((await checked(send(1,late))).success).toBe(true)
  expect((await checked(send(1,late))).replayed).toBe(true)
  expect(await status()).toBe('fully_responded')
  const all=await answers()
  expect(all).toHaveLength(36)
  expect(all.filter(q=>q.factory_id===factories[0])).toEqual(initial)
  await privateRows(factoryA.from('deal_quotes').select('factory_unit_price_usd').eq('factory_id',factories[1]).eq('deal_id',deal))
  for (const [i,rows] of [early,late].entries()) for (const line of rows) {
    const matches=all.filter(q=>q.variant_id===line.variant_id&&q.factory_id===factories[i]&&q.quantity===line.quantity)
    expect(matches).toHaveLength(1)
    expect(matches[0]).toMatchObject({quantity_unit:line.quantity_unit,spec_revision:line.spec_revision,
      factory_unit_price_usd:line.unit_price_usd,moq:line.moq,factory_response:{line}})
  }

  // 原価は行の総額から算出。単価の表示丸めを総額・税計算へ戻さない。
  const fx=150, tax=10
  const rows=all.map(q=>({quote_id:q.id,factory_unit_price_usd:q.factory_unit_price_usd,fees_usd:12,freight_usd:3,
    selling_price_jpy:q.factory_id===factories[0]?100.01:120.02}))
  const save=(db:DB,patch:object={})=>db.rpc('save_offer_prices_v1',{p_deal_id:deal,p_payload:{
    exchange_rate:fx,tax_rate:tax,lines:rows,...patch,
  }})
  const offer=()=>sales.rpc('phase1_create_offer',{p_deal_id:deal})
  await rejected(sales.rpc('select_quote_atomic',{p_quote_id:rows[0].quote_id}),/計算/)
  await rejected(save(factoryA),/営業/)
  await rejected(save(sales,{exchange_rate:null}),/為替/)
  await rejected(save(sales,{tax_rate:null}),/税率/)
  await rejected(save(sales,{lines:[rows[0],{...rows[1],selling_price_jpy:1}]}),/下回って/)
  await rejected(save(sales,{lines:[rows[0],{...rows[1],factory_unit_price_usd:null}]}),/工場単価/)
  expect(await answers()).toEqual(all)
  await rejected(offer(),/未入力/)
  expect(await checked(save(sales))).toMatchObject({success:true,saved:36})
  const priced=await answers()
  for (const [index,q] of priced.entries()) {
    const row=rows[index]
    expect(q.id).toBe(row.quote_id)
    const cost=q.quantity*row.factory_unit_price_usd+row.fees_usd+row.freight_usd
    const net=Math.ceil(Math.round(row.selling_price_jpy*100)*q.quantity/100)
    expect(q.total_cost_usd).toBeCloseTo(cost,2)
    expect(q.unit_cost_usd).toBeCloseTo(cost/q.quantity,4)
    expect(q.exchange_rate).toBe(fx)
    expect(Math.abs(Number(q.cost_ratio)-cost*fx/q.quantity/row.selling_price_jpy)).toBeLessThan(0.000501)
    expect(q.total_billing_jpy).toBe(net)
    expect(q.total_billing_tax_jpy).toBe(Math.ceil(net*(100+tax)/100))
    expect(q.price_revision).not.toBe(all[index].price_revision)
  }
  const belowMinimum=priced.find(q=>q.quantity<q.moq)!
  await rejected(sales.rpc('select_quote_atomic',{p_quote_id:belowMinimum.id}),/MOQ/)
  const choose=(v:number,quantity:number,factory:number)=>priced.find(q=>q.variant_id===variants[v].variant_id&&
    q.quantity===quantity&&q.factory_id===factories[factory])!
  const selected=[choose(1,100,0),choose(2,200,1),choose(5,300,1)]

  // 画面操作は比較の絞込と計算根拠の確認だけ。採用処理は下の顧客用RPCで検証。
  await localRole(page,sessions)('sales')
  await page.setViewportSize({width:390,height:844})
  await page.goto(`/deals/${deal}/quote-builder`)
  await expect(page.getByRole('region',{name:/横にスクロールできる数量別比較表/})).toHaveCount(3)
  const weight=page.getByRole('region',{name:'横にスクロールできる数量別比較表（kg）',exact:true})
  await expect(weight).toContainText(factoryNames[0])
  await expect(weight).toContainText(factoryNames[1])
  await expect(weight).toContainText('FCA SYNTH-HANDOVER-A')
  await expect(weight).toContainText('EXW SYNTH-HANDOVER-B')
  await expect(weight).toContainText(validUntil)
  await expect(weight).not.toContainText('/巻')
  await page.getByText('商品・数量・工場で絞込',{exact:false}).click()
  await page.getByRole('combobox',{name:'比較数量',exact:true}).selectOption('kg:300')
  await page.getByRole('combobox',{name:'回答工場',exact:true}).selectOption(factories[1])
  await expect(weight.locator('a[href^="#quote-row-"]')).toHaveCount(1)
  await expect(weight.locator('a')).toHaveAttribute('href','#quote-row-'+selected[2].id)
  await expect(weight).not.toContainText(factoryNames[0])
  await expect(weight).not.toContainText('SYNTH-HANDOVER-A')
  await expect(weight).toContainText('EXW SYNTH-HANDOVER-B')
  expect(await page.locator('main').evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true)
  await page.goto(`/deals/${deal}?step=6`)
  await page.getByRole('button',{name:'原価・提示価格の確認と編集',exact:true}).click()
  await page.locator('tr').filter({has:page.locator('#offer-unit-'+selected[2].id)}).getByRole('button',{name:/計算根拠/}).press('Enter')
  const reasoning=page.getByRole('dialog',{name:'見積の計算根拠',exact:true})
  for (const text of ['300kg','諸費用 $12','送料 $3','$62.7','150円/$','¥31.35','¥36,006','¥39,607']) {
    await expect(reasoning).toContainText(text)
  }
  await page.keyboard.press('Escape')
  await page.goto('about:blank')
  expect(await answers()).toEqual(priced)

  const sent:{id:string;token:string;snapshot:OfferSnapshot}=await checked(offer())
  expect(sent.snapshot.items).toHaveLength(3)
  expect(sent.snapshot.tax_rate).toBe(tax)
  const options=sent.snapshot.items.flatMap(item=>item.options)
  expect(options).toHaveLength(35)
  expect(options.some(o=>o.quote_id===belowMinimum.id)).toBe(false)
  for (const item of sent.snapshot.items) for (const o of item.options) {
    const q=priced.find(x=>x.id===o.quote_id)!
    const v=variants.find(x=>x.variant_id===q.variant_id)!
    expect(item.product_id).toBe(v.product_id)
    expect(o).toMatchObject({quantity_unit:v.quantity_unit,variant_label:v.variant_label,spec_revision:v.spec_revision,
      price_revision:q.price_revision,quantity:q.quantity,unit_jpy:q.selling_price_jpy,net_jpy:q.total_billing_jpy,tax_jpy:q.total_billing_tax_jpy})
  }
  const receipt=()=>checked(anonymous.rpc('price_offer_by_token',{p_token:sent.token}))
  const pageData=await receipt()
  expect(pageData.snapshot).toEqual(sent.snapshot)
  const customerData=JSON.stringify(pageData.snapshot)
  for (const internal of [...factoryNames,...factories,'supply_terms','SYNTH-HANDOVER','incoterm','unit_price_usd','factory_id','cost_ratio','PRIVATE-FACTORY','INTERNAL-MULTI']) {
    expect(customerData.includes(internal)).toBe(false)
  }
  await rejected(save(sales),/返事待ち/)
  const choices=Object.fromEntries(selected.map((q,i)=>[variants[i*2].product_id,q.id]))
  const approve=(picked:Record<string,string>)=>anonymous.rpc('decide_price_offer',{
    p_token:sent.token,p_decision:'approve',p_choices:picked,
  })
  expect(selectedOfferGross(sent.snapshot.items,{},tax)).toBeNull()
  expect(selectedOfferGross(sent.snapshot.items,choices,tax)).toBe(77013)
  await rejected(approve({}),/数量/)
  await rejected(approve({...choices,[variants[0].product_id]:selected[1].id}),/数量/)
  await rejected(approve({...choices,[variants[0].product_id]:belowMinimum.id}),/数量/)
  expect((await receipt()).status).toBe('sent')
  expect((await answers()).filter(q=>q.status==='approved')).toHaveLength(0)
  const decisions=await Promise.all([checked(approve(choices)),checked(approve(choices))])
  expect(decisions.map(d=>d.already).sort()).toEqual([false,true])
  const recorded=await receipt()
  expect(recorded.status).toBe('approved')
  expect(recorded.snapshot).toEqual(sent.snapshot)
  expect([...recorded.choices].sort()).toEqual(selected.map(q=>q.id).sort())
  const adopted=(await answers()).filter(q=>q.status==='approved')
  expect(adopted.map(q=>q.id).sort()).toEqual(selected.map(q=>q.id).sort())
  expect(adopted.map(q=>q.quantity_unit).sort()).toEqual(['個','個','kg'].sort())
  await rejected(offer(),/承認済み/)
  expect(await checked(sales.from('price_offers').select('id').eq('deal_id',deal))).toEqual([{id:sent.id}])
  expect(await checked(admin.from('rfq_email_receipts').select('invitation_id')
    .in('invitation_id',rfq.invitations.map(i=>i.invitationId)))).toEqual([])
})

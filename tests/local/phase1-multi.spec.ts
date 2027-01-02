import { expect, test } from '@playwright/test'
import { createClient, type Session } from '@supabase/supabase-js'
import { randomUUID as uuid } from 'node:crypto'
import { checkedTarget } from '../../scripts/local-supabase-target.cjs'
import { selectedOfferGross, type OfferSnapshot } from '../../src/lib/process/offer-format'
import type { PackageSpec, QuantityUnit } from '../../src/lib/process/package-spec'
import { localRole } from './local-session'

// 専用の隔離環境。宛先は架空、メールはローカル受信箱だけに捕捉する。
const { url,mailpit } = checkedTarget(process.env)
if(url!=='http://127.0.0.1:56081'||!/^bao-check-[a-f0-9]{12}$/.test(process.env.BAO_TEST_PROJECT||'')||
  !process.env.NODE_OPTIONS?.includes('local-mailpit-fetch.cjs')||process.env.NEXT_PUBLIC_APP_URL!=='http://127.0.0.1:3200')
  throw Error('Disposable stack and synthetic inbox required')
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

for(const pendingSpec of [false,true])test(pendingSpec
  ? '未定の巻取条件と図面不足を工場へ照会できるが、そのまま顧客の価格承認を依頼できない'
  : '3商品・各2仕様・各3数量を2工場で比較し、顧客が選んだ3行だけを合意・請求し工場別に発注する',async({page,context},testInfo)=>{
  await context.route('**/*',r=>['127.0.0.1','localhost'].includes(new URL(r.request().url()).hostname)?r.continue():r.abort())
  const deal=uuid(), company=uuid(), contact=uuid(), companyName='SYNTH-CLIENT-'+company
  const recipient=`multi-quote-${deal}@example.test`
  const factories=[uuid(),uuid()], factoryNames=factories.map((id,i)=>`SYNTH-${i}-${id.slice(0,8)}`)
  const sessions=new Map<string,Session>()
  await checked(admin.from('clients').insert({id:company,company_name:companyName}))
  await checked(admin.from('client_contacts').insert({id:contact,client_id:company,name:'合成担当',email:recipient,is_primary:true}))
  await checked(admin.from('factories').insert(factories.map((id,i)=>({
    id,factory_name:factoryNames[i],basic_info_completed:true,contact_email:`multi-${id}@example.test`,
  }))))
  async function account(name:string,role:'sales'|'factory'|'client'|'admin',factoryId:string|null=null) {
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
      if(pendingSpec&&template==='film'&&!large)Object.assign(specification.fields,{
        tape:'中央',tapeDetail:'　未定　',splice:1,splicePosition:'未確認',
      })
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
  await localRole(page,sessions)('sales')
  async function uploadDrawing(index:number,version:string){
    const variant=variants[index]
    const diagram=await context.request.post('/external/packaging-file',{headers:{'X-BAO-File':'upload'},multipart:{
      dealId:deal,variantId:variant.variant_id,revision:variant.spec_revision,requestId:uuid(),version,
      file:{name:'film.png',mimeType:'image/png',buffer:await page.screenshot({clip:{x:0,y:0,width:19,height:29}})},
    }})
    expect(diagram.status()).toBe(200)
    return diagram.json()
  }
  if(!pendingSpec)await uploadDrawing(4,'A')
  const drawing=await uploadDrawing(5,'B')
  await context.clearCookies()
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
  for (const v of variants) expect(expected.requested_lines).toContainEqual(expect.objectContaining({...v,
    pending_fields:pendingSpec&&v===variants[4]?expect.arrayContaining(['tapeDetail','splicePosition']):[]}))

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
  const sendPrice=page.getByRole('button',{name:'第1回お見積を送る',exact:true})
  if(pendingSpec){
    await expect(sendPrice).toBeDisabled()
    const checks=page.getByRole('group',{name:'お見積の送付のチェックリスト'})
    for(const missing of ['テープの正式名称・基準','継ぎ目の位置・条件','図面ファイル'])await expect(checks).toContainText(missing)
    await rejected(offer(),/製造仕様/)
    expect(await required(sales.from('price_offers').select('id').eq('deal_id',deal))).toEqual([])
    expect(await answers()).toEqual(priced)
    await checks.scrollIntoViewIfNeeded()
    await page.screenshot({path:testInfo.outputPath('film-missing.png'),animations:'disabled'})
    await checks.getByRole('button',{name:'商品仕様を確認'}).press('Enter')
    await expect(page).toHaveURL(/step=2(?:&|#|$)/)
    return
  }
  await expect(sendPrice).toBeEnabled()
  await sendPrice.press('Enter')
  const review=page.getByRole('dialog',{name:'お見積を送る',exact:true})
  await expect(review.getByRole('status')).toContainText(recipient)
  await expect(review.getByRole('button',{name:'送る',exact:true})).toBeEnabled()
  expect(await review.evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true)
  await page.screenshot({caret:'initial',path:testInfo.outputPath('offer-confirmation.png')})
  // A second session edits the selected contact after the operator reviews the address.
  await checked(admin.from('client_contacts').update({email:'other@example.test'}).eq('id',contact))
  await review.getByRole('button',{name:'送る',exact:true}).press('Enter')
  await expect(page.getByText(/宛先・発行内容・履歴が変わりました/)).toBeVisible()
  expect(await required(sales.from('price_offers').select('id').eq('deal_id',deal))).toEqual([])
  await checked(admin.from('client_contacts').update({email:recipient}).eq('id',contact))
  await page.getByRole('button',{name:'原価・提示価格の確認と編集',exact:true}).click()
  await page.locator('tr').filter({has:page.locator('#offer-unit-'+selected[2].id)}).getByRole('button',{name:/計算根拠/}).press('Enter')
  const reasoning=page.getByRole('dialog',{name:'見積の計算根拠',exact:true})
  for (const text of ['300kg','諸費用 $12','送料 $3','$62.7','150円/$','¥31.35','¥36,006','¥39,607']) {
    await expect(reasoning).toContainText(text)
  }
  await page.keyboard.press('Escape')
  expect(await answers()).toEqual(priced)
  await sendPrice.press('Enter')
  await expect(review.getByRole('status')).toContainText(recipient)
  await review.getByRole('button',{name:'送る',exact:true}).press('Enter')
  await expect(page.getByText('メールの受付結果が不明です。再送せず、送付結果とメール履歴を照合してください。',{exact:true})).toBeVisible()
  await expect(page.getByRole('link',{name:/external.*offer/})).toHaveCount(0)
  await page.reload()
  await expect(page.getByText('第1回 送信結果不明・再送保留',{exact:true})).toBeVisible()
  await expect(sendPrice).toHaveCount(0)
  const sent=await required(sales.from('price_offers').select('id,token,snapshot,send_status').eq('deal_id',deal).single()) as
    {id:string;token:string;snapshot:OfferSnapshot;send_status:string}
  expect(sent.send_status).toBe('unknown')
  const second=await checked(sales.rpc('phase1_claim_link_delivery',{p_kind:'offer',p_deal_id:deal,p_record_id:sent.id,p_email:recipient}))
  expect(second).toBe(false)
  const inbox=await fetch(mailpit+'/api/v1/messages',{redirect:'error'})
  expect(inbox.ok).toBe(true)
  const list=(await inbox.json()).messages as {ID:string;To:{Address:string}[]}[]
  const captures=list.filter(m=>m.To.some(to=>to.Address===recipient))
  expect(captures).toHaveLength(1)
  const message=mailpit+'/api/v1/message/'+encodeURIComponent(captures[0].ID)
  const record=await (await fetch(message,{redirect:'error'})).json()
  expect(record.To.map((to:{Address:string})=>to.Address)).toEqual([recipient])
  expect(record.Text.includes('/external/offer/'+sent.token)).toBe(true)
  expect(record.Attachments).toHaveLength(1)
  const attachment=await fetch(message+'/part/'+encodeURIComponent(record.Attachments[0].PartID),{redirect:'error'})
  expect(Buffer.from(await attachment.arrayBuffer()).subarray(0,5).toString()).toBe('%PDF-')
  const reviewList=await required(sales.rpc('phase1_delivery_review',{p_filter:'unknown',p_offset:0}))
  expect(reviewList.rows.some((r:{kind:string;dealId:string})=>r.kind==='offer'&&r.dealId===deal)).toBe(true)
  expect(JSON.stringify(reviewList).includes(recipient)).toBe(false)
  await page.goto('about:blank')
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

  // Exercise the existing issuer route, without touching the computer's clipboard
  // or issuing an additional document in this workflow.
  await localRole(page,sessions)('sales')
  await page.setViewportSize({width:1280,height:850})
  await page.goto(`/deals/${deal}/documents`)
  await expect(page.getByRole('cell',{name:'300kg',exact:true})).toBeVisible()
  await page.evaluate(()=>Object.defineProperty(navigator,'clipboard',{configurable:true,value:{
    writeText:async(value:string)=>{document.documentElement.dataset.syntheticCopy=value},
  }}))
  await page.getByRole('button',{name:/全テキスト/}).click()
  await expect.poll(()=>page.evaluate(()=>document.documentElement.dataset.syntheticCopy)).toContain('300kg ×')
  await page.goto('about:blank')
  // Confirmed quantities are alternatives. An invoice is the sum of the
  // three accepted monetary amounts, never 18 quantities, 35 options or 36 costs.
  const issuer=await required(sales.rpc('save_issuer_company',{p_payload:{
    name:'合成取引会社',postal_code:'0000000',address:'検証のみ',phone:'0000000000',email:'multi@example.test',registration_number:'T0000000000000',
    bank_name:'検証専用銀行',branch_name:'検証支店',account_type:'普通',account_number:'0000000',account_holder:'TEST',
  }}))
  const today=new Date().toISOString().slice(0,10)
  const contract=await required(sales.rpc('phase1_issue_contract',{p_deal_id:deal,p_issue_date:today,p_due_date:validUntil,
    p_issuer_id:issuer.id,p_mode:'postpaid',p_balance:'after_delivery',p_scope:'指定先への送料込み',p_schedule:'全商品を校正承認後に製造'}))
  expect(contract.snapshot.lines).toHaveLength(3)
  expect(contract.snapshot.total_jpy).toBe(77013)
  expect(contract.snapshot.payment_conditions).toMatchObject({upfront_jpy:'0',mode:'postpaid'})
  for(const q of selected)expect(contract.snapshot.lines).toContainEqual(expect.objectContaining({
    quote_id:q.id,quantity_unit:q.quantity_unit,quantity:q.quantity,unit_jpy:q.selling_price_jpy,net_jpy:q.total_billing_jpy,
  }))
  await checked(anonymous.rpc('agree_order_agreement',{p_token:contract.token}))
  const customerDocument=(type:string)=>required(customer.from('client_document_packets').select('id,snapshot')
    .eq('deal_id',deal).eq('document_type',type).single())
  const quote=await customerDocument('quotation')
  const order=(q:Quote,db=sales,factory=q.factory_id)=>db.rpc('create_factory_order_atomic',{
    p_quote_id:q.id,p_factory_id:factory,p_order_no:'SYNTH-'+uuid().slice(0,15),
  })
  await rejected(order(selected[0]),/顧客本人|Formal PO/)
  const finance=(db:DB,p_operation:string,p_input:object)=>db.rpc('client_finance_command',{p_request_id:uuid(),p_operation,p_input})
  await checked(finance(customer,'respond_quote',{packet_id:quote.id,decision:'approved',note:'採用明細と後払いを確認'}))
  const invoice=await customerDocument('invoice')
  for(const doc of [quote,invoice]){
    expect(doc.snapshot.lines).toHaveLength(3)
    expect(JSON.stringify(doc.snapshot)).not.toMatch(/unit_price_usd|factory_|SYNTH-HANDOVER|INTERNAL-MULTI/)
    for(const q of selected)expect(doc.snapshot.lines).toContainEqual(expect.objectContaining({
      quote_id:q.id,quantity:String(q.quantity),quantity_unit:q.quantity_unit,
    }))
  }
  await checked(finance(sales,'advance_paid',{packet_id:invoice.id}))
  await rejected(order(selected[0],customer),/営業|permission/i)
  await rejected(order(selected[0],sales,factories[1]),/発注先/)
  await rejected(order(belowMinimum),/採用見積/)
  const orders=()=>required(sales.from('factory_purchase_orders').select('id,source_quote_id,factory_id,snapshot,quantity,unit_price_usd').eq('deal_id',deal))
  expect(await orders()).toEqual([])
  for (const [i,kind] of ['cup','bag','film'].entries()) {
    const q=selected[i]
    const review={kind,decision:'approved',reviewed_on:today,valid_through:validUntil,
      equipment:'SYNTH-PRESS',checks:'SYNTH-CHECK',capacity:'500',unit:q.quantity_unit,
      evidence:'SYNTH-AUDIT',action:'INTERNAL-MULTI'}
    await required(sales.rpc('phase1_record_factory_review',{p_id:uuid(),p_factory:q.factory_id,p_revision:i===2?1:0,p_review:review}))
  }
  const calls=await Promise.all([...selected,selected[2]].map(q=>required(order(q))))
  expect(calls[2].orderId).toEqual(calls[3].orderId)
  const issued=await orders()
  expect(issued).toHaveLength(3)
  expect(issued.filter(o=>o.factory_id===factories[0])).toHaveLength(1)
  expect(issued.filter(o=>o.factory_id===factories[1])).toHaveLength(2)
  const matrix=await required(sales.rpc('phase1_order_matrix',{p_deal_ids:[deal]}))
  expect(matrix[deal].orders.map((o:{id:string})=>o.id).sort()).toEqual(issued.map(o=>o.id).sort())
  for(const q of selected){
    const po=issued.find(o=>o.source_quote_id===q.id)!
    expect(po).toMatchObject({factory_id:q.factory_id,unit_price_usd:q.factory_unit_price_usd,quantity:q.quantity,
      snapshot:{variant_id:q.variant_id,spec_revision:q.spec_revision,quantity_unit:q.quantity_unit,quantity:q.quantity,
        supply_terms:q.factory_response.line.supply_terms}})
    if(q.quantity_unit==='kg')expect(po.snapshot.diagram).toMatchObject({id:drawing.id,version:'B',sha256:drawing.sha256})
    expect(JSON.stringify(po.snapshot)).not.toMatch(/SYNTH-CLIENT|selling_price|INTERNAL-MULTI|total_billing|cost_ratio/)
    const [owner,other]=q.factory_id===factories[0]?[factoryA,factoryB]:[factoryB,factoryA]
    expect(await required(owner.rpc('phase1_proofs',{p_order_id:po.id}))).toHaveLength(1)
    expect(await checked(other.rpc('phase1_proofs',{p_order_id:po.id}))).toEqual([])
    expect(await checked(customer.rpc('phase1_proofs',{p_order_id:po.id}))).toHaveLength(1)
  }
  expect((await required(sales.from('deal_quotes').select('id').eq('deal_id',deal).eq('status','approved')))).toHaveLength(3)
  const filmOrder=issued.find(o=>o.source_quote_id===selected[2].id)!
  const otherOrder=issued.find(o=>o.factory_id===factories[0])!
  await localRole(page,sessions)('later')
  await page.setViewportSize({width:360,height:800})
  await page.goto('/factory?view=orders')
  const filmLink=page.locator('a[href="/factory/orders/'+filmOrder.id+'"]')
  await expect(filmLink).toBeVisible()
  const row=filmLink.locator('..')
  await expect(row).toContainText('300 kg · USD '+Number(filmOrder.unit_price_usd).toFixed(4)+' / kg')
  await expect(row).not.toContainText('pcs')
  await expect(page.locator('a[href="/factory/orders/'+otherOrder.id+'"]')).toHaveCount(0)
  await filmLink.press('Enter')
  await expect(page).toHaveURL(new RegExp('/factory/orders/'+filmOrder.id))
  await expect(page.getByText(/300kg · USD/)).toBeVisible()
  await page.goto('about:blank')
  // Positive and negative controls: a read of an empty table must never be
  // mistaken for isolation. These are disposable records in this case alone.
  const legacyDoc=await required(admin.from('documents').insert({document_type:'rfq',deal_id:deal}).select('id').single())
  const address=await required(admin.from('client_addresses').insert({client_id:company,label:'合成先',address_line1:'合成住所'}).select('id').single())
  const responseId=await required(admin.from('factory_rfq_responses').insert({rfq_document_id:legacyDoc.id,factory_id:factories[0]}).select('id').single())
  const fee=await required(admin.from('deal_fees').insert({deal_id:deal,fee_type:'other',amount_jpy:1}).select('id').single())
  const log=await required(admin.from('deal_communications').insert({deal_id:deal,channel:'note',body:'合成の社内記録'}).select('id').single())
  const accessChecks:[string,'id'|'related_id',string][]=[
    ['client_addresses','id',address.id],['deal_communications','id',log.id],['deal_fees','id',fee.id],
    ['deal_products','id',variants[0].product_id],['deal_product_variants','id',variants[0].variant_id],
    ['external_forms','related_id',invitation(0).invitationId],['factory_rfq_responses','id',responseId.id],
    ['rfq_factory_invitations','id',invitation(0).invitationId],['rfq_requests','id',rfq.rfqId],
  ]
  const operator=await account('operations','admin')
  for(const [table,column,id] of accessChecks){
    const rows=(actor:DB)=>actor.from(table).select('id').eq(column,id)
    const visible=await required(rows(sales))
    expect(visible,table).toHaveLength(1)
    expect(await required(rows(operator))).toEqual(visible)
    for(const outsider of [customer,factoryA,factoryB,anonymous])await privateRows(rows(outsider))
    await privateRows(customer.from(table).update({id:visible[0].id}).eq(column,id).select('id'))
    expect(await required(rows(sales))).toEqual(visible)
  }
})

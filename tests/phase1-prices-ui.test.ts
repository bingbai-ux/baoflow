import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import * as React from 'react'
import * as jsx from 'react/jsx-runtime'
import { renderToStaticMarkup } from 'react-dom/server'
import * as prices from '../src/lib/process/offer-format'
import * as supplyTerms from '../src/lib/process/supply-terms'
import * as packageSpec from '../src/lib/process/package-spec'
import * as contractTerms from '../src/lib/process/contract-terms'
import * as invoices from '../src/lib/process/invoice-format'
import * as readiness from '../src/lib/deals/readiness'
import { formatJPY } from '../src/lib/utils/format'
import type { BuilderQuote } from '../src/components/deals/quote-builder'

// 実際の画面をサーバー描画。ルーター、DB、送信の境界を隔離して外部接続を許可しない。
function isolated<T>(path: string, mocks: Record<string, unknown> = {}) {
  const exports = {}
  // 表示だけの検証で未使用の操作は、呼び出されたら必ず失敗する。未登録の依存も拒否する。
  const inactive = Object.freeze({})
  const imports: Record<string, unknown> = {
    '@/lib/process/contract-terms': contractTerms,
    './use-document-dialog':{useDocumentDialog:()=>({ask:null})},
    '@/lib/process/supply-terms': supplyTerms,
    '@/lib/actions/inline-edit': inactive, '@/lib/actions/quotes': inactive, './pricing-revision-editor': inactive,
    '@/lib/process/copy-link': inactive, '@/lib/actions/price-offer': inactive, '@/components/ui/work-dialog': inactive,
    '@/components/external/offer-decision': inactive, '@/lib/actions/order-agreement': inactive,
    '@/components/external/agree-button': inactive, './case-step-link': inactive,
    'next/headers': inactive, './issuer-companies': inactive, '@/lib/process/talk-log': inactive,
    '@/lib/utils/email': inactive, '@/lib/process/reply-notices': inactive, '@/lib/pdf/price-offer': inactive, '@/lib/pdf/order-invoice': inactive,
    '@/lib/process/reply-address': inactive, '@/lib/process/mail-transport': inactive,
    react: React, 'react/jsx-runtime': jsx, 'next/link': {default:'a'}, 'next/navigation': {useRouter:()=>({})},
    '@/components/ui/ui-store': {useUi:()=>({})}, '@/lib/process/offer-format': prices,
    '@/lib/process/invoice-format': invoices, '@/lib/deals/readiness': readiness, '@/lib/utils/format': {formatJPY},
    './task-checklist': {WorkDetails:({children}:{children:React.ReactNode})=>children, TaskChecklist:()=>null},
    ...mocks,
  }
  const js = ts.transpileModule(readFileSync('src/'+path,'utf8'),{fileName:path,compilerOptions:{
    jsx:ts.JsxEmit.ReactJSX,module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,
  }}).outputText
  runInNewContext(js,{exports,require:(name:string)=>{
    if (!Object.hasOwn(imports,name)) throw Error('Unexpected test import: '+name)
    return imports[name]
  },process:{env:{NEXT_PUBLIC_APP_URL:'https://example.invalid'}}})
  return exports as T
}

const deal = { id:'d', deal_code:'T', deal_name:'合成案件', client_name_text:'合成会社' }
const products = [{ id:'p1', product_no:1, description:'フィルム' }, { id:'p2', product_no:2, description:'包装紙' }]
const variants = ['巻','kg'].map((unit,i) => ({id:'v'+i, product_id:'p'+(i+1), quantity_unit:unit, variant_label:'仕様'+i,
  spec_revision:'s'+i, requested_quantities:[1000], material:null, width_mm:null, height_mm:null, depth_mm:null}))
const quotes: BuilderQuote[] = variants.map((v,i) => ({
  id:'q'+i, version:i+1, variant_id:v.id, quantity_unit:v.quantity_unit, spec_revision:v.spec_revision, price_revision:'r'+i,
  quantity:1000, moq:100, factory_unit_price_usd:0.03, factory_calculated_freight_usd:null, domestic_china_freight_usd:null,
  china_freight_usd:null, plate_fee_usd:null, pantone_color_fee_usd:null, sample_cost_usd:null, sample_shipping_usd:null,
  other_fees_usd:null, exchange_rate:150, cost_ratio:0.4, unit_cost_usd:null, total_cost_usd:null, selling_price_jpy:25.5,
  total_billing_jpy:25500, total_billing_tax_jpy:28050, status:'approved', factory_id:'f', factory:{factory_name:'社内専用工場'},
}))
const past = {...quotes[0], id:'past', spec_revision:'past', selling_price_jpy:12.34, total_billing_tax_jpy:13574}
const option = {quote_id:'q0',quantity:1000,quantity_unit:'巻',variant_label:'送付時の仕様',unit_jpy:25.5,net_jpy:25500,tax_jpy:28050}
const item = {product_id:'p1',name:'フィルム',production_days:10,options:[option,{...option,quote_id:'q1',quantity_unit:'kg'}]}
const invoice = {invoice_number:'T-I',issue_date:'2027-01-01',due_date:'2027-01-31',issuer:{name:'架空',address:'合成'}, bank:{},
  lines:[{...option,name:item.name}],subtotal_jpy:25500,tax_rate:10,tax_jpy:2550,total_jpy:28050}

test('工場別の比較で個・巻・kgを混在させず、旧仕様は履歴だけ。採用が揃わない場合は合計を保留', () => {
  const {QuoteBuilder,adoptedByUnit}=isolated<typeof import('../src/components/deals/quote-builder')>('components/deals/quote-builder.tsx')
  const html=renderToStaticMarkup(React.createElement(QuoteBuilder,{deal,products,variants,quotes:[...quotes,{...past,status:'drafting'}]}))
  assert.equal((html.match(/横にスクロールできる数量別比較表/g)||[]).length,2)
  assert.match(html,/1,000 巻/)
  assert.match(html,/1,000 kg/)
  assert.ok(html.includes('¥25.5/巻') && html.includes('¥25.5/kg'))
  assert.ok(html.includes('value="巻:1000"') && html.includes('value="kg:1000"'))
  assert.match(html,/id="quote-row-past".*¥12.34\/巻/)
  assert.doesNotMatch(html,/href="#quote-row-past"|data-quote-id="past"|¥56,100|1,000個/)
  assert.equal(adoptedByUnit(products,variants,quotes).length,2)
  for (const bad of [[quotes[0]],[past,quotes[1]],[...quotes,past],[quotes[0],{...quotes[1],total_billing_tax_jpy:null}]]) {
    assert.equal(adoptedByUnit(products,variants,bad).length,0)
  }
})

test('工場の引渡条件は社内の数量別比較で確認。期限切れは再採用も合計もできず、旧回答には推定値を入れない', () => {
  const {QuoteBuilder, adoptedByUnit} = isolated<typeof import('../src/components/deals/quote-builder')>('components/deals/quote-builder.tsx')
  const withTerms = (valid_until: string) => ({...quotes[0],factory_response:{line:{
    quantity_unit:'巻',quantity:1000,spec_revision:'s0',
    supply_terms:{incoterm:'FCA',named_place:'合成引渡口A',valid_until},
  }}})
  const render = (v: string) => renderToStaticMarkup(React.createElement(QuoteBuilder,{deal,products,variants,quotes:[withTerms(v),quotes[1]]}))
  const current = render('2099-12-31')
  assert.match(current,/href="#quote-row-q0".*FCA 合成引渡口A.*2099-12-31.*日本時間/)
  assert.match(current,/供給条件未確認/)
  assert.equal(adoptedByUnit(products,variants,[withTerms('2099-12-31'),quotes[1]]).length,2)
  const history = render('2000-01-01')
  assert.match(history,/id="quote-row-q0".*FCA 合成引渡口A.*期限切れ・再見積/)
  assert.doesNotMatch(history,/href="#quote-row-q0"|data-quote-id="q0"/)
  assert.equal(adoptedByUnit(products,variants,[withTerms('2000-01-01'),quotes[1]]).length,0)
})

test('新しい依頼だけ各数量のFCA、EXW、指定場所と有効期限を必須表示。旧リンクに初期値を足さない', () => {
  const {RfqResponseForm} = isolated<typeof import('../src/components/external/rfq-response-form')>('components/external/rfq-response-form.tsx',{
    '@/lib/process/package-spec':packageSpec,'@/components/process/artwork-panel':{},
    '@/lib/actions/external-forms':{},'@/components/external/external-form-error':{},
  })
  const render = (required?:boolean) => renderToStaticMarkup(React.createElement(RfqResponseForm,{
    token:'example-only',schemaVersion:2,products:[{id:'p',description:'合成紙カップ',variants:[{
      id:'v',label:'合成仕様',width_mm:null,height_mm:null,depth_mm:null,material:null,print_color_count:null,pcs_per_carton:null,
      requested_quantities:[100,300],quantity_unit:'個',spec_revision:'s',supply_terms_required:required,
    }]}],
  }))
  const fields=render(true)
  assert.equal((fields.match(/data-supply-row=/g)||[]).length,2)
  assert.equal((fields.match(/指定交货地点/g)||[]).length,2)
  assert.equal((fields.match(/type="date"/g)||[]).length,2)
  assert.match(fields,/<select[^>]*required=""[^>]*><option value="" selected="">Select.*<option value="FCA">FCA.*<option value="EXW">EXW/)
  assert.doesNotMatch(render(),/data-supply-row|FCA|EXW|报价有效期/)
})

test('価格入力の表・読み上げ名を単位ごとに分け、旧版の単価は編集・送付候補に含めない', () => {
  const {PriceOfferPanel} = isolated<typeof import('../src/components/process/price-offer-panel')>('components/process/price-offer-panel.tsx')
  const lines=[...quotes,past].map(q=>({...prices.quoteContext(q, variants.find(v=>v.id===q.variant_id)),quoteId:q.id,
    variantId:q.variant_id, productId:'p1', supplier:'社内専用工場',quantity:1000,unitUsd:0.03,feesUsd:0,freightUsd:0,
    sellJpy:q.selling_price_jpy,netJpy:q.total_billing_jpy,taxJpy:q.total_billing_tax_jpy,status:'drafting',locked:false}))
  const props = {dealId:'d',products:[{id:'p1',name:'フィルム',productionDays:10}],lines,offers:[],extras:[],
    defaults:{fx:150,tax:10,ratio:0.4},invoiceIsCurrent:false,viewStep:()=>{}}
  const edit = renderToStaticMarkup(React.createElement(PriceOfferPanel,{...props,readOnly:true}))
  assert.equal((edit.match(/<table/g)||[]).length,2)
  assert.ok(edit.includes('フィルム 1,000巻 工場単価') && edit.includes('フィルム 1,000kg 提示単価'))
  assert.ok(edit.includes('$/kg') && edit.includes('円/巻') && edit.includes('$/行'))
  assert.doesNotMatch(edit,/offer-unit-past|offer-sell-past|1,000個/)
  const review = renderToStaticMarkup(React.createElement(PriceOfferPanel,props))
  assert.match(review,/提示する見積の金額.*仕様0.*仕様1.*以前の仕様.*¥12.34/)
})

test('顧客ページの未選択時は合計・承認を保留。旧リンクにも送付時の仕様・数量・価格を表示', async () => {
  const decision = isolated<typeof import('../src/components/external/offer-decision')>('components/external/offer-decision.tsx')
  const sent = renderToStaticMarkup(React.createElement(decision.OfferDecision,{token:'synthetic',items:[item],taxRate:10}))
  assert.match(sent,/送付時の仕様.*1,000巻.*¥25.5\/巻.*1,000kg.*¥25.5\/kg/)
  assert.match(sent,/あと1商品.*合計（税込）.*—.*disabled=""[^>]*>この内容で承認する/)
  assert.doesNotMatch(sent,/社内専用工場|原価|¥0/)
  const params = Promise.resolve({token:'synthetic'})
  const offerPage = isolated<typeof import('../src/app/external/offer/[token]/page')>('app/external/offer/[token]/page.tsx',{
    '@/components/external/offer-decision':decision,
    '@/lib/actions/price-offer':{loadOffer:()=>({snapshot:{round:1,items:[item],tax_rate:null},status:'approved',choices:['q0']})},
  })
  const offerMarkup = renderToStaticMarkup(await offerPage.default({params}))
  assert.match(offerMarkup,/消費税 未確認.*送付時の仕様.*1,000巻.*¥25.5\/巻.*承認済み/)
  const invoicePage = isolated<typeof import('../src/app/external/invoice/[token]/page')>('app/external/invoice/[token]/page.tsx',{
    '@/components/external/agree-button':isolated('components/external/agree-button.tsx'),
    '@/lib/actions/order-agreement':{loadAgreement:()=>({snapshot:invoice,status:'agreed'})},
  })
  const invoiceMarkup = renderToStaticMarkup(await invoicePage.default({params}))
  assert.match(invoiceMarkup,/送付時の仕様.*1,000巻.*¥25.5\/巻.*¥28,050/)
  assert.doesNotMatch(invoiceMarkup,/社内専用工場|工場単価|この内容で発注する/)
})

test('請求の下書きは不備のある採用行が混ざれば保留。発行後は保存時の明細と税を保持', () => {
  const {InvoicePanel}=isolated<typeof import('../src/components/process/invoice-panel')>('components/process/invoice-panel.tsx')
  const draft={name:item.name, variantName:'現在の仕様', quantity:1000, quantityUnit:'kg' as const, unitJpy:12, netJpy:12000}
  const props={dealId:deal.id, lines:[draft], taxRate:10, issuers:[], today:'2027-01-01', showPrices:()=>{}, legacyMissing:false, readOnly:true}
  const good = renderToStaticMarkup(React.createElement(InvoicePanel,{...props,agreements:[]}))
  assert.match(good,/現在の仕様.*1,000kg.*¥12\/kg.*¥13,200/)
  const incomplete = renderToStaticMarkup(React.createElement(InvoicePanel,{...props,lines:[draft,{...draft,netJpy:null}],agreements:[]}))
  assert.doesNotMatch(incomplete,/請求の明細|¥13,200/)
  const issued = renderToStaticMarkup(React.createElement(InvoicePanel,{...props,agreements:[{
    id:'a',status:'sent',invoiceNumber:'T-I',issueDate:invoice.issue_date,dueDate:invoice.due_date,snapshot:invoice,
  } as unknown as import('../src/lib/actions/order-agreement').AgreementRow]}))
  assert.match(issued,/送付時の仕様.*1,000巻.*¥25.5\/巻.*¥2,550.*¥28,050/)
  assert.doesNotMatch(issued,/現在の仕様|¥13,200/)
})

test('権限・版の拒否時に旧処理への再試行をしない。案内URLと発行引数は保持し、実送信は行わない', async () => {
  const id = '12345678-1234-1234-1234-123456789abc'
  let deny = true, fail = false
  const key='a'.repeat(64)
  const calls: Array<[string,Record<string,unknown>]> = []
  const mocks = {
    './deal-access':{requireSalesAccess:()=>deny?'権限なし':null},
    'next/cache':{revalidatePath:()=>{}},
    '@/lib/supabase/server':{createClient:()=>({rpc:(name:string,payload:Record<string,string>)=>{
      calls.push([name,structuredClone(payload)])
      return fail ? {error:{message:'旧版'}} : {data:{success:true,token:'synthetic',contactEmail:null}}
    }})},
  }
  const {sendPriceOffer}=isolated<typeof import('../src/lib/actions/price-offer')>('lib/actions/price-offer.ts',mocks)
  const {issueOrderInvoice}=isolated<typeof import('../src/lib/actions/order-agreement')>('lib/actions/order-agreement.ts',mocks)
  const issue = ()=>issueOrderInvoice(id,'2027-01-01','2027-01-31',id,key)
  assert.equal((await sendPriceOffer(id,key)).error,'権限なし')
  assert.equal((await issue()).error,'権限なし')
  assert.equal(calls.length,0)
  deny=false
  assert.equal((await sendPriceOffer(id,key)).link,'https://example.invalid/external/offer/synthetic')
  assert.equal((await issue()).link,'https://example.invalid/external/invoice/synthetic')
  const issueRpc='phase1_issue_reviewed_document',base={p_deal_id:id,p_review_key:key}
  assert.deepEqual(calls,[[issueRpc,{...base,p_kind:'offer',p_input:{p_mail_ready:false}}],
    [issueRpc,{...base,p_kind:'agreement',p_input:{p_mail_ready:false,p_issue_date:'2027-01-01',p_due_date:'2027-01-31',p_issuer_id:id}}]])
  fail=true
  assert.equal((await sendPriceOffer(id,key)).error,'旧版')
  assert.equal((await issue()).error,'旧版')
  assert.equal(calls.length,4)
  fail=false
  const terms={choice:'full' as const,freight:'指定配送先まで送料含む',schedule:'顧客と合意した出荷日'}
  const contract=(form:contractTerms.ContractTerms)=>issueOrderInvoice(id,'2027-01-01','2027-01-31',id,key,form)
  for (const missing of ['choice','freight','schedule']) {
    assert.match((await contract({...terms,[missing]:''})).error!,/支払条件・送料・納期/)
  }
  assert.equal(calls.length,4)
  assert.equal((await contract(terms)).link,'https://example.invalid/external/invoice/synthetic')
  assert.deepEqual(calls[4],[issueRpc,{...base,p_kind:'agreement',p_input:{p_mail_ready:false,p_issue_date:'2027-01-01',p_due_date:'2027-01-31',
    p_issuer_id:id,p_mode:'full_prepaid',p_balance:'before_shipment',p_scope:terms.freight,p_schedule:terms.schedule}}])
  assert.match((await sendPriceOffer(id,'')).error!,/宛先/)
  assert.equal(calls.length,5)
})

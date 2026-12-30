import test from 'node:test'
import assert from 'node:assert/strict'
import { PDFDocument, PDFPage } from 'pdf-lib'
import { priceOfferPDF } from '../src/lib/pdf/price-offer'
import { orderInvoicePDF } from '../src/lib/pdf/order-invoice'
import {
  groupPricesByUnit, offerIsOutdated, optionLine, priceUnit, quantityLabel, quoteContext, selectedOfferGross, yen,
  type OfferOption, type OfferSnapshot,
} from '../src/lib/process/offer-format'
import {
  invoiceDetail, invoiceDraftTotals, invoiceIsOutdated, invoiceLineIssues, type InvoiceSnapshot,
} from '../src/lib/process/invoice-format'

const variant = { id:'v', variant_label:'透明フィルム 300mm', spec_revision:'s', quantity_unit:'巻', requested_quantities:[3, 5] }
const quote = { id:'a', variant_id:'v', quantity:3, moq:3, spec_revision:'s', quantity_unit:'巻', price_revision:'r' }
const context = quoteContext(quote, variant)
const option: OfferOption = { quote_id:'a', variant_label:variant.variant_label, quantity_unit:'巻', spec_revision:'s', price_revision:'r',
  quantity:3, unit_jpy:45.01, net_jpy:136, tax_jpy:150 }
const item = { product_id:'p', name:'フィルム', production_days:10, options:[option, {...option, quote_id:'b', quantity:5, net_jpy:226, tax_jpy:249}] }
const second = { product_id:'q', name:'カップ', production_days:12, options:[{quote_id:'c', quantity:1, unit_jpy:1, net_jpy:1, tax_jpy:2}] }
const offer: OfferSnapshot = { revision:'deal-spec', round:1, deal_name:'合成案件', client_name:'合成会社', deal_code:'T', brand:null, tax_rate:10, items:[item] }
const invoice: InvoiceSnapshot = {
  revision:'deal-spec', invoice_number:'T-I1', issue_date:'2027-01-01', due_date:'2027-01-31', deal_name:offer.deal_name,
  deal_code:'T', client_name:offer.client_name, brand:null, notes:null,
  lines:[{name:item.name,...option}], subtotal_jpy:136, tax_rate:10, tax_jpy:14, total_jpy:150,
  issuer:{name:'架空取引先',address:'合成住所',phone:null,email:null,registration_number:null},
  bank:{bank_name:'架空銀行',branch_name:'合成本店',account_type:'普通',account_number:'0000',account_holder:'架空'},
}
const draft = {...context, name:item.name, quantity:3, unitJpy:45.01, netJpy:136}

test('現行条件は版・単位・数量候補・工場回答・最低数量を照合し、旧仕様に現在の名称を付けない', () => {
  assert.deepEqual(context, {quantityUnit:'巻', variantName:variant.variant_label, specRevision:'s', priceRevision:'r', current:true})
  for (const changed of [{spec_revision:'old'}, {quantity_unit:'m'}, {quantity_unit:'pcs'}, {quantity_unit:null}, {quantity:4},
    {quantity:null}, {quantity:0}, {moq:4}, {variant_id:'other'}, {factory_response:{line:{quantity_unit:'kg'}}},
    {factory_response:{line:{quantity_unit:'巻',spec_revision:'old'}}}, {factory_response:{line:{quantity_unit:'巻',quantity:5}}}]) {
    assert.equal(quoteContext({...quote,...changed},variant).current, false)
  }
  assert.equal(quoteContext(quote,null).current,false)
  assert.equal(quoteContext({...quote,spec_revision:'old'},variant).variantName,null)
  assert.equal(quoteContext({id:'legacy',variant_id:'v',quantity:3},{id:'v'}).quantityUnit,'個')
  const legacy={id:'v',spec_revision:'s',quantity_unit:null,requested_quantities:null}
  const legacyQuote={id:'q',variant_id:'v',quantity:3,spec_revision:'s',quantity_unit:'個'}
  assert.equal(quoteContext(legacyQuote,legacy).current,true)
  assert.equal(quoteContext(legacyQuote,{...legacy,requested_quantities:[3]}).current,false)
  assert.equal(quoteContext({...legacyQuote,quantity_unit:'kg'},legacy).current,false)
  assert.equal(priceUnit({...option,quantity_unit:null,requested_quantities:null} as OfferOption),null)
  assert.equal(quoteContext({...quote,factory_response:{line:{quantity_unit:'巻',quantity:3,spec_revision:'s'}}},variant).current,true)
})

test('数量が同じでも単位ごとに分ける。未確認額は0にせず、過去の個数・金額も保持', () => {
  const rows = ['kg','m','巻','個','巻'].map(quantity_unit => ({...option,quantity_unit}))
  const groups = groupPricesByUnit(rows,priceUnit)
  assert.deepEqual(groups.map(g=>[g.unit,g.rows.length]),[['個',1],['巻',2],['m',1],['kg',1]])
  for (const row of rows) {
    const quantity = '3'+row.quantity_unit, amount = '¥45.01/'+row.quantity_unit
    for (const display of [optionLine(row), invoiceDetail({name:item.name,...row})]) {
      assert.ok(display.includes(variant.variant_label) && display.includes(quantity) && display.includes(amount))
    }
  }
  assert.match(optionLine(second.options[0]), /1個.*¥1\/個/)
  assert.match(optionLine({...option, quantity_unit:null}), /単位未確認/)
  assert.match(optionLine({...option,tax_jpy:null}), /税込 未確認/)
  assert.equal(quantityLabel(null,'kg'),'数量未確認')
  assert.equal(yen(0),'¥0')
  assert.equal(yen(null),'未確認')
  assert.equal(yen(NaN),'未確認')
})

test('一部選択・重複・不正な単位・未確認の価格は合計しない。税は選択された小計の合計で1度だけ切上げ', () => {
  const items = [item,second], choices = {p:'a',q:'c'}
  assert.equal(selectedOfferGross(items,choices,10),151)
  assert.equal(selectedOfferGross(items,choices,0),137)
  assert.equal(selectedOfferGross(items,{...choices,p:'b'},10),250)
  const invalidChoices: Record<string, string>[] = [{p:'a'},{p:'b',q:'a'},{p:'c',q:'c'}]
  for (const invalid of invalidChoices) assert.equal(selectedOfferGross(items,invalid,10),null)
  for (const rate of [null,NaN,-1,101]) assert.equal(selectedOfferGross(items,choices,rate),null)
  assert.equal(selectedOfferGross([],{},10),null)
  assert.equal(selectedOfferGross([{...item,options:[option,option]}],choices,10),null)
  for (const patch of [{quantity_unit:'invalid'},{quantity:0},{quantity:1.5},{unit_jpy:NaN},{net_jpy:0}]) {
    assert.equal(selectedOfferGross([{...item,options:[{...option,...patch}]}],choices,10),null)
  }
})

test('採用した行の仕様・価格が変化すれば承認や発行を保留する。送付時の明細は変えない', () => {
  const line = {...draft,quoteId:'a',productId:'p',sellJpy:45.01,taxJpy:150,status:'approved'}
  assert.equal(offerIsOutdated(offer,[line],['a']),false)
  assert.equal(offerIsOutdated(offer,[line]),true)
  assert.equal(invoiceIsOutdated(invoice,[line]),false)
  for (const patch of [{current:false},{priceRevision:'new'},{specRevision:'new'},{netJpy:null},{quantity:5}]) {
    assert.equal(offerIsOutdated(offer,[{...line,...patch}],['a']),true)
    assert.equal(invoiceIsOutdated(invoice,[{...line,...patch}]),true)
  }
  assert.deepEqual(invoiceDraftTotals([draft,{...draft, quantityUnit:'個',quantity:1,netJpy:1,unitJpy:1}],10),{subtotal:137,total:151,tax:14})
  for (const patch of [{current:false},{quantityUnit:null},{quantity:null},{netJpy:null},{unitJpy:null}]) {
    const lines = [draft,{...draft,...patch}]
    assert.equal(invoiceDraftTotals(lines,10),null)
    assert.equal(invoiceLineIssues(lines).length,1)
  }
  assert.equal(invoiceDraftTotals([],10),null)
  assert.equal(invoice.total_jpy,150)
  assert.equal(invoice.lines[0].variant_label,variant.variant_label)
})

test('見積・請求PDFをメモリ内で生成し、保存した仕様・単位・金額を描画して再読込できる', async t => {
  const draw = t.mock.method(PDFPage.prototype,'drawText')
  const issued = await priceOfferPDF(offer,invoice.issue_date,invoice.due_date,'架空')
  const saved = await orderInvoicePDF(invoice)
  const text = draw.mock.calls.map(call=>call.arguments[0]).join('\n')
  assert.ok(text.includes(optionLine(option)))
  assert.ok(text.includes(invoiceDetail(invoice.lines[0])))
  assert.ok(text.includes('¥150'))
  assert.doesNotMatch(text,/工場単価|原価|利益率/)
  for (const bytes of [issued,saved]) assert.equal((await PDFDocument.load(bytes)).getPageCount(),1)
})

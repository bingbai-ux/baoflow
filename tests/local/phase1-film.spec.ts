import {expect,test,type Page} from '@playwright/test'
import {createClient} from '@supabase/supabase-js'
import {createHash,randomUUID as uuid} from 'node:crypto'
import {checkedTarget} from '../../scripts/local-supabase-target.cjs'
import {localRole,watchRendering} from './local-session'

const {url}=checkedTarget(process.env)
if(!/^bao-check-[a-f0-9]{12}$/.test(process.env.BAO_TEST_PROJECT||'')||
   !process.env.NODE_OPTIONS?.includes('local-mailpit-fetch.cjs')||process.env.NEXT_PUBLIC_APP_URL!=='http://127.0.0.1:3200')
  throw Error('Disposable stack and local capture required')
const local=(key:string)=>createClient(url,key,{auth:{persistSession:false,autoRefreshToken:false}})

async function checked<T>(r:PromiseLike<{data:T;error:{message:string}|null}>) {
  const {data,error}=await r
  if(error)throw Error(error.message)
  return data
}
async function width(page:Page) {
  expect(await page.evaluate(()=>document.documentElement.scrollWidth-window.innerWidth)).toBeLessThanOrEqual(1)
  expect(await page.locator('main').evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(1)
}

// 手入力値と保存先の型を別々に確認。希望単位の古いメモは数量や重量の換算に使わない。
const fields={
  layers:'PET12 / PE48',width:320,thickness:60,pitch:165,length:500,weight:9.5,outer:215,core:76.2,
  side:'外巻き',winding:'時計回り（基準面を指定）',view:'操作盤側から時計回り、右送り、ロゴが先頭',
  seal:'内面PE',machine:'合成包装機 F-01、右送り',tape:'左（基準面を指定）',
  tapeDetail:'検出用プライステープ、操作盤側の左端から15mm',splice:1,splicePosition:'先端と末尾の各20mを除く',
  mark:'操作盤側左端、黒、幅4mm',diagram:'F-01 A1、送り矢印と左端を照合',use:'常温の乾燥食品用、1巻ずつ包装',
}
const drawing={number:'F-01',version:'A1',position:'操作盤側から見た送り矢印と左端'}
const extra={label:'耳幅の許容差',value:'0.5',unit:'mm'}
const original={schema_version:1,template:'film',fields,drawing,extra:[extra]}
const alternate={...original,drawing:{...drawing,number:'F-02',version:'B2'},
  fields:{...fields,width:350,weight:10.4,machine:'合成包装機 F-02、右送り',diagram:'F-02 B2、送り矢印と左端を照合'},
  extra:[{...extra,value:'0.3'}]}
const inputs=[
  ['layers','材質構成・各層'],['width','原反幅（mm）'],['thickness','厚み（µm）'],['pitch','印刷ピッチ（mm）'],
  ['length','1巻の長さ（m）'],['weight','1巻の重量（kg）'],['outer','ロール外径（mm）'],['core','紙管内径（mm）'],
  ['view','巻き方向の基準面・送り方向・絵柄の先頭'],['seal','シール面・表裏'],['machine','包装機・機械側の仕様'],
  ['tapeDetail','テープの正式名称・用途・位置基準'],['splice','継ぎ目許容数（1巻）'],['splicePosition','継ぎ目の位置・条件'],
  ['mark','アイマーク位置・色・寸法'],['diagram','工場図面の番号・版・確認事項'],['use','食品用途・使用条件・梱包'],
] as const
const choices=[['side','印刷面'],['winding','巻き方向'],['tape','プライステープ等の位置']] as const

test('スマホからロールフィルムを登録し、図面と数量候補を巻・kgの仕様案別に保存する',async({page,context},testInfo)=>{
  const verifyRender=watchRendering(page)
  test.setTimeout(180000)
  await context.route('**/*',r=>['127.0.0.1','localhost'].includes(new URL(r.request().url()).hostname)?r.continue():r.abort())
  await page.setViewportSize({width:390,height:844})
  const admin=local(process.env.LOCAL_SUPABASE_SERVICE_KEY!)
  const company=uuid(),companyName='合成フィルム商店 '+company.slice(0,8)
  const email='film-'+uuid()+'@example.test',password=uuid()+uuid()
  await checked(admin.from('clients').insert({id:company,company_name:companyName}))
  await checked(admin.from('client_contacts').insert({client_id:company,name:'フィルム係',email:'film-contact-'+company+'@example.test',is_primary:true}))
  const user=await admin.auth.admin.createUser({email,password,email_confirm:true,user_metadata:{display_name:'合成 営業'}})
  if(user.error||!user.data.user)throw Error('Synthetic sales account unavailable')
  await checked(admin.from('profiles').update({role:'sales'}).eq('id',user.data.user.id))
  const staff=local(process.env.LOCAL_SUPABASE_ANON_KEY!)
  const login=await staff.auth.signInWithPassword({email,password})
  if(login.error||!login.data.session)throw Error('Synthetic login unavailable')
  await localRole(page,new Map([['sales',login.data.session]]))('sales')

  // Create exactly one project through the same authenticated UI as staff.
  await page.goto('/deals/new')
  await page.getByRole('button',{name:/既存の取引先/}).click()
  await page.getByLabel('取引先をさがす').fill(companyName)
  await page.getByRole('button',{name:new RegExp(companyName)}).click()
  await page.getByRole('button',{name:'このプロジェクトをつくる',exact:true}).click()
  await expect(page).toHaveURL(/\/deals\/[0-9a-f-]{36}(?:\?.*)?$/)
  const path=new URL(page.url()).pathname,deal=path.split('/').pop()!
  expect(await checked(staff.from('deals').select('id').eq('client_id',company))).toEqual([{id:deal}])
  await page.goto(path+'?step=2')
  await page.getByRole('button',{name:'＋ 商品を追加',exact:true}).first().click()
  const editor=page.locator('#product-editor')
  const button=(name:string)=>editor.getByRole('button',{name,exact:true})
  const fill=(name:string,value:string)=>editor.getByLabel(name,{exact:true}).fill(value)
  const next=(section:string)=>editor.getByRole('button',{name:new RegExp('^次へ.*'+section+'$')}).click()
  const roll=editor.getByRole('region',{name:'ロールフィルム仕様',exact:true})
  const choice=(group:string,name:string)=>roll.getByRole('group',{name:group,exact:true}).getByRole('button',{name,exact:true})
  const template=editor.getByRole('group',{name:'仕様テンプレート'}).getByRole('button',{name:'ロールフィルム',exact:true})
  const unit=(name:string)=>editor.getByRole('group',{name:'見積数量の単位'}).getByRole('button',{name,exact:true})
  const quantities=editor.getByRole('list',{name:'選んだ数量'})
  const manual=editor.getByLabel(/数量を手で入力/)
  const add=async(q:number)=>{
    await manual.fill(String(q))
    await manual.press('Enter')
    await expect(manual).toHaveValue('')
  }
  const list=page.getByRole('list',{name:'登録した商品'})
  const confirmation=()=>checked(staff.rpc('phase1_confirmation_state',{p_deal_id:deal}))
  const checkInputs=async(spec:typeof original)=>{
    await expect(template).toHaveAttribute('aria-pressed','true')
    for(const [key,label] of inputs)await expect(roll.getByRole('textbox',{name:label,exact:true})).toHaveValue(String(spec.fields[key]))
    for(const [key,group] of choices)await expect(choice(group,spec.fields[key])).toHaveAttribute('aria-pressed','true')
    for(const [label,value] of [['図面番号',spec.drawing.number],['図面の版',spec.drawing.version],['参照位置・基準面',spec.drawing.position],
      ['項目名',spec.extra[0].label],['内容',spec.extra[0].value],['単位（任意）',spec.extra[0].unit]]) {
      await expect(editor.getByLabel(label,{exact:true})).toHaveValue(value)
    }
  }

  await template.click()
  await fill('種類・形状の自由記入','ロールフィルム')
  await fill('図面番号',drawing.number)
  await fill('図面の版',drawing.version)
  await fill('参照位置・基準面',drawing.position)
  await button('＋ 個別の仕様を追加').click()
  await fill('項目名',extra.label)
  await fill('内容',extra.value)
  await fill('単位（任意）',extra.unit)
  await fill('厚み（µm）','0')
  await next('数量・配送')
  await expect(editor.locator('#roll-field-thickness')).toBeFocused()
  await expect(roll.getByLabel('厚み（µm）',{exact:true})).toHaveAttribute('aria-invalid','true')
  for(const [key,label] of inputs)await roll.getByRole('textbox',{name:label,exact:true}).fill(String(fields[key]))
  for(const [key,group] of choices)await choice(group,fields[key]).click()
  await checkInputs(original)
  await width(page)
  await roll.evaluate(element=>element.scrollIntoView({block:'start'}))
  await page.screenshot({caret:'initial',path:testInfo.outputPath('film-mobile.png'),animations:'disabled'})
  await next('数量・配送')
  await next('検査・備考')
  await expect(editor.getByRole('alert')).toContainText('見積数量の単位を選んでください')
  await unit('巻').click()
  for(const n of [36,12,24])await add(n)
  await manual.fill('12')
  await button('この数量を追加').click()
  await expect(editor.getByRole('alert')).toContainText('すでに選んでいます')
  await manual.fill('')
  await expect(quantities.getByRole('listitem')).toHaveText([/12巻/,/24巻/,/36巻/])
  await button('船便').click()
  await button('提携の配送業者に頼む').click()
  await width(page)
  await next('検査・備考')
  await button('頼まない').click()
  await button('必要').click()
  await next('入力確認')
  const review=editor.locator('[aria-label="登録内容の確認"]')
  await expect(review).toContainText('12巻 ／ 24巻 ／ 36巻')
  await expect(review).toContainText(fields.machine)
  await expect(review).toContainText(fields.tapeDetail)
  await width(page)
  await button('この内容で登録する').click()
  await expect(editor).toHaveCount(0)
  await expect(list).toContainText('見積数量（巻）')
  await page.reload()
  await expect(list).toContainText('図面 F-01')

  const product=await checked(staff.from('deal_products').select('id,shipping_mode,shipping_arranger,sample_required,food_inspection_required')
    .eq('deal_id',deal).single())
  if(!product)throw Error('保存後にロールフィルムの商品がありません')
  expect(product).toMatchObject({shipping_mode:'sea',shipping_arranger:'partner',sample_required:false,food_inspection_required:true})
  const variants=async()=>{
    const rows=await checked(staff.from('deal_product_variants')
      .select('id,variant_label,spec_revision,quantity_unit,requested_quantities,specification,size_note')
      .eq('product_id',product.id).order('variant_order'))
    if(!rows?.length)throw Error('保存後にロールフィルムの仕様案がありません')
    return rows
  }
  const first=await variants()
  expect(first).toHaveLength(1)
  const base=first[0]
  expect(base).toMatchObject({quantity_unit:'巻',requested_quantities:[12,24,36]})
  expect(base.specification).toEqual(original)
  expect(base.spec_revision).toMatch(/^[a-f0-9-]{36}$/)
  await list.getByRole('button',{name:'1番目の商品を編集',exact:true}).click()
  await checkInputs(original)
  await next('数量・配送')
  await expect(unit('巻')).toHaveAttribute('aria-pressed','true')
  await expect(unit('kg')).toBeDisabled()
  await expect(quantities.getByRole('listitem')).toHaveText([/12巻/,/24巻/,/36巻/])
  await button('やめる').click()

  // No file from the host. This synthetic PNG verifies binding to this variant and revision only.
  const file=await page.screenshot({caret:'initial',type:'png',clip:{x:0,y:0,width:32,height:32},animations:'disabled'})
  const sha256=createHash('sha256').update(file).digest('hex')
  await list.getByLabel(/図面ファイル.*A1/).setInputFiles({name:'film-A1.png',mimeType:'image/png',buffer:file})
  await list.getByRole('button',{name:'図面を登録',exact:true}).click()
  await expect(list.getByRole('button',{name:/図面をダウンロード.*A1/})).toBeVisible()
  const beforeCopy=await confirmation()
  expect(beforeCopy.items).toHaveLength(1)
  expect(beforeCopy.items[0]).toMatchObject({variant_id:base.id,spec_revision:base.spec_revision,quantity_unit:'巻',
    quantities:[12,24,36],specification:original,diagram:{sha256,version:'A1'}})

  // The first “仕様案を追加” duplicates the selected variant under the same product.
  await list.getByRole('button',{name:'＋ 仕様案を追加',exact:true}).click()
  await checkInputs(original)
  await expect(editor.getByLabel('仕様名',{exact:true})).toHaveValue('')
  await fill('仕様名','幅350mm・重量見積')
  await fill('原反幅（mm）',String(alternate.fields.width))
  await fill('1巻の重量（kg）',String(alternate.fields.weight))
  await fill('包装機・機械側の仕様',alternate.fields.machine)
  await fill('工場図面の番号・版・確認事項',alternate.fields.diagram)
  await fill('図面番号',alternate.drawing.number)
  await fill('図面の版',alternate.drawing.version)
  await fill('内容',alternate.extra[0].value)
  await checkInputs(alternate)
  await next('数量・配送')
  await unit('kg').click()
  await expect(editor.getByRole('alert')).toContainText('別単位に換算できません')
  await expect(unit('巻')).toHaveAttribute('aria-pressed','true')
  await expect(quantities.getByRole('listitem')).toHaveText([/12巻/,/24巻/,/36巻/])
  for(const n of [12,24,36])await button('数量 '+n+' を外す').click()
  await expect(quantities).toContainText('未選択')
  await unit('kg').click()
  await expect(unit('kg')).toHaveAttribute('aria-pressed','true')
  for(const n of [420,150,300])await add(n)
  await next('検査・備考')
  await expect(editor).toContainText('配送・サンプル・食品検査は商品共通です')
  await next('入力確認')
  await expect(review).toContainText('150kg ／ 300kg ／ 420kg')
  await expect(review).not.toContainText('12巻 ／ 24巻 ／ 36巻')
  await expect(review).toContainText(alternate.fields.machine)
  await button('この内容で保存する').click()
  await expect(editor).toHaveCount(0)
  const compare=list.getByText('仕様案 2件を比較',{exact:true})
  await expect(compare).toBeVisible()
  await page.reload()
  await compare.press('Enter')
  const table=list.getByRole('table',{name:'仕様と見積数量の比較'})
  const shared=list.getByRole('checkbox',{name:'共通の項目も表示'})
  const widthRow=table.getByRole('row').filter({hasText:'原反幅'})
  await expect(widthRow.getByRole('cell')).toHaveText(['320 mm','350 mm'])
  await expect(list).not.toContainText('【ロール仕様】')
  await expect(table.getByText('巻き方向',{exact:true})).toHaveCount(0)
  await expect(shared).not.toBeChecked()
  await shared.press('Space')
  await expect(table.getByText('巻き方向',{exact:true})).toBeVisible()
  await expect(table.getByText('60 µm',{exact:true})).toHaveCount(2)
  await shared.press('Space')
  await expect(table.getByText('60 µm',{exact:true})).toHaveCount(0)
  await list.getByRole('region',{name:/の比較表$/}).focus()
  await compare.evaluate(element=>element.scrollIntoView({block:'start'}))
  await page.screenshot({path:testInfo.outputPath('film-compare-mobile.png'),animations:'disabled'})
  await expect(list.getByText('数量 12巻 ／ 24巻 ／ 36巻',{exact:true})).toBeVisible()
  await expect(list.getByText('数量 150kg ／ 300kg ／ 420kg',{exact:true})).toBeVisible()
  await expect(list.getByRole('button',{name:/図面をダウンロード.*A1/})).toHaveCount(1)
  await expect(list.getByLabel(/図面ファイル.*B2/)).toHaveCount(1)
  await width(page)

  const saved=await variants()
  expect(saved).toHaveLength(2)
  expect(saved[0]).toEqual(base)
  const copy=saved[1]
  expect(copy).toMatchObject({variant_label:'幅350mm・重量見積',quantity_unit:'kg',requested_quantities:[150,300,420]})
  expect(copy.specification).toEqual(alternate)
  expect(copy.id).not.toBe(base.id)
  expect(copy.spec_revision).toMatch(/^[a-f0-9-]{36}$/)
  expect(copy.spec_revision).not.toBe(base.spec_revision)
  const afterCopy=await confirmation()
  expect(afterCopy.items).toHaveLength(2)
  expect(afterCopy.items[0]).toEqual(beforeCopy.items[0])
  expect(afterCopy.items[1]).toMatchObject({variant_id:copy.id,spec_revision:copy.spec_revision,quantity_unit:'kg',
    quantities:[150,300,420],specification:alternate,diagram:null})
  expect(afterCopy.current).toBe(false)
  const quotes=await checked(staff.from('deal_quotes')
    .select('variant_id,spec_revision,quantity_unit,quantity,status,factory_id,factory_unit_price_usd,selling_price_jpy')
    .eq('deal_id',deal).order('quantity'))
  expect(quotes).toEqual(saved.flatMap(v=>v.requested_quantities.map((quantity:number)=>({
    variant_id:v.id,spec_revision:v.spec_revision,quantity_unit:v.quantity_unit,quantity,status:'drafting',
    factory_id:null,factory_unit_price_usd:null,selling_price_jpy:null,
  }))))

  // Exercise the explicit duplicate button on the second variant without creating a third record.
  const duplicates=list.getByRole('button',{name:'この仕様を複製',exact:true})
  await expect(duplicates).toHaveCount(2)
  await duplicates.nth(1).press('Enter')
  await checkInputs(alternate)
  await expect(editor.getByLabel('仕様名',{exact:true})).toHaveValue('')
  await next('数量・配送')
  await expect(editor.getByRole('alert')).toContainText('仕様を見分ける名前を入力')
  await fill('仕様名','複製後の確認用')
  await next('数量・配送')
  await expect(unit('kg')).toHaveAttribute('aria-pressed','true')
  await expect(quantities.getByRole('listitem')).toHaveText([/150kg/,/300kg/,/420kg/])
  for (const discard of [false,true]) {
    const message = new Promise<string>(resolve=>page.once('dialog',async d=>{
      if(discard)await d.accept()
      else await d.dismiss()
      resolve(d.message())
    }))
    const [prompt]=await Promise.all([message,button('やめる').click()])
    expect(prompt).toBe('入力した内容を捨てて閉じますか？')
    await expect(editor).toHaveCount(discard?0:1)
  }
  expect(await variants()).toEqual(saved)
  expect(await checked(staff.from('deal_products').select('id').eq('deal_id',deal))).toEqual([{id:product.id}])
  expect(await checked(staff.from('rfq_requests').select('id').eq('deal_id',deal))).toEqual([])
  await page.setViewportSize({width:1440,height:980})
  await expect(compare).toBeVisible()
  await expect(table).toBeVisible()
  await compare.evaluate(element=>element.scrollIntoView({block:'start'}))
  await width(page)
  await page.screenshot({caret:'initial',path:testInfo.outputPath('film-desktop.png'),animations:'disabled'})
  verifyRender()
})

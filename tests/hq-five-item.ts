import {expect, type Page} from '@playwright/test'
import type {SupabaseClient} from '@supabase/supabase-js'
import {TEMPLATE_FIELDS} from '../src/lib/process/package-spec'
import {limitDesk} from './hq-five-login'
import {measureTask} from './hq-five-counts'

const origin='http://127.0.0.1:3200'
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
type CupInput={
  deal_id:string
  specification:{fields:Record<string,string|number>;drawing:{number:string;version:string;position:string}}
  quantities:number[]
}

// The disposable seed does not guarantee the two exact master entries.
// A free-text note would leave category_l1 or material empty. Measure setup
// separately and never rename a choice or insert directly into the master.
async function prepareChoices(page:Page,staff:SupabaseClient){
  const [category,material]=await Promise.all([
    staff.from('product_catalog').select('id').eq('level',1).is('parent_id',null).eq('name','紙カップ').maybeSingle(),
    staff.from('product_option_items').select('id').eq('kind','material').eq('name','紙').maybeSingle(),
  ])
  if(category.error||material.error)throw Error('種類と素材の登録状況を確認できません')
  if(category.data&&material.data)return
  await page.goto(origin+'/settings/product-master')
  await expect(page.getByRole('heading',{name:'商品マスター',exact:true})).toBeVisible()
  const finish=measureTask(page,'staff-cup-master-setup')
  if(!category.data){
    await page.getByLabel('新しい種類',{exact:true}).fill('紙カップ')
    await page.getByRole('button',{name:'種類を追加',exact:true}).click()
    await expect(page.getByRole('list',{name:'種類',exact:true})
      .getByRole('button',{name:/^紙カップ\s*（0）$/})).toBeVisible()
  }
  if(!material.data){
    const section=page.getByRole('region',{name:'素材',exact:true})
    await section.getByLabel('新しい素材',{exact:true}).fill('紙')
    await section.getByRole('button',{name:'素材を追加',exact:true}).click()
    await expect(section.getByRole('button',{name:'紙 の名前を変える',exact:true})).toBeVisible()
  }
  await finish()
}

async function cupDesk(page:Page,staff:SupabaseClient,payload:CupInput,invitation:string|null){
  await limitDesk(page.context())
  const {deal_id:dealId,specification:spec,quantities,...terms}=payload
  const here=new URL(page.url())
  if(here.origin!==origin || !uuid.test(dealId) || here.pathname!=='/deals/'+dealId ||
     (staff as unknown as {supabaseUrl:string}).supabaseUrl.replace(/\/$/,'')!=='http://127.0.0.1:56081')
    throw Error('専用の合成案件と営業のログインが必要です')
  expect(terms).toEqual({category_l1:'紙カップ',size_mode:'capacity',capacity_text:'350ml',material:'紙',
    print_color_count:'1色',quantity_unit:'個',sample_required:false,food_inspection_required:true,
    shipping_mode:'sea',shipping_arranger:'partner',accessories:[]})
  expect(quantities).toEqual([100,200,300])
  expect(spec).toMatchObject({schema_version:1,template:'cup',extra:[],fields:{capacity:350,rim:90,packing:'20個箱入り'},
    drawing:{number:'CUP-350',version:'D1',position:'本体正面'}})
  const fields=TEMPLATE_FIELDS.cup.filter(f=>!f.when||spec.fields[f.when[0]]===f.when[1])
  expect(Object.keys(spec.fields).sort()).toEqual(fields.map(f=>f.id).sort())
  const {data:{user},error}=await staff.auth.getUser()
  if(error||!user?.email?.endsWith('@example.test'))throw Error('合成営業担当を確認できません')
  const assignment=await staff.from('deals').select('client_id').eq('id',dealId).eq('sales_user_id',user.id).single()
  const company=assignment.data?.client_id
  if(assignment.error||!uuid.test(company))throw Error('案件の担当先を確認できません')
  const state=async(stale:boolean)=>{
    const result=await staff.rpc('phase1_confirmation_state',{p_deal_id:dealId})
    if(result.error||result.data?.recipientEmail!=='cup-'+company+'@example.test'||result.data.latestId!==invitation||
      result.data.current!==false||result.data.stale!==stale)
      throw Error('合成顧客の仕様と初回依頼の状態を確認できません')
    return result.data.items
  }
  return {dealId,spec,quantities,fields,state}
}

// Keep the one-time catalogue setup before the first enquiry. Reuse the
// visible mobile shortcut; the existing #9 helper reloads this same list.
export async function openFiveIntake(page:Page,staff:SupabaseClient){
  await limitDesk(page.context())
  const {data:{user},error}=await staff.auth.getUser()
  if(page.url()!==origin+'/'||!user?.email?.endsWith('@example.test')||error||
      (staff as unknown as {supabaseUrl:string}).supabaseUrl.replace(/\/$/,'')!=='http://127.0.0.1:56081')
    throw Error('専用の営業画面で登録済みの選択項目を準備してください')
  await prepareChoices(page,staff)
  if(page.url()===origin+'/settings/product-master'){
    await page.getByRole('navigation',{name:'スマホメニュー'}).getByRole('link',{name:'ホーム',exact:true}).click()
  }
  await expect(page).toHaveURL(origin+'/')
  const finish=measureTask(page,'staff-open-leads')
  await page.getByRole('navigation',{name:'スマホメニュー'}).getByRole('link',{name:'リード',exact:true}).click()
  await expect(page).toHaveURL(origin+'/leads')
  await expect(page.getByRole('heading',{name:'リード',exact:true})).toBeVisible()
  await finish()
}

// Enter from the new case under the existing staff login. Only the form
// writes the product. Reopen its saved edition before the first invitation.
export async function registerFiveCup(page:Page,staff:SupabaseClient,payload:CupInput){
  const {dealId,spec,quantities,fields,state}=await cupDesk(page,staff,payload,null)
  expect(await state(false)).toEqual([])
  const path=origin+'/deals/'+dealId
  await expect(page).toHaveURL(path)
  const selector=page.locator('button[aria-controls="case-stages"]')
  const add=page.getByRole('button',{name:'＋ 商品を追加',exact:true})
  await expect(selector).toBeVisible()
  if(!await add.isVisible()){
    await selector.click()
    await page.getByRole('list',{name:'工程の進み具合'}).locator('button[data-stage="2"]').click()
    await expect(page).toHaveURL(path+'?step=2')
  }
  await expect(add).toBeVisible()
  const editor=page.locator('#product-editor')
  const button=(name:string)=>editor.getByRole('button',{name,exact:true})
  const next=(part:string)=>editor.getByRole('button',{name:new RegExp('^次へ.*'+part+'$')}).click()
  const choice=(group:string,name:string)=>editor.getByRole('group',{name:group,exact:true})
    .getByRole('button',{name,exact:true})
  const finish=measureTask(page,'staff-register-cup')
  await add.click()
  await choice('仕様テンプレート','紙カップ').click()
  for(const f of fields){
    const name=f.label+(f.unit?'（'+f.unit+'）':'')
    const value=String(spec.fields[f.id])
    if(f.type==='choice')await editor.getByRole('combobox',{name,exact:true}).selectOption({label:value})
    else await editor.getByRole('textbox',{name,exact:true}).fill(value)
  }
  await editor.getByText('図面の参照先',{exact:true}).click()
  await editor.getByLabel('図面番号',{exact:true}).fill(spec.drawing.number)
  await editor.getByLabel('図面の版',{exact:true}).fill(spec.drawing.version)
  await editor.getByLabel('参照位置・基準面',{exact:true}).fill(spec.drawing.position)
  await choice('種類','紙カップ').click()
  await choice('素材','紙').click()
  await choice('印刷の色数','1色').click()
  await choice('大きさの決め方','入る量で指定').click()
  await editor.getByLabel('入る量の自由記入',{exact:true}).fill('350ml')
  await next('数量・配送')
  await expect(choice('見積数量の単位','個')).toHaveAttribute('aria-pressed','true')
  for(const quantity of quantities){
    await editor.getByLabel(/数量を手で入力/).fill(String(quantity))
    await button('この数量を追加').click()
  }
  await button('船便').click()
  await button('提携の配送業者に頼む').click()
  await next('検査・備考')
  await button('頼まない').click()
  await button('必要').click()
  await next('入力確認')
  const review=editor.locator('[aria-label="登録内容の確認"]')
  await expect(review).toContainText('20個箱入り')
  await expect(review).toContainText('100個 ／ 200個 ／ 300個')
  await button('この内容で登録する').click()
  await expect(editor).toHaveCount(0)
  const row=page.getByRole('list',{name:'登録した商品'}).locator('[data-product-id]')
  await expect(row).toHaveCount(1)
  await expect(row).toContainText('図面 CUP-350')
  await finish()

  const productId=await row.getAttribute('data-product-id')
  if(!productId||!uuid.test(productId))throw Error('保存した商品番号を確認できません')
  return savedCup(staff,payload,productId,await state(false))
}

async function savedCup(staff:SupabaseClient,payload:CupInput,productId:string,items:unknown){
  const {deal_id:dealId,specification:spec,quantities}=payload
  const product=await staff.from('deal_products').select('id,category_l1,shipping_arranger').eq('deal_id',dealId).single()
  expect(product.error).toBeNull()
  expect(product.data).toEqual({id:productId,category_l1:'紙カップ',shipping_arranger:'partner'})
  const variant=await staff.from('deal_product_variants').select('id,spec_revision,specification,requested_quantities')
    .eq('product_id',productId).single()
  const variantId=variant.data?.id,revision=variant.data?.spec_revision
  if(variant.error||!uuid.test(variantId)||!uuid.test(revision))throw Error('保存した品種と版を確認できません')
  expect(variant.data?.specification).toEqual(spec)
  expect(variant.data?.requested_quantities).toEqual(quantities)
  expect(items).toMatchObject([{variant_id:variantId,spec_revision:revision,specification:spec,
    quantities,quantity_unit:'個',material:'紙',print_color_count:'1色',accessories:[],size_mode:'capacity',
    capacity_text:'350ml',shipping_mode:'sea',sample_required:false,food_inspection_required:true,diagram:null}])
  return {productId,variantId:String(variantId),spec_revision:String(revision)}
}

// Keep the stale-write rejection between the two real edits in the caller.
// The invitation is still pending, and must remain stale even after restoring 90.
export async function editFiveCup(page:Page,staff:SupabaseClient,payload:CupInput,
  previous:Awaited<ReturnType<typeof registerFiveCup>>,invitation:string,rim:92|90){
  if(!uuid.test(invitation)||!uuid.test(previous.productId)||(rim!==92&&rim!==90))
    throw Error('初回依頼と編集対象の紙カップが必要です')
  const {dealId,spec,state}=await cupDesk(page,staff,payload,invitation)
  const changed={...payload,specification:{...spec,fields:{...spec.fields,rim:92}}}
  const restore=rim===90
  const before=await savedCup(staff,restore?changed:payload,previous.productId,await state(restore))
  expect(before).toEqual(previous)
  const path=origin+'/deals/'+dealId
  const finish=measureTask(page,restore?'staff-restore-cup-rim':'staff-edit-cup-rim')
  if(page.url()===path+'?step=3'){
    await page.locator('button[aria-controls="case-stages"]').click()
    await page.getByRole('list',{name:'工程の進み具合'}).locator('button[data-stage="2"]').click()
  }
  if(![path,path+'?step=2'].includes(page.url()))throw Error('同一案件の商品画面が必要です')
  const row=page.getByRole('list',{name:'登録した商品'}).locator('[data-product-id]')
  await expect(row).toHaveAttribute('data-product-id',previous.productId)
  await row.getByRole('button',{name:'1番目の商品を編集',exact:true}).click()
  const editor=row.locator('#product-editor')
  const input=editor.getByRole('textbox',{name:'口径（mm）',exact:true})
  await expect(input).toHaveValue(restore?'92':'90')
  await input.fill(String(rim))
  await editor.getByRole('navigation',{name:'商品入力の手順'}).getByRole('button',{name:/入力確認$/}).click()
  const review=editor.locator('[aria-label="登録内容の確認"]')
  await expect(review).toContainText('口径 '+rim+'mm')
  await expect(review).toContainText('100個 ／ 200個 ／ 300個')
  await editor.getByRole('button',{name:'この内容で保存する',exact:true}).click()
  await expect(editor).toHaveCount(0)
  await expect(row).toHaveAttribute('data-product-id',previous.productId)
  const diameter=row.locator('dl div').filter({has:page.getByText('口径',{exact:true})}).locator('dd')
  await expect(diameter).toHaveText(rim+' mm')
  await finish()
  const after=await savedCup(staff,restore?payload:changed,previous.productId,await state(true))
  expect(after.variantId).toBe(previous.variantId)
  expect(after.spec_revision).not.toBe(previous.spec_revision)
  return after
}

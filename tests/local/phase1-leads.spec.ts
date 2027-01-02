import { test, expect } from '@playwright/test'
import { createClient } from '@supabase/supabase-js'
import { randomUUID } from 'node:crypto'
import { checkedTarget } from '../../scripts/local-supabase-target.cjs'
import { localRole } from './local-session'
import { leadToProject } from './phase1-leads-flow'

const {url}=checkedTarget(process.env)
// Restrictive foreign keys deliberately retain audit and attribution history.
// These tests must run on a brand-new disposable fixture only, never a persistent local DB.
if (!/^bao-check-[a-f0-9]{12}$/.test(process.env.BAO_TEST_PROJECT||'')) throw Error('Run lead tests with --isolated')
const create=(key:string)=>createClient(url,key,{auth:{persistSession:false,autoRefreshToken:false}})
const admin=create(process.env.LOCAL_SUPABASE_SERVICE_KEY!)
const sessionClient=()=>create(process.env.LOCAL_SUPABASE_ANON_KEY!)
type Db=typeof admin
async function account(role:'sales'|'admin'|'client'|'factory'|'logistics',clientId?:string) {
  const email=`leads-${randomUUID()}@example.test`,password=randomUUID()+randomUUID()
  const created=await admin.auth.admin.createUser({email,password,email_confirm:true,user_metadata:{display_name:'検証 '+role}})
  if (created.error || !created.data.user) throw Error('Synthetic account unavailable')
  const id=created.data.user.id
  const saved=await admin.from('profiles').update({role,client_id:clientId ?? null}).eq('id',id)
  if (saved.error) throw Error('Synthetic role unavailable')
  const db=sessionClient()
  const login=await db.auth.signInWithPassword({email,password})
  if (login.error || !login.data.session) throw Error('Synthetic login unavailable')
  return {db,id,session:login.data.session}
}
async function customer() {
  const id=randomUUID(), name='架空カフェ '+id
  const result=await admin.from('clients').insert({id,company_name:name})
  if (result.error) throw Error('Synthetic customer unavailable')
  return {id,name}
}
function submit(db:Db,input:Record<string,string>,id:string=randomUUID()) {
  return db.rpc('save_sales_lead_v1',{p_request_id:id,p_input:input})
}
async function save(db:Db,input:Record<string,string>,id?:string) {
  const {data,error}=await submit(db,input,id)
  if (error || !data) throw Error('Lead command failed '+input.action+' '+(error?.code || 'no response')+' '+(error?.message || ''))
  return data as {lead_id:string;version:number;deal_id:string|null}
}
const terms={
  action:'terms',coverage:'first',starts_on:'2020-01-01',ends_on:'2099-12-31',rate:'3.75',
  tax_basis:'excluding',freight_basis:'including',exclusions:'値引き',earned_when:'入金時',
  cancelled_when:'返金分を除外',payment_terms:'翌月末',evidence:'検証契約書 版A',
}

test('390pxのリード受付から商談・紙カップ案件作成、PCで紹介条件・候補と取消の履歴を確認',async({page,context})=>{
  await context.route('**/*',route=>['127.0.0.1','localhost'].includes(new URL(route.request().url()).hostname)?route.continue():route.abort())
  const client=await customer(), staff=await account('sales'), external=await account('client',client.id)
  const sessions=new Map<string,unknown>([['staff',staff.session],['customer',external.session]])
  const role=localRole(page,sessions)
  await role('staff')
  await page.setViewportSize({width:390,height:844})
  const title='カップ相談 '+client.id.slice(0,8), contactId=randomUUID(),brandId=randomUUID()
  expect((await admin.from('client_contacts').insert({id:contactId,client_id:client.id,name:'検証ご担当',is_primary:true})).error).toBeNull()
  expect((await admin.from('brands').insert({id:brandId,client_id:client.id,name:'検証ブランド'})).error).toBeNull()
  const {leadId,dealId}=await leadToProject(page,{clientId:client.id,company:client.name,title,contactId,brandId,deliveryDate:'2027-01-30'})
  const saved=await staff.db.from('deals').select('id,client_id,sales_user_id,contact_id,brand_id,desired_delivery_date').eq('client_id',client.id)
  expect(saved.data).toEqual([{id:dealId,client_id:client.id,sales_user_id:staff.id,contact_id:contactId,brand_id:brandId,desired_delivery_date:'2027-01-30'}])
  await page.goto('/leads')
  await page.getByRole('searchbox',{name:'リードを検索'}).fill(title)
  await page.getByRole('table').getByRole('link',{name:new RegExp(title)}).click()
  await expect(page).toHaveURL(new RegExp('/leads/'+leadId+'$'))
  await expect(page.getByRole('region',{name:'関連案件'})).toContainText('営業支援あり')
  expect(await page.locator('#main-content').evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true)
  await page.setViewportSize({width:1366,height:900})
  const dialog=page.getByRole('dialog')
  await page.getByRole('button',{name:'紹介条件を記録',exact:true}).focus()
  await page.keyboard.press('Enter')
  await expect(dialog.getByLabel('報酬率',{exact:false})).toHaveValue('')
  for (const name of ['coverage','tax_basis','freight_basis'] as const) await dialog.locator(`select[name="${name}"]`).selectOption(terms[name])
  for (const name of ['starts_on','ends_on','rate','exclusions','earned_when','cancelled_when','payment_terms','evidence'] as const) {
    await dialog.locator(`input[name="${name}"]`).fill(terms[name])
  }
  await dialog.getByRole('button',{name:'紹介条件を記録',exact:true}).click()
  const area=page.getByRole('region',{name:'紹介条件'})
  await expect(area).toContainText('3.75%')
  await area.getByText('報酬の見込みを試算する').click()
  await area.getByLabel('契約上の対象額（円）').fill('1000000')
  await expect(area.getByRole('status')).toHaveText('試算額 37,500円')
  await page.getByRole('button',{name:'第1版で報酬候補に追加',exact:true}).click()
  await dialog.getByLabel('この受注を対象とする根拠').fill('検証用初回注文')
  await dialog.getByRole('button',{name:'報酬候補に追加',exact:true}).click()
  await expect(page.getByText('受注前の候補です。契約後に対象期間を照合します。')).toBeVisible()
  await page.getByRole('button',{name:'報酬候補を取り消し',exact:true}).click()
  await dialog.getByLabel('対象を取り消す理由').fill('確認のため取り下げ')
  await dialog.getByRole('button',{name:'報酬候補を取り消し',exact:true}).click()
  await expect(page.getByRole('region',{name:'商談の履歴'})).toContainText('確認のため取り下げ')
  const current=await staff.db.from('sales_lead_deals').select('term_revision,channel').eq('deal_id',dealId).single()
  expect(current.data).toEqual({term_revision:null,channel:'assisted'})
  await role('customer')
  await page.goto('/leads/'+leadId)
  await expect(page).not.toHaveURL(/\/leads/)
  await expect(page.getByText('検証契約書 版A',{exact:false})).toHaveCount(0)
})

test('同一要求・同時更新・別会社・失注と復帰・既存案件との関連・紹介版固定・締結実績・越権を隔離DBで確認',async()=>{
  const company=await customer(), other=await customer()
  const staff=await account('sales'),second=await account('admin'),outside=await account('client',company.id)
  const db=staff.db
  const normal={owner_id:staff.id,next_action:'要件を確認',due_on:'2027-01-12'}
  const open={action:'open',company_name:company.name,client_id:company.id,title:'春のカップ',source:'referral',
    partner:'検証紹介元',introduced_on:'2026-01-01',...normal}
  const request=randomUUID()
  const both=await Promise.all([save(db,open,request),save(db,open,request)])
  expect(both[0]).toEqual(both[1])
  const lead=both[0].lead_id
  const v=(version:number,lead_id=lead)=>({lead_id,version:String(version)})
  expect((await submit(db,{...open,title:'変更'},request)).error).toBeTruthy()
  expect((await submit(second.db,open,request)).error).toBeTruthy()
  expect((await submit(db,{...open,title:'春　のカップ'})).error).toBeTruthy()
  expect((await submit(db,{...open,title:'別会社',client_id:other.id})).error).toBeTruthy()
  expect((await submit(db,{...open,title:'社外',owner_id:outside.id})).error).toBeTruthy()
  expect((await submit(db,{...open,title:'不正',acquisition_yen:'2.5'})).error).toBeTruthy()
  expect((await submit(db,{...open,title:'未定',partner:''})).error).toBeTruthy()
  const start={action:'start',...normal,note:'商談開始',owner_id:second.id}
  const competing=await Promise.all([submit(db,{...v(1),...start}),submit(db,{...v(1),...start})])
  expect(competing.filter(x=>!x.error)).toHaveLength(1)
  await save(db,{...v(2),action:'lose',note:'予算が合わない'})
  const readPhase=async()=> {
    const row=await db.from('sales_lead_queue').select('phase').eq('id',lead).single()
    if (row.error) throw Error(row.error.code)
    return row.data.phase
  }
  expect(await readPhase()).toBe('lost')
  expect((await submit(db,{...v(3),...terms})).error).toBeTruthy()
  await save(db,{...v(3),action:'reopen',...normal,note:'再相談',owner_id:second.id})
  expect(await readPhase()).toBe('opportunity')
  const wrongContact=randomUUID()
  expect((await admin.from('client_contacts').insert({id:wrongContact,client_id:other.id,name:'他社担当'})).error).toBeNull()
  const project={action:'project',client_id:company.id,channel:'self',deal_name:'カップ'}
  expect((await submit(db,{...v(4),...project,client_id:other.id})).error).toBeTruthy()
  expect((await submit(db,{...v(4),...project,contact_id:wrongContact})).error).toBeTruthy()
  // Force a failure after create_project_v1. Its project and history must roll back together.
  expect((await submit(db,{...v(4),...project,channel:'unexpected'})).error).toBeTruthy()
  expect((await db.from('deals').select('id').eq('client_id',company.id)).data).toEqual([])
  const id=randomUUID()
  const linked=await save(db,{...v(4),...project},id)
  expect(await save(db,{...v(4),...project},id)).toEqual(linked)
  const deal_id=linked.deal_id!
  expect((await db.from('deals').select('id,sales_user_id').eq('client_id',company.id)).data).toEqual([{id:deal_id,sales_user_id:second.id}])
  expect((await db.from('deal_status_history').select('deal_id').eq('deal_id',deal_id)).data).toHaveLength(1)
  expect(await readPhase()).toBe('deal')
  expect((await submit(db,{...v(5),...terms,rate:'100.01'})).error).toBeTruthy()
  await save(db,{...v(5),...terms})
  const another=(await save(db,{...open,title:'別の企画'})).lead_id
  await save(db,{...v(1,another),...start})
  const link={action:'link',channel:'assisted',client_id:company.id}
  expect((await submit(db,{...v(2,another),...link,deal_id})).error).toBeTruthy()
  const otherDeal=await db.rpc('create_project_v1',{p_request_id:randomUUID(),p_payload:{client_id:other.id,deal_name:'別の会社'}})
  expect(otherDeal.error).toBeNull()
  expect((await submit(db,{...v(2,another),...link,deal_id:otherDeal.data.dealId})).error).toBeTruthy()
  const existing=await db.rpc('create_project_v1',{p_request_id:randomUUID(),p_payload:{client_id:company.id,deal_name:'既存案件'}})
  expect(existing.error).toBeNull()
  const secondDeal=existing.data.dealId as string
  await save(db,{...v(2,another),...link,deal_id:secondDeal})
  await save(db,{...v(3,another),...terms})
  const candidate={action:'candidate',revision:'1',note:'初回注文の確認'}
  const race=await Promise.all([
    submit(db,{...v(6),...candidate,deal_id}),
    submit(db,{...v(4,another),...candidate,deal_id:secondDeal}),
  ])
  expect(race.filter(r=>!r.error)).toHaveLength(1)
  const winner=race[0].error ? {id:another,version:5,target:secondDeal} : {id:lead,version:7,target:deal_id}
  const at=(n:number)=>v(winner.version+n,winner.id)
  await save(db,{...at(0),...terms,rate:'8.25',coverage:'including_repeats'})
  expect((await db.from('sales_lead_deals').select('term_revision').eq('deal_id',winner.target).single()).data?.term_revision).toBe(1)
  expect((await db.from('sales_referral_terms').select('rate_bps').eq('lead_id',winner.id).order('revision')).data).toEqual([{rate_bps:375},{rate_bps:825}])
  expect((await submit(db,{...at(1),...candidate,deal_id:winner.target,revision:'2'})).error).toBeTruthy()
  await save(db,{...at(1),action:'cancel_candidate',deal_id:winner.target,revision:'1',note:'契約を再確認'})
  expect((await submit(db,{...at(2),...candidate,deal_id:winner.target})).error).toBeTruthy()
  await save(db,{...at(2),action:'retire',note:'有効期間の確認'})
  expect((await submit(db,{...at(3),...candidate,deal_id:winner.target,revision:'2'})).error).toBeTruthy()
  expect((await db.from('sales_leads').update({title:'変更'}).eq('id',lead)).error).toBeTruthy()
  expect((await db.from('sales_referral_terms').update({rate_bps:0}).eq('lead_id',winner.id)).error).toBeTruthy()
  expect((await db.from('sales_lead_events').select('request').eq('lead_id',lead)).error).toBeTruthy()
  for (const restricted of [outside.db,(await account('factory')).db,(await account('logistics')).db,sessionClient()]) {
    for (const [table,column] of [['sales_leads','id'],['sales_referral_terms','revision'],['sales_lead_events','version'],['sales_lead_cases','deal_id'],['sales_lead_deals','deal_id'],['sales_lead_queue','id'],['sales_lead_options','id']]) {
      const result=await restricted.from(table).select(column)
      expect(result.error?.code==='42501' || result.data?.length===0).toBeTruthy()
    }
    expect((await submit(restricted,open,request)).error).toBeTruthy()
  }
  // Projection fixtures only. No new agreement is ever created through an LMS command.
  const before=(await db.from('sales_leads').select('version').eq('id',lead).single()).data!.version as number
  const agreement=(deal_id:string)=>({
    deal_id,seq:1,invoice_number:'synthetic-'+randomUUID(),token:randomUUID(),status:'agreed',agreed_at:new Date().toISOString(),
    issue_date:'2026-12-01',due_date:'2027-01-31',snapshot:{},expires_at:'2030-01-01T00:00:00Z',
  })
  expect((await admin.from('order_agreements').insert(agreement(deal_id))).error?.code).toBeUndefined()
  expect(await readPhase()).toBe('contract')
  expect((await submit(db,{...v(before),action:'lose',note:'誤った失注記録'})).error).toBeTruthy()
  const repeat=await save(db,{...v(before),...project,deal_name:'継続発注'})
  expect((await admin.from('order_agreements').insert(agreement(repeat.deal_id!))).error?.code).toBeUndefined()
  expect(await readPhase()).toBe('repeat')
  const timeline=await db.from('sales_lead_events').select('version,action,owner_id').eq('lead_id',lead).order('version')
  expect(timeline.data?.map(ev=>ev.version)).toEqual(Array.from({length:before+1},(_,i)=>i+1))
  expect(timeline.data?.[1].owner_id).toBe(second.id)
})

test('失注前に報酬候補を解消し、取引先変更後も元の版だけ訂正できる',async()=>{
 const company=await customer(),other=await customer(),staff=await account('sales')
 const db=staff.db
 const normal={owner_id:staff.id,next_action:'確認',due_on:'2027-01-18'}
 const l=await save(db,{action:'open',company_name:company.name,client_id:company.id,title:'初回',source:'referral',partner:'検証元',introduced_on:'2026-01-01',...normal})
 const v=(i:number)=>({lead_id:l.lead_id,version:String(i)})
 await save(db,{action:'start',...v(1),...normal,note:'開始'})
 const deal=await save(db,{action:'project',...v(2),client_id:company.id,channel:'self',deal_name:'検証'})
 const id=deal.deal_id!
 await save(db,{...terms,...v(3)})
 await save(db,{action:'candidate',...v(4),deal_id:id,revision:'1',note:'紹介'})
 const lost=await submit(db,{...v(5),action:'lose',note:'失注'})
 expect(lost.error?.message).toContain('報酬候補')
 const changed=await admin.from('deals').update({client_id:other.id}).eq('id',id)
 expect(changed.error).toBeNull()
 const wrongVersion=await submit(db,{...v(5),action:'cancel_candidate',deal_id:id,revision:'2',note:'別版'})
 expect(wrongVersion.error).toBeTruthy()
 const oldCase=await db.from('sales_lead_cases').select('mismatched,deal_name,term_revision').eq('lead_id',l.lead_id).single()
 expect(oldCase.data).toMatchObject({mismatched:true,deal_name:null,term_revision:1})
 const remove=await submit(db,{...v(5),action:'cancel_candidate',deal_id:id,revision:'1',note:'元の紹介記録を取消'})
 expect(remove.error).toBeNull()
 expect(remove.data?.version).toBe(6)
 const corrected=await db.from('sales_lead_cases').select('mismatched,deal_name,term_revision').eq('lead_id',l.lead_id).single()
 expect(corrected.data).toMatchObject({mismatched:true,deal_name:null,term_revision:null})
 expect((await submit(db,{...v(6),action:'candidate',deal_id:id,revision:'1',note:'再追加'})).error).toBeTruthy()
})

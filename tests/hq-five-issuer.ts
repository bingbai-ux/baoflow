import { isDeepStrictEqual as same } from 'node:util'
import { expect, type Page } from '@playwright/test'
import type { SupabaseClient } from '@supabase/supabase-js'
import { measureTask } from './hq-five-counts'
import { limitDesk } from './hq-five-login'

const origin = 'http://127.0.0.1:3200'
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
const fields = [
  ['name', '会社名（必須）', '試験用発行元'],
  ['postal_code', '郵便番号', '0000000'],
  ['address', '住所', '検証のみ'],
  ['phone', '電話', '0000000000'],
  ['email', 'メール', 'sales@example.test'],
  ['registration_number', 'インボイス登録番号（T + 数字13桁）', 'T0000000000000'],
  ['bank_name', '銀行名', '検証専用銀行'],
  ['branch_name', '支店名', '試験支店'],
  ['account_type', '口座種別', '普通'],
  ['account_number', '口座番号', '0000000'],
  ['account_holder', '口座名義', 'TEST'],
] as const
type Issuer = Record<typeof fields[number][0], string>

// The original paper-cup agreement selects this ID explicitly. Leave the
// default and every existing company untouched, even on a second visit.
export async function prepareIssuer(page: Page, staff: SupabaseClient, issuer: Issuer): Promise<{id: string}> {
  let stage = '専用端末と合成の営業担当'
  try {
    await limitDesk(page.context())
    if (page.url() !== origin + '/' ||
        (staff as unknown as {supabaseUrl:string}).supabaseUrl.replace(/\/$/, '') !== 'http://127.0.0.1:56081' ||
        !same(issuer, Object.fromEntries(fields.map(([key,,value]) => [key, value])))) throw Error()
    const { data: { user }, error } = await staff.auth.getUser()
    if (error || !user?.email?.startsWith('cup-') || !user.email.endsWith('@example.test') ||
        !uuid.test(user.email.slice(4, -'@example.test'.length))) throw Error()
    const profile = await staff.from('profiles').select('role').eq('id', user.id).single()
    if (profile.error || profile.data?.role !== 'sales') throw Error()

    async function companies() {
      const result = await staff.from('issuer_companies').select('id,is_default,archived_at,updated_at', {count:'exact'}).order('id')
      if (result.error || result.data.length !== result.count ||
          result.data.filter(c => c.is_default && c.archived_at === null).length !== 1) throw Error()
      return result.data
    }
    async function existing() {
      const {data, error} = await staff.from('issuer_companies')
        .select('id,name,postal_code,address,phone,email,registration_number,bank_name,branch_name,account_type,account_number,account_holder,is_default,archived_at,logo_data,stamp_data')
        .eq('name', issuer.name).maybeSingle()
      if (error) throw Error()
      if (!data) return null
      const {id, ...record} = data
      if (!uuid.test(id) || !same(record, {...issuer, is_default:false, archived_at:null, logo_data:null, stamp_data:null})) throw Error()
      return id
    }

    stage = '既定会社と同名登録の確認'
    const before = await companies(), prior = await existing()
    const menu = page.getByRole('navigation', {name:'スマホメニュー'})
    const finish = measureTask(page, prior ? 'staff-check-issuer' : 'staff-add-issuer')
    await menu.getByRole('button', {name:'その他', exact:true}).click()
    await page.getByRole('dialog', {name:'メニュー', exact:true}).getByRole('link', {name:'設定', exact:true}).click()
    await expect(page).toHaveURL(origin + '/settings')
    await page.locator('main#main-content').getByRole('link', {name:/^発行元の会社/}).click()
    await expect(page).toHaveURL(origin + '/settings/companies')
    await expect(page.getByRole('heading', {name:'発行元の会社', exact:true})).toBeVisible()
    stage = '既存の発行元一覧'
    const list = page.getByRole('list', {name:'会社', exact:true})
    await expect(list.getByRole('listitem')).toHaveCount(before.length)
    if (!prior) {
      stage = '合成会社を追加'
      await page.getByRole('button', {name:'＋ 会社を追加', exact:true}).click()
      const form = page.getByRole('form', {name:'会社を追加', exact:true})
      for (const [,label,value] of fields) {
        stage = '発行元の入力・' + label
        const field = form.getByLabel(label, {exact:true})
        await expect(field).toHaveValue('')
        await field.fill(value)
        await expect(field).toHaveValue(value)
      }
      if (page.url() !== origin + '/settings/companies' || !same(before, await companies())) throw Error()
      stage = '発行元の初回登録'
      await form.getByRole('button', {name:'この内容で保存する', exact:true}).click()
      await expect(form).toHaveCount(0, {timeout:20000})
    }

    stage = '保存済みの全項目と既定会社の再照合'
    const card = list.getByRole('listitem').filter({has:page.getByText(issuer.name, {exact:true})})
    await expect(card).toContainText('登録番号 ' + issuer.registration_number + ' ・ 角印なし ・ ' + issuer.address)
    await expect(card.getByRole('button', {name:'既定にする', exact:true})).toBeVisible()
    const id = await existing(), after = await companies()
    if (!id || (prior && prior !== id) || after.length !== before.length + (prior ? 0 : 1) ||
        !same(before, prior ? after : after.filter(c => c.id !== id))) throw Error()
    stage = '営業のホームへ戻る'
    await menu.getByRole('link', {name:'ホーム', exact:true}).click()
    await expect(page).toHaveURL(origin + '/')
    await expect(page.locator('header.work-top')).toBeVisible()
    await finish()
    return {id}
  } catch {
    throw Error('合成発行元の準備を停止しました。' + stage)
  }
}

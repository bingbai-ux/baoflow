import { expect, type Page } from '@playwright/test'
import { checkedTarget } from '../../scripts/local-supabase-target.cjs'

// Reusable opening for a complete local paper-cup journey. Only the disposable stack is allowed.
export async function leadToProject(page: Page, input: {
  clientId: string; company: string; title: string; contactId?: string; brandId?: string; deliveryDate?: string
}) {
  checkedTarget(process.env)
  if (!/^bao-check-[a-f0-9]{12}$/.test(process.env.BAO_TEST_PROJECT || '')) throw Error('Disposable lead fixture required')
  await page.goto('/leads')
  await expect(page.getByRole('heading',{name:'リード',exact:true})).toBeVisible()
  const dialog=page.getByRole('dialog')
  const button=(name:string)=>page.getByRole('button',{name,exact:true})
  const submit=(name:string)=>dialog.getByRole('button',{name,exact:true}).click()
  await button('リードを登録').click()
  await dialog.getByLabel('会社名',{exact:true}).fill(input.company)
  await dialog.getByLabel('登録済み取引先との関係').selectOption(input.clientId)
  await dialog.getByLabel('相談名',{exact:true}).fill(input.title)
  await dialog.getByLabel('流入元').selectOption('referral')
  await dialog.getByLabel('紹介元',{exact:true}).fill('検証紹介会社')
  await dialog.getByLabel('紹介・受付日').fill('2026-01-03')
  await dialog.getByLabel('次にすること',{exact:true}).fill('紙カップの用途を確認')
  await dialog.getByLabel('対応期限',{exact:true}).fill('2027-01-04')
  await submit('リードを登録')
  await expect(page).toHaveURL(/\/leads\/[a-f0-9-]{36}$/)
  const leadId=new URL(page.url()).pathname.split('/').pop()!
  await button('商談を開始').click()
  await dialog.getByLabel('初回の商談内容').fill('温かい飲み物用のカップを相談')
  await dialog.getByLabel('次にすること').fill('容量を確認して見積へ')
  await submit('商談を開始')
  await expect(dialog).toHaveCount(0)
  await expect(page.getByRole('region',{name:'次の対応'})).toContainText('容量を確認して見積へ')
  await button('案件を作成').click()
  await expect(dialog.getByLabel('案件名',{exact:true})).toHaveValue(input.title)
  if (input.contactId) await dialog.getByLabel('案件の連絡先').selectOption(input.contactId)
  if (input.brandId) await dialog.getByLabel('案件のブランド').selectOption(input.brandId)
  if (input.deliveryDate) await dialog.getByLabel('希望納期（任意）').fill(input.deliveryDate)
  await dialog.getByLabel('受注経路').selectOption('assisted')
  await submit('案件を作成')
  await expect(page).toHaveURL(/\/deals\/[a-f0-9-]{36}(?:\?.*)?$/)
  const dealId=new URL(page.url()).pathname.split('/').pop()!
  return { leadId,dealId }
}

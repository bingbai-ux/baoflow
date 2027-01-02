import { expect, type Page } from '@playwright/test'
import {measureTask} from './hq-five-counts'
import {limitDesk} from './hq-five-login'
import { qcKindNames, type QcContext } from '../src/lib/factory-workflow/qc-types'

const origin = 'http://127.0.0.1:3200'
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/
const kinds = ['overall_photo', 'packing_photo', 'video'] as const
const productionNote = 'Synthetic production'

// 分納では工場が3点を登録した発注を開いたまま提出する。全量直送では従来の登録試験を維持する。
// read は同じ発注への factory_qc_context の読取だけ。提出と承認はそれぞれの画面から行う。
export function qualityFlow(
  page: Page, role: (name: string) => Promise<void>, orderId: string, deal: string,
  ids: readonly [string, string, string], read: () => Promise<QcContext>,
  source: 'direct' | 'uploaded' = 'direct',
) {
  const panel = page.getByRole('region', { name: '製造期限・QC・出荷条件', exact: true })
  const cards = panel.getByRole('article')
  const ready = () => expect(panel).toHaveAttribute('aria-busy', 'false', { timeout: 20000 })
  let stage = ''

  async function open(owner: 'factory' | 'staff') {
    stage = '専用環境と発注の確認'
    if (process.env.BAO_TEST_STACK !== 'isolated' || process.env.NEXT_PUBLIC_APP_URL !== origin ||
        !/^bao-check-[a-f0-9]{12}$/.test(process.env.BAO_TEST_PROJECT || '') ||
        !process.env.NODE_OPTIONS?.includes('local-mailpit-fetch.cjs') || new URL(page.url()).origin !== origin ||
        ![orderId, deal, ...ids].every(id => uuid.test(id)) || new Set(ids).size !== 3) throw Error()
    stage = '担当者のログインと発注の選択'
    const path = owner === 'factory' ? `/factory/orders/${orderId}` : `/deals/${deal}/production?order=${orderId}`
    if (source === 'uploaded') {
      await limitDesk(page.context())
      if (owner === 'staff') {
        await role('staff')
        await expect(page).toHaveURL(origin+'/')
        const finish=measureTask(page,'staff-open-qc')
        const row=page.getByRole('table',{name:'案件一覧',exact:true}).locator('a#case-'+deal)
        const entry='/deals/'+deal+'?step=11&from=%2F'
        await expect(row).toHaveAccessibleName('コーヒースタンド 紙カップ')
        await expect(row).toHaveAttribute('href',entry)
        await row.click()
        await expect(page).toHaveURL(origin+entry)
        const work=page.getByRole('group',{name:'発注ごとに検品・出荷を確認',exact:true})
        const link=work.getByRole('link',{name:'製造・検品を確認',exact:true})
        await expect(link).toHaveAttribute('href',path)
        await link.click()
        await expect(page).toHaveURL(origin+path)
        await finish()
      }
    } else if (source === 'direct') {
      await role(owner)
      if (new URL(page.url()).origin !== origin) throw Error()
      await page.goto(origin + path)
    } else throw Error()
    await expect(page).toHaveURL(origin + path)
    if (owner === 'factory' && await page.locator('.factory-order-work[lang="zh-CN"]').count()) {
      await page.getByRole('button', { name: '日本語', exact: true }).click()
    }
    await ready()
    await expect(panel).toContainText('QC承認累計 0 / 発注 100個')
    stage = '全体写真・梱包写真・動画の照合'
    const qc = await read()
    if (qc.assets.length !== 3 || qc.reviews.length || qc.approved_quantity !== 0) throw Error()
    await expect(cards).toHaveCount(3)
    for (const [i, kind] of kinds.entries()) {
      const id = ids[i]
      if (!qc.assets.some(a => a.id === id && a.order_id === orderId && a.kind === kind)) throw Error()
      const path = '/api/factory-qc-assets/' + id
      const card = cards.filter({ has: page.locator(`a[href="${path}"]`) })
      await expect(card.getByText(qcKindNames[kind], { exact: true })).toBeVisible()
      await expect(card.locator(kind === 'video' ? 'video' : 'img')).toHaveAttribute('src', path)
      if (owner === 'factory') await card.getByLabel('この提出版に使用する').check()
    }
    return qc
  }

  function submitted(qc: QcContext) {
    const item = qc.submissions[0]
    if (qc.submissions.length !== 1 || !uuid.test(item.id) || item.version !== 1 ||
        item.quantity !== 100 || item.note !== productionNote || item.asset_ids.length !== 3 ||
        !ids.every(id => item.asset_ids.includes(id))) throw Error()
    return item
  }

  async function submit() {
    try {
      const qc = await open('factory')
      stage = '工場の初回提出'
      if (qc.submissions.length || !/^\d{4}-\d\d-\d\d$/.test(qc.today)) throw Error()
      const finish=measureTask(page,'factory-submit-qc')
      await panel.getByLabel('実際の累計完工数量').fill('100')
      await panel.getByLabel('実際の完工日').fill(qc.today)
      await panel.getByLabel('完工・修正内容').fill(productionNote)
      await panel.getByLabel('累計完工数量と選択した3種類の証跡を確認した').check()
      await panel.getByRole('button', { name: 'この完工版を提出する', exact: true }).click()
      stage = '提出版と承認待ちの照合'
      await expect(panel.getByText('BAO QC判断待ち', { exact: true })).toBeVisible({ timeout: 20000 })
      await ready()
      const saved = await read()
      const item = submitted(saved)
      if (item.completed_on !== qc.today || saved.reviews.length || saved.approved_quantity !== 0) throw Error()
      await finish()
      return { submission_id: item.id }
    } catch {
      throw Error('合成工場の検品を確認できません。' + stage)
    }
  }

  async function approve(review: { submission_id: string, decision: string, note: string, evidence_checked: boolean }) {
    try {
      const item = submitted(await open('staff'))
      stage = '運営の判断対象と提出版の照合'
      if (item.id !== review.submission_id || review.decision !== 'approved' ||
          review.note !== 'Synthetic QC approved' || !review.evidence_checked) throw Error()
      await expect(panel.getByText('BAO QC判断待ち', { exact: true })).toBeVisible()
      await expect(panel.getByText(`${item.completed_on} / 100個 / ${productionNote}`, { exact: true })).toBeVisible()
      stage = '運営の承認'
      const finish=measureTask(page,'staff-review-qc')
      await panel.getByRole('combobox', { name: 'QC判断', exact: true }).selectOption('approved')
      await panel.getByLabel('判断根拠・修正指示').fill(review.note)
      await panel.getByLabel('最新提出版の数量・全体写真・梱包写真・動画を確認した').check()
      await panel.getByRole('button', { name: 'この版のQC判断を保存する', exact: true }).click()
      stage = '承認版と累計100個の照合'
      await expect(panel.getByText('BAO QC承認済み', { exact: true })).toBeVisible({ timeout: 20000 })
      await ready()
      await expect(panel).toContainText('QC承認累計 100 / 発注 100個')
      const saved = await read()
      await finish()
      const result = saved.reviews[0]
      if (submitted(saved).id !== item.id || saved.approved_quantity !== 100 || saved.reviews.length !== 1 ||
          result.submission_id !== item.id || result.decision !== review.decision || result.note !== review.note) throw Error()
    } catch {
      throw Error('合成発注の検品承認を確認できません。' + stage)
    }
  }

  return { submit, approve }
}

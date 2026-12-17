import { expect, type Page } from '@playwright/test'
import { qcKindNames, type QcKind } from '../../src/lib/factory-workflow/qc-types'
import { checkedTarget } from '../../scripts/local-supabase-target.cjs'

// ファイルの転送、台帳への登録、画面の更新を別々に確認する。失敗しても自動で再送しない。
export function qcUploader(page: Page, orderId: string) {
  const { url } = checkedTarget(process.env)
  const panel = page.getByRole('region', { name: '製造期限・QC・出荷条件', exact: true })
  const links = panel.getByText('証跡を別画面で確認', { exact: true })
  return async (kind: QcKind, bytes: Buffer) => {
    await expect(panel).toHaveAttribute('aria-busy', 'false', { timeout: 20000 })
    const count = await links.count()
    const summary = panel.getByText('写真・動画を追加（非公開）', { exact: true })
    if (await summary.locator('..').getAttribute('open') === null) await summary.click()
    await panel.getByRole('combobox', { name: '証跡の種類', exact: true }).selectOption(kind)
    const video = kind === 'video'
    await panel.getByLabel('証跡ファイル（PNG/JPEG/MP4・50MiB以下）').setInputFiles({
      name: video ? 'synthetic.mp4' : 'synthetic.png',
      mimeType: video ? 'video/mp4' : 'image/png', buffer: bytes,
    })
    const [response] = await Promise.all([
      page.waitForResponse(r => r.request().method() === 'POST' &&
        r.url().startsWith(`${url}/storage/v1/object/factory-qc/${orderId}/`), { timeout: 20000 }),
      panel.getByRole('button', { name: 'この証跡を保存する' }).click(),
    ])
    expect(response.status(), '専用ストレージへの転送').toBe(200)
    const id = new URL(response.url()).pathname.split('/').pop()?.split('.')[0]
    expect(id).toMatch(/^[\da-f-]{36}$/)
    const success = panel.getByRole('status').filter({ hasText: '証跡を保存しました' })
    const error = panel.getByRole('alert')
    await expect(success.or(error)).toBeVisible({ timeout: 20000 })
    await expect(error).toHaveCount(0)
    await expect(success).toBeVisible()
    await expect(panel).toHaveAttribute('aria-busy', 'false', { timeout: 20000 })
    await expect(links).toHaveCount(count + 1)
    const path = '/api/factory-qc-assets/' + id
    const card = panel.getByRole('article').filter({ has: page.locator(`a[href="${path}"]`) })
    await expect(card.getByText(qcKindNames[kind], { exact: true })).toBeVisible()
    const saved = await page.context().request.get(path)
    expect(saved.status()).toBe(200)
    expect((await saved.body()).equals(bytes), '登録ファイルと元のファイルの一致').toBe(true)
  }
}

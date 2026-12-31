import { test } from 'node:test'
import { expect } from '@playwright/test'
import { withPreview } from './preview'

for(const width of [360,1280]){
  test(`前受金の照合で未着・不一致・再確認と次の担当が分かる（${width}px）`,async()=>{
    await withPreview('finance',width,async(page,snap)=>{
      const status=page.getByRole('status')
      await expect(status).toContainText('経理')
      await expect(status).toContainText('銀行明細を照合')
      await expect(page.locator('dl')).toContainText('未確認')
      await expect(page.locator('dl')).toContainText('1,394円')
      await expect(page.locator('dl')).toContainText('42円')
      await expect(page.getByRole('button')).toHaveCount(1)
      const start=page.getByRole('button',{name:'銀行明細と照合する'})
      await expect(start).toBeInViewport()
      await snap('pending')
      await page.keyboard.press('Tab')
      await expect(page.locator('summary')).toBeFocused()
      await page.keyboard.press('Enter')
      await expect(page.getByText('決済手数料は顧客の前受金から差し引きません。')).toBeVisible()
      await page.keyboard.press('Enter')
      await page.keyboard.press('Tab')
      await expect(start).toBeFocused()
      await page.keyboard.press('Enter')
      await expect(status).toContainText('不一致のため保留')
      await expect(status).toContainText('再請求せず')
      await expect(page.locator('dl')).not.toContainText('0円')
      await expect(page.locator('dl')).toContainText('照合待ち')
      const retry=page.getByRole('button',{name:'最新の記録で再照合'})
      await expect(retry).toBeFocused()
      await snap('hold')
      await page.keyboard.press('Enter')
      await expect(status).toContainText('運営')
      await expect(status).toContainText('前受金を確認済み')
      await expect(status).toBeFocused()
      await expect(status).toContainText('工場の着金と校正')
      await expect(page.locator('dl')).toContainText('1,352円')
      await expect(page.getByText('納品後の残額')).toContainText('1,393円')
      await expect(page.getByRole('button')).toHaveCount(0)
      await snap('recovered')
    })
  })
}

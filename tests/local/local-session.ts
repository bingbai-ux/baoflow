import { expect, type Page } from '@playwright/test'
import { checkedTarget } from '../../scripts/local-supabase-target.cjs'

// 見出しの表示後も、前回の保存結果の照会や保存後の再取得が続く場合がある。
export async function waitForOrderPanels(page: Page) {
  await expect(page.locator('.factory-flow[aria-busy="true"], .transport-panel[aria-busy="true"]'))
    .toHaveCount(0, {timeout: 20000})
}

// 閲覧中の画面を閉じてから認証を切り替える。画面更新中に次の担当のCookieを渡さない。
export function localRole(page: Page, sessions: ReadonlyMap<string, unknown>) {
  checkedTarget(process.env)
  return async (name: string) => {
    const session = sessions.get(name)
    if (!session) throw Error('テスト用ログイン情報がありません')
    if (page.url() !== 'about:blank') {
      await waitForOrderPanels(page)
      await page.goto('about:blank')
    }
    await page.context().clearCookies()
    await page.context().addCookies([{
      name: 'sb-127-auth-token', value: 'base64-' + Buffer.from(JSON.stringify(session)).toString('base64url'),
      domain: '127.0.0.1', path: '/',
    }])
  }
}

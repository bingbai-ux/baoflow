import { expect, type Page, type BrowserContext, type APIRequestContext } from '@playwright/test'

export const deal = '33333333-3333-4333-8333-333333333333'
export const fixture = 'http://127.0.0.1:55440'
export const userId = '11111111-1111-4111-8111-111111111111'
export const clientId = '22222222-2222-4222-8222-222222222222'
const jwt = [{ alg: 'HS256', typ: 'JWT' }, { sub: userId, exp: 4102444800, iat: 1700000000, role: 'authenticated' }, 'fixture']
  .map(x => typeof x === 'string' ? x : Buffer.from(JSON.stringify(x)).toString('base64url')).join('.')
export async function prepareProcess({ context, request }: {context: BrowserContext; request: APIRequestContext}) {
  await context.route('**/*', route => ['127.0.0.1', 'localhost'].includes(new URL(route.request().url()).hostname) ? route.continue() : route.abort())
  await request.post(fixture + '/__reset')
  const session = { access_token: jwt, refresh_token: 'local-fixture-refresh', expires_at: 4102444800, expires_in: 3600, token_type: 'bearer', user: { id: userId, role: 'authenticated', email: 'local@example.test' } }
  // ローカルのNextは役割間リダイレクトでlocalhostも使用する。
  await context.addCookies(['127.0.0.1','localhost'].map(domain => ({ name: 'sb-127-auth-token', value: 'base64-' + Buffer.from(JSON.stringify(session)).toString('base64url'), domain, path: '/' })))
}
export const state = async (request: APIRequestContext) => await (await request.get(fixture + '/__state')).json()
export const post = (request: APIRequestContext, table: string, data: object) => request.post(`${fixture}/rest/v1/${table}`, { data })

export async function fits(page:Page) {
  const widths = await page.evaluate(() => {
    const container = document.querySelector('#main-content, #portal-content') ?? document.documentElement
    const flow = document.querySelectorAll('.deal-work, .case-route, .case-focus, .step-fields')
    return [document.documentElement.scrollWidth - innerWidth, container.scrollWidth - container.clientWidth,
      Math.max(0, ...Array.from(flow, el => el.scrollWidth - el.clientWidth))]
  })
  expect(widths).toEqual([0,0,0])
}

/** 案件の工程を閲覧する。手動の工程変更は使わない。 */
export async function viewStage(page: Page, stage: number) {
  const toggle = page.getByRole('button', { name: /全工程を表示/ })
  await expect(toggle).toHaveAttribute('aria-expanded', 'false')
  await toggle.click()
  const bar = page.getByRole('list', { name: '工程の進み具合' })
  await bar.getByRole('button', { name: new RegExp('^' + stage + ' ') }).click()
  await expect(toggle).toHaveAttribute('aria-expanded', 'false')
}

/** 欄が現れた直後に操作したとき、次の描画で別の欄に戻されないことを確認する。 */
export async function focusOnAppearance(page: Page, selector: string, open: () => Promise<void>) {
  await page.evaluate(selector => {
    const observer = new MutationObserver(() => {
      const field = document.querySelector<HTMLInputElement>(selector)
      if (field) { observer.disconnect(); field.focus() }
    })
    observer.observe(document.getElementById('case-step-work')!, {subtree:true,childList:true})
  }, selector)
  await open()
  await page.locator(selector).first().waitFor()
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
  await expect(page.locator(selector).first()).toBeFocused()
}

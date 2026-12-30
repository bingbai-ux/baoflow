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

// Observe the entire interaction, including transient errors that can
// disappear after navigation. Never echo addresses, raw console output,
// URL parameters, server errors or page content into test reports.
export function watchRendering(page:Page){
  const errors:string[]=[]
  const issue=(kind:string,text:string)=>{
    const route=new URL(page.url()).pathname.split('/')[1]
    const area=['deals','leads','factory','portal','logistics','analytics','external','master'].includes(route)?route:'page'
    const components=[...text.matchAll(/(?:\bat |<)([A-Z][A-Za-z]{2,38}|form|button|input|label|textarea|p|section|table|thead|tbody|tr|li|div|option|select)(?: |>|\/|\()/g)].slice(0,9).map(r=>r[1])
    errors.push([area,kind,...components].join(' '))
  }
  page.on('pageerror',event=>issue(event.name,event.stack??''))
  page.on('console',entry=>{
    if(!['warning','error'].includes(entry.type()))return
    const text=entry.text()
    if(/hydrat(?:ed|ion|ing)|server rendered HTML|did not match|Minified React error/i.test(text))issue('hydration',text)
    else if(/cannot (?:contain|be a (?:child|descendant))|validateDOMNesting/i.test(text))issue('nesting',text)
    else if(/two children with the same key|unique ["']?key["']? prop/i.test(text))issue('keys',text)
    else if(/controlled input|uncontrolled input|\bvalue`? prop on `?(?:input|textarea|select)|read-only field/i.test(text))issue('field',text)
    else if(/cannot update a component|maximum update depth|change in the order of Hooks|rendered more hooks/i.test(text))issue('render',text)
    else if(/Invalid DOM property|non-boolean attribute|empty string .* passed to the src attribute/i.test(text))issue('attribute',text)
    else if(/was accessed directly with|should be awaited before|outside a Suspense boundary/i.test(text))issue('next-route',text)
    else if(/requestSubmit\(|unexpectedly submitted|preventDefault.*passive event/i.test(text))issue('form',text)
    else if(/Updating a style property|Use the (?:defaultValue|value) props/i.test(text))issue('styles-or-value',text)
    else if(entry.type()==='error'&&!/^(Failed to load resource|WebSocket connection|Access to (?:XMLHttpRequest|fetch))/i.test(text)){
      issue('console',text)
    }
  })
  return ()=>expect(errors,'Browser and React errors during role changes and saves').toEqual([])
}

import { expect, type Page } from '@playwright/test'
import { checkedTarget } from '../../scripts/local-supabase-target.cjs'

// Optional synthetic action timings. Never include URLs, identifiers,
// headers, response bodies, console strings or form data in the output.
const watching=new WeakSet<Page>()
function observeActions(page:Page){
  if(process.env.BAO_TEST_TIMING!=='1'||watching.has(page))return
  if(checkedTarget(process.env).url!=='http://127.0.0.1:56081')throw Error('Wrong local test target')
  watching.add(page)
  let count=0
  const open=new Map<import('@playwright/test').Request,{at:number;screen:'narrow'|'wide';first?:number;status?:number}>()
  const finish=(req:import('@playwright/test').Request,result:string)=>{
    const current=open.get(req)
    if(!current)return
    open.delete(req)
    const elapsed=Math.round(performance.now()-current.at)
    // One numeric sample per ordinary action, including interruptions.
    // The former slow-only samples cannot be used to compute percentiles.
    console.log('ACTION',result,'first',current.first??'-','total',elapsed,'status',current.status??'-','screen',current.screen)
  }
  page.on('request',req=>{
    if(req.method()!=='POST'||!req.headers()['next-action']||new URL(req.url()).origin!=='http://127.0.0.1:3200')return
    open.set(req,{at:performance.now(),screen:(page.viewportSize()?.width??0)<768?'narrow':'wide'})
    count++
  })
  page.on('response',res=>{
    const current=open.get(res.request())
    if(current){current.first=Math.round(performance.now()-current.at);current.status=res.status()}
  })
  page.on('requestfinished',r=>finish(r,'finished'))
  page.on('requestfailed',r=>finish(r,'interrupted'))
  page.on('close',()=>{
    for(const request of open.keys())finish(request,'pending')
    if(count)console.log('ACTIONS observed',count)
  })
}

// 見出しの表示後も、前回の保存結果の照会や保存後の再取得が続く場合がある。
export async function waitForOrderPanels(page: Page) {
  await expect(page.locator('.factory-flow[aria-busy="true"], .transport-panel[aria-busy="true"]'))
    .toHaveCount(0, {timeout: 20000})
}

// 閲覧中の画面を閉じてから認証を切り替える。画面更新中に次の担当のCookieを渡さない。
export function localRole(page: Page, sessions: ReadonlyMap<string, unknown>) {
  observeActions(page)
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
  let visit=0
  page.on('framenavigated',frame=>{if(frame===page.mainFrame())visit++})
  const issue=(kind:string,text:string)=>{
    const route=new URL(page.url()).pathname.split('/')[1]
    const area=['deals','leads','factory','portal','logistics','analytics','external','master'].includes(route)?route:'page'
    const components=[...text.matchAll(/(?:\bat |<)([A-Z][A-Za-z]{2,38}|form|button|input|label|textarea|p|section|table|thead|tbody|tr|li|div|option|select|details|summary|span|time|h1|h2|h3|ol|ul|main|aside|a|b|nav|strong)(?: |>|\/|\()/g)].slice(-12).map(r=>r[1])
    const changes=[...text.matchAll(/^\s*([+-])\s*(?:<)?(aria-[a-z-]+|open|className|hidden|id|style|dateTime|disabled|tabIndex|target|type|checked|value|data-[a-z-]+|button|span|div|details|summary|input|form|label|section|p|time)\b/gm)]
      .slice(0,8).map(r=>r[1]+r[2])
    errors.push([area,kind,'visit-'+visit,...components,...changes].join(' '))
  }
  page.on('pageerror',event=>{
    // Only classify known failures and a numeric frame position. Production
    // bundles otherwise reduce every error to a bare "Error" after navigation.
    const react=event.message.match(/Minified React error #(\d+)/)?.[1]
    const category=react?'react-'+react:
      /failed to fetch|networkerror|load failed/i.test(event.message)?'network':
      /abort|cancelled/i.test(event.message)?'cancelled':
      /connection closed|terminated|stream.*closed/i.test(event.message)?'closed':
      /server components render|server action|server response/i.test(event.message)?'server':
      /hydration/i.test(event.message)?'hydration':'other'
    const location=event.stack?.match(/\/_next\/static\/chunks\/([\da-f-]{5,80})\.js:(\d+):(\d+)/i)
    issue([event.name,category,...(location?.slice(1)??[])].join('-'),event.stack??'')
  })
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

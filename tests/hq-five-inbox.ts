import {type BrowserContext,type Page} from '@playwright/test'
import {checkedTarget} from '../scripts/local-supabase-target.cjs'
import {limitDesk} from './hq-five-login'
import {observeDesk,observeInbox} from './hq-five-counts'
import {watchRendering} from './local/local-session'

const application='http://127.0.0.1:3200'
// Keep the inbox on a different host from the app, even in the disposable stack.
// No app cookies go to the inbox or its local assets.
const mailbox='http://localhost:56084'
type Letter={id:string;subject:string;text:string}
export type Destination='confirm'|'offer'|'invoice'

export async function visitCapturedLink(context:BrowserContext,letter:Letter,target:string,where:Destination,staff:boolean){
  let stage='専用受信箱の確認'
  let inbox:Page|undefined
  try {
    await limitDesk(context)
    if(checkedTarget(process.env).mailpit!=='http://127.0.0.1:56084'||
      !/^[a-zA-Z0-9_-]{8,100}$/.test(letter.id)||!letter.subject||
      (await context.cookies(mailbox)).length!==0)throw Error()
    const urls=letter.text.match(/https?:\/\/\S+/g)
    const step={confirm:'3',offer:'6',invoice:'9'}[where]
    const valid=staff?target.startsWith(application+'/deals/')&&target.endsWith('?step='+step):
      target.startsWith(application+'/external/'+where+'/')&&/^[a-f0-9]{64}$/.test(target.split('/').at(-1)??'')
    if(!valid||urls?.length!==1||urls[0]!==target||new URL(target).origin!==application)throw Error()
    inbox=await context.newPage()
    // This one tab is read-only. Popups remain subject to the existing app allowlist.
    await inbox.route('**/*',route=>{
      const r=route.request()
      return new URL(r.url()).origin===mailbox&&r.method()==='GET'?route.continue():route.abort()
    })
    stage='受信一覧'
    const entry=await inbox.goto(mailbox+'/')
    if(!entry?.ok()||!(await inbox.title()).includes('Mailpit'))throw Error()
    await observeInbox(inbox)
    const row=inbox.locator('a.message[href="/view/'+letter.id+'"]')
    await row.waitFor({state:'visible',timeout:9000})
    if(!(await row.innerText()).includes(letter.subject))throw Error()
    stage='宛先ごとの原文'
    await row.click({timeout:6000})
    await inbox.locator('#nav-plain-text-tab').click({timeout:6000})
    const body=inbox.locator('#nav-plain-text .text-view')
    await body.waitFor({state:'visible',timeout:6000})
    const link=body.locator('a')
    if(await link.count()!==1||await link.getAttribute('href')!==target||await link.getAttribute('target')!=='_blank')throw Error()
    stage='受け手の通常リンク'
    const [next]=await Promise.all([
      context.waitForEvent('page',{timeout:10000}),
      link.click({timeout:8000}),
    ])
    const check=watchRendering(next)
    await next.waitForLoadState('domcontentloaded',{timeout:15000})
    if(next.url()!==target)throw Error()
    await observeDesk(next)
    check()
    return {next,check}
  }catch{
    throw Error('合成受信箱からの引継ぎを保留 '+where+' / '+(staff?'営業':'顧客')+' / '+stage)
  }finally{
    await inbox?.close()
  }
}

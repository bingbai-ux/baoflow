// The isolated paper-cup journey signs in through the four existing forms.
// Each browser page only remembers users created during its own run.
import {test,type Page,type Route,type BrowserContext} from '@playwright/test'
import {checkedTarget} from '../scripts/local-supabase-target.cjs'
import {waitForOrderPanels} from './local/local-session'

const app='http://127.0.0.1:3200',auth='http://127.0.0.1:56081'
const generated=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
const homes=new Map([
  ['staff','/'],['client','/portal'],['foreign','/portal'],['factory','/factory'],['rival','/factory'],
  ['warehouse','/logistics'],
  ...['export','international','import','domestic'].map(name=>[name,'/logistics/shipments'] as const),
])

function localForm(route:Route){
  const origin=new URL(route.request().url()).origin
  return origin===app||origin===auth?route.continue():route.abort()
}

// Keep a single context route active across Next's landing-page prefetch
// and the next navigation. Removing a page handler mid-flight can release
// the same request to a second handler.
const limited=new WeakSet<BrowserContext>()
export async function limitDesk(context:BrowserContext){
  isolated()
  if(!limited.has(context)){
    await context.route('**/*',localForm)
    limited.add(context)
  }
}

function isolated(){
  const env=process.env,{url}=checkedTarget(env)
  const {baseURL,trace,video,screenshot}=test.info().project.use
  if(url!==auth||env.BAO_TEST_STACK!=='isolated'||env.BAO_TEST_BUILT!=='1'||env.BAO_TEST_REVIEW!=='fixture'||
    !/^bao-check-[a-f0-9]{12}$/.test(env.BAO_TEST_PROJECT??'')||!env.NODE_OPTIONS?.includes('local-mailpit-fetch.cjs')||
    env.NEXT_PUBLIC_APP_URL!==app||baseURL!==app||trace!=='off'||video!=='off'||screenshot!=='off')
    throw Error('The disposable BAO login fixture is required')
}

type User={home:string;email:string;password:string}
const users=new WeakMap<Page,Map<string,User>>()

export function fiveLogin(defaultPage:Page){
  isolated()
  const accounts=users.get(defaultPage)??new Map<string,User>()
  users.set(defaultPage,accounts)
  function remember(name:string,email:string,password:string){
    const home=homes.get(name)
    const prefix=email.slice(0,-36-'@example.test'.length)
    const expected=home==='/logistics/shipments'?'shipment-'+name+'-':'cup-'
    if(!home||accounts.has(name)||!email.endsWith('@example.test')||
      !(name==='warehouse'?/^[a-z][a-z0-9-]{0,30}-$/.test(prefix):prefix===expected)||
      !generated.test(email.slice(prefix.length,-'@example.test'.length))||
      password.length!==72||!generated.test(password.slice(0,36))||!generated.test(password.slice(36))||
      [...accounts.values()].some(user=>user.email===email))
      throw Error('Expected a new synthetic paper-cup account')
    accounts.set(name,{home,email,password})
  }

  async function role(name:string,page=defaultPage){
    isolated()
    const account=accounts.get(name)
    if(!account||!homes.has(name))throw Error('Unknown synthetic account')
    const {home,email,password}=account,shipping=home==='/logistics/shipments'
    const entry=app+(shipping?'/logistics':home==='/'?'':home)+'/login'
    const prefix=home==='/'?'staff':'portal'
    let stage='switch'
    if(!limited.has(page.context()))throw Error('Missing isolated browser boundary')
    try{
      if(page.url()!=='about:blank'){
        if(new URL(page.url()).origin!==app)throw Error()
        await waitForOrderPanels(page)
        await page.goto('about:blank')
      }
      await page.context().clearCookies()
      stage='form'
      const response=await page.goto(entry)
      if(!response?.ok()||page.url()!==entry)throw Error()
      const form=page.locator('form').filter({has:page.locator('#'+prefix+'-email')})
      if(shipping||name==='warehouse')await form.getByRole('radio',{name:shipping?/配送業者/:/倉庫/}).check()
      await form.locator('#'+prefix+'-email').fill(email)
      await form.locator('#'+prefix+'-password').fill(password)
      stage='identity'
      // Delivery-only pages omit the account label. Compare only the user
      // from this form's own local sign-in. Never replay the response.
      const [signed]=await Promise.all([
        page.waitForResponse(r=>r.request().method()==='POST'&&
          r.url()===auth+'/auth/v1/token?grant_type=password',{timeout:20000}),
        form.locator('button[type=submit]').click(),
      ])
      if(!signed.ok()||(await signed.json()).user?.email!==email)throw Error()
      stage='landing'
      await page.waitForURL(app+home,{timeout:20000})
      await page.locator(home==='/'?'header.work-top':'main#portal-content').waitFor({state:'visible'})
      if(page.url()!==app+home)throw Error()
      await page.waitForLoadState('networkidle',{timeout:15000})
      if(page.url()!==app+home)throw Error()
      console.log('PASS HQ form login / '+name)
    }catch{
      // Playwright's default form error can contain the attempted input.
      throw Error('HQ form login failed / '+name+' / '+stage)
    }
  }
  return {remember,role}
}

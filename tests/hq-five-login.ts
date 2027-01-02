// The isolated paper-cup journey signs in through the four existing forms.
// Each browser page only remembers users created during its own run.
import {test,type Page,type Route,type BrowserContext,type Locator} from '@playwright/test'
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

// Next normalizes a loopback redirect to localhost. Accept only this
// isolated app's login, on the original tab and after the guest inbox
// is closed. Never reopen the mailbox or send a request there after sign-in.
const returned=new WeakSet<Page>()
const redirected='http://localhost:3200'
export const deskOrigin=(page:Page)=>returned.has(page)?redirected:app
// A redirect alone does not establish a buyer. Bind a single-quote tab
// to the desk that checked its login and the company shown on its home.
const singleBuyers=new WeakMap<Page,{desk:Page;customer:string}>()
export function continuedCustomer(desk:Page,page:Page){
  isolated()
  const buyer=singleBuyers.get(page),context=page.context()
  if(!buyer||buyer.desk!==desk||desk.isClosed()||context===desk.context()||!limited.has(context)||
    !limited.has(desk.context())||context.pages().length!==1||context.pages()[0]!==page||
    !returned.has(page)||new URL(page.url()).origin!==redirected||new URL(desk.url()).origin!==app)
    throw Error('HQ expected the signed-in contract tab and its original sales desk')
  return buyer.customer
}
export async function prepareContractReturn(page:Page){
  isolated()
  const context=page.context()
  const publicPage=(tab:Page,kind:string)=>{
    const link=new URL(tab.url())
    return link.origin===app && link.search==='' && link.hash==='' &&
      new RegExp('^/external/'+kind+'/[a-f0-9]{64}$').test(link.pathname)
  }
  if(!limited.has(context)||!publicPage(page,'invoice')||returned.has(page)||
    (await context.cookies([app,auth,redirected])).length!==0)throw Error('HQ expected public agreement')
  for(const tab of context.pages()){
    if(tab===page)continue
    if(!publicPage(tab,'(?:offer|confirm)'))throw Error('HQ unexpected guest page')
    await tab.close()
  }
  let blocked=false
  await context.route('**/*',route=>{
    const url=new URL(route.request().url())
    const loginStart=url.href===app+'/portal/documents'&&route.request().isNavigationRequest()&&!returned.has(page)
    if(loginStart||url.origin===redirected||url.origin===auth||
        url.origin===app&&!returned.has(page)&&url.pathname.startsWith('/_next/'))return route.continue()
    blocked=true
    return route.abort()
  })
  const verify=()=>{
    if(blocked||context.pages().length!==1||context.pages()[0]!==page)throw Error('HQ unexpected contract destination')
  }
  return {
    ready(){
      verify()
      if(page.url()!==redirected+'/portal/login')throw Error('HQ isolated redirect changed')
      returned.add(page)
    },
    verify,
  }
}

type User={home:string;email:string;password:string}
const users=new WeakMap<Page,Map<string,User>>()

// Only the response to this page's own form submit identifies the user.
// Never replay the response or include account details in a failure.
async function submitLogin(page:Page,form:Locator,email:string,actorId?:string){
  const [signed]=await Promise.all([
    page.waitForResponse(r=>r.request().method()==='POST'&&
      r.url()===auth+'/auth/v1/token?grant_type=password'&&r.request().frame()===page.mainFrame(),{timeout:20000}),
    form.locator('button[type=submit]').click(),
  ])
  if(!signed.ok())throw Error()
  const user=(await signed.json()).user
  if(user?.email!==email||(actorId!==undefined&&user.id!==actorId))throw Error()
}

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
      await submitLogin(page,form,email)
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

  // Continue the contract recipient's existing tab. The synthetic contact
  // address on the agreement is distinct from the buyer's login account.
  async function continueBuyer(page:Page,actorId:string|undefined,company:string,expected:1|2=2){
    let stage='entry'
    try{
      isolated()
      const account=accounts.get('client'),context=page.context()
      const login=redirected+'/portal/login',home=redirected+'/portal',documents=home+'/documents'
      if((expected!==1&&expected!==2)||!account||account.home!=='/portal'||!actorId||!generated.test(actorId)||!generated.test(company)||
        actorId===company||!returned.has(page)||context===defaultPage.context()||!limited.has(context)||page.url()!==login||
        (await context.cookies([app,auth,redirected])).length!==0||await page.evaluate(()=>document.referrer!==''))throw Error()
      stage='form'
      await page.getByRole('heading',{name:'クライアント様ログイン',exact:true}).waitFor({state:'visible'})
      const form=page.locator('form').filter({has:page.locator('#portal-email')})
      const email=form.locator('input#portal-email[type=email]'),password=form.locator('input#portal-password[type=password]')
      if(await email.inputValue()||await password.inputValue()||page.url()!==login)throw Error()
      await email.fill(account.email)
      await password.fill(account.password)
      stage='identity'
      if(page.url()!==login)throw Error()
      await submitLogin(page,form,account.email,actorId)
      stage='landing'
      await page.waitForURL(url=>url.href===home||url.href===documents,{timeout:20000})
      const destination=page.url(),main=page.locator('main#portal-content')
      if(expected===1&&destination!==home)throw Error()
      const customer='合成カフェ '+company.slice(0,6)
      const title=destination===home?customer+' さま':'見積承認・請求'
      await main.getByRole('heading',{name:title,exact:true}).waitFor({state:'visible'})
      const replies=main.getByRole('link',{name:/見積を確認して回答/})
      await replies.nth(expected-1).waitFor({state:'visible'})
      await page.waitForLoadState('networkidle',{timeout:15000})
      if((destination!==home&&destination!==documents)||page.url()!==destination||await replies.count()!==expected)throw Error()
      if(expected===1){
        stage='case'
        const row=main.getByRole('list',{name:'案件の進捗',exact:true}).getByRole('listitem')
          .filter({has:page.getByRole('heading',{name:'コーヒースタンド 紙カップ',exact:true})})
        const reply=row.getByRole('link',{name:/見積を確認して回答/})
        await reply.waitFor({state:'visible'})
        const href=await reply.getAttribute('href')
        if(!href?.startsWith('/portal/documents/')||!generated.test(href.slice('/portal/documents/'.length)))throw Error()
        singleBuyers.set(page,{desk:defaultPage,customer})
      }
      console.log('PASS HQ contract recipient / same client login and '+(expected===1?'one quote':'two quotes'),destination===home?'home':'documents')
    }catch{
      throw Error('HQ contract recipient login failed / '+stage)
    }
  }
  return {remember,role,continueBuyer}
}

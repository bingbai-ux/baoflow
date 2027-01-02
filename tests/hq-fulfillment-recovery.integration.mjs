// Exercise the actual panels in a browser, with local synthetic responses.
// No packets, real accounts, background jobs or database writes.
import assert from 'node:assert/strict'
import {test} from 'node:test'
import {build} from 'esbuild'
import {chromium,expect} from '@playwright/test'
import postcss from 'postcss'
import tailwind from 'tailwindcss'

const actions=`
  const {scenario,staff}=window
  export async function readFulfillment({orderId}) {
    window.reads++
    if(orderId!=='PO-A')throw Error('unrelated order')
    if(['read-failed','staff-changed'].includes(scenario)&&window.reads===2)throw Error('no reply')
    if(window.change==='revoked'||(scenario==='revoked'&&window.reads>1))return {error:'対象の便または権限を確認できません。'}
    const removed=window.change==='removed'||(scenario==='removed'&&window.reads>1)
    const plans=['D-01','D-02'].filter(id=>!(removed&&id==='D-02')).map(id=>{
      const reports=[{kind:'factory_dispatched',occurred_at:'2026-11-01T10:00:00+09:00'}]
      const recorded=window.recorded===id
      if(staff)reports.push({kind:'carrier_delivered',occurred_at:'2026-11-03T13:01:07+09:00'})
      else if(recorded)reports.push({kind:'china_received',occurred_at:'2026-11-02T13:01:07+09:00',reference:'合成例'})
      return {id,shipping_ref:id,quantity:20,cartons:1,method:'air',revision:window.change==='edition'?2:1,reports,
        actions:staff||recorded?[]:[{kind:'china_received',mine:true,segment:'export'}],
        legs:[{segment:'export',id:(window.change==='reassigned'?'new-':'leg-')+id,actor:'合成担当',due_on:'2026-11-03',expires_at:'2026-11-05T23:59:59+09:00',live:true}],
        ...(staff?{accepted:20,open:[],dispatch_ready:true,
          document:recorded?{id,number:'NOTE-'+id,status:'accepted'}:null}:{})}
    })
    const order={id:'PO-A',number:'O-01',item_name:'試験用紙カップ',unit:'個',quantity:40,plans,
      ...(staff?{deal_id:'case',spec_revision:'r1',deal_status:'shipped',lots:[],actors:[],valid_labels:[],approved:40,reserved:40}:{})}
    return {data:{actor:staff?'staff':'logistics',order,orders:[order],next:null}}
  }
  export async function saveFulfillment(command) {
    window.saves.push(command)
    if(scenario!=='before')window.recorded=command.input.plan_id
    if(scenario==='after'||scenario==='before')throw Error('reply missing')
    if(staff)return {outcome:'unknown'}
    if(scenario==='wrong')return {outcome:'saved',planId:'D-01'}
    return {outcome:'saved'}
  }
  export async function readFulfillmentReceipt(command) {
    window.lookups.push(command)
    return (scenario==='staff-match'||(scenario==='staff-changed'&&window.lookups.length===1))?{outcome:'saved',planId:command.input.plan_id}:{outcome:'held'}
  }
`
const fail="throw Error('unplanned operation')"
const stubs={
  'next/navigation':'export const useRouter=()=>({refresh(){'+fail+'}})',
  'next/link':'export default function Link(){'+fail+'}',
  '@/lib/actions/fulfillment':actions,
  '@/lib/actions/shipment-workflow':'export function previewShipmentMail(){'+fail+'}export function sendShipmentMail(){'+fail+'}',
  '@/lib/actions/factory-qc':'export function registerFactoryQcUpload(){'+fail+'}',
  '@/lib/supabase/client':'export function createClient(){'+fail+'}',
}
const bundle=await build({
  stdin:{resolveDir:process.cwd(),loader:'tsx',contents:`
    import {createRoot} from 'react-dom/client'
    import {FulfillmentPanel,FulfillmentPortal} from './src/components/fulfillment/panel'
    const entry=new URL(location.href).searchParams.get('plan')??undefined
    createRoot(document.querySelector('main')).render(window.staff?
      <FulfillmentPanel dealId="case" orderId="PO-A" planId="D-01"/>:
      <FulfillmentPortal audience="logistics" orderId="PO-A" planId={entry}/>)
  `},
  bundle:true,write:false,platform:'browser',format:'iife',jsx:'automatic',metafile:true,
  define:{'process.env.NODE_ENV':'"production"'},
  plugins:[{name:'local-only',setup(b){
    b.onResolve({filter:/.*/},({path})=>{
      if(Object.hasOwn(stubs,path))return {path,namespace:'fixture'}
      if(/^(@\/lib\/(actions|supabase)\/|next\/)/.test(path))throw Error('unexpected dependency')
    })
    b.onLoad({filter:/.*/,namespace:'fixture'},({path})=>({contents:stubs[path]}))
  }}],
})
for(const path of Object.keys(bundle.metafile.inputs))
  assert.doesNotMatch(path,/(^|\/)src\/(app|lib\/(actions|supabase))\/|node_modules\/(@supabase|resend)\//)
const {css}=await postcss([tailwind('./tailwind.config.ts')]).process('@tailwind base;@tailwind utilities;',{from:undefined})

async function exercise(browser,width,scenario,entry=null,change=null) {
  const url='https://example.invalid/'+(entry?'logistics/shipments/PO-A?plan='+entry:'')
  const staff=scenario.startsWith('staff-')
  const ctx=await browser.newContext({viewport:{width,height:844},locale:'ja-JP',serviceWorkers:'block'})
  try {
    const errors=[]
    await ctx.route('**/*',route=>{
      if(route.request().url()===url&&route.request().resourceType()==='document')
        return route.fulfill({contentType:'text/html',body:'<!doctype html><html lang="ja"><meta charset="UTF-8"><body><main></main></body></html>'})
      errors.push('unexpected request')
      return route.abort()
    })
    const page=await ctx.newPage()
    page.on('pageerror',e=>errors.push(e.message))
    page.setDefaultTimeout(4000)
    await page.goto(url)
    await ctx.setOffline(true)
    const render=async (recorded=null,change=null)=>{
      await page.evaluate(args=>Object.assign(window,args)&&true,{scenario,staff,recorded,change,reads:0,saves:[],lookups:[]})
      await page.addStyleTag({content:css})
      await page.addScriptTag({content:bundle.outputFiles[0].text})
    }
    await page.evaluate(()=>history.replaceState({other:'unchanged'},''))
    await render()
    const select=page.getByRole('combobox',{name:'便を選択'})
    const button=name=>page.getByRole('button',{name,exact:true})
    const saved=page.getByText('記録しました。',{exact:true})
    const alert=page.getByRole('alert')
    await expect(select).toHaveValue(entry??'D-01')
    const plan=scenario==='switch'?'D-01':'D-02'
    if(plan==='D-02'&&entry!=='D-02')await select.selectOption('D-02')
    const unchanged=await select.locator('option').nth(plan==='D-01'?1:0).textContent()
    if(['removed','revoked'].includes(scenario)) {
      await button('最新に更新').click()
      await expect(alert).toContainText(/担当外|権限/)
      await expect(select).toHaveCount(0)
      await expect(page.locator('h3')).toHaveCount(0)
      assert.deepEqual(await page.evaluate(()=>[window.saves.length,window.lookups.length]),[0,0])
    } else {
      const form=staff?button('この便の納品書を発行').locator('..'):page.locator('form')
      if(!staff) {
        await form.locator('[name=occurred_at]').fill('2026-11-02T13:01:07')
        for(const name of ['reference','source','evidence'])await form.locator('[name='+name+']').fill('合成資料-'+name)
      }
      await form.locator('[name=confirmed]').check()
      await form.locator('button[type=submit]').click()
      if (entry) {
        await expect(alert).toContainText('未確認')
        await expect(select).toHaveValue('D-02')
        await expect(select).toBeDisabled()
        const recorded=await page.evaluate(()=>window.recorded)
        assert.equal(recorded,scenario==='after'?'D-02':null)
        const previous=await page.evaluate(()=>({
          writes:window.saves.map(s=>s.input.plan_id),state:history.state,reads:window.lookups.length,
          session:sessionStorage.length,local:localStorage.length,
        }))
        assert.deepEqual(previous.writes,['D-02'])
        assert.equal(previous.reads+previous.local+previous.session,0)
        const pause=previous.state.baoDeliveryPaused
        assert.match(pause,/^[0-9a-f]{64}$/)
        assert.deepEqual(previous.state,{other:'unchanged',baoDeliveryPaused:pause})
        assert.equal(page.url(),url)
        await page.reload()
        await render(recorded,change)
        for(const count of [1,2]){
          await page.waitForFunction(n=>window.reads===n,count)
          await expect(alert).toContainText(change==='revoked'?'対象の便または権限を確認できません。':'保留')
          await expect(saved).toHaveCount(0)
          await expect(page.locator('form input:enabled,form button:enabled')).toHaveCount(0)
          if(change){
            await expect(select).toHaveCount(0)
            await expect(page.locator('h3')).toHaveCount(0)
            await expect(page.locator('fieldset')).toHaveCount(0)
          }else{
            await expect(select).toHaveValue('D-02')
            await expect(select).toBeDisabled()
            await expect(page.getByRole('heading',{level:3,name:/^D-02・/})).toBeVisible()
            await expect(page.getByRole('heading',{level:3,name:/^D-01・/})).toHaveCount(0)
            assert.equal(await select.locator('option').first().textContent(),unchanged)
          }
          assert.deepEqual(await page.evaluate(()=>[window.saves.length,window.lookups.length,history.state]),
            [0,0,previous.state])
          assert.equal(page.url(),url)
          if(count===1)await button(change==='revoked'?'再読込':'履歴を読み直す').click()
        }
        assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true)
        assert.deepEqual(errors,[])
        return
      }
      if(scenario==='switch') {
        await expect(saved).toBeVisible()
        await select.selectOption('D-02')
        await expect(saved).toHaveCount(0)
        await button('最新に更新').click()
        await page.waitForFunction(()=>window.reads===3)
        await expect(button('最新に更新')).toBeVisible()
        await expect(saved).toHaveCount(0)
      } else if(scenario==='read-failed') {
        await expect(alert).toContainText('記録済みです。画面は未更新です。')
        await expect(saved).toHaveCount(0)
        await button('再読込').click()
        await expect(button('最新に更新')).toBeVisible()
        await expect(saved).toHaveCount(0)
      } else {
        await expect(alert).toContainText('未確認')
        await expect(select).toBeDisabled()
        await expect(page.getByRole('button',{name:/再保存/})).toBeDisabled()
        await button('履歴を読み直す').click()
        if(scenario==='staff-changed') {
          await expect(alert).toContainText('記録済みです。画面は未更新です。')
          await button('再読込').click()
        }
        if(scenario==='staff-match') {
          await expect(saved).toBeVisible()
          await expect(page.getByRole('link',{name:/NOTE-D-02/})).toBeVisible()
        } else {
          await expect(alert).toContainText('保留')
          await expect(select).toBeDisabled()
          await expect(saved).toHaveCount(0)
        }
      }
      await expect(select).toHaveValue('D-02')
      assert.equal(await select.locator('option').nth(plan==='D-01'?1:0).textContent(),unchanged)
      if(['switch','read-failed','staff-match'].includes(scenario))
        assert.deepEqual(await page.evaluate(()=>history.state),{other:'unchanged'})
      const {saves,lookups}=await page.evaluate(()=>({saves:window.saves,lookups:window.lookups}))
      assert.equal(saves.length,1)
      assert.equal(saves[0].orderId,'PO-A')
      assert.equal(saves[0].input.plan_id,plan)
      assert.equal(saves[0].op,staff?'document':'report')
      assert.deepEqual(lookups,scenario==='staff-changed'?saves.concat(saves):staff?saves:[])
    }
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true)
    assert.deepEqual(errors,[])
  } finally {await ctx.close()}
}

test('the selected plan survives a read, unrelated success clears, lost replies never resubmit',async t=>{
  const browser=await chromium.launch({channel:'chrome',headless:true,args:['--disable-background-networking']})
  try {
    for(const width of [320,390,1280])for(const scenario of ['switch','read-failed','before','after','staff-match','staff-held','staff-changed','wrong','removed','revoked'])
      await t.test(width+' '+scenario,()=>exercise(browser,width,scenario))
    for (const width of [320,390,1280]) for(const entry of ['D-01','D-02']) for(const scenario of ['before','after'])
      await t.test(width+' reload '+entry+' '+scenario,()=>exercise(browser,width,scenario,entry))
    for(const change of ['reassigned','edition','revoked','removed'])
      await t.test('reload held '+change,()=>exercise(browser,390,'after','D-01',change))
  } finally {await browser.close()}
})

import {chromium} from '@playwright/test'
import assert from 'node:assert/strict'
const cookie='base64-'+Buffer.from(JSON.stringify({access_token:'local-sales',refresh_token:'mock',expires_at:2e9,user:{id:'00000000-0000-4000-8000-000000000001'}})).toString('base64url')
const browser=await chromium.launch({executablePath:process.env.CHROMIUM,args:['--no-sandbox','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']})
for(const width of [1440,390]) for(let i=0;i<10;i++) for(const port of i%2?[3000,3001]:[3001,3000]){
 const base='http://127.0.0.1:'+port
 for(const [path,target] of [['/clients','検証会社0'],['/','今日の仕事'],['/deals','検証案件0']]){
 const ctx=await browser.newContext({viewport:{width,height:844}})
 await ctx.addCookies([{url:base,name:'sb-127-auth-token',value:cookie}])
 const page=await ctx.newPage()
 const cdp=await ctx.newCDPSession(page)
 if(width===390){
 await cdp.send('Network.enable')
 await cdp.send('Network.emulateNetworkConditions',{offline:false,latency:60,downloadThroughput:1250000,uploadThroughput:250000})
 }
 await page.addInitScript(target=>{
  function check(){
   if(document.querySelector('main')?.innerText.includes(target)){
    requestAnimationFrame(()=>{window.visibleAt=performance.now()})
   }else requestAnimationFrame(check)
  }
  requestAnimationFrame(check)
 },target)
 for(const cold of [true,false]){
 const r=await page.goto(base+path,{waitUntil:'commit'})
 assert.equal(r.status(),200)
 await page.waitForFunction(()=>window.visibleAt>0,null,{timeout:8000})
 const ready=await page.evaluate(()=>Math.round(window.visibleAt))
 await page.waitForLoadState('load')
 const font=await page.evaluate(async()=>{await document.fonts.ready;return Math.round(performance.now())})
 let search=null
 if(path==='/clients'){
 const q=page.getByRole('searchbox').first()
 await q.fill('担当c400')
 await page.waitForFunction(()=>document.querySelector('main').innerText.includes('検証会社400'),null,{timeout:5000})
 assert.equal(await page.getByText('検証会社0',{exact:true}).count(),0)
 }
 console.log(JSON.stringify({width,port,path,i,cold,ready,font,search}))
 }
 await ctx.close()
 }}
await browser.close()

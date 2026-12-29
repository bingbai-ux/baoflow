import {chromium} from '@playwright/test'
import assert from 'node:assert/strict'
const cookie='base64-'+Buffer.from(JSON.stringify({access_token:'local-sales',refresh_token:'mock',expires_at:2e9,user:{id:'00000000-0000-4000-8000-000000000001'}})).toString('base64url')
const browser=await chromium.launch({executablePath:process.env.CHROMIUM,args:['--no-sandbox','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']})
for(const width of [390,1440]) for(let i=0;i<6;i++) for(const port of i%2?[3000,3001]:[3001,3000]){
 const base='http://127.0.0.1:'+port
 for(const path of ['/clients','/','/deals']){
 const ctx=await browser.newContext({viewport:{width,height:844}})
 await ctx.addCookies([{url:base,name:'sb-127-auth-token',value:cookie}])
 const page=await ctx.newPage()
 const cdp=await ctx.newCDPSession(page)
 if(width===390){
 await cdp.send('Network.enable')
 await cdp.send('Network.emulateNetworkConditions',{offline:false,latency:60,downloadThroughput:1250000,uploadThroughput:250000})
 }
 for(const cold of [true,false]){
 const start=performance.now()
 const r=await page.goto(base+path)
 assert.equal(r.status(),200)
 await page.getByText(path==='/clients'?'検証会社0':path==='/'?'今日の仕事':'検証案件0',{exact:true}).first().waitFor({timeout:8000})
 const ready=Math.round(performance.now()-start)
 await page.evaluate(()=>document.fonts.ready.then(()=>true))
 const font=Math.round(performance.now()-start)
 let search=null
 if(path==='/clients'){
 const q=page.getByRole('searchbox').first()
 const t=performance.now()
 await q.fill('担当c400')
 await page.getByText('検証会社400',{exact:true}).waitFor({timeout:5000})
 search=Math.round(performance.now()-t)
 assert.equal(await page.getByText('検証会社0',{exact:true}).count(),0)
 await q.fill('')
 await page.getByText('検証会社0',{exact:true}).waitFor({timeout:5000})
 }
 console.log(JSON.stringify({width,port,path,i,cold,ready,font,search}))
 }
 await ctx.close()
 }}
await browser.close()

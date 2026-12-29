import {chromium} from '@playwright/test'
const base='http://127.0.0.1:3000',id='00000000-0000-4000-8000-000000000001'
const cookie=role=>'base64-'+Buffer.from(JSON.stringify({access_token:'local-'+role,refresh_token:'mock',expires_at:2e9,user:{id}})).toString('base64url')
const browser=await chromium.launch({executablePath:process.env.CHROMIUM || '/usr/bin/chromium',args:['--no-sandbox','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']})
const stats=()=>fetch('http://127.0.0.1:4555/stats').then(r=>r.json())
for(const role of ['client','factory','logistics','sales']){
 const session='sb-127-auth-token='+cookie(role)
 const r=await fetch(base+'/clients',{headers:{cookie:session},redirect:'manual'})
 console.log(JSON.stringify({role,status:r.status,location:r.headers.get('location')}))
 await r.text()
}
for(const width of [1440,390]) for(const path of ['/', '/deals','/deals/'+id,'/deals/'+id+'/quote-builder','/clients','/settings/product-master','/inventory','/analytics','/master?tab=factories','/docs','/archive','/settings','/master','/deals/new'].filter(p=>!process.env.ONLY || p.includes(process.env.ONLY))){
 for(let i=0;i<Number(process.argv[2]||1);i++){
 const ctx=await browser.newContext({viewport:{width,height:844}})
 await ctx.addCookies([{url:base,name:'sb-127-auth-token',value:cookie('sales')}])
 const page=await ctx.newPage()
 for(const cold of [true,false]){
 await stats()
 let requests=0
 const count=()=>requests++
 page.on('request',count)
 const start=performance.now()
 const r=await page.goto(base+path,{timeout:30000})
 await page.waitForFunction(()=>{const t=document.querySelector("main")?.innerText.trim();return t&&!t.includes("読み込んでいます")&&!t.includes("読み込み中")},null,{timeout:2500}).catch(()=>{})
 const ready=performance.now()-start
 await page.waitForTimeout(200)
 const result=await page.evaluate(()=>({title:document.querySelector('main')?.innerText.slice(0,32),bytes:performance.getEntriesByType('resource').concat(performance.getEntriesByType('navigation')).reduce((s,r)=>s+r.transferSize,0),ms:performance.getEntriesByType('navigation')[0].loadEventEnd,ttfb:performance.getEntriesByType('navigation')[0].responseStart}))
 page.off('request',count)
 console.log(JSON.stringify({width,path,i,cold,ready,status:r.status(),...result,requests,db:await stats()}))
 }
 await ctx.close()
 }}
await browser.close()

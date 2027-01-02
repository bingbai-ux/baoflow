// Disposable bench only. Bound expensive renders without caching any response or auth data.
if(process.env.NEXT_PUBLIC_SUPABASE_URL!=='http://127.0.0.1:4555') throw Error('mock only')
require('./isolate.cjs')
const next=require('next')({dev:false,hostname:'127.0.0.1',port:3000})
const handler=next.getRequestHandler()
const limit=Number(process.env.RENDER_LIMIT||Infinity)
let active=0
const pending=[]
function drain(){
 while(active<limit&&pending.length){
  const {req,res,received}=pending.shift()
  if(res.destroyed)continue
  res.setHeader('X-Fixture-Queue-Ms',String(Math.round(performance.now()-received)))
  active++
  Promise.resolve(handler(req,res)).catch(()=>res.destroy()).finally(()=>{active--;drain()})
 }
}
next.prepare().then(()=>require('node:http').createServer((req,res)=>{
 if(pending.length>=1000){res.writeHead(503,{'retry-after':'5'});res.end();return}
 pending.push({req,res,received:performance.now()});drain()
}).listen(3000,'127.0.0.1',2048))

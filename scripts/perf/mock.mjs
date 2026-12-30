import http from 'node:http'
const id='00000000-0000-4000-8000-000000000001',date='2026-01-01T00:00:00Z'
let stats={}
const seen=new Set()
const clients=Array.from({length:+process.env.ROWS||401},(_,i)=>({id:'c'+i,company_name:'検証会社'+i,short_name:null,address:'合成住所'+i,industry:'食品'}))
const deals=Array.from({length:11},(_,i)=>({id:i?'d'+i:id,deal_code:'TEST'+i,deal_name:'検証案件'+i,client_name_text:'検証会社'+i,client_id:'c'+i,brand_text:null,process_stage:1,simple_status:'new',created_at:date,archived_at:null,sales_user:null,deal_intakes:null,deal_productions:null,deal_shipments:null,...Object.fromEntries('deal_products deal_quotes rfq_requests documents customer_confirmations price_offers order_agreements client_document_packets production_sample_rounds inbound_shipments deal_receipts'.split(' ').map(k=>[k,[]]))}))
http.createServer((req,res)=>{
 const u=new URL(req.url,'http://localhost'),p=u.searchParams,t=u.pathname.split('/').at(-1)
 if(t==='sample-users'){res.end(String(seen.size));seen.clear();return}
 const tag=process.env.DISTINCT_SALES==='1' && /^Bearer sample-(\d{1,5})-sales$/i.exec(req.headers.authorization||'')
 const account=tag ? '10000000-0000-4000-8000-'+tag[1].padStart(12,'0') : id
 if(t==='user' && tag)seen.add(account)
 if(t==='stats'){res.end(JSON.stringify(stats));stats={};return}
 stats[t]=(stats[t]||0)+1
 const role=['factory','client','logistics'].find(x=>req.headers.authorization?.endsWith(x))||'sales'
 const user={id:account,role:'authenticated',email:tag?account+'@example.invalid':'local@example.invalid',app_metadata:{},user_metadata:{}}
 const data={system_settings:[{id,default_exchange_rate:150,default_tax_rate:0.1,default_cost_ratio:0.5}],profiles:[{id:account,role,display_name:'検証'}],clients,brands:clients.map(c=>({id:c.id,client_id:c.id,name:'ブランド'+c.id})),client_contacts:clients.map(c=>({id:c.id,client_id:c.id,name:'担当'+c.id})),deals}[t]||[]
 const offset=+p.get('offset'),limit=+(p.get('limit')||1000)
 const rows=data.slice(offset,offset+limit).map(row=>Object.fromEntries(Object.entries(row).filter(([k])=>!p.get('select')||p.get('select')==='*'||p.get('select').includes(k))))
 const body=t==='user'?user:req.headers.accept?.includes('object')?rows[0]??null:rows
 res.setHeader('Content-Type','application/json')
 res.setHeader('Content-Range','*/'+data.length)
 setTimeout(()=>res.end(JSON.stringify(body)),12)
}).listen(4555,'127.0.0.1',2048)

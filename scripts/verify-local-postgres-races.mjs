// One fresh local stack for each run. No caller-supplied projects or endpoints.
import { startSandbox, testEnv } from './local-supabase-stack.mjs'
import { inspectStack } from './run-local-supabase-e2e.mjs'
import { realpathSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import assert from 'node:assert/strict'
if(process.argv.length!==2)throw Error('No project arguments allowed for this disposable run')
const docker='/opt/homebrew/bin/docker', context=testEnv.DOCKER_CONTEXT
let container
const warehouse=randomUUID(),grant=randomUUID(),revocation=randomUUID()
const runId=randomUUID(), app=`bao-race-${runId.slice(0,8)}`
const id=Object.fromEntries(['admin','sales','clientUser','logistics','factoryUser','factoryOtherUser','client','otherClient','factory','otherFactory','deal','product','variant','q1','q2','stock1','stock2','stock3','otherStock','r1','r2','r3','receive','receiveLine'].map(k=>[k,randomUUID()]))
const dockerRun=args=>new Promise(resolve=>{const p=spawn(docker,['--context',context,...args],{stdio:['pipe','pipe','pipe'],env:testEnv});let stdout='',stderr='';p.stdout.on('data',b=>stdout+=b);p.stderr.on('data',b=>stderr+=b);p.on('error',e=>resolve({code:-1,stdout,stderr:e.message}));p.on('close',code=>resolve({code,stdout,stderr}));p.stdin.end()})
function raw(sql){return new Promise(resolve=>{const p=spawn(docker,['--context',context,'exec','-i',container,'psql','-X','-qAt','-v','ON_ERROR_STOP=1','-U','postgres','-d','postgres'],{stdio:['pipe','pipe','pipe'],env:testEnv});let stdout='',stderr='';p.stdout.on('data',b=>stdout+=b);p.stderr.on('data',b=>stderr+=b);p.on('error',e=>resolve({code:-1,stdout,stderr:e.message}));p.on('close',code=>resolve({code,stdout,stderr}));p.stdin.end(sql)})}
async function sql(text){const r=await raw(text);assert.equal(r.code,0,r.stderr);return r.stdout.trim()}
function auth(user,role='authenticated'){return `set local role ${role};select set_config('request.jwt.claim.sub','${user||''}',true);select set_config('request.jwt.claims','${JSON.stringify(user?{sub:user,role}:{role})}',true);`}
const tx=(user,text,hold=0,name=app,role='authenticated')=>raw(`begin;set local application_name='${name}';set local statement_timeout='8s';${auth(user,role)}${text};${hold?`select pg_sleep(${hold});`:''}commit;`)
const number=async q=>Number(await sql(q))
const scalar=async(user,q)=>{const r=await tx(user,q);assert.equal(r.code,0,r.stderr);return r.stdout.trim().split('\n').at(-1)}
async function race(label,user,a,b,{oneFails=false,sameResult=false,role='authenticated',second=user,denial=/在庫|足りません|超え/}={}){
 const name=`${app}-${label}`;const pa=tx(user,a,1.5,name,role);let holding=false;
 for(let i=0;i<10;i++){if(await number(`select count(*) from pg_stat_activity where application_name='${name}' and wait_event='PgSleep'`)>0){holding=true;break}await new Promise(r=>setTimeout(r,80))}
 if(!holding){const failure=await pa;assert.fail(`${label}: first transaction did not hold lock: ${failure.stderr}`)}const pb=tx(second,b,0,name,role);
 let blocked=false;
 for(let i=0;i<6;i++){await new Promise(r=>setTimeout(r,90));if(await number(`select count(*) from pg_stat_activity where application_name='${name}' and wait_event_type='Lock'`)>0){blocked=true;break}}
 const results=await Promise.all([pa,pb]);assert.ok(blocked,`${label}: no database lock wait observed`);
 assert.equal(results.filter(r=>r.code===0).length,oneFails?1:2,results.map(r=>r.stderr).join('\n'));
 if(oneFails) assert.match(results.find(r=>r.code!==0).stderr,denial);
 if(sameResult){
   const field=sameResult===true?'orderId':sameResult
   // set_config() prints the test claims before the business result.
   // Missing identifiers must fail, even if both sessions omit them.
   const ids=results.map(r=>JSON.parse(r.stdout.split('\n').filter(line=>line.startsWith('{')).at(-1))?.[field])
   assert.ok(ids.every(v=>typeof v==='string'&&/^[a-f0-9-]{36}$/.test(v)))
   assert.equal(ids[0],ids[1])
 }
 console.log(`PASS ${label}: separate connections observed lock wait; ${oneFails?'one safely rejected':'both completed safely'}`)
}
async function denied(user,statement,pattern){const r=await tx(user,statement);assert.notEqual(r.code,0,'forbidden operation succeeded');if(pattern)assert.match(r.stderr,pattern)}
const stack=startSandbox()
try{
 const {project}=inspectStack(realpathSync(stack.workdir))
 assert.match(project,/^bao-check-[a-f0-9]{12}$/)
 container='supabase_db_'+project
 const inspect=await dockerRun(['inspect','--format','{{.Name}}',container]);assert.equal(inspect.code,0,`Authorized isolated container is not available: ${inspect.stderr}`);assert.equal(inspect.stdout.trim(),'/'+container)
 assert.equal(await sql(`select current_database()='postgres' and to_regprocedure('public.issue_document_atomic(uuid,uuid,text,jsonb,jsonb)') is not null and to_regprocedure('public.create_factory_order_atomic(uuid,uuid,text)') is not null`),'t','Local schema is not ready through migration 047')
 // All values below are synthetic, unrelated to customer records.
 await sql(`begin;
 insert into clients(id,company_name) values('${id.client}','Synthetic race ${runId}'),('${id.otherClient}','Synthetic other ${runId}');
 insert into factories(id,factory_name,basic_info_completed) values('${id.factory}','Synthetic factory ${runId}',true),('${id.otherFactory}','Synthetic other factory ${runId}',true);
 insert into auth.users(id,email,aud,role,raw_user_meta_data) values
 ${['admin','sales','clientUser','logistics','factoryUser','factoryOtherUser'].map(k=>`('${id[k]}','race-${k}-${runId}@example.invalid','authenticated','authenticated','{}')`).join(',')};
 update profiles set role='admin' where id='${id.admin}';update profiles set role='sales' where id='${id.sales}';
 update profiles set role='client',client_id='${id.client}' where id='${id.clientUser}';
 insert into logistics_partners(id,partner_kind,company_name) values('${warehouse}','warehouse','Synthetic warehouse');
 update profiles set role='logistics',display_name='Custody',logistics_partner_id='${warehouse}' where id='${id.logistics}';
 update profiles set role='factory',factory_id='${id.factory}' where id='${id.factoryUser}';update profiles set role='factory',factory_id='${id.otherFactory}' where id='${id.factoryOtherUser}';
 insert into deals(id,deal_code,deal_name,client_id,sales_user_id,simple_status) values('${id.deal}','RACE-${runId}','Synthetic concurrency ${runId}','${id.client}','${id.sales}','data_confirmed');
 insert into deal_products(id,deal_id,product_no,description) values('${id.product}','${id.deal}',1,'Synthetic bags');
 insert into deal_product_variants(id,product_id,variant_label,pcs_per_carton) values('${id.variant}','${id.product}','Synthetic specification',100);
 insert into deal_quotes(id,deal_id,variant_id,quantity,moq,factory_unit_price_usd,selling_price_jpy,total_billing_jpy,total_billing_tax_jpy,cost_ratio,exchange_rate,status)
 values('${id.q1}','${id.deal}','${id.variant}',100,50,1,300,30000,33000,0.5,150,'drafting'),('${id.q2}','${id.deal}','${id.variant}',200,50,1,300,60000,66000,0.5,150,'drafting');
 insert into inventory_items(id,client_id,item_name) values('${id.stock1}','${id.client}','Synthetic same request'),('${id.stock2}','${id.client}','Synthetic oversell'),('${id.stock3}','${id.client}','Synthetic manual'),('${id.otherStock}','${id.otherClient}','Synthetic other company');
 insert into inventory_transactions(item_id,tx_type,quantity_delta,created_by) values('${id.stock1}','inbound',10,'${id.sales}'),('${id.stock2}','inbound',10,'${id.sales}'),('${id.stock3}','inbound',10,'${id.sales}'),('${id.otherStock}','inbound',10,'${id.sales}');
 ${auth(id.clientUser)}
 insert into shipment_requests(id,request_no,client_id,status,requested_by) values('${id.r1}','R1-${runId}','${id.client}','requested','${id.clientUser}'),('${id.r2}','R2-${runId}','${id.client}','requested','${id.clientUser}'),('${id.r3}','R3-${runId}','${id.client}','requested','${id.clientUser}');
 insert into shipment_request_items(request_id,item_id,quantity) values('${id.r1}','${id.stock1}',6),('${id.r2}','${id.stock2}',6),('${id.r3}','${id.stock2}',6);
 reset role;select set_config('request.jwt.claim.sub','',true);select set_config('request.jwt.claims','{}',true);
 insert into inbound_shipments(id,shipment_no,client_id,created_by) values('${id.receive}','IB-${runId}','${id.client}','${id.sales}');
 insert into inbound_shipment_items(id,shipment_id,item_name,expected_quantity) values('${id.receiveLine}','${id.receive}','Synthetic receipt',5);
 commit;`)
 const access=(allow,request=allow?grant:revocation,previous=allow?null:grant)=>`select public.phase1_warehouse_access('${request}',jsonb_build_object(
   'decision','${allow?'allow':'revoke'}','operatorId','${id.logistics}',
   'operator',jsonb_build_array('Custody',(select email from profiles where id='${id.logistics}')),
   'partnerId','${warehouse}','partner','Synthetic warehouse','clientId','${id.client}','client','Synthetic race ${runId}',
   'previous',${previous?"'"+previous+"'":'null'},
   'through',${allow?"((now() at time zone 'Asia/Tokyo')::date+2)::text":"null"},'confirmed',true,
   'reason','Verified warehouse assignment for this synthetic client'))`
 assert.equal(await scalar(id.logistics,`select count(*) from inventory_items`),'0')
 assert.equal(await scalar(id.admin,access(true)),grant)

 const approve=request=>`update shipment_requests set status='confirmed',confirmed_by=auth.uid() where id='${request}'`
 await scalar(id.sales,approve(id.r1))
 await race('competing-reservations',id.sales,approve(id.r2),approve(id.r3),{oneFails:true})
 assert.equal(await number(`select count(*) from shipment_requests where status='confirmed' and id in ('${id.r2}','${id.r3}')`),1)
 await denied(id.logistics,`select record_inventory_transaction_atomic('{"item_id":"${id.stock2}","tx_type":"outbound","quantity":5}')`,/出荷承認済み/)
 assert.equal(await number(`select quantity_on_hand from inventory_items where id='${id.stock2}'`),10)
 await race('same-shipment',id.logistics,`select ship_shipment_request_atomic('${id.r1}')`,`select ship_shipment_request_atomic('${id.r1}')`)
 assert.equal(await number(`select quantity_on_hand from inventory_items where id='${id.stock1}'`),4);assert.equal(await number(`select count(*) from inventory_transactions where item_id='${id.stock1}' and tx_type='outbound'`),1)
 await race('oversell',id.logistics,`select ship_shipment_request_atomic('${id.r2}')`,`select record_inventory_transaction_atomic('{"item_id":"${id.stock2}","tx_type":"outbound","quantity":6}')`,{oneFails:true});assert.equal(await number(`select quantity_on_hand from inventory_items where id='${id.stock2}'`),4)
 await race('same-receipt',id.logistics,`select receive_inbound_shipment_atomic('${id.receive}','[{"line_id":"${id.receiveLine}","received_quantity":5}]')`,`select receive_inbound_shipment_atomic('${id.receive}','[{"line_id":"${id.receiveLine}","received_quantity":5}]')`);assert.equal(await number(`select quantity_on_hand from inventory_items where id=(select item_id from inbound_shipment_items where id='${id.receiveLine}')`),5)
 const manual=`select record_inventory_transaction_atomic('{"item_id":"${id.stock3}","tx_type":"outbound","quantity":7}')`
 await race('manual-oversell',id.logistics,manual,manual,{oneFails:true});assert.equal(await number(`select quantity_on_hand from inventory_items where id='${id.stock3}'`),3)
 const stockSeen=()=>sql(`select jsonb_build_object('id',id,'client',client_id,'deal',deal_id,'unit',unit,
   'quantity',quantity_on_hand,'cartons',cartons_on_hand,'updatedAt',updated_at) from inventory_items where id='${id.stock3}'`)
 const post=(request,seen)=>`select phase1_stock_entry('${request}','movement',
   '{"item_id":"${id.stock3}","tx_type":"inbound","quantity":5}','${seen}')`
 const stockRequest=randomUUID(), firstPost=post(stockRequest,await stockSeen())
 const checkStock=`select phase1_stock_entry('${stockRequest}','check',null,null)->>'state'`
 await race('stock-repeat',id.logistics,firstPost,firstPost,{sameResult:'movementId'})
 assert.equal(await scalar(id.logistics,checkStock),'recorded')
 assert.equal(await scalar(id.sales,checkStock),'unconfirmed')
 assert.equal(await number(`select quantity_on_hand from inventory_items where id='${id.stock3}'`),8)
 const sameView=await stockSeen()
 await race('stock-two-views',id.logistics,post(randomUUID(),sameView),post(randomUUID(),sameView),
   {oneFails:true,second:id.sales,denial:/STOCK_CHANGED/})
 assert.equal(await number(`select quantity_on_hand from inventory_items where id='${id.stock3}'`),13)
 assert.equal(await number(`select count(*) from bao_stock.receipts where item_id='${id.stock3}'`),2)
 await race('quote-selection',id.sales,`select select_quote_atomic('${id.q1}')`,`select select_quote_atomic('${id.q2}')`);assert.equal(await number(`select count(*) from deal_quotes where deal_id='${id.deal}' and status='approved'`),1)
 const selected=await sql(`select id from deal_quotes where deal_id='${id.deal}' and status='approved'`)
 await race('same-factory-order',id.sales,`select create_factory_order_atomic('${selected}','${id.factory}','PO-A-${runId}')`,`select create_factory_order_atomic('${selected}','${id.factory}','PO-B-${runId}')`,{sameResult:true});assert.equal(await number(`select count(*) from factory_purchase_orders where deal_id='${id.deal}'`),1)
 const order=await sql(`select id from factory_purchase_orders where deal_id='${id.deal}'`),qty=await number(`select quantity from factory_purchase_orders where id='${order}'`)
 const plan=`select create_inbound_shipment_atomic('{"purchase_order_id":"${order}","request_key":"${runId}","lines":[{"item_name":"Synthetic ordered bags","expected_quantity":${qty}}]}','IB-ORDER-${runId}')`
 await race('same-order-inbound',id.sales,plan,plan);assert.equal(await number(`select count(*) from inbound_shipments where purchase_order_id='${order}'`),1)
 // Competing different plan keys must not reserve more than the factory ordered.
 await sql(`update inbound_shipments set status='cancelled' where purchase_order_id='${order}'`)
 const partialPlan=(key,orderId)=>`select create_inbound_shipment_atomic('{"purchase_order_id":"${orderId}","request_key":"${key}","lines":[{"item_name":"Synthetic ordered bags","expected_quantity":${qty}}]}','IB-PART-${key}')`
 await race('order-plan-overschedule',id.sales,partialPlan(runId+'-A',order),partialPlan(runId+'-B',order.toUpperCase()),{oneFails:true})
 assert.equal(await number(`select count(*) from inbound_shipments where purchase_order_id='${order}' and status<>'cancelled'`),1)
 // Real policies / helpers from migrations, not substitute policies or role stubs.
 for(const [role,user] of [['admin',id.admin],['sales',id.sales],['client',id.clientUser],['logistics',id.logistics],['factory',id.factoryUser]]){
  assert.equal(await scalar(user,'select current_app_role()'),role)
  const principal=JSON.parse(await scalar(user,'select public.phase1_page_actor()'))
  assert.equal(principal.role,role)
  assert.equal(principal.id,user)
  assert.equal(principal.factoryId,role==='factory'?id.factory:null)
  if(role!=='factory'&&role!=='logistics')assert.equal(principal.label,null)
  const ownOrders=Number(await scalar(user,`select count(*) from factory_purchase_orders where deal_id='${id.deal}'`));assert.equal(ownOrders,['admin','sales','factory'].includes(role)?1:0)
  const ownStock=Number(await scalar(user,`select count(*) from inventory_items where id='${id.stock1}'`));assert.equal(ownStock,role==='factory'?0:1)
  const otherStock=Number(await scalar(user,`select count(*) from inventory_items where id='${id.otherStock}'`));assert.equal(otherStock,['admin','sales'].includes(role)?1:0)
  if(!['admin','sales'].includes(role)) await denied(user,`select select_quote_atomic('${selected}')`,/営業・管理者/)
 }
 assert.equal(Number(await scalar(id.factoryOtherUser,`select count(*) from factory_purchase_orders where deal_id='${id.deal}'`)),0)
 await denied(id.sales,`update factory_purchase_orders set quantity=1 where id='${order}'`,/permission denied/);
 await denied(id.sales,`delete from factory_purchase_orders where id='${order}'`,/permission denied/);
 assert.equal(await scalar(id.clientUser,`with changed as (update profiles set role='admin' where id='${id.clientUser}' returning id) select count(*) from changed`),'0');
 assert.equal(await scalar(id.clientUser,'select current_app_role()'),'client');
 await denied(id.clientUser,`select create_shipment_request_atomic('{"destination_name":"Synthetic destination","items":[{"item_id":"${id.otherStock}","quantity":1}]}','SR-FORBIDDEN-${runId}')`,/クライアント/)
 await denied(id.clientUser,`select record_inventory_transaction_atomic('{"item_id":"${id.stock1}","tx_type":"inbound","quantity":1}')`,/権限/)
 await denied(id.logistics,`update shipment_requests set status='cancelled' where id='${id.r3}'`,/営業・管理者|変更|WAREHOUSE_REQUEST/)
 const unassigned=await raw(`begin;${auth(null,'anon')}select public.phase1_page_actor();rollback;`)
 assert.notEqual(unassigned.code,0)
 const anon=await raw(`begin;${auth(null,'anon')}select create_factory_order_atomic('${selected}','${id.factory}','PO-ANON');rollback;`);assert.notEqual(anon.code,0)
 console.log('PASS actual RLS: admin / sales / client / logistics / factory / other factory / anonymous')
 // Simultaneous withdrawal and stock adjustment use independent sessions.
 // A write queued behind the manager must check the updated grant.
 const sent=`select record_inventory_transaction_atomic('{"item_id":"${id.stock1}","tx_type":"outbound","quantity":1}')`
 const countBefore=await number(`select quantity_on_hand from inventory_items where id='${id.stock1}'`)
 await race('revoke-before-write',id.admin,access(false),sent,
   {second:id.logistics,oneFails:true,denial:/WAREHOUSE_DENIED|row-level security|権限/})
 assert.equal(await number(`select quantity_on_hand from inventory_items where id='${id.stock1}'`),countBefore)
 assert.equal(await scalar(id.logistics,'select count(*) from inventory_items'),'0')
 assert.equal(await scalar(id.logistics,checkStock),'unconfirmed')
 await denied(id.logistics,firstPost,/STOCK_DENIED/)
 // A direct edit is allowed while assigned. Repeat the withdrawal while the
 // edit waits on an item lock. Its statement started with a valid grant.
 const renewed=randomUUID(),withdrawn=randomUUID()
 assert.equal(await scalar(id.admin,access(true,renewed,revocation)),renewed)
 const change=value=>`update inventory_items set location_note='${value}' where id='${id.stock1}' returning location_note`
 assert.equal(await scalar(id.logistics,change('Assigned')), 'Assigned')
 const hold=`select id from inventory_items where id='${id.stock1}' for update;${access(false,withdrawn,renewed)}`
 await race('revoke-during-location-edit',id.admin,hold,change('Should be rejected'),
   {second:id.logistics,oneFails:true,denial:/WAREHOUSE_DENIED|row-level security|権限/})
 assert.equal(await sql(`select location_note from inventory_items where id='${id.stock1}'`),'Assigned')
 assert.equal(await scalar(id.logistics,'select count(*) from inventory_items'),'0')
 // A legacy operator edits the label while another confirms dispatch.
 // The new writer must observe the edited revision after waiting for the
 // original writer's transaction, before a sender could receive a recipient.
 const legacy=randomUUID()
 await sql(`insert into deals(id,deal_code,deal_name,client_id,sales_user_id,simple_status)
  values('${legacy}','SHIP-${runId}','Synthetic single shipment','${id.client}','${id.sales}','data_confirmed');
  insert into deal_productions(deal_id,finished_at) values('${legacy}',now());
  insert into deal_shipments(deal_id,completion_received_at,ship_to_name,ship_to_address,carton_count,requested_at,packed_at)
    values('${legacy}',now(),'Dispatch','First address',3,now(),now());`)
 const label=()=>sql(`select jsonb_build_object('shipTo',jsonb_build_object('name',ship_to_name,'address',ship_to_address,
    'phone','','postalCode',''),'cartonCount',carton_count,'inspectionDays',inspection_days,'requestedAt',requested_at,
    'packedAt',packed_at,'revision',updated_at)::text from deal_shipments where deal_id='${legacy}'`)
 const changeLabel=`select save_deal_shipment('${legacy}','destination','{"name":"Dispatch","address":"Second address","carton_count":4}')`
 const dispatch=expected=>`select phase1_save_deal_shipment('${legacy}','shipped',jsonb_build_object(
   'carrier','Synthetic','tracking_number','CHECK-1','shipped_on',(now() at time zone 'Asia/Tokyo')::date),'${expected}')`
 const staleDispatch=dispatch(await label())
 await race('dispatch-label-revision',id.admin,changeLabel,staleDispatch,
   {oneFails:true,second:id.sales,denial:/発送内容が変更/})
 assert.equal(await number(`select count(*) from deal_shipments where deal_id='${legacy}' and carton_count=4
   and ship_to_address='Second address' and shipped_on is null and notify_status is null`),1)
 const currentDispatch=dispatch(await label())
 await denied(id.clientUser,currentDispatch,/営業・管理者/)
 await race('dispatch-once',id.sales,currentDispatch,currentDispatch,
   {oneFails:true,second:id.admin,denial:/発送済み/})
 assert.equal(await number(`select count(*) from deal_shipments where deal_id='${legacy}'
    and tracking_number='CHECK-1' and shipped_on is not null and notify_status is null`),1)
 // Separate, synthetic mailbox. These exercises use only database
 // receipts, with no mail provider, external credential or outbound worker.
 const mailDeal=randomUUID(),contact=randomUUID(),form=randomUUID()
 await sql(`begin;
   insert into client_contacts(id,client_id,name,email,is_primary)
     values('${contact}','${id.client}','Buyer','initial@example.test',true);
   insert into deals(id,deal_code,deal_name,client_id,contact_id,sales_user_id)
     values('${mailDeal}','POST-${runId}','Mail concurrency','${id.client}','${contact}','${id.sales}');
   commit;`)
 const claim=(key,address)=>`select public.phase1_claim_talk_mail('${mailDeal}','${key}',jsonb_build_object(
    'party','client','clientId','${id.client}','contactId','${contact}','name','Buyer','recipient','${address}',
    'dealCode','POST-${runId}','dealName','Mail concurrency','subject','Single note',
    'body','Synthetic question','fingerprint',repeat('d',64),'revision',0))`
 const rows=()=>number(`select count(*) from phase1_talk_receipts where deal_id='${mailDeal}'`)
 const send=claim(form,'current@example.test')
 await denied(id.clientUser,send,/TALK_DENIED/)
 await race('talk-contact-change',id.admin,
   `update client_contacts set email='current@example.test' where id='${contact}'`,claim(form,'initial@example.test'),
   {oneFails:true,second:id.sales,denial:/TALK_CHANGED/})
 assert.equal(await rows(),0)
 await race('talk-double-claim',id.sales,send,claim(randomUUID(),'current@example.test'),
   {oneFails:true,second:id.admin,denial:/TALK_PENDING/})
 assert.equal(await rows(),1)
 const receipt=await sql(`select id from phase1_talk_receipts where deal_id='${mailDeal}' and status='attempting'`)
 assert.match(receipt,/^[a-f0-9-]{36}$/)
 const acknowledge=`select public.phase1_finish_talk_mail('${form}','${receipt}','accepted','proof-${runId}')`
 await denied(id.admin,acknowledge,/permission denied/)
 await race('talk-proof-replay',null,acknowledge,acknowledge,{role:'service_role'})
 assert.equal(await rows(),1)
 assert.equal(await number(`select count(*) from deal_communications where deal_id='${mailDeal}' and body='Synthetic question'`),1)
 assert.equal(await number(`select count(*) from deal_status_history where deal_id='${mailDeal}' and kind='comm'`),1)
 const replay=JSON.parse(await scalar(id.sales,send))
 assert.equal(replay.state,'accepted')
 assert.equal(replay.claimed,false)
 assert.equal(replay.messageId,await sql(`select communication_id from phase1_talk_receipts where id='${receipt}'`))
 console.log('PASS all local PostgreSQL concurrency and role checks')
}finally{
 stack.close()
 console.log('CLEANUP closed the disposable local stack')
}

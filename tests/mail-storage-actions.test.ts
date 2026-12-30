import * as mailTransport from '../src/lib/process/mail-transport'
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'

// Evaluate the real action modules with completely substituted dependencies.
// No host process.env, real fetch, Supabase client, Storage or Next runtime is loaded.
const nodeRequire=createRequire(import.meta.url)
const compiled=new Map<string,string>()
const staffDeal='33333333-3333-4333-8333-333333333333'
function harness(role='sales'){
 const env:Record<string,string>={RESEND_API_KEY:'synthetic-no-secret',RFQ_MAIL_FROM:'Synthetic Sender <sender@example.test>',NEXT_PUBLIC_APP_URL:'https://app.example.test'}
 const calls:{kind:string;value?:unknown}[]=[]
 const state={role,authenticated:true,uploadFailure:false,cleanupFailure:false,pdfFailure:false,badClaim:false,truncatedReceipt:false,providerId:'synthetic-provider-id',mailFailure:400,mailResponses:[true],mailThrow:false,dbFailures:new Set<string>(),rows:{
  deals:[{id:'deal',archived_at:null}],deal_products:[{id:'product',deal_id:'deal',thumbnail_url:'https://storage.example.test/storage/v1/object/public/deal-images/deal/old.png'}],
  deal_design_files:[{id:'file',deal_id:'deal',storage_path:'deal/old.pdf',version_number:1}],
  rfq_factory_invitations:[{id:'invitation',rfq_id:'rfq',factory_id:'factory',external_form_id:'form',invitation_sent_at:null}],
  rfq_requests:[{id:'rfq',rfq_number:'RFQ-TEST',status:'open',request_message:'<b>Customer message</b>',response_deadline:null}],
  external_forms:[{id:'form',form_type:'rfq_response',related_id:'invitation',token:'synthetic-only-token',status:'pending',cancelled_at:null,expires_at:'2100-01-01T00:00:00Z'}],
  factories:[{id:'factory',factory_name:'<script>Factory</script>',contact_email:'factory@example.test'}],
  inventory_items:[{id:'item',deal_id:'deal',client_id:'buyer',thumbnail_url:'old.png'}],
  storage_billing:[{id:'bill',client_id:'buyer',invoice_document_id:'storage-doc',snapshot:{document_number:'STI-TEST',total:4510,input:{recipient:'client@example.test',month:'2026-08',due_date:'2026-09-30'}}}],
 } as Record<string,Array<Record<string,unknown>>>}
 const privatePath=staffDeal+'/work/44444444-4444-4444-8444-444444444444'
 let bytes:Blob|null=null
 const storage={
  download:async(path:string)=>{
   calls.push({kind:'download',value:path})
   return {data:state.dbFailures.has('corrupt_file')?attachment().slice(1):bytes,error:null}
  },
  upload:async(path:string,file:Blob)=>{calls.push({kind:'upload',value:path});if(!state.uploadFailure&&(path===privatePath||path.includes('/inventory/')||path.includes('/product/')))bytes=file;return {error:state.uploadFailure?{message:'synthetic upload failure'}:null}},
  getPublicUrl:(path:string)=>({data:{publicUrl:`https://storage.example.test/storage/v1/object/public/deal-images/${path}`}}),
  remove:async(paths:string[])=>{calls.push({kind:'remove',value:structuredClone(paths)});return {data:state.cleanupFailure?null:paths.map(name=>({name})),error:state.cleanupFailure?{message:'synthetic cleanup failure'}:null}},
 }
 const receipts=new Map<string, {status:string;attemptId:string}>()
 const client={rpc:async(name:string,args:Record<string,any>)=>{
  calls.push({kind:'rpc:'+name})
  if(state.dbFailures.has('rpc:'+name))return {data:null,error:{message:'synthetic DB failure'}}
  if(name==='phase1_plan_staff_file')return {data:{id:privatePath.split('/')[2],path:privatePath,
    stamp:bytes?{object:'55555555-5555-4555-8555-555555555555',generation:'original'}:null,complete:false},error:null}
  if(name==='phase1_commit_staff_file')return {data:{id:args.p_id,deal_id:staffDeal,file_size_bytes:bytes?.size,
    file_url:'/api/case-files/'+args.p_id,storage_path:privatePath,file_extension:'pdf'},error:null}
  if(name==='claim_rfq_email'||name==='claim_rfq_email_v2'||name==='claim_storage_invoice_email'){
   if(name==='claim_storage_invoice_email'&&state.badClaim)return {data:{claimed:'false',attemptId:''},error:null}
   const receipt=receipts.get(args.p_invitation_id||args.p_document_id)
   if(receipt)return {data:{claimed:false,...receipt},error:null}
   const newReceipt={status:'attempting',attemptId:'10000000-0000-4000-9000-000000000111'};receipts.set(args.p_invitation_id||args.p_document_id,newReceipt)
   if(name==='claim_rfq_email_v2')state.rows.rfq_email_receipts=[{invitation_id:args.p_invitation_id,status:'attempting'}]
   return {data:{claimed:true,...newReceipt},error:null}
  }
  if(name==='finish_rfq_email'||name==='finish_storage_invoice_email'){
   receipts.get(args.p_invitation_id||args.p_document_id)!.status=args.p_status
   if(state.rows.rfq_email_receipts?.[0])state.rows.rfq_email_receipts[0].status=args.p_status
   if(name==='finish_rfq_email'&&args.p_status==='accepted')state.rows.rfq_factory_invitations[0].invitation_sent_at='synthetic-sent'
   return {data:null,error:null}
  }
  throw new Error('Unexpected RPC '+name)
 },auth:{getUser:async()=>({data:{user:state.authenticated?{id:'staff'}:null},error:null})},storage:{from:()=>storage},from:(table:string)=>{
  let operation='read';let payload:Record<string,unknown>={};const filters:Array<[string,unknown]>=[];let limit=Infinity,offset=0
  const resolve=(single=false)=>{
   calls.push({kind:`${operation}:${table}`})
   if(state.dbFailures.has(`${operation}:${table}`))return {data:null,error:{code:'42501',message:'synthetic DB failure'}}
   if(table==='profiles')return {data:{role:state.role,client_id:'buyer'},error:null}
   let rows=(state.rows[table]||[]).filter(row=>filters.every(([key,value])=>Array.isArray(value)?value.includes(row[key]):row[key]===value))
   const count=rows.length+Number(table==='document_email_receipts'&&state.truncatedReceipt)
   rows=rows.slice(offset,offset+limit)
   if(operation==='update')rows.forEach(row=>Object.assign(row,payload))
   if(operation==='delete')state.rows[table]=(state.rows[table]||[]).filter(row=>!rows.includes(row))
   if(operation==='insert'){const row={id:'new-file',...payload};(state.rows[table]||=[]).push(row);rows=[row]}
   return {count,data:structuredClone(single?(rows[0]||null):rows),error:null}
  }
  const query: any={select:(_fields?:string)=>query,eq:(key:string,value:unknown)=>{filters.push([key,value]);return query},is:(key:string,value:unknown)=>{filters.push([key,value]);return query},order:()=>query,range:(from:number,to:number)=>{offset=from;limit=to-from+1;return query},in:(key:string,values:unknown[])=>{filters.push([key,values]);return query},limit:(n:number)=>{limit=n;return query},insert:(data:Record<string,unknown>)=>{operation='insert';payload=data;return query},update:(data:Record<string,unknown>)=>{operation='update';payload=data;return query},delete:()=>{operation='delete';return query},single:async()=>resolve(true),maybeSingle:async()=>resolve(true),then:(fulfilled:(value:unknown)=>unknown,rejected?:(error:unknown)=>unknown)=>Promise.resolve(resolve()).then(fulfilled,rejected)}
  return query
 }}
 const modules=new Map<string,Record<string,any>>()
 function load(relative:string):Record<string,any>{
  if(modules.has(relative))return modules.get(relative)!
  const exports:Record<string,any>={};modules.set(relative,exports)
  if(!compiled.has(relative))compiled.set(relative,ts.transpileModule(readFileSync(new URL('../src/'+relative,import.meta.url),'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,esModuleInterop:true}}).outputText)
  const require=(id:string):unknown=>{
   if(id==='@/lib/process/mail-transport')return mailTransport
   if(id==='@/lib/supabase/server')return {createClient:async()=>client}
   if(id==='@/lib/supabase/read-pages')return load('lib/supabase/read-pages.ts')
   if(id==='next/cache')return {revalidatePath:(path:string)=>calls.push({kind:'revalidate',value:path})}
   if(id==='@/lib/process/item-image')return load('lib/process/item-image.ts')
   if(id==='@/lib/process/file-preview')return load('lib/process/file-preview.ts')
   if(id==='@/lib/process/staff-file-server')return load('lib/process/staff-file-server.ts')
   if(id==='@/lib/actions/deal-access')return load('lib/actions/deal-access.ts')
   if(id==='./deal-access')return load('lib/actions/deal-access.ts')
   if(id==='@/lib/deals/rfq-preview')return load('lib/deals/rfq-preview.ts')
   if(id==='@/lib/process/package-spec')return load('lib/process/package-spec.ts')
   if(relative==='lib/process/package-spec.ts'&&id==='./roll-spec-notes')return load('lib/process/roll-spec-notes.ts')
   if(id==='@/lib/utils/file-classify')return load('lib/utils/file-classify.ts')
   if(id==='@/lib/utils/storage-invoice')return load('lib/utils/storage-invoice.ts')
   if(id==='@/lib/utils/inventory-validation')return load('lib/utils/inventory-validation.ts')
   if(id==='@/lib/pdf/storage-invoice')return {storageInvoicePDF:async()=>{calls.push({kind:'pdf'});if(state.pdfFailure)throw Error('Synthetic PDF failure');return new Uint8Array(Buffer.from('%PDF-synthetic'))}}
   if(id==='node:crypto')return nodeRequire('node:crypto')
   throw new Error('Unexpected real dependency: '+id)
  }
  const fakeFetch=async(_url:string,options:{headers:Record<string,string>;body:string})=>{
   calls.push({kind:'email',value:structuredClone(options)})
   if(state.mailThrow)throw new Error('synthetic network timeout')
   return {ok:state.mailResponses.shift()??true,status:state.mailFailure,json:async()=>({id:state.providerId})}
  }
  runInNewContext(compiled.get(relative)!,{exports,module:{exports},require,process:{env},fetch:fakeFetch,AbortSignal,Date,File,Promise,Buffer,crypto:nodeRequire('node:crypto').webcrypto,setTimeout,console})
  return exports
 }
 return {state,calls,env,designs:load('lib/actions/designs.ts'),thumbnails:load('lib/actions/product-thumbnail.ts'),rfq:load('lib/actions/rfq.ts'),rfqV2:load('lib/actions/rfq-v2.ts'),billing:load('lib/actions/storage-billing.ts'),inventory:load('lib/actions/inventory.ts')}
}
const image=()=>new File([Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jhJkAAAAASUVORK5CYII=','base64')],'photo.png',{type:'image/png'})
const attachment=()=>new File(['synthetic PDF'],'design.pdf',{type:'application/pdf'})

test('v2 email preview performs no send/reservation; changed address invalidates confirmation before external I/O',async()=>{
 const h=harness();const r=await h.rfqV2.previewRfqEmail('invitation');assert.ok(r.preview)
 assert.equal(h.calls.filter(c=>c.kind==='email'||c.kind.startsWith('rpc:claim')).length,0)
 h.state.rows.factories[0].contact_email='changed@example.test'
 assert.match((await h.rfqV2.sendConfirmedRfqEmail('invitation',r.preview.fingerprint)).error,/変更/)
 assert.equal(h.calls.filter(c=>c.kind==='email'||c.kind.startsWith('rpc:claim')).length,0)
})
test('v2 frozen recipient/message are the exact confirmed provider payload and accepted is distinct from delivery',async()=>{
 const h=harness();h.state.rows.external_forms[0].context={schema_version:2,recipient:{name:'Frozen <factory>',email:'frozen@example.test'},request_message:'Original <instruction>',response_deadline:'2026-11-01'}
 const r=await h.rfqV2.previewRfqEmail('invitation');assert.ok(r.preview)
 h.state.rows.factories[0].contact_email='changed@example.test';h.state.rows.rfq_requests[0].request_message='Mutated master'
 assert.equal((await h.rfqV2.sendConfirmedRfqEmail('invitation',r.preview.fingerprint)).status,'accepted')
 const send=h.calls.find(c=>c.kind==='email')!.value as {body:string};const payload=JSON.parse(send.body)
 assert.deepEqual(payload.to,['frozen@example.test']);assert.equal(payload.html,r.preview.html);assert.match(payload.html,/Original &lt;instruction&gt;/);assert.doesNotMatch(payload.html,/Mutated master/)
 assert.equal((await h.rfqV2.sendConfirmedRfqEmail('invitation',r.preview.fingerprint)).status,'accepted');assert.equal(h.calls.filter(c=>c.kind==='email').length,1)
})
for(const failure of ['unknown','receipt-save'])test(`v2 ${failure} cannot repeat a provider request after a restored UI`,async()=>{
 const h=harness(),p=(await h.rfqV2.previewRfqEmail('invitation')).preview
 if(failure==='unknown')h.state.mailThrow=true;else h.state.dbFailures.add('rpc:finish_rfq_email')
 assert.ok((await h.rfqV2.sendConfirmedRfqEmail('invitation',p.fingerprint)).error)
 h.state.mailThrow=false;h.state.dbFailures.clear();const restored=(await h.rfqV2.previewRfqEmail('invitation')).preview
 assert.ok(restored.status);assert.ok((await h.rfqV2.sendConfirmedRfqEmail('invitation',restored.fingerprint)).error)
 assert.equal(h.calls.filter(c=>c.kind==='email').length,1)
})

test('accepted RFQ email is sent once and stored atomically',async()=>{
 const h=harness()
 assert.equal((await h.rfq.emailRfqInvitation('invitation')).error,null)
 assert.equal((await h.rfq.emailRfqInvitation('invitation')).error,null)
 const sends=h.calls.filter(c=>c.kind==='email').map(c=>c.value as {headers:Record<string,string>;body:string})
 assert.equal(sends.length,1);assert.equal(sends[0].headers['Idempotency-Key'],'rfq-invitation/invitation')
 assert.match(sends[0].body,/&lt;script&gt;/);assert.doesNotMatch(sends[0].body,/<script>/)
 assert.equal(h.calls.filter(c=>c.kind==='rpc:finish_rfq_email').length,1)
})
for(const failure of ['rejected','unknown','receipt-save'])test(`RFQ ${failure} permanently blocks another provider POST`,async()=>{
 const h=harness()
 if(failure==='rejected')h.state.mailResponses=[false]
 if(failure==='unknown')h.state.mailThrow=true
 if(failure==='receipt-save')h.state.dbFailures.add('rpc:finish_rfq_email')
 assert.ok((await h.rfq.emailRfqInvitation('invitation')).error)
 h.state.mailThrow=false;h.state.dbFailures.clear()
 assert.match((await h.rfq.emailRfqInvitation('invitation')).error,/再送を停止/)
 assert.equal(h.calls.filter(c=>c.kind==='email').length,1)
})
test('claim database failure stops before external mail request',async()=>{
 const h=harness();h.state.dbFailures.add('rpc:claim_rfq_email')
 assert.ok((await h.rfq.emailRfqInvitation('invitation')).error)
 assert.equal(h.calls.filter(c=>c.kind==='email').length,0)
})
for(const condition of ['closed','expired','mismatch','cancelled'])test(`RFQ ${condition} prevents provider send`,async()=>{
 const h=harness()
 if(condition==='closed')h.state.rows.rfq_requests[0].status='closed'
 if(condition==='expired')h.state.rows.external_forms[0].expires_at='2000-01-01'
 if(condition==='mismatch')h.state.rows.external_forms[0].related_id='other'
 if(condition==='cancelled')h.state.rows.external_forms[0].cancelled_at='2026-01-01'
 assert.ok((await h.rfq.emailRfqInvitation('invitation')).error);assert.equal(h.calls.filter(c=>c.kind==='email').length,0)
})
for(const action of ['design','thumbnail'])test(`${action} upload failure makes no DB record and preserves old file`,async()=>{
 const h=harness();h.state.uploadFailure=true
 const result=action==='design'?await h.designs.uploadDesignImage(staffDeal,attachment()):await h.thumbnails.uploadProductThumbnail('product',image())
 assert.match(result.error,action==='design'?/保存できません/:/非公開/);assert.equal(h.calls.filter(c=>c.kind.startsWith('insert:')||c.kind.startsWith('update:')).length,0);assert.equal(h.calls.filter(c=>c.kind==='remove').length,0)
})
test('thumbnail DB registration failure removes only the newly uploaded thumbnail',async()=>{
 const h=harness();h.state.dbFailures.add('update:deal_products')
 const result=await h.thumbnails.uploadProductThumbnail('product',image())
 assert.match(result.error,/登録に失敗/)
 const path=h.calls.find(c=>c.kind==='upload')!.value
 assert.deepEqual(h.calls.filter(c=>c.kind==='remove').map(c=>c.value),[[path]])
 assert.match(String(h.state.rows.deal_products[0].thumbnail_url),/old\.png$/)
})
test('a private attachment readback failure or uncertain commit never removes a potentially committed original',async()=>{
 for(const mode of ['corrupt_file','rpc:phase1_commit_staff_file']){
  const h=harness();h.state.dbFailures.add(mode)
  const result=await h.designs.uploadDesignImage(staffDeal,attachment())
  assert.match(result.error,/一致しません|確認できません/)
  assert.equal(h.calls.filter(c=>c.kind==='download').length,1)
  assert.equal(h.calls.filter(c=>c.kind==='rpc:phase1_commit_staff_file').length,mode==='corrupt_file'?0:1)
  assert.deepEqual(h.calls.filter(c=>c.kind==='remove'),[])
 }
})
test('failed thumbnail cleanup is surfaced and failed DB deletion never removes the referenced blob',async()=>{
 const h=harness();h.state.dbFailures.add('update:deal_products');h.state.cleanupFailure=true
 assert.ok((await h.thumbnails.uploadProductThumbnail('product',image())).error)
 assert.equal(h.calls.filter(c=>c.kind==='remove').length,1)
 for(const action of ['design','thumbnail']){
  const x=harness();x.state.dbFailures.add(action==='design'?'delete:deal_design_files':'update:deal_products')
  const result=action==='design'?await x.designs.deleteDesignImage('file'):await x.thumbnails.clearProductThumbnail('product')
  assert.equal(result.success,false);assert.equal(x.calls.filter(c=>c.kind==='remove').length,0)
 }
})
test('thumbnail clear detaches only the displayed version; legacy and foreign bucket objects remain untouched',async()=>{
 const h=harness();assert.equal((await h.thumbnails.clearProductThumbnail('product')).success,true)
 assert.equal(h.state.rows.deal_products[0].thumbnail_url,null)
 assert.equal(h.calls.filter(c=>c.kind==='remove').length,0)
 const foreign=harness();foreign.state.rows.deal_products[0].thumbnail_url='https://storage.example.test/storage/v1/object/public/other-bucket/deal/old.png'
 assert.equal((await foreign.thumbnails.clearProductThumbnail('product')).success,true);assert.equal(foreign.calls.filter(c=>c.kind==='remove').length,0)
})
for(const role of ['client','factory','logistics'])test(`${role} cannot call mail or mutate attachments/thumbnails`,async()=>{
 const h=harness(role)
 for(const call of [()=>h.rfq.emailRfqInvitation('invitation'),()=>h.designs.uploadDesignImage(staffDeal,attachment()),()=>h.designs.deleteDesignImage('file'),()=>h.designs.updateDesignComment('file','x'),()=>h.designs.updateDesignCategory('file','photo'),()=>h.thumbnails.uploadProductThumbnail('product',image()),()=>h.thumbnails.clearProductThumbnail('product')])assert.match((await call()).error,/営業・管理者/)
 assert.equal(h.calls.filter(c=>['upload','remove','email'].includes(c.kind)||c.kind.startsWith('update:')||c.kind.startsWith('delete:')||c.kind.startsWith('insert:')).length,0)
})


test('a failed staff reservation writes nothing; successful attachments are private and verified',async()=>{
 const h=harness();h.state.dbFailures.add('rpc:phase1_plan_staff_file')
 assert.match((await h.designs.uploadDesignImage(staffDeal,attachment())).error,/確認できません/)
 assert.equal(h.calls.filter(c=>['upload','remove','insert:deal_design_files'].includes(c.kind)).length,0)
 const ok=harness()
 const row=await ok.designs.uploadDesignImage(staffDeal,attachment())
 assert.equal(row.error,null)
 assert.match(row.data.file_url,/^\/api\/case-files\//)
 assert.match(row.data.storage_path,/\/work\//)
 assert.equal(row.data.file_category,'pdf')
 assert.equal(ok.calls.filter(c=>c.kind==='rpc:phase1_commit_staff_file').length,1)
 assert.ok(ok.calls.findIndex(c=>c.kind==='download')<ok.calls.findIndex(c=>c.kind==='rpc:phase1_commit_staff_file'))
})

for(const setting of ['RESEND_API_KEY','RFQ_MAIL_FROM','NEXT_PUBLIC_APP_URL'])test(`missing ${setting} never consumes mail reservation`,async()=>{
 const h=harness();h.env[setting]=''
 assert.ok((await h.rfq.emailRfqInvitation('invitation')).error)
 assert.equal(h.calls.filter(c=>c.kind==='email'||c.kind==='rpc:claim_rfq_email').length,0)
})

test('storage invoice mail attaches saved PDF once with a permanent document claim',async()=>{
 const h=harness();assert.equal((await h.billing.emailStorageInvoice('bill')).error,null)
 assert.equal((await h.billing.emailStorageInvoice('bill')).error,null)
 const sends=h.calls.filter(c=>c.kind==='email');assert.equal(sends.length,1)
 const sent=sends[0].value as {headers:Record<string,string>;body:string},body=JSON.parse(sent.body)
 assert.equal(sent.headers['Idempotency-Key'],'storage-invoice/storage-doc')
 assert.deepEqual(body.to,['client@example.test']);assert.match(body.text,/4510/);assert.match(body.text,/2026-09-30/)
 assert.equal(body.attachments[0].filename,'STI-TEST.pdf');assert.equal(Buffer.from(body.attachments[0].content,'base64').toString(),'%PDF-synthetic')
})
test('storage billing keeps the PDF but fails closed on unreadable, conflicting or invalid send history',async()=>{
 const h=harness()
 const receipts='document_email_receipts'
 h.state.dbFailures.add('read:'+receipts)
 const unreadable=await h.billing.listStorageBills()
 assert.ok(unreadable.error)
 assert.equal(unreadable.data[0].id,'bill')
 h.state.dbFailures.clear()
 const receipt={document_id:'storage-doc',status:'accepted'}
 for(const rows of [[receipt,receipt],[{...receipt,status:'unsupported'}]]){
  h.state.rows[receipts]=rows
  assert.ok((await h.billing.listStorageBills()).error)
 }
 h.state.rows[receipts]=[receipt]
 h.state.truncatedReceipt=true
 assert.ok((await h.billing.listStorageBills()).error)
 h.state.truncatedReceipt=false
 const loaded=await h.billing.listStorageBills()
 assert.equal(loaded.error,null)
 assert.equal(loaded.data[0].email_status,'accepted')
 assert.ok(!h.calls.some(c=>c.kind==='email'))
})
test('billing history pages beyond the first 100, checks every mail batch and keeps customer access company-scoped',async()=>{
 const h=harness()
 const bills=Array.from({length:403},(_,i)=>({id:'bill'+i,client_id:i%2?'buyer':'elsewhere',invoice_document_id:'document'+i}))
 h.state.rows.storage_billing=bills
 h.state.rows.document_email_receipts=bills.map(b=>({document_id:b.invoice_document_id,status:'accepted'}))
 const staff=await h.billing.listStorageBills()
 assert.equal(staff.error,null)
 assert.equal(staff.data.length,403)
 assert.ok(staff.data.every((b: {email_status:string})=>b.email_status==='accepted'))
 assert.equal(h.calls.filter(c=>c.kind==='read:storage_billing').length,3)
 assert.equal(h.calls.filter(c=>c.kind==='read:document_email_receipts').length,7)
 const other=harness('client');other.state.rows.storage_billing=bills
 const own=await other.billing.listStorageBills()
 assert.equal(own.error,null)
 assert.equal(own.data.length,201)
 assert.ok(own.data.every((b:{client_id:string})=>b.client_id==='buyer'))
 assert.equal(other.calls.filter(c=>c.kind==='read:document_email_receipts').length,0)
 assert.ok((await harness('factory').billing.listStorageBills()).error)
 h.state.rows.storage_billing.push({...bills[0],id:'new'})
 assert.ok((await h.billing.listStorageBills()).error)
})

test('storage mail requires an unambiguous one-use permission and separates preparation from uncertainty',async()=>{
 const h=harness()
 h.state.pdfFailure=true
 assert.equal((await h.billing.emailStorageInvoice('bill')).delivery,'not-started')
 h.state.pdfFailure=false
 h.state.badClaim=true
 assert.equal((await h.billing.emailStorageInvoice('bill')).delivery,'verify')
 assert.equal(h.calls.filter(c=>c.kind==='email').length,0)
 h.state.badClaim=false
 h.state.mailFailure=503
 h.state.mailResponses=[false]
 assert.equal((await h.billing.emailStorageInvoice('bill')).delivery,'verify')
 assert.equal((await h.billing.emailStorageInvoice('bill')).delivery,'verify')
 assert.equal(h.calls.filter(c=>c.kind==='email').length,1)
})
for(const failure of ['rejected','unknown','receipt-save'])test(`storage invoice ${failure} prevents another provider POST`,async()=>{
 const h=harness();if(failure==='rejected')h.state.mailResponses=[false]
 if(failure==='unknown')h.state.mailThrow=true
 if(failure==='receipt-save')h.state.dbFailures.add('rpc:finish_storage_invoice_email')
 assert.ok((await h.billing.emailStorageInvoice('bill')).error)
 h.state.mailThrow=false;h.state.dbFailures.clear()
 assert.match((await h.billing.emailStorageInvoice('bill')).error,/再送を停止/)
 assert.equal(h.calls.filter(c=>c.kind==='email').length,1)
})
test('storage mail response requires an identifiable provider receipt that fits the ledger',async()=>{
 for(const id of ['  ','a'.repeat(301)]){
  const h=harness()
  h.state.providerId=id
  assert.equal((await h.billing.emailStorageInvoice('bill')).delivery,'verify')
  assert.equal((await h.billing.emailStorageInvoice('bill')).delivery,'verify')
  assert.equal(h.calls.filter(c=>c.kind==='email').length,1)
 }
})
test('PDF generation failure reserves no mail attempt; claim DB failure sends nothing',async()=>{
 const h=harness();h.state.pdfFailure=true;assert.ok((await h.billing.emailStorageInvoice('bill')).error)
 assert.equal(h.calls.filter(c=>c.kind==='rpc:claim_storage_invoice_email'||c.kind==='email').length,0)
 h.state.pdfFailure=false;h.state.dbFailures.add('rpc:claim_storage_invoice_email')
 assert.ok((await h.billing.emailStorageInvoice('bill')).error);assert.equal(h.calls.filter(c=>c.kind==='email').length,0)
})
for(const role of ['client','factory','logistics'])test(`${role} cannot send storage invoices or upload inventory pictures`,async()=>{
 const h=harness(role);assert.ok((await h.billing.emailStorageInvoice('bill')).error)
 const form=new FormData();form.set('file',image());assert.ok((await h.inventory.uploadInventoryItemPhoto('item',form)).error)
 assert.equal(h.calls.filter(c=>['email','pdf','upload'].includes(c.kind)).length,0)
})
test('inventory photo uses a real deal path and preserves old image on DB failure',async()=>{
 const h=harness();h.state.dbFailures.add('update:inventory_items')
 const form=new FormData();form.set('file',image())
 assert.match((await h.inventory.uploadInventoryItemPhoto('item',form)).error,/取り消しました/)
 const path=h.calls.find(c=>c.kind==='upload')!.value;assert.match(String(path),/^deal\/inventory\/item\/buyer\/[a-f0-9-]{36}_[0-9a-f]{64}$/)
 assert.deepEqual(h.calls.filter(c=>c.kind==='remove').map(c=>c.value),[[path]])
 assert.equal(h.state.rows.inventory_items[0].thumbnail_url,'old.png')
})

test('new inventory and product images use the latest item-bound route, never a public bucket URL',async()=>{
 const h=harness()
 const loaded=await h.thumbnails.uploadProductThumbnail('product',image())
 assert.equal(loaded.error,null)
 assert.match(loaded.url,/^\/api\/item-images\/product\/product\/[a-f0-9-]{36}_[a-f0-9]{64}$/)
 const latest=await h.thumbnails.uploadProductThumbnail('product',image(),loaded.url)
 assert.equal(latest.error,null)
 assert.notEqual(latest.url,loaded.url)
 assert.ok((await h.thumbnails.clearProductThumbnail('product',loaded.url)).error)
 assert.ok((await h.thumbnails.uploadProductThumbnail('product',image(),loaded.url)).error)
 assert.equal(h.state.rows.deal_products[0].thumbnail_url,latest.url)
 const form=new FormData()
 form.set('file',image())
 form.set('previous','old.png')
 const saved=await h.inventory.uploadInventoryItemPhoto('item',form)
 assert.equal(saved.success,true)
 assert.match(saved.url,/^\/api\/item-images\/inventory\/item\/[a-f0-9-]{36}_[a-f0-9]{64}$/)
 assert.equal((await h.inventory.uploadInventoryItemPhoto('item',form)).success,false)
 assert.equal(h.state.rows.inventory_items[0].thumbnail_url,saved.url)
 assert.equal(h.calls.filter(c=>c.kind==='remove').length,0)
 assert.equal(h.calls.filter(c=>c.kind==='upload').length,3)
})
test('photo readback mismatch or a forged type never replaces a reference',async()=>{
 const h=harness()
 const html=new File(['<html>not a photo</html>'],'forged.png',{type:'image/png'})
 assert.ok((await h.thumbnails.uploadProductThumbnail('product',html)).error)
 assert.equal(h.calls.filter(c=>c.kind==='upload').length,0)
 h.state.dbFailures.add('corrupt_file')
 const input=new FormData();input.set('file',image())
 assert.equal((await h.inventory.uploadInventoryItemPhoto('item',input)).success,false)
 assert.equal(h.state.rows.inventory_items[0].thumbnail_url,'old.png')
 assert.equal(h.calls.filter(c=>c.kind==='remove').length,1)
 assert.equal(h.calls.filter(c=>c.kind==='update:inventory_items').length,0)
})

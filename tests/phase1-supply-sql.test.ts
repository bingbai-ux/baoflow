import test from 'node:test'
import assert from 'node:assert/strict'
import { PGlite } from '@electric-sql/pglite'
import { readFile, readdir } from 'node:fs/promises'
import { randomUUID as uuid } from 'node:crypto'

const root=new URL('../supabase/migrations/',import.meta.url)
const cutover='20261230095000_phase1_supply_terms.sql'
const client=uuid(), sales=uuid(), buyer=uuid(), deal=uuid(), factory=uuid(), other=uuid(), pending=uuid()
const cup={deal_id:deal,category_l1:'紙カップ',size_mode:'capacity',capacity_text:'350ml',material:'紙',print_color_count:'1色',
  quantities:[100,200],quantity_unit:'個',sample_required:false,food_inspection_required:false,shipping_mode:'sea',shipping_arranger:'partner',
  accessories:[],specification:{schema_version:1,template:'cup',fields:{capacity:350,rim:90,base:55,height:110,thickness:0.35,
    basisWeight:320,coating:'片面PE',lid:'90 mm',printing:'単色',foodContact:'あり',packing:'100個箱入り'},extra:[],drawing:null}}
const issuer={name:'合成発行者',postal_code:'0000000',address:'試験用',phone:'0000000000',email:'example@example.test',
  registration_number:'T0000000000000',bank_name:'合成銀行',branch_name:'合成支店',account_type:'普通',account_number:'0000000',account_holder:'TEST'}

async function setup(db:PGlite) {
  await db.exec(`create role anon;create role authenticated;create role service_role;
    create schema auth;create table auth.users(id uuid primary key,email text,raw_user_meta_data jsonb);
    create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('test.actor',true),'')::uuid$$;
    create schema storage;create table storage.buckets(id text primary key,name text,public boolean,file_size_limit bigint,allowed_mime_types text[]);
    create table storage.objects(id uuid primary key default gen_random_uuid(),bucket_id text,name text,owner_id text,metadata jsonb,user_metadata jsonb,version text,updated_at timestamptz);
    alter table storage.objects enable row level security;`)
  const files=(await readdir(root)).sort().filter(f=>f.endsWith('.sql')&&!f.startsWith('011')&&!f.startsWith('015'))
  assert.ok(files.includes(cutover))
  for(const file of files.filter(f=>f<cutover)) await db.exec(await readFile(new URL(file,root),'utf8'))
  await db.exec(`insert into auth.users(id,email) values('${sales}','example-sales@example.test'),('${buyer}','example-buyer@example.test');
    insert into clients(id,company_name) values('${client}','架空の取引先');
    update profiles set role='sales' where id='${sales}';
    update profiles set role='client',client_id='${client}' where id='${buyer}';
    set test.actor='${sales}';
    insert into factories(id,factory_name,basic_info_completed) values('${factory}','合成製造所A',true),('${other}','合成製造所B',true),('${pending}','合成製造所C',true);
    insert into deals(id,deal_code,deal_name,simple_status,client_id,client_name_text,sales_user_id,waiting_on)
      values('${deal}','SYNTH-SUPPLY','合成容器','quoting','${client}','架空の取引先','${sales}','us');`)
}

type Request={invitations:{formToken:string;invitationId:string}[]}
type Product={productId:string;variantId:string;spec_revision:string}
type Offer={token:string;snapshot:{items:{options:{quote_id:string}[]}[]}}
type Line={quantity:number;supply_terms?:unknown}

test('合成の旧リンクと新しい工場回答を同じ案件で照合し、見積・契約・本人承認・正式発注の各期限を検証',async()=>{
  // In-memory only. The real RFQ, quote, contract, settlement and PO triggers all stay enabled.
  const db=new PGlite()
  const call=async<T>(expression:string,params:unknown[]=[]) =>
    (await db.query<{r:T}>('select '+expression+' as r',params)).rows[0].r
  try {
    await setup(db)
    const product=await call<Product>('phase1_save_product($1,$2)',[uuid(),cup])
    await call("phase1_customer_request($1,$2,phase1_confirmation_state($2)->>'reviewKey',$3)",[uuid(),deal,'合成条件を確認'])
    const selection=[{product_id:product.productId,variant_id:product.variantId,quantities:cup.quantities}]
    async function request(id?:string) {
      const args=[deal,selection,id?[id]:[],id?[]:[{name:'合成未登録先'}]]
      const preview=await call('phase1_preview_rfq($1,$2,$3,$4)',args)
      const rfq=await call<Request>('phase1_create_rfq($1,$2,$3,$4,$5,$6)',[uuid(),deal,selection,preview,args[2],args[3]])
      return rfq.invitations[0]
    }
    const previous=await request(other)
    await db.exec(await readFile(new URL(cutover,root),'utf8'))
    assert.equal(await call("bao_spec.supply_day()=(clock_timestamp() at time zone 'Asia/Tokyo')::date"),true)
    // Only the in-memory test clock is moved. No production session flags or real time changes.
    await db.exec(`create or replace function bao_spec.supply_day() returns date language sql volatile set search_path='' as $$
        select current_setting('test.supply_day')::date $$; set test.supply_day='2028-02-29';`)
    const jump=(day:string)=>call("set_config('test.supply_day',$1,false)",[day])
    const current=await request(factory),unregistered=await request()
    const required=async(token:string)=>call("phase1_rfq_context($1)#>'{products,0,variants,0,supply_terms_required}'",[token])
    const legacy=cup.quantities.map(quantity=>({quantity,unit_price_usd:0.1,moq:100,pcs_per_carton:20,carton_w_cm:30,
      carton_h_cm:30,carton_d_cm:30,gross_weight_kg:10,production_lead_days:20,product_id:product.productId,
      variant_id:product.variantId,spec_revision:product.spec_revision,quantity_unit:'個'}))
    const lines=legacy.map((line,i)=>({...line,supply_terms:{incoterm:i?'EXW':'FCA',named_place:'合成引渡口'+i,
      valid_until:i?'2028-03-01':'2028-02-29'}}))
    const submit=(token:string,products:Line[])=>call<{success:boolean;replayed?:boolean}>('ext_submit_rfq($1,$2)',[token,{products}])
    await db.exec('set role anon')
    assert.equal(await required(previous.formToken),null)
    assert.equal(await required(current.formToken),true)
    await assert.rejects(db.exec('select bao_spec.supply_day()'),/permission denied/)
    assert.equal((await submit(previous.formToken,legacy)).success,true)
    for(const supply_terms of [undefined,null,{},[],{...lines[0].supply_terms,incoterm:'FOB'},
      {...lines[0].supply_terms,named_place:'　 '},{...lines[0].supply_terms,extra:1},
      {...lines[0].supply_terms,valid_until:'2028-02-28'},{...lines[0].supply_terms,valid_until:'2027-02-29'}]){
      await assert.rejects(submit(current.formToken,[lines[0],{...lines[1],supply_terms}]),/供給条件|有効期限/)
    }
    await assert.rejects(submit(unregistered.formToken,legacy),/供給条件/)
    assert.equal((await submit(current.formToken,lines)).success,true)
    assert.equal((await submit(unregistered.formToken,lines)).success,true)
    await db.exec('reset role')
    await call('import_pending_rfq_answer($1,$2,$3)',[deal,unregistered.invitationId,pending])
    await call('import_pending_rfq_answer($1,$2,$3)',[deal,unregistered.invitationId,pending])
    const quotes=(await db.query<{id:string;factory_id:string;terms:unknown}>(`select id,factory_id,
      factory_response#>'{line,supply_terms}' terms from deal_quotes where deal_id=$1 and source_type='rfq_response' order by quantity`,[deal])).rows
    assert.equal(quotes.length,6)
    assert.deepEqual(quotes.filter(q=>q.factory_id===other).map(q=>q.terms),[null,null])
    for(const id of [factory,pending]) assert.deepEqual(quotes.filter(q=>q.factory_id===id).map(q=>q.terms),lines.map(l=>l.supply_terms))
    const chosen=quotes.filter(q=>q.factory_id===factory)
    await assert.rejects(db.query("update external_forms set submission_data='{}' where token=$1",[current.formToken]),/供給条件/)
    await assert.rejects(db.query("update deal_quotes set factory_response=factory_response#-'{line,supply_terms}' where id=$1",[chosen[0].id]),/供給条件/)
    await assert.rejects(db.query('update deal_quotes set factory_unit_price_usd=0.2 where id=$1',[chosen[0].id]),/供給条件/)
    await assert.rejects(db.query(`insert into deal_quotes(deal_id,variant_id,factory_id,quantity,moq,factory_unit_price_usd,
        status,source_type,version,factory_response)
      select deal_id,variant_id,factory_id,quantity,moq,factory_unit_price_usd,'drafting','rfq_response',
        (select max(version)+1 from deal_quotes),jsonb_set(factory_response,'{line,supply_terms,named_place}','"合成の別住所"')
      from deal_quotes where id=$1`,[chosen[0].id]),/元の回答/)
    // The older cost-lines editor creates a revision. Check the original
    // answer and its retry, then keep this separate path out of the offer below.
    await db.exec('begin')
    try {
      const input={mode:'selling_price',value:30,tax_rate:10,fx:{rate:150,cny_jpy_rate:20,reference:'合成為替',
        as_of:new Date().toISOString(),confirmed:true},cost_lines:['plate','color','domestic_freight','international_freight','other']
        .map(kind=>({key:kind,kind,name:kind,amount:0,currency:'USD',confirmed:true}))}
      const expected=await call('preview_quote_pricing_v2($1,$2)',[chosen[0].id,input])
      const args=[uuid(),chosen[0].id,input,expected]
      const revise=()=>call<{quote_id:string}>('save_quote_pricing_v2($1,$2,$3,$4)',args)
      const revision=await revise()
      await db.exec('set constraints phase1_supply_origin immediate')
      assert.equal((await revise()).quote_id,revision.quote_id)
      assert.deepEqual(await call("(select factory_response#>'{line,supply_terms}' from deal_quotes where id=$1)",[revision.quote_id]),lines[0].supply_terms)
    } finally {await db.exec('rollback')}
    const prices=chosen.map(q=>({quote_id:q.id,factory_unit_price_usd:0.1,fees_usd:2,freight_usd:1,selling_price_jpy:25.33}))
    await call('save_offer_prices_v1($1,$2)',[deal,{exchange_rate:150,tax_rate:10,lines:prices}])
    const offer=()=>call<Offer>('phase1_create_offer($1)',[deal])
    const sent=await offer()
    assert.equal(sent.snapshot.items[0].options.length,2)
    assert.doesNotMatch(JSON.stringify(sent.snapshot),/supply_terms|合成引渡口|incoterm|factory_unit_price_usd/)
    await jump('2028-03-01')
    assert.equal((await submit(current.formToken,lines)).replayed,true)
    const approve=(token:string,quote:string)=>call("decide_price_offer($1,'approve',$2)",[token,{[product.productId]:quote}])
    await assert.rejects(approve(sent.token,chosen[0].id),/有効期限/)
    const refreshed=await offer()
    assert.deepEqual(refreshed.snapshot.items[0].options.map(q=>q.quote_id),[chosen[1].id])
    await approve(refreshed.token,chosen[1].id)

    const issued=await call<{id:string}>('save_issuer_company($1)',[issuer])
    const contract=()=>call<{token:string;snapshot:unknown}>(`phase1_issue_contract($1,current_date,current_date+30,$2,
        'half_prepaid','after_delivery','指定納品先までの送料を含む','顧客と合意した出荷日')`,[deal,issued.id])
    await jump('2028-03-02')
    await assert.rejects(contract(),/有効期限/)
    await jump('2028-03-01')
    const signed=await contract()
    assert.doesNotMatch(JSON.stringify(signed.snapshot),/supply_terms|合成引渡口|incoterm|factory_unit_price_usd/)
    const agree=()=>call('agree_order_agreement($1)',[signed.token])
    await jump('2028-03-02')
    await assert.rejects(agree(),/有効期限/)
    await jump('2028-03-01')
    await agree()
    const packet=async(type:string)=>{
      const doc=(await db.query<{id:string;snapshot:unknown}>('select id,snapshot from client_document_packets where deal_id=$1 and document_type=$2',[deal,type])).rows[0]
      assert.doesNotMatch(JSON.stringify(doc.snapshot),/supply_terms|合成引渡口|incoterm|factory_unit_price_usd/)
      return doc.id
    }
    const packetId=await packet('quotation')
    const actor=(id:string)=>call("set_config('test.actor',$1,false)",[id])
    const finance=(operation:string,input:object)=>call<{report_id:string}>('client_finance_command($1,$2,$3)',[uuid(),operation,input])
    const accept=()=>finance('respond_quote',{packet_id:packetId,decision:'approved',note:'合成金額の確認'})
    await actor(buyer)
    await jump('2028-03-02')
    await assert.rejects(accept(),/有効期限/)
    await jump('2028-03-01')
    await accept()
    const invoice={packet_id:await packet('invoice')}
    const date=await call<string>('current_date::text')
    const amount_jpy=await call<number>("(select (snapshot#>>'{payment_conditions,upfront_jpy}')::int from order_agreements where token=$1)",[signed.token])
    assert.ok(amount_jpy>0)
    const report=await finance('report_payment',{...invoice,amount_jpy,paid_on:date,reference:'SYNTHETIC-PAYMENT'})
    await actor(sales)
    await finance('confirm_receipt',{...invoice,report_id:report.report_id,amount_jpy,received_on:date,bank_reference:'SYNTHETIC-RECEIPT',bank_confirmed:true})
    await finance('advance_paid',invoice)
    const order=()=>call<{orderId:string}>('create_factory_order_atomic($1,$2,$3)',[chosen[1].id,factory,'SYNTHETIC-ORDER'])
    await jump('2028-03-02')
    await assert.rejects(order(),/有効期限/)
    await jump('2028-03-01')
    const po=await order()
    const snapshot=await call<Record<string,unknown>>('(select snapshot from factory_purchase_orders where id=$1)',[po.orderId])
    assert.deepEqual(snapshot.supply_terms,lines[1].supply_terms)
    assert.doesNotMatch(JSON.stringify(snapshot),/架空の取引先|selling_price|合成引渡口0/)
    await jump('2028-03-02')
    assert.equal((await order()).orderId,po.orderId)
    assert.equal(await call("(select count(*)::int from factory_purchase_orders where deal_id=$1)",[deal]),1)
  } finally {await db.close()}
})

// One exercise, one authenticated buyer. The browser server receives no SQL,
// DB connection parameters, Docker access or general query capability.
// A channel is a single private transaction, closed without commit on error.
import {spawn} from 'node:child_process'
import {createHash,randomUUID} from 'node:crypto'
import {once} from 'node:events'
import {chmodSync,readFileSync,realpathSync} from 'node:fs'
import {createServer} from 'node:net'
import {createInterface} from 'node:readline'
import {join} from 'node:path'
import {checkDocker,testEnv} from '../scripts/local-supabase-stack.mjs'
import {bindPortalReorder} from '../src/lib/commerce/portal-reorder.ts'
import {checkoutBuyerSql} from '../src/lib/commerce/checkout-originals.ts'
import {bindBuyerSession,buyerSessionSql,initialBuyerLockSql,issuedReceiptSql} from '../src/lib/commerce/buyer-session.ts'
import {initialDecisionDigest} from '../src/lib/commerce/checkout-binding.ts'
import {initialConfirmationSql} from '../src/lib/commerce/checkout-issuer.ts'
import {portalConfirmationSql} from '../src/lib/commerce/portal-issuer.ts'
import {stableStamp} from '../src/lib/commerce/checkout.ts'
import {beginDelivery} from '../src/lib/commerce/delivered-source.ts'
import {createOwnerPortalAction,createOwnerPortalIssuer,createPortalOwnerSource,portalBuyerSql,portalOrderSql} from '../src/lib/commerce/portal-originals.ts'
import {checkoutPublications,checkoutSource,issuerPath} from './hq-portal-issuer.mjs'
import {fixedPurchaseTerms,purchaseRecords} from './hq-pricing.mjs'
import {paperCup,carton,priceBook} from './fixtures/standard-cup.ts'

function requireFact(ok,step){
  if(!ok)throw Error('HQ authenticated reorder: '+step)
}
const same=(a,b)=>stableStamp([a])===stableStamp([b])
function uuid(value){
  requireFact(typeof value==='string'&&/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value),'isolated identity')
  return "'"+value+"'::uuid"
}
// No SQL text is taken from the peer. Each variable value is either a UUID
// checked above, one of three fixed verbs or a data-only JSON expression.
function json(value){
  const bytes=Buffer.from(JSON.stringify(value))
  requireFact(bytes.length<180000,'exercise input')
  return "convert_from(decode('"+bytes.toString('hex')+"','hex'),'utf8')::jsonb"
}
function backend(){
  issuerPath()
  requireFact(testEnv.DOCKER_CONTEXT==='colima-bao-phase1','dedicated VM')
  const child=spawn('docker',['--context',testEnv.DOCKER_CONTEXT,'exec','-i',
    'supabase_db_'+process.env.BAO_TEST_PROJECT,'psql','-X','-qAt','-v','ON_ERROR_STOP=1',
    '-v','VERBOSITY=sqlstate','-U','postgres','-d','postgres'],{env:testEnv,stdio:['pipe','pipe','pipe']})
  const exit=new Promise(resolve=>{
    child.once('close',resolve)
    child.once('error',()=>resolve(-1))
    child.stdin.on('error',()=>{})
  })
  let state='no state'
  child.stderr.on('data',b=>{
    const code=b.toString().match(/(?:ERROR|FATAL):\s+([A-Z0-9]{5})\b/)?.[1]
    if(code)state=code
  })
  const lines=createInterface({input:child.stdout})[Symbol.asyncIterator]()
  return {
    async query(statement,step){
      const timeout=setTimeout(()=>child.kill(),16000)
      try{
        child.stdin.write(statement+';\n\\echo END_OF_PRIVATE_COMMAND\n')
        const result=[]
        for(;;){
          const line=await lines.next()
          requireFact(!line.done,step+' / '+state)
          if(line.value==='END_OF_PRIVATE_COMMAND')break
          result.push(line.value)
        }
        requireFact(result.length===1,step+' / cardinality')
        return result[0]==='t'?true:result[0]==='f'?false:JSON.parse(result[0])
      }finally{clearTimeout(timeout)}
    },
    async end(){child.stdin.end();await exit},
  }
}

async function inSession(run){
  const db=backend()
  try{return await run(db)}finally{await db.end()}
}

// Use the assigned staff fixture (sales or administrator) for this case.
// Only this fixed observation is exposed to the isolated test runner.
// No token is forwarded and no invoice, credential or timezone is changed.
export async function withInvoiceClock(staff,selected,review){
  issuerPath()
  checkDocker()
  const {invoiceDaySql,bindInvoiceClock}=await import('../src/lib/finance/business-date.ts')
  const {data,error}=await staff.auth.getUser()
  requireFact(!error&&data.user?.id===selected.actorId,'current assigned employee')
  const employee=uuid(data.user.id),target=uuid(selected.dealId)
  await inSession(async db=>{
    const open=new AbortController()
    try{
      const signed=await db.query(`begin transaction isolation level read committed read only;
        set local statement_timeout='5s';
        set local idle_in_transaction_session_timeout='16s';
        do $fixture$
        declare owner_id uuid;
        begin
          select d.sales_user_id into strict owner_id from public.deals d
          join public.profiles p on p.id=d.sales_user_id and p.role::text in ('sales','admin')
          where d.id=${target} and d.sales_user_id=${employee} and d.deal_name='コーヒースタンド 紙カップ';
          perform set_config('request.jwt.claims',jsonb_build_object('sub',owner_id,'role','authenticated')::text,true);
        end $fixture$;
        set local role authenticated;
        select to_jsonb(current_user='authenticated' and auth.uid()=${employee})`,'assigned invoice reader')
      requireFact(signed===true,'restricted invoice observation')
      const session={invalidated:open.signal,async query(sql,values){
        requireFact(sql===invoiceDaySql&&same(values,[selected.dealId])&&!open.signal.aborted,'invoice read only')
        return {rows:await db.query("select coalesce(jsonb_agg(r),'[]'::jsonb) from ("+
          invoiceDaySql.replaceAll('$1::uuid',target)+') r','read assigned invoice day')}
      }}
      await review(bindInvoiceClock(session),session)
    }finally{
      open.abort()
      await db.query('rollback;select true','finish invoice observation')
    }
  })
}

function pairSql(a,values){
  requireFact(Array.isArray(values)&&values.length===6,'private command')
  const [source,target,action,expected,draft,issued]=values
  requireFact(source===a.sourceId&&target===a.dealId&&['read','save','cancel'].includes(action)&&
    (expected===null||typeof expected==='string'&&/^[a-f0-9]{64}$/.test(expected)),'assigned target')
  const stamp=expected===null?'null':"'"+expected+"'"
  return `select bao_spec.purchase_confirmation(${uuid(source)},${uuid(target)},'${action}',${stamp},
    ${draft===null?'null':json(draft)},${issued===null?'null':json(issued)})`
}
const readPair=a=>pairSql(a,[a.sourceId,a.dealId,'read',null,null,null])
function start(a,readOnly=false){
  return `begin isolation level read committed${readOnly?' read only':''};
    set local statement_timeout='10s'; set local idle_in_transaction_session_timeout='16s';
    set local request.jwt.claim.sub='${a.actorId}';
    select to_jsonb(auth.uid()=${uuid(a.actorId)} and public.my_client_id()=${uuid(a.clientId)})`
}
async function install(){
  checkDocker()
  const file=join(process.cwd(),'scripts/phase1/purchase-confirmation.sql')
  requireFact(file===realpathSync(file),'isolated extension')
  const sql=readFileSync(file,'utf8')
  requireFact(createHash('sha256').update(sql).digest('hex')==='a646ab54512e7305a49ef6e77807aa225b7c1d0e13f3d9b0d0810fac610c218e','reviewed #9 procedure')
  requireFact(await inSession(db=>db.query("begin;\n"+sql+"\ncommit; select true",'private candidate'))===true,'installation')
}

// A withdrawal is a private, attributed record against one positive
// inspection. It never changes the shipment or the inspected quantity.
async function inspector(db,a,orderId){
  const selected=await db.query(`select to_jsonb(i.id)
    from public.fulfillment_inspections i join public.shipment_plans p on p.id=i.plan_id
    join public.shipment_customer_receipts r on r.plan_id=i.plan_id and r.id=i.id
    where p.deal_id=${uuid(a.sourceId)} and p.order_id=${uuid(orderId)}
      and p.client_id=${uuid(a.clientId)} and i.created_by=auth.uid() and r.created_by=i.created_by
      and i.accepted=r.quantity and i.accepted>0
    order by i.id limit 1`,'signed inspection')
  uuid(selected)
  return selected
}
function withdraw(a,edition,inspection,request){
  requireFact(/^[a-f0-9]{64}$/.test(edition),'bound inspection edition')
  return `select bao_spec.withdraw_purchase_inspection(${uuid(a.sourceId)},${uuid(a.dealId)},
    '${edition}',${uuid(inspection)},${uuid(request)})`
}
async function checkFirst(db,a,orderId,body){
  // Exercise the opposite ordering with the exact same checked payload
  // before committing a purchase. Only this rehearsal is rolled back.
  const id=await inspector(db,a,orderId)
  const key=randomUUID()
  const blocked=pairSql(a,body).replace(/^select /,'perform ')
  requireFact(blocked.startsWith('perform bao_spec.purchase_confirmation('),'checked save')
  requireFact(await db.query('savepoint first_withdrawal;'+withdraw(a,body[3],id,key),'withdraw first'),
    'prior withdrawal accepted')
  const result=await db.query(`do $test$
    begin
      begin
        ${blocked};
        raise exception 'UNEXPECTED_SAVE';
      exception when raise_exception then
        if sqlerrm<>'PURCHASE_CONFIRMATION_HELD' then raise; end if;
      end;
    end $test$;
    select jsonb_build_array(
      count(*) filter(where action='withdraw_purchase_inspection' and id=${uuid(key)}
        and payload->>'inspectionId'=${uuid(id)}::text and result->>'issuedRequestId' is null),
      count(*) filter(where action='purchase_confirmation'))
      from bao_spec.commands where deal_id=${uuid(a.sourceId)}`,'withdrawal held save')
  requireFact(same(result,[1,0]),'no receipt after withdrawal')
  requireFact(await db.query('rollback to first_withdrawal; release first_withdrawal;select true',
    'restore opposite order'),'rewind only rehearsal')
}
async function withdrawIssued(a,before,receipt){
  const key=randomUUID()
  const id=await inSession(async db=>{
    requireFact(await db.query(start(a),'inspector login')===true,'current inspection actor')
    const inspection=await inspector(db,a,before.orderId)
    requireFact(await db.query(withdraw(a,before.edition,inspection,key),'withdraw issued'),
      'withdraw affected receipt')
    requireFact(await db.query('commit;select true','record withdrawal'),'committed withdrawal')
    return inspection
  })
  await inSession(async db=>{
    requireFact(await db.query(start(a),'reopen after withdrawal')===true,'verify inspector')
    const matches=await db.query(`select jsonb_build_array(
      count(*) filter(where action='withdraw_purchase_inspection' and id=${uuid(key)}
        and payload->>'inspectionId'=${uuid(id)}::text and result->>'issuedRequestId'=${uuid(receipt)}::text),
      count(*) filter(where action='purchase_confirmation' and id=${uuid(receipt)}
        and result->>'reason'='inspection' and result->>'withdrawalId'=${uuid(key)}::text
        and result->>'inspectionId'=${uuid(id)}::text and result#>>'{issued,status}'='cancelled'),
      count(*))
      from bao_spec.commands where actor=auth.uid() and deal_id=${uuid(a.sourceId)}
        and action in ('withdraw_purchase_inspection','purchase_confirmation')`,'withdrawal and original')
    requireFact(same(matches,[1,1,2]),'one receipt and one withdrawal')
    await db.query('commit;select true','finish ledger read')
  })
}

const grants=['destination','adoption','pricing','reuse']
const sequence=['buyer','destination','order','adoption','pricing','reuse']
async function serve(path,assignment,owner,first,terms,prior,recovery){
  const {sourceId,dealId}=assignment
  const {orderId}=prior
  const errors=[]
  const sockets=new Set()
  let accepted=0,aborted=0,lost=0
  const listener=createServer(socket=>{
    socket.on('error',()=>socket.destroy())
    socket.setTimeout(15000,()=>socket.destroy())
    sockets.add(socket)
    socket.on('close',()=>sockets.delete(socket))
    const lines=createInterface({input:socket})[Symbol.asyncIterator]()
    const send=value=>socket.write(JSON.stringify({ok:true,value})+'\n')
    const task=inSession(async db=>{
      let opened=false,read=false,wrote=false
      const pinned=new Map()
      let count=0
      /** @param {number} times */
      const checked=times=>count===times*sequence.length
      for await(const input of lines){
        requireFact(input.length<220000,'operation size')
        const [method,body]=JSON.parse(input)
        if(!opened){
          requireFact(method==='begin'&&same(body,owner),'current owner')
          requireFact(await db.query(start(assignment),'owner on transaction')===true,'bound client')
          opened=true
          send({sourceId,clientId:assignment.clientId,actorId:assignment.actorId})
          continue
        }
        if(method==='rollback'){
          requireFact(body===null&&await db.query('rollback;select true','refused purchase')===true,'private rollback')
          if(wrote)aborted++
          send(true)
          return
        }
        if(method==='commit'){
          requireFact(read&&checked(2)&&body===null,'all sources rechecked')
          const now=Date.now()
          for(const kind of grants){
            const current=terms[kind]()
            const grant=current.rows[0]
            requireFact(same(current,pinned.get(kind))&&grant.status==='approved'&&
              Date.parse(grant.validFrom)<=now&&now<Date.parse(grant.validUntil),'publication at commit')
          }
          requireFact(now<Date.parse(first.a.expires_at)&&(!wrote||now<Date.parse(first.o.expires_at)),'current agreement and price')
          requireFact(await db.query('commit;select true','receipt commit')===true,'committed')
          if(wrote)accepted++
          // Simulate a lost acknowledgement only after the private transaction
          // has committed. A fresh browser must never submit the same line.
          if(wrote&&recovery&&accepted===1){lost++;socket.end();return}
          send(true)
          return
        }
        if(sequence.includes(method)){
          requireFact(body===null&&!checked(2)&&method===sequence[count%sequence.length]&&(read||count<2),'ordered owner read')
          const row=method==='buyer'?await lockedBuyer(db,assignment,first)
            :method==='order'?await lockedOrder(db,assignment,first):terms[method]()
          if(grants.includes(method))requireFact(row?.complete===true&&row.rows.length===1&&
            same(row.rows[0].subject.assignment,assignment),'one assigned publication')
          if(count<sequence.length)pinned.set(method,structuredClone(row))
          else requireFact(same(row,pinned.get(method)),'unchanged owner source')
          count++
          send(row)
          continue
        }
        requireFact(method==='pair','no arbitrary operation')
        const [source,target,action]=body
        requireFact(source===sourceId&&target===dealId&&(count===2||checked(1))&&
          (action==='read'||read&&checked(1)&&!wrote),'inspection and evidence before transition')
        if(recovery&&action==='save'){
          requireFact(accepted===0&&!wrote,'no replay after a lost receipt')
          await checkFirst(db,assignment,orderId,body)
        }
        const pair=await db.query(pairSql(assignment,body),'pair '+action)
        requireFact(pair.edition===prior.edition&&pair.orderId===orderId&&pair.agreementId===first.a.id,
          'same locked inspection and order')
        if(action!=='read')wrote=true
        read=true
        send(pair)
      }
      if(wrote)aborted++
    }).catch(error=>{
      const reason=error?.message
      const safe=reason?.startsWith('HQ authenticated reorder:')?reason:'private exercise'
      errors.push(safe)
      console.error('HELD '+safe)
    }).finally(()=>socket.end())
    pending.add(task)
    task.then(()=>pending.delete(task))
  })
  const pending=new Set()
  listener.listen(path)
  await once(listener,'listening')
  chmodSync(path,0o600)
  return {
    audit:()=>({accepted,aborted,lost,errors:errors.length}),
    async close(){
      for(const s of sockets)s.destroy()
      await new Promise(resolve=>listener.close(resolve))
      await Promise.all(pending)
    },
  }
}

// Verify exactly the columns selected by #18 against an independent
// staff read. Never pass the staff snapshot or its proof to the buyer.
function expectedOrder(first){
  const {a,o,q,f}=first
  const pick=(row,keys)=>Object.fromEntries(keys.split(' ').map(k=>[k,row[k]]))
  const agreement={...a,snapshot:{issuer:{id:a.snapshot.issuer.id},
    ...pick(a.snapshot,'revision lines settlement subtotal_jpy tax_jpy tax_rate total_jpy payment_conditions')}}
  const offer={...o,snapshot:pick(o.snapshot,'revision round tax_rate items')}
  const quote={...q,factory_response:{line:pick(q.factory_response.line,
    'product_id variant_id spec_revision quantity quantity_unit pcs_per_carton carton_w_cm carton_d_cm carton_h_cm gross_weight_kg')}}
  const purchase={...f,snapshot:pick(f.snapshot,'agreement_revision spec_revision variant_id quantity quantity_unit '+
    'specification pcs_per_carton carton_width_cm carton_depth_cm carton_height_cm gross_weight_kg diagram material')}
  return {...purchaseRecords(first),agreement,offer,quote,purchase}
}

/** @param {string} sql @param {{sourceId:string,actorId:string,clientId:string}} assignment */
function boundStatement(sql,assignment){
  const {sourceId,actorId,clientId}=assignment
  // Execute the actual fixed #18 statement inside the same transaction as
  // #9. psql carries one JSON value per row and rejects zero or two rows.
  const ids=[sourceId,clientId,actorId]
  const statement=sql.replace(/\$([123])\b/g,(_,n)=>uuid(ids[Number(n)-1]))
  requireFact(!statement.includes('$'),'bound owner parameters')
  return `select to_jsonb(r) from (${statement}) r`
}

/** @param {ReturnType<typeof backend>} db @param {Parameters<typeof boundStatement>[1]} assignment
 * @param {{a:{id:string,snapshot:{revision:string},expires_at:string}}} first */
async function lockedBuyer(db,assignment,first){
  const {actorId,clientId,sourceId}=assignment
  const row=await db.query(boundStatement(portalBuyerSql,assignment),'owner quotation approval')
  requireFact(same(row,{actorId,clientId,sourceId,agreementId:first.a.id,
    agreementRevision:first.a.snapshot.revision,agreementUntil:first.a.expires_at}),'active buyer and quotation')
  return row
}

// One private, read-only projection of the #9 issuance. Run the actual
// buyer-session checks. An issuance never establishes a second order.
async function checkRetainedReceipt(login,buyer,subject,expected){
  const {assignment,orderId,agreementId,agreementRevision,variantId,specRevision,quoteId}=subject
  const {sourceId,clientId,actorId,dealId}=assignment
  const params=[sourceId,clientId,actorId,dealId,orderId,agreementId,agreementRevision,variantId,specRevision,quoteId]
  const invalidation=new AbortController()
  await inSession(async db=>{
    const lease=new AbortController()
    let committed=false,reads=0,stage='login'
    const opened=bindBuyerSession(login,{
      now:Date.now,invalidated:lease.signal,
      async begin(){requireFact(await db.query(start(assignment,true),'readonly buyer'),'buyer login')},
      async query(sql,values){
        if(sql===buyerSessionSql&&values===undefined)
          return {rows:[await db.query('select to_jsonb(r) from ('+sql+') r','identity')]}
        if(sql===portalBuyerSql&&same(values,params.slice(0,3))){
          stage='original approval'
          return {rows:[await db.query(boundStatement(sql,assignment),'accepted quotation')]}
        }
        stage='issuer projection'
        requireFact(sql===issuedReceiptSql&&same(values,params),'only the original buyer, issue and approval')
        const statement=sql.replace(/\$(\d+)\b/g,(_,n)=>{
          const i=Number(n)-1
          return i>=6&&i<=8?'('+json(params[i])+"#>>'{}')":uuid(params[i])
        })
        reads++
        const rows=await db.query("select coalesce(jsonb_agg(r),'[]'::jsonb) from ("+statement+') r','retained issuance')
        stage=rows.length===1?'one retained row':'missing or duplicate receipt'
        return {rows}
      },
      async commit(){committed=await db.query('commit;select true','read commit')},
      async rollback(){await db.query('rollback;select true','read rollback')},
      discard(){lease.abort()},
    })
    const read=opened.issuedReceipt({subject,invalidated:invalidation.signal})
    requireFact(typeof read==='function','assigned issue source')
    const result=await read(buyer,sourceId,dealId)
    requireFact(committed&&reads===1&&result&&!result.invalidated.aborted&&
      same(result.record,{count:1,rows:[expected]}),'retained '+expected.status+' / '+stage)
    invalidation.abort()
    requireFact(result.invalidated.aborted&&reads===1,'prior grant closed')
    lease.abort()
  })
}

async function lockedOrder(db,assignment,first){
  const row=await db.query(boundStatement(portalOrderSql,assignment),'owner order and proof')
  requireFact(same(row.records,expectedOrder(first)),'source records')
  const rows=row.proofs
  requireFact(Array.isArray(rows)&&rows.length===1&&rows[0]?.role==='client'&&first.proof.role==='staff','buyer proof scope')
  const {role:buyerRole,...buyerProof}=rows[0],{role:staffRole,...staffProof}=first.proof
  requireFact(buyerRole!==staffRole&&same(buyerProof,staffProof),'latest print approval')
  return row
}

// First checkout uses only the assigned quoting case and its authenticated
// buyer. None of the delivered order, its proof or its grants are inputs.
async function checkInitialPurchase(session,foreign,buyer,dealId,loginAgain,repeat){
  /** @type {(ok:unknown,step:string)=>asserts ok} */
  const assertInitial=requireFact
  const {customerWorkspace}=await import('../src/lib/portal/customer-workspace.ts')
  const {initialCupQuotationFixture}=await import('./fixtures/product-initial.ts')
  const {readInitialCupProof,readInitialCupRelease}=await import('../src/lib/product/initial-proof.ts')
  const {bindCupCatalog,readAdoptedCup}=await import('../src/lib/product/catalog-adoption.ts')
  const {clientId,actorId}=buyer
  const workspace=await customerWorkspace(session)
  const selected=workspace.deals.filter(d=>d.id===dealId)
  requireFact(workspace.actorId===actorId&&workspace.companyId===clientId&&selected.length===1&&
    selected[0].simple_status==='quoting'&&selected[0].last_activity_at,'initial visible quote')
  // The customer activity date selects the proof. The owner query below
  // independently binds the purchase review to the actual deal update.
  const selection={buyer,dealId,lastActivityAt:selected[0].last_activity_at}
  // One issue for this buyer. The supplier and the purchase reviewer each
  // retain their own copy before the first checkout read.
  const quoteId=randomUUID(),priceRevision=randomUUID(),factoryReviewId=randomUUID()
  const cup=await initialCupQuotationFixture(selection,{quoteId,priceRevision,factoryReviewId})
  // Separate synthetic staff login. Only the retained selection is shared
  // with the customer-side proof. The buyer cannot select a staff reader.
  const assigned=cup.source.quotation
  assertInitial(assigned,'assigned quotation source')
  const salesView=await bindCupCatalog(assigned.sales,{
    ...cup.source.catalog,forQuote:assigned.forQuote,
  }).readForInitial({id:dealId,quote:quoteId})
  assertInitial(salesView.state==='adopted'&&salesView.companyId===clientId&&salesView.decisionId===cup.decisionId&&
    !salesView.manufacture&&!salesView.purchase&&!salesView.publish,'same sales reply and catalog edition before initial checkout')
  const originals=await cup.source.selected(selection)
  assertInitial(originals?.length===1&&originals[0].issuerId===cup.issuerId&&
    originals[0].inspectionEdition===cup.inspectionEdition&&originals[0].use.adoption?.decision.id===cup.decisionId,
    'one adopted initial cup')
  // The fixture retains the selected dossier and separately serves today's
  // factory marks and technical records from the assigned staff reader.
  const selectedQuality=originals[0].quotation?.quality
  assertInitial(selectedQuality&&assigned.quality&&same(selectedQuality,cup.quality)&&
    selectedQuality.target.factoryReview===cup.marks.cup.revision&&
    selectedQuality.target.siteReview===cup.marks.all.revision,'selected and current factory assessments')
  const equipment=cup.quality.equipment
  // The equipment issuer retires its own assessment independently of
  // print custody. Do not manufacture a combined grant in the checkout.
  const {replaceEquipment,source:productSource}=cup
  const catalog=await readAdoptedCup(cup.source.catalog,originals[0].use.adoption)
  assertInitial(catalog&&same(catalog.master.product,cup.product)&&
    same(catalog.master.carton,{...cup.factory,materialRevision:cup.materialRevision})&&
    await catalog.recheck()&&catalog.current(),'original packing and minimum for the synthetic factory answer')
  const {minimumUnits}=catalog.master
  const assignment={dealId,clientId,actorId}
  const statement=boundStatement(checkoutBuyerSql,{sourceId:dealId,clientId,actorId})
  const lock=initialBuyerLockSql.replace(/\$([12])\b/g,(_,n)=>uuid(n==='1'?actorId:clientId))
  requireFact(!lock.includes('$'),'bound initial profile and company')
  const other=await foreign.auth.getUser()
  requireFact(!other.error&&other.data.user?.id&&other.data.user.id!==actorId,'different customer signed in')
  await inSession(async db=>{
    const begin=async()=>requireFact(await db.query(start(assignment,true),'initial owner')===true,'initial login')
    await begin()
    const row=await db.query(statement,'initial quoting case')
    const {dealUpdatedAt}=row
    requireFact(dealUpdatedAt&&same(row,{...assignment,dealUpdatedAt}),'current initial assignment')
    await db.query('commit;select true','close version read')

    // Fresh synthetic IDs and terms only for this exercise. The review
    // snapshots selected terms once, before any provider is consulted.
    const issued=Date.now(),until=hours=>new Date(issued+hours*3600000).toISOString()
    const {product,factory,packing,issuerId,inspectionEdition,proofId,proofVersion,decisionId,
      materialRevision,packingRevision}=cup
    const inspection={issuerId,inspectionEdition,proofId,proofVersion,decisionId,materialRevision,packingRevision}
    const {sku,specRevision,catalogId}=product
    const {factoryId}=factory
    requireFact(sku===paperCup.sku&&packing.unitsPerCarton===carton.unitsPerCarton&&
      same(packing,factory.packing)&&packing.packingRevision===packingRevision,'initial adoption and carton')
    const basis=reference=>/** @type {const} */({kind:'approved',reference:'exercise-initial-'+reference})
    const tier=priceBook.tiers.find(entry=>entry.quantity===100)
    assertInitial(tier?.grossJpy===2787&&tier.unit===product.unit&&tier.quantity>=minimumUnits,'synthetic initial tier')
    // The seller issues the selected tier from the synthetic customer
    // price book. Only the line identity and minimum are checked against
    // the supplier. Neither its charges nor a copy of its offer sets prices.
    const {quote}=cup
    requireFact(cup.deal.client_id===clientId&&quote.deal_id===dealId&&quote.id===quoteId&&
      quote.price_revision===priceRevision&&quote.factory_id===factoryId&&quote.spec_revision===specRevision&&
      quote.moq===minimumUnits&&quote.quantity===tier.quantity&&quote.quantity_unit===tier.unit,'same assigned item and quantity')
    const priceStop=new AbortController()
    let priceReads=0
    /** @type {import('../src/lib/commerce/checkout-publications.ts').InitialCustomerQuotationPage} */
    const sale=Object.freeze({complete:true,clientId,issuerId:randomUUID(),revision:'exercise-sale-S1',
      status:'approved',validFrom:until(0),validUntil:until(1),invalidated:priceStop.signal,
      rows:[{id:quoteId,deal_id:dealId,factory_id:factoryId,spec_revision:specRevision,price_revision:priceRevision,
        quantity:tier.quantity,quantity_unit:tier.unit,moq:minimumUnits,selling_price_jpy:tier.unitJpy,
        total_billing_jpy:tier.netJpy,total_billing_tax_jpy:tier.grossJpy}]})
    const reviewedLine=salesView.selected
    requireFact(same(reviewedLine,{factoryId,factoryReviewId,quoteId,priceRevision,quantity:tier.quantity}),
      'same factory review on the selected sales quotation and independently issued supply')
    const price=/** @type {const} */({sku,specRevision,packingRevision,priceRevision:reviewedLine.priceRevision,clientId,
      factoryReviewId:reviewedLine.factoryReviewId,minimumUnits,unit:product.unit,currency:'JPY',basis:basis('price-1'),
      expiresAt:until(1),tiers:[{...tier,specRevision,priceRevision:reviewedLine.priceRevision,quoteId:reviewedLine.quoteId}]})
    // Separate synthetic purchase grant. The print decision confers no right to buy.
    const design=/** @type {const} */({...cup.design,rights:'cleared'})
    const subject=/** @type {const} */({assignment,dealUpdatedAt,purpose:'purchase',reviewRevision:'exercise-initial-review-1'})
    const publishers={factory:randomUUID(),delivery:randomUUID(),quotation:sale.issuerId}
    const editions={adoption:'exercise-catalog-A1',pricing:'exercise-price-P1',
      rights:'exercise-licence-G1',delivery:'exercise-shipping-D1',factory:'exercise-answer-F1',quotation:sale.revision}
    const {trialComparison,trialStorage}=await import('./hq-supply.mjs')
    const delivery=trialStorage(issued,priceRevision,clientId,packing,42000)
    const approved=structuredClone(/** @type {const} */({assignment,purpose:'purchase',revision:subject.reviewRevision,status:'approved',
      designs:[design],approval:{adopted:[{product,factory,price}],editions,publishers,inspection},
      lines:[{...delivery,catalogId,design,packingRevision,priceRevision,quoteIds:[quoteId]}]}))
    const approvalRevision='exercise-assignment-3'
    const approvedRecord=/** @type {const} */({source:'record',assignment,dealUpdatedAt,review:approved})
    const decisionDigest=await initialDecisionDigest(approvalRevision,approvedRecord)
    // The terminal issuing this approval is synthetic. The actual pair and
    // cancellation belong only to #9, on the same connection as the buyer.
    const key=Object.freeze({...assignment,issuerId,inspectionEdition})
    const revokeRead=new AbortController(),closeIssuer=new AbortController(),lookupUntil=until(4)
    const confirmed=[]
    let original,permission,otherEdition=false,transactions=0
    let replacePermit=false,permitEdition=1,permitReads=0,replaceAtCommit=false
    const authorizations=new WeakMap()
    function bound(sql,owner,id){
      requireFact(authorizations.get(sql)?.()===true&&id===dealId&&same(owner,buyer),'assigned initial publication')
    }

    // One backend per transaction, including every read after signing in
    // again. These fixed operations are never sent to a browser.
    function privateBuyer(login){
      const offline=new AbortController()
      let handle,created,slot,versions,writing,checked
      function close(){
        const active=handle
        handle=undefined
        return active?.end()
      }
      const session=bindBuyerSession(login,{
        invalidated:offline.signal,now:()=>Date.now(),
        async begin(){
          requireFact(!handle&&!offline.signal.aborted,'new buyer transaction')
          slot=false
          versions=writing=undefined
          checked=false
          handle=backend()
          transactions++
          requireFact(await handle.query(start(assignment),'initial owner')===true,'bound initial client')
        },
        async query(sql,values){
          requireFact(handle&&!offline.signal.aborted,'open private connection')
          if(sql===buyerSessionSql){
            requireFact(values===undefined,'no buyer chosen by the browser')
            return {rows:[await handle.query('select to_jsonb(s) from ('+buyerSessionSql+') s','authenticated transaction')]}
          }
          if(sql===checkoutBuyerSql){
            requireFact(same(values,[dealId,clientId,actorId]),'only initial buyer lookup')
            return {rows:[await handle.query(statement,'read current initial buyer')]}
          }
          if(sql===initialBuyerLockSql){
            requireFact(slot&&same(values,[actorId,clientId]),'issuer locked before company')
            const row=await handle.query('select to_jsonb(r) from ('+lock+') r','lock initial buyer and company')
            requireFact(row.actorId===actorId&&row.clientId===clientId&&
              (!versions||same(versions,row)),'same profile and company editions')
            versions=row
            if(writing)checked=true
            return {rows:[row]}
          }
          if(sql===initialConfirmationSql){
            requireFact(Array.isArray(values)&&values.length===4&&same(values[0],key),'approved issuer and edition')
            const [,action,expected,next]=values
            requireFact(typeof action==='string'&&['read','save','cancel','receipt'].includes(action),'fixed confirmation action')
            if(action==='save'||action==='cancel'){
              requireFact(slot&&versions&&!writing,'one initial change under both locks')
              writing=action
            }
            const arg=value=>value===null?'null':json(value)
            const statement='select bao_spec.initial_purchase_confirmation('+json(key)+",'"+action+"',"+
              arg(expected)+','+arg(next)+')'
            const record=await handle.query(statement,'initial '+action)
            if(action==='read')slot=true
            if(action==='save'){
              requireFact(!original&&!created&&same(record.confirmation,next),'single paired initial purchase')
              const {issued,approval}=record.confirmation
              created=structuredClone({...key,requestId:issued.requestId,approval,proof:issued.proof})
            }
            if(action==='receipt'&&otherEdition)record.inspectionEdition='another-inspection'
            return {rows:[{record}]}
          }
          // Reorders use their existing private operation, with a delivered
          // source that is distinct from this first purchase.
          const prior=repeat.assignment
          if(sql===portalBuyerSql||sql===portalOrderSql){
            requireFact(same(values,[prior.sourceId,clientId,actorId]),'repeat buyer on same connection')
            return {rows:[await handle.query(boundStatement(sql,prior),'repeat original')]}
          }
          requireFact(sql===portalConfirmationSql&&values?.[2]==='read','inspect the repeat, never save from here')
          return {rows:[{confirmation:await handle.query(pairSql(prior,values),'repeat confirmation')}]}
        },
        async commitInitial(verify){
          requireFact(handle&&writing&&checked&&!offline.signal.aborted,'initial editions reread before commit')
          // Both owner reads have finished. Only the live withdrawal signal
          // can prevent this staged pair from being committed now.
          if(replaceAtCommit&&writing==='save'){
            replaceEquipment({...equipment,revision:equipment.revision+1})
            try{verify()}catch(error){replaceAtCommit=false;throw error}
            throw Error('HQ authenticated reorder: superseded factory assessment reached commit')
          }
          verify()
          await this.commit()
          confirmed.push(writing)
        },
        async commit(){
          try{
            requireFact(await handle.query('commit;select true','private acknowledgement')===true,'buyer commit')
            if(created){
              // The exercise retains the immutable original pointer and the
              // independent lookup grant, not a copy of the #9 receipt.
              original=structuredClone(created)
              permission=structuredClone(created)
              created=undefined
            }
          }finally{await close()}
        },
        async rollback(){
          created=undefined
          try{requireFact(await handle.query('rollback;select true','closed without confirmation')===true,'rollback')}
          finally{await close()}
        },
        discard(){offline.abort();void close()},
      })
      return session
    }
    // Each publication has its own server-side reader, frozen edition,
    // deadline and cancellation. Never fill a missing record from a request.
    function publication(revision,validUntil,record,origin=undefined){
      const snapshot=structuredClone({subject,revision,validFrom:until(0),validUntil,rows:[record],...(origin?{origin}:{})})
      const stop=new AbortController()
      let count=0
      return {
        count:()=>count,withdraw:()=>stop.abort(),
        async read(sql,owner,id){
          bound(sql,owner,id)
          count++
          return /** @type {const} */({...structuredClone(snapshot),complete:true,
            status:stop.signal.aborted?'withdrawn':'approved',invalidated:stop.signal})
        },
      }
    }
    const decision=(revision,review)=>publication(revision,until(2),{source:'record',assignment,dealUpdatedAt,review})
    const upload=decision('exercise-assignment-1',null)
    const pending=decision('exercise-assignment-2',{...approved,status:'pending'})
    const approval=publication(approvalRevision,until(2),approvedRecord)
    const adoption=publication('exercise-catalog-A1',until(4),{product,factory})
    const pricing=publication('exercise-price-P1',until(1),{factoryId,price})
    const rights=publication('exercise-licence-G1',until(3),{design})
    const answerOrigin={factoryId,factoryReviewId,issuerId:publishers.factory}
    const deliveryOrigin={factoryId,factoryReviewId,issuerId:publishers.delivery}
    const answer={factoryId,offer:{product,packing,price}}
    const factoryAnswer=publication('exercise-answer-F1',until(1),answer,answerOrigin)
    const shipping=publication('exercise-shipping-D1',until(2),{sku,specRevision,terms:delivery},deliveryOrigin)
    let current=upload
    const ownerSession=privateBuyer(session)
    const bind=(login,issued=false,supply={factoryAnswer,shipping,sale,adoption},demand=undefined)=>{
      const shared=login===session?ownerSession:privateBuyer(login)
      function assign(sql,owner,id){
        requireFact(shared.owns(sql)&&same(owner,buyer)&&id===dealId,'current buyer on same private connection')
        authorizations.set(sql,()=>shared.owns(sql))
      }
      const source={
        purchase(sql,owner,id){
          assign(sql,owner,id)
          return current.read(sql,owner,id)
        },
        adoption:(sql,owner,id)=>supply.adoption.read(sql,owner,id),
        pricing:(...args)=>supply.noPriceBook?null:pricing.read(...args),
        rights:(...args)=>supply.noRights?null:rights.read(...args),
        async quotation(sql,owner,id){
          bound(sql,owner,id)
          priceReads++
          const current=supply.sale
          return !current||current.invalidated.aborted?null:{...current,rows:structuredClone(current.rows)}
        },
        factory:(sql,owner,id)=>supply.factoryAnswer.read(sql,owner,id),
        delivery:(sql,owner,id)=>supply.shipping.read(sql,owner,id),
      }
      /** @type {import('../src/lib/commerce/checkout-issuer.ts').InitialPublicationAuthority | null} */
      const authority=issued?{
        async release(sql,owner,id,selected){
          bound(sql,owner,id)
          // Pass the factory review chosen by the original purchase approval.
          // Only the assigned product reader can resolve its print proof.
          return readInitialCupRelease(login,id,productSource,selected)
        },
        async issuance(sql,owner,id){
          bound(sql,owner,id)
          return {key,purpose:'initial-confirmation',decisionDigest,validUntil:until(2),invalidated:closeIssuer.signal}
        },
        async original(sql,owner,id){
          assign(sql,owner,id)
          return original?{ticket:structuredClone(original),invalidated:revokeRead.signal}:null
        },
        async permit(sql,owner,id){
          bound(sql,owner,id)
          if(!permission)return null
          const revision='exercise-lookup-'+permitEdition
          permitReads++
          if(replacePermit){replacePermit=false;permitEdition++}
          return {ticket:structuredClone(permission),purpose:'lookup',allowed:true,revision,
            validUntil:lookupUntil,invalidated:revokeRead.signal}
        },
      }:null
      return shared.initial(dealId,buyer.actorId,buyer.clientId,source,authority,demand)
    }
    const open=login=>bind(login)
    const withIssuer=login=>bind(login,true)
    const countStored=async()=>{
      requireFact(await db.query(start(assignment,true),'original client')===true,'separate initial connection')
      const receipt=await db.query("select jsonb_build_object('count',count(*),'quantity',min((payload#>>'{draft,lines,0,quantity}')::int),"+
        "'request',min(id::text),'status',min(result#>>'{issued,status}')) from bao_spec.commands "+
        "where action='initial_purchase_confirmation' and deal_id="+uuid(dealId)+" and actor=auth.uid()",'persisted initial purchase')
      await db.query('commit;select true','close separate initial read')
      return receipt
    }
    const port=open(session)
    requireFact((await open(foreign).inspect()).state==='blocked'&&transactions===0,'no foreign original')
    requireFact((await port.inspect()).state==='quote','upload without decision')
    upload.withdraw()
    current=pending
    const publications=[adoption,pricing,rights,shipping,factoryAnswer]
    requireFact((await port.inspect()).state==='quote'&&publications.every(p=>p.count()===0),'purchase review still pending')
    pending.withdraw()
    current=approval
    const picks=[{item:0,quantity:100,planId:null}]
    const quoteOnly=result=>result.state==='quote'&&!('items' in result)&&!('totalJpy' in result)&&
      !('canAccept' in result)&&!('fingerprint' in result)
    requireFact(quoteOnly(await port.inspect())&&quoteOnly(await port.prepare(picks,'transfer'))&&
      !('accept' in port),'no price or confirmation without the factory and artwork review owner')
    const approvedPort=withIssuer(session)
    const items=await approvedPort.inspect()
    requireFact(items.state==='approved'&&items.canAccept&&items.items.length===1&&same(items.items[0].quantities,[100]),
      'only independently reviewed quantity available')
    const editionsRead=[approval,...publications].map(p=>p.count())
    const check=await approvedPort.prepare(picks,'transfer')
    requireFact(check.state==='prepared'&&check.totalJpy===2787&&check.canAccept&&
      [approval,...publications].every((p,i)=>editionsRead[i]>0&&p.count()>editionsRead[i]),'fresh initial checkout and grant')
    requireFact(quoteOnly(await approvedPort.prepare([{item:0,quantity:101,planId:null}],'transfer')),
      'unapproved initial quantity is quote-only')
    requireFact(!('statement' in port)&&!('statement' in withIssuer(session)),
      'no declaration command without the separate publication owner')
    // Isolated replacements after inspection. Keep the issuer's decision
    // unchanged even when a new answer quotes exactly the same amount.
    const newAnswer=publication('exercise-answer-F2',until(1),answer,answerOrigin)
    const newShipping=publication('exercise-shipping-D2',until(2),{sku,specRevision,
      terms:{...delivery,rates:{...delivery.rates,direct:300}}},deliveryOrigin)
    const rerouted=publication(editions.delivery,until(2),{sku,specRevision,
      terms:{...delivery,addressId:'exercise-other-destination'}},deliveryOrigin)
    const readopted=publication('exercise-catalog-A2',until(4),{product,factory})
    const newSale={...sale,revision:'exercise-sale-S2'}
    for(const change of [{factoryAnswer:newAnswer},{shipping:newShipping},{shipping:rerouted},{adoption:readopted},
      {sale:newSale},{sale:null},
      {noPriceBook:true},{noRights:true},{sale:{...sale,validFrom:until(-1),validUntil:until(0)}}]){
      const supply={factoryAnswer,shipping,sale,adoption}
      const preview=bind(session,true,supply)
      const original=await preview.inspect()
      requireFact(original.state==='approved'&&original.canAccept,'current issuer before revised supply')
      Object.assign(supply,change)
      const next=await preview.prepare(picks,'transfer')
      requireFact(quoteOnly(next)&&!confirmed.length,
        'missing approval inputs or changed commercial terms require another review')
    }
    const crossed=bind(session,true,{factoryAnswer,shipping,adoption,sale:{...sale,issuerId:publishers.factory}})
    requireFact((await crossed.inspect()).state==='blocked'&&!confirmed.length,'supplier cannot impersonate selling issuer')
    requireFact([newAnswer,newShipping,rerouted,readopted].every(p=>p.count()===1),
      'each changed supply, address and adoption was independently read')
    const approvedCup=await readInitialCupRelease(session,dealId,productSource,reviewedLine)
    assertInitial(approvedCup&&same(approvedCup.product,product)&&same(approvedCup.factory,factory)&&
      approvedCup.minimumUnits===minimumUnits&&approvedCup.factoryReviewId===factoryReviewId&&
      !('factoryReviewId' in approvedCup.proof),'only the selected supply can certify the buyer proof')
    requireFact(!await readInitialCupRelease(session,dealId,productSource,{...reviewedLine,factoryReviewId:randomUUID()}),
      'a different factory review cannot authorize the selected quotation')
    requireFact(await readInitialCupProof(session,dealId,productSource,{...reviewedLine,quoteId:randomUUID()})===null&&
      !confirmed.length,'another quote at the same price cannot reuse the inspection')
    async function prepareInitial(initial){
      const terms=await initial.prepare(picks,'transfer')
      assertInitial(terms.state==='prepared'&&terms.canAccept&&terms.goods===tier.grossJpy&&
        terms.services===0&&terms.totalJpy===2787,'one initial quantity, bulk delivery without storage')
      return terms
    }
    const staged=withIssuer(session)
    const reviewed=await staged.inspect()
    requireFact(reviewed.state==='approved'&&reviewed.canAccept,'verified print and purchase targets')
    const stagedTerms=await prepareInitial(staged)
    replaceAtCommit=true
    const stopped=await staged.accept(stagedTerms.fingerprint)
    requireFact(!replaceAtCommit&&stopped.state==='lookup'&&approvedCup.proof.invalidated.aborted&&!confirmed.length&&
      !original&&(await countStored()).count===0,'equipment replacement at commit left no initial receipt')
    const stale=await withIssuer(session).inspect()
    requireFact(stale.state==='quote'&&!('totalJpy' in stale),'changed equipment requires another review')
    // Restore the isolated fixture only after observing the rollback. Use a
    // new checkout and a fresh window, never replay the previous request.
    replaceEquipment(equipment)
    requireFact(approvedCup.proof.invalidated.aborted,'restoring equipment never restores an old purchase')
    const master={product,packing}
    const saved=await trialComparison(buyer,master,issued,demand=>bind(session,true,undefined,demand),
      async(demand,exercise)=>{
        const otherLogin=await loginAgain()
        try{
          const {initial,terms,usage,checkClosed,verifyWithdrawal}=await exercise(bind(otherLogin,true,undefined,demand),prepareInitial)
          requireFact((await countStored()).count===0,'comparisons never generate a purchase receipt')
          // Explicitly accept the original 100-unit selection exactly once.
          const beforeSave=priceReads
          const receipt=await initial.accept(terms.fingerprint)
          checkClosed()
          requireFact(priceReads>=beforeSave+2,'published selling tier read before and after saving')
          const stored=await countStored()
          assertInitial(receipt.state==='review'&&same(confirmed,['save'])&&same(stored,
            {count:1,quantity:100,request:receipt.requestId,status:'accepted'}),'unique committed initial pair')

          // The accepted checkout is now lookup-only. Withdraw through the
          // same declaration owner under the second authenticated login.
          const {bindBuyerUsage}=await import('../src/lib/commerce/usage-owner.ts')
          const declarations=bindBuyerUsage(otherLogin,master,demand.declarations)
          const current=await declarations.read()
          requireFact(current.state==='read'&&same(current.current,usage.statement)&&!usage.invalidated.aborted,
            'same declaration before withdrawal')
          const withdrawn=await declarations.change(current.expected,{kind:'withdraw'})
          await verifyWithdrawal()
          requireFact(withdrawn.state==='read'&&withdrawn.current===null&&usage.invalidated.aborted&&
            same(await initial.receipt(),receipt)&&same(await countStored(),stored)&&same(confirmed,['save']),
            'withdrawal keeps the exact original purchase proof and one 100-unit receipt')
          return receipt
        }finally{
          requireFact(!(await otherLogin.auth.signOut({scope:'local'})).error,'close new comparison session')
        }
      })
    requireFact((await withIssuer(foreign).receipt()).state==='lookup','foreign initial receipt withheld')
    const fresh=await loginAgain()
    try{
      const reopened=withIssuer(fresh)
      otherEdition=true
      requireFact((await reopened.receipt()).state==='lookup','different issuer edition cannot answer the first request')
      otherEdition=false
      const priorReads=permitReads
      replacePermit=true
      requireFact(same(await reopened.receipt(),{state:'lookup'})&&permitReads===priorReads+2&&
        same(confirmed,['save'])&&same(await countStored(),
          {count:1,quantity:100,request:saved.requestId,status:'accepted'}),
        'a replacement lookup grant with the identical request withholds the receipt without reissue')
      requireFact(same(await reopened.receipt(),saved),'initial receipt from fresh owner login')
      console.log('PASS HQ initial lookup / Same ticket, changed lookup grant. One original, no duplicate. New login reread the current grant.')
      const changed=bind(fresh,true,{factoryAnswer,shipping:newShipping,sale,adoption})
      requireFact((await changed.cancel(saved.requestId)).state==='lookup'&&same(await changed.receipt(),saved)&&
        same(confirmed,['save']),'revised shipping cannot cancel the original receipt')
      const repriced=bind(fresh,true,{factoryAnswer,shipping,sale:newSale,adoption})
      requireFact((await repriced.cancel(saved.requestId)).state==='lookup'&&same(await repriced.receipt(),saved)&&
        same(confirmed,['save']),'same amount from a later sale cannot cancel or replace the first receipt')
      const beforeCancel=priceReads
      const cancelled=await reopened.cancel(saved.requestId)
      requireFact(priceReads>=beforeCancel+2,'published selling tier read before and after cancellation')
      requireFact(same(confirmed,['save','cancel'])&&same(cancelled,{state:'cancelled',requestId:saved.requestId})&&
        same(await reopened.receipt(),cancelled)&&same(await withIssuer(fresh).receipt(),cancelled)&&
        (await withIssuer(fresh).inspect()).state==='blocked','initial cancellation retained without reissue')
    }finally{requireFact(!(await fresh.auth.signOut({scope:'local'})).error,'close initial receipt session')}
    priceStop.abort()
    requireFact(quoteOnly(await port.inspect())&&quoteOnly(await withIssuer(session).inspect()),
      'withdrawn selling price is unavailable with or without an issuer')
    const retained=await countStored()
    requireFact(same(retained,{count:1,quantity:100,request:saved.requestId,status:'cancelled'}),
      'a new connection found the same cancelled initial receipt')
    const proof=await readInitialCupProof(session,dealId,productSource,reviewedLine)
    assertInitial(proof&&!proof.invalidated.aborted,'current adoption authority before withdrawal')
    cup.appointment.abort()
    requireFact(proof.invalidated.aborted&&await readInitialCupProof(session,dealId,productSource,reviewedLine)===null&&
      same(await withIssuer(session).receipt(),{state:'cancelled',requestId:saved.requestId})&&
      same(await countStored(),retained),'withdrawn adoption authority blocks reuse and leaves the receipt intact')
    closeIssuer.abort()
    cup.withdraw()
    requireFact(same(await withIssuer(session).receipt(),{state:'cancelled',requestId:saved.requestId})&&
      same(await countStored(),retained),'original status readable after proof withdrawal, no reissue')
    revokeRead.abort()
    requireFact((await withIssuer(session).receipt()).state==='lookup'&&same(await countStored(),retained),
      'withdrawn receipt permission withholds original status')
    const repeatPermission=new AbortController()
    const next=ownerSession.reorder({
      async current(sql,kind,id){
        requireFact(ownerSession.owns(sql)&&grants.includes(kind)&&id===repeat.assignment.sourceId,'assigned repeat on shared buyer')
        const page=repeat.terms[kind]()
        return {rows:page.rows,complete:page.complete,invalidated:repeatPermission.signal}
      },
    })
    const offered=await next(repeat.assignment.sourceId,actorId,{action:'inspect'},clientId)
    requireFact(offered.state==='ready'&&offered.quantity===100&&offered.totalJpy===2787,
      'same buyer and issuer, separate delivered source')
    repeatPermission.abort()
    const reads=rights.count()
    rights.withdraw()
    requireFact(quoteOnly(await port.prepare(picks,'transfer'))&&quoteOnly(await open(session).inspect())&&
      rights.count()===reads,'missing factory review does not use withdrawn rights or show old prices')
    console.log('PASS HQ initial quote / missing reviewer, selling book or licence withheld money. Wrong seller and foreign customer blocked. Issued receipt retained.')
  })
}

export async function verifyCustomerIssuer(ctx,buyer,session,first,after,originals){
  const {company,dealId,orderId,foreign,loginAgain}=ctx
  const path=issuerPath()
  await install()
  const fresh=await ctx.staff.rpc('create_project_v1',{p_request_id:randomUUID(),
    p_payload:{client_id:company,deal_name:'紙カップ 再確認用の見積案件'}})
  requireFact(!fresh.error&&fresh.data?.dealId&&fresh.data.dealId!==dealId,'distinct assigned quotation')
  const assignment=Object.freeze({actorId:buyer.actorId,clientId:company,sourceId:dealId,dealId:fresh.data.dealId})
  const terms=fixedPurchaseTerms(ctx,buyer,assignment,first)
  const recorded=()=>inSession(async db=>{
    requireFact(await db.query(start(assignment),'read login')===true,'assigned account')
    const row=await db.query(readPair(assignment),'persisted result')
    await db.query('commit;select true','close read')
    return row
  })
  const prior=await recorded()
  requireFact(prior.draft===null&&prior.issued===null&&prior.orderId===orderId,'empty original receipt')
  const seen=await beginDelivery(session,dealId)
  await seen.confirm(()=>session)
  requireFact(same(seen.owner,buyer)&&seen.orderId===orderId&&seen.receivedCount===3&&
    prior.agreementId===first.a.id,'assigned three inspections')
  await checkInitialPurchase(session,foreign,buyer,assignment.dealId,loginAgain,{assignment,terms})
  requireFact(same(prior,await recorded())&&same(first,await originals(ctx)),'synthetic initial confirmation left reorder and original intact')
  console.log('PASS HQ first checkout / signed-in quote. Separate selling issuer and edition verified for save and cancellation. Missing, changed or expired sale held. Synthetic proof and purchase grant, 100 units 2787 JPY. One isolated #9 confirmation, fresh login and cancellation. Original status after proof withdrawal. Other buyer, changed edition and withdrawn permission held. Upload, pending and 101 quote only. No reorder receipt.')
  const recovery=ctx.purchaseRecovery===true
  const service=await serve(path,assignment,buyer,first,terms,prior,recovery)
  after(()=>service.close())
  const unavailable=createOwnerPortalAction(async()=>session,null)
  requireFact((await unavailable(dealId,buyer.actorId,{action:'inspect'},company)).state==='held','no implicit publication')
  // Omit each publication independently, then invalidate it after both
  // reads but before commit.
  // An unrelated failure, e.g. no matching buyer, must not pass this check.
  for(const field of grants){
    let missing=false
    const incomplete=createOwnerPortalAction(async()=>session,createPortalOwnerSource({
      ...checkoutPublications,
      async current(sql,kind,origin){
        if(kind!==field)return checkoutPublications.current(sql,kind,origin)
        missing=true
        return null
      },
    }))
    requireFact((await incomplete(dealId,buyer.actorId,{action:'inspect'},company)).state==='held'&&missing,
      'held missing '+field)
    const stale=new AbortController()
    let observed=0,refused=false
    const source=createPortalOwnerSource({
      ...checkoutPublications,
      ownerDb:(who,run,validate)=>checkoutPublications.ownerDb(who,run,()=>{
        stale.abort()
        try{validate()}catch(error){refused=true;throw error}
      }),
      async current(sql,kind,origin){
        const page=await checkoutPublications.current(sql,kind,origin)
        if(!page||kind!==field)return page
        observed++
        return {...page,invalidated:AbortSignal.any([page.invalidated,stale.signal])}
      },
    })
    const held=await createOwnerPortalIssuer(async()=>session,source).transact(buyer,dealId,async()=>true)
      .then(()=>false,()=>true)
    requireFact(held&&observed===2&&refused,'refused changed '+field)
  }
  requireFact(same(prior,await recorded()),'no receipt after refusal')
  const open=db=>bindPortalReorder(db,dealId,buyer.actorId,createOwnerPortalIssuer(async()=>db,checkoutSource),company)
  const action=createOwnerPortalAction(async()=>session,checkoutSource)
  const review=input=>action(dealId,buyer.actorId,input,company)
  const prepared=await review({action:'inspect'})
  requireFact(prepared.state==='ready'&&prepared.quantity===100&&prepared.totalJpy===2787,'assigned checkout')
  const select={action:'prepare',version:prepared.version,quantity:100}
  requireFact((await review({...select,totalJpy:1})).state==='held'&&
    (await review({...select,quantity:5000})).state==='held'&&same(prior,await recorded()),
    'no browser price, second approved quantity or receipt')
  const receipt=await ctx.showPortal(session,'save')
  const confirmed=await recorded()
  requireFact(confirmed.issued?.requestId===receipt&&confirmed.issued.status==='accepted'&&
    confirmed.draft?.requestId===receipt&&same(confirmed.draft.lines,[terms.expected])&&
    confirmed.draft.dealId===assignment.dealId&&confirmed.edition===prior.edition,'paired confirmation')
  const [{subject}]=terms.destination().rows
  await checkRetainedReceipt(session,buyer,subject,confirmed.issued)
  // A persisted pair is not the second order used for channel reporting.
  // Run #18's assigned-buyer lookup on both cases under this same login.
  await inSession(async db=>{
    requireFact(await db.query(start(assignment,true),'channel login')===true,'buyer channel account')
    await lockedBuyer(db,assignment,first)
    const target=boundStatement(portalBuyerSql,{...assignment,sourceId:confirmed.draft.dealId})
    requireFact(await db.query('select not exists('+target+')','repeat agreement')===true,
      'no second approved buyer order behind the confirmation')
    requireFact(await db.query('commit;select true','close channel read')===true,'read only')
  })
  console.log('PASS HQ channel / one signed buyer approval. The paired reorder receipt has no second delivered agreement.')
  requireFact(!(await session.auth.signOut({scope:'local'})).error,'initial sign out')
  requireFact((await open(foreign).receipt()).state==='held','different login')
  const client=await loginAgain()
  const second=await ctx.showPortal(client,'lookup')
  requireFact(receipt===second&&same(confirmed,await recorded()),'same result from another browser')
  if(recovery)await withdrawIssued(assignment,confirmed,receipt)
  else requireFact((await open(client).cancel(receipt)).state==='cancelled','cancel original')
  const cancelled=await recorded()
  requireFact(same(cancelled,{...confirmed,issued:{...confirmed.issued,status:'cancelled'}})&&
    (await open(client).receipt()).state==='held'&&(await open(client).prepare()).state==='held'&&
    same(first,await originals(ctx)),'no reissue or order change')
  await checkRetainedReceipt(client,buyer,subject,cancelled.issued)
  console.log('PASS HQ issued receipt / original buyer on separate reader. Same acceptance and cancellation, no draft or price returned.')
  requireFact(same(service.audit(),{accepted:recovery?1:2,aborted:0,lost:recovery?1:0,errors:0}),'no extra issuance')
  requireFact(!(await client.auth.signOut({scope:'local'})).error,'second sign out')
  if(recovery)console.log('PASS HQ withdrawal / prior cancellation held with zero receipts inside rolled back savepoint. Issued first: lost reply, fresh lookup, exactly one confirmed record then one committed withdrawal. Inspection unchanged.')
  console.log('PASS HQ assigned purchase / approved buyer, locked order and proof, 100 units 2787 JPY, 5000 held. One receipt, fresh lookup, cancellation preserved original. Synthetic destination, adoption, pricing and reuse each held on withdrawal.')
}

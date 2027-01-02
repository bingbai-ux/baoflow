// Read only the synthetic case written by the authenticated browser journey.
// All values are held in memory. Do not log SQL, identifiers, notes or credentials.
import {realpathSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {spawnSync} from 'node:child_process'
import {checkedTarget} from '../scripts/local-supabase-target.cjs'
import {checkDocker,docker,testEnv} from '../scripts/local-supabase-stack.mjs'
import {requireAgreement} from '../src/lib/contracts/operations.ts'
import {tierFromOption} from '../src/lib/contracts/catalog.ts'
import {linkedCupOffer} from '../src/lib/product/factory-reply.ts'
import {loadHandoffSummaries} from '../src/lib/handoffs/load.ts'
import {workspaceAgenda} from '../src/lib/handoffs/workspace.ts'
import {caseGuidance} from './previews/hq-case-guidance.ts'
import {sampleD1} from '../src/lib/product/catalog.ts'
import {proofState} from '../src/lib/process/artwork.ts'
import {selectLine} from '../src/lib/commerce/checkout.ts'
import {mockSources,reconcileCollections} from '../src/lib/finance/collections.ts'
import {projectOutcome} from '../src/lib/growth/outcome.ts'
import {canonicalId} from '../src/lib/growth/lead.ts'
import {readCrmFields} from '../src/lib/growth/crm.ts'
import {summarizeCaseOperations} from './fixtures/growth-crm-fields.ts'
import {order100,carton,paperCup,priceBook} from './fixtures/standard-cup.ts'

function requireFact(condition,step) {
  if(!condition)throw Error('HQ reconcile: '+step)
}
function read(crm) {
  const env=process.env, project=env.BAO_TEST_PROJECT
  requireFact(process.argv.length===2&&env.BAO_TEST_STACK==='isolated'&&testEnv.DOCKER_CONTEXT==='colima-bao-phase1'&&
    /^bao-check-[a-f0-9]{12}$/.test(project)&&env.BAO_TEST_BUILT==='1'&&env.BAO_TEST_REVIEW==='fixture'&&
    checkedTarget(env).url==='http://127.0.0.1:56081'&&env.NEXT_PUBLIC_APP_URL==='http://127.0.0.1:3200',
    'dedicated isolated browser fixture required')
  checkDocker()
  const container='supabase_db_'+project
  const owner=realpathSync(docker('inspect','--format','{{index .Config.Labels "com.supabase.cli.workdir"}}',container))
  requireFact(owner.startsWith(realpathSync(tmpdir())+'/bao-sandbox-')&&
    docker('network','inspect',project,'--format','{{ index .Labels "bao.synthetic" }}')===project,
    'disposable resource ownership')
  const child=spawnSync('docker',['--context',testEnv.DOCKER_CONTEXT,'exec','-i',container,
    'psql','-XqAt','-v','ON_ERROR_STOP=1','-U','postgres','-d','postgres'],{
    env:testEnv,encoding:'utf8',timeout:15000,stdio:['pipe','pipe','pipe'],
    input:`
      begin transaction isolation level repeatable read read only;
      set local statement_timeout='5s';
      do $$
      declare employee uuid;
      begin
        select l.owner_id into strict employee from public.sales_leads l
          join public.sales_lead_deals x on x.lead_id=l.id
          join public.deals d on d.id=x.deal_id and d.client_id=l.client_id
          join public.profiles p on p.id=l.owner_id and p.role::text='sales'
          where d.deal_name='コーヒースタンド 紙カップ';
        perform set_config('request.jwt.claims',jsonb_build_object('sub',employee,'role','authenticated')::text,true);
      end $$;
      set local role authenticated;
      ${crm ? `
        prepare crm as select coalesce(json_agg(r),'[]') from (${crm.sql}) r;
        ${crm.values.map((v,i)=>'\\set arg'+i+' '+v).join('\n')}
        execute crm(${crm.values.map((_,i)=>":'arg"+i+"'").join(',')});` : `
      select jsonb_build_object(
        'opening',e.request_id,'intakeOn',(e.created_at at time zone 'Asia/Tokyo')::date,
        'evidenceRevision',public.phase1_lead_evidence(l.id,l.client_id,null,null)->'revision',
        'contactPresent',exists(select 1 from public.client_contacts cc
          where cc.id=d.contact_id and cc.client_id=l.client_id and nullif(btrim(cc.email),'') is not null),
        'activeLead',l.lost_reason is null,
        'operations',jsonb_build_object('dealId',d.id,'ledger',jsonb_build_object(
          'revision',op.summary->'revision','complete',op.summary->'complete','minutes',op.summary->'minutes',
          'legacy',op.summary->'legacy','readOnly',op.summary->'readOnly',
          'costs',jsonb_build_object('complete',op.summary#>'{costs,complete}','actual',op.summary#>'{costs,actual}',
            'additional',op.summary#>'{costs,additional}','storage',op.summary#>'{costs,storage}'))),
        'workChecks',(select jsonb_agg(jsonb_build_array(w.revision,w.minutes,w.prior,w.replaced,w.own) order by w.revision)
          from jsonb_to_recordset(op.summary->'history') as w(
            revision integer,kind text,minutes integer,prior integer,replaced integer,own boolean)
          where w.kind='work'),
        'clientId',d.client_id,'dealId',d.id,'contactId',d.contact_id,'leadId',l.id,'version',l.version,
        'staff',auth.uid(),'assigned',l.owner_id,'asOf',transaction_timestamp(),
        'summaries',public.phase1_handoff_summaries(array[d.id]),
        'agreementId',a.id,'seq',a.seq,'status',a.status,'wonOn',(a.agreed_at at time zone 'Asia/Tokyo')::date,
        'offerId',o.id,'round',o.round,'created',a.created_at,'expires',a.expires_at,
        'link',jsonb_build_object('lead_id',c.lead_id,'lead_version',l.version,'client_id',l.client_id,'deal_id',c.deal_id,
          'agreement_id',a.id,'seq',a.seq,'agreed',c.agreed,'archived',c.archived,'mismatched',c.mismatched,
          'missing_evidence',c.missing_evidence,'term_revision',c.term_revision,'referral_check',c.referral_check),
        'invoice',jsonb_build_object('subtotal_jpy',a.snapshot->'subtotal_jpy','tax_rate',a.snapshot->'tax_rate',
          'tax_jpy',a.snapshot->'tax_jpy','total_jpy',a.snapshot->'total_jpy',
          'payment_conditions',a.snapshot->'payment_conditions'),
        'packet',jsonb_build_array(i.snapshot->>'subtotal',i.snapshot->>'tax',i.snapshot->>'total'),
        'buyer', (select u.id from public.profiles u where u.client_id=d.client_id and u.role::text='client'),
        'receipts',(select jsonb_agg(jsonb_build_object('report',r.id,'receipt',b.id,
          'reported',r.amount_jpy,'amount',b.amount_jpy,'role',s.role,'reviewer',s.id,
          'opened',r.created_at,'captured',b.created_at) order by b.created_at,b.id)
          from public.client_payment_reports r join public.client_payment_receipts b
            on b.report_id=r.id and b.packet_id=i.id and r.packet_id=b.packet_id
          join public.profiles s on s.id=b.confirmed_by where r.status='confirmed'),
        'factoryId',f.factory_id,'orderId',f.id,'units',f.snapshot->'pcs_per_carton',
        'productId',v.product_id,'variantId',v.id,'specification',v.specification,
        'proofs',public.phase1_proofs(d.id,f.id),
        'quote',jsonb_build_object('id',q.id,'deal_id',q.deal_id,'variant_id',q.variant_id,'factory_id',q.factory_id,
          'status',q.status,'quantity',q.quantity,'quantity_unit',q.quantity_unit,'moq',q.moq,
          'spec_revision',q.spec_revision,'price_revision',q.price_revision,'selling_price_jpy',q.selling_price_jpy,
          'total_billing_jpy',q.total_billing_jpy,'total_billing_tax_jpy',q.total_billing_tax_jpy,
          'factory_response',jsonb_build_object('line',q.factory_response->'line')))
      from public.sales_lead_cases c
      join public.sales_leads l on l.id=c.lead_id
      join public.sales_lead_events e on e.lead_id=l.id and e.action='open' and e.version=1
      join public.deals d on d.id=c.deal_id and d.client_id=l.client_id
      cross join lateral public.phase1_operation_case(d.id,null) as op(summary)
      join public.order_agreements a on a.deal_id=d.id and a.status='agreed'
      join public.price_offers o on o.deal_id=d.id and o.status='approved'
      join public.client_document_packets i on i.deal_id=d.id and i.client_id=d.client_id and i.status='active'
        and i.document_type='invoice' and i.snapshot->>'agreement_id'=a.id::text
        and i.snapshot->>'revision'=a.snapshot->>'revision'
      join public.factory_purchase_orders f on f.deal_id=d.id and f.status='ordered'
        and f.snapshot->>'agreement_revision'=a.snapshot->>'revision'
      join public.deal_quotes q on q.id=f.source_quote_id and q.deal_id=d.id
        and q.id::text=a.snapshot#>>'{lines,0,quote_id}' and o.choices?q.id::text
      join public.deal_product_variants v on v.id=q.variant_id and v.spec_revision=q.spec_revision
      where d.deal_name='コーヒースタンド 紙カップ';`}
      rollback;`,
  })
  const failure=child.stderr?.match(/(?:ERROR|FATAL):\s*(?:column|relation|function|permission denied for|query returned|role)[^\n]{0,85}/)?.[0]
  requireFact(child.status===0,'read-only case lookup'+(failure?' / '+failure:''))
  const rows=child.stdout.trim().split('\n').filter(Boolean)
  requireFact(rows.length===1,crm?'one CRM result set':'exactly one linked lead / order / receipt packet / purchase')
  return JSON.parse(rows[0])
}

// Use #16's shared reader under the assigned salesperson's database identity. The
// browser journey includes an agreement and payments, but no marketing consent.
// Distinguish a refusal for missing consent from a broken join or a failed read.
async function checkGrowthHold(row,lead) {
  requireFact(row.contactPresent&&row.activeLead&&row.evidenceRevision===0,
    'existing contact and no recorded growth permission')
  const actor={actorId:row.staff,role:'sales'}
  const target={lead,requestId:row.opening,dealId:row.dealId,evidenceVersion:row.evidenceRevision}
  let checked=false
  const source={query(sql,values){
    const expected=[row.staff,'sales',row.opening,row.dealId,row.contactId,row.leadId,row.clientId,row.version,
      row.evidenceRevision]
    requireFact(!checked&&expected.length===values.length&&expected.every((v,i)=>v===values[i])&&
      [0,2,3,4,5,6].every(i=>canonicalId(values[i]))&&Number.isSafeInteger(row.version)&&row.version>0,
      'one scoped CRM request')
    // Only fixed, typed fixture arguments above. Keep identifiers on stdin.
    const rows=read({sql,values})
    const entry=rows[0]
    requireFact(rows.length===1&&entry.permission==='unknown'&&entry.intakeOwner===row.staff&&entry.owner===row.staff&&
      entry.evidenceVersion===row.evidenceRevision&&entry.recordedAt===null&&
      entry.intakeOn===row.intakeOn&&entry.agreed===true&&entry.wonOn===row.wonOn&&
      entry.agreementId===row.agreementId&&entry.seq===row.seq,'one agreed case without permission')
    checked=true
    return {rows}
  }}
  try {await readCrmFields(source,actor,target)}
  catch(error){
    if(!checked||error.message!=='担当・受付・案件・利用条件を確認できません')throw error
    console.log('PASS HQ CRM / assigned salesperson, same agreement, unknown consent blocked growth use.')
    return
  }
  throw Error('HQ reconcile: agreement cannot authorize marketing')
}

// #9 entered 22 minutes, corrected to 18, then 8 from a colleague and
// 4 from the salesperson. Check the correction independently of the total.
// No work notes, operator names or communication contents leave the DB.
function checkOperations(row,order) {
  const expected=[[1,22,null,2,true],[2,18,1,null,true],[4,8,null,null,false],[5,4,null,null,true]]
  requireFact(JSON.stringify(row.workChecks)===JSON.stringify(expected),'work correction and two contributors')
  const recorded=row.operations?.ledger?.costs
  requireFact(recorded?.actual==='2330'&&recorded.additional==='0'&&recorded.storage==='0',
    'explicit operations amounts, including recorded zeros')
  const totals=summarizeCaseOperations({dealId:order.dealId,revision:7},row.operations)
  requireFact(totals.status==='hold'&&totals.minutes===30&&totals.actualJpy===2330&&
    totals.includedAdditionalJpy===0&&totals.includedStorageJpy===0,'current work and inclusive operations costs')
  requireFact(totals.humanSeconds===null&&totals.expenses===null&&totals.costJpy===null,
    'operations totals cannot fill marketing expenses, costs or intervention time')
  console.log('PASS HQ operations / corrected 22 to 18, plus 8 and 4, 30 minutes, actual 2330 includes 0 and 0. Growth fields remain unknown.')
}

async function reconcile() {
  const row=read()
  const {clientId,dealId,agreementId,seq,offerId,round,status,invoice,quote:q,receipts,leadId,contactId,version}=row
  const ref={clientId,dealId,agreementId,seq}
  const order=requireAgreement({...ref,offerId,round,status,invoice,currency:'JPY',source:'synthetic'},ref,'synthetic')
  requireFact(['subtotal_jpy','tax_jpy','tax_rate','total_jpy'].every(k=>invoice[k]===order100.invoice[k])&&
    row.packet.map(Number).join(',')==='2533,254,2787'&&invoice.payment_conditions.upfront_jpy==='1394','agreed and portal invoice')
  requireFact(receipts?.length===2&&receipts[0].amount===1394&&receipts[1].amount===1393&&
    receipts.every(r=>r.reported===r.amount&&r.role==='sales'&&r.reviewer===row.staff),
    'two payments confirmed by the assigned salesperson')
  const requests=receipts.map(r=>({order,requestId:r.report,method:'bank',expectedJpy:r.reported,
    openedMs:Date.parse(r.opened),expiresMs:Date.parse(row.expires)}))
  const evidence=receipts.map(r=>({statementId:r.receipt,reportId:r.report,reviewer:{actorId:r.reviewer,role:r.role},
    fact:{...ref,method:'bank',requestId:r.report,providerId:r.receipt,version:1,capturedMs:Date.parse(r.captured),
      currency:'JPY',paidJpy:r.amount,refundJpy:0,disputedJpy:0,merchantFeeJpy:0,bankNetJpy:r.amount}}))
  const review=reconcileCollections(order,requests,mockSources([],[],evidence))
  requireFact(!review.funded&&!review.ship&&!review.manufacture&&review.holds.includes('unverified')&&review.creditedJpy===0,
    'the new finance exercise cannot substitute a sales check for its own review')
  const lead={clientId,leadId,contactId,version}
  checkOperations(row,order)
  await checkGrowthHold(row,lead)
  const outcome=projectOutcome(lead,{lead,order,ref,link:row.link,wonOn:row.wonOn,first:false,
    state:'open',bookedJpy:null,costJpy:null,returnedNetJpy:0,freightNetJpy:0,allocations:[]})
  requireFact(outcome.orderedGrossJpy===2787&&outcome.referralStatus==='unresolved'&&
    outcome.bookedJpy===null&&outcome.grossProfitJpy===null,'CRM agreement and unresolved attribution')
  const [proof]=row.proofs
  requireFact(row.proofs.length===1&&proof.role==='staff'&&proof.dealId===dealId&&proof.orderId===row.orderId&&
    proof.variantId===row.variantId&&proof.revision===q.spec_revision&&proof.history.length===2&&
    proofState(proof).complete&&proof.diagram?.id,'latest proof and both decisions')
  const buyer={role:'client',actorId:row.buyer,clientId}
  // Link only the independently verified product attributes to the synthetic
  // reference carton. The factory answer does not define the customer carton.
  requireFact(Object.keys(paperCup.specification.fields).every(k=>
    row.specification.fields[k]===paperCup.specification.fields[k])&&row.specification.drawing.version==='D1','cup reference')
  const specRevision=q.spec_revision, priceRevision=q.price_revision
  const product={...paperCup,specRevision,specification:row.specification,catalogId:row.productId}
  const material={...sampleD1.material,specRevision}
  const packing={...carton,specRevision}
  const tier=tierFromOption({spec_revision:specRevision,price_revision:priceRevision,quote_id:q.id,
    quantity:q.quantity,quantity_unit:q.quantity_unit,unit_jpy:q.selling_price_jpy,net_jpy:q.total_billing_jpy,tax_jpy:q.total_billing_tax_jpy})
  requireFact(tier.netJpy===invoice.subtotal_jpy&&tier.grossJpy===invoice.total_jpy&&tier.quantity===100,'approved offer tier')
  const source={buyer,product,material,supply:{factoryId:row.factoryId,packingRevision:packing.packingRevision},
    cartons:[{factoryId:row.factoryId,materialRevision:material.revision,packing}],
    price:{...priceBook,clientId,specRevision,priceRevision,tiers:[tier],expiresAt:row.expires}}
  const selected={dealId,clientId,productId:row.productId,variantId:row.variantId,quantity:100,minimumUnits:100,
    quoteId:q.id,packingRevision:packing.packingRevision,factoryId:row.factoryId}
  const time=Date.parse(row.created)
  // This real local reply has no approved master. Do not fabricate one to pass the price check.
  const linked=await linkedCupOffer(source,null,buyer,selected,q,time)
  requireFact(row.units===20&&q.factory_response.line.pcs_per_carton===20&&packing.unitsPerCarton===100&&
    linked?.state==='quote'&&linked.reason.includes('入数')&&!linked.offer.price&&!linked.offer.packing,
    '20-unit supplier carton cannot use a 100-unit customer carton')
  const choice=selectLine({scope:buyer,offer:linked.offer,nowMs:time},100,null)
  requireFact(choice.state==='quote','do not create a repeat order')
  // Same read-only transaction and session. Use the existing staff projection,
  // never an inferred task from the checkout screen or from the agreed status.
  requireFact(row.staff && row.staff===row.assigned,'logged-in lead owner')
  const {rows,error}=await loadHandoffSummaries({rpc(name,args) {
    requireFact(name==='phase1_handoff_summaries' && args.p_deal_ids.join(',')===dealId,'assigned case only')
    return {data:row.summaries,error:null}
  }},[dealId])
  const summary=rows[dealId],asOf=Date.parse(row.asOf)
  requireFact(!error && !!summary && Number.isFinite(asOf),'verified staff handoff')
  const check=caseGuidance({actorId:row.staff,role:'sales'},dealId,{
    actorId:row.assigned,dealId,asOf,summary,financialHold:review.holds.length>0,
    // The adopted carton was checked separately above. There is no verified
    // invitation history here. Do not fabricate an edition for the guidance.
    request:null,reply:null,invitation:null,
  })
  const agenda=workspaceAgenda(summary,asOf,true,false)
  requireFact(check.kind===(agenda.focus||agenda.primary?'handoff':'finance') &&
    check.owner && check.help && check.action && !('approve' in check),'one staff check without approval')
  console.log('PASS HQ case guidance / one read-only check from staff records:',check.kind)
  console.log('PASS HQ authenticated fixture / 1 order, invoice 2533 + 254, 1394 + 1393 confirmed by sales, 2 proofs.')
  console.log('HOLD supplier packing 20 vs 100, finance reviewer, accounting and referral evidence. No manufactured approvals.')
}

try { await reconcile() }
catch(e) {
  const safe=e?.message?.startsWith('HQ reconcile:')? e.message:'HQ reconcile failed at '+(e.stack?.match(/hq-reconcile.integration.mjs:(\d+)/)?.[1]??'adapter')
  console.error(safe)
  process.exitCode=1
}

// Use only via measure-phase1-local.mjs --isolated --database-only --query-profile.
// Exercise the real REST projection, comparing a fresh stack with updated
// PostgreSQL statistics. Filler profiles are not sign-ins or test requests.
import {readFileSync} from 'node:fs'
import assert from 'node:assert/strict'
import {checkedTarget} from './local-supabase-target.cjs'

export async function measureQueries({env,staff,buyer,sql,ok,report,rounds,percentiles}){
  if(checkedTarget(env).url!=='http://127.0.0.1:56081'||!/^bao-check-[0-9a-f]{12}$/.test(env.BAO_TEST_PROJECT))throw Error('Disposable local stack required')
  const projection=readFileSync('src/lib/process/cases.ts','utf8').split('const projection = '+String.fromCharCode(96))[1]?.split(String.fromCharCode(96))[0]
  assert.ok(projection?.includes('deal_quotes(')&&projection.includes('sales_user:profiles'))
  assert.match(staff.id,/^[a-f0-9-]{36}$/)
  // Count nested reads on the disposable server, with the real caller
  // role. Never persist plans, user inputs, selected data or credentials.
  const targets=sql("select string_agg(id::text,',' order by deal_code,id) from public.deals").split(',')
  assert.equal(targets.length,100)
  assert.ok(targets.every(value=>/^[a-f0-9-]{36}$/.test(value)))
  const work=(audience,id,entry,limit,expected)=>{
    assert.match(id,/^[a-f0-9-]{36}$/)
    assert.ok(['phase1_handoff_summaries','phase1_customer_dates'].includes(entry))
    assert.ok([1,100].includes(limit)&&[2,10].includes(rounds))
    const totals=JSON.parse(sql(`begin read only;
      set local track_functions='all';
      set local role authenticated;
      set local request.jwt.claims='{"role":"authenticated","sub":"${id}"}';
      do $$
      declare ids uuid[]; found_rows integer; payload jsonb; baseline jsonb;
      begin
        ids:=array['${targets.slice(0,limit).join("','")}']::uuid[];
        for round in 1..${rounds} loop
          payload:=public.${entry}(ids);
          select count(*) into found_rows from jsonb_object_keys(payload);
          if found_rows<>${expected} or (baseline is not null and payload is distinct from baseline)
            then raise exception 'Summary contents changed'; end if;
          baseline:=payload;
        end loop;
      end $$;
      reset role;
      select coalesce(json_agg(json_build_object(
        'fn',funcname,'calls',calls,'ms',round(total_time::numeric,2),'ownMs',round(self_time::numeric,2)
      ) order by total_time desc),'[]') from pg_stat_xact_user_functions
        where schemaname='bao_handoffs' and calls>0;
      rollback;`))
    assert.ok(totals.some(f=>f.calls===rounds&&['summaries','customer_summaries'].includes(f.fn)))
    report('summaryProfile',{audience,limit,rounds,totals})
  }
  work('staff',staff.id,'phase1_handoff_summaries',1,1)
  work('staff',staff.id,'phase1_handoff_summaries',100,100)
  work('customer',buyer.id,'phase1_customer_dates',100,5)
  const plan=stmt=>{
    const [result]=JSON.parse(sql(`begin read only;
      set local role authenticated;
      set local request.jwt.claims='{"role":"authenticated","sub":"${staff.id}"}';
      explain(analyze,buffers,format json) ${stmt};rollback;`))
    const rows=[]
    const walk=r=>{
      if(r['Relation Name'])rows.push([r['Relation Name'],r['Node Type'],r['Actual Rows'],r['Actual Loops'],r['Rows Removed by Filter']])
      for(const node of r.Plans??[])walk(node)
    }
    walk(result.Plan)
    return {ms:result['Execution Time'],hits:result.Plan['Shared Hit Blocks'],scans:rows}
  }
  const page=db=>db.from('deals').select(projection,{count:'exact'}).is('archived_at',null)
    .order('created_at',{ascending:false}).order('id').range(0,199)
  const read=async()=>{
    const result=await page(staff.client)
    if(result.error||result.count!==100)throw Error('List read failed')
    const rows=result.data
    assert.equal(rows.length,100)
    assert.equal(rows.reduce((n,row)=>n+row.deal_quotes.length,0),1200)
    return rows
  }
  const previous=await read()
  const first=Number(sql('select count(*) from public.profiles'))
  assert.ok(first>0&&first<103)
  let count=first
  for(const n of [103,1003]){
    sql(`insert into auth.users(id,email,raw_user_meta_data)
      select gen_random_uuid(),'filler-'||i||'@example.test','{}'::jsonb from generate_series(${count+1},${n}) i;`)
    count=n
    assert.equal(Number(sql('select count(*) from public.profiles')),n)
    for(const state of ['inserted','profileStats','allStats']){
      if(state==='profileStats')sql('analyze public.profiles')
      if(state==='allStats')sql('analyze public.deals,public.deal_products,public.deal_product_variants,public.deal_quotes,public.clients,public.deal_communications,public.client_document_packets,bao_handoffs.tasks,bao_handoffs.dates')
      const diagnostics={
        current:plan("select id,role from public.profiles where id=auth.uid() and role::text in ('admin','sales','client','factory','logistics')"),
        once:plan("select id,role from public.profiles where id=(select auth.uid()) and role::text in ('admin','sales','client','factory','logistics')"),
        actor:plan('select public.phase1_page_actor()'),
        owners:plan('select d.id,(select p.display_name from public.profiles p where p.id=d.sales_user_id) from public.deals d'),
        quotes:plan('select d.id,(select count(*) from public.deal_quotes q where q.deal_id=d.id) from public.deals d'),
      }
      report('queryPlans',{n,state,...diagnostics})
      const staffMs=[],peopleMs=[]
      for(let i=0;i<rounds;i++){
        const at=performance.now()
        const user=await ok(buyer.client.rpc('phase1_page_actor'))
        peopleMs.push(performance.now()-at)
        assert.equal(user.id,buyer.id)
        assert.equal(user.role,'client')
        const start=performance.now()
        const now=await read()
        staffMs.push(performance.now()-start)
        const canonical=rows=>JSON.stringify(rows.map(row=>[row.id,row.sales_user,row.deal_code,row.deal_quotes.length]))
        assert.ok(canonical(now)===canonical(previous),'List projection changed')
      }
      report('queryTiming',{n,state,staff:percentiles(staffMs),identity:percentiles(peopleMs)})
    }
  }
}

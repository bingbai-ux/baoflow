// Separate, disposable PostgreSQL run. No endpoint, project, role or document arguments.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { readFileSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname } from 'node:path'
import { createInterface } from 'node:readline'

if(process.argv.length!==2 || process.env.BAO_TEST_STACK!=='isolated')
  throw Error('Use only the dedicated BAO test VM without arguments')
const {startSandbox,testEnv}=await import('../scripts/local-supabase-stack.mjs')
const {inspectStack}=await import('../scripts/run-local-supabase-e2e.mjs')
if(testEnv.DOCKER_CONTEXT!=='colima-bao-phase1')throw Error('Unexpected test environment')

// One process per backend, no credential handling or database output in the report.
// Ending stdin while BEGIN is open disconnects the client without a commit.
function session(project){
  const child=spawn('docker',['--context',testEnv.DOCKER_CONTEXT,'exec','-i','supabase_db_'+project,
    'psql','-X','-qAt','-v','ON_ERROR_STOP=1','-v','VERBOSITY=sqlstate','-U','postgres','-d','postgres'],
    {env:testEnv,stdio:['pipe','pipe','ignore']})
  const closed=new Promise(resolve=>{
    child.once('close',resolve)
    child.once('error',()=>resolve(-1))
    child.stdin.once('error',()=>resolve(-1))
  })
  const lines=createInterface({input:child.stdout})[Symbol.asyncIterator]()
  return {
    async sql(statement){
      const timer=setTimeout(()=>child.kill(),20000)
      try{
        child.stdin.write(statement+';\n\\echo END_OF_EXERCISE\n')
        const result=[]
        while(true){
          const {value,done}=await lines.next()
          if(done)throw Error('Test session closed early')
          if(value==='END_OF_EXERCISE')return result.join('\n')
          result.push(value)
        }
      }finally{clearTimeout(timer)}
    },
    async close(){
      if(!child.stdin.writableEnded)child.stdin.end()
      const timer=setTimeout(()=>child.kill(),5000)
      try{assert.equal(await closed,0)}finally{clearTimeout(timer)}
    },
  }
}

// Identifiers and arguments come only from the fixed 80-yen fixture below.
const id=n=>"'50000000-0000-4000-8000-"+String(n).padStart(12,'0')+"'"
function event(action,request,operation,{client=1,revision=1,amount=80,on='2027-01-05',proof=null}={}){
  const actor=['payment','return','close'].includes(action)?3:2
  const params=[id(client),id(actor),request===null?'null':id(request),request===null?'null':revision,
    "'"+action+"'",id(operation),"'"+on+"T00:00:00+09:00'",amount,proof===null?'null':"'"+proof+"'",
    ['approve','confirm'].includes(action)?"'limits-"+request+"-v"+revision+"'":'null']
  return 'select test_enterprise.apply_event('+params.join(',')+')'
}
// Catch only the required business rejection. A different error or any
// successful application aborts the run instead of looking like a refusal.
function reject(statement,message){
  return `do $expected$
  begin
    ${statement.replace(/^select /,'perform ')};
    raise exception 'unexpected acceptance';
  exception when raise_exception then
    if sqlerrm <> '${message}' then raise; end if;
  end $expected$; select 'refused'`
}
const totals=client=>`select units,budget_jpy,credit_jpy,held_jpy,outstanding_jpy,
  (select count(*) from test_enterprise.journal where client_id=${id(client)})
  from test_enterprise.available where client_id=${id(client)}`
const closing=`select period,opening_jpy,billed_jpy,paid_jpy,returned_jpy,outstanding_jpy
  from test_enterprise.closing order by period`

async function contend(first,second,waitingPid,initial,retry,disconnect=false){
  const result=await first.sql('begin; '+initial)
  const waiting=second.sql(retry).then(value=>({value}),()=>({failed:true}))
  await first.sql(`do $lock$
    begin
      for i in 1..500 loop
        if pg_backend_pid()=any(pg_blocking_pids(${waitingPid})) then return; end if;
        perform pg_sleep(0.01);
      end loop;
      raise exception 'missing lock contention';
    end $lock$`)
  if(disconnect)await first.close()
  else await first.sql('commit')
  const reply=await waiting
  assert.ok(!reply.failed)
  return [result,reply.value]
}

const sandbox=startSandbox()
let step='isolated stack'
try{
  assert.equal(dirname(realpathSync(sandbox.workdir)),realpathSync(tmpdir()))
  const {project}=inspectStack(sandbox.workdir)
  assert.match(project,/^bao-check-[a-f0-9]{12}$/)
  const first=session(project),second=session(project)
  try{
    step='independent backends'
    const setup="set statement_timeout='10s';set idle_in_transaction_session_timeout='30s';set datestyle='ISO, YMD';select pg_backend_pid()"
    const a=Number(await first.sql(setup)),b=Number(await second.sql(setup))
    assert.ok(Number.isSafeInteger(a)&&a>0&&Number.isSafeInteger(b)&&b>0&&a!==b)
    step='synthetic fixture'
    await first.sql(readFileSync(new URL('./fixtures/enterprise.sql',import.meta.url),'utf8')+`
      insert into test_enterprise.account select ${id(8)},approver,finance,annual_units,budget_jpy,credit_jpy,overdue,period
        from test_enterprise.account where client_id=${id(1)};
      insert into test_enterprise.application (request_id,client_id,applicant,revision,units,amount_jpy,approver,approved_at,expires_at,decision)
        values (${id(9)},${id(8)},${id(10)},1,8,80,${id(2)},'2027-01-05T00:00:00+09:00','2027-01-28T00:00:00+09:00','limits-9-v1')`)
    const approve=event('approve',4,11),competing=event('approve',5,12),cancel=event('cancel',4,13)
    step='wrong company and stale request'
    for(const invalid of [{client:8},{revision:2}])
      assert.equal(await second.sql(reject(event('approve',4,11,invalid),'request, revision or actor mismatch')),'refused')
    for(const account of [1,8])assert.equal(await first.sql(totals(account)),'10|100|100|0|0|0')

    step='two requests for 80 with 100 available'
    assert.deepEqual(await contend(first,second,b,approve,reject(competing,'insufficient capacity')),['approve','refused'])
    assert.equal(await second.sql(approve),'approve')
    assert.equal(await second.sql(reject(event('approve',4,11,{amount:79}),'operation changed')),'refused')
    assert.equal(await second.sql(totals(1)),'2|20|20|80|0|1')

    step='concurrent cancellation replay'
    assert.deepEqual(await contend(first,second,b,cancel,cancel),['cancel','cancel'])
    assert.equal(await first.sql(totals(1)),'10|100|100|0|0|2')
    assert.equal(await first.sql(competing),'approve')
    assert.equal(await second.sql(event('confirm',5,14)),'confirm')
    const payment=event('payment',5,15,{on:'2027-01-20',amount:30,proof:'bank-1'})
    assert.equal(await second.sql(payment),'payment')
    assert.equal(await first.sql(totals(1)),'2|20|50|0|50|5')

    step='month end and later credit'
    const january=event('close',null,16,{on:'2027-01-31',amount:0})
    const credit=on=>event('return',5,17,{on,amount:20,proof:'return-1'})
    assert.deepEqual(await contend(first,second,b,january,reject(credit('2027-01-31'),'closed or unopened period')),
      ['close','refused'])
    assert.equal(await second.sql(january),'close')
    assert.equal(await first.sql(payment),'payment')
    assert.equal(await first.sql(totals(1)),'2|20|50|0|50|6')
    assert.equal(await second.sql(credit('2027-02-02')),'return')
    assert.equal(await first.sql(credit('2027-02-02')),'return')
    assert.equal(await second.sql(closing),'2027-01-01|0|80|30|0|50')
    assert.equal(await second.sql(event('close',null,18,{on:'2027-02-28',amount:0})),'close')
    assert.equal(await first.sql(closing),'2027-01-01|0|80|30|0|50\n2027-02-01|50|0|0|20|30')
    assert.equal(await first.sql(totals(1)),'2|20|70|0|30|8')

    // The other company has its own 100-yen limit. The uncommitted first
    // command must disappear. Only the waiting command may leave a record.
    step='disconnect with an open transaction'
    const interrupted=event('approve',9,21,{client:8}),replacement=event('approve',9,22,{client:8})
    assert.deepEqual(await contend(first,second,b,interrupted,replacement,true),['approve','approve'])
    assert.equal(await second.sql(replacement),'approve')
    assert.equal(await second.sql(totals(8)),'2|20|20|80|0|1')
    assert.equal(await second.sql(`select operation_id=${id(22)} from test_enterprise.journal where client_id=${id(8)}`),'t')
    assert.equal(await second.sql(totals(1)),'2|20|70|0|30|8')
    step='close sessions'
  }finally{await Promise.all([first.close(),second.close()])}
}catch{
  throw Error('Enterprise PostgreSQL check stopped at '+step+'. Raw database output withheld.')
}finally{
  sandbox.close()
}
console.log('PASS isolated enterprise: 2 backends, 4 verified waits, 1 of 2 holds, cancellation replay, month end, disconnect rollback. Sandbox removed.')

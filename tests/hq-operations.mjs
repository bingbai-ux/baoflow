// BAO_TEST_STACK=isolated node --import tsx tests/hq-operations.mjs
// Two local logins and the existing #9 transfer. Only the roster and receipt
// are synthetic. No browser, dispatch, or durable receipt service is used.
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {randomUUID as uuid} from 'node:crypto'
import {existsSync,realpathSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {basename,dirname,join} from 'node:path'
import {isDeepStrictEqual} from 'node:util'
import {fileURLToPath} from 'node:url'
import {createClient} from '@supabase/supabase-js'
import {checkedTarget} from '../scripts/local-supabase-target.cjs'
import {startSandbox,testEnv} from '../scripts/local-supabase-stack.mjs'
import {inspectStack} from '../scripts/run-local-supabase-e2e.mjs'

const root=realpathSync(process.cwd())
/** @param {...string} args */
const git=(...args)=>execFileSync('git',args,{encoding:'utf8',stdio:['ignore','pipe','ignore']}).trim()
if(process.argv.length!==2||fileURLToPath(import.meta.url)!==join(root,'tests/hq-operations.mjs')||
  process.env.BAO_TEST_STACK!=='isolated'||testEnv.DOCKER_CONTEXT!=='colima-bao-phase1'||
  dirname(root)!==realpathSync(tmpdir())||!basename(root).startsWith('bao-hq-review-')||
  git('rev-parse','--show-toplevel')!==root||git('log','-1','--format=%s')!=='Ephemeral offline BAO review only'||
  git('diff','--name-only','HEAD')||git('diff','--name-only','HEAD^','HEAD','--','supabase/migrations','tests/local')||
  git('hash-object','tests/local/phase1-handoffs.spec.ts')!=='42ee59f3462b23cf5ec21781dec06e5a95786035'||
  ['.env','.env.local','.env.production','.env.production.local','.env.test','.env.test.local'].some(f=>existsSync(f)))
  throw Error('Use a clean isolated HQ workspace and the original handoff fixture')
for(const file of ['tests/hq-operations.mjs','src/lib/growth/operations-inbox.ts','src/lib/growth/operations-handoff.ts']){
  if(!git('ls-files','--',file)||realpathSync(file)!==join(root,file))throw Error('Include the #16 handoff reader')
}
const {connectOperationsHandoff}=await import('../src/lib/growth/operations-inbox.ts')
assert.equal(typeof connectOperationsHandoff,'function')

/** @param {PromiseLike<{data:any,error:unknown}>} request */
async function checked(request){
  const {data,error}=await request
  assert.ok(!error)
  return data
}
/** @param {{status:string,canSend:boolean,canContact:boolean,canOrder:boolean}} result @param {string} status */
function internal(result,status){
  assert.equal(result.status,status)
  assert.deepEqual([result.canSend,result.canContact,result.canOrder],[false,false,false])
}

/** @param {string} workdir */
async function exercise(workdir){
  assert.equal(dirname(workdir),realpathSync(tmpdir()))
  assert.ok(basename(workdir).startsWith('bao-sandbox-'))
  const {project,status}=inspectStack(workdir)
  assert.ok(project)
  assert.match(project,/^bao-check-[a-f0-9]{12}$/)
  const {url}=checkedTarget({BAO_TEST_PROJECT:project,LOCAL_SUPABASE_URL:status.API_URL,
    NEXT_PUBLIC_SUPABASE_URL:status.API_URL,RESEND_API_KEY:'local-capture-only-no-provider-key'})
  assert.equal(url,'http://127.0.0.1:56081')
  /** @param {string} key */
  const client=key=>createClient(url,key,{auth:{persistSession:false,autoRefreshToken:false,detectSessionInUrl:false},
    global:{fetch(input,init){
      assert.equal(new URL(input instanceof Request?input.url:input).origin,url)
      return fetch(input,{...init,redirect:'error'})
    }}})
  const clientId=uuid(),dealId=uuid(),threadId=uuid(),taskId=uuid()
  // Same disposable account and case setup as phase1-handoffs.spec.ts.
  async function seed(){
    const admin=client(status.SERVICE_ROLE_KEY)
    /** @param {string} name */
    async function staff(name){
      const login={email:'handoff-'+uuid()+'@example.test',password:uuid()+uuid()}
      const {user}=await checked(admin.auth.admin.createUser({...login,email_confirm:true}))
      await checked(admin.from('profiles').update({role:'sales',display_name:name,client_id:null}).eq('id',user.id))
      return {id:user.id,name,login}
    }
    const previous=await staff('検証用 旧担当'),replacement=await staff('検証用 新担当')
    assert.notEqual(previous.id,replacement.id)
    await checked(admin.from('clients').insert({id:clientId,company_name:'検証用 社内引継ぎ'}))
    await checked(admin.from('deals').insert({id:dealId,deal_code:'O05-'+dealId.slice(0,8),
      deal_name:'合成 紙カップの確認',client_id:clientId,sales_user_id:previous.id,waiting_on:'us'}))
    return {previous,replacement}
  }
  const {previous,replacement}=await seed()
  /** @param {typeof previous} person */
  async function login(person){
    const db=client(status.ANON_KEY)
    const {session}=await checked(db.auth.signInWithPassword(person.login))
    assert.equal(session.user.id,person.id)
    // Re-read the actor and profile on every request as in staffForLeads.
    async function identify(){
      const {user}=await checked(db.auth.getUser())
      assert.equal(user.id,person.id)
      const profile=await checked(db.from('profiles').select('role,display_name').eq('id',user.id).single())
      assert.equal(profile.role,'sales')
      assert.equal(profile.display_name,person.name)
      return {db,actor:user.id}
    }
    await identify()
    return {db,identify}
  }
  const old=await login(previous),next=await login(replacement)
  /** @param {typeof old.db} db */
  const read=db=>checked(db.rpc('phase1_handoff_details',{p_deal_id:dealId,p_audience:'staff',p_before:null}))
  /** @param {string} id @param {import('../src/lib/handoffs/types.ts').HandoffInput} input */
  async function apply(id,input){
    const result=await checked(old.db.rpc('phase1_handoff_apply',{p_deal_id:dealId,p_request_id:id,p_input:input}))
    assert.deepEqual(result,{ok:true,replayed:false})
  }
  /** @param {number} days */
  const deadline=days=>new Date(Date.now()+days*86400000).toISOString().slice(0,19)+'+00:00'
  const dueAt=deadline(2),action='紙カップの入数を確認'
  // Independent roster fact, specified before the RPC, never copied from the response.
  const assignment=Object.freeze({state:'pending',clientId,dealId,threadId,taskId,dueAt,
    ownerId:replacement.id,salesId:previous.id,requestId:uuid(),revision:'synthetic-roster-1'})
  await apply(threadId,{kind:'add',subject:'deal',subjectId:dealId,dependsOn:null,action:'紙カップの規格を確認',
    party:'us',ownerId:previous.id,importance:'review',dueAt:deadline(1)})
  const before=await read(old.db)
  assert.equal(before.tasks.length,1)
  assert.equal(before.tasks[0].id,threadId)
  assert.equal(before.tasks[0].ownerId,previous.id)
  await apply(taskId,{kind:'transfer',taskId:threadId,evidence:'合成 社内作業の担当交替',action,
    party:'us',ownerId:replacement.id,importance:'review',dueAt})
  const baseline=await read(next.db)
  assert.equal(baseline.recent.length,1)
  assert.equal(baseline.tasks.length,1)
  const [prior]=baseline.recent,[active]=baseline.tasks
  assert.equal(prior.id,threadId)
  assert.equal(prior.ownerId,previous.id)
  assert.equal(prior.outcome,'transfer')
  assert.equal(prior.closedAt,active.openedAt)
  assert.equal(active.threadId,threadId)
  assert.equal(active.id,taskId)
  assert.equal(active.ownerId,replacement.id)
  assert.equal(active.respondedAt,null)
  assert.equal(active.dueAt,dueAt)
  assert.equal(active.action,action)
  assert.equal(baseline.summary.next.id,taskId)

  // Only the replacement can supply the #9 projection during a personal take.
  /** @param {typeof old.db} db */
  async function work(db){
    const current=await checked(db.from('deals').select('id,client_id,sales_user_id,updated_at,archived_at')
      .eq('id',dealId).eq('sales_user_id',previous.id).is('archived_at',null).single())
    const details=await read(db)
    const orders=await db.from('factory_purchase_orders').select('id',{count:'exact',head:true})
      .eq('deal_id',dealId).eq('status','ordered').not('snapshot->>spec_revision','is',null)
    const rows=await db.rpc('phase1_followup_review',{}, {count:'exact'}).eq('item->>deal',dealId).order('id').range(0,199)
    assert.ok(!orders.error&&orders.count===0&&!rows.error&&rows.count===0&&rows.data?.length===0)
    assert.deepEqual(details,baseline)
    return {current,details,orderedCount:orders.count,followups:rows.data,count:rows.count}
  }
  // This single-run fixture stages one in-memory receipt. Comparing #9 before
  // and after does NOT provide a production transaction across both authorities.
  const revoked=new AbortController().signal
  /** @typedef {Extract<import('../src/lib/growth/operations-handoff.ts').HandoffAuthority,{state:'taken'}>} Receipt */
  /** @type {Receipt|'none'} */
  let receipt='none'
  let writes=0
  /** @param {typeof old} session */
  function bind(session){
    /** @type {import('../src/lib/growth/operations-inbox.ts').OperationsHandoffOwner} */
    const roster={
      async current(actor,id){
        if(id!==dealId||actor!==(await session.identify()).actor)return null
        return {assignment,receipt,revoked}
      },
      async transaction(actor,id,run){
        const original=await roster.current(actor,id)
        if(!original||actor!==replacement.id||original.receipt!=='none')return 'changed'
        const pinned=await work(session.db)
        /** @type {Receipt|undefined} */
        let staged
        const result=await run({actor,original,work:pinned,async receive(expected){
          if(staged||receipt!=='none'||!isDeepStrictEqual(expected,assignment))return 'changed'
          staged={...expected,state:'taken',takenBy:actor,takenAt:new Date().toISOString()}
          return 'saved'
        }})
        if(result!=='saved')return result
        assert.deepEqual(await work(session.db),pinned)
        assert.equal((await session.identify()).actor,actor)
        assert.ok(staged&&receipt==='none'&&!revoked.aborted)
        receipt=staged
        writes++
        return 'saved'
      },
    }
    return connectOperationsHandoff(roster,session.identify)
  }
  const sender=bind(old),receiver=bind(next)
  const waiting=await sender.handoff(dealId)
  internal(waiting,'pending')
  assert.ok(!('version' in waiting)&&waiting.next?.owner===replacement.name)
  const offer=await receiver.handoff(dealId)
  internal(offer,'take')
  assert.ok(offer.status==='take'&&offer.next.reassigned&&offer.next.work===action&&offer.next.takenAt===null)
  const take=Object.freeze({kind:'take',version:offer.version})
  internal(await sender.confirmHandoff(dealId,take),'hold')
  assert.equal(writes,0)
  internal(await receiver.confirmHandoff(dealId,take),'received')
  const reopened=bind(await login(replacement))
  const received=await reopened.handoff(dealId)
  internal(received,'taken')
  assert.ok(received.next?.takenAt&&received.next.action===action&&received.next.owner===replacement.name)
  internal(await reopened.confirmHandoff(dealId,take),'hold')
  assert.equal(writes,1)
  const confirmed=await sender.handoff(dealId)
  internal(confirmed,'taken')
  assert.ok(confirmed.next?.takenAt===received.next.takenAt&&confirmed.next.action==='現在の担当者に進捗を確認')
  assert.deepEqual(await read(old.db),baseline)
}

const sandbox=startSandbox()
try{
  await exercise(sandbox.workdir)
}catch(error){
  const line=error instanceof Error?error.stack?.match(/hq-operations\.mjs:(\d+)/)?.[1]:undefined
  throw Error('HQ operations failed at '+(line??'isolated handoff'))
}finally{
  sandbox.close()
}
console.log('PASS O05 local logins / #9 internal transfer / synthetic roster and one synthetic receipt only')

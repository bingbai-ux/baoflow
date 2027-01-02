import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import * as lead from '../src/lib/leads/lead'
import { persistentRequestId, readPendingRequest, workflowRequestKey } from '../src/lib/utils/request-key'

const actor = randomUUID(), clientId = randomUUID(), leadId = randomUUID()
const open = {
  action:'open',company_name:' 仮のカフェ ',title:'春の紙カップ',source:'web',
  owner_id:actor,next_action:'容量を確認',due_on:'2027-01-14',
}
const current = {lead_id:leadId,version:'3'}
const terms = {
  ...current,action:'terms',coverage:'first',starts_on:'2027-01-01',ends_on:'2027-12-31',
  rate:'3.75',tax_basis:'excluding',freight_basis:'including',exclusions:'値引き',
  earned_when:'入金時',cancelled_when:'返金分を除外',payment_terms:'翌月末',evidence:'試験契約 第2版',
}

test('未確認・実額0・見込みを分ける。勝手に紹介元・レート・取引先を追加しない',()=>{
  const clean=lead.validateLeadCommand({...open,potential_yen:'',acquisition_yen:'0'})
  assert.equal(clean.company_name,'仮のカフェ')
  assert.equal(clean.acquisition_yen,'0')
  for (const key of ['potential_yen','client_id','partner','rate','channel']) assert.ok(!Object.hasOwn(clean,key))
  for (const invalid of ['-1','1.2','1,234','1e3',' 1 0 ','1000000000000','０']) {
    assert.throws(()=>lead.validateLeadCommand({...open,potential_yen:invalid}))
  }
  assert.equal(lead.validateLeadCommand({...open,potential_yen:'999999999999'}).potential_yen,'999999999999')
  assert.equal(lead.normalizedCompany('　Ｃａｆｅ １２　'),lead.normalizedCompany('cafe12'))
})

test('紹介元と現在担当を混同せず、選んだ経路だけを受け入れる',()=>{
  for (const source of ['referral','agency']) {
    const partner={...open,source,partner:'検証協力先',introduced_on:'2026-12-28'}
    assert.equal(lead.validateLeadCommand(partner,'2026-12-29').owner_id,actor)
    assert.throws(()=>lead.validateLeadCommand({...partner,partner:''}))
    assert.throws(()=>lead.validateLeadCommand(partner,'2026-12-27'))
    assert.throws(()=>lead.validateLeadCommand({...partner,source:'sales'}))
  }
  const project={...current,action:'project',client_id:clientId,channel:'self',deal_name:'紙カップ'}
  assert.equal(lead.validateLeadCommand(project).channel,'self')
  for (const channel of ['', 'referral','constructor','automatic']) assert.throws(()=>lead.validateLeadCommand({...project,channel}))
  for (const bad of [{client_id:'no-id'},{agreement:'agreed'},{term_revision:'1'},{role:'admin'},{action:'pay'}]) {
    assert.throws(()=>lead.validateLeadCommand({...project,...bad}))
  }
})

test('版、根拠、承認対象、日付と担当者の欠落・改ざんを拒否',()=>{
  const candidate={...current,action:'candidate',deal_id:randomUUID(),revision:'2',note:'対象条件を確認'}
  assert.equal(lead.validateLeadCommand(candidate).revision,'2')
  for (const change of [{version:'0'},{version:'2.5'},{lead_id:''},{revision:''},{note:'　'},{deal_id:null},{revision:2},{rate:'9'}]) {
    assert.throws(()=>lead.validateLeadCommand({...candidate,...change}))
  }
  for (const bad of [null,[],{},'oops',{...open,owner_id:''},{...open,partner:'協力先'},{...open,action:'toString'},
    {...open,source:'__proto__'},{...open,due_on:'2027-02-29'},{...open,due_on:'2027-2-01'},{...open,lead_id:leadId},
    {...open,desired_delivery_date:'2027-01-01'},{...open,notes:{role:'admin'}},{...current,action:'lose',note:''},
    {...current,action:'reopen',note:'再開'},{...current,action:'link',client_id:clientId,channel:'unknown'}]) {
    assert.throws(()=>lead.validateLeadCommand(bad))
  }
  assert.equal(lead.validateLeadCommand({...open,due_on:'2028-02-29'}).due_on,'2028-02-29')
})

test('紹介条件は対象、適用期間、税、送料、取消、支払条件、根拠の全てが必要',()=>{
  assert.deepEqual(lead.validateLeadCommand(terms),terms)
  for (const key of Object.keys(terms)) assert.throws(()=>lead.validateLeadCommand({...terms,[key]:''}))
  for (const bad of [{coverage:'all'},{ends_on:'2026-12-31'},{starts_on:'2027-13-01'},{freight_basis:'unknown'},{tax_basis:'auto'}]) {
    assert.throws(()=>lead.validateLeadCommand({...terms,...bad}))
  }
  for (const rate of ['0','0.01','100','100.00','4.25']) assert.equal(lead.validateLeadCommand({...terms,rate}).rate,rate)
  for (const rate of ['.5','5%','5.555','-1','100.01','NaN','1e1']) assert.throws(()=>lead.validateLeadCommand({...terms,rate}))
})

test('試算は入力した金額だけを使い、端数の丸めや受注の合算をしない',()=>{
  assert.equal(lead.commissionPreview('',375),null)
  assert.equal(lead.commissionPreview('1.2',375),null)
  assert.equal(lead.commissionPreview('1',10001),null)
  assert.equal(lead.commissionPreview('0',375),'0円')
  assert.equal(lead.commissionPreview('9',1),'0.0009円')
  assert.equal(lead.commissionPreview('1000000',375),'37,500円')
  assert.equal(lead.commissionPreview('999999999999',9999),'999,899,999,999.0001円')
})

test('期限付きの次作業、矛盾する契約、失注を区別し、範囲外の検索を拒否する',()=>{
  assert.equal(lead.nextLeadTask({phase:'new',next_action:'容量を確認'}),'容量を確認')
  assert.match(lead.nextLeadTask({phase:'review',next_action:'容量を確認'}),/照合/)
  assert.match(lead.nextLeadTask({phase:'lost',next_action:null}),/失注/)
  assert.match(lead.nextLeadTask({phase:'deal',next_action:null}),/案件/)
  assert.ok(lead.validateFilters(lead.initialFilters))
  for (const bad of [{offset:-1},{offset:1.2},{search:'あ'.repeat(121)},{mine:'true'},{phase:'toString'}]) {
    assert.equal(lead.validateFilters({...lead.initialFilters,...bad} as lead.LeadFilters),false)
  }
})

test('再試行用の識別子だけを保存し、別担当・別内容に再利用しない',async()=>{
  const store = new Map<string,string>()
  const memory = { getItem:(k:string)=>store.get(k)??null,setItem:(k:string,v:string)=>{store.set(k,v)},removeItem:(k:string)=>{store.delete(k)} }
  const key=workflowRequestKey(actor,'lead:new:open:')
  const id=await persistentRequestId(memory,key,open)
  assert.equal(await persistentRequestId(memory,key,open),id)
  await assert.rejects(persistentRequestId(memory,key,{...open,title:'別件'}))
  assert.equal(readPendingRequest(memory,workflowRequestKey(randomUUID(),'lead:new:open:')),null)
  assert.ok(!store.get(key)?.includes(open.title))
  assert.deepEqual(Object.keys(JSON.parse(store.get(key)!)).sort(),['id','signature'])
})

const code=ts.transpileModule(readFileSync(new URL('../src/lib/actions/leads.ts',import.meta.url),'utf8'),{
  compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022},
}).outputText

function server(identity:string|null,reply:()=>unknown) {
  const writes:{name:string;body:Record<string,unknown>}[]=[],changed:string[]=[]
  const db={rpc:async (name:string,body:Record<string,unknown>)=>{writes.push({name,body});return reply()}}
  const exports = {} as typeof import('../src/lib/actions/leads')
  runInNewContext(code,{exports,require:(name:string)=>{
    if (name==='next/cache') return {revalidatePath:(path:string)=>changed.push(path)}
    if (name==='@/lib/leads/lead') return lead
    if (name==='@/lib/leads/repository') return {staffForLeads:async()=>identity?{db,actor:identity}:null}
    if (name==='@/lib/supabase/server') return {createClient:async()=>db}
    if (name==='@/lib/supabase/read-pages') return {}
    if (name==='./deal-access') return {requireSalesAccess:async()=>identity?null:'denied'}
    throw Error('Unexpected module '+name)
  }})
  return {api:exports,writes,changed}
}

test('画面を経ない操作・別担当への切替・不正な引数でも、保存前に拒否する',async()=>{
  for (const who of [null,randomUUID()]) {
    const s=server(who,()=>null)
    const result=await s.api.saveSalesLead(randomUUID(),open,actor)
    assert.equal(result.ok,false)
    assert.equal(s.writes.length,0)
    assert.equal(s.changed.length,0)
    if (!who) {
      await assert.rejects(s.api.findLeadCompanies('社名'))
      await assert.rejects(s.api.fetchLeadList(lead.initialFilters))
      await assert.rejects(s.api.recoverLeadRequest(randomUUID()))
    }
  }
  const s=server(actor,()=>null)
  assert.equal((await s.api.saveSalesLead(randomUUID(),{...terms,rate:'120'},actor)).ok,false)
  assert.equal(s.writes.length,0)
})

test('案件作成は一つの保存要求に集約。確定時だけ関連画面を更新する',async()=>{
  const deal=randomUUID(), request=randomUUID()
  const s=server(actor,()=>({data:{lead_id:leadId,version:4,deal_id:deal},error:null}))
  const cmd={...current,action:'project',client_id:clientId,deal_name:'紙カップ',channel:'assisted'}
  const result=await s.api.saveSalesLead(request,cmd,actor)
  assert.ok(result.ok)
  assert.equal(result.dealId,deal)
  assert.equal(s.writes.length,1)
  assert.equal(s.writes[0].name,'save_sales_lead_v1')
  assert.equal(s.writes[0].body.p_request_id,request)
  assert.deepEqual(s.writes[0].body.p_input,cmd)
  assert.deepEqual(s.changed,['/leads','/leads/'+leadId,'/','/deals','/clients'])
})

test('保存の拒否と結果不明を区別。別案件の応答・通信断・応答欠落を成功にしない',async()=>{
  for (const reply of [()=>{throw Error('connection lost')},()=>({data:null}),()=>({data:{lead_id:randomUUID(),version:4}}),()=>({error:{code:'504'}})]) {
    const s=server(actor,reply)
    const result=await s.api.saveSalesLead(randomUUID(),terms,actor)
    assert.ok(!result.ok)
    assert.equal(result.uncertain,true)
    assert.deepEqual(s.changed,[])
  }
  const refusal=await server(actor,()=>({error:{code:'23505'}})).api.saveSalesLead(randomUUID(),open,actor)
  assert.ok(!refusal.ok)
  assert.equal(refusal.uncertain,false)
  assert.match(refusal.error,/二重|同じ/)
})

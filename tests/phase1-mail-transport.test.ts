import { strict as assert } from 'node:assert'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import { claimLinkDelivery, linkDeliveryOutcome, submitReservedMail } from '../src/lib/process/mail-transport'

const settings={method:'POST',headers:{'Idempotency-Key':'synthetic/once'},body:'{"to":["fixture@example.test"]}'}
test('a reserved email is attempted once with a deadline and without following redirects',async()=>{
  for(const status of [200,202,204,301,307,400,401,403,408,409,413,422,425,429,500,502,503,504]){
    let attempts=0
    const answer=await submitReservedMail(async(url,init)=>{
      attempts++
      assert.equal(url,'https://api.resend.com/emails')
      assert.deepEqual(init?.headers,settings.headers)
      assert.equal(init?.body,settings.body)
      assert.equal(init?.redirect,'error')
      assert.equal(init?.cache,'no-store')
      assert.ok(init?.signal instanceof AbortSignal)
      return new Response(status===204?null:'{"id":"abc-123"}',{status})
    },settings)
    assert.equal(attempts,1)
    if(status===200||status===202)assert.deepEqual(answer,{status:'accepted',providerId:'abc-123'})
    else assert.deepEqual(answer,{status:[400,401,403,413,422].includes(status)?'rejected':'unknown'},String(status))
  }
})

test('silence and invalid acceptance IDs never authorize a retry',async()=>{
  for(const body of ['','not-json','{}','null','{"id":" "}','{"id":"a\\nb"}','{"id":123}','{"id":"private@example.test"}']){
    assert.deepEqual(await submitReservedMail(async()=>new Response(body),settings),{status:'unknown'})
  }
  let attempts=0
  const lost=async()=>{attempts++;throw Error('synthetic provider error')}
  for(const bad of [{...settings,method:'GET'},{...settings,body:undefined},{...settings,headers:{}}]){
    assert.deepEqual(await submitReservedMail(lost,bad),{status:'unknown'})
  }
  assert.equal(attempts,0)
  assert.deepEqual(await submitReservedMail(lost,settings),{status:'unknown'})
  assert.equal(attempts,1)
})

test('legacy notification logs contain neither content, recipient nor provider feedback',async()=>{
  const seen:unknown[]=[]
  const marker='synthetic-private@example.test'
  const record=(...args:unknown[])=>seen.push(args)
  let outcome:'ok'|'provider'|'malformed'|'timeout'='ok'
  class FakeMail {
    emails={send:async()=>{
      if(outcome==='timeout')throw Error(marker)
      if(outcome==='provider')return {error:{details:marker}}
      return {data:outcome==='ok'?{id:'demo'}:{}}
    }}
  }
  const code=ts.transpileModule(readFileSync('src/lib/utils/email.ts','utf8'),{
    compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022},
  }).outputText
  const output={} as typeof import('../src/lib/utils/email')
  runInNewContext(code,{exports:output,process:{env:{RESEND_API_KEY:'local-capture-only-no-provider-key',RFQ_MAIL_FROM:marker}},
    require:(path:string)=>{assert.equal(path,'resend');return {Resend:FakeMail}},
    console:{log:record,warn:record,error:record}})
  for(outcome of ['ok','provider','malformed','timeout'] as const){
    assert.equal(await output.sendEmail({subject:marker,body:marker,to:marker}),outcome==='ok')
  }
  assert.equal(seen.length,3)
  assert.equal(JSON.stringify(seen).includes(marker),false)
})

test('document mail requires a confirmed reservation and ambiguous results never expose a reshare link',async()=>{
  let calls=0
  for(const response of [{data:true,error:null},{data:false,error:null},{data:true,error:{message:'failed'}},{data:null,error:null},{}]){
    const db={rpc:async(name:string,args:unknown)=>{
      calls++
      assert.equal(name,'phase1_claim_link_delivery')
      assert.deepEqual(args,{p_kind:'offer',p_deal_id:'case',p_record_id:'version',p_email:'a@example.test'})
      return response
    }} as unknown as Parameters<typeof claimLinkDelivery>[0]
    assert.equal(await claimLinkDelivery(db,'case','offer','version','a@example.test'),response.data===true&&response.error===null)
  }
  assert.equal(calls,5)
  for(const status of ['accepted','rejected','unknown'] as const){
    for(const recorded of [true,false]){
      const result=linkDeliveryOutcome(status,recorded,'/same-version','a@example.test')
      assert.equal(result.sent,status==='accepted')
      if(!recorded||status==='unknown'){
        assert.equal(result.link,null)
        assert.match(result.error!,/再送せず/)
      }else assert.equal(result.link,'/same-version')
    }
  }
})

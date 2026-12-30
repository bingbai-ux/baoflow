// Test-process preload only. Never configured in production or committed as a sender fallback.
const original=globalThis.fetch
const interrupted=new Set()
const finishOnce=new Set()
const { url: api, mailpit } = require('./local-supabase-target.cjs').checkedTarget(process.env)
globalThis.fetch=async(input,options={})=>{
 const url=typeof input==='string'?input:input instanceof URL?input.href:input.url
 const inbox='http://127.0.0.1:1/mail-fixture'
 if(url.startsWith(inbox+'/')&&process.env.RESEND_API_BASE===inbox&&api==='http://127.0.0.1:56081'){
  const [,kind,id,action]=url.slice(inbox.length).match(/^\/(emails\/receiving|asset)\/(resume-[0-9a-f-]+|twin-[0-9a-f-]+)(?:\/(attachments|1|2|3))?$/)||[]
  if(!id)throw Error('Unrecognized synthetic mail')
  if(kind==='asset'){
   if(options.headers?.Authorization||options.redirect!=='error'||!['1','2'].includes(action))throw Error('Disallowed asset request')
   if(id.startsWith('resume-')&&action==='2'&&!interrupted.has(id)){
    interrupted.add(id)
    return new Response(null,{status:503})
   }
   return new Response('SYNTHETIC-'+action)
  }
  if(!action)return Response.json({id,text:'SYNTHETIC-MAIL\n納期を確認してください。'})
  if(action==='attachments')return Response.json({data:[3,2,1].map(n=>({id:'slot-'+n,
   filename:'資料'+n+'.pdf',size:n===3?27000000:11,content_type:'application/pdf',download_url:inbox+'/asset/'+id+'/'+n}))})
  throw Error('Unexpected receipt lookup')
 }
 // In-memory, loopback-only fixture. There is no HTTP request to a model.
 if(url==='http://127.0.0.1:1/fixture/responses'&&process.env.BAO_TEST_REVIEW==='fixture'){
  const body=JSON.parse(options.body)
  const quote='预计到达 2027-02-03'
  const row={topic:'date',line:2,quote}
  if(body.store!==false||body.input.length!==1||body.input[0].content.length!==1||
    body.input[0].content[0].text!==JSON.stringify({translateToChinese:true,quotes:[row]}))
    throw Error('Unexpected review payload')
  const text=JSON.stringify({items:[{...row,ja:'到着見込み 2027-02-03',zh:quote}]})
  return Response.json({status:'completed',output:[{type:'message',content:[{type:'output_text',text}]}]})
 }
 // Deterministic public-FX contract fixture. No exception to remote-network refusal.
 if(url==='https://open.er-api.com/v6/latest/USD'){
  const midnight=Math.floor(Date.now()/86400000)*86400
  return new Response(JSON.stringify({result:'success',base_code:'USD',time_last_update_unix:midnight,time_next_update_unix:midnight+86400,rates:{USD:1,JPY:150,CNY:7.5}}),{status:200,headers:{'Content-Type':'application/json'}})
 }
 if(api==='http://127.0.0.1:56081'&&url===api+'/rest/v1/rpc/phase1_finish_talk_mail'&&
    options.method==='POST'&&finishOnce.size){
  const args=JSON.parse(options.body)
  if(args.p_state==='accepted'&&finishOnce.delete(args.p_request)){
   const saved=await original(input,{...options,redirect:'error'})
   if(!saved.ok)return saved
   const result=await saved.json()
   if(result?.state!=='accepted'||!result.messageId)throw Error('Missing synthetic commit')
   console.warn('Synthetic talk database acknowledgement withheld after commit')
   return Response.json({message:'Synthetic gateway failure'},{status:503})
  }
 }
 if(url==='https://api.resend.com/emails'){
  const body=JSON.parse(options.body)
  if(!Array.isArray(body.to)||!body.to.length||body.cc||body.bcc||!body.to.every(a=>/^[^@\s,;<>]+@example\.test$/.test(a)))throw Error('Synthetic recipients only')
  const captured=await original(mailpit+'/api/v1/send',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({From:{Email:'sender@example.test',Name:'Synthetic BAO'},To:body.to.map(Email=>({Email})),Subject:body.subject,Text:body.text,HTML:body.html,Tags:['baoflow-synthetic-e2e'],Attachments:(body.attachments||[]).map(a=>({Filename:a.filename,Content:a.content,ContentType:'application/pdf'}))})})
  if(!captured.ok)throw Error('Local Mailpit rejected synthetic capture')
  const result=await captured.json()
  if(api==='http://127.0.0.1:56081' && body.to.length===1 &&
    /^customer-[a-f0-9-]{36}@example\.test$/.test(body.to[0])&&body.text?.includes('紙カップの数量を金曜日までに確認いただけますか。')){
   const key=new Headers(options.headers).get('Idempotency-Key')
   if(!/^talk-[a-f0-9-]{36}-[a-f0-9-]{36}$/.test(key))throw Error('Expected synthetic talk key')
   finishOnce.add(key.slice(-36))
  }
  // Discard only a synthetic price-offer acknowledgement, after capture.
  if(api==='http://127.0.0.1:56081' && body.to.length===1 &&
    /^multi-quote-[a-f0-9-]{36}@example\.test$/.test(body.to[0]) &&
    /^price-offer\/[a-f0-9-]{36}$/.test(new Headers(options.headers).get('Idempotency-Key')||''))
    return Response.json({message:'Synthetic lost result'},{status:503})
  // Test-only acknowledgement loss, after the disposable inbox accepted
  // one uniquely addressed message. Never match a non-talk request.
  if(body.to.length===1 && /^talk-lost-[a-f0-9-]{36}@example\.test$/.test(body.to[0]) &&
    new Headers(options.headers).get('Idempotency-Key')?.startsWith('talk-'))throw Error('Synthetic talk acknowledgement lost')
  return new Response(JSON.stringify({id:result.ID}),{status:200,headers:{'Content-Type':'application/json'}})
 }
 if(![api,mailpit,'http://127.0.0.1:3200','http://localhost:3200'].includes(new URL(url).origin))throw Error('Local test refuses remote network request')
 return original(input,{...options,redirect:'error'})
}

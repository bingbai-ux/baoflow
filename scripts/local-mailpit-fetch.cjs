// Test-process preload only. Never configured in production or committed as a sender fallback.
const original=globalThis.fetch
const { url: api, mailpit } = require('./local-supabase-target.cjs').checkedTarget(process.env)
globalThis.fetch=async(input,options={})=>{
 const url=typeof input==='string'?input:input instanceof URL?input.href:input.url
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
 if(url==='https://api.resend.com/emails'){
  const body=JSON.parse(options.body)
  if(!Array.isArray(body.to)||!body.to.length||body.cc||body.bcc||!body.to.every(a=>/^[^@\s,;<>]+@example\.test$/.test(a)))throw Error('Synthetic recipients only')
  const captured=await original(mailpit+'/api/v1/send',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({From:{Email:'sender@example.test',Name:'Synthetic BAO'},To:body.to.map(Email=>({Email})),Subject:body.subject,Text:body.text,HTML:body.html,Tags:['baoflow-synthetic-e2e'],Attachments:(body.attachments||[]).map(a=>({Filename:a.filename,Content:a.content,ContentType:'application/pdf'}))})})
  if(!captured.ok)throw Error('Local Mailpit rejected synthetic capture')
  const result=await captured.json()
  return new Response(JSON.stringify({id:result.ID}),{status:200,headers:{'Content-Type':'application/json'}})
 }
 if(![api,mailpit,'http://127.0.0.1:3200','http://localhost:3200'].includes(new URL(url).origin))throw Error('Local test refuses remote network request')
 return original(input,{...options,redirect:'error'})
}

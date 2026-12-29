import assert from 'node:assert/strict'
const id='00000000-0000-4000-8000-000000000001'
const base='http://127.0.0.1:3000'
const buildCookie=role=>'sb-127-auth-token=base64-'+Buffer.from(JSON.stringify({access_token:'local-'+role,refresh_token:'mock',expires_at:2e9,user:{id}})).toString('base64url')
let checked=0
for(const role of ['', 'client','factory','logistics','sales']){
 for(const path of ['/','/clients','/deals','/deals/'+id,'/deals/'+id+'/quote-builder','/settings/product-master','/master?tab=factories','/docs','/inventory','/analytics','/archive','/settings']){
  const r=await fetch(base+path,{headers:{cookie:role?buildCookie(role):''},redirect:'manual'})
  const data=await r.text()
  if(role==='sales'){
   assert.equal(r.status,200,path)
   assert.ok(data.includes('main-content')&&!data.includes('$RX('),path)
  }else{
   assert.equal(r.status,307,role+path)
   assert.equal(new URL(r.headers.get('location')).pathname,({'':'/login',client:'/portal',factory:'/factory',logistics:'/logistics'})[role])
   assert.doesNotMatch(data,/検証会社|検証案件/)
  }
  checked++
 }
}
console.log('role / page cases passed:',checked)

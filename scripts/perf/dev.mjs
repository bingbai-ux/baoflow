import assert from 'node:assert/strict'
const url='http://127.0.0.1:3000/clients'
const token=Buffer.from(JSON.stringify({access_token:'local-sales',refresh_token:'mock',expires_at:2e9,user:{id:'00000000-0000-4000-8000-000000000001'}})).toString('base64url')
const r=await fetch(url,{redirect:'manual',headers:{cookie:'sb-127-auth-token=base64-'+token}})
assert.equal(r.status,200)
const body=await r.text()
assert.match(body,/検証会社400/)
assert.doesNotMatch(body,/合成住所/)
console.log('clients HTTP 200, all records available, addresses omitted')

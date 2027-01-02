// Private transport for the isolated stock run. No browser or server can
// name a database, choose a permission, supply an inventory count or price,
// or persist a second copy. The existing trial issuer owns every edition.
import {once} from 'node:events'
import {chmodSync,lstatSync} from 'node:fs'
import {createConnection,createServer} from 'node:net'
import {createInterface} from 'node:readline'
import {isDeepStrictEqual as same} from 'node:util'
import {issuerPath} from './hq-portal-issuer.mjs'

function check(ok){
  if(!ok)throw Error('Expected the isolated stock publication')
}
const path=()=>issuerPath().replace('bao-check-','bao-usage-')
function wire(socket){
  const messages=createInterface({input:socket})[Symbol.asyncIterator]()
  socket.on('error',()=>socket.destroy())
  socket.setTimeout(15000,()=>socket.destroy())
  return {
    send:value=>socket.write(JSON.stringify(value)+'\n'),
    async next(){
      const {done,value}=await messages.next()
      check(!done&&value.length<64000)
      return JSON.parse(value)
    },
  }
}

// Catalog-only exercise. The data owner never offers a declaration
// transaction, contact, grant or consent. One read per explicit open.
export async function trialCatalog(scope,itemId){
  const file=path(),stat=lstatSync(file)
  check(stat.isSocket()&&stat.uid===process.getuid?.()&&(stat.mode&0o077)===0)
  const socket=createConnection(file),{send,next}=wire(socket)
  try{
    send({scope,itemId,trial:true})
    const offer=await next()
    check(offer.price===null)
    return {scope,itemId,offer,invalidated:new AbortController().signal}
  }finally{socket.destroy()}
}

// The ordinary #18 portal action has already authenticated this buyer and
// item. This one-use source supplies only its resolver and issuer.
export async function usagePublication(scope,itemId){
  const file=path(),stat=lstatSync(file)
  check(stat.isSocket()&&stat.uid===process.getuid?.()&&(stat.mode&0o077)===0)
  const socket=createConnection(file),{send,next}=wire(socket)
  const retired=new AbortController(),invalidated=retired.signal
  let finished=false
  socket.once('close',()=>{if(!finished)retired.abort()})
  return {
    async resolve(owner,item){
      try{
        check(item===itemId&&same(scope,owner))
        send({scope,itemId})
        return {scope,itemId,offer:await next(),invalidated}
      }catch{socket.destroy();return null}
    },
    declarations:{async transact(key,run,validate){
      try{
        send({key})
        const {owner,master,permission,record}=await next()
        let visible=record
        await run({owner,master,invalidated,nowMs:Date.now,
          async permission(k){check(same(key,k));return {record:permission,invalidated}},
          async declaration(k){check(same(key,k));return {record:visible,invalidated}},
          async save(expected,change){
            check(visible===record)
            send({step:'save',expected,change})
            visible=await next()
            return true
          }})
        validate()
        send({step:'finish'})
        check(await next()==='confirmed')
        finished=true
      }finally{socket.destroy()}
    }},
  }
}

// Occupy the same in-memory transaction used by both independent consumers
// until #18 rechecks the login and validates its staged edition.
export async function withUsagePublication({scope,itemId,resolve,declarations},inspect){
  const file=path(),sockets=new Set(),pending=new Set()
  let lost=false,failed=false,lookups=0
  async function serve(socket){
    const {send,next}=wire(socket)
    check(same(await next(),declarations?{scope,itemId}:{scope,itemId,trial:true}))
    const stock=await resolve(scope,itemId)
    check(stock&&!stock.invalidated.aborted&&stock.offer.price===null)
    send(stock.offer)
    if(!declarations){lookups++;return}
    const {key}=await next()
    let saved=false,active
    await declarations.transact(key,async tx=>{
      const grant=await tx.permission(key),original=await tx.declaration(key)
      active=()=>!socket.destroyed&&!stock.invalidated.aborted&&!tx.invalidated.aborted&&
        !grant.invalidated.aborted&&!original.invalidated.aborted
      check(active())
      send({owner:tx.owner,master:tx.master,permission:grant.record,record:original.record})
      let command=await next()
      if(command.step==='save'){
        check(active()&&await tx.save(command.expected,command.change))
        const staged=await tx.declaration(key)
        check(!staged.invalidated.aborted)
        send(staged.record)
        saved=true
        command=await next()
      }
      check(same(command,{step:'finish'}))
    },()=>check(active()))
    if(saved&&!lost)lost=true
    else send('confirmed')
  }
  const server=createServer(socket=>{
    sockets.add(socket)
    socket.once('close',()=>sockets.delete(socket))
    const task=serve(socket).catch(()=>{failed=true}).finally(()=>socket.end())
    pending.add(task)
    task.then(()=>pending.delete(task))
  })
  server.listen(file)
  await once(server,'listening')
  try{
    chmodSync(file,0o600)
    await inspect()
  }finally{
    for(const socket of sockets)socket.destroy()
    await new Promise(done=>server.close(done))
    await Promise.all(pending)
  }
  check(!failed&&(declarations?lost:lookups===2))
}

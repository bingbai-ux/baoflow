// Optional #15 comparison. Installed only by the isolated paper cup patch.
// Keep identities, URLs, headers, payloads and raw errors out of the output.
import type {Page,Request} from '@playwright/test'
import {checkedTarget} from '../scripts/local-supabase-target.cjs'

type Mark={
  no:number;visit:number;start:number;first?:number;status?:number
  finished?:number;failed?:number;nextVisit?:number;narrow:boolean
}
const budgetMs=2000
const now=()=>performance.now()
const ms=(start:number)=>Math.round(now()-start)

export function observeCupActions(page:Page,switchUser:(name:string)=>Promise<void>,wait:boolean){
  const env=process.env
  if(env.BAO_TEST_STACK!=='isolated'||env.BAO_TEST_TIMING!=='1'||env.BAO_TEST_BUILT!=='1'||
    env.BAO_TEST_REVIEW!=='fixture'||!/^bao-check-[a-f0-9]{12}$/.test(env.BAO_TEST_PROJECT??'')||
    checkedTarget(env).url!=='http://127.0.0.1:56081'||env.NEXT_PUBLIC_APP_URL!=='http://127.0.0.1:3200')
    throw Error('Dedicated local timing comparison required')
  const marks=new Map<Request,Mark>()
  let visit=0,switches=0
  const targets:number[][]=[]
  const opened=()=>[...marks.values()].filter(m=>m.finished===undefined&&m.failed===undefined)
  page.on('request',request=>{
    if(request.method()!=='POST'||!request.headers()['next-action']||
        new URL(request.url()).origin!==env.NEXT_PUBLIC_APP_URL)return
    marks.set(request,{no:marks.size+1,visit,start:now(),narrow:(page.viewportSize()?.width??0)<768})
  })
  page.on('framenavigated',frame=>{
    if(frame!==page.mainFrame())return
    visit++
    for(const m of opened())m.nextVisit??=ms(m.start)
  })
  page.on('response',response=>{
    const m=marks.get(response.request())
    if(m){m.first=ms(m.start);m.status=response.status()}
  })
  page.on('requestfinished',r=>{const m=marks.get(r);if(m)m.finished=ms(m.start)})
  page.on('requestfailed',r=>{const m=marks.get(r);if(m)m.failed=ms(m.start)})

  // Re-read the open set every time. A follow-up may start while the first
  // request is finishing. Never drop it just because it was not in the first set.
  const drain=async()=>{
    const until=now()+budgetMs
    while(opened().length&&now()<until)
      await new Promise(resolve=>setTimeout(resolve,Math.max(1,Math.min(10,until-now()))))
  }
  const role=async(name:string)=>{
    switches++
    const active=opened().filter(m=>m.nextVisit===undefined),start=now(),issued=marks.size,from=visit
    if(active.length){
      if(wait)await drain()
      const joined=[...marks.values()].slice(issued)
      targets.push([switches,...active.map(m=>m.no),...joined.map(m=>m.no)])
      console.log('CUP_EDGE',JSON.stringify({wait,switches,from,visit,issued,requests:marks.size,elapsed:ms(start),
        outcomes:[...active,...joined].map(m=>({no:m.no,visit:m.visit,first:m.first??null,
          finished:m.finished??null,failed:m.failed??null,status:m.status??null}))}))
    }
    if(wait&&(opened().length||now()-start>budgetMs))throw Error('Unresolved or late synthetic switch')
    await switchUser(name)
  }
  const report=(phase:'assertions'|'deadline'|'close')=>{
    const ok:number[]=[],failed:number[]=[],unknown:number[]=[],invalid:number[]=[]
    for(const m of marks.values()){
      if(m.failed!==undefined&&m.finished!==undefined)invalid.push(m.no)
      else if(m.failed!==undefined)failed.push(m.no)
      else if(m.finished===undefined)unknown.push(m.no)
      else if(m.status!==200||m.first===undefined)invalid.push(m.no)
      else ok.push(m.no)
    }
    const crosses=[...marks.values()].filter(m=>m.nextVisit!==undefined).map(m=>m.no)
    console.log('CUP_CHECK',JSON.stringify({phase,wait,visits:visit,switches,requests:marks.size,
      ok,failed,unknown,invalid,targets,crosses}))
  }
  page.on('close',()=>report('close'))
  const finish=async()=>{
    if(!marks.size||page.isClosed())throw Error('No timed work on the active page')
    report('assertions')
    await drain()
    report('deadline')
    for(const m of marks.values())if(m.nextVisit!==undefined)
      console.log('CUP_OVERLAP',JSON.stringify({no:m.no,visit:m.visit,narrow:m.narrow,nextVisit:m.nextVisit,
        first:m.first??null,finished:m.finished??null,failed:m.failed??null}))
  }
  return {role,finish}
}

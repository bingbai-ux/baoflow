import {test,type Page,type TestInfo} from '@playwright/test'
import {deskOrigin} from './hq-five-login'

// Keep just the counts when a tab closes. Each test (including a retry)
// starts a separate journey, even when Playwright reuses the worker.
type Counts={actions:number;edits:number}
type Journey={tabs:number;total:Counts;outside:Counts;inboxTabs:number;inboxActions:number;open:number;reported:boolean}
type Tab={journey:Journey;origin:string;inbox:boolean;task?:Counts}
const journeys=new WeakMap<TestInfo,Journey>()
const tabs=new WeakMap<Page,Tab>()
const empty=():Counts=>({actions:0,edits:0})
export const observeDesk=(page:Page)=>observe(page,false)
export const observeInbox=(page:Page)=>observe(page,true)

async function observe(page:Page,inbox:boolean){
  if(process.env.BAO_TEST_STACK!=='isolated'||process.env.NEXT_PUBLIC_APP_URL!=='http://127.0.0.1:3200'||
    !/^bao-check-[a-f0-9]{12}$/.test(process.env.BAO_TEST_PROJECT||''))throw Error('Isolated desk required')
  const run=test.info(),origin=inbox?'http://localhost:56084':deskOrigin(page)
  const blank=page.url()==='about:blank'
  if(blank?inbox:new URL(page.url()).origin!==origin)throw Error('Unexpected measurement origin')
  const journey=journeys.get(run)??{tabs:0,total:empty(),outside:empty(),inboxTabs:0,inboxActions:0,open:0,reported:false}
  if(journey.reported)throw Error('Journey already reported')
  journeys.set(run,journey)
  const prior=tabs.get(page)
  if(prior){
    if(prior.journey!==journey||prior.inbox!==inbox||prior.task)throw Error('Unexpected measurement scope')
    if(prior.origin===origin)return
    // deskOrigin changes only for the verified contract return. Keep the
    // binding and tab count, but install the listener on its new document.
    if(inbox||blank||prior.origin!=='http://127.0.0.1:3200'||origin!=='http://localhost:3200')
      throw Error('Unexpected measurement transition')
    prior.origin=origin
  }else{
    const tab:Tab={journey,origin,inbox}
    await page.exposeBinding('__baoMeasure',({frame},kind:unknown)=>{
      if(frame!==page.mainFrame()||journey.reported||new URL(frame.url()).origin!==tab.origin)return
      if(kind!=='actions'&&kind!=='edits')return
      if(inbox){
        if(kind==='actions')journey.inboxActions++
        return
      }
      journey.total[kind]++
      const count=tab.task??journey.outside
      count[kind]++
    })
    tabs.set(page,tab)
    if(inbox)journey.inboxTabs++
    else journey.tabs++
  }
  const listen=({origin:expected,inbox}:{origin:string;inbox:boolean})=>{
    if(window!==window.top||location.origin!==expected)return
    // Sign-in and the assigned queue can share a document (router.push).
    // Ignore login interactions at event time, not at document creation.
    function emit(kind:keyof Counts){
      if(location.pathname.endsWith('/login'))return
      return (window as unknown as {__baoMeasure:(kind:keyof Counts)=>Promise<void>}).__baoMeasure(kind)
    }
    document.addEventListener('click',event=>{
      if(event.isTrusted&&event.target instanceof Element&&event.target.closest(
        'button,a[href],summary,input[type="checkbox"],input[type="radio"],[role="button"]'))void emit('actions')
    },true)
    if(inbox)return
    document.addEventListener('change',event=>{
      if(event.isTrusted&&event.target instanceof Element&&event.target.matches(
        'textarea,select,input:not([type="checkbox"],[type="radio"],[type="password"],[type="hidden"])'))void emit('edits')
    },true)
  }
  await page.addInitScript(listen,{origin,inbox})
  // A new tab opened from the local mailbox has already loaded its first document.
  if(!blank)await page.evaluate(listen,{origin,inbox})
}

function desk(page:Page){
  const tab=tabs.get(page)
  if(!tab||tab.inbox||tab.journey!==journeys.get(test.info())||tab.journey.reported||
    tab.origin!==deskOrigin(page))throw Error('Unobserved desk')
  return tab
}

export function measureTask(page:Page,name:string){
  const tab=desk(page)
  if(tab.task||!/^[-a-z0-9_]+$/.test(name))throw Error('Invalid desk sample')
  const count=empty()
  tab.task=count
  tab.journey.open++
  return async()=>{
    await page.evaluate(()=>Promise.resolve())
    if(tab.task!==count||!count.actions)throw Error('Incomplete desk sample '+name)
    delete tab.task
    tab.journey.open--
    console.log('PASS HQ task',name,(page.viewportSize()?.width??0)<768?'phone':'wide',
      'actions',count.actions,'edits',count.edits)
  }
}

export async function reportJourney(page:Page){
  await page.evaluate(()=>Promise.resolve())
  const {journey}=desk(page)
  if(journey.open!==0)throw Error('Unfinished desk sample')
  journey.reported=true
  console.log('PASS HQ journey','tabs',journey.tabs,'actions',journey.total.actions,'edits',journey.total.edits,
    'outside-actions',journey.outside.actions,'outside-edits',journey.outside.edits,
    'inbox-tabs',journey.inboxTabs,'inbox-actions',journey.inboxActions)
}

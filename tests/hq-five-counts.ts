import type {Page} from '@playwright/test'
import {deskOrigin} from './hq-five-login'

// Fixed, task-level counters only. Ignore login, test setup, field contents,
// route parameters, page text and checks made by the runner itself.
type Counts={actions:number;edits:number}
const active=new WeakMap<Page,Counts>()
const observed=new WeakSet<Page>()
export async function observeDesk(page:Page){
  if(observed.has(page))return
  if(process.env.BAO_TEST_STACK!=='isolated'||process.env.NEXT_PUBLIC_APP_URL!=='http://127.0.0.1:3200'||
    !/^bao-check-[a-f0-9]{12}$/.test(process.env.BAO_TEST_PROJECT||''))throw Error('Isolated desk required')
  await page.exposeBinding('__baoMeasure',({frame},kind:unknown)=>{
    const count=active.get(page)
    if(!count||frame!==page.mainFrame())return
    if(kind==='actions'||kind==='edits')count[kind]++
  })
  const origin=deskOrigin(page)
  const listen=(expected:string)=>{
    if(location.origin!==expected)return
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
    document.addEventListener('change',event=>{
      if(event.isTrusted&&event.target instanceof Element&&event.target.matches(
        'textarea,select,input:not([type="checkbox"],[type="radio"],[type="password"],[type="hidden"])'))void emit('edits')
    },true)
  }
  await page.addInitScript(listen,origin)
  // A new tab opened from the local mailbox has already loaded its first document.
  if(new URL(page.url()).origin===origin)await page.evaluate(listen,origin)
  observed.add(page)
}

export function measureTask(page:Page,name:string){
  if(!observed.has(page)||active.has(page)||!/^[-a-z0-9_]+$/.test(name))throw Error('Invalid desk sample')
  const count={actions:0,edits:0}
  active.set(page,count)
  return async()=>{
    await page.evaluate(()=>Promise.resolve())
    if(active.get(page)!==count||!count.actions)throw Error('Incomplete desk sample '+name)
    active.delete(page)
    console.log('PASS HQ task',name,(page.viewportSize()?.width??0)<768?'phone':'wide',
      'actions',count.actions,'edits',count.edits)
  }
}

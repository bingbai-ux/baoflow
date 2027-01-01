// Only the disposable paper-cup journey has a fresh sales user and company.
// Correlate the pending number with the authenticated records, never with a request body.
import {checkedTarget} from '../scripts/local-supabase-target.cjs'

const app='http://127.0.0.1:3200', leads=app+'/leads'
const uuid=value=>typeof value==='string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value)
function verify(ok){
  if(!ok)throw Error('HQ sales receipt mismatch')
}

export async function openWithLostReply({page,staff,company},run){
  let phase='isolation'
  try{
    verify(process.env.BAO_TEST_STACK==='isolated' && process.env.BAO_TEST_BUILT==='1' &&
      process.env.BAO_TEST_REVIEW==='fixture' && /^bao-check-[a-f0-9]{12}$/.test(process.env.BAO_TEST_PROJECT) &&
      process.env.NEXT_PUBLIC_APP_URL===app && checkedTarget(process.env).url==='http://127.0.0.1:56081' &&
      staff.supabaseUrl==='http://127.0.0.1:56081' && page.url()==='about:blank' && uuid(company))
    const user=async()=>{
      const {data,error}=await staff.auth.getUser()
      verify(!error && uuid(data?.user?.id))
      return data.user.id
    }
    const actor=await user()
    const key='baoflow-request:v1:'+actor+':lead:new:open:'
    const pending=()=>page.evaluate(k=>{
      const raw=sessionStorage.getItem(k)
      return raw===null ? null : JSON.parse(raw).id
    },key)
    let receipt,leadId,searchAction,saveAction,recovery
    const records=async n=>{
      const [events,originals]=await Promise.all([
        staff.from('sales_lead_events').select('request_id,lead_id,actor_id,owner_id,version,deal_id',{count:'exact'})
          .eq('actor_id',actor).eq('action','open'),
        staff.from('sales_leads').select('id,client_id,created_by,owner_id',{count:'exact'}).eq('client_id',company),
      ])
      for(const rows of [events,originals])verify(!rows.error && rows.count===n && rows.data?.length===n)
      if(n===0)return
      const event=events.data[0], lead=originals.data[0]
      verify(event.actor_id===actor && event.owner_id===actor && event.version===1 && event.deal_id===null &&
        event.request_id===receipt && uuid(event.lead_id) && event.lead_id===lead.id &&
        lead.client_id===company && lead.created_by===actor && lead.owner_id===actor)
      return lead.id
    }
    phase='empty'
    await records(0)

    async function lookup(){
      const dialog=page.getByRole('dialog')
      await dialog.getByRole('alert').filter({hasText:'保存結果がまだ分かりません'}).waitFor({timeout:5000})
      verify(phase==='lost' && page.url()===leads && await pending()===receipt &&
        await dialog.locator('fieldset[disabled]').count()===1)
      phase='lookup'
      await dialog.getByRole('button',{name:'履歴と照合',exact:true}).click({timeout:5000})
      await page.waitForURL(url=>url.href===leads+'/'+leadId,{timeout:5000})
      verify(phase==='read' && await pending()===null)
    }
    // The company search must finish before the form can select this client.
    // The first save goes to the local server once. Only its browser reply is lost.
    // The later start/project actions use other paths and stay outside this handler.
    async function intercept(route){
      try{
        const req=route.request()
        if(req.method()!=='POST')return await route.fallback()
        const action=await req.headerValue('next-action')
        verify(action && req.url()===leads && page.url()===leads)
        if(phase==='search'){
          searchAction=action
          verify(await pending()===null)
          phase='open'
          return await route.fallback()
        }
        verify(action!==searchAction)
        if(phase==='lookup'){
          phase='read'
          verify(action!==saveAction && await pending()===receipt)
          return await route.fallback()
        }
        verify(phase==='open')
        phase='saving'
        saveAction=action
        receipt=await pending()
        verify(uuid(receipt))
        const reply=await route.fetch({maxRedirects:0,maxRetries:0})
        try{
          verify(reply.status()===200)
          leadId=await records(1)
          verify(phase==='saving' && await pending()===receipt)
        }finally{await reply.dispose()}
        phase='lost'
        await route.abort('failed')
        recovery=lookup().catch(()=>{phase='failed'})
      }catch{
        phase='failed'
        await route.abort('failed').catch(()=>{})
      }
    }
    phase='search'
    await page.route(leads,intercept)
    try{
      const result=await run()
      await recovery
      verify(phase==='read' && recovery && result?.leadId===leadId && uuid(result.dealId))
      verify(await user()===actor && await records(1)===leadId)
      const link=await staff.from('sales_lead_deals').select('deal_id,linked_by',{count:'exact'}).eq('lead_id',leadId)
      verify(!link.error && link.count===1 && link.data?.length===1 && link.data[0].linked_by===actor &&
        link.data[0].deal_id===result.dealId && phase==='read')
      return result
    }finally{
      await recovery
      await page.unroute(leads,intercept)
    }
  }catch{
    // No fixture numbers, PostgREST errors, action tokens or page contents in test output.
    throw Error('HQ sales receipt check failed at '+phase)
  }
}

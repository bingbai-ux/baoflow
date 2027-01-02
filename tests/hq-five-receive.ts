import {createRequire} from 'node:module'
import {isDeepStrictEqual as same} from 'node:util'
import {test,type Page,type BrowserContext} from '@playwright/test'
import {visitCapturedLink,type Destination} from './hq-five-inbox'
import type {SupabaseClient} from '@supabase/supabase-js'
import {checkedTarget} from '../scripts/local-supabase-target.cjs'
import type {ConfirmationSnapshot} from '../src/lib/pdf/customer-confirmation'
import {offerNumber,yen,type OfferSnapshot} from '../src/lib/process/offer-format'
import {jpDate,type InvoiceSnapshot} from '../src/lib/process/invoice-format'
import {limitDesk} from './hq-five-login'

const app='http://127.0.0.1:3200',inbox='http://127.0.0.1:56084'
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
const documents={
  request:{table:'customer_confirmations',read:'phase1_read_confirmation',status:'pending',path:'confirm',prefix:'【ご確認のお願い】'},
  offer:{table:'price_offers',read:'price_offer_by_token',status:'sent',path:'offer',prefix:'【お見積書】'},
  contract:{table:'order_agreements',read:'order_agreement_by_token',status:'sent',path:'invoice',prefix:'【ご請求書】'},
} as const
type Snapshots={request:ConfirmationSnapshot;offer:OfferSnapshot;contract:InvoiceSnapshot}
type Kind=keyof Snapshots
type Receipt<K extends Kind>={id:string;token:string;snapshot:Snapshots[K]}
type Address={Address:string}
type Header={ID:string;Subject:string;To:Address[]}
type Message=Header&{From:Address;Cc:Address[]|null;Bcc:Address[]|null;Text:string;Attachments:{PartID:string}[]}
type Issue=(verify:()=>Promise<void>)=>Promise<void>

// Read only. Refuse an incomplete listing, so an older duplicate cannot be hidden.
async function captures(address:string){
  const r=await fetch(inbox+'/api/v1/messages?limit=1000',{redirect:'error'})
  if(!r.ok)throw Error()
  const {total,messages}:{total:number;messages:Header[]}=await r.json()
  if(!Array.isArray(messages)||total!==messages.length)throw Error()
  return messages.filter(m=>m.To.some(to=>to.Address===address))
}

async function receive(address:string,prior:Header[],attachment=true){
  const all=await captures(address)
  const fresh=all.filter(m=>!prior.some(old=>old.ID===m.ID))
  if(all.length!==prior.length+1||fresh.length!==1||!fresh[0].ID)throw Error()
  const r=await fetch(inbox+'/api/v1/message/'+encodeURIComponent(fresh[0].ID),{redirect:'error'})
  if(!r.ok)throw Error()
  const m:Message=await r.json()
  if(m.ID!==fresh[0].ID||m.Subject!==fresh[0].Subject||m.From.Address!=='sender@example.test'||
    m.To.length!==1||m.To[0].Address!==address||m.Cc?.length||m.Bcc?.length||
    (attachment?m.Attachments?.length!==1||!m.Attachments[0].PartID:!!m.Attachments?.length))throw Error()
  return {id:m.ID,subject:m.Subject,text:m.Text.replace(/\r\n/g,'\n').trimEnd()}
}

// Match the full message against the frozen document. No link or document goes
// into a Playwright matcher, a request URL to the database, or error output.
async function expected(staff:SupabaseClient,s:Snapshots[Kind],link:string){
  const greeting=(s.client_name||'')+' カップ係 様\n\nお世話になっております。'
  if('invoice_number' in s)return {
    subject:'【ご請求書】'+(s.deal_name||'')+'（'+s.invoice_number+'）',
    text:greeting+s.issuer.name+' です。\nご請求書をお送りします（ご請求金額 '+yen(s.total_jpy)+'・お振込期限 '+jpDate(s.due_date)+'）。\n'+
      '添付をご確認のうえ、下のページで「この内容で発注する」を押してください（ログインは不要です）。ボタンを押した時点でご契約成立となります。\n\n'+link+'\n\n'+s.issuer.name,
  }
  if('round' in s){
    const issuer=await staff.from('issuer_companies').select('name').eq('is_default',true).is('archived_at',null).single()
    if(issuer.error||!issuer.data?.name)throw Error()
    return {
      subject:'【お見積書】'+(s.deal_name||'')+'（'+offerNumber(s)+'）',
      text:greeting+'(bao) です。\nお見積書（第'+s.round+'回）をお送りします。添付をご確認のうえ、下のページで「承認」または「変更を依頼」をお選びください（ログインは不要です）。\n\n'+link+'\n\n(bao) '+issuer.data.name,
    }
  }
  return {
    subject:'【ご確認のお願い】'+(s.deal_name||'商品内容')+'（'+(s.deal_code||'')+'）',
    text:greeting+'(bao) です。\nご依頼の商品内容をまとめました。添付の明細をご確認のうえ、問題がなければ下のページで「この内容で進める」を押してください（ログインは不要です）。\n\n'+link+
      '\n\n内容に修正がある場合は、このメールにご返信ください。\n\n(bao) / 株式会社FOOD&COMPANY',
  }
}

export function fiveReceipts(page:Page,staff:SupabaseClient,dealId:string,customerMail:string){
  async function checkDesk(){
    await limitDesk(page.context())
    const env=process.env,loader=createRequire(test.info().file)
    const adapter=loader.resolve('../../scripts/local-mailpit-fetch.cjs')
    const target=checkedTarget(env)
    if(target.mailpit!==inbox||Reflect.get(staff,'supabaseUrl')!==target.url||
      !loader.cache[adapter]?.loaded||!env.NODE_OPTIONS?.includes(adapter)||
      env.RESEND_API_BASE!=='http://127.0.0.1:1/mail-fixture'||env.RFQ_MAIL_FROM!=='Synthetic BAO <sender@example.test>'||
      !uuid.test(dealId)||page.url().split('?')[0]!==app+'/deals/'+dealId)throw Error()
    const login=await staff.auth.getUser(),actor=login.data.user
    if(login.error||!actor?.email||!actor.email.startsWith('cup-')||!actor.email.endsWith('@example.test')||
      !uuid.test(actor.email.slice(4,-13)))throw Error()
    const [owner,deal,state]=await Promise.all([
      staff.from('profiles').select('role').eq('id',actor.id).single(),
      staff.from('deals').select('client_id').eq('id',dealId).eq('sales_user_id',actor.id).is('archived_at',null).single(),
      staff.rpc('phase1_confirmation_state',{p_deal_id:dealId}),
    ])
    if(owner.error||owner.data?.role!=='sales'||deal.error||!uuid.test(deal.data?.client_id)||
      customerMail!=='cup-'+deal.data.client_id+'@example.test'||state.error||
      state.data?.recipientEmail!==customerMail||state.data.recipientName!=='カップ係'||!state.data.revision)throw Error()
    return {actor:actor.id,address:actor.email,revision:state.data.revision,items:state.data.items}
  }

  type Handoff={
    kind:Kind
    receipt:Receipt<Kind>
    original:{id:string;subject:string;text:string}
    issuer:string
    revision:string
    before?:Header[]
  }
  const issued=new Map<Destination,Handoff>()

  async function openBuyer(context:BrowserContext,path:Destination,token:string){
    const handoff=issued.get(path)
    try{
      if(!handoff||handoff.before||handoff.receipt.token!==token||context===page.context())throw Error()
      const scope=await checkDesk()
      if(scope.address!==handoff.issuer||scope.revision!==handoff.revision)throw Error()
      handoff.before=await captures(scope.address)
    }catch{
      throw Error('顧客の受信前に、担当と発行版を照合できません')
    }
    return visitCapturedLink(context,handoff.original,app+'/external/'+path+'/'+token,path,false)
  }

  async function afterReply(path:Destination){
    const handoff=issued.get(path)
    let stage='営業の宛先と顧客回答'
    try{
      if(!handoff?.before)throw Error()
      const scope=await checkDesk()
      const {kind,issuer,receipt}=handoff
      if(scope.address!==issuer||scope.revision!==handoff.revision)throw Error()
      const fields={confirm:'status,created_by,snapshot,via:confirmed_via',
        offer:'status,created_by,snapshot,via:decided_via',invoice:'status,created_by,snapshot,via:agreed_via'} as const
      const original=await staff.from(documents[kind].table).select(fields[path])
        .eq('deal_id',dealId).eq('id',receipt.id).eq('send_status','accepted').single()
      const answer={confirm:'confirmed',offer:'approved',invoice:'agreed'}[path]
      if(original.error||original.data?.created_by!==scope.actor||original.data.status!==answer||original.data.via!=='link'||
         !same(original.data.snapshot,receipt.snapshot))throw Error()
      stage='営業宛の新着1通'
      const m=await receive(issuer,handoff.before,false)
      const s=receipt.snapshot
      if(!s.client_name||!s.deal_name)throw Error()
      const {client_name:company,deal_name:deal}=s
      const detail='invoice_number' in s?{
        subject:'[bao] 契約成立　'+company+'（'+deal+'）',
        text:company+' が「'+deal+'」の請求書を承認し、契約が成立しました。入稿に進めます。\n請求書番号　'+s.invoice_number+'\nご請求金額（税込）　'+yen(s.total_jpy),
        step:9,
      }:'round' in s?{
        subject:'[bao] '+company+' がお見積を承認しました（'+deal+'）',
        text:company+' が「'+deal+'」の第'+s.round+'回お見積を承認しました。',step:6,
      }:{
        subject:'[bao] '+company+' が商品内容を確認しました（'+deal+'）',
        text:company+' が「'+deal+'」の商品内容を確認しました。\n工場へ見積を依頼できます。',step:3,
      }
      stage='通知内容と担当の案件'
      const target=app+'/deals/'+dealId+'?step='+detail.step
      if(m.subject!==detail.subject||m.text!==detail.text+'\n案件を開く\n'+target)throw Error()
      issued.delete(path)
      const returned=await visitCapturedLink(page.context(),m,target,path,true)
      const size=page.viewportSize()
      if(!size)throw Error()
      await returned.next.setViewportSize(size)
      console.log('PASS HQ original reply /',path,answer,'by link, same author and version')
      return returned
    }catch{
      throw Error('回答通知を保留 '+path+' / '+stage)
    }
  }

  // The earlier stale, unsent invitation stays in the test. Only this issue's
  // accepted record and the normal public read of the received link count.
  async function run<K extends Kind>(kind:K,issue:(read:()=>Promise<Receipt<K>>)=>Promise<unknown>){
    const doc=documents[kind]
    const before=await (async()=>{
      try{
        const scope=await checkDesk()
        const prior=await captures(customerMail)
        const existing=await staff.from(doc.table).select('id').eq('deal_id',dealId).eq('send_status','accepted')
        if(existing.error||existing.data.length||prior.some(m=>m.Subject.startsWith(doc.prefix)))throw Error()
        return {scope,prior}
      }catch{throw Error('合成書類の発行前に、専用受信箱・担当・宛先・発行履歴を確認できません')}
    })()
    let receipt:Receipt<K>|undefined,started=false
    await issue(async()=>{
      if(started)throw Error('合成書類の受取確認は一度に限ります')
      started=true
      try{
        if(!same(before.scope,await checkDesk()))throw Error()
        const message=await receive(customerMail,before.prior)
        const links=message.text.match(/https?:\/\/\S+/g)
        const prefix=app+'/external/'+doc.path+'/'
        if(links?.length!==1||!links[0].startsWith(prefix))throw Error()
        const token=links[0].slice(prefix.length)
        if(!/^[0-9a-f]{64}$/.test(token))throw Error()
        const [original,publicRead]=await Promise.all([
          staff.from(doc.table).select('id,status,created_by,contact_name,contact_email,sent_at,snapshot')
            .eq('deal_id',dealId).eq('send_status','accepted').single(),
          staff.rpc(doc.read,{p_token:token}),
        ])
        const row=original.data,view=publicRead.data
        if(original.error||!row||!uuid.test(row.id)||row.status!==doc.status||row.created_by!==before.scope.actor||
          row.contact_name!=='カップ係'||row.contact_email!==customerMail||!row.sent_at||
          row.snapshot?.revision!==before.scope.revision||publicRead.error||view?.found!==true||
          view.status!==doc.status||!same(view.snapshot,row.snapshot)||!message.subject.startsWith(doc.prefix)||
          (kind==='request'&&!same(row.snapshot.items,before.scope.items))||
          !same({subject:message.subject,text:message.text},await expected(staff,row.snapshot,links[0])))throw Error()
        receipt={id:row.id,token,snapshot:row.snapshot}
        if(issued.has(doc.path))throw Error()
        issued.set(doc.path,{kind,receipt,original:message,issuer:before.scope.address,revision:before.scope.revision})
        return receipt
      }catch{throw Error('合成受信と発行原本が一致しません。再発行せずに確認してください')}
    })
    if(!receipt)throw Error('合成書類の受取確認がありません')
    return receipt
  }

  return {
    openBuyer,afterReply,
    request:(issue:(receive:()=>Promise<{token:string}>)=>Promise<{token:string}>)=>run('request',issue),
    offer:(issue:Issue)=>run('offer',read=>issue(async()=>{await read()})),
    contract:(issue:Issue)=>run('contract',read=>issue(async()=>{await read()})),
  }
}

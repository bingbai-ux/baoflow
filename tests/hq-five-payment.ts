import {randomUUID} from 'node:crypto'
import {isDeepStrictEqual as same} from 'node:util'
import {expect,type Page} from '@playwright/test'
import type {SupabaseClient} from '@supabase/supabase-js'
import {checkedTarget} from '../scripts/local-supabase-target.cjs'
import {measureTask} from './hq-five-counts'

import {continuedCustomer,deskOrigin} from './hq-five-login'
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
const yen=(value:number)=>'¥'+value.toLocaleString('ja-JP')
type Report={id:string;amount_jpy:string;paid_on:string;reference:string;status:string}
type Invoice={
  packet_id:string;current_price:boolean;confirmed_jpy:string;paid_in_full:boolean;reports:Report[]
  snapshot:{type:string;number:string;customer_name:string;total:string;agreement_id:string;revision:string
    payment_conditions:{mode:string;upfront_jpy:string;balance_due:string}}
}
type Receipt={id:string;report_id:string;packet_id:string;amount_jpy:number;received_on:string;confirmed_by:string}

// The paper-cup fixture retains its own customer context and staff receipt
// readers. Neither callback writes, selects a different invoice or calls a bank.
export function paymentFlow(page:Page,role:(name:string)=>Promise<void>,dealId:string,packetId:string,
  read:()=>Promise<Invoice>,receipt:(reportId:string)=>Promise<Receipt|null>,staff:SupabaseClient){
  const origin=deskOrigin(page)
  const list='/portal/documents',detail=list+'/'+packetId,settlement='/deals/'+dealId+'/settlement'
  const title='コーヒースタンド 紙カップ'
  let stage='',agreement='',prior='',pending:Report|undefined
  let upfront:{context:Invoice;row:Receipt}|undefined
  function local(){
    const env=process.env
    if(checkedTarget(env).url!=='http://127.0.0.1:56081'||env.BAO_TEST_STACK!=='isolated'||
      env.BAO_TEST_BUILT!=='1'||env.BAO_TEST_REVIEW!=='fixture'||env.NEXT_PUBLIC_APP_URL!=='http://127.0.0.1:3200'||
      !/^bao-check-[a-f0-9]{12}$/.test(env.BAO_TEST_PROJECT||'')||!env.NODE_OPTIONS?.includes('local-mailpit-fetch.cjs')||
      (staff as unknown as {supabaseUrl:string}).supabaseUrl.replace(/\/$/,'')!=='http://127.0.0.1:56081'||
      new URL(page.url()).origin!==origin||![dealId,packetId].every(id=>uuid.test(id)))throw Error()
  }
  async function invoice(net:number){
    local()
    const context=await read(),s=context.snapshot,terms=s.payment_conditions
    if(context.packet_id!==packetId||context.current_price!==true||s.type!=='invoice'||s.total!=='2787'||
      !/^合成カフェ [a-f0-9]{6}$/.test(s.customer_name)||!uuid.test(s.agreement_id)||!s.number||
      (agreement&&s.agreement_id!==agreement)||terms.mode!=='half_prepaid'||terms.upfront_jpy!=='1394'||
      terms.balance_due!=='after_delivery'||context.confirmed_jpy!==String(net)||context.paid_in_full!==(net===2787)||
      !Array.isArray(context.reports))throw Error()
    agreement=s.agreement_id
    if(prior&&!context.reports.some(r=>r.id===prior&&r.status==='confirmed'&&r.amount_jpy==='1394'))throw Error()
    return context
  }

  async function report(...args:[amount:1394|1393]|[amount:1394,buyer:Page]){
    try{
      stage='合成請求と申告前の未収額'
      local()
      const [amount]=args,balance=amount===1393,net=balance?1394:0
      const separate=args.length===2
      if(separate&&amount!==1394)throw Error()
      const target=separate?args[1]:page,targetOrigin=deskOrigin(target)
      const customer=separate?continuedCustomer(page,target):undefined
      if(pending||balance!==!!prior||!balance&&amount!==1394)throw Error()
      if(balance)await role('client')
      await expect(target).toHaveURL(targetOrigin+(balance?'/portal':list))
      const before=await invoice(net)
      if(before.reports.length!==Number(balance)||separate&&customer!==before.snapshot.customer_name)throw Error()
      const finish=measureTask(target,balance?'client-report-balance':'client-report-upfront')
      // Only the fully delivered fixture returns to the customer home.
      // The first payment already starts on the approved document list.
      if(balance){
        stage='顧客ホームから納品済みの請求へ'
        const documents=target.getByRole('navigation',{name:'作業メニュー',exact:true})
          .getByRole('link',{name:/^見積・請求(?: \(\d+\))?$/})
        await expect(documents).toHaveAttribute('href',list)
        await documents.click()
        await expect(target).toHaveURL(targetOrigin+list)
      }
      const card=target.locator('article').filter({has:target.locator(`a[href="${detail}"]`)})
      await expect(card.getByRole('heading',{name:title,exact:true})).toBeVisible()
      await expect(card).toContainText('請求書 · '+before.snapshot.number)
      const claim=card.getByRole('link',{name:/請求と申告履歴を確認/})
      await expect(claim).toHaveAttribute('href',detail)
      await claim.click()
      await expect(target).toHaveURL(targetOrigin+detail)
      await expect(target.getByText(`差引着金確認済み ${yen(net)} / ご請求 ¥2,787 · 未収 ${yen(2787-net)}`,{exact:true})).toBeVisible()
      stage='顧客の申告'
      const paid=new Date().toISOString().slice(0,10),reference='TEST-'+randomUUID()
      await target.getByLabel('振込金額（円）',{exact:true}).fill(String(amount))
      await target.getByLabel('振込日',{exact:true}).fill(paid)
      await target.getByLabel('振込名義・確認用情報',{exact:true}).fill(reference)
      local()
      if(target.url()!==targetOrigin+detail||separate&&continuedCustomer(page,target)!==customer)throw Error()
      await target.getByRole('button',{name:'入金を申告する',exact:true}).click()
      stage='申告番号と確認待ちの照合'
      await expect(target.getByText(`${paid} · ${yen(amount)} · BAO確認待ち`,{exact:true})).toBeVisible({timeout:20000})
      const saved=await invoice(net)
      const row=saved.reports.find(r=>r.reference===reference)
      if(!row||!uuid.test(row.id)||row.status!=='pending'||row.paid_on!==paid||row.amount_jpy!==String(amount)||
        saved.reports.length!==before.reports.length+1)throw Error()
      pending=row
      await finish()
      // The original journey reloads the pending list and reopens this packet.
      if(!balance){
        await target.getByRole('link',{name:'自社の帳票一覧へ戻る',exact:true}).click()
        await expect(target).toHaveURL(targetOrigin+list)
      }
      if(separate&&continuedCustomer(page,target)!==customer)throw Error()
      return {report_id:row.id}
    }catch{throw Error('合成入金申告を確認できません。'+stage)}
  }

  async function confirm(reportId:string){
    try{
      stage='営業本人と同じ請求の申告'
      local()
      if(!pending||pending.id!==reportId)throw Error()
      const {paid_on:day,amount_jpy,reference}=pending
      const amount=Number(amount_jpy),balance=amount===1393,net=balance?1394:0
      if(balance)await role('staff')
      await expect(page).toHaveURL(origin+'/')
      const before=await invoice(net)
      const {data:{user},error}=await staff.auth.getUser()
      if(error||!user?.email?.endsWith('@example.test'))throw Error()
      const assigned=await staff.from('deals').select('deal_name,simple_status').eq('id',dealId).eq('sales_user_id',user.id).single()
      if(assigned.error||assigned.data?.deal_name!==title||assigned.data.simple_status!==(balance?'delivered':'quote_confirmed'))throw Error()
      stage='営業ホームから同じ案件の着金確認へ'
      const cases=page.getByRole('table',{name:'案件一覧',exact:true})
      const link=cases.locator('a#case-'+dealId)
      const entry='/deals/'+dealId+'?step='+(balance?'13':'7')+'&from=%2F'
      await expect(link).toHaveAccessibleName(title)
      await expect(link).toHaveAttribute('href',entry)
      const finish=measureTask(page,balance?'staff-confirm-balance':'staff-confirm-upfront')
      await link.click()
      await expect(page).toHaveURL(origin+entry)
      const next=page.getByRole('region',{name:'次の対応',exact:true})
        .getByRole('link',{name:balance?'納品後の残額を確認する':'必要前払額の実着金を確認する',exact:true})
      await expect(next).toHaveAttribute('href',settlement)
      await next.click()
      await expect(page).toHaveURL(origin+settlement)
      stage='申告番号と未収額の照合'
      await expect(page.getByRole('heading',{name:'入金申告 1件・BAO確認待ち',exact:true})).toBeVisible()
      const article=page.locator('article').filter({hasText:before.snapshot.number+' · 有効 · ¥2,787'})
      await expect(article).toContainText(`差引着金 ${yen(net)} / 未収 ${yen(2787-net)}`)
      const select=page.getByRole('combobox',{name:'確認する申告',exact:true})
      await expect(select.locator(`option[value="${reportId}"]`)).toHaveText(`${day} · ${yen(amount)} · ${reference}`)
      await select.selectOption(reportId)
      stage='合成明細の確認'
      await page.getByLabel('銀行で確認した着金額（円）',{exact:true}).fill(amount_jpy)
      await page.getByLabel('実着金日',{exact:true}).fill(day)
      await page.getByLabel('銀行明細の一意な照合番号',{exact:true}).fill('TEST-'+randomUUID())
      const save=page.getByRole('button',{name:'実着金を記録する',exact:true})
      await expect(save).toBeDisabled()
      local()
      await page.getByLabel('実際の銀行明細で着金を確認した',{exact:true}).check()
      await save.click()
      stage='申告・着金番号と差引額の照合'
      await expect(page.getByRole('heading',{name:'入金申告 0件・BAO確認待ち',exact:true})).toBeVisible({timeout:20000})
      await expect(article).toContainText(`差引着金 ${yen(net+amount)} / 未収 ${yen(2787-net-amount)}`)
      const after=await invoice(net+amount),row=await receipt(reportId)
      if(!row||!uuid.test(row.id)||row.packet_id!==packetId||row.report_id!==reportId||
        row.confirmed_by!==user.id||row.amount_jpy!==amount||row.received_on!==day||after.reports.length!==before.reports.length||
        !after.reports.some(r=>r.id===reportId&&r.status==='confirmed'&&r.reference===reference&&
          r.amount_jpy===amount_jpy&&r.paid_on===day))throw Error()
      if(!balance){
        prior=reportId
        upfront=structuredClone({context:after,row})
      }
      pending=undefined
      await finish()
      return {receipt_id:row.id,paid_in_full:after.paid_in_full}
    }catch{throw Error('合成着金確認を照合できません。'+stage)}
  }

  // The staff panel refreshes the same invoice without a success message.
  // Read the actual transition and its owner's command, not just a 200 response.
  async function advance(){
    try{
      stage='前払着金確認直後の担当と請求版'
      local()
      if(!upfront||pending||!prior||!upfront.context.snapshot.revision)throw Error()
      await expect(page).toHaveURL(origin+settlement)
      const {context,row}=upfront
      const {data:{user},error}=await staff.auth.getUser()
      if(error||!user?.email?.endsWith('@example.test')||user.id!==row.confirmed_by)throw Error()
      const actor=user.id
      async function verify(advanced:boolean){
        local()
        const [current,bank,deal,request]=await Promise.all([
          invoice(1394),receipt(prior),
          staff.from('deals').select('simple_status').eq('id',dealId).eq('sales_user_id',actor).single(),
          staff.from('client_finance_requests').select('created_by,result').eq('operation','advance_paid')
            .contains('payload',{packet_id:packetId}).maybeSingle(),
        ])
        if(!same(current,context)||!same(bank,row)||deal.error||request.error||
          deal.data?.simple_status!==(advanced?'paid':'quote_confirmed')||
          !same(request.data,advanced?{created_by:actor,result:{deal_id:dealId,advanced:true}}:null))throw Error()
      }
      await verify(false)
      const article=page.locator('article').filter({hasText:context.snapshot.number+' · 有効 · ¥2,787'})
      await expect(article).toContainText('顧客合意条件：半金前払い · 発注前 ¥1,394 · 発送前累計 ¥1,394')
      await expect(article).toContainText('差引着金 ¥1,394 / 未収 ¥1,393')
      const next=article.getByRole('button',{name:'合意条件・必要着金を確認して発注準備へ',exact:true})
      await expect(next).toBeEnabled()
      stage='同じ請求から発注準備へ'
      local()
      const finish=measureTask(page,'staff-advance-paid')
      const [response]=await Promise.all([
        page.waitForResponse(r=>r.request().method()==='POST'&&r.url()===origin+settlement),
        next.click(),
      ])
      if(!response.ok())throw Error()
      stage='発注準備の記録と未収残額'
      await expect(page).toHaveURL(origin+settlement)
      await expect(next).toBeEnabled()
      await expect(page.locator('p[role="alert"]')).toHaveCount(0)
      await verify(true)
      await expect(article).toContainText('差引着金 ¥1,394 / 未収 ¥1,393')
      upfront=undefined
      await finish()
    }catch{throw Error('合成の発注準備を照合できません。'+stage)}
  }
  return {report,confirm,advance}
}

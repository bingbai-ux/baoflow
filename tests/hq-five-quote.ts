import {isDeepStrictEqual as same} from 'node:util'
import {expect,type Page} from '@playwright/test'
import {measureTask} from './hq-five-counts'
import {limitDesk,deskOrigin} from './hq-five-login'

const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/
type Answer={packet_id:string;decision:string;note:string}
type Scope={company:string;dealId:string;actorId:string|undefined;offerId:string;agreementId:string;revision:string;quoteId:string
  pendingQuotes?:2}
type Packet={
  id:string;client_id:string;deal_id:string;document_type:string;status:string;approval_packet_id:string|null
  snapshot:{
    type:string;document_id:string;number:string;deal_name:string;customer_name:string;agreement_id:string;revision:string
    subtotal:string;tax:string;total:string;freight_scope:string;schedule:string;due_date:string
    payment_conditions:{mode:string;upfront_jpy:string;balance_due:string;total_jpy:string;shipment_required_jpy:string}
    lines:{quote_id:string;quantity:string;quantity_unit:string;unit_jpy:string;net:string;gross:string}[]
  }
}

// These are the customer's packets for this deal and the staff read of
// the answer to this exact quotation. The earlier offer has its own reply.
export async function approveQuote(page:Page,approval:Answer,scope:Scope,
  packets:()=>Promise<Packet[]|null>,answers:()=>Promise<(Answer&{created_by:string})[]|null>){
  let stage='専用環境と対象の見積'
  try{
    await limitDesk(page.context())
    const origin=deskOrigin(page)
    const {company,dealId,actorId,offerId,agreementId,revision,quoteId}=scope
    const ids=[company,dealId,actorId,offerId,agreementId,revision,quoteId,approval.packet_id]
    const list='/portal/documents',pair=scope.pendingQuotes===2,start=new URL(page.url())
    if(start.origin!==origin||(scope.pendingQuotes!==undefined&&!pair)||
      (pair?![origin+'/portal',origin+list].includes(start.href):start.pathname!=='/portal')||
      ids.some(id=>!id||!uuid.test(id))||new Set(ids).size!==ids.length||
      approval.decision!=='approved'||approval.note!=='合計と前払い・送料を確認')throw Error()
    function verify(p:Packet,kind:'quotation'|'invoice'){
      const s=p.snapshot,t=s.payment_conditions,line=s.lines[0]
      if(p.client_id!==company||p.deal_id!==dealId||p.status!=='active'||p.document_type!==kind||s.type!==kind||
        !uuid.test(p.id)||!uuid.test(s.document_id)||!s.number||s.customer_name!=='合成カフェ '+company.slice(0,6)||
        s.agreement_id!==agreementId||s.revision!==revision||'reprices_invoice_id' in s||'payment_carry_jpy' in s||
        Number(s.subtotal)!==2533||Number(s.tax)!==254||s.total!=='2787'||s.lines.length!==1||
        line.quote_id!==quoteId||line.quantity!=='100'||line.quantity_unit!=='個'||line.unit_jpy!=='25.33'||
        Number(line.net)!==2533||Number(line.gross)!==2787||t.mode!=='half_prepaid'||t.upfront_jpy!=='1394'||
        t.shipment_required_jpy!=='1394'||t.total_jpy!==s.total||t.balance_due!=='after_delivery'||
        s.freight_scope!=='指定納品先までの送料を含む'||s.schedule!=='校正承認後に製造、納期を双方で合意')throw Error()
      return s
    }
    const before=await packets(),unanswered=await answers()
    if(before?.length!==1||before[0].id!==approval.packet_id||before[0].approval_packet_id!==null||
      unanswered?.length!==0)throw Error()
    const quote=verify(before[0],'quotation')
    stage='顧客の案件から本人の見積版を開く'
    const finish=measureTask(page,'client-approve-quote')
    let link=page.getByRole('link',{name:/見積を確認して回答/})
    const path=list+'/'+approval.packet_id
    if(pair){
      stage='同額の回答待ちから見積番号と案件名を照合'
      if(quote.deal_name!=='コーヒースタンド 紙カップ'||!quote.number.trim())throw Error()
      if(page.url()===origin+'/portal'){
        const documents=page.getByRole('navigation',{name:'作業メニュー',exact:true})
          .getByRole('link',{name:/^見積・請求(?: \(\d+\))?$/})
        await expect(documents).toHaveAttribute('href',list)
        await documents.click()
      }
      await expect(page).toHaveURL(origin+list)
      await expect(page.getByText('回答待ちの見積が2件あります。金額と支払条件をご確認ください。',{exact:true})).toBeVisible()
      const pending=page.getByRole('article').filter({has:page.getByText('要回答',{exact:true})})
      await expect(pending).toHaveCount(2)
      await expect(pending.filter({has:page.getByText('¥2,787',{exact:true})})).toHaveCount(2)
      // The other quote must be first. Never select by position or amount.
      const number=page.getByText('見積書 · '+quote.number,{exact:true})
      await expect(pending.first().getByRole('heading',{name:'スタンド別館 紙カップ',exact:true})).toBeVisible()
      await expect(pending.first().filter({has:number})).toHaveCount(0)
      const row=pending.filter({has:number}).filter({has:page.getByRole('heading',{name:quote.deal_name,exact:true})})
      await expect(row).toHaveCount(1)
      link=row.getByRole('link',{name:'見積を確認して回答 →',exact:true})
    }
    await expect(link).toHaveAttribute('href',path)
    await link.click()
    await expect(page).toHaveURL(origin+path)
    const summary=page.locator('section').filter({hasText:quote.number+' · '+quote.customer_name+' 御中'})
    if(pair){
      stage='対象の見積番号・案件名と承認内容の確認'
      await expect(summary.getByText(quote.number+' · '+quote.customer_name+' 御中',{exact:true})).toBeVisible()
      await expect(summary.getByRole('heading',{name:quote.deal_name,exact:true})).toBeVisible()
    }
    await expect(summary).toContainText('¥2,787 税込')
    await expect(summary).toContainText('100個 × ¥25.33')
    await expect(summary).toContainText('半金前払い · 発注前 ¥1,394')
    await expect(summary).toContainText('残金は納品後')
    await expect(summary).toContainText(quote.freight_scope)
    await expect(summary).toContainText(quote.schedule)
    stage='顧客による金額と支払条件の確認'
    const form=page.locator('section').filter({has:page.getByRole('heading',{name:'見積金額と支払条件の最終確認',exact:true})})
    const submit=form.getByRole('button',{name:'この版を承認する',exact:true})
    await form.getByLabel('確認事項・修正内容',{exact:true}).fill(approval.note)
    await expect(submit).toBeDisabled()
    await form.getByLabel('数量・仕様・税込金額・支払条件を確認しました',{exact:true}).check()
    if(page.url()!==origin+path)throw Error()
    await submit.click()
    await expect(page.getByText('回答済み：承認・営業確認待ち',{exact:true})).toBeVisible({timeout:20000})
    stage='回答者と承認元の見積から発行された請求の照合'
    const saved=await answers(),after=await packets()
    if(!same(saved,[{...approval,created_by:actorId}])||after?.length!==2||
      !same(after.find(p=>p.id===approval.packet_id),before[0]))throw Error()
    const invoice=after.find(p=>p.document_type==='invoice')
    if(!invoice||ids.includes(invoice.id)||invoice.approval_packet_id!==approval.packet_id)throw Error()
    const bill=verify(invoice,'invoice')
    if((pair&&bill.deal_name!==quote.deal_name)||bill.document_id===quote.document_id||
      bill.number+'-Q'!==quote.number||bill.due_date!==quote.due_date||
      !same(quote.lines,bill.lines)||!same(quote.payment_conditions,bill.payment_conditions))throw Error()
    await finish()
    return invoice.id
  }catch{throw Error('合成見積を確認できません。'+stage)}
}

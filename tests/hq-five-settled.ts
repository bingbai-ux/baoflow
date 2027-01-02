import {expect,type Page} from '@playwright/test'
import {measureTask} from './hq-five-counts'
import {limitDesk} from './hq-five-login'

const origin='http://127.0.0.1:3200'
const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const staff='合成 staff',title='コーヒースタンド 紙カップ'

// A delivered case with money outstanding stays in the active queue.
// After reconciliation it is in the completed cases, outside that queue.
export async function openSettledCase(page:Page,dealId:string,companyId:string,paid:boolean){
  let stage='担当営業のホーム'
  try{
    await limitDesk(page.context())
    if(page.url()!==origin+'/'||!uuid.test(dealId)||!uuid.test(companyId)||dealId===companyId||
      typeof paid!=='boolean')throw Error()
    const account=page.locator('header.work-top summary[aria-label="アカウント"]')
    await expect(account).toHaveAttribute('title',staff)
    // The isolated scenario contains one assigned case. An empty page or
    // a missing queue is never evidence of zero outstanding work.
    const filters=page.getByRole('navigation',{name:'案件の絞り込み',exact:true})
    const row=page.getByRole('table',{name:'案件一覧',exact:true}).locator('a#case-'+dealId)
    async function homeCounts(){
      const amount=paid?0:1
      await expect(filters.getByRole('button',{name:'進行中 '+amount+'件',exact:true})).toHaveAttribute('aria-pressed','true')
      await expect(filters.getByRole('button',{name:'自分の要対応 '+amount+'件',exact:true})).toBeVisible()
      await expect(row).toHaveCount(amount)
    }
    stage='残額がある間だけ自分の要対応と進行中に掲載'
    await homeCounts()
    const finish=measureTask(page,paid?'staff-open-delivery-notes':'staff-open-balance')
    const from=paid?'/deals?scope=done':'/'
    if(paid){
      stage='営業の案件一覧から完了案件へ'
      const cases=page.getByRole('navigation',{name:/^(メインメニュー|スマホメニュー)$/})
        .getByRole('link',{name:'案件',exact:true})
      await expect(cases).toHaveAttribute('href','/deals')
      await cases.click()
      await expect(page).toHaveURL(origin+'/deals')
      await homeCounts()
      await expect(filters.getByRole('button',{name:'すべて 1件',exact:true})).toBeVisible()
      const done=filters.getByRole('button',{name:'完了 1件',exact:true})
      await done.click()
      await expect(page).toHaveURL(origin+from)
      await expect(done).toHaveAttribute('aria-pressed','true')
    }
    stage='会社名と案件番号の照合'
    const company='合成カフェ '+companyId.slice(0,6)
    const deal='/deals/'+dealId,entry=deal+'?step=13&from='+encodeURIComponent(from)
    await expect(row).toHaveAccessibleName(title)
    await expect(row).toHaveAttribute('href',entry)
    const [name,client,code]=(await row.getAttribute('title')||'').split(' ・ ')
    if(name!==title||client!==company||!code)throw Error()
    await row.click()
    await expect(page).toHaveURL(origin+entry)
    await expect(account).toHaveAttribute('title',staff)
    const head=page.locator('header.case-head')
    await expect(head.getByRole('heading',{name:title,level:1,exact:true})).toBeVisible()
    await expect(head.getByText(company,{exact:true})).toBeVisible()
    await expect(head.getByText(code,{exact:true})).toBeVisible()
    stage='運営担当と請求額の照合'
    await head.getByRole('button',{name:'案件情報',exact:true}).click()
    const facts=head.getByRole('group',{name:'案件の状況',exact:true})
    await expect(facts).toBeVisible()
    await expect(facts.locator('dt')).toHaveText(['運営担当','請求額（税込）'])
    await expect(facts.locator('dd')).toHaveText([staff,'¥2,787'])
    const next=page.getByRole('region',{name:'次の対応',exact:true})
    stage='本人の次の対応と検収後の状態'
    await expect(next).toHaveAttribute('data-away','false')
    const due=page.getByRole('region',{name:'工程と納期',exact:true})
      .getByRole('group',{name:'希望日と到着日',exact:true})
    await expect(due.getByText(paid?'完了':'受領済み',{exact:true})).toBeVisible()
    await expect(due).not.toContainText('記録なし')
    if(!paid){
      stage='検収後の残額と担当営業の精算入口'
      await expect(next.getByRole('link',{name:'納品後の残額を確認する',exact:true})).toHaveAttribute('href',deal+'/settlement')
      await expect(next).toContainText('検収済みです。請求 2,787円、差引着金 1,394円、未収 1,393円。')
    }else{
      stage='残額照合後の全便の納品書'
      await expect(next.getByRole('heading',{name:'納品書・再注文を確認',exact:true})).toBeVisible()
      await expect(next).toContainText('全便の検収と納品書の受付が記録されています。')
      const notes=page.getByRole('region',{name:'便ごとの納品書',exact:true})
      await expect(notes.getByRole('link',{name:/納品書 DLV-/})).toHaveCount(3)
      const rows=notes.getByRole('listitem')
      await expect(rows.filter({hasText:/ ・ 20個$/})).toHaveCount(2)
      await expect(rows.filter({hasText:/ ・ 60個$/})).toHaveCount(1)
    }
    await expect(page).toHaveURL(origin+entry)
    await finish()
    console.log('PASS HQ sales queue /',paid?'0 active, 0 assigned, 1 completed, 3 delivery notes':'1 active, 1 assigned, balance 1393')
  }catch{throw Error('合成の全量直送案件を照合できません。'+stage)}
}

// Existing lead form, candidate and cancellation. No issued agreement,
// settlement or external recipient. hq-pair pins the local authenticated run.
export async function checkReferral({page,expect,leadId,facts,reopen,intake,capture}){
  const consultation=async()=>{
    const link=facts.getByRole('link',{name:'相談記録を確認'})
    await expect(link).toHaveAttribute('href','/leads/'+leadId)
    await link.click()
    await expect(page).toHaveURL(new RegExp('/leads/'+leadId+'$'))
  }
  await consultation()
  const dialog=page.getByRole('dialog')
  const submit=name=>dialog.getByRole('button',{name,exact:true}).click()
  const open=name=>page.getByRole('button',{name,exact:true}).click()
  await open('紹介条件を記録')
  for(const [name,value] of Object.entries({coverage:'first',tax_basis:'excluding',freight_basis:'including'}))
    await dialog.locator('select[name="'+name+'"]').selectOption(value)
  const terms={starts_on:'2026-01-01',ends_on:'2099-12-31',rate:'3.75',exclusions:'値引き',
    earned_when:'入金時',cancelled_when:'返金分を除外',payment_terms:'翌月末',evidence:'合成の紹介条件'}
  for(const [name,value] of Object.entries(terms))await dialog.locator('input[name="'+name+'"]').fill(value)
  await submit('紹介条件を記録')
  const area=page.getByRole('region',{name:'紹介条件'})
  await expect(area).toContainText('合成の紹介条件')
  await open('第1版で報酬候補に追加')
  await dialog.getByLabel('この受注を対象とする根拠').fill('合成の紙カップ相談')
  await submit('報酬候補に追加')
  const pending='受注前の候補です。契約後に対象期間を照合します。'
  await expect(page.getByText(pending)).toBeVisible()
  await reopen()
  await intake.click()
  await expect(facts).toContainText('紹介条件 第1版の候補を登録済み')
  await expect(facts).toContainText('相談記録の「紹介・営業代行」で条件を確認')
  await consultation()
  await expect(area).toContainText('合成の紹介条件')
  await expect(page.getByText(pending)).toBeVisible()
  const cancel='報酬候補を取り消し'
  const reason='合成の登録先を再確認'
  const history=page.getByRole('region',{name:'商談の履歴'})
  await open(cancel)
  await dialog.getByLabel('対象を取り消す理由').fill(reason)
  await submit(cancel)
  await expect(history).toContainText(reason)
  await reopen()
  await intake.click()
  await expect(facts).toContainText('紹介条件 第1版の候補を取消済み')
  await expect(facts).toContainText('相談記録の「商談の履歴」で取消内容を確認')
  await expect(facts).not.toContainText('候補を登録済み')
  await facts.screenshot({path:capture})
  await consultation()
  await expect(history).toContainText(reason)
  await expect(page.getByText(pending)).toHaveCount(0)
  console.log('PASS HQ referral / signed-in owner registered terms, opened the same lead and followed its cancellation to the reason.')
}

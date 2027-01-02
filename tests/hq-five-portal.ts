import {expect,type Page} from '@playwright/test'
import {measureTask} from './hq-five-counts'
import {deskOrigin,limitDesk} from './hq-five-login'

const documents='/portal/documents'

// The pending quotation already selects 案件の進捗 on the customer's home.
// Open this edition just once. Keyboard exploration stays in the direct case.
export async function fivePortal(page:Page,quoteId:string){
  const home=deskOrigin(page)+'/portal'
  const detail=home+'/documents/'+quoteId
  const errors=page.getByText('Application error:',{exact:false})
  const cases=page.getByRole('list',{name:'案件の進捗',exact:true})
  await limitDesk(page.context())
  if(page.url()!==home||!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(quoteId))
    throw Error('合成顧客のホームと対象の見積を確認できません')
  await expect(errors).toHaveCount(0)
  await expect(cases.getByRole('link',{name:/見積を確認して回答/})).toHaveAttribute('href',documents+'/'+quoteId)

  async function billing(){
    try{
      if(page.url()!==detail)throw Error()
      const finish=measureTask(page,'client-open-billing')
      const back=page.getByRole('link',{name:'自社の帳票一覧へ戻る',exact:true})
      await expect(back).toHaveAttribute('href',documents)
      await back.click()
      await expect(page).toHaveURL(home+'/documents')
      await expect(errors).toHaveCount(0)
      const quote=page.locator('article').filter({has:page.locator(`a[href="${documents}/${quoteId}"]`)})
      await expect(quote.getByText('承認済み',{exact:true})).toBeVisible()
      await finish()
    }catch{throw Error('対象の見積の承認結果を自社の帳票一覧で確認できません')}
  }

  return {billing}
}

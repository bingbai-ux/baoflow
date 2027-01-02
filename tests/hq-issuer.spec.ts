import {expect,test} from '@playwright/test'
import {prepareProcess,deal,fixture,state,post,clientId} from './e2e/process-fixture'

test('初回に選んだ発行元、振込期限と明細を発行後、再読み込み後、取消後に照合する',async({page,request,context})=>{
  if (process.env.BAO_TEST_STACK!=='isolated'||fixture!=='http://127.0.0.1:55440')
    throw Error('Local mock required')
  await prepareProcess({context,request})
  const initial=await state(request)
  const original=initial.issuer_companies.find((i:{is_default:boolean})=>i.is_default)
  const selected={...original,id:'00000000-0000-4000-8000-0000000000e3',name:'見本包装株式会社',is_default:false}
  expect(original.id).not.toEqual(selected.id)
  expect((await post(request,'issuer_companies',selected)).ok()).toBe(true)
  expect((await post(request,'client_contacts',{id:'aaaaaaaa-0000-4000-8000-0000000005f1',
    client_id:clientId,name:'合成担当',email:'paper@example.test',is_primary:true})).ok()).toBe(true)
  expect((await request.patch(fixture+'/rest/v1/deal_quotes?deal_id=eq.'+deal,{data:{status:'approved'}})).ok()).toBe(true)
  const path='/deals/'+deal+'?step=8'
  const region=page.getByRole('region',{name:'請求書と契約',exact:true})
  const issuer=region.getByLabel('発行元')
  const due=region.locator('#invoice-due')
  const deadline='2028-02-15'
  // The first interaction is deliberately immediate. No wait for network idle.
  await page.goto(path)
  await issuer.selectOption(selected.id)
  await due.fill(deadline)
  await expect(issuer).toHaveValue(selected.id)
  await expect(due).toHaveValue(deadline)
  const issue=region.getByRole('button',{name:'請求書を発行して送る'})
  await issue.click()
  const dialog=page.getByRole('dialog',{name:'請求書を発行して送る'})
  await expect(dialog).toContainText(selected.name)
  await expect(dialog).toContainText('39,600')
  await dialog.getByRole('button',{name:'リンクを発行する',exact:true}).click()
  await expect(region.getByRole('alert')).toContainText('メール送信の設定がありません')
  const visible=async()=>{
    await expect(region).toContainText('LOCAL-001-I1 ・ '+selected.name)
    await expect(region).toContainText('2028/02/15')
    await expect(region.getByRole('table',{name:'請求の明細'})).toContainText('36,000')
    await expect(region).toContainText('39,600')
  }
  const read=async(status:string)=>{
    const db=await state(request)
    const rows=db.order_agreements.filter((a:{deal_id:string})=>a.deal_id===deal)
    expect(rows.length).toBe(1)
    const record=rows[0]
    expect(record.status).toBe(status)
    expect(record.seq).toBe(1)
    expect(record.snapshot.issuer).toMatchObject({id:selected.id,name:selected.name})
    expect(record.snapshot.due_date).toBe(deadline)
    expect(record.snapshot.lines).toEqual([{name:'パウチ',quantity:1000,unit_jpy:36,net_jpy:36000}])
    expect([record.snapshot.subtotal_jpy,record.snapshot.tax_jpy,record.snapshot.total_jpy]).toEqual([36000,3600,39600])
    expect(db.issuer_companies.filter((i:{is_default:boolean})=>i.is_default).map((i:{id:string})=>i.id)).toEqual([original.id])
    return record.snapshot
  }
  await visible()
  const saved=await read('sent')
  await page.reload()
  await visible()
  expect(await read('sent')).toEqual(saved)
  await region.getByRole('button',{name:'請求書を取り消す'}).click()
  await page.getByRole('dialog',{name:'請求書を取り消す'}).getByRole('button',{name:'取り消す'}).click()
  await expect(region).toContainText('未発行')
  expect(await read('cancelled')).toEqual(saved)
  await page.reload()
  await expect(region).toContainText('未発行')
  await expect(issuer).toHaveValue(original.id)
  await expect(region.getByRole('list',{name:'請求書の履歴'}).getByRole('listitem')).toHaveCount(1)
  expect(await read('cancelled')).toEqual(saved)
})

import assert from 'node:assert/strict'
import {lstat, writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {withUsagePublication} from './hq-usage-publication.mjs'

export async function showTrial({context,page,expect,folder}){
  assert.equal(context.declarations,undefined)
  await withUsagePublication(context,async()=>{
    const launch=page.getByRole('button',{name:'使用量を設定・確認',exact:true})
    const dialog=page.locator('dialog.stock-usage[open]')
    const input=dialog.getByRole('textbox')
    const close=dialog.getByRole('button',{name:'閉じる',exact:true})
    for(const [label,width,height] of [['wide',1280,900],['phone',390,844]]){
      await page.setViewportSize({width,height})
      await launch.click()
      await expect(dialog).toContainText('この画面だけの試算')
      await expect(dialog.getByRole('button',{name:/保存|利用をやめる/})).toHaveCount(0)
      await expect(dialog.locator('.su-balance strong')).toHaveText('30')
      await expect(input).toHaveValue('')
      await input.fill('10')
      await expect(dialog.locator('.su-math dd')).toHaveText(['3日分','600個'])
      if(label==='phone'){
        await dialog.getByRole('button',{name:'1か月あたり'}).click()
        await expect(input).toHaveValue('300')
        await expect(dialog.locator('.su-math dd')).toHaveText(['3日分','600個'])
      }
      assert.ok(await dialog.evaluate(async el=>{
        await document.fonts.ready
        return el.scrollWidth<=el.clientWidth+1&&el.getBoundingClientRect().width<=innerWidth+1
      }))
      await writeFile(join(folder,'trial-'+label+'.png'),await page.screenshot({animations:'disabled'}),{flag:'wx'})
      await close.click()
    }
  })
}

export async function showUsage({context,page,expect,folder}){
  const {checkSaved,checkWithdrawn}=context
  await withUsagePublication(context,()=>inspectUsageBrowser({page,expect,folder,checkSaved,checkWithdrawn}))
  const old=await context.earlier()
  await withUsagePublication(old,async()=>{
    const dialog=page.locator('dialog.stock-usage[open]')
    const button=name=>dialog.getByRole('button',{name,exact:true})
    await page.getByRole('button',{name:'使用量を設定・確認'}).click()
    await expect(dialog).toContainText('補充の目安にだけ使っています')
    await expect(button('使用量を変更')).toHaveCount(0)
    await button('利用をやめる').click()
    await expect(dialog).toContainText('補充の計算から外します')
    await button('利用をやめる').click()
    await button('設定を確認').click()
    await expect(dialog).toContainText('今は試算のみ')
    await expect(button('保存内容を確認')).toHaveCount(0)
    await button('閉じる').click()
  })
  assert.ok(old.removed(),'以前の補充用の申告だけを1回撤回')
  console.log('PASS HQ earlier consent / receipt read and withdrawal only. No purchase use.')
}

// The caller supplies a signed-in stock page and the two independent
// checks. The first save commits, but its acknowledgement is withheld.
export async function inspectUsageBrowser({page,expect,folder,checkSaved,checkWithdrawn}){
  assert.ok(typeof folder==='string'&&folder.trim(),'画像の保存先を指定してください')
  const path=name=>join(folder,'usage-'+name+'.png')
  for(const name of ['input','agree','current']){
    await assert.rejects(lstat(path(name)),{code:'ENOENT'},'画像の保存先は未使用にしてください')
  }
  const launch=page.getByRole('button',{name:'使用量を設定・確認',exact:true})
  const dialog=page.locator('dialog.stock-usage[open]')
  const button=name=>dialog.getByRole('button',{name,exact:true})
  const input=dialog.getByRole('textbox')
  const balance=dialog.locator('.su-balance strong')
  const estimate=dialog.locator('.su-math dd')
  const amount=dialog.locator('.su-rate strong')
  const empty=async()=>{
    await expect(input).toHaveValue('')
    await expect(input).toHaveAttribute('aria-invalid','false')
    await expect(estimate).toHaveText(['—','—'])
    await expect(balance).toHaveText('30')
  }
  async function capture(name){
    await expect(dialog.getByRole('img',{name:'350ml 紙カップの印刷見本'})).toBeVisible()
    const fits=await dialog.evaluate(async panel=>{
      await document.fonts.ready
      const fields=panel.querySelectorAll('h1,h2,p,button,summary,dt,dd,input,.su-balance,.su-rate')
      return panel.scrollWidth<=panel.clientWidth+1&&panel.getBoundingClientRect().width<=innerWidth+1&&
        Array.from(fields).every(field=>{
          const rect=field.getBoundingClientRect()
          return !rect.width||(rect.left>=-1&&rect.right<=innerWidth+1&&field.scrollWidth<=field.clientWidth+1)
        })
    })
    assert.ok(fits,'使用量の表示幅と文字の収まり '+name)
    await writeFile(path(name),await page.screenshot({animations:'disabled'}),{flag:'wx'})
  }

  await page.setViewportSize({width:1280,height:900})
  await launch.click()
  await empty()
  await input.fill('0')
  await button('保存内容を確認').click()
  await expect(input).toHaveAttribute('aria-invalid','true')
  await expect(button('同意して保存')).toHaveCount(0)
  await input.fill('10')
  await expect(estimate).toHaveText(['3日分','600個'])
  await button('1か月あたり').click()
  await expect(input).toHaveValue('300')
  await button('1日あたり').click()
  await expect(input).toHaveValue('10')
  await capture('input')

  // The trial above must not become a declaration on reopening.
  await button('閉じる').click()
  await launch.click()
  await empty()
  await input.fill('10')
  await page.setViewportSize({width:390,height:844})
  await button('保存内容を確認').click()
  await expect(amount).toHaveText('1日あたり 10 個')
  await expect(dialog).toContainText('補充と次回購入時の数量・保管')
  await capture('agree')
  await button('同意して保存').click()
  await expect(dialog.getByRole('alert')).toContainText('再送せず')
  await expect(dialog.locator('.su-use').getByRole('button')).toHaveCount(1)
  await button('設定を確認').click()
  await expect(button('使用量を変更')).toBeVisible()
  await expect(amount).toHaveText('1日あたり 10 個')
  await expect(estimate).toHaveText(['3日分','600個'])
  await capture('current')
  await checkSaved()

  await button('使用量を変更').click()
  await input.fill('12')
  await button('変更せずに戻る').click()
  await expect(amount).toHaveText('1日あたり 10 個')
  // Same signed-in buyer, two live pages. Never reload the observing tab
  // or move focus to it between the withdrawal and the disclosure check.
  const stock=new URL(page.url())
  assert.ok(stock.hostname==='127.0.0.1'&&stock.pathname==='/portal'&&stock.searchParams.get('tab')==='stock')
  const other=await page.context().newPage()
  try{
    await other.goto(stock.href)
    await other.getByRole('button',{name:'使用量を設定・確認',exact:true}).click()
    const watching=other.locator('dialog.stock-usage[open]')
    const math=watching.locator('.su-math dd')
    await expect(math).toHaveText(['3日分','600個'])
    await page.bringToFront()
    await button('利用をやめる').click()
    await expect(dialog).toContainText('補充と次回購入時の数量・保管の計算から外します')
    await button('利用をやめる').click()
    await empty()
    const refresh=watching.getByRole('button',{name:'設定を確認',exact:true})
    await expect(refresh).toBeVisible()
    await expect(watching).not.toContainText('600個')
    await expect(watching.locator('.su-balance strong')).toHaveText('30')
    await refresh.click()
    await expect(watching.getByRole('textbox')).toHaveValue('')
    await expect(math).toHaveText(['—','—'])
    await checkWithdrawn()
    console.log('PASS HQ stock tabs / withdrawal cleared the signed-in peer estimate without reload. 30 on the same ledger.')
  }finally{await other.close()}
  await button('閉じる').click()
  await expect(dialog).toHaveCount(0)
}

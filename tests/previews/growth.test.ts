import { test } from 'node:test'
import { build } from 'esbuild'
import { expect, type Page } from '@playwright/test'
import assert from 'node:assert/strict'
import { exercise, event, id } from '../fixtures/growth'
import { previewPermission } from './growth-permission'
import { withPreview } from './preview'

test('営業同意だけで集客用の表示を許可しない。別用途・期限切れ・停止は保留',async()=>{
  const session=exercise()
  const {source}=session
  const original=source.record
  source.record={...original,campaignApproved:false}
  assert.equal((await previewPermission(session,event,false)).label,'営業案内の同意あり')
  await assert.rejects(previewPermission(session,event,true),/用途/)
  for(const guide of [{...original.guide,uses:['sales'] as const},
    {...original.guide,validUntil:'2027-01-04T00:00:00Z'}]){
    source.record={...original,guide}
    await assert.rejects(previewPermission(session,event,true),/用途/)
  }
  source.record={...original,reviewerId:id(712)}
  await assert.rejects(previewPermission(session,event,true,true),/担当/)
  source.record={...original,ownerId:id(713)}
  await assert.rejects(previewPermission(session,event,false,true),/担当/)
  source.record=original
  const verified=await previewPermission(session,event,false,true)
  source.decision='stopped'
  assert.equal(verified.current(),false)
  for(const use of [true,false])await assert.rejects(previewPermission(session,event,use),/保留/)
})

// Install a delayed synthetic reader only inside the isolated test page.
// The published sample has no controls for changing permissions or receipts.
async function delayedReview(page:Page,when:'open'|'hold'='open'){
  const bundle=await build({
    stdin:{resolveDir:process.cwd(),loader:'tsx',contents:`
      import { createRoot } from 'react-dom/client'
      import View from './tests/previews/growth'
      import { MockSales, id } from './tests/fixtures/growth'
      let reviewReads=0
      MockSales.prototype.growth=async function(actor){
        if(actor.role==='admin'&&++reviewReads===${when==='open'?1:2}){
          document.body.dataset.checking='yes'
          await new Promise(done=>document.addEventListener('replace-reviewer',()=>{
            this.record={...this.record,reviewerId:id(817)}
            delete document.body.dataset.checking
            done()
          },{once:true}))
        }
        return this.decision
      }
      const lookup=MockSales.prototype.lookup
      let expired=false
      document.addEventListener('retire-receipt',()=>{expired=true},{once:true})
      MockSales.prototype.lookup=async function(job){return expired?null:lookup.call(this,job)}
      const host=document.createElement('div')
      document.getElementById('root').replaceWith(host)
      createRoot(host).render(<View/>)`},
    bundle:true,write:false,outdir:'out',platform:'browser',format:'iife',jsx:'automatic',
    define:{'process.env.NODE_ENV':'"production"'},minify:true,
  })
  const script=bundle.outputFiles.find(file=>file.path.endsWith('.js'))
  assert.ok(script)
  await page.addScriptTag({content:script.text})
}

for(const width of [320,1280]){
  test('保留送信中の担当交替。確認中に原稿や旧許可を残さず、審査確定と表示しない '+width,async()=>{
    await withPreview('growth',width,async(page,snap)=>{
      await delayedReview(page,'hold')
      const press=(name:string)=>page.getByRole('button',{name,exact:true}).click()
      await press('下書きを作成')
      await press('審査担当の画面へ')
      await checkPermission(page,false,true)
      await expect(page.getByRole('article')).toBeVisible()
      await page.getByLabel('営業への申し送り').fill('商品の根拠を確認します。')
      await press('保留する')
      await page.locator('body[data-checking="yes"] .proposal-focus[aria-busy="true"]').waitFor()
      const during=await page.evaluate(()=>({
        draft:!!document.querySelector('.proposal-focus article'),
        confirmed:!!document.querySelector('.proposal-ok'),
        actionable:!!document.querySelector('.proposal-review button:enabled'),
        checking:document.body.innerText.includes('受付と担当を再確認しています。'),
        oldEvidence:document.body.textContent?.includes('既存の法人・担当を照合'),
      }))
      await page.evaluate(()=>document.dispatchEvent(new Event('replace-reviewer')))
      await expect(page.getByRole('heading',{name:'受付の再確認が必要です'})).toBeVisible()
      await expect(page.getByText('担当未確認')).toBeVisible()
      await expect(page.getByRole('alert')).toContainText('受付の版と保存結果')
      await expect(page.locator('.proposal-focus article,.proposal-note,.proposal-ok,.proposal-focus .ux-primary')).toHaveCount(0)
      await expect(page.getByText('提案を保留中')).toHaveCount(0)
      await expect(page.getByText(/独立審査 第/)).toHaveCount(0)
      await snap('changed-during-hold')
      assert.deepEqual(during,{draft:false,confirmed:false,actionable:false,checking:true,oldEvidence:false})
    })
  })

  test('遅い許可応答と旧受付。担当交替後に保留せず、審査済みでも旧受付から次施策へ進めない '+width,async()=>{
    await withPreview('growth',width,async(page,snap)=>{
      await delayedReview(page)
      const press=(name:string)=>page.getByRole('button',{name,exact:true}).click()
      const openReview=async()=>{await press('下書きを作成');await press('審査担当の画面へ')}
      await openReview()
      const hold=page.getByRole('button',{name:'保留する'})
      await expect(hold).toBeDisabled()
      await expect(page.getByText('利用条件を確認中です。')).toBeVisible()
      await page.evaluate(()=>document.dispatchEvent(new Event('replace-reviewer')))
      await expect(page.getByRole('alert')).toContainText('確認中に利用条件が変わりました')
      await expect(page.getByText('担当未確認')).toBeVisible()
      await expect(page.getByRole('article')).toHaveCount(0)
      await expect(page.locator('.proposal-review button:enabled')).toHaveCount(0)
      await expect(page.locator('.proposal-focus .ux-primary')).toHaveCount(1)
      await hold.evaluate(el=>(el as HTMLButtonElement).form!.requestSubmit(el as HTMLButtonElement))
      await expect(page.getByRole('alert')).toHaveCount(1)
      await expect(hold).toBeDisabled()
      await snap('unassigned')
      await press('連絡を停止')
      await press('演習を最初からやり直す')
      await openReview()
      await checkPermission(page,false,true)
      for(const box of await page.getByRole('checkbox').all())await box.check()
      for(const score of await page.getByRole('combobox').all())await score.selectOption('4')
      await page.getByLabel('営業への申し送り').fill('価格は確約せず、ご希望を伺います。')
      await press('確認結果を営業に戻す')
      await press('成約後の記録を見る')
      await expect(page.getByText('733円')).toBeVisible()
      await page.evaluate(()=>document.dispatchEvent(new Event('retire-receipt')))
      await press('次の施策を検討')
      await expect(page.getByRole('alert')).toContainText('審査記録と費用の原本')
      await expect(page.getByRole('heading',{name:'受付の再確認が必要です'})).toBeVisible()
      await expect(page.getByText('提案を保留中')).toHaveCount(0)
      await expect(page.locator('.proposal-result,.proposal-focus .ux-primary')).toHaveCount(0)
      await snap('expired-receipt')
    })
  })
}

async function checkPermission(page:Page,marketing:boolean,review=false){
  const summary=page.getByRole('group',{name:'今回の用途と根拠'})
  await expect(summary).toBeVisible()
  await expect(summary).toContainText(marketing?'集客原稿は社内利用のみ許可':'営業案内の同意あり')
  await expect(summary).toContainText(marketing?'社内原稿の合成利用許諾 第1版':'相談フォーム（模擬）')
  await expect(summary).toContainText(marketing?'購入目的と容量のみ。公開不可。':'相談の目的と容量のみ。送信不可。')
  await expect(page.getByText(marketing?'営業案内の同意あり':'集客原稿は社内利用のみ許可')).toHaveCount(0)
  if(review){
    await expect(summary).toContainText('未確認　価格・納期・製造条件')
    expect(await summary.evaluate(el=>{
      const button=el.closest('form')?.querySelector('button[value="recommend"]')
      if(!button)return false
      const box=el.getBoundingClientRect(), action=button.getBoundingClientRect()
      return box.bottom<=action.top&&box.left>=0&&box.right<=innerWidth&&el.scrollWidth<=el.clientWidth
    })).toBe(true)
  }
}

for (const width of [320,360,390,1280]) {
  test('営業相談から下書き・独立審査・商談結果を確認 '+width,async()=>{
    await withPreview('growth',width,async(page,snap)=>{
      const button=(name:string)=>page.getByRole('button',{name,exact:true})
      const press=(name:string)=>button(name).press('Enter')
      await checkPermission(page,false)
      await snap('start')
      const evidence=page.getByText('根拠と未確認の項目')
      await evidence.press('Enter')
      await expect(page.getByText('未確認',{exact:true})).toHaveCount(2)
      await evidence.press('Enter')
      await press('下書きを作成')
      await expect(page.getByRole('article')).toContainText('350ml')
      await expect(page.getByRole('article')).not.toContainText('円')
      await expect(page.getByRole('heading',{name:'下書きを確認する'})).toBeFocused()
      await snap('draft')
      await press('審査担当の画面へ')
      await checkPermission(page,false,true)
      const ready=button('確認結果を営業に戻す')
      await expect(ready).toBeDisabled()
      await expect(page.getByRole('combobox')).toHaveCount(0)
      await page.getByText('判断に使う情報を見る').press('Enter')
      await expect(page.getByText('案内に使えるのは',{exact:false})).toBeVisible()
      await page.getByText('判断に使う情報を見る').press('Enter')
      await expect(page.getByRole('checkbox')).toHaveCount(5)
      for (const item of await page.getByRole('checkbox').all()){
        await item.press('Space')
        await expect(item).toBeChecked()
      }
      await expect(page.getByRole('combobox')).toHaveCount(5)
      await expect(ready).toBeDisabled()
      for (const score of await page.getByRole('combobox').all())await score.selectOption('4')
      await expect(ready).toBeDisabled()
      await page.getByLabel('営業への申し送り').fill('価格・日程を確約せず、ご希望を先に伺います。')
      await expect(ready).toBeEnabled()
      await ready.focus()
      await expect(page.getByRole('group',{name:'今回の用途と根拠'})).toBeInViewport({ratio:1})
      await snap('review',true)
      await ready.press('Enter')
      await expect(page.getByText('審査結果を確認する')).toBeVisible()
      await press('成約後の記録を見る')
      await expect(page.getByText('2,787円')).toBeVisible()
      await expect(page.getByText('733円')).toBeVisible()
      await page.getByText('紹介元別の報酬',{exact:false}).press('Enter')
      await expect(page.getByText(/紹介元 1.*60円/)).toBeVisible()
      await expect(page.getByText(/紹介元 2.*20円/)).toBeVisible()
      await snap('outcome')
    })
  })
}
test('保留理由、やり直し、連絡停止後の下書き非表示',async()=>{
  await withPreview('growth',390,async(page,snap)=>{
    const press=(name:string)=>page.getByRole('button',{name,exact:true}).press('Enter')
    await press('下書きを作成')
    await press('審査担当の画面へ')
    await press('保留する')
    await expect(page.getByRole('alert')).toContainText('理由')
    await page.getByLabel('営業への申し送り').fill('素材の許可範囲を照合します。')
    await press('保留する')
    await expect(page.getByText('提案を保留中')).toBeVisible()
    await expect(page.getByText('素材の許可範囲を照合します。')).toBeVisible()
    await expect(page.getByRole('article')).toHaveCount(0)
    await press('演習を最初からやり直す')
    await press('下書きを作成')
    await press('連絡を停止')
    await expect(page.getByText('連絡を停止しました')).toBeVisible()
    await expect(page.getByRole('article')).toHaveCount(0)
    await expect(page.getByRole('button',{name:'審査担当の画面へ'})).toHaveCount(0)
    await snap('stop')
  })
})

for(const width of [320,360,390,1280]){
  test('集客原稿を1回修正し、費用と施策保留の理由を確認 '+width,async()=>{
    await withPreview('growth',width,async(page,snap)=>{
      const button=(name:string)=>page.getByRole('button',{name,exact:true})
      const press=(name:string)=>button(name).press('Enter')
      await page.getByRole('radio',{name:'集客原稿'}).press('Space')
      await expect(page.getByText('新店向けの集客原稿を準備')).toBeVisible()
      await checkPermission(page,true)
      await snap('campaign',true)
      await press('下書きを作成')
      await expect(page.getByRole('article')).toContainText('使う飲み物')
      const review=async()=>{
        await press('審査担当の画面へ')
        await checkPermission(page,true,true)
        for(const item of await page.getByRole('checkbox').all())await item.press('Space')
        for(const score of await page.getByRole('combobox').all())await score.selectOption('4')
        await page.getByLabel('集客への申し送り').fill('最初の質問をひとつに絞ります。')
      }
      await review()
      await button('確認結果を集客に戻す').focus()
      await expect(page.getByRole('group',{name:'今回の用途と根拠'})).toBeInViewport({ratio:1})
      await snap('campaign-review',true)
      await press('修正を依頼')
      await expect(page.getByText('下書きを修正する')).toBeVisible()
      await press('修正版を作成')
      await expect(page.getByRole('article')).toContainText('第2版')
      await expect(page.getByRole('article')).toContainText('注ぐ飲み物')
      await review()
      await expect(button('修正を依頼')).toHaveCount(0)
      await press('確認結果を集客に戻す')
      await press('成約後の記録を見る')
      await press('次の施策を検討')
      await expect(page.getByText('533円',{exact:true})).toBeVisible()
      await expect(page.getByText('比較する実績が不足')).toBeVisible()
      await expect(page.getByText('施策の拡大を保留')).toBeVisible()
      await snap('advice',true)
    })
  })
}

for(const width of [320,1280]){
  test('独立審査のキーボード操作。5条件・5評価・理由を個別に入力 '+width,async t=>{
    await withPreview('growth',width,async(page,snap)=>{
      const press=(name:string)=>page.getByRole('button',{name,exact:true}).press('Enter')
      await press('下書きを作成')
      await press('審査担当の画面へ')
      await page.locator('.proposal-review').waitFor()
      const focused=()=>page.evaluate(()=>document.activeElement?.tagName)
      expect(await focused()).toBe('H2')
      let keys=0
      const key=async (value:string)=>{keys++;await page.keyboard.press(value)}
      const start=performance.now()
      await key('Tab')
      await key('Tab')
      for(let i=0;i<5;i++){
        expect(await page.evaluate(()=>document.activeElement?.getAttribute('type'))).toBe('checkbox')
        await key('Space')
      }
      for(const digit of ['4','4','3','5','5']){
        expect(await focused()).toBe('SELECT')
        await key(digit)
      }
      expect(await page.locator('select').evaluateAll(els=>els.map(el=>(el as HTMLSelectElement).value))).toEqual(['4','4','3','5','5'])
      expect(await focused()).toBe('TEXTAREA')
      await page.keyboard.insertText('価格・日程は確約せず、ご希望を先に伺います。')
      await key('Tab')
      expect(await page.evaluate(()=>document.activeElement?.textContent)).toContain('確認結果を営業に戻す')
      const submit=performance.now()
      await key('Enter')
      await page.getByRole('heading',{name:'審査結果を確認する'}).waitFor()
      const end=performance.now()
      expect(keys).toBe(14)
      t.diagnostic('Chrome自動操作 '+width+'px / '+keys+'キーと定型文1回 / '+Math.round(end-start)+
        'ms（確定キーから結果見出しまで '+Math.round(end-submit)+'ms）/ 人の判断時間は未測定')
      await snap('keyboard')
    })
  })
}

test('手動の保留、採点の空欄、確認の取り消しと修正で誤って承認されない',async()=>{
  await withPreview('growth',390,async(page,snap)=>{
    const click=(name:string)=>page.getByRole('button',{name,exact:true}).click()
    const confirm='確認結果を営業に戻す'
    await click('下書きを作成')
    await click('審査担当の画面へ')
    const checks=page.getByRole('checkbox'),scores=page.getByRole('combobox')
    const note=page.getByLabel('営業への申し送り')
    await checks.first().click()
    await expect(checks.first()).toBeFocused()
    for(const box of (await checks.all()).slice(1))await box.click()
    await expect(scores).toHaveCount(5)
    await scores.first().press('9')
    await expect(scores.first()).toHaveValue('')
    await scores.first().press('2')
    await expect(scores.nth(1)).toBeFocused()
    await page.keyboard.press('Shift+Tab')
    await page.keyboard.press('3')
    await expect(scores.first()).toHaveValue('3')
    await expect(scores.first()).toBeFocused()
    await note.fill('素材の扱いを再確認します。')
    await expect(page.getByRole('button',{name:confirm})).toBeDisabled()
    await expect(page.getByRole('button',{name:'修正を依頼'})).toBeDisabled()
    for(const item of await scores.all())await item.selectOption('5')
    await checks.nth(2).uncheck()
    await expect(scores).toHaveCount(0)
    await expect(page.getByRole('button',{name:confirm})).toBeDisabled()
    await checks.nth(2).check()
    for(const item of await scores.all())await expect(item).toHaveValue('')
    await snap('reset-scores',true)
    await checks.nth(2).uncheck()
    await click('保留する')
    await expect(page.getByText('提案を保留中')).toBeVisible()
  })
})

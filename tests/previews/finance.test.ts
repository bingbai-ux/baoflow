import { test } from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { expect } from '@playwright/test'
import { previewHtml, withPreview } from './preview'

// Mount the same order under different assignments without adding any controls
// for switching users to the published sample.
async function reassignment(){
  const bundle=await build({
    stdin:{resolveDir:process.cwd(),loader:'tsx',contents:`
      import { createRoot } from 'react-dom/client'
      import { SettlementReview } from './src/components/finance/settlement-review'
      import { settlementReader } from './tests/fixtures/finance-collections'
      import { order100,paperCup } from './tests/fixtures/standard-cup'
      const host=document.createElement('div')
      document.getElementById('root').replaceWith(host)
      const root=createRoot(host),source=settlementReader('multiple',350)
      const show=reader=>root.render(<SettlementReview order={order100} product={paperCup.name} reader={reader}/>)
      show(source)
      document.addEventListener('reassign',()=>{
        const {actor,assignment}=source.access()
        const actorId='second-reviewer'
        show({...source,access:()=>({actor:{...actor,actorId},assignment:{...assignment,actorId,revision:2}})})
      },{once:true})`},
    bundle:true,write:false,outdir:'out',platform:'browser',format:'iife',jsx:'automatic',
    define:{'process.env.NODE_ENV':'"production"'},minify:true,
  })
  const script=bundle.outputFiles.find(file=>file.path.endsWith('.js'))
  assert.ok(script)
  return script.text
}

for(const width of [320,1280]){
  test(`前受の再照合 | 担当交替後に旧明細を隠し、原本の未解消理由を維持する（${width}px）`,async()=>{
    await withPreview('finance',width,async(page,snap)=>{
      await page.clock.install({time:new Date('2027-01-05T00:00:00Z')})
      await page.clock.pauseAt(new Date('2027-01-05T00:00:01Z'))
      await page.addScriptTag({content:await reassignment()})
      const status=page.getByRole('status'),button=page.getByRole('button')
      await expect(status).toContainText('複数の理由で保留')
      await button.click()
      await page.clock.runFor(400)
      await expect(status).not.toContainText('銀行明細を照合')
      await expect(status).toContainText('1,500円')
      await expect(page.locator('dl')).toContainText('900円')
      await page.evaluate(()=>document.dispatchEvent(new Event('reassign')))
      await expect(status).toContainText('入金記録を照合中')
      await expect(button).toBeDisabled()
      const old=/1,500円|900円|106円|400円|200円|DEMO-|exercise-reviewer|second-reviewer/
      await expect(page.locator('main')).not.toContainText(old)
      for(let i=0;i<2;i++){
        if(i)await button.click()
        await page.clock.runFor(400)
        await expect(status).toContainText('解消の記録を確認できません')
        for(const reason of ['異議申し立て','返金あり','過入金'])await expect(status).toContainText(reason)
        await expect(page.locator('main')).not.toContainText(old)
        await expect(page.locator('dl')).not.toContainText('円')
        await expect(page.locator('.settlement-due')).toHaveCount(0)
        await expect(button).toHaveText('最新の記録で再照合')
      }
      await snap('collection-reassigned')
    })
  })
  test(`前受の再照合 | 個別の理由と確認方法、複合保留、二重操作、読取中の切替（${width}px）`,async()=>{
    await withPreview('finance',width,async(page,snap)=>{
      await page.clock.install({time:new Date('2027-01-05T00:00:00Z')})
      await page.clock.pauseAt(new Date('2027-01-05T00:00:01Z'))
      const status=page.getByRole('status'),action=page.getByRole('button')
      const settings=page.getByText('照合の根拠',{exact:true})
      const example=page.getByRole('combobox',{name:'入金の確認例'})
      const choose=async(value:string)=>{
        if(!await example.isVisible())await settings.click()
        await example.selectOption(value)
      }
      const twice=async()=>{
        await expect(action).toHaveCount(1)
        await action.evaluate(e=>{const b=e as HTMLButtonElement;b.click();b.click()})
        await expect(action).toBeDisabled()
        await expect(status).toContainText('照合中')
        await expect(page.locator('.settlement-due')).toHaveCount(0)
      }
      await expect(status).toContainText('銀行明細を照合')
      await twice()
      await page.clock.runFor(400)
      await expect(status).toContainText('不一致のため保留')
      await twice()
      // The old example is about to report success. Its reply must be ignored.
      await choose('multiple')
      await page.clock.runFor(400)
      await expect(status).toContainText('複数の理由で保留')
      for(const reason of ['異議申し立て','返金あり','過入金','銀行明細を照合'])
        await expect(status).toContainText(reason)
      await expect(status).toContainText('入金 1,500円（依頼 1,394円を106円超過）')
      await expect(status).toContainText('返金 400円、異議 200円')
      await expect(page.locator('dl')).toContainText('返金・異議分を除く金額900円')
      await expect(page.locator('dl')).toContainText('未確認')
      await expect(action).toBeInViewport()
      await snap('collection-multiple',true)
      await twice()
      await page.clock.runFor(400)
      await expect(status).not.toContainText('銀行明細を照合')
      await expect(page.locator('dl')).toContainText('900円')
      for(const reason of ['異議申し立て','返金あり','過入金'])await expect(status).toContainText(reason)
      for(const [value,title,how] of [
        ['dispute','異議申し立て','対象額と審査結果'],['reversed','返金あり','返金額と返金日'],
        ['overpaid','過入金','入金依頼額と入金の合計'],['short','前受金が不足','入金済みの金額'],
      ]){
        await choose(value)
        await expect(status).toContainText('経理')
        await expect(status).toContainText(title)
        await expect(status).toContainText(how)
        await twice()
        await page.clock.runFor(400)
        await expect(status).toContainText(title)
        await expect(action).toHaveText('最新の記録で再照合')
        await expect(page.locator('.settlement-due')).toHaveCount(0)
      }
      await choose('error')
      await expect(action).toBeEnabled()
      await twice()
      await page.clock.runFor(400)
      await expect(status).toContainText('再照合を保留')
      await expect(page.locator('dl')).not.toContainText('円')
      await twice()
      await page.clock.runFor(400)
      await expect(status).toContainText('前受金を確認済み')
      await expect(action).toHaveCount(0)
      await expect(page.locator('body')).not.toContainText(/DEMO-ADV|exercise-reviewer|TEST-|合成例の読取失敗/)
    })
  })
  test(`前受の再照合 | 権限不足・担当不明・読取中の担当解除で明細と操作を隠す（${width}px）`,async()=>{
    await withPreview('finance',width,async(page,snap)=>{
      const html=await previewHtml('finance')
      for(const mode of ['denied','unassigned','revoked']){
        await page.setContent(html.replace('<html lang="ja">','<html lang="ja" data-restrict-settlement="'+mode+'">'))
        if(mode==='revoked')await page.getByRole('button',{name:'銀行明細と照合する'}).click()
        await expect(page.getByRole('status')).toContainText(mode==='denied'?'閲覧権限':'照合担当')
        await expect(page.getByRole('button')).toHaveCount(0)
        await expect(page.locator('details,dl,.settlement-line')).toHaveCount(0)
        await expect(page.locator('body')).not.toContainText(/紙カップ|円|DEMO-|在庫と保管料|exercise-reviewer/)
      }
      await snap('collection-restricted')
    })
  })
}

for(const width of [320,360,1280]){
  test(`前受金の照合で未着・不一致・再確認、補充と保管料の根拠が分かる（${width}px）`,async()=>{
    await withPreview('finance',width,async(page,snap)=>{
      const status=page.getByRole('status')
      await expect(status).toContainText('経理')
      await expect(status).toContainText('銀行明細を照合')
      await expect(page.locator('dl')).toContainText('未確認')
      await expect(page.locator('dl')).toContainText('1,394円')
      await expect(page.locator('dl')).toContainText('42円')
      await expect(page.getByRole('button')).toHaveCount(1)
      const start=page.getByRole('button',{name:'銀行明細と照合する'})
      await expect(start).toBeInViewport()
      await snap('pending')
      await page.keyboard.press('Tab')
      await expect(page.getByText('照合の根拠')).toBeFocused()
      await page.keyboard.press('Enter')
      await expect(page.getByText('決済手数料は顧客の前受金から差し引きません。')).toBeVisible()
      await page.keyboard.press('Enter')
      await page.keyboard.press('Tab')
      await expect(start).toBeFocused()
      await page.keyboard.press('Enter')
      await expect(status).toContainText('不一致のため保留')
      await expect(status).toContainText('再請求せず')
      await expect(page.locator('dl')).not.toContainText('0円')
      await expect(page.locator('dl')).toContainText('照合待ち')
      const retry=page.getByRole('button',{name:'最新の記録で再照合'})
      await expect(retry).toBeFocused()
      await snap('hold')
      await page.keyboard.press('Enter')
      await expect(status).toContainText('運営')
      await expect(status).toContainText('前受金を確認済み')
      await expect(status).toBeFocused()
      await expect(status).toContainText('工場の着金と校正')
      await expect(page.locator('dl')).toContainText('1,352円')
      await expect(page.getByText('納品後の残額')).toContainText('1,393円')
      await expect(page.getByRole('button')).toHaveCount(0)
      await snap('recovered')
      const warehouse=page.getByRole('region',{name:'在庫と保管料'})
      await expect(warehouse).toContainText('80個')
      await expect(warehouse).toContainText('1月5日までに補充を相談')
      await expect(warehouse).toContainText('1月13日から不足する見込み')
      await expect(warehouse).toContainText('100個追加するか、お客様に確認')
      const usage=warehouse.getByText('直近7日間の実消費は70個')
      const bill=warehouse.getByText('倉庫月報とお客様への請求額が一致')
      await expect(usage).toBeHidden()
      await expect(bill).toBeHidden()
      await page.keyboard.press('Tab')
      await page.keyboard.press('Tab')
      await expect(warehouse.getByText('補充案の根拠')).toBeFocused()
      await page.keyboard.press('Enter')
      await expect(usage).toBeVisible()
      await expect(usage).toContainText('出庫数は消費に含めません')
      await expect(warehouse.getByText('自動発注はしません')).toBeVisible()
      await page.keyboard.press('Tab')
      const source=warehouse.getByRole('combobox',{name:'根拠の確認例'})
      await expect(source).toBeFocused()
      await source.selectOption('reported')
      await expect(warehouse.getByText('同意済みの全拠点合計は30日あたり300個')).toBeVisible()
      await expect(warehouse).toContainText('お客様の申告による目安')
      await expect(usage).toHaveCount(0)
      await snap('reported',true)
      await source.selectOption('proxy')
      await expect(warehouse).toContainText('1月11日から不足する見込み')
      await expect(warehouse.getByText('出庫84個と同じペース')).toBeVisible()
      await expect(warehouse.getByText('発注の目安は1月3日でした')).toBeVisible()
      await expect(warehouse).toContainText('実消費は未確認')
      await snap('proxy',true)
      await source.selectOption('withdrawn')
      await expect(warehouse.getByText('使用量が不明です')).toBeVisible()
      await expect(warehouse).not.toContainText('不足する見込み')
      await expect(warehouse).not.toContainText('追加するか')
      await expect(warehouse).not.toContainText('84個')
      await expect(warehouse).not.toContainText('300個')
      await expect(warehouse).toContainText('欠品日、発注期限、補充量は不明')
      await snap('withdrawn',true)
      await source.selectOption('observed')
      await page.keyboard.press('Tab')
      await expect(warehouse.getByText('保管料の照合　407円')).toBeFocused()
      await page.keyboard.press('Enter')
      await expect(bill).toBeVisible()
      await expect(bill).toContainText('月末の90個は実測の2箱')
      await expect(warehouse.getByText('保管250円、入庫50円、出庫70円、税37円。')).toBeVisible()
      await expect(page.getByRole('button')).toHaveCount(0)
      await snap('warehouse',true)
      await page.keyboard.press('Enter')
      await expect(bill).toBeHidden()
    })
  })
}

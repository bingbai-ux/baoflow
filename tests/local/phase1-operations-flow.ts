import { expect, type Page, type TestInfo } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import type { SupabaseClient as DB } from '@supabase/supabase-js'
import { checkedTarget } from '../../scripts/local-supabase-target.cjs'
import type { OpsReport, Message, Ledger } from '../../src/lib/operations/records'

const uuid=randomUUID
async function value<T>(query:PromiseLike<{data:T;error:{message:string}|null}>){
  const r=await query
  if(r.error)throw Error(r.error.message)
  return r.data
}
async function blocked(query:PromiseLike<{error:{message:string}|null}>,pattern:RegExp){
  expect((await query).error?.message).toMatch(pattern)
}

export async function verifyOperations(page:Page,info:TestInfo,deal:string,admin:DB,staff:DB,colleague:DB,outsiders:DB[]) {
  checkedTarget(process.env)
  if(!/^bao-check-[a-f0-9]{12}$/.test(process.env.BAO_TEST_PROJECT||''))throw Error('Disposable database required')
  const entry=(db:DB,rev:number,p_entry:object,id=uuid())=>db.rpc('phase1_record_operation',{
    p_deal:deal,p_revision:rev,p_entry,p_request:id,
  })
  const day=(offset=0)=>new Date(Date.now()+9*3600000+offset*86400000).toISOString().slice(0,10)
  const details=(db:DB,prior:number|null=null)=>db.rpc('phase1_operation_case',{p_deal:deal,p_before:prior})
  const report=(db:DB,from=day(-1))=>db.rpc('phase1_operations_report',{p_from:from,p_through:day()})
  const messages=(db:DB)=>db.rpc('phase1_operation_messages',{p_deal:deal})
  const work={kind:'work',category:'quality',day:day(),minutes:'22',evidence:'SYNTH-CHECK'}
  const save=(db:DB,id:string)=>db.rpc('phase1_save_operation',{p_deal:deal,p_request:id,p_revision:0,p_entry:work})
  for(const db of outsiders){
    for(const call of [entry(db,0,work),save(db,uuid()),details(db),report(db),messages(db)])await blocked(call,/営業|permission|schema/i)
  }
  const before:OpsReport=await value(report(staff))
  expect((await value(details(staff))).minutes).toBeNull()
  await blocked(report(staff,day(-93)),/93日/)
  await blocked(entry(staff,0,{...work,day:day(1)}),/作成から本日/)
  await blocked(entry(staff,0,{...work,minutes:'0'}),/1分/)
  await blocked(entry(staff,0,{...work,actor:uuid()}),/形式/)
  const request=uuid()
  expect(await value(save(staff,request))).toMatchObject({saved:1,ledger:{revision:1,minutes:22,complete:false}})
  expect(await value(entry(staff,0,work,request))).toBe(1)
  await blocked(entry(staff,0,{...work,minutes:'21'},request),/一致しません/)
  await blocked(entry(staff,0,work),/更新されました/)
  await blocked(entry(staff,1,{...work,minutes:'1420'}),/24時間/)
  const first:Ledger=await value(details(staff))
  expect(first.minutes).toBe(22)
  const fix={...work,replaces:first.history[0].id,minutes:'18',evidence:'SYNTH-FIX'}
  await blocked(entry(colleague,1,fix),/自分/)
  await value(entry(staff,1,fix))
  expect(await value(save(staff,request))).toMatchObject({saved:1,ledger:{revision:2,minutes:18}})
  await blocked(save(colleague,request),/一致しません/)
  await blocked(entry(staff,2,fix),/自分/)
  const totals={kind:'reconcile',standard:'yes',complete:'yes',estimated:'2200',actual:'2330',additional:'0',storage:'0',evidence:'SYNTH-FINAL'}
  await blocked(entry(staff,2,{...totals,storage:'100'}),/内数/)
  await value(entry(staff,2,totals))
  expect((await value(details(staff))).complete).toBe(true)
  await value(entry(colleague,3,{...work,category:'regular',minutes:'8'}))
  const now:Ledger=await value(details(staff))
  expect(now.minutes).toBe(26)
  expect(now.complete).toBe(false)
  expect(now.history.at(-1)?.replaced).toBe(2)
  expect((await value(details(staff,2))).history).toHaveLength(1)
  const dialog=page.getByRole('dialog',{name:'社内の作業記録'})
  const open=async()=>{
    await page.goto('/deals/'+deal)
    await page.getByText('関連記録・履歴と書類',{exact:true}).click()
    await page.getByRole('button',{name:'作業時間・応答・原価を記録'}).press('Enter')
    await expect(dialog).toBeVisible()
  }
  await page.setViewportSize({width:390,height:844})
  await open()
  await expect(dialog).toContainText('担当者の累計　26分')
  await dialog.getByRole('button',{name:'作業時間を記録',exact:true}).click()
  await dialog.getByLabel('区分').selectOption('regular')
  await dialog.getByLabel('実作業（分）').fill('4')
  await dialog.getByLabel('対応内容').fill('SYNTHETIC-ONLY-OPS')
  await dialog.getByRole('button',{name:'社内記録を保存'}).press('Enter')
  await expect(dialog).toContainText('担当者の累計　30分')
  await dialog.getByRole('button',{name:'原価と工数を確認'}).click()
  await expect(dialog.getByLabel('実際の着地原価（円）')).toHaveValue('2330')
  await dialog.getByLabel('作業時間の確認').selectOption('yes')
  await dialog.getByLabel('確認の根拠・修正理由').fill('SYNTHETIC 正本で照合')
  page.once('dialog',d=>d.accept())
  const actions:string[]=[]
  const watch=(request:import('@playwright/test').Request)=>{
    if(request.headers()['next-action'])actions.push(request.method())
  }
  page.on('request',watch)
  await dialog.getByRole('button',{name:'社内記録を保存'}).click()
  await expect(dialog).toContainText('全員の記録を確認済み')
  await expect(dialog).toContainText('記録しました（履歴 6）')
  page.off('request',watch)
  expect(actions).toEqual(['POST'])
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  const incoming=uuid(),outgoing=uuid(),unrelated=uuid(),internal=uuid()
  const time=(minutes:number)=>new Date(Date.now()-minutes*60000).toISOString()
  await value(admin.from('deal_communications').insert([
    {id:incoming,deal_id:deal,channel:'email',author_role:'client',body:'SYNTH-INCOMING https://example.test/hidden\n到着予定 2027-02-03、数量100個',occurred_at:time(20)},
    {id:outgoing,deal_id:deal,channel:'email',author_role:'staff',body:'SYNTH-REPLY',occurred_at:time(1)},
    {id:unrelated,deal_id:deal,channel:'email',author_role:'staff',body:'SYNTH-EARLIER',occurred_at:time(32)},
    {id:internal,deal_id:deal,channel:'memo',author_role:'staff',body:'SYNTH-MEMO',occurred_at:time(10)},
  ]))
  const messagesNow:Message[]=await value(messages(staff))
  const stamp=(id:string)=>messagesNow.find(m=>m.id===id)?.stamp
  expect(stamp(internal)).toBeUndefined()
  const reply={kind:'reply',state:'matched',incoming,incomingVersion:stamp(incoming),outgoing,outgoingVersion:stamp(outgoing),evidence:'verified'}
  await blocked(entry(staff,6,{...reply,outgoing:unrelated,outgoingVersion:stamp(unrelated)}),/受信後/)
  await blocked(entry(staff,6,{...reply,outgoing:internal}),/受信後/)
  await blocked(entry(staff,6,{...reply,incomingVersion:'wrong'}),/受信記録が変わ/)
  const reportPage='/analytics/operations?from='+day(-1)+'&through='+day()
  await page.goto(reportPage)
  await expect(page.getByRole('heading',{name:'運用実績'})).toBeVisible()
  const fits=async()=>expect(await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)).toBeLessThanOrEqual(1)
  await page.getByRole('button',{name:'初回応答'}).click()
  await fits()
  await expect(page.getByText('未判定',{exact:false}).first()).toBeVisible()
  await page.getByLabel('営業開始').fill('09:00')
  await page.getByLabel('営業終了').fill('18:00')
  await page.getByLabel('対象期間の営業時間と休業日を確認しました').check()
  await page.getByRole('button',{name:'試算する'}).click()
  await page.locator('a[href*="source='+incoming+'"]').press('Enter')
  await expect(dialog).toBeVisible()
  await expect(dialog.locator('blockquote')).toContainText('SYNTH-INCOMING ［リンク省略］')
  await dialog.getByText('受信の要点と確認文案').press('Enter')
  await expect(dialog.getByText('納期・輸送 · 2行目')).toBeVisible()
  await expect(dialog.getByText('仕様・数量 · 2行目')).toBeVisible()
  await expect(dialog.getByText(/対象の仕様、数量と単位/)).toBeVisible()
  await expect(dialog.getByRole('button',{name:'翻訳案を取得'})).toHaveCount(0)
  await expect(dialog).not.toContainText('example.test/hidden')
  await fits()
  await dialog.getByLabel('対応状況').selectOption('matched')
  const pick=dialog.getByRole('combobox',{name:'最初の応答',exact:true})
  await expect(pick).not.toContainText('SYNTH-EARLIER')
  await pick.selectOption(outgoing)
  await dialog.getByLabel('確認の根拠・修正理由').fill('テスト応答を照合')
  page.once('dialog',d=>d.accept())
  await dialog.getByRole('button',{name:'社内記録を保存'}).click()
  await expect(dialog).toContainText('履歴 7')
  await page.keyboard.press('Escape')
  const measured:OpsReport=await value(report(staff))
  expect(measured.incoming.find(m=>m.id===incoming)?.review.state).toBe('matched')
  expect(JSON.stringify(measured)).not.toMatch(/SYNTH-INCOMING|SYNTH-REPLY|SYNTH-FINAL|SYNTHETIC-ONLY-OPS/)
  expect(measured.delivery.arrived).toBe(measured.costs.received)
  expect(measured.costs.withinTarget-before.costs.withinTarget).toBe(1)
  expect(measured.costs.complete-before.costs.complete).toBe(1)
  expect(Number(measured.costs.difference)-Number(before.costs.difference)).toBe(130)
  expect(measured.costs.storageCount-before.costs.storageCount).toBe(1)
  expect(measured.freight.orders).toBeGreaterThan(0)
  await value(admin.from('deal_communications').update({body:'SYNTH-CHANGED'}).eq('id',outgoing))
  const changed:OpsReport=await value(report(staff))
  expect(changed.incoming.find(m=>m.id===incoming)?.review.state).toBe('changed')
  await blocked(entry(staff,7,reply),/受信後/)
  await page.goto(reportPage)
  await page.getByRole('button',{name:'原価と紹介元'}).press('Enter')
  await expect(page.getByRole('heading',{name:'見積と実費の差'})).toBeVisible()
  await fits()
  await page.screenshot({path:info.outputPath('operations-costs.png'),animations:'disabled'})
  await page.getByRole('button',{name:'納期と品質'}).press('Enter')
  await expect(page.getByRole('heading',{name:'いつ届くか、遅れを早く伝えられたか'})).toBeVisible()
  const summary=page.getByText('予測の集計方法と遅れの内訳',{exact:true})
  await summary.press('Enter')
  await expect(page.getByText(/メールの到達やお客様の閲覧は未確認/)).toBeVisible()
  await fits()
  await page.screenshot({path:info.outputPath('operations-forecast.png'),animations:'disabled'})
  await summary.press('Enter')
  await page.setViewportSize({width:1366,height:900})
  await fits()
  await page.getByRole('button',{name:'作業と滞留'}).click()
  await fits()
  await page.screenshot({path:info.outputPath('operations.png'),animations:'disabled'})
  const factory=uuid()
  await value(admin.from('deal_communications').insert({id:factory,deal_id:deal,channel:'email',author_role:'factory',
    body:'您好\n预计到达 2027-02-03',occurred_at:time(5)}))
  await page.goto('/deals/'+deal+'?worklog=reply&source='+factory)
  await dialog.getByText('受信の要点と確認文案').press('Enter')
  await expect(dialog.getByText(/请告知目前的进度/)).toBeVisible()
  const getTranslation=dialog.getByRole('button',{name:'翻訳案を取得'})
  if(process.env.BAO_TEST_REVIEW==='fixture'){
    await expect(getTranslation).toBeDisabled()
    const consent=dialog.getByRole('checkbox',{name:/各話題の引用行/})
    await consent.check()
    await getTranslation.press('Enter')
    await expect(dialog.getByText('到着見込み 2027-02-03')).toBeVisible()
    await expect(consent).not.toBeChecked()
    await value(admin.from('deal_communications').update({body:'预计到达 2027-02-04'}).eq('id',factory))
    await consent.check()
    await getTranslation.press('Enter')
    await expect(dialog.getByRole('alert')).toContainText('変わりました')
    await expect(dialog.getByText('到着見込み 2027-02-03')).toHaveCount(0)
  }else{
    await expect(getTranslation).toHaveCount(0)
    await expect(dialog.getByText('この記録では外部AIを使いません。')).toBeVisible()
  }
  await expect(dialog.getByLabel('対応状況')).toHaveValue('')
  await expect(dialog.getByLabel('確認の根拠・修正理由')).toHaveValue('')
  await page.keyboard.press('Escape')
  expect((await value(details(staff))).revision).toBe(7)
}

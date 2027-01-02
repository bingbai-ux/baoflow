import { randomUUID } from 'node:crypto'
import type {DeliveryPlan} from '../src/lib/fulfillment/model'
import {shipmentTimestamp} from './local/production-dates'
import {measureTask} from './hq-five-counts'
import { expect, type Locator, type Page } from '@playwright/test'

const origin = 'http://127.0.0.1:3200'
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/
const steps = [
  ['import', 'food_filed', '食品届出の提出'],
  ['export', 'china_received', '中国物流拠点で受領'],
  ['export', 'export_cleared', '輸出許可'],
  ['international', 'international_departed', '国際輸送出発'],
  ['international', 'japan_arrived', '日本到着'],
  ['import', 'food_cleared', '食品届出の審査通過'],
  ['import', 'import_permit', '輸入許可'],
  ['domestic', 'out_for_delivery', '顧客への配送中'],
  ['domestic', 'carrier_delivered', '配送会社の配達完了'],
] as const

// Use the same page and identity. A change of width must never replay a write.
export async function withShipmentViewport(page: Page, phone: boolean, operation: () => Promise<void>) {
  if (!phone) return operation()
  const prior = page.viewportSize()
  if (!prior) throw Error('元の画面サイズを確認できません')
  const size = {width:390, height:844}
  try {
    await page.setViewportSize(size)
    expect(page.viewportSize()).toEqual(size)
    await operation()
  } finally {
    await page.setViewportSize(prior)
  }
}

export async function checkShipmentWidth(surface: Locator) {
  await expect(surface).toBeVisible()
  const fits = await surface.evaluate(el => {
    const visible = [el,...el.querySelectorAll('button,input,select,textarea,summary,a[href]')]
    return document.documentElement.scrollWidth <= innerWidth + 1 && el.scrollWidth <= el.clientWidth + 1 &&
      visible.every(node => {
        const box = node.getBoundingClientRect()
        return !box.width || (box.left >= -1 && box.right <= innerWidth + 1)
      })
  })
  expect(fits, '一覧・操作欄が画面の横幅に収まること').toBe(true)
}

type Plan = Pick<DeliveryPlan, 'id' | 'shipping_ref' | 'quantity' | 'cartons' | 'revision' | 'clearance_id'>
export type ShipmentMode = 'split' | 'direct'

// The staff and customer lists use the same creation order. Quantities
// distinguish the two journeys but never identify the selected consignment.
export function matchesShipment(plan: Plan, index: number, mode: ShipmentMode) {
  const larger = mode === 'direct' && index === 2
  return (mode === 'split' || mode === 'direct') && [0,1,2].includes(index) &&
    uuid.test(plan.id) && plan.shipping_ref.startsWith('SYN-') && uuid.test(plan.shipping_ref.slice(4)) &&
    plan.quantity === (larger ? 60 : 20) && plan.cartons === (larger ? 3 : 1)
}

export function matchesShipmentSet(plans: readonly DeliveryPlan[], mode: ShipmentMode) {
  return plans.length === 3 && new Set(plans.map(p => p.id)).size === 3 &&
    new Set(plans.map(p => p.shipping_ref)).size === 3 &&
    plans.every((p,i) => matchesShipment(p,i,mode) && p.method === 'sea')
}
type Report = {
  id: string, plan_id: string, leg_id: string, created_by: string, kind: string,
  occurred_at: string, reference: string, source: string, evidence: string
}
type Assigned = {
  mode?: ShipmentMode,
  reloadAfterSave?: boolean,
  reloadBeforeSave?: boolean,
  index: number, planned: readonly DeliveryPlan[], actorId: string | undefined,
  records: () => Promise<Report[] | null>
}

// Resolve each original plan and leg even when two loads look identical.
async function reports(assigned: Assigned, actor: string, kind: string, count: number) {
  const {planned,actorId} = assigned
  const rows = await assigned.records()
  if (!rows || rows.length !== count || new Set(rows.map(r => r.id)).size !== count) throw Error()
  return planned.slice(0,count).map(p => {
    const leg = p.legs.filter(l => l.segment === actor)
    const row = rows.find(r => r.plan_id === p.id)
    if (!row || !uuid.test(row.id) || leg.length !== 1 || !leg[0].live || leg[0].revoked ||
        !uuid.test(leg[0].id) || row.leg_id !== leg[0].id || row.kind !== kind || row.created_by !== actorId ||
        row.source !== 'Synthetic logistics proof' || row.evidence !== 'Synthetic verified custody record') throw Error()
    return row
  })
}

// 従来の代表1便に加え、指定時は分納・全量直送とも3便を照合する。
export async function recordShipment(
  page: Page, role: (name: string) => Promise<void>, orderId: string,
  plan: Plan, actor: string, kind: string, dispatchedAt: string, assigned?: Assigned,
): Promise<void> {
  const step = steps.find(([owner, event]) => actor === owner && kind === event)
  if (!step || process.env.BAO_TEST_STACK !== 'isolated' || process.env.NEXT_PUBLIC_APP_URL !== origin ||
      !/^bao-check-[a-f0-9]{12}$/.test(process.env.BAO_TEST_PROJECT || '') ||
      !process.env.NODE_OPTIONS?.includes('local-mailpit-fetch.cjs') || new URL(page.url()).origin !== origin ||
      !uuid.test(orderId) || (!assigned && !matchesShipment(plan,0,'split')))
    throw Error('専用環境の合成便と担当区間を確認できません')
  if (assigned) {
    if (assigned.reloadBeforeSave && assigned.reloadAfterSave) throw Error('保存前と保存後は同時に指定できません')
    const {planned,index,actorId,mode='split'} = assigned
    if (!actorId || !uuid.test(actorId) || !matchesShipment(plan,index,mode) || !matchesShipmentSet(planned,mode) ||
        planned[index].id !== plan.id || planned[index].shipping_ref !== plan.shipping_ref ||
        planned[index].clearance_id !== plan.clearance_id || plan.revision !== 1 ||
        new Set(planned.map(p => p.clearance_id)).size !== 3 ||
        planned.some(p => p.revision !== 1 || !p.clearance_id || !uuid.test(p.clearance_id) ||
          p.legs.filter(l => l.segment === actor).length !== 1 ||
          !p.legs.some(l => l.segment === actor && uuid.test(l.id) && l.live && !l.revoked)))
      throw Error('3便の出荷承認と担当者を確認できません')
  }

  return withShipmentViewport(page, actor === 'export', () =>
    recordEvent(page, role, orderId, plan, step, dispatchedAt, assigned))
}

async function recordEvent(page: Page, role: (name: string) => Promise<void>, orderId: string,
  plan: Plan, [actor, kind, title]: typeof steps[number], dispatchedAt: string, assigned?: Assigned) {
  let stage = '担当者のログイン'
  let submitted: {reference:string;when:number}|undefined
  try {
    await role(actor)
    if (new URL(page.url()).origin !== origin) throw Error('専用環境外')
    stage = '担当便の選択'
    const list = '/logistics/shipments'
    const before = assigned?.reloadBeforeSave === true
    const lost = assigned && (before || assigned.reloadAfterSave === true)
    if (lost && (assigned.index !== 1 || actor !== 'export' || kind !== 'china_received' ||
        assigned.mode === 'direct' || page.viewportSize()?.width !== 390)) throw Error()
    const entry = lost ? assigned.planned[0] : plan
    const path = `${list}/${orderId}?plan=${entry.id}`
    await expect(page).toHaveURL(origin + list)
    const finish=measureTask(page,actor+'-'+kind+(assigned?'-'+(assigned.index+1):''))
    const link = page.locator(`a.partner-order[href="${path}"]`).filter({ hasText: entry.shipping_ref })
    await expect(link).toContainText('・ ' + entry.quantity + '個')
    await checkShipmentWidth(link)
    await link.click()
    await expect(page).toHaveURL(origin + path)
    const view = page.getByRole('region', { name: '担当便の進み方', exact: true })
    const selected = view.getByLabel('便を選択')
    if (lost) {
      await expect(selected).toHaveValue(entry.id)
      await selected.selectOption(plan.id)
      await expect(page).toHaveURL(origin+path)
    }
    await expect(selected).toHaveValue(plan.id)
    await expect(view.getByRole('heading').filter({ hasText: plan.shipping_ref }))
      .toContainText(plan.shipping_ref + '・' + plan.quantity + '個・' + plan.cartons + '箱 ／ 船便')

    stage = '担当ごとの表示範囲'
    for (const [owner, marker] of [
      ['export', 'Synthetic export depot'], ['import', 'Synthetic manufacturer'],
      ['domestic', 'Synthetic domestic recipient'],
    ]) {
      if (actor === owner) await expect(view).toContainText(marker)
      else await expect(view).not.toContainText(marker)
    }

    stage = '実績の入力'
    const button = page.getByRole('button', { name: title + 'を記録', exact: true })
    const form = view.locator('form').filter({ has: button })
    await expect(form).toBeVisible()
    stage = '同じ実績の未登録と他便の原本'
    const prior = assigned ? await reports(assigned, actor, kind, assigned.index) : []
    // Use the same isolated clock and browser timezone as the factory.
    stage = '端末で実績時刻に達したこと'
    const stamp = await shipmentTimestamp(page, dispatchedAt)
    // Do not replace the stack's timestamp. EventEntry rejects even a
    // fractional lead over the browser clock. Wait only before the write.
    const {when,ahead}=await page.evaluate(local=>{
      const when=new Date(local).getTime()
      return {when,ahead:when-Date.now()}
    },stamp)
    if(!Number.isFinite(when)||ahead>1000)throw Error()
    if(ahead>0){
      await new Promise(resolve=>setTimeout(resolve,ahead+1))
      console.log('PASS HQ shipment / waited for actual browser time ms',ahead)
    }
    stage = '実績の入力'
    const reference = 'REF-' + randomUUID()
    await form.getByLabel('実際の日時（この端末の現地時間）').fill(stamp)
    await form.getByLabel('追跡番号・便名・許可番号など').fill(reference)
    await form.getByLabel('情報源・書類名').fill('Synthetic logistics proof')
    await form.getByLabel('確認した内容・証拠の管理番号').fill('Synthetic verified custody record')
    await form.getByRole('checkbox', { name: '予定ではなく、担当する便の実績を証拠と照合しました。' }).check()
    stage = '実績の入力欄の横幅'
    await checkShipmentWidth(view)
    stage = '記録の保存'
    if (page.url() !== origin + path) throw Error()
    await expect(selected).toHaveValue(plan.id)
    const actualTime=await form.getByLabel('実際の日時（この端末の現地時間）')
      .evaluate(node=>new Date((node as HTMLInputElement).value).getTime())
    if(actualTime!==when || !await page.evaluate(at=>at<=Date.now(),when))throw Error()
    submitted={reference,when}
    if (lost) {
      stage = before ? '第2便の記録を送信前に中断' : '第2便の記録後に応答だけを失う'
      // One request to the exact local page, with neither retries nor redirects.
      // The browser receives no result. Never read or replay a request body.
      const local = (url:URL) => url.href === origin+path
      let attempts=0,post=false,forwarded=false
      await page.route(local,async route=>{
        try {
          attempts++
          post=route.request().method()==='POST' && route.request().resourceType()==='fetch'
          if (post && !before) {
            const response=await route.fetch({maxRetries:0,maxRedirects:0})
            forwarded=response.ok()
            await response.dispose()
          }
        } finally { await route.abort('failed') }
      },before ? {} : {times:1})
      try {
        await button.click()
        await expect(view.getByRole('alert')).toContainText('保存結果は未確認です。',{timeout:15000})
      } finally {
        // Block any repeat attempt until the hold appears. Release for history reads only.
        if (before) await page.unroute(local)
      }
      expect(attempts).toBe(1)
      expect(post).toBe(true)
      expect(forwarded).toBe(!before)
      const original=await reports(assigned,actor,kind,before?1:2)
      expect(original.slice(0,1)).toEqual(prior)
      if (!before && (original[1].reference!==reference || Date.parse(original[1].occurred_at)!==when)) throw Error()
      stage='第1便のリンクを再読込しても第2便を保留'
      await page.reload()
      for (const readAgain of [false,true]) {
        const phase=readAgain?'再照会後':'再読込後'
        stage=phase+'の保留案内'
        if (readAgain) await view.getByRole('button',{name:'履歴を読み直す',exact:true}).click()
        await expect(view.getByRole('alert')).toContainText('元の受付は未確認です。再入力は保留中です。')
        stage=phase+'の便と元リンク'
        await expect(page).toHaveURL(origin+path)
        await expect(selected).toHaveValue(plan.id)
        await expect(selected).toBeDisabled()
        // A separate heading labels the next export task, even while disabled.
        stage=phase+'の便名と明細'
        const headings=view.getByRole('heading',{level:3})
        await expect(headings.filter({hasText:plan.shipping_ref+'・'}))
          .toContainText(plan.shipping_ref+'・'+plan.quantity+'個・'+plan.cartons+'箱 ／ 船便')
        await expect(headings.filter({hasText:entry.shipping_ref+'・'})).toHaveCount(0)
        stage=phase+'の再入力停止'
        await expect(view.locator('form :enabled')).toHaveCount(0)
        await expect(view.getByRole('status').filter({hasText:'記録しました。'})).toHaveCount(0)
        stage=phase+'の原本不変'
        expect(await reports(assigned,actor,kind,original.length)).toEqual(original)
        if (before) await expect(view.getByText(reference,{exact:true})).toHaveCount(0)
      }
      if (before) {
        stage='保留中の横幅と画面操作数'
        await checkShipmentWidth(view)
        await finish()
        console.log('PASS HQ reload / export phone link 1 selected 2 blocked before save, 1 unchanged, 2 held after refresh and history')
        return
      }
    } else {
      await button.click()
      await expect(view.getByRole('status').filter({hasText:'記録しました。'})).toBeVisible({timeout:15000})
    }

    stage = '保存した便の選択状態'
    await expect(selected).toHaveValue(plan.id)
    stage = '同じ実績を二度入力できないこと'
    await expect(button).toHaveCount(0)
    stage = '実績の履歴を表示'
    const history = view.locator('details').filter({has: page.locator('summary').filter({hasText:'確認した実績'})})
    await history.locator('summary').click()
    stage = '本人が入力した証拠番号'
    const report = history.locator('li').filter({has:page.getByText(reference,{exact:true})})
    await expect(report).toBeVisible()
    stage = '同じ便の実績名'
    await expect(report).toContainText(' ／ ' + title)
    if (assigned) {
      stage = '原本の便・担当区間・記録者・実績日時と他便の不変'
      const saved = await reports(assigned, actor, kind, assigned.index + 1)
      expect(saved.slice(0,assigned.index)).toEqual(prior)
      const actual = saved[assigned.index]
      if (actual.plan_id !== plan.id || actual.reference !== reference || Date.parse(actual.occurred_at) !== when)
        throw Error()
    }
    stage = '履歴の横幅'
    await checkShipmentWidth(view)
    if (lost) console.log('PASS HQ reload / export phone link 1 selected 2 saved once, 1 unchanged, 2 held after refresh and history, same proof')
    stage = '画面操作数'
    await finish()
  } catch {
    // Playwright のエラーにログイン時の入力や配送先を含めない。
    const desk=page.getByRole('region',{name:'担当便の進み方',exact:true})
    // A failed UI check never authorises resubmission. Observe just the
    // original row and a fixed category, without logging the response.
    let saved='not-sent'
    if(submitted){
      saved='unverified'
      if(assigned)try{
        const rows=await assigned.records()
        if(rows){
          const here=rows.filter(row=>row.plan_id===plan.id)
          saved=here.length===0?'absent':here.length===1 && here[0].kind===kind &&
            here[0].leg_id===assigned.planned[assigned.index].legs.find(l=>l.segment===actor)?.id && here[0].created_by===assigned.actorId &&
            here[0].reference===submitted.reference && Date.parse(here[0].occurred_at)===submitted.when?'recorded':'conflict'
        }
      }catch{saved='read-failed'}
    }
    const signals=await desk.evaluateAll(nodes=>nodes.map(el=>{
      const text=el.textContent||''
      const alert=el.querySelector('[role=alert]')?.textContent?.trim() || ''
      const message=['実際の日時を入力してください。','内容を確認してください。','実績日時を入力','結果が不明',
        '既に記録済み','最新の担当区間','検品と着金','数量・日付','同じ番号','先に必要','担当者だけ','この区間']
        .findIndex(needle=>alert.includes(needle))
      return [message,el.querySelectorAll('form :invalid').length,el.querySelectorAll('[role=alert]').length,
        ...['記録しました','実績日時','実際の日時','先に必要','結果が不明','できません','有効な担当','期限'].map(v=>Number(text.includes(v)))]
    }))
    throw Error(`${title}で「${stage}」を確認できません (${saved} / ${signals.join('/')})`)
  }
}

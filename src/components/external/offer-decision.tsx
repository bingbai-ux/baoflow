'use client'

// 再設計 工程4: 顧客がお見積に返事をする（数量を選んで承認 / 要望を書いて変更を依頼）。

import { useState, useTransition } from 'react'
import { decideOfferByCustomer } from '@/lib/actions/price-offer'
import { optionCaption, optionLine, priceUnit, selectedOfferGross, unitPrice, yen, type OfferItem } from '@/lib/process/offer-format'

export function OfferDecision({ token, items, taxRate }: { token: string; items: OfferItem[]; taxRate: number | null }) {
  const [pending, startTransition] = useTransition()
  const [choices, setChoices] = useState<Record<string, string>>(() => Object.fromEntries(items.filter(i => i.options.length === 1).map(i => [i.product_id, i.options[0].quote_id])))
  const [mode, setMode] = useState<'choose' | 'return'>('choose')
  const [comment, setComment] = useState('')
  const [saved, setSaved] = useState<string[]>([])
  const [done, setDone] = useState<'approve' | 'return' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const unselected = items.filter(i => !i.options.some(o => o.quote_id === choices[i.product_id]))
  const total = selectedOfferGross(items, choices, taxRate)
  const ready = total != null
  const submit = (decision: 'approve' | 'return') => { setError(null); startTransition(async () => {
    const r = await decideOfferByCustomer(token, decision, choices, comment)
    if (r.success) { setSaved(r.approvedIds ?? []); setDone(decision) } else setError(r.error || '記録できませんでした')
  }) }

  if (done) return <OfferDecisionResult items={items} taxRate={taxRate} decision={done} saved={saved} fresh/>
  return (
    <div className="mt-4">
      <ol aria-label="商品" className="space-y-2">
        {items.map((item, i) => (
          <li key={item.product_id} className="rounded-[16px] border border-[#E2E1DA] bg-white p-4">
            <p className="text-[14px] font-bold break-words"><span className="mr-2 tabular-nums text-[#84787D]">{i + 1}</span>{item.name}</p>
            {(item.production_days || item.shipping_mode) && <p className="mt-1 text-[12.5px] text-[#84787D] tabular-nums">{[item.production_days ? `製造日数 約${item.production_days}日` : null, item.shipping_mode === 'sea' ? '船便' : item.shipping_mode === 'air' ? '航空便' : null].filter(Boolean).join(' ・ ')}</p>}
            <fieldset disabled={pending} className="mt-2 min-w-0 space-y-1">
              <legend className="sr-only">{item.name} の数量</legend>
              {[...new Set(item.options.map(priceUnit))].map(unit => (
                <div key={unit ?? 'unknown'} className="space-y-1">
                {item.options.some(option => priceUnit(option) !== unit) &&
                  <p className="mt-2 text-[12px] text-[#84787D]">{unit ? unit + '単位' : '単位未確認'}</p>}
                {item.options.filter(o => priceUnit(o) === unit).map(o => {
                const on = choices[item.product_id] === o.quote_id
                return (
                  <label key={o.quote_id} className={`flex min-h-[44px] cursor-pointer flex-wrap items-center gap-x-3 gap-y-1 rounded-[12px] border px-3 py-2 text-[13px] tabular-nums ${on ? 'border-[#351E28] bg-[#FBFAF6] font-bold' : 'border-[#E2E1DA] bg-white'}`}>
                    <input type="radio" name={item.product_id} checked={on} onChange={() => setChoices(c => ({ ...c, [item.product_id]: o.quote_id }))} className="accent-[#351E28]" />
                    <span className="[overflow-wrap:anywhere]">{optionCaption(o)}</span><span>単価 {unitPrice(o.unit_jpy, priceUnit(o))}</span><span>小計 {yen(o.net_jpy)}</span><span className="ml-auto">税込 {yen(o.tax_jpy)}</span>
                  </label>
                )
                })}
                </div>
              ))}
            </fieldset>
          </li>
        ))}
      </ol>
      {error && <p role="alert" className="mt-3 rounded-[16px] border-[1.5px] border-[#FF5C34] bg-[#FFD8C2] p-3 text-[13px] text-[#B03616]">{error}</p>}
      {mode === 'choose' ? (
        <div className="offer-total mt-4 flex flex-wrap items-center gap-3">
          {!ready && <p aria-live="polite">{unselected.length > 0 ? `あと${unselected.length}商品、数量をお選びください。` : '金額・数量・税率の確認が必要です。担当者へご連絡ください。'}</p>}
          <p className="mr-auto text-[14px]">合計（税込） <span className="text-[24px] font-extrabold tabular-nums">{ready ? yen(total) : '—'}</span></p>
          <button type="button" disabled={pending} onClick={() => setMode('return')} className="min-h-[48px] rounded-full border border-[#E2E1DA] bg-white px-5 text-[14px] font-bold text-[#351E28] hover:bg-[#FBFAF6] disabled:opacity-60">変更を依頼する</button>
          <button type="button" disabled={pending || !ready} onClick={() => submit('approve')} className="min-h-[48px] rounded-full bg-[#E9F056] px-6 text-[15px] font-extrabold text-[#666C14] hover:brightness-95 disabled:opacity-40">{pending ? '送信しています…' : 'この内容で承認する'}</button>
        </div>
      ) : (
        <div className="mt-4 rounded-[16px] border border-[#E2E1DA] bg-white p-4">
          <label className="block text-[12.5px] text-[#84787D]">変更したい内容（数量・仕様・価格など）
            <textarea value={comment} onChange={e => setComment(e.target.value)} rows={4} maxLength={2000} className="mt-1 w-full rounded-[12px] border border-transparent bg-[#EFEFEA] p-3 text-[14px] text-[#351E28] outline-none focus:border-[#351E28]" /></label>
          <div className="mt-3 flex flex-wrap justify-end gap-2">
            <button type="button" disabled={pending} onClick={() => setMode('choose')} className="min-h-[48px] rounded-full border border-[#E2E1DA] bg-white px-5 text-[14px] font-bold text-[#351E28]">もどる</button>
            <button type="button" disabled={pending || !comment.trim()} onClick={() => submit('return')} className="min-h-[48px] rounded-full bg-[#351E28] px-6 text-[14px] font-bold text-[#C9A2B8] hover:brightness-95 disabled:opacity-40">{pending ? '送信しています…' : 'この内容で変更を依頼する'}</button>
          </div>
        </div>
      )}
    </div>
  )
}


// The same saved numbers and next step appear immediately and after reload.
export function OfferDecisionResult({items,taxRate,decision,saved,fresh=false}:{
  items:OfferItem[];taxRate:number|null;decision:'approve'|'return';saved:string[];fresh?:boolean
}) {
  const approved = decision==='approve'
  const selected = items.map(item=>({item,options:item.options.filter(x=>saved.includes(x.quote_id))}))
  const matched = approved && saved.length===items.length && selected.every(s=>s.options.length===1)
  const total = matched ? selectedOfferGross(items,Object.fromEntries(selected.map(s=>
    [s.item.product_id,s.options[0].quote_id])),taxRate) : null
  return (
    <div className="mt-4 space-y-3 [overflow-wrap:anywhere]">
      <div role="status" className="rounded-[16px] bg-[#D7EFFF] p-4 text-[14px] text-[#33566F]">
        <p className="font-bold">{approved ? fresh ? 'ご承認を受け付けました。' : 'このお見積は承認済みです。' : '変更のご依頼を受け付けました。'}</p>
        {matched && <>
          <ul className="my-3 space-y-2">{selected.map(({item,options})=>
            <li key={item.product_id} className="text-[13px]">{item.name}<br/><strong>{optionCaption(options[0])}</strong></li>)}</ul>
          <p className="flex flex-wrap items-baseline justify-between gap-1 border-t border-current/20 pt-2">合計（税込）
            <strong className="text-[21px] tabular-nums">{total==null ? "金額未確認" : yen(total)}</strong>
          </p>
        </>}
        <p className="mt-2 text-[13px]">{approved ? total==null
          ? matched ? '合計を確認できません。金額はBAOの担当者にご確認ください。' : '承認した明細を確認できません。再度承認せず、ページを開き直してください。'
          : '次はBAOが請求書を用意します。届いたら内容をご確認ください。'
          : 'BAOが変更内容を確認します。担当者からの連絡をお待ちください。'}</p>
      </div>
      <details className="rounded-[16px] border border-[#E2E1DA] bg-white px-4 text-[13px]" open={!approved || total==null}>
        <summary className="min-h-[44px] cursor-pointer py-3 font-bold">提示された数量と単価を見る</summary>
        <ol aria-label="商品" className="space-y-3 pb-4">
          {items.map(item=><li key={item.product_id}>
            <p className="font-bold">{item.name}</p>
            <ul className="mt-1 space-y-1">{item.options.map(x=>
              <li key={x.quote_id} className="rounded-[12px] bg-[#FBFAF6] px-3 py-2 tabular-nums">
                {optionLine(x)}{saved.includes(x.quote_id) && <strong className="block text-[#33566F]">承認済み</strong>}
              </li>)}</ul>
          </li>)}
        </ol>
      </details>
    </div>
  )
}

'use client'

import { factoryTask, type FactoryStep } from '@/lib/factory-workflow/work'
import { orderUnit } from '@/lib/factory-workflow/order-unit'
import { sharedFields } from '@/lib/process/package-spec'

import { useRef, useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { useWorkflowRequest } from '@/lib/hooks/use-workflow-request'
import { factoryWorkflowCommand } from '@/lib/actions/factory-workflow'
import { formatUsdUnits, usdUnits, type FactoryWorkflowContext } from '@/lib/factory-workflow/types'
import { factoryProgress } from '@/lib/factory-workflow/next-action'
import { useFactoryMessage, useFactoryText } from '@/lib/hooks/use-factory-text'

const emptyPayment = { amount: '', date: '', reference: '' }

export function FactoryWorkflowPanel({ context: c, factoryStep }: {context: FactoryWorkflowContext;factoryStep?: FactoryStep}) {
  const router = useRouter()
  const t = useFactoryText()
  const unit = orderUnit(c.order.snapshot)
  const request = useWorkflowRequest(`factory-production:${c.order.id}`, 'factory_workflow', c.order.id)
  const staff = c.actor_role === 'staff'
  const latest = c.terms[0]
  const action = factoryStep ? factoryTask(factoryStep) : null
  const active = c.order.status === 'ordered' && factoryStep !== 'history'
  const bankPresent = !!c.registered_bank.data?.raw?.trim()
  const [refreshing, startRefresh] = useTransition()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useFactoryMessage()
  const [success, setSuccess] = useFactoryMessage()
  const [mode, setMode] = useState<string>(latest?.payment_mode || '')
  const [upfront, setUpfront] = useState(latest?.upfront_usd || '')
  const [balance, setBalance] = useState<string>(latest?.balance_due || '')
  const [days, setDays] = useState(latest?.lead_days.toString() || '')
  const [note, setNote] = useState('')
  const [evidence, setEvidence] = useState('')
  const [checked, setChecked] = useState(false)
  // 分割送金の明細は選択中の1件にだけ紐づける。確認チェックは再利用しない。
  const [payments, setPayments] = useState<Record<string, typeof emptyPayment>>({})
  const [report, setReport] = useState('')
  const paymentId = staff ? 'transfer' : report
  const { amount, date, reference } = payments[paymentId] ?? emptyPayment
  function updatePayment(field: keyof typeof emptyPayment, value: string) {
    setChecked(false)
    setPayments(prev => ({ ...prev, [paymentId]: { ...(prev[paymentId] ?? emptyPayment), [field]: value } }))
  }
  // 着金と着手は別の事実。着金日や条件の補足を開始記録に転記しない。
  const [startDate, setStartDate] = useState('')
  const [startNote, setStartNote] = useState('')
  const notice = useRef<HTMLDivElement>(null)
  const { terms, confirmed, sent, pending, canStart, transferOutstanding, earliestStart, receiptIsLatest, reflected, next } = factoryProgress(c)
  const selectedReport = pending.find(r => r.id === report)
  const limit = staff && terms ? usdUnits(terms.total_usd) - sent : selectedReport?.remaining
  const amountUnits = /^[0-9]+([.][0-9]{1,4})?$/.test(amount) ? usdUnits(amount) : null
  const amountError = !amount || limit == null ? ''
    : amountUnits == null ? t('半角数字で小数点以下4桁まで入力してください。', '请使用半角数字，最多保留四位小数。')
    : amountUnits > 0 && amountUnits <= limit ? ''
    : staff ? `0を超え、合意総額の未記録分 USD ${formatUsdUnits(limit)} 以内の金額を入力してください。`
    : t('0を超え、この送金の未確認額以内の金額を入力してください。', '金额须大于 0 且不能超过此笔汇款待确认金额。')
  const beforeTransfer = !!selectedReport && !!date && date < selectedReport.sent_on
  const tooEarly = !!startDate && !!earliestStart && startDate < earliestStart
  const blocked = !unit || busy || refreshing || !request.ready || !!request.recovered || !active
  const paymentBlocked = blocked || !checked || limit == null || !amount || !!amountError || beforeTransfer
  const canRecord = staff ? transferOutstanding : pending.length > 0
  const primaryPayment = factoryStep==='receipt' || c.production || (staff ? next === 'transfer' : next === 'receipt')
  const paymentNames = {
    full_prepaid: t('全額前払', '全额预付'),
    partial_prepaid: t('一部前払', '部分预付'),
    postpaid: t('納品後払', '交货后付款'),
  }

  async function run(operation: string, input: Record<string, unknown>) {
    if (blocked) return
    setBusy(true)
    setError('')
    setSuccess('')
    try {
      const key = await request.requestId({ operation, input })
      const r = await factoryWorkflowCommand(key, c.order.id, operation, input)
      if (r.error) {
        if (r.canCorrect) request.complete()
        setError(r.error + (r.canCorrect ? '。入力を訂正して保存できます' : ''),
          r.errorZh || '无法确认是否已保存。请核对条款、银行信息和权限，使用相同内容重试。')
        return
      }
      request.complete()
      if (operation === 'report_transfer') setSuccess('送金実施の記録を保存しました。工場の着金確認をお待ちください')
      else if (operation === 'ack_receipt') setSuccess('工場の着金確認を保存しました。', '工厂到账记录已保存。')
      else if (operation === 'start_production') setSuccess('工場の製造開始を記録しました。営業が案件工程を確認します', '开工记录已保存。BAO 将确认订单进度。')
      else setSuccess('記録を保存しました。', '记录已保存。')
      setChecked(false)
      if (operation === 'report_transfer' || operation === 'ack_receipt') {
        setPayments(prev => ({ ...prev, [paymentId]: emptyPayment }))
        setReport('')
      }
      startRefresh(() => router.refresh())
    } catch (e) {
      setError(e instanceof Error ? e.message : '保存を確認できません', '无法确认是否保存成功。请核对记录后重试。')
    } finally {
      setBusy(false)
      notice.current?.focus()
    }
  }

  const instruction = {
    propose: t('工場が製造日数と支払条件を提示', '工厂提交生产周期和付款条件'),
    agree: t('営業が最終条件と振込先を確認', '等待 BAO 核对条款和收款账户'),
    transfer: t('営業が前払分の送金を記録', '等待 BAO 登记预付款汇款记录'),
    receipt: t('工場が銀行明細で着金を確認', '工厂核对银行流水，登记实际到账'),
    start: t('工場が実際の製造開始日を記録', '工厂登记实际开工日期'),
    reflect: t('営業が各工場の開始記録を確認', 'BAO 核实各工厂的开工记录'),
    started: t('製造開始の記録済み', '已登记开工'),
    cancelled: t('取消済み・履歴のみ', '订单已取消，仅可查看历史记录'),
    check: t('記録の確認が必要です。再読み込みし、営業に確認してください。', '无法确认记录，请刷新后联系 BAO。'),
  }[next]

  const bank = (
    <details className="factory-history">
      <summary>{t('登録銀行情報・出所を確認', '核对收款账户和信息来源')}</summary>
      <p>{c.registered_bank.source} / {t('工場登録情報更新', '工厂信息更新时间')} {c.registered_bank.updated_at}</p>
      <p className="whitespace-pre-wrap">{c.registered_bank.data?.raw || t('登録原文がありません。口座を推測せず営業担当へ確認してください。', '暂无原始记录，请联系 BAO 确认收款账户。')}</p>
      <p>{t('銀行情報の登録・差替えや送金はこの画面では行えません。', '此处无法添加或更改银行信息，也不会执行转账。')}</p>
    </details>
  )
  const shown = terms || latest
  const conditions = shown && (
    <div className="factory-conditions">
      <p>{paymentNames[shown.payment_mode]} · {t('前払', '预付')} USD {shown.upfront_usd} / {t('総額', '总额')} USD {shown.total_usd}</p>
      <p>{t('残金期限', '尾款支付时间')} {shown.balance_due === 'before_shipment' ? t('出荷前', '发货前') : t('納品後', '交货后')} · {t('製造', '生产周期')} {shown.lead_days}{t('暦日', '个自然日')}</p>
      <p className="whitespace-pre-wrap">{shown.note}</p>
    </div>
  )

  const proposal = (
    <form className="factory-task" onSubmit={e => {
      e.preventDefault()
      void run('propose_terms', {
        total_usd: c.order.factory_total_usd, upfront_usd: upfront, payment_mode: mode, balance_due: balance,
        lead_days: days, note, expected_bank: c.registered_bank,
      })
    }}>
      <p>{t('総額は発注書と同額です。変更が必要なら営業へ見積・発注の改訂を依頼してください。', '总额与订单一致。如需修改，请联系 BAO 更新报价和订单。')}</p>
      <label>{t('支払方法', '付款方式')}
        <select required value={mode} onChange={e => setMode(e.target.value)}>
          <option value="">{t('選択してください', '请选择')}</option>
          {Object.entries(paymentNames).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
        </select>
      </label>
      <label>{t('製造前に必要な着金額（USD・後払は0を明示）', '开工前应到账金额（USD，后付请填 0）')}
        <input required inputMode="decimal" pattern="[0-9]+([.][0-9]{1,4})?" value={upfront} onChange={e => setUpfront(e.target.value)}/>
      </label>
      <label>{t('残金の支払時期', '尾款支付时间')}
        <select required value={balance} onChange={e => setBalance(e.target.value)}>
          <option value="">{t('選択してください', '请选择')}</option>
          <option value="before_shipment">{t('出荷前', '发货前')}</option>
          <option value="after_delivery">{t('納品後', '交货后')}</option>
        </select>
      </label>
      {mode === 'full_prepaid' && <p>{t('全額前払は、発注総額を入力し、出荷前を選びます。', '全额预付请填写订单总额，选择发货前。')}</p>}
      {mode === 'postpaid' && <p>{t('納品後払は、前払額に0を入力し、納品後を選びます。', '交货后付款请填写 0，选择交货后。')}</p>}
      <label>{t('製造に必要な日数（暦日）', '生产周期（自然日）')}
        <input required type="number" min="1" max="365" value={days} onChange={e => setDays(e.target.value)}/>
      </label>
      <label>{t('条件・確認事項', '条款及注意事项')}
        <textarea maxLength={2000} value={note} onChange={e => setNote(e.target.value)}/>
      </label>
      <p>{t('登録銀行原文が必要です。未登録・変更がある場合は営業へ確認してください。', '需有已登记的银行原始信息。若缺失或变更，请联系 BAO。')}</p>
      <button disabled={blocked || !bankPresent}>{t('この最終条件を営業へ提示する', '提交最终条款给 BAO')}</button>
    </form>
  )

  const payment = terms && active && canRecord && (
    <form className="factory-task" onSubmit={e => {
      e.preventDefault()
      if (paymentBlocked) return
      void run(staff ? 'report_transfer' : 'ack_receipt', staff
        ? { amount_usd: amount, sent_on: date, reference, sent_confirmed: checked }
        : { report_id: report, amount_usd: amount, received_on: date, bank_reference: reference, bank_confirmed: checked })
    }}>
      {staff && <h3>営業の手動送金実施記録</h3>}
      <dl className="factory-credit">
        <div><dt>{t('着金確認済み', '已确认到账')}</dt><dd>USD {formatUsdUnits(confirmed)}</dd></div>
        <div><dt>{c.production ? t('合意総額', '订单总额') : t('製造前に必要', '开工前应到账')}</dt>
          <dd>USD {c.production ? terms.total_usd : terms.upfront_usd}</dd>
        </div>
      </dl>
      {staff && <p>送金実施の記録だけを保存します。銀行への送金は行われません。</p>}
      {!staff && <label>{t('営業の送金記録', 'BAO 汇款记录')}
        <select required value={report} disabled={busy || refreshing} onChange={e => {
          setReport(e.target.value)
          setChecked(false)
        }}>
          <option value="">{t('照合する送金を選択', '请选择汇款记录')}</option>
          {pending.map(r => <option key={r.id} value={r.id}>
            {r.sent_on} · USD {r.amount_usd}{pending.length > 1 && ` · ${r.reference}`}
          </option>)}
        </select>
      </label>}
      {!staff && !selectedReport
        ? <p>{t('銀行明細と一致する送金を選ぶと、着金の入力欄が開きます。', '选择与银行流水相符的汇款后，即可填写到账信息。')}</p>
        : <>
          {selectedReport && <p id="receipt-remaining" aria-live="polite">
            <span className="block break-all">{t('送金番号', '汇款编号')} {selectedReport.reference}</span>
            {t('この送金の未確認額', '此笔汇款待确认金额')} <strong>USD {formatUsdUnits(selectedReport.remaining)}</strong>
          </p>}
          <label>{staff ? '実施した送金額' : t('銀行で確認した着金額', '银行实际到账金额')}（USD）
            <input required inputMode="decimal" pattern="[0-9]+([.][0-9]{1,4})?" value={amount}
              disabled={blocked} aria-invalid={!!amountError}
              aria-describedby={amountError ? 'payment-limit' : selectedReport ? 'receipt-remaining' : undefined}
              onChange={e => updatePayment('amount',e.target.value)}/>
          </label>
          {amountError && <p role="alert" id="payment-limit">{amountError}</p>}
          <label>{staff ? '送金実施日' : t('銀行着金日', '银行到账日期')}
            <input required type="date" value={date} min={selectedReport?.sent_on} disabled={blocked}
              aria-invalid={beforeTransfer} aria-describedby={beforeTransfer ? 'receipt-date' : undefined}
              onChange={e => updatePayment('date',e.target.value)}/>
          </label>
          {beforeTransfer && <p id="receipt-date" role="alert">{t('送金日以降の着金日を入力してください。', '到账日期不能早于汇款日期。')}</p>}
          <label>{staff ? '送金証跡の一意な番号' : t('着金明細の一意な番号', '到账流水号（不可重复）')}
            <input required maxLength={500} value={reference} disabled={blocked}
              onChange={e => updatePayment('reference',e.target.value)}/>
          </label>
          <label className="verify">
            <input type="checkbox" disabled={blocked} checked={checked} onChange={e => setChecked(e.target.checked)}/>
            {staff ? '実際に手動送金を実施し証跡を確認した' : t('自社銀行明細で実際の着金を確認した', '已在本厂银行流水中核实实际到账')}
          </label>
          <p>{t('手数料や通貨換算を推測せず、未記録の実額だけ入力してください。', '仅填写尚未登记的实际金额。请勿估算手续费或汇率。')}</p>
          <button disabled={paymentBlocked}>
            {staff ? '送金実施を記録する' : t('銀行着金を確認して記録する', '确认并登记到账')}
          </button>
        </>}
    </form>
  )

  const waiting = active && !c.production && next !== 'check' && (action ? !action.mine : staff
    ? next === 'propose' || next === 'receipt' || next === 'start'
    : next === 'agree' || next === 'transfer')

  return (
    <div className="factory-flow" aria-busy={busy || refreshing || (!request.ready && !request.error)}>
      <section className="factory-turn" aria-label={t('工場発注の次の対応', '订单下一步')}>
        <p>{c.order.order_no} · {c.order.quantity.toLocaleString('ja-JP')}{unit ? t(unit.ja, unit.zh) : <strong role="alert">{t('単位未確認。営業へご確認ください', '单位待确认，请联系 BAO')}</strong>} · USD {c.order.factory_total_usd}</p>
        <h2>{c.order.snapshot.item_name || t('発注商品', '订单商品')}</h2>
        {c.order.snapshot.spec_revision?<details><summary className="cursor-pointer py-3">{t('発注時の仕様を確認','查看订单规格')}</summary>
          {sharedFields(c.order.snapshot,t('ja','zh')==='ja'?'ja':'zh').map((line,i)=><p className="break-words" key={i}>{line}</p>)}
        </details>:null}
        {staff && <p>担当工場　{c.factory_name}</p>}
        <strong>{action && !c.production ? t(action.ja,action.zh) : instruction}</strong>
        {waiting && <p>{t('相手の記録を待っています。', '正在等待对方登记。')} <button type="button" disabled={refreshing} onClick={() => startRefresh(() => router.refresh())}>
          {refreshing ? t('確認中…', '正在刷新…') : t('最新の状態を確認', '刷新进度')}
        </button></p>}
        {(c.production || c.order.expected_delivery_date) && <p>
          {c.production && <span>{t('製造完了予定', '预计完工')} {c.production.expected_completion_on}　</span>}
          {c.order.expected_delivery_date && <span>{t('顧客希望納期', '客户期望交货日期')} {c.order.expected_delivery_date}</span>}
        </p>}
      </section>

      <div className="factory-feedback" tabIndex={-1} ref={notice}>
        {(error || request.error) && <p role="alert">{error || t(request.error || '', '无法确认上次保存结果，请重新加载。')}</p>}
        {(success || request.recovered) && <p role="status">
          {success || t('前回の保存結果が見つかりました。条件・履歴を確認してください。', '已找到上次保存结果，请核对条款和记录。')}
          {request.recovered && <button type="button" onClick={() => { request.complete(); router.refresh() }}>
            {t('保存済み履歴を確認して続ける', '已核对记录，继续')}
          </button>}
        </p>}
        {!request.ready && !request.error && <p role="status">{t('前回の保存結果を確認中…', '正在核对上次的保存结果…')}</p>}
      </div>

      {active && !c.agreement && !bankPresent &&
        <p role="alert">{t('登録銀行情報がありません。口座の登録元を営業と確認してください。', '缺少收款账户信息，请联系 BAO 确认。')}</p>}
      {shown && !c.agreement && <section className="factory-terms">
        <h3>{t(`営業確認待ち条件 第${shown.version}版`, `第 ${shown.version} 版条款，等待 BAO 确认`)}</h3>
        {conditions}
      </section>}

      {active && !c.agreement && !staff && (latest
        ? <details className="factory-history"><summary>{t('条件を修正して再提示', '修改并重新提交条款')}</summary>{proposal}</details>
        : proposal)}

      {active && !c.agreement && staff && latest && <>
        {bank}
        <form className="factory-task" onSubmit={e => {
          e.preventDefault()
          void run('agree_terms', { terms_id: latest.id, expected_terms: latest, bank_verified: checked, bank_evidence: evidence, note })
        }}>
          <h3>最終条件と銀行の照合・同意</h3>
          <label>銀行登録元を照合した根拠（工場には非公開）
            <textarea required maxLength={2000} value={evidence} onChange={e => setEvidence(e.target.value)}/>
          </label>
          <label>取引条件への同意根拠
            <textarea required maxLength={2000} value={note} onChange={e => setNote(e.target.value)}/>
          </label>
          <label className="verify">
            <input type="checkbox" checked={checked} onChange={e => setChecked(e.target.checked)}/>
            登録銀行の原文・出所を照合した
          </label>
          <p>上の条件版と銀行照合チェックが必要です。同意後の条件訂正は新見積・発注の整理が必要です。</p>
          <button disabled={blocked || !checked || !bankPresent}>この条件と銀行確認を記録する</button>
        </form>
      </>}

      {c.production && staff && <div className="factory-task">
        <p>工場記録　開始 {c.production.started_on} / 完了予定 {c.production.expected_completion_on}</p>
        {reflected ? <p>案件への製造開始反映済みです。</p> : <>
          <button disabled={blocked || c.deal_status !== 'data_confirmed'} onClick={() => void run('advance_production', {})}>
            全工場の開始を確認して案件工程へ反映
          </button>
          <p>入稿確認済みで、全有効発注の工場開始記録がある場合だけ反映できます。</p>
        </>}
      </div>}

      {primaryPayment && payment}
      {terms && active && !c.production && !staff && next !== 'check' && (!factoryStep || factoryStep==='start') && (
        canStart ? <form className="factory-task" onSubmit={e => {
          e.preventDefault()
          if (tooEarly || !startDate || !startNote.trim()) return
          void run('start_production', { started_on: startDate, note: startNote })
        }}>
          <label>{t('実際の製造開始日', '实际开工日期')}
            <input type="date" required value={startDate} min={earliestStart}
              aria-invalid={tooEarly} aria-describedby="production-start-help"
              onChange={e => setStartDate(e.target.value)}/>
          </label>
          <p id="production-start-help" role={tooEarly ? 'alert' : undefined}>
            {t(`${receiptIsLatest ? '最終着金日' : '条件の合意日'}（${earliestStart}）以降に、実際に製造を始めた日を入力してください。`,
              `实际开工日期不能早于${receiptIsLatest ? '最后到账日期' : '条款确认日期'}（${earliestStart}）。`)}
          </p>
          <label>{t('開始の確認根拠', '开工凭据说明')}
            <textarea required maxLength={2000} value={startNote} onChange={e => setStartNote(e.target.value)}/>
          </label>
          <button disabled={blocked || tooEarly || !startDate || !startNote.trim()}>{t('製造開始を記録する', '登记开工')}</button>
        </form> : <p className="factory-future">
          {t('前払金の着金確認後に、製造開始を記録できます。', '确认预付款到账后即可登记开工。')}
          <button type="button" disabled>{t('製造開始を記録する', '登记开工')}</button>
        </p>
      )}
      {!primaryPayment && payment && <details className="factory-history">
        <summary>{staff ? '送金を追加で記録' : t('追加の着金を確認', '核实其他到账记录')}</summary>
        {payment}
      </details>}

      {terms && <details className="factory-history">
        <summary>{t(`合意済み条件 第${terms.version}版`, `已确认条款 第 ${terms.version} 版`)}</summary>
        {conditions}
      </details>}
      {!(active && staff && !c.agreement && latest) && bank}
      <details className="factory-history">
        <summary>{t('送金・着金履歴', '汇款与到账记录')} （{c.transfers.length} / {c.acknowledgments.length}）</summary>
        <p>{t('担当工場', '工厂')} {c.factory_name}</p>
        {terms && <p>{t('工場着金確認済み', '已确认到账')} USD {formatUsdUnits(confirmed)} / {t('製造前必要額', '开工前应到账')} USD {terms.upfront_usd}</p>}
        {c.transfers.map(r => <p key={r.id}>{t('営業送金記録', 'BAO 汇款')} {r.sent_on} · USD {r.amount_usd} · {r.reference}</p>)}
        {c.acknowledgments.map(r => <p key={r.id}>{t('工場着金確認', '工厂到账')} {r.received_on} · USD {r.amount_usd} · {r.bank_reference}</p>)}
        {!c.transfers.length && <p>{t('送金記録はありません。', '尚无汇款记录。')}</p>}
        {c.production && <p>{t('製造開始日', '开工日期')} {c.production.started_on}</p>}
      </details>
    </div>
  )
}

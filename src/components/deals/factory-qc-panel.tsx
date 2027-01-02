'use client'
/* Private authenticated media uses short-lived URLs; Next image caching is inappropriate. */
/* eslint-disable @next/next/no-img-element */
import { useState, useTransition } from 'react'
import Link from 'next/link'
import { visibleQc } from '@/lib/factory-workflow/qc-snapshot'
import { factoryTask, type FactoryStep } from '@/lib/factory-workflow/work'
import { orderUnit } from '@/lib/factory-workflow/order-unit'
import { qcProgress } from '@/lib/factory-workflow/next-action'
import { useFactoryMessage, useFactoryText } from '@/lib/hooks/use-factory-text'
import {useRouter} from 'next/navigation'
import {createClient} from '@/lib/supabase/client'
import {useWorkflowRequest} from '@/lib/hooks/use-workflow-request'
import {registerFactoryQcUpload,factoryQcCommand} from '@/lib/actions/factory-qc'
import {qcKindNames,validQcBytes,type QcContext,type QcKind} from '@/lib/factory-workflow/qc-types'
import type {FactoryWorkflowContext} from '@/lib/factory-workflow/types'

export function FactoryQcPanel({ workflow: w, qc: server, factoryStep }: {workflow: FactoryWorkflowContext; qc: QcContext; factoryStep?: FactoryStep}) {
  const router = useRouter()
  const staff = w.actor_role === 'staff'
  const t = useFactoryText()
  const unit = orderUnit(w.order.snapshot)
  const action = factoryStep ? factoryTask(factoryStep) : null
  const suffix = unit ? t(unit.ja, ' ' + unit.zh) : t('（単位未確認）', '（单位待确认）')
  const request = useWorkflowRequest(`factory-qc:${w.order.id}`, 'factory_qc', w.order.id)
  const [saved, setSaved] = useState<{ order: string; qc: QcContext } | null>(null)
  const [readFailed, setReadFailed] = useState<string | null>(null)
  const qc = visibleQc(w.order.id, server, saved)
  const { latest, review, approved, reserved, next } = qcProgress(w, qc)
  const labels = {
    overall_photo: t(qcKindNames.overall_photo, '产品整体照片'),
    packing_photo: t(qcKindNames.packing_photo, '包装照片'),
    video: t(qcKindNames.video, '产品及包装视频'),
  }
  const kinds = Object.keys(labels) as QcKind[]
  const missing = kinds.filter(kind => !qc.assets.some(a => a.kind === kind))
  const [kind, setKind] = useState<QcKind>('overall_photo')
  const [file, setFile] = useState<File | null>(null)
  const [selected, setSelected] = useState<string[]>([])
  const [quantity, setQuantity] = useState('')
  const [date, setDate] = useState('')
  const [note, setNote] = useState('')
  const [checked, setChecked] = useState(false)
  const [busy, setBusy] = useState(false)
  const [refreshing, startRefresh] = useTransition()
  const [error, setError] = useFactoryMessage()
  const [success, setSuccess] = useFactoryMessage()
  const [rejectionScope, setRejectionScope] = useState<'all' | 'new_quantity'>('all')
  const [decision, setDecision] = useState<'approved' | 'rejected'>('approved')
  const selectedMissing = kinds.filter(kind => !qc.assets.some(a => selected.includes(a.id) && a.kind === kind))
  const blocked = !unit || readFailed === w.order.id || busy || refreshing || !request.ready || !!request.recovered || w.order.status !== 'ordered'
  const canSubmit = !staff && w.order.status === 'ordered' && (!latest || review?.decision === 'rejected' ||
    (review?.decision === 'approved' && latest.quantity < w.order.quantity))
  const canReview = staff && latest && !review && w.order.status === 'ordered'
  const shipping = staff ? `/deals/${w.order.deal_id}/shipping?order=${w.order.id}` : `/factory/orders/${w.order.id}/shipping`
  const instruction = {
    cancelled: t('取消済み・履歴のみ', '订单已取消，仅可查看历史记录'),
    reflect: t('営業が各工場の開始記録を確認', 'BAO 核对各工厂的开工记录'),
    submit: t('工場が完工写真と動画を提出', '工厂提交完工照片和视频'),
    review: t('営業が最新の完工報告を確認', '等待 BAO 审核最新完工报告'),
    revise: t('工場が指摘箇所を修正して再提出', '工厂按意见整改后重新提交'),
    receipt: t('工場が残金の着金を確認', '工厂核对尾款到账情况'),
    transfer: t('営業が残金の送金を記録', '等待 BAO 登记尾款汇款记录'),
    allocate: t(`営業　承認済み ${approved}${suffix}の支払条件確認済み・発送手配へ`, `已审核 ${approved}${suffix}，付款条件已满足，等待 BAO 安排发货`),
    remaining: t('工場：残りの累計完工証跡を提出', '工厂提交剩余产品的累计完工资料'),
    allocated: t('発送・入庫の割当済み。配送状況を確認', '数量已分配，请核对发货及入库进度'),
    check: t('出荷条件を確認できません。営業に確認してください。', '无法确认发货条件，请联系 BAO。'),
  }[next]

  function confirm(snapshot: QcContext | null | undefined) {
    if (!snapshot) {
      setReadFailed(w.order.id)
      return false
    }
    request.complete()
    setSaved({order:w.order.id, qc:snapshot})
    return true
  }

  async function save(operation: 'submit_qc' | 'review_qc', input: Record<string, unknown>) {
    if (blocked) return
    setBusy(true)
    setError('')
    setSuccess('')
    try {
      const id = await request.requestId({ operation, input })
      const r = await factoryQcCommand(id, w.order.id, operation, input)
      if (r.error) {
        const correct = 'canCorrect' in r && r.canCorrect
        if (correct) request.complete()
        setError(r.error + (correct ? '。入力を訂正して保存できます' : ''),
          r.error.includes('不承認後') ? '整改后请添加新的照片或视频，再提交新版本。'
            : '无法确认是否已保存。请核对照片、视频、数量、日期和最新版本。')
        return
      }
      if (!confirm(r.snapshot)) return
      if (operation === 'submit_qc') setSuccess('完工証跡を提出しました。', '已提交完工资料。')
      else setSuccess('BAOのQC判断を記録しました。')
      setChecked(false)
      setSelected([])
      setQuantity('')
      setDate('')
      setNote('')
      startRefresh(() => router.refresh())
    } catch (e) {
      setError(e instanceof Error ? e.message : '保存を確認できません', '无法确认是否已保存，请核对提交记录。')
    } finally {
      setBusy(false)
    }
  }

  async function upload() {
    if (!file || blocked) return
    setBusy(true)
    setError('')
    setSuccess('')
    try {
      if (file.size === 0 || file.size > 52428800 ||
        (kind === 'video' ? file.type !== 'video/mp4' : !['image/png', 'image/jpeg'].includes(file.type))) {
        return setError('PNG/JPEG写真・MP4動画、1ファイル50MiB以下を選択してください', '请选择 PNG/JPEG 照片或 MP4 视频，单个文件不超过 50 MiB。')
      }
      const bytes = await file.arrayBuffer()
      if (!validQcBytes(new Uint8Array(bytes), file.type)) {
        return setError('ファイルの形式を確認できません。写真・動画を開いて確認してください', '无法识别文件格式，请打开文件核对。')
      }
      const hash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), v => v.toString(16).padStart(2, '0')).join('')
      const id = await request.requestId({operation:'register_asset', kind, sha256:hash, size:file.size, mime:file.type})
      const ext = file.type === 'video/mp4' ? 'mp4' : file.type === 'image/png' ? 'png' : 'jpg'
      const path = `${w.order.id}/${id}.${ext}`
      // 直前の応答が失われた場合も同じパスとハッシュでサーバーが検証する。上書きしない。
      await createClient().storage.from('factory-qc').upload(path, file, {
        upsert: false, contentType: file.type, cacheControl: '0', metadata: { sha256: hash },
      })
      const result = await registerFactoryQcUpload(id, w.order.id, kind, path, hash)
      if (result.error) {
        setError(result.error, '未能核对文件。请确认文件格式及订单，使用同一文件重试。')
        return
      }
      if (!confirm(result.snapshot)) return
      setFile(null)
      setSuccess('証跡を保存しました。', '资料已保存。')
      startRefresh(() => router.refresh())
    } catch (e) {
      setError(e instanceof Error ? e.message : 'アップロード結果を確認できません。同じファイルで再試行してください', '无法确认上传结果，请使用同一文件重试。')
    } finally {
      setBusy(false)
    }
  }

  function finance() {
    const panel = document.getElementById('factory-finance') as HTMLDetailsElement | null
    if (!panel) return
    panel.open = true
    panel.querySelector('summary')?.focus({ preventScroll: true })
    panel.scrollIntoView({ block: 'start' })
  }

  const assets = qc.assets.filter(a => !staff || !latest || latest.asset_ids.includes(a.id))
  const evidence = (
    <div className="grid gap-3 sm:grid-cols-2">
      {assets.map(a => (
        <article key={a.id} className="rounded-card border border-[#E2E1DA] bg-white p-3 min-w-0">
          <p className="font-bold">{labels[a.kind]}</p>
          {a.mime.startsWith('image/') ?
            <img src={`/api/factory-qc-assets/${a.id}`} alt={labels[a.kind]} className="max-h-48 w-full object-contain"/> :
            <video controls preload={canSubmit || canReview ? 'metadata' : 'none'} className="max-h-48 w-full" src={`/api/factory-qc-assets/${a.id}`}/>}
          <a className="min-h-11 inline-flex items-center underline" href={`/api/factory-qc-assets/${a.id}`} target="_blank" rel="noreferrer">
            {t('証跡を別画面で確認', '在新窗口查看资料')}
          </a>
          {canSubmit && <label className="flex items-center gap-2 min-h-11">
            <input type="checkbox" checked={selected.includes(a.id)} onChange={e => {
              const add = e.target.checked
              setSelected(ids => add ? [...ids, a.id] : ids.filter(id => id !== a.id))
              setChecked(false)
            }}/>
            {t('この提出版に使用する', '用于本次提交')}
          </label>}
        </article>
      ))}
    </div>
  )

  if (readFailed === w.order.id) return (
    <section className="factory-flow" role="alert">
      <p>{t('保存済みです。最新のQC履歴を取得できません。再送せず、履歴を読み直してください。', '已保存，但未能读取最新质检记录。请刷新确认，不要重复提交。')}</p>
      <button type="button" onClick={() => window.location.reload()}>{t('履歴を読み直す', '刷新记录')}</button>
    </section>
  )

  return (
    <section className="factory-flow" aria-label={t('製造期限・QC・出荷条件', '完工期限、质检及发货条件')}
      aria-busy={busy || refreshing || (!request.ready && !request.error)}>
      <header className="factory-turn">
        <h2>{t('製造期限・QC・出荷条件', '完工期限、质检及发货条件')}</h2>
        {staff && <p>担当　{w.factory_name}</p>}
        <p>{t('完了予定', '预计完工')} {w.production?.expected_completion_on || t('未記録', '未登记')}
          {qc.days_remaining !== null && approved < w.order.quantity &&
            <span className={qc.days_remaining < 0 ? 'factory-delay' : ''}>　{qc.days_remaining < 0
              ? t(`予定超過 ${-qc.days_remaining}暦日`, `已逾期 ${-qc.days_remaining} 天`)
              : t(`完了予定まで ${qc.days_remaining}暦日`, `剩余 ${qc.days_remaining} 天`)}</span>}
        </p>
        <p>{t(`QC承認累計 ${approved} / 発注 ${w.order.quantity}${suffix}`, `累计通过质检 ${approved} / 订单 ${w.order.quantity}${suffix}`)}
          {qc.reserved_quantity !== undefined && t(` · 配送/入庫割当 ${reserved}${suffix}`, ` · 已分配发货或入库 ${reserved}${suffix}`)}
        </p>
        <strong>{unit ? action ? t(action.ja,action.zh) : instruction : <span role="alert">{t('数量単位を営業へご確認ください', '数量单位待确认，请联系 BAO')}</span>}</strong>
        {(factoryStep==='receipt' || next === 'receipt' || next === 'transfer' || next === 'reflect') && <button type="button" onClick={finance}>
          {next === 'reflect' ? t('開始記録と案件への反映を確認', '查看开工记录')
            : t('残金の支払記録・工場着金確認を開く', '查看尾款汇款与工厂到账记录')}
        </button>}
        {factoryStep==='label' && <a className="inline-flex items-center underline min-h-11" href="#factory-label">{t('写真の提出へ','前往上传照片')} →</a>}
        {factoryStep!=='label' && (factoryStep==='dispatch' || next === 'allocate' || next === 'allocated' || (staff && qc.ship_ready && approved > reserved)) &&
          <Link href={shipping}>{staff && approved > reserved ? `未割当 ${approved - reserved}${suffix}の発送を手配` : factoryStep==='dispatch'?t('発送の記録へ','前往登记发货'):t('発送状況を確認', '查看发货进度')} →</Link>}
        {next === 'check' && <button type="button" disabled={refreshing} onClick={() => startRefresh(() => router.refresh())}>
          {t('再読み込み', '重新加载')}
        </button>}
      </header>
      {!request.ready && !request.error && <p role="status">{t('前回の保存結果を確認中…', '正在核对上次的保存结果…')}</p>}
      {(error || request.error) && <p role="alert">{error || t(request.error || '', '无法确认上次保存结果，请重新加载。')}</p>}
      {(success || request.recovered) && <p role="status">
        {success || t('前回の保存結果が見つかりました。証跡・提出履歴を確認してください。', '已找到上次保存结果，请核对资料和提交记录。')}
        {request.recovered && <button type="button" onClick={() => { request.complete(); router.refresh() }}>
          {t('保存済み結果を確認して続ける', '已核对结果，继续')}
        </button>}
      </p>}
      {latest && <section className="factory-terms">
        <h3>{t(`最新提出 第${latest.version}版`, `最新提交 第 ${latest.version} 版`)}</h3>
        <p>{latest.completed_on} / {latest.quantity}{suffix} / {latest.note}</p>
        <p>{review ? review.decision === 'approved' ? t('BAO QC承認済み', 'BAO 质检已通过')
          : t('BAO QC不承認・修正待ち', 'BAO 质检未通过，等待整改') : t('BAO QC判断待ち', '等待 BAO 质检')}</p>
        {review && <p className="whitespace-pre-wrap">{review.note}</p>}
      </section>}

      {canSubmit && <details open={missing.length > 0} className="factory-history">
        <summary>{t('写真・動画を追加（非公開）', '添加照片或视频（非公开）')}</summary>
        <div className="factory-task">
          <p>{missing.length
            ? t(`不足：${missing.map(k => labels[k]).join('・')}`, `尚缺：${missing.map(k => labels[k]).join('、')}`)
            : t('3種類の証跡が登録されています。修正時は新しいファイルを追加してください。', '三类资料已齐。整改时请添加新文件。')}</p>
          <label>{t('証跡の種類', '资料类型')}
            <select value={kind} disabled={blocked} onChange={e => setKind(e.target.value as QcKind)}>
              {kinds.map(k => <option value={k} key={k}>{labels[k]}</option>)}
            </select>
          </label>
          <label>{t('証跡ファイル（PNG/JPEG/MP4・50MiB以下）', '资料文件（PNG/JPEG/MP4，不超过 50 MiB）')}
            <input key={qc.assets.length} type="file" accept="image/png,image/jpeg,video/mp4" disabled={blocked} onChange={e => setFile(e.target.files?.[0] || null)}/>
          </label>
          <button type="button" disabled={blocked || !file} onClick={() => void upload()}>
            {busy || refreshing ? t('保存確認中…', '正在核对…') : t('この証跡を保存する', '保存此资料')}
          </button>
          <p>{t('応答が不明な場合は同じファイルで再試行してください。旧証跡の上書き・削除は行いません。', '如果未收到响应，请使用同一文件重试。原资料会保留。')}</p>
        </div>
      </details>}
      {assets.length > 0 && (canReview || canSubmit ? evidence :
        <details className="factory-history"><summary>{t('写真・動画を確認', '查看照片和视频')} （{assets.length}）</summary>{evidence}</details>)}
      {!assets.length && !canSubmit && <p>{t('工場の完工写真・動画は未登録です。', '工厂尚未上传完工资料。')}</p>}

      {canSubmit && !missing.length && <form className="factory-task" onSubmit={e => {
        e.preventDefault()
        void save('submit_qc', { asset_ids: selected, quantity, completed_on: date, note, completion_confirmed: checked })
      }}>
        <h3>{t('完工証跡をBAOへ提出', '向 BAO 提交完工资料')}</h3>
        {selectedMissing.length > 0 && <p>
          {t(`提出に不足：${selectedMissing.map(k => labels[k]).join('・')}を選択してください。`, `请勾选：${selectedMissing.map(k => labels[k]).join('、')}。`)}
        </p>}
        <label>{t(`実際の累計完工数量（発注 ${w.order.quantity}${suffix}まで）`, `累计实际完工数量（最多 ${w.order.quantity}${suffix}）`)}
          <input required type="number" min="1" max={w.order.quantity} value={quantity} onChange={e => setQuantity(e.target.value)}/>
        </label>
        <p>{t('前回承認分を含む累計を入力します。追加分には新しい証跡が必要です。', '请填写包含之前通过数量的累计完工数量。新增部分需要新资料。')}</p>
        <label>{t('実際の完工日', '实际完工日期')}
          <input required type="date" value={date} onChange={e => setDate(e.target.value)}/>
        </label>
        <label>{t('完工・修正内容', '完工或整改说明')}
          <textarea required maxLength={2000} value={note} onChange={e => setNote(e.target.value)}/>
        </label>
        <label className="verify">
          <input type="checkbox" checked={checked} onChange={e => setChecked(e.target.checked)}/>
          {t('累計完工数量と選択した3種類の証跡を確認した', '已核对累计完工数量和勾选的三类资料')}
        </label>
        <p>{t('提出後、BAOの承認と必要な着金確認が済んだ数量だけ発送できます。', '提交后仅可发运已通过 BAO 审核且满足收款条件的数量。')}</p>
        <button disabled={blocked || !checked || selectedMissing.length > 0}>{t('この完工版を提出する', '提交此版完工资料')}</button>
      </form>}

      {canReview && <form className="factory-task" onSubmit={e => {
        e.preventDefault()
        void save('review_qc', { submission_id: latest.id, decision, note, evidence_checked: checked, rejection_scope: rejectionScope })
      }}>
        <label>QC判断
          <select value={decision} onChange={e => { setDecision(e.target.value as 'approved' | 'rejected'); setChecked(false) }}>
            <option value="approved">承認</option>
            <option value="rejected">不承認・修正依頼</option>
          </select>
        </label>
        {decision === 'rejected' && (qc.approved_quantity ?? 0) > 0 && <>
          <label>不承認の影響範囲
            <select value={rejectionScope} onChange={e => { setRejectionScope(e.target.value as 'all' | 'new_quantity'); setChecked(false) }}>
              <option value="all">既承認分にも影響・発送停止</option>
              <option value="new_quantity">今回の追加分だけ（既承認分に問題がないと確認）</option>
            </select>
          </label>
          <p>判断できない場合は発送停止を選びます。発送済み商品の回収・返品は別途担当へ連絡してください。</p>
        </>}
        <label>判断根拠・修正指示
          <textarea required maxLength={2000} value={note} onChange={e => setNote(e.target.value)}/>
        </label>
        <label className="verify">
          <input type="checkbox" checked={checked} onChange={e => setChecked(e.target.checked)}/>
          最新提出版の数量・全体写真・梱包写真・動画を確認した
        </label>
        <button disabled={blocked || !checked}>この版のQC判断を保存する</button>
      </form>}

      {qc.submissions.length > 1 && <details className="factory-history">
        <summary>{t('旧提出・判断履歴', '历次提交及审核记录')} （{qc.submissions.length - 1}）</summary>
        {qc.submissions.slice(1).map(s => {
          const decision = qc.reviews.find(r => r.submission_id === s.id)
          return <p key={s.id}>
            {t(`第${s.version}版`, `第 ${s.version} 版`)} / {s.completed_on} / {decision?.decision === 'rejected'
              ? t('不承認', '未通过') : decision ? t('承認', '已通过') : t('未判断', '待审核')} / {s.note}
          </p>
        })}
      </details>}
    </section>
  )
}

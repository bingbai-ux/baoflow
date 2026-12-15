import type { SimpleStatus } from '@/lib/types'
import type { caseAction } from '@/lib/deals/case-workspace'
import type { DealIntake } from '@/lib/actions/deal-intake'
import { shownStage } from './stages'

type Action = ReturnType<typeof caseAction>
type RequestState = { expired?: boolean; status: string; sendStatus?: string | null }
export const PARTY = { us:'運営', client:'顧客', factory:'工場', carrier:'配送業者', warehouse:'倉庫', none:'完了' } as const
export type Party = keyof typeof PARTY
export interface RfqEvidence {
  id:string; status:string
  rfq_factory_invitations: {
    invitation_sent_at:string | null; responded_at:string | null
    rfq_email_receipts:{status:string} | null
  }[]
}

// 依頼作成やリンク発行だけでは工場に届いたことにしない。未送信の再送も促さない。
export function rfqProgress(rows:RfqEvidence[]): 'none' | 'verify' | 'waiting' | 'review' {
  const open = rows.filter(r=>r.status !== 'closed' && r.status !== 'fully_responded')
  const pending = open.flatMap(r=>r.rfq_factory_invitations).filter(i=>!i.responded_at)
  if (open.some(r=>!r.rfq_factory_invitations.length) || pending.some(i=>
    i.rfq_email_receipts ? i.rfq_email_receipts.status !== 'accepted' : !i.invitation_sent_at
  )) return 'verify'
  if (pending.length) return 'waiting'
  if (rows.length) return 'review'
  return 'none'
}

export interface Progress {
  rfq?: ReturnType<typeof rfqProgress>
  confirmation?: RequestState
  offer?: RequestState
  invoice?: RequestState
  hasInvoiceAmounts?: boolean
  intake?: Pick<DealIntake, 'pattern' | 'done' | 'prepayPaidOn'>
  started?: boolean
  sample?: { completedAt: string | null; sharedAt: string | null; result: string | null }
  sampleRequired?: boolean
  producing?: boolean
  finished?: boolean
  completionReported?: boolean
  addressed?: boolean
  requested?: boolean
  packed?: boolean
  shipped?: boolean
  inbound?: { pending: number; received: number }
  receipt?: RequestState
}

// 手動の工程変更、配送業者の配達、倉庫の入庫は、顧客の受領記録とは別に扱う。
export function isComplete(status: SimpleStatus, facts: Progress) {
  if (facts.receipt?.status === 'received') return true
  return status === 'delivered' && !facts.offer && !facts.invoice && !facts.started && !facts.producing &&
    !facts.finished && !facts.requested && !facts.shipped && !facts.receipt
}

export function inventoryProgress(rows: { status: string }[]) {
  return {
    pending: rows.filter(r => r.status === 'in_transit').length,
    received: rows.filter(r => r.status === 'received').length,
  }
}

// 一覧と作業欄で同じ相手と操作を案内する。実際の権限や進行の可否は各工程で検査する。
export function nextWork(status: SimpleStatus, legacy: Action, facts: Progress) {
  const { confirmation, offer, invoice, intake, sample, receipt, inbound } = facts
  const task = (step: number, label: string, reason: string, party: Party = 'us') => ({ step, label, reason, party })
  function response(step: number, what: string, request: RequestState) {
    if (request.expired) return task(step, what + 'のリンクを再確認', 'リンクの期限が切れました。返答の有無を確認し、必要なら新しいリンクを案内してください。')
    if (request.sendStatus === 'accepted') return task(step, what + 'の返答待ち', 'メールの送信を受け付けました。顧客の返答を確認してください。', 'client')
    return task(step, what + 'の送付を確認', 'メール送信は未確認です。リンクを共有済みか確認してください。')
  }
  if (receipt?.status === 'received') return task(12, '納品書・再注文を確認', '顧客の受領記録があります。', 'none')
  if (receipt?.status === 'sent') return response(12, '受領確認', receipt)
  if (facts.shipped || status === 'shipped') {
    if (inbound?.pending) return task(12, '入庫予定を確認', '倉庫に届いたら、箱数と実際の数量を確認して入庫を記録します。', 'warehouse')
    if (inbound?.received) return task(12, '入庫後の納品を確認', '入庫を記録済みです。顧客への納品状況を確認してください。')
    return task(12, '追跡・到着を確認', '発送済みです。追跡番号で到着を確認し、顧客へ受領確認を依頼します。', 'carrier')
  }
  if (facts.packed) return task(11, '追跡番号と発送日を確認', '梱包を確認済みです。発送時の配送業者と追跡番号を記録します。')
  if (facts.requested) return task(11, '梱包・ラベル写真待ち', '工場へ発送を依頼済みです。梱包とラベル貼付の写真を確認します。', 'factory')
  if (facts.finished) {
    if (!facts.completionReported) return task(11, '完成写真を確認', '工場の完成報告を確認し、写真を登録します。')
    if (!facts.addressed) return task(11, '届け先と箱数を入力', '届け先を保存すると、箱ごとのラベルを発行できます。')
    return task(11, 'ラベルを渡して発送依頼', '宛先と箱数を照合してから工場に依頼します。')
  }
  if (facts.producing) return task(10, '製造完了待ち', '工場の完成予定日と到着目安を確認します。', 'factory')
  if (facts.started) {
    if (sample?.result === 'revise') return task(10, '修正点を工場へ渡す', '修正内容を確認して、次のサンプルを依頼します。')
    if (sample && !sample.completedAt) return task(10, 'サンプル完成待ち', 'サンプルの完成予定日を確認します。', 'factory')
    if (sample && !sample.sharedAt) return task(10, 'サンプルを顧客へ共有', 'サンプルを確認し、顧客に共有します。')
    if (sample && !sample.result) return task(10, 'サンプルの返答待ち', '承認か修正かを確認し、回答を記録します。', 'client')
    if (!sample && facts.sampleRequired) return task(10, 'サンプルを工場に依頼', 'サンプルの製作予定日を登録します。')
    return task(10, '本製造の開始を記録', '製造開始日・完成予定・輸送日数を確認します。')
  }
  if (invoice?.status === 'agreed') {
    if (!intake?.pattern) return task(9, '入稿方法を選ぶ', '顧客のデータを使うか、工場の雛形から始めるかを確認します。')
    if (intake.pattern === 'template' && !intake.done.template_received) return task(9, '印刷用の雛形待ち', '工場から印刷用の雛形を受け取ります。', 'factory')
    if (intake.pattern === 'template' && !intake.done.template_sent) return task(9, '雛形を顧客へ渡す', '雛形を共有し、入稿データの作成を依頼します。')
    if (!intake.done.artwork_received) return task(9, '入稿データ待ち', '顧客から印刷データを受け取ります。', 'client')
    if (!intake.done.artwork_sent) return task(9, '印刷データを工場へ渡す', '顧客の最終データを工場に共有します。')
    if (!intake.done.factory_ok) return task(9, '印刷データの確認待ち', '工場で印刷可能か確認します。', 'factory')
    if (!intake.prepayPaidOn) return task(9, '工場への前払いを確認', '支払いの記録を確認して、日付と金額を入力します。')
    return task(9, '製作開始へ進む', '入稿と工場への前払いの記録を確認します。')
  }
  if (invoice?.status === 'sent') return response(8, '請求書', invoice)
  if (offer?.status === 'approved') return facts.hasInvoiceAmounts === false
    ? task(8, '請求明細の不足を確認', '承認済みの見積の数量・単価・税別金額をすべて確認してください。')
    : task(8, '請求書を発行', '顧客が選んだ数量と発行元を確認します。')
  if (offer?.status === 'returned') return task(6, '差し戻しを確認', '変更内容を確認し、必要に応じて再見積を依頼します。')
  if (offer?.status === 'sent') return response(6, '見積書', offer)
  if (isComplete(status, facts)) return { ...legacy, party: 'none' as const }
  if (legacy.step === 3 && !confirmation) return task(3, '仕様・数量の確認を依頼', '顧客の確認後に工場へ見積を依頼します。')
  if (legacy.step === 3 && confirmation?.status === 'pending') return response(3, '商品確認', confirmation)
  if (legacy.step === 4 && facts.rfq === 'verify') return task(3, '工場への共有を確認', '依頼先ごとの送信履歴と手渡しの有無を確認してください。重複送信に注意してください。')
  if (legacy.step === 4 && facts.rfq === 'review') return task(3, '工場回答の反映を確認', '依頼履歴と届いた回答を照合し、数量ごとの単価を確認してください。')
  if (legacy.step === 4) return task(4, '見積回答待ち', '数量ごとの単価と梱包条件を確認します。', 'factory')
  return { ...legacy, party: 'us' as const }
}

export function workStage(stored: number, action: Action) {
  return shownStage(stored, action.step)
}

export function invoiceTotal(value: unknown) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !/^\d+$/.test(value))) return null
  if (!Number.isSafeInteger(Number(value)) || Number(value) < 0) return null
  return Number(value)
}

// 対応する人の仕事を動詞で示す。運営向けの確認事項は nextWork の reason。
export function partnerTask(party:Party, step:number, facts:Progress):string | null {
  if (party === 'warehouse') return '届いた箱数と数量を照合して入庫を記録'
  if (party === 'carrier') return '届け先まで配送し、配達状況を更新'
  if (party === 'client') {
    switch (step) {
      case 3: return '商品仕様と見積数量を確認して回答'
      case 6: return '数量を選んで見積を承認、または修正を依頼'
      case 8: return '請求書と支払条件を確認して承認'
      case 9: return '印刷データを運営へ提出'
      case 10: return 'サンプルを承認、または修正を依頼'
      case 12: return '到着した商品を確認して受領を連絡'
    }
  }
  if (party === 'factory') {
    switch (step) {
      case 4: return '数量ごとの単価・梱包条件を回答'
      case 9: return facts.intake?.done.artwork_sent ? '印刷データを確認して可否を回答' : '印刷用の雛形を運営へ送付'
      case 10: return facts.producing ? '本製造を進め、完成を報告' : 'サンプルの写真・動画を提出'
      case 11: return '梱包とラベルの写真を提出'
    }
  }
  return null
}

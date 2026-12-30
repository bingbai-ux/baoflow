import Link from 'next/link'
import { operationsReport } from '@/lib/actions/operations'
import { todayInJapan } from '@/lib/process/stages'
import { OperationsResults } from '@/components/operations/results'
import styles from '@/components/operations/operations.module.css'

export default async function OperationsPage({searchParams}:{searchParams:Promise<{from?:string;through?:string}>}) {
  const args=await searchParams
  const today=todayInJapan()
  const from=typeof args.from==='string'?args.from:today.slice(0,8)+'01'
  const through=typeof args.through==='string'?args.through:today
  const valid=(s:string)=>/^\d{4}-\d\d-\d\d$/.test(s)&&Number.isFinite(Date.parse(s))&&new Date(s).toISOString().slice(0,10)===s
  const report=valid(from)&&valid(through)&&from<=through&&through<=today?
    await operationsReport(from,through):{error:'本日までの日付を、開始日から順に指定してください。'}
  return <div className={styles.report}>
    <div className={styles.stack}>
      <div className={styles.row}>
        <h1>運用実績</h1>
        <div className={styles.row}>
          <Link href="/analytics/operations/follow-up" prefetch={false}>回答待ちを確認</Link>
          <Link href="/analytics/operations/delivery" prefetch={false}>送付結果を確認</Link>
          <Link href="/analytics">売上分析へ →</Link>
        </div>
      </div>
      <p>運営の作業と相手の回答待ちを分けて確認します。案件の「関連記録・履歴と書類」から記録を追加できます。</p>
      <form className={styles.filters} action="/analytics/operations" method="get">
        <label>開始日<input type="date" name="from" max={today} defaultValue={from} required/></label>
        <label>終了日<input type="date" name="through" max={today} defaultValue={through} required/></label>
        <button type="submit" className="work-primary">{report.error?'再試行':'期間を反映'}</button>
        <small>日本時間 · 最大93日間</small>
      </form>
      {report.error?<p role="alert" className={styles.problem}>{report.error}</p>:
        'value' in report && report.value && <OperationsResults key={from+through} report={report.value}/>}
    </div>
  </div>
}

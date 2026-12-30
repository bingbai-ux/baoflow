import Link from 'next/link'
import { createClient } from '@/lib/supabase/server'
import { requireSalesAccess } from '@/lib/actions/deal-access'
import { followupReview, followupRoute } from '@/lib/operations/followup-review'
import { FollowupList } from '@/components/operations/followup-review'
import styles from '@/components/operations/operations.module.css'

export default async function FollowupPage(){
  const db=await createClient()
  const denied=await requireSalesAccess(db)
  const rows=denied?null:await followupReview(db)
  return <div className={styles.report}>
    <div className={styles.stack}>
      <div className={styles.row}>
        <h1>回答待ちの確認</h1>
        <Link href="/analytics/operations" prefetch={false}>運用実績に戻る</Link>
      </div>
      {rows?<FollowupList asOf={Date.now()} rows={rows}/>:<div className={styles.problem}>
        <p role="alert">{denied||'回答待ちの依頼を読み込めませんでした。'}</p>
        <a href={followupRoute}>もう一度読み込む</a>
      </div>}
    </div>
  </div>
}

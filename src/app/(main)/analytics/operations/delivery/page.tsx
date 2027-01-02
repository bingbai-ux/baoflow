import Link from 'next/link'
import { createClient } from '@/lib/supabase/server'
import { requireSalesAccess } from '@/lib/actions/deal-access'
import { japanTime } from '@/lib/handoffs/domain'
import {
  deliveryFilters, deliveryQuery, deliveryReview, deliveryRoute, deliverySources, deliveryUrl, reviewSize, reviewTarget,
  type ReviewFilter,
} from '@/lib/operations/delivery-review'
import styles from '@/components/operations/operations.module.css'

const filters=Object.keys(deliveryFilters) as ReviewFilter[]
export default async function DeliveryPage({searchParams}:{searchParams:Promise<{filter?:string;page?:string}>}){
  const args=await searchParams
  const query=deliveryQuery(args.filter??'all',args.page??'1')
  const db=await createClient()
  const denied=await requireSalesAccess(db)
  const review=query&&!denied?await deliveryReview(db,query):null
  const {filter,offset}=query??{filter:'all' as const,offset:0}
  const page=offset/reviewSize+1
  const total=review?.counts[filter]??0
  const current=deliveryUrl(filter,page)

  return <div className={styles.report}>
    <div className={styles.stack}>
      <div className={styles.row}>
        <h1>送付結果の確認</h1>
        <Link href="/analytics/operations">運用実績に戻る</Link>
      </div>
      {(!review||!query)?<div className={styles.problem}>
        <p role="alert">{denied||(!query?'表示条件を確認できません。':'送付記録をすべて照合できません。再送せずに、もう一度読み込んでください。')}</p>
        <a href={query?current:deliveryRoute}>{query?'もう一度読み込む':'条件をリセット'}</a>
      </div>:<>
        <p>受付を確認できていない記録です。再送せず、元の案件とメールサービスの履歴を照合してください。</p>
        <nav className={styles.reviewFilters} aria-label="送付結果で絞り込み">
          {filters.map(f=><Link key={f} prefetch={false} aria-current={filter===f?'page':undefined}
            href={deliveryUrl(f,1)}>{deliveryFilters[f]} <strong>{review.counts[f]}件</strong></Link>)}
        </nav>
        <div className={styles.row}>
          <small>全期間　{japanTime(review.asOf)}（日本時間）時点</small>
          <a href={current}>最新の記録に更新</a>
        </div>
        {review.rows.length===0?<div className={styles.hint}>
          {offset?<><p role="status">件数が変わったか、指定したページがありません。</p>
            <Link href={deliveryUrl(filter,1)}>先頭へ戻る</Link></>:
            <p role="status">{filter==='all'?'対象の台帳に確認待ちの送付記録はありません。':'この条件に該当する記録はありません。'}</p>}
        </div>:<>
          <ol aria-label="照合する送付記録" className={styles.deliveryRows}>
            {review.rows.map((r,index)=>{
              const href=reviewTarget(r)
              const state=r.status==='unknown'?'結果不明':r.status==='rejected'?'受付拒否':'処理中'
              return <li key={offset+index} className={styles.reviewItem}>
                <strong className={r.status==='unknown'?'text-[var(--red)]':''}>{state}</strong>
                <div><b>{deliverySources[r.kind]}</b>
                  <p><bdi>{[r.code,r.number].filter(Boolean).join(' ・ ')||'元の記録を要確認'}</bdi></p>
                  {r.kind==='delivery_note' && <small>受領は記録済みです。再送前に納品書メールの受付を確認してください。</small>}
                  {(r.archived||r.inactive)&&<small>{r.archived?'保管済み案件':'取消・差し替え済みの書類'}</small>}
                </div>
                <div><p>送付操作　<bdi>{r.owner||'担当者未確認'}</bdi></p>
                  <small><time dateTime={r.started}>{japanTime(r.started)}</time></small>
                </div>
                {href?<Link prefetch={false} href={href} aria-label={(r.number||r.code||deliverySources[r.kind])+' の記録を開く'}>
                  記録を開く →</Link>:<em>参照先を管理者に確認</em>}
              </li>
            })}
          </ol>
          <nav aria-label="確認記録のページ" className={styles.row}>
            {offset>0&&<Link prefetch={false} href={deliveryUrl(filter,page-1)}>← 前の25件</Link>}
            <span>{offset+1}〜{offset+review.rows.length}件 / {total}件</span>
            {offset+reviewSize<total&&<Link prefetch={false} href={deliveryUrl(filter,page+1)}>続きの記録 →</Link>}
          </nav>
        </>}
        <details>
          <summary>照合する範囲と、結果ごとの対応</summary>
          <div className={styles.hint}>
            <p>工場見積、試作費、商品確認、見積・請求、保管料、発送・検収、トークの送付記録が対象です。取引書類の再送分は自分の操作だけが表示されます。取消済みの書類も残ります。下書きや、リンクを発行しただけの記録は含みません。</p>
            <p>結果不明なら送付時刻・書類番号で受付の有無を照合してください。受付拒否は宛先と拒否理由、処理中は最新の履歴を確認してください。</p>
            <p>解消しなければ送付を止め、管理者に確認してください。この画面から送信や記録の変更はできません。受付済みでも相手への到達は未確認です。</p>
          </div>
        </details>
      </>}
    </div>
  </div>
}

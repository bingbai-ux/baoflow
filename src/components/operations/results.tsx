'use client'

import Link from 'next/link'
import { useMemo, useState, type ReactNode } from 'react'
import { japanTime } from '@/lib/handoffs/domain'
import { PARTY } from '@/lib/process/work'
import { averageDays, firstResponses, percentage, reviewCalendar, yen, type Calendar, type Deadline, type OpsReport } from '@/lib/operations/records'
import styles from './operations.module.css'

const labels={activity:'作業と滞留',inbox:'初回応答',delivery:'納期と品質',cost:'原価と紹介元'}
type Tab=keyof typeof labels
type Stat=[string,string|number,string]
const ratio=(n:number,total:number)=>n.toLocaleString('ja-JP')+' / '+total.toLocaleString('ja-JP')+'件'
const sum=(items:number[])=>items.reduce((x,y)=>x+y,0)
const count=(n:number)=>n.toLocaleString('ja-JP')+'件'
function Metrics({stats}:{stats:Stat[]}){
  return <dl className={styles.metrics}>{stats.map(([label,value,help])=><div key={label}>
    <dt>{label}</dt><dd>{value}<small>{help}</small></dd>
  </div>)}</dl>
}

function Table({label,headers,rows}:{label:string;headers:string[];rows:ReactNode[][]}){
  if(!rows.length)return <p className={styles.hint}>{label}の記録はありません。</p>
  return <div role="region" aria-label={label} tabIndex={0} className={styles.scroll}>
    <table aria-label={label}><thead><tr>{headers.map(h=><th scope="col" key={h}>{h}</th>)}</tr></thead>
      <tbody>{rows.map((row,i)=><tr key={i}>{row.map((v,j)=><td key={j}>{v}</td>)}</tr>)}</tbody>
    </table>
  </div>
}

function Team({report:r}:{report:OpsReport}){
  const countActive=sum(r.capacity.map(c=>c.active))
  const minutes=sum(r.work.map(w=>w.minutes))
  const actions=sum(r.work.map(w=>w.actions))
  const exceptions=sum(r.work.map(w=>w.exceptions))
  const c=r.costs
  return <>
    <h2>担当者が実際に対応した時間</h2>
    <Metrics stats={[
      ['作業時間',actions?minutes.toLocaleString('ja-JP')+'分':'未記録',actions?count(actions)+' の対応を記録':'待ち時間は除外'],
      ['例外への対応',actions?count(exceptions):'未記録','品質・書類・資金・納期など'],
      ['定型案件で30分以内',percentage(c.withinTarget,c.complete),ratio(c.withinTarget,c.complete)+' · 全数検収・集計済み'],
    ]}/>
    <small>期間中の全数受領 {count(c.received)}。このうち定型 {count(c.standard)}、区分未確認 {count(c.unclassified)}。30分の判定には、担当者全員の累計が確認できた定型案件を使います。{c.standardMinutes!==null&&'確認した累計 '+c.standardMinutes+'分。'}</small>
    <Table label="日別の対応" headers={['対応日','記録者','対応件数','案件数','例外','実作業']}
      rows={r.work.map(w=>[w.day,w.operator||'氏名未設定',w.actions,w.cases,w.exceptions,w.minutes+'分'])}/>
    <div className={styles.row}><h2>未納品の担当案件 · {count(countActive)}</h2><Link href="/deals">案件一覧へ →</Link></div>
    <p>現在進行中の未納品案件を営業担当別に集計します。納品後の残金確認は案件一覧に表示されます。</p>
    <Table label="営業担当ごとの案件" headers={['営業担当','案件数','対応の確認']} rows={r.capacity.map(c=>[
      c.id?c.owner||'氏名未設定':'担当未定',c.active,
      !c.id?<Link href="/deals">担当を確認</Link>:c.active>100?<em>100件超</em>:'—',
    ])}/>
    <h2>どこで回答や承認を待ったか</h2>
    <p>期間中に引き継いだ作業が対象です。引き継ぎから完了・再移管または期間末までの経過で、休日や並行作業を含みます。</p>
    <Table label="引き継ぎ先別の滞留" headers={['担当','移管','期間末の未完了','期限超過','重要','平均経過']}
      rows={r.transfers.map(t=>[PARTY[t.party],t.started,t.pending,t.overdue,t.critical,
        t.started?(t.seconds/t.started/3600).toLocaleString('ja-JP',{maximumFractionDigits:1})+'時間':'未集計'])}/>
  </>
}

function Inbox({report,policy,setPolicy}:{report:OpsReport;policy:Calendar|null;setPolicy:(p:Calendar|null)=>void}){
  const [problem,fail]=useState('')
  const [limit,show]=useState(30)
  const summary=useMemo(()=>firstResponses(report,policy),[report,policy])
  const follow=[...summary.needsReview,...summary.waiting]
  return <>
    <h2>受信後の初回応答を照合</h2>
    <Metrics stats={[
      ['照合済み',count(summary.answered),'対象 '+count(summary.eligible)],
      ['未照合・確認待ち',count(summary.waiting.length),policy?'うち2時間超 '+count(summary.overdue):'実際の返信状況を確認'],
      ['営業時間内に2時間以内',policy?percentage(summary.timely,summary.measured):'未判定',
        policy?ratio(summary.timely,summary.measured):'営業時間の確認が必要'],
    ]}/>
    <p>顧客と工場の受信記録を集計します。返信不要・元の記録が変わった {count(summary.excluded)} は除外。未照合は未返信と断定できません。</p>
    {!!report.missingSources&&<p role="alert" className={styles.problem}>照合後に元の受信記録が見つからないものが {count(report.missingSources)} あります。集計に含めていません。</p>}
    <details open={!policy}>
      <summary>営業時間を指定して集計 {policy&&'（指定済み）'}</summary>
      <p>日本時間、土日を除く試算です。2時間は仮の目標です。営業時間の変更や送信予約は行いません。</p>
      <form className={styles.filters} onSubmit={e=>{
        e.preventDefault()
        const v=new FormData(e.currentTarget)
        const trial=reviewCalendar(String(v.get('open')),String(v.get('close')),String(v.get('closed')),v.get('confirmed')==='on')
        if(!trial){fail('開始と終了の時刻、休業日、確認欄を見直してください。');return}
        fail('');setPolicy(trial)
      }} onChange={()=>{if(policy)setPolicy(null)}}>
        <label>営業開始<input type="time" name="open" required/></label>
        <label>営業終了<input type="time" name="close" required/></label>
        <label>追加の休業日<textarea name="closed" placeholder="YYYY-MM-DD（改行区切り）"/></label>
        <label className={styles.check}><input type="checkbox" name="confirmed" required/>対象期間の営業時間と休業日を確認しました</label>
        <button className="work-primary">試算する</button>
        {problem&&<p role="alert" className={styles.problem}>{problem}</p>}
      </form>
    </details>
    <small>2時間以内に応答できた割合の分母は、期間末までの照合済みと、未照合で2時間を超えた受信です。受信から営業終了までが短い場合は、次の営業日へ繰り越します。</small>
    <h3>確認する受信記録 · {count(follow.length)}</h3>
    {!!follow.length&&<Table label="応答の照合待ち" headers={['案件','受信日時','相手','経過（営業時間内）','次の対応']}
      rows={follow.slice(0,limit).map(r=>[
        <Link key={r.id} href={'/deals/'+r.deal+'?worklog=reply&source='+r.id}>{r.code}</Link>,
        japanTime(r.at),PARTY[r.party],r.elapsed===null?'未判定':Math.ceil(r.elapsed/60000)+'分',
        r.archived?'履歴を確認':r.state==='changed'?'記録の変更を確認':r.breach?<em>2時間超 · 応答を照合</em>:'応答を照合',
      ])}/>}
    {limit<follow.length&&<button className={styles.button} onClick={()=>show(n=>n+30)}>次の30件を表示</button>}
  </>
}

function Delivery({report}:{report:OpsReport}){
  const d=report.delivery,f=report.forecast
  const coverage=d.arrived-f.measured
  const missed=f.late-f.early-f.sameDay-f.after
  const status=(label:string,raw:Deadline):Stat=>{
    const decided=raw.due-raw.pending
    return [label,percentage(raw.onTime,decided),ratio(raw.onTime,decided)+' · 本日締切で未判定 '+count(raw.pending)]
  }
  return <>
    <h2>合意した納期を守れたか</h2>
    <Metrics stats={[
      status('当初の約束に対して',d.original),status('最新の約束に対して',d.latest),['合意日を変更',count(d.changed),'当初または最新の期限が期間内'],
    ]}/>
    <p>目標98%以上。各約束日が期間内の案件を集計します。当初と最新では対象の案件や分母が変わる場合があります。</p>
    <p>全数受領で判定し、期限を過ぎた未受領も分母に含めます。当日が期限の未受領は未判定です。希望日や予測日は約束に含めません。</p>
    <div className={styles.row}><strong>期間中に全数受領 {count(d.arrived)} · 約束日の記録なし {count(d.withoutPromise)}</strong>
      <Link href="/deals?scope=late">超過案件を確認 →</Link></div>
    <h2>いつ届くか、遅れを早く伝えられたか</h2>
    {d.arrived===0?<p>この期間に全数を受領した案件はありません。</p>:<>
      <Metrics stats={[
        ['到着予測の範囲内',percentage(f.within,f.measured),(f.measured?ratio(f.within,f.measured)+' · ':'')+'事前予測なし '+count(coverage)],
        ['予測最終日との平均のずれ',averageDays(f.absoluteDays,f.measured),'早着と遅着の両方を日数で集計'],
        ['遅れを前日までに共有',f.late?ratio(f.early,f.late):d.arrived===d.withoutPromise?'合意日なし':'遅延なし',f.early?'約束日の平均'+averageDays(f.leadDays,f.early)+'前':'最新の約束日を過ぎた案件が対象'],
      ]}/>
      <details className={styles.hint}>
        <summary>予測の集計方法と遅れの内訳</summary>
        <p>受領の前日までに顧客画面で共有した最後の到着予測を使います。幅のある予測は最終日からのずれを数えます。</p>
        <p>遅れの共有日は、最新の合意後に約束日を超える予測を最初に表示した日です。平均は約束日の前日までに共有した案件で計算します。</p>
        <p>約束日当日 {count(f.sameDay)} · 期限後 {count(f.after)} · 受領前日までに遅れの共有なし {count(missed)}</p>
        <p>顧客画面への掲載を集計します。メールの到達やお客様の閲覧は未確認です。</p>
      </details>
    </>}
    <h2>出荷前の確認と検収</h2>
    <p>検収時の不良と出荷前の判定は工場ごとに確認します。再検収を二重に数えず、異なる単位は分けて集計します。</p>
    <Link href="/master?tab=factories">工場別の検収実績を確認 →</Link>
  </>
}

function Costs({report:r}:{report:OpsReport}){
  const c=r.costs,f=r.freight,l=r.sales
  return <>
    <h2>見積と実費の差</h2>
    <Metrics stats={[
      ['着地原価の差額',yen(c.difference),'実費 − 見積 · '+ratio(c.verifiedCosts,c.received)+' を照合'],
      ['追加費用',yen(c.extras),ratio(c.extrasCount,c.received)+' で確認'],
      ['うち書類不備の保管料',yen(c.storage),ratio(c.storageCount,c.received)+' で確認 · 目標0円'],
    ]}/>
    <p>期間中に全数受領した案件の最新の確認額です。差額の絶対値合計は {yen(c.absoluteError)}。旧方式の実費がある {count(c.legacy)} は原価比較から除外しています。</p>
    {c.received>0 && Math.min(c.storageCount,c.extrasCount,c.verifiedCosts)<c.received&&
      <p className={styles.hint}>未確認の費用があります。表示額は確認できた分だけの合計です。</p>}
    <h2>運賃を事前に確定できたか</h2>
    <Metrics stats={[
      ['事前確定率',percentage(f.contract,f.orders),ratio(f.contract,f.orders)+' · 期間中の発注明細'],
      ['未確認の運賃',count(f.unknown),'見積に条件の記録なし・未確定'],
      ['照合した運賃の差額',f.varianceUsd===null?'未確認':f.varianceUsd+' USD',ratio(f.compared,f.orders)+' · 実費 − 見積'],
    ]}/>
    <small>期間中に発注した明細を集計します。承認した見積時点の契約運賃を使い、参考運賃は確定に含めません。運賃の差額は着地原価の差額と合算しません。</small>
    <div className={styles.row}><h2>リードの獲得経路</h2><Link href="/leads">紹介元を確認 →</Link></div>
    <Metrics stats={[
      ['新規リード',count(l.total),'期間内に登録'],
      ['紹介・営業代行',count(l.referrals),'紹介料の支払いは含みません'],
      ['獲得経路が不明',percentage(l.unknown,l.total),ratio(l.unknown,l.total)],
    ]}/>
  </>
}

export function OperationsResults({report}:{report:OpsReport}){
  const [tab,select]=useState<Tab>('activity')
  const [policy,setPolicy]=useState<Calendar|null>(null)
  return <>
    <div className={styles.tabs} role="group" aria-label="実績の種類">{(Object.keys(labels) as Tab[]).map(key=>
      <button key={key} type="button" onClick={()=>{if(key!==tab){setPolicy(null);select(key)}}} aria-pressed={tab===key}>{labels[key]}</button>)}
    </div>
    <section className={styles.stack} aria-label={labels[tab]}>
      {tab==='activity'?<Team report={report}/>:tab==='delivery'?<Delivery report={report}/>:
        tab==='cost'?<Costs report={report}/>:<Inbox report={report} policy={policy} setPolicy={setPolicy}/>}
    </section>
    <small>集計時点 {japanTime(report.asOf)}（日本時間） · 社内の記録に基づく参考値です。</small>
  </>
}

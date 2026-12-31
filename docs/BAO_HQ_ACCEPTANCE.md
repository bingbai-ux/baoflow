# BAO Connect　操作見本と受入表

**隔離環境のレビュー用。デザイン、業務の受入、マージ、本番公開はそれぞれ保留。** [開発の正本 #14](https://github.com/bingbai-ux/baoflow/issues/14) に最新の組合せと結果を残す。個別ブランチの合格数は合算しない。

## 画面を試す

[HQ-002](https://github.com/bingbai-ux/baoflow/issues/14#issuecomment-8246085155) に従い、業務アプリに組み込む前に1つのHTMLで確認する。デモは実際の顧客を含まない。全画面共通で右上の「画面一覧」から移動できる。Chromeでローカルファイルを開く。通信・注文・送金は発生しない。

1. 紙カップを回転し、印刷色を選ぶ。画像は任意。画像なし、または権利を申告した審査前の画像なら「見積条件を確認」まで。戻ると同じ編集内容が残る。
2. 「別の審査済み見本で数量を選ぶ」を押す。使用量は全拠点の合計だけ。空欄で進める。例として月360個で「納品・保管費も比較」を開き、3か月・毎月分納、カード一括で5,000個を選ぶ。50箱、69 kg、0.87285 m³、支払い見込み143,594円をカートでも確認する。
3. 再読込して「画面一覧」→「購入」。このブラウザーに合成カートは残る。画像、使用量、同意は残らない。保存できなければ停止する。確認完了でカートを空にする。使用量を許可した場合だけ、再読込前の「在庫」に目安が出る。
4. 「案件進行」で100個入り1箱と20個入り5箱の違いを確認。「経営」で1円の差を検出し、再確認後の着金と帳簿の状態を見比べる。分納・入金・営業成果はそれぞれ独立した見本。カートを実注文・売上に移さない。

[PCの入口](hq/cup-wide.png)　[スマホの入口](hq/cup-phone.png)　[費用比較](hq/compare.png)　[スマホのカート](hq/cart.png)

![紙カップの見本と、仕様・画像・見積の選択](hq/cup-wide.png)

### デザイン判断をお願いする4点

- 印刷色や寸法を立体と並べ、スマホでは立体から仕様に縦に進む。
- 審査前の画像は見積だけ。購入は明示的に別の審査済み見本へ移る。
- 商品代を先に見せ、保管・配送・金融費用や期間別の比較は開いたときに表示する。
- 案件・営業・経営では次の担当と主操作を1つに絞る。未確認の内容は理由と確認方法を同じ場所に示す。

### 操作見本の一覧

| 入口 | 担当 | 主な判断と確かめ方 |
|---|---|---|
| [共通デザイン](hq/guide.png) | #15 | 画像なし、待機、読込失敗と読み直し。画面一覧を閉じて元に戻る |
| [商品・入稿](hq/cup-phone.png) | #17 | 3Dの正面・底・寸法、素材、校正。実寸・製造承認は保留 |
| [購入](hq/compare.png) | #18 | 価格と消化期間、[カート](hq/cart.png)、注文内容の確認または見積。条件を変えた時は再計算 |
| [案件進行](hq/case.png) | #15 / #9 | 工場回答と顧客の希望を比較。入数違いで再確認。納期を勝手に確定しない |
| [マイページ](hq/portal.png) | #15 / #9 | 受け取った商品を確認。顧客に原価や工場名を見せない |
| [営業](hq/growth.png) | #16 | 同意と取得根拠、下書き、別担当の5条件・5評価・理由・保留。未送信 |
| [在庫](hq/stock.png) | #19 / #18 | 申告・販売・出庫推定を分け、到着の遅れや未確定で提案を更新。撤回で不明へ |
| [経営](hq/finance.png) | #19 | 通知・再取得・銀行を照合。差異は保留、会計上の売上は帳簿待ち |
| [入金](hq/receipt.png) | #19 | 別の承認済み注文で前受金、手数料と着金を区別。実決済なし |
| [法人](hq/sites.png) | #20 / #15 | 500個を別の責任者が決裁し2拠点で検収・返品する設計例。実与信なし |

### 採用した考え方

- 基準は [既存のWork画面](WORKSPACE.md)。既存部品と白・黒・紫の操作色を使う。業務メニューを増やさず、見本を探す一覧は演習専用。選択や待機、差額は文字でも説明。ドラッグなしの回転操作、キーボード、動きを抑える設定を用意。
- [Cal.com](https://mobbin.com/screens/9ac21c40-1cdd-4737-bbf1-8359c0b8dad9) の確認対象と入力の並置、[Bonsai](https://mobbin.com/screens/dc2c19f4-b455-4d62-a5b5-d2b99e20c884) の金額のまとまり、[Fresha](https://mobbin.com/screens/17fb76f9-8b9d-4365-a4e3-dae35775780a) の在庫の見せ方を参照した。
- [Packlyの工程説明](https://www.pack.ly/en/help-center/post/how-does-packly-work) を参考に、立体の確認と正式な印刷承認を分離。[noissueの紙カップ仕様](https://help.noissue.co/hc/en-us/articles/51961890792217-noissue-Custom-Coffee-Cups-Recyclable) を参考に素材・加工の説明をまとめた。両社の購入操作の実査や質感の再現は未確認。
- [Etsy](https://mobbin.com/screens/30d80a36-3186-4b99-80ce-f35de1b0c294) と [Apple](https://mobbin.com/screens/4bbb9610-310a-47be-a9b4-08e2f42690ae) は案件の進捗、[sweetgreen](https://mobbin.com/screens/87c48a04-b093-4e8b-8bf4-f3e4b6bb5401) は受取、[Xero](https://mobbin.com/screens/9757b384-b445-42f5-9e19-e0d588bd137b) と [QuickBooks](https://mobbin.com/screens/869dfa1d-8c53-4dac-96a1-6fd98999d1b8) は差額の見せ方の参考。
- 21st.devの[分類メニュー](https://21st.dev/@felipemenezes098/components/collapsible-05)、[手順](https://21st.dev/@originui/components/stepper)、[配送](https://21st.dev/@ibrandify/components/delivery-progress)、[入金サマリー](https://21st.dev/@noahgdev/components/dashboardcn-payment-summary-card) と比較。外部コードや画面画像の転載は行わず、既存の部品を使った。

## 事業と設計の前提

[要件索引](https://github.com/bingbai-ux/baoflow/issues/14#issuecomment-8246827557) と [受入条件の補足](https://github.com/bingbai-ux/baoflow/issues/14#issuecomment-8249231874) を [#10](https://github.com/bingbai-ux/baoflow/issues/10)・[#12](https://github.com/bingbai-ux/baoflow/issues/12)・[#13](https://github.com/bingbai-ux/baoflow/issues/13) と突合。移行用引継ぎ書は受領済み。完全ZIPと `REQUIREMENTS_AUDIT.md` 本文はこの環境で未取得。報告されたSHA-256 `16a85b6f617e5b4915cd743362754caaf27a8be8fe82f532bc7c7e32f9abbfcf` は照合待ち。下の要件名は公開索引に対応する。B・Dの個別番号については、原本未確認の割当を行わず、グループごとに継承する。

**B01〜B07**　営業1人が同時に100案件を回せることを目指す。通常案件は自分で進められ、例外だけを期限と担当付きで人に返す。2031年の100億円、セルフ売上50%、営業10人等は経営目標。成長シナリオを予算・予測・会計実績に転記しない。購入目的（CREATE、REPLENISH、MANAGE、OPTIMIZE）、実績と潜在規模、業界、獲得経路、注文方法は別軸。規模だけで再注文を制限しない。

Commerce・Growth・Operations・Supply Networkと共通基盤を1つの既存アプリ内で分担する。権限や取引の正本は [ADR 001](ADR-001-gate0.md) の担当だけが扱う。社内は担当の仕事、横型の一覧、固定列、検索と必要時の詳細が中心。既存9工程を保持し、商品と購入、営業・集客、法人設計の順に受け入れる。業界ページとPhase 6・7は後続。

**D01〜D09**　箱寸法や保管単価はマスターから表示。使用量は全拠点日・月の任意入力、1か月30日換算。期間から必要数を算出し、商品・保管・出庫・配送・税・金融費用を区別。分割は実提示待ち。顧客からの受取と仕入先への支払を分け、MFを確定帳簿とする。補充は同意範囲内の需要と調達日数、安全在庫、既発注を使う。通常は中国から直送し、既存の保管・分納も選択できる。国内拠点は年商3億円前後で再評価。主力物流と予備を分け、EXWへの切替は未決定。AIは共通基盤を使い、独立審査を通す。重要判断・デザイン・外部実行には明示承認が必要。

## 41領域の現在地

「既存」は#9の機能、「隔離実装」は外部に接続しない処理、「試作」は合成データの見本、「設計」は仕様と演習まで。複数段階にまたがる場合は併記した。根拠は下記の結合環境で開く。1行につき代表的な1ファイルを記載し、行全体の合格とは区別する。

| ID | 要件 | 状態 | 担当 | 根拠 | 受入条件と残り |
|---|---|---|---|---|---|
| C01 | EC・カート | 隔離実装 | #17 #18 | `tests/commerce-draft.test.ts` | 商品・仕様・価格別の複数行を復元し、期限・再見積・案件下書きを照合。再注文も再承認。実注文は未接続 |
| C02 | 3D | 試作 | #17 | `tests/previews/product.test.ts` | 回転・形状・紙質・箔の光を比較。実物基準の反射、加工、色再現は未確認 |
| C03 | Artwork | 試作 | #17 #9 | `tests/product-revision.test.ts` | 入稿検査・権利・校正版・両者の判断を固定。工場の展開型と正式な印刷データは未確認 |
| C04 | 顧客ポータル | 既存＋試作 | #9 #15 | `tests/hq-portal.integration.mjs` | 履歴・進捗・納期・検収と再選択。請求・在庫・出庫を含む新版での本人確認が必要 |
| C05 | 決済 | 外部確認待ち | #19 | `tests/finance-collections.test.ts` | 注文別URL・振込・照合を模擬。Stripe Checkout / Link、署名・返金・入金の実契約は未確認 |
| C06 | 法人購買 | 設計 | #20 | `tests/enterprise-limits.test.ts` | 法人別価格・拠点・決裁・予算・与信・月締めを合成例で確認。実条件は未決定 |
| C07 | 分割払い | 外部確認待ち | #18 #19 | `tests/commerce.test.ts` | 顧客負担希望。金融会社の提示と加盟店費用を分離。回数・対象額・前金・規約を要確認 |
| C08 | 法人在庫・分納 | 設計 | #20 #19 | `tests/enterprise.test.ts` | 年間契約、2拠点への分納、未着・返品を演習。拠点在庫・年次更新・補充は未統合 |
| G01 | リード管理 | 既存＋隔離実装 | #9 #16 | `tests/local/phase1-leads.spec.ts` | 法人・ブランド・拠点・担当・商談・活動・同意を同じIDで扱う。現実の名寄せと担当交代は未確認 |
| G02 | 企業情報 | 隔離実装 | #16 #9 | `tests/growth-crm.test.ts` | 発見、出店・刷新・新商品と購買額の出典を区別。企業データの利用・再提供権と精度は未確認 |
| G03 | パートナーCRM・紹介 | 既存＋隔離実装 | #9 #16 | `tests/growth-flow.test.ts` | 紹介・アポ・代行の権限を分け、帰属・契約版・取消と支払済みの差異を照合。固定率なし。実報酬未確定 |
| G04 | AI営業 | 隔離実装 | #16 | `tests/growth-queue.integration.ts` | 適合・調査・配点・割当・下書き・配信停止。実モデル、再購入施策と営業成果は未評価 |
| G05 | AIマーケ | 試作 | #16 | `tests/growth-campaign.test.ts` | 原稿・同意・2案と効果を模擬。市場、SEO、広告、SNS、育成配信の実行は未着手 |
| G06 | AI Creative Studio | 設計 | #16 #17 | `src/lib/growth/editorial.ts` | コピーの制限と独立審査まで。画像・動画制作、企業別3Dの許諾と品質判定は未着手 |
| G07 | AI Growth Director | 隔離実装 | #16 | `src/lib/growth/director.ts` | 予算・増分利益・供給余力・資金制約で判断を保留。実施策の因果・回収・継続率は未確認 |
| O01 | 9工程案件管理 | 既存 | #9 #15 | `tests/local/phase1-paper-cup.spec.ts` | 商品・数量・工場の複数列、見積・契約・発注版と単位。100個箱と20個箱の不一致は再見積 |
| O02 | 製造 | 既存 | #9 | `tests/local/factory-production.spec.ts` | サンプル・入稿・再承認、約束納期・予測、前金・残金。正式な製造許可は未取得 |
| O03 | QC | 既存 | #9 #17 | `tests/factory-qc-sql.test.ts` | 写真・ロット・検査根拠を確認。食品用途を含む法令・品質の実証は別途 |
| O04 | 物流 | 既存 | #9 | `tests/phase1-fulfillment-sql.test.ts` | 中国集荷・輸出・国際輸送、日本の届出・通関、分便・配送と検収。実通関や検査完了は未確認 |
| O05 | AI Operations Director | 設計 | #9 #16 | `src/lib/handoffs/priority.ts` | 現在の担当、期限、依存、遅れを基に提案。運営責任者のAIによる下書きと独立審査は未接続 |
| O06 | 財務・請求照合 | 隔離実装 | #19 | `tests/finance-treasury.test.ts` | 原本・発注・検収・請求と承認版・原価の突合。多言語抽出・実原本・保存要件は未確認 |
| O07 | 国内外送金 | 外部確認待ち | #19 | `src/lib/finance/treasury.ts` | 同じ受取条件で費用・レートを比較し二重依頼を拒否。契約・限度・実行権・着金未確認 |
| O08 | MF会計 | 外部確認待ち | #19 | `src/lib/finance/accounting.ts` | MFを確定帳簿とする方針。必要製品のAPI/MCP、税務、締め後訂正・消込権限を要確認 |
| O09 | AI Finance Director | 設計 | #19 #16 | `tests/finance-overview.integration.mjs` | 予定・確定・実績、差額、粗利と資金繰りを区別。経営画面は試作。AIに送金権限なし |
| O10 | 保管・出庫・分納 | 既存＋隔離実装 | #9 #19 | `tests/finance-warehouse.test.ts` | 所有者・SKU・ロット・場所・引当・出庫・実績課金。直送も選べる。倉庫別契約は未確認 |
| O11 | AI Inventory Manager | 隔離実装 | #19 #18 | `tests/hq-usage.integration.mjs` | 同意と実消費、出庫推定、調達日数・安全在庫・既発注、欠品日・通知と提案。合成例で見逃しあり。実精度は不明 |
| S01 | 商品カタログ・梱包規格 | 既存＋試作 | #9 #17 | `tests/product-factory.test.ts` | 規格・単位・最低数量・価格・箱・工場回答を照合。PDF取込は草稿止まり。工場原本待ち |
| S02 | 素材ライブラリ | 試作 | #17 | `src/lib/product/catalog.ts` | 紙カップの素材版と印刷見本を分離。フィルム・加工、実物の光学特性は未確認 |
| S03 | 工場能力・品質 | 設計 | #9 #17 | `tests/phase1-supply.test.ts` | 既存の供給条件と品質記録を参照。設備・認証・監査・是正予防の工場別評価は未整備 |
| S04 | AI Procurement Manager | 未着手 | #14 | `docs/ADR-001-gate0.md` | Phase 6。価格だけで決めず品質・納期・供給能力・物流を含める。自動選定なし |
| S05 | 海外供給網 | 未着手 | #14 | `docs/ADR-001-gate0.md` | Phase 7。地域別供給・通貨・税・言語・契約。現地供給契約なし |
| K01 | 共通Agent Engine | 隔離実装 | #16 #11 | `src/lib/growth/engine.ts` | 役割・委任・モデル・予算・上限・停止を固定。営業以外の自律実行や常設配備は未承認 |
| K02 | Brand Intelligence | 試作 | #16 #17 | `src/lib/growth/lead.ts` | ガイド・素材・写真・3D・商品知識と権利を版管理する設計。実例・却下例の網羅と許諾は未確認 |
| K03 | AI Quality | 隔離実装 | #16 | `tests/growth-comparison.test.ts` | 独立審査・必須条件・匿名2案・調整3例と検証4例を分離。人の評価との校正は未実施 |
| K04 | Workflow | 既存＋隔離実装 | #9 #11 #16 | `scripts/verify-phase1-jobs.mjs` | イベント・状態・担当・期限、永続処理の再開と不明時の停止。常設実行は未確認 |
| K05 | Approval | 既存＋隔離実装 | #9 #15 #19 | `tests/gate0-contracts.test.ts` | 顧客合意、入稿、QC、広告、支払の版と判断者を分離。対外的な承認なし |
| K06 | Communication | 既存＋試作 | #9 #16 | `tests/phase1-talk-dispatch.test.ts` | 翻訳・返信・通知、配信停止、不明時の再送禁止。外部到達・実翻訳の品質は未確認 |
| K07 | Integration | 隔離実装 | #19 #11 | `src/lib/finance/collections.ts` | 模擬通知・再取得・同期・訂正・復旧。実APIの署名、権限と外部IDの整合は未確認 |
| K08 | データ/KPI | 隔離実装 | #15 #16 #19 | `tests/hq-reconcile.integration.mjs` | 共通IDと原本で取扱額・着金・会計売上・粗利を区別。実帳簿と紹介契約の証拠待ち |
| K09 | Security/Reliability | 外部確認待ち | #10 #11 #15 | `docs/Production_Readiness_Standard.md` | 下の公開条件を参照。集中性能・外部環境・復旧の最終受入は保留 |
| K10 | Design System | 既存＋試作 | #9 #15 | `tests/previews/handoff.integration.mjs` | Workの既存部品・横型表・必要に応じた詳細表示を優先。人による読みやすさと利用時間は要確認 |

## 検証の読み方と再開

[元の65件の内訳を訂正](https://github.com/bingbai-ux/baoflow/issues/14#issuecomment-8250573611)。別版・別環境の結果や再試行を足さない。担当者交代時は#14の最新レビューと6つのDraftのHEADを照合してから作業する。差があれば旧版を新しい結果とみなさない。

### 操作見本の固定版

| 担当 | 確認したGitの版 |
|---|---|
| #9 既存業務 | `d3c60a9815b451a95325f0e14e1181233a575f2b` |
| #11 計測・共通処理 | `e101c8297b90c0f60157662c3f9fb981ac2296c7` |
| #15 統合 | `ed589a20448d0faa3abb8bd26be149a46bff4d08` |
| #17 商品 | [規格と製造保留](https://github.com/bingbai-ux/baoflow/blob/32c6bbc4da0b8a998147e27b7effbfa2a01a421d/docs/product.md)　`32c6bbc4da0b8a998147e27b7effbfa2a01a421d` |
| #18 購入 | [見積と下書き](https://github.com/bingbai-ux/baoflow/blob/92c833c961897df7b04b5fd1b2db8067efb23b1e/docs/commerce.md)　`92c833c961897df7b04b5fd1b2db8067efb23b1e` |
| #19 経理・在庫 | [照合と予測](https://github.com/bingbai-ux/baoflow/blob/86b3bedbb761c7b6c1fc9507c716de6ec211971f/docs/finance.md)　`86b3bedbb761c7b6c1fc9507c716de6ec211971f` |
| #16 営業 | [独立審査と実行条件](https://github.com/bingbai-ux/baoflow/blob/0618bf09df835d802ffb9161b5544bfec39bd1ef/docs/growth.md)　`0618bf09df835d802ffb9161b5544bfec39bd1ef` |
| #20 法人 | [拠点別の設計](https://github.com/bingbai-ux/baoflow/blob/057050114524469538aceeb937fabc4c59b3fbc7/docs/enterprise.md)　`057050114524469538aceeb937fabc4c59b3fbc7` |

上記の組合せの結合treeは `6f3c88cc651e6c1772b7472e01f0447ddef34c5d`。配布用HTMLは SHA-256 `83dbe9e6ba55f1c5a0ffd07a462342e26a5964ded5bd84b9da7bd6c6e37bd522`。画像と説明はこの版から採取。デモ単独には社内システムのログイン、実DB、業務用権限の切替や常設処理は含まれない。

```sh
# 全履歴を取得し、作業中のファイルは残したまま #15 の専用環境から実行する
# ed589a2 で上記デモを再現。現在の機能検証は #14 の新しい組合せを使う
set -eu
set -- $(git rev-parse 32c6bbc 92c833c 86b3bed 0618bf0 0570501)
node scripts/hq-review.mjs --tree "$@"
out=$(mktemp -d)
node scripts/hq-review.mjs --html "$@" "$out/BAO-Connect.html"
shasum -a 256 "$out/BAO-Connect.html"
node scripts/hq-review.mjs --workspace "$@"
# 表示された一時環境に移動。tests/previews はChromeが必要
BAO_HQ_PREVIEW_HTML="$out/BAO-Connect.html" node --import tsx --test --test-concurrency=1 tests/previews/*.test.ts tests/previews/handoff.integration.mjs tests/hq-{cases,portal,usage,reorder,factory,file}.integration.mjs tests/finance-overview.integration.mjs tests/growth-queue.integration.ts
```

依存はロックファイルと同じ版を用意する。既存の依存がなければ専用環境で `npm ci --ignore-scripts --no-audit --no-fund`。出力先は既存ファイルを上書きしない。終了時は使用中・未回収分を残し、自分の一時環境に限り依存へのリンクを外し `git worktree remove` を使う。再生成できる中間物を保管しない。取り消す場合は#14の直前の固定版から作り直す。実環境の復元はこの手順の対象外。

### 誤った確定を防ぐ例

- 検証用の100個は税抜2,533円、税254円で税込2,787円。2行の見積は5,574円。請求参考額は税抜合計5,066円に1度だけ税507円を足すので5,573円。差額を割引にせず確認に戻し、分割も確定しない。
- 工場に結び付いた再注文は、商品原本と梱包・最低数量・合意した工場回答、顧客価格のうち早い期限、現行の担当と案件を受付側で読み直す。条件を変えた場合は再審査。保存後の応答が消えたら同じ番号を読み、再注文を作らない。
- 申告撤回時には最新版を在庫側と突合する。実消費・推定・未確認を分離。事前に固定した合成11系列44時点のうち数値予測33、的中8、欠品なし一致6、見逃し6、誤報13。保留11中10で欠品。7日間の数量の平均絶対誤差33.543個。実績による有用性は未評価で、自動発注には使わない。
- 企業の正式名や番号の欠落、同じ契約版での名称・初回条件差し替え、証拠の流用、取消後の再登録では審査をやり直す。実在、権利、契約、会計売上を合成例から推定しない。
- 9工程の既存画面向けの発行元、チャット、税計算の修正は [試験用差分](ADR-001-gate0.md) だけ。再現は `--workspace`、修正候補は `--ui-candidate` で別々の一時環境を作る。同じ5つの固定版を指定し、各環境で `BAO_TEST_STACK=isolated node --import tsx scripts/hq-process.mjs --dev` または新しい環境で `--built` を使う。候補の試験だけで元の#9を修正済みとみなさない。

## HQ-002 R4　判断と確認範囲

上のデモで65件を実行。全件異なる試験名で失敗・保留0件。名前を1行ずつ並べて昇順にした記録のSHA-256は `50c3ea2b81475cacfc07cf5b7db5a530aee39e7b902eed211e914b9da84b0a22`。型検査も通過。この65件と前版の65件は試験範囲が異なる。PC幅1,280とスマホ幅390でオフラインの実ファイルを開き、回転、見積、購入条件の比較、カート、再読込と確認の操作で外部通信の試行0件。実機や人の判断時間は未計測。

デモ採取後の [#19 修正](https://github.com/bingbai-ux/baoflow/commit/5f06741c45270cb88b0debca0f5ffe8aecde9774) は隔離保存の試験用処理と説明。旧形式の補充下書きは販売記録の出所と許諾版を確認できない。表示・保存・再照会を止め、撤回を受け付け、新しい原本で再計算する。営業の独立再審査と合わせた最新の固定版は #14 を参照。

### 受入の順序

1. このデモで重要な4点を判断する。未承認の間は共通ルートや現行画面への組込みを進めない。
2. 各担当の正本を引用し、#14の固定版で同じ手順を再現する。合成例・既存画面・隔離した認証付き処理は別に判定する。#9の候補差分、#20の契約・料金・与信は担当者の判断を保留する。
3. [公開条件 #10](https://github.com/bingbai-ux/baoflow/issues/10) は独立して確認する。従来の隔離5項目（DB、画面、データ整合性、権限、復旧）は過去の限定結果。集中負荷の性能は未達。配備先のキャッシュ、常設処理、規模、運用は未確認。DBの変更候補41本は共有・本番に未適用。環境値や実サービスが必要な処理は実行しない。

```sh
# #14記載の5つの版で作成した一時環境内で実行
export BAO_TEST_STACK=isolated
node scripts/hq-audit.mjs
npm run typecheck
npm run lint
npm test
node scripts/readiness.mjs --self-test
```

上記の監査は索引・画像・各領域間の参照・既存の経路とDB定義の差分を調べる。要件そのものや公開条件の合格を意味しない。中断、初回失敗、未検証を除外して結果を良く見せない。

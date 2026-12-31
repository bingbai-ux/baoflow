# Phase 3　入金・仕入支払・在庫照合

[確実] 基点 `87483f88980ba9a2ce25ae975ea8410ca56094b1` のコード・候補SQLと [#13](https://github.com/bingbai-ux/baoflow/issues/13) を照合した。ここで動くのは模擬照合だけ。既存台帳の書込、公開画面、契約・送金・会計接続を追加していない。運用上の権限・テーブル・サービス稼働は本番未確認。境界は [ADR-001](ADR-001-gate0.md) に従う。

## 既存の正本と残る差分

| 対象 | 現行コードで確認した責任 | Cで検証したことと、実接続までの差分 |
|---|---|---|
| 顧客入金 | `src/lib/actions/client-finance.ts` の `client_finance_command`、請求書 `client_document_packets`、申告 `client_payment_reports`、実着金 `client_payment_receipts`。`src/lib/deals/finance-next-action.ts` が未収を案内 | 新しい入金台帳なし。注文固有のCheckoutと銀行振込を同じ契約版で照合。既存入金への割当、複数件まとめての振込・手数料配賦、取消時の契約総額の扱いは未接続 |
| 製造・出荷 | `20261230090500_phase1_contract_and_release.sql` の `bao_spec.customer_funded` が注文、現行の承認・請求・条件と差引着金を照合。`factory_funded`、`assert_ready` が工場条件や前払を判定。`20261230090600_phase1_closure.sql` の完了条件は納品済みかつ請求と実着金の一致 | 前受、出荷前必要額、納品後残金を区別。模擬判定を製造開始・出荷・完了の証跡として使わない。実運用では全明細の見積・仕様・校正・工場の契約と着金・製造実績・品質・全便検収をOperationsで再確認 |
| 仕入先 | `deal_factory_payments` の履歴のほか、`20261001130755_factory_production_v1.sql` の `factory_final_terms`、`factory_terms_agreements`、`factory_transfer_reports`、`factory_bank_acknowledgments` が契約、申告、着金を分ける | `Payable` は既存業務からの読取用。複数発注への配賦、検収、前金、実測運賃、口座確認、証憑を検証。統一した請求受領・債務確定処理や支払実行は未接続。既存USD小数4桁を切り捨てず、最小通貨単位にできない額は要確認 |
| 在庫 | `src/lib/actions/{inventory,stock-entry,shipment-requests}.ts` の `inventory_items`、`inventory_transactions`、`shipment_requests` とその明細。倉庫側で確保、取消解放、出庫。顧客ポータルが利用可能数を表示 | `stockReview` は同じ顧客・商品・単位で、依頼と商品ごとに合算した確保数と出庫を確認。手持ちから確保分だけを引く。実消費は許諾付きの記録がなければ不明。棚卸差異は利用可能数を保留。外部倉庫、ロット・拠点間移動、返品、補充予測は未接続 |
| 保管 | `storage-billing.ts` の `storage_billing`・`issue_storage_invoice` と `src/lib/utils/storage-invoice.ts` の月末箱数または月中平均、入出庫作業、行別端数・税 | `storageReview` で顧客、対象月、契約版、実績、単価、発行済み金額を再照合。単価不明を0円にしない。面積・期間など異なる契約、見積と請求の配賦は未対応。購入時の概算から請求を作らない |
| 会計 | BAOが注文・検収・請求・入出金証跡を持ち、Money Forward Cloud会計を法定帳簿の正本とする方針 | `accountingReview` は仕訳候補、外部ID一致、要確認の3状態。取引先、法人、銀行、部門、案件、勘定、税区分、証憑、締め、外貨の円換算差額、手数料を区別。税務・計上・締めの判断、MF製品と利用範囲は未確定 |

## 共通シナリオと復旧

- `src/lib/finance/exercise.ts` の `exerciseSettlement(order100,buyer,'balance',Date.parse(exerciseNow),42)`。`tests/fixtures/standard-cup.ts` の合成注文で前受1,394円、加盟店手数料42円、口座着金1,352円。全便の検収後に銀行で残額1,393円を確認。顧客入金は計2,787円、口座着金は計2,745円。`pending` と `mismatch` は保留、`settled` は前受のみ。手数料・時刻は模擬値で、利用者の分割費用、料金表、納期の仮定には使わない。
- `collections.ts` の `reviewCollection` が顧客の権限と注文版を指定し、毎回 `OperationsPort.agreement` を照会し、応答後の時刻で期限を再確認。`prepareCollection` / `reconcileCollections` は取得済みの合成注文だけを扱う。`StripeCheckout` は通知と再取得、`BankInbox` は経理が確認した明細。カード番号、決済URL、戻り画面による入金判定なし。返金・異議・過入金・期限外は保留し、通知再送だけで解除しない。
- `treasury.ts` の `reviewTransfer` で請求と発注明細を照合。物品の支払には検収と品質承認の両方が必要。`authorizeTransfer` は承認規則の版・見積後の決裁記録・再認証・申請者と承認者の分離・緊急停止・残高・上限を検証する純粋な判定。支払手段の候補比較と承認済み経路を分離。総コストには月額配賦を含め、当日の出金額には含めない。`PayoutAdapter` は国内・海外とも読取のみ。`reconcileTransfer` は受付、処理中、受取証跡待ち、消込、要確認を区別。処理不明時は依頼番号や経路を変えず再照合。
- `accounting.ts` の `MoneyForward.find` で同一法人・元記録と銀行の自動仕訳を確認。応答なし・同期失敗は未達と決めつけず、再取得した外部IDと金額等が一致するまで自動再登録しない。訂正・取消は最新の外部IDを指定した別版のみ。一致する仕訳があっても他の未照合受付や外部IDの重複は保留する。経理の実行権限、送信処理、永続的な履歴保存を提供しない。
- 実装前に会社・事業者・口座・権限・金額単位・承認規則を確認する。実接続には承認を得た検証環境で、署名と再認証、権限分離、同時要求への原子的な重複防止、障害復旧、照合履歴と監査の実証が必要。既存の処理基盤と連携し別の自動送金処理を作らない。

## 再検証

`node --import tsx --test tests/finance*.test.ts` と `node --import tsx --test tests/previews/finance.test.ts`。前者は合成PDFをメモリ上で生成し、人が確認した想定の明細を使う。OCR・保存義務を検証するものではない。後者は360pxと1280pxで未確認、差異保留、再照合をキーボード操作し、画面外へのはみ出しと外部通信を検出する。`BAO_PREVIEW_OUTPUT` 指定時だけ画像を出力。

[不明] 実サービスの権限・料金・最安経路、実処理時間や要手動確認率。DBと各社テスト環境の結合、負荷検証、本番反映は今回実施していない。模擬試験だけで本番利用可とは判定しない。

# AGENTS.md — BAO Connect（Codex 用の入口）

このリポジトリで作業する前に、次の順で読むこと。

1. `docs/CODEX_HANDOFF_BAO_Connect_20261214.md` … 引き継ぎ書。現在地、次にやること、**白さんとの約束（11 章）と止まる条件（14 章）**。
2. `CLAUDE.md` … デザイン（F&C Design System）と開発の決まり。名前は CLAUDE.md だが、**このリポジトリで作業するすべての人と AI に適用する**。
3. `docs/BAOFlow_理想プロセス正本_v1.md` … 要件の正。
4. `docs/db-schema-actual.md` … DB の実際の姿。カラムを書く前に必ず確認する。

特に守ること:
- 本番（`main`、本番の画面、Production の環境変数、本番DB）への変更は、白さんの承認を得てから。
- DB の変更は追加だけ。反映は白さんが「反映して」と言ってから。
- テストで実在の顧客・工場にメールや通知を送らない。
- 鍵（秘密の値）を表示・復号しない。
- 作業ブランチは `claude/redesign-process-1`。触る Vercel のプロジェクトは `baoflow` だけ。

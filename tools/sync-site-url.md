# サイトURLの一括検査・同期（`tools/sync-site-url.mjs`）

独自ドメインへの移行や、別サロンへの横展開（リポジトリ複製）のときに、12ファイル・36か所へ分散している公開サイトURLを漏れなく揃えるためのツールです。

## 対象ファイル（全12ファイル）

- `gas/Code.gs`（`SITE_URL`：確認・変更・キャンセルメールのリンク元）
- 公開HTML 8ページ（`index.html`, `gallery.html`, `menu.html`, `staff.html`, `reviews.html`, `reserve.html`, `mypage.html`, `privacy.html` の `canonical` / `og:url` / `og:image`）
- `sitemap.xml`（検索対象7ページ）
- `robots.txt`（`Sitemap:` 行）
- `404.html`（深い不存在URL時の `<base>` パス）

## 使い方

現在の全12ファイルが `gas/Code.gs` の `SITE_URL` と一致しているか確認する（変更なし）：

```bash
node tools/sync-site-url.mjs --check
```

独自ドメインまたは新サロンのURLへ一括更新する（ローカルファイルのみ変更。commit・push・GASデプロイは行わない）：

```bash
node tools/sync-site-url.mjs --write https://example-barber.jp/
```

更新後は `node tools/sync-site-url.mjs --check` と `node tools/audit-store-config.mjs` を実行して整合を確認してください。`gas/Code.gs` が変わるため、メールのリンク先を本番へ反映するには GAS の再デプロイが必要です。

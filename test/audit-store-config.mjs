import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { auditStoreConfig } from '../tools/audit-store-config.mjs';
import { URL_HTML_PAGES } from '../tools/sync-site-url.mjs';

const ROOT = resolve(new URL('..', import.meta.url).pathname);

test('現在のリポジトリは店舗設定の整合エラーが0件で、未設定の引渡し項目を警告として検出する', async () => {
  const report = await auditStoreConfig(ROOT);
  assert.equal(report.ok, true, `想定外の整合エラー: ${report.errors.join(', ')}`);
  assert.equal(report.errors.length, 0);
  assert.ok(report.checkedImages >= 10, 'ローカル画像を10件以上検証する');
  assert.ok(report.warnings.length >= 1, '事業者情報・github.io等の本番引渡し前項目を警告に出す');
});

test('他店舗へ複製した際に店名や電話番号の書き換え漏れがあればエラーで止める', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'salon-audit-'));
  try {
    for (const entry of [...URL_HTML_PAGES, 'admin-google.html', '404.html', 'sitemap.xml', 'robots.txt', 'gas/Code.gs', 'assets']) {
      await cp(resolve(ROOT, entry), resolve(dir, entry), { recursive: true });
    }
    const gasPath = resolve(dir, 'gas/Code.gs');
    const brokenGas = (await readFile(gasPath, 'utf8')).replace("const SALON_TEL     = '080-4498-7036';", "const SALON_TEL     = '090-9999-9999';");
    await writeFile(gasPath, brokenGas, 'utf8');

    const report = await auditStoreConfig(dir);
    assert.equal(report.ok, false);
    assert.ok(report.errors.some(msg => msg.includes('電話番号が不一致')), '電話番号の不一致を検出する');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

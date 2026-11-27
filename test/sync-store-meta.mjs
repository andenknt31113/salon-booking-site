import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { auditStoreConfig } from '../tools/audit-store-config.mjs';
import { URL_HTML_PAGES } from '../tools/sync-site-url.mjs';
import { syncStoreMeta } from '../tools/sync-store-meta.mjs';

const ROOT = resolve(new URL('..', import.meta.url).pathname);

test('現在のリポジトリの全10ファイルで店舗メタ情報が assets/js/data.js と一致している', async () => {
  const result = await syncStoreMeta({ root: ROOT, write: false });
  assert.equal(result.ok, true, `不一致: ${result.changed.join(', ')}`);
  assert.equal(result.total, 10);
});

test('別サロン向けに data.js を書き換えた後、sync-store-meta --write 1発で全10ファイルが揃い監査も通る', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'salon-meta-sync-'));
  try {
    for (const entry of [...URL_HTML_PAGES, 'admin-google.html', '404.html', 'sitemap.xml', 'robots.txt', 'gas/Code.gs', 'assets']) {
      await cp(resolve(ROOT, entry), resolve(dir, entry), { recursive: true });
    }
    const dataPath = resolve(dir, 'assets/js/data.js');
    const updatedData = (await readFile(dataPath, 'utf8'))
      .replace("name: 'ZER01',", "name: 'KASHIWA CUT',")
      .replace("nameSub: 'barber/lounge',", "nameSub: 'mens salon',")
      .replace("tel: '080-4498-7036',", "tel: '04-7100-0000',")
      .replace("address: '茨城県龍ケ崎市中根台1丁目1-1 ロイヤルヤエ 002',", "address: '千葉県柏市柏1-2-3 ビル2F',")
      .replace(/mapEmbedUrl: '[^']+',/, "mapEmbedUrl: 'https://www.google.com/maps/embed?pb=!1m18!test-kashiwa',")
      .replace("name: 'MATTEO',", "name: 'KENJI',");
    await writeFile(dataPath, updatedData, 'utf8');

    const beforeCheck = await syncStoreMeta({ root: dir, write: false });
    assert.equal(beforeCheck.ok, false);
    assert.equal(beforeCheck.changed.length, 10, '全10ファイルのズレを検出する');

    const synced = await syncStoreMeta({ root: dir, write: true });
    assert.equal(synced.ok, true);
    assert.equal(synced.brand, 'KASHIWA CUT mens salon');

    const afterCheck = await syncStoreMeta({ root: dir, write: false });
    assert.equal(afterCheck.ok, true);

    const audit = await auditStoreConfig(dir);
    assert.equal(audit.ok, true, `同期後に監査エラーが残らない: ${audit.errors.join(', ')}`);
    const adminGoogle = await readFile(resolve(dir, 'admin-google.html'), 'utf8');
    assert.match(adminGoogle, /<title>店舗の管理 \| KASHIWA CUT<\/title>/);
    assert.match(adminGoogle, /<p class="eyebrow">KASHIWA CUT mens salon<\/p>/);
    assert.match(adminGoogle, /<strong>KASHIWA CUT 店舗の管理<\/strong>/);
    const indexHtml = await readFile(resolve(dir, 'index.html'), 'utf8');
    assert.match(indexHtml, /<iframe src="https:\/\/www\.google\.com\/maps\/embed\?pb=!1m18!test-kashiwa" title="KASHIWA CUTの場所を示すGoogleマップ"/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

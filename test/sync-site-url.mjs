import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { normalizeSiteUrl, syncSiteUrl, URL_HTML_PAGES } from '../tools/sync-site-url.mjs';

const ROOT = resolve(new URL('..', import.meta.url).pathname);

async function makeTempCopy() {
  const dir = await mkdtemp(join(tmpdir(), 'salon-url-sync-'));
  const files = [...URL_HTML_PAGES, '404.html', 'sitemap.xml', 'robots.txt', 'gas/Code.gs'];
  for (const file of files) {
    await cp(resolve(ROOT, file), resolve(dir, file), { recursive: true });
  }
  return dir;
}

test('現在のリポジトリの全12ファイルが同じサイトURLで一致している', async () => {
  const result = await syncSiteUrl({ root: ROOT, write: false });
  assert.equal(result.ok, true, `不一致: ${result.changed.join(', ')}`);
  assert.equal(result.total, 12);
});

test('不正なURL形式・HTTP・ローカルアドレス・クエリ付きは拒否する', () => {
  for (const invalid of [
    '', 'http://example.jp/', 'javascript:alert(1)', 'https://localhost/',
    'https://127.0.0.1/', 'https://example.jp/?a=1', 'https://example.jp/#top',
    'https://user:pass@example.jp/'
  ]) {
    assert.throws(() => normalizeSiteUrl(invalid), new RegExp('.'), `拒否すべきURL: ${invalid}`);
  }
  assert.equal(normalizeSiteUrl('https://example.jp'), 'https://example.jp/');
  assert.equal(normalizeSiteUrl('https://org.github.io/barber-tokyo'), 'https://org.github.io/barber-tokyo/');
});

test('独自ドメイン（ルート配信）と別リポジトリ（サブパス配信）の両方へ一括同期し、ズレも検出できる', async () => {
  const dir = await makeTempCopy();
  try {
    // 1. 独自ドメインへ切替
    const custom = await syncSiteUrl({ root: dir, targetUrl: 'https://zer01-barber.jp', write: true });
    assert.equal(custom.ok, true);
    assert.equal(custom.url, 'https://zer01-barber.jp/');
    assert.equal(custom.changed.length, 12);
    assert.equal((await syncSiteUrl({ root: dir, write: false })).ok, true);
    const notFoundCustom = await readFile(resolve(dir, '404.html'), 'utf8');
    assert.match(notFoundCustom, /base\.href = '\/';/);
    const sitemapCustom = await readFile(resolve(dir, 'sitemap.xml'), 'utf8');
    assert.match(sitemapCustom, /<loc>https:\/\/zer01-barber\.jp\/reserve\.html<\/loc>/);

    // 2. 別サロンの GitHub Pages サブパスへ切替
    const subpath = await syncSiteUrl({ root: dir, targetUrl: 'https://other-salon.github.io/barber-kashiwa/', write: true });
    assert.equal(subpath.ok, true);
    assert.equal((await syncSiteUrl({ root: dir, write: false })).ok, true);
    const notFoundSub = await readFile(resolve(dir, '404.html'), 'utf8');
    assert.match(notFoundSub, /'\/barber-kashiwa\/'/);

    // 3. 1ファイルだけズレた状態を検出する
    const brokenRobots = (await readFile(resolve(dir, 'robots.txt'), 'utf8'))
      .replace('barber-kashiwa', 'old-salon');
    await writeFile(resolve(dir, 'robots.txt'), brokenRobots, 'utf8');
    const check = await syncSiteUrl({ root: dir, write: false });
    assert.equal(check.ok, false);
    assert.deepEqual(check.changed, ['robots.txt']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

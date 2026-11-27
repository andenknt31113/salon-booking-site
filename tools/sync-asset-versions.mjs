// お客様向けHTMLのJS・CSS読込URLへ、ファイル内容から作った版を付ける。外部へ接続しない。
//   node tools/sync-asset-versions.mjs --check   ずれがあれば一覧を出して終了コード1
//   node tools/sync-asset-versions.mjs --write   ずれているHTMLだけを書き換える
// メニュー・店舗情報の初期表示は変えない。それは tools/publish-menus.mjs の担当。
import { readdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { syncAssetVersions } from './public-content.mjs';

const ROOT = new URL('../', import.meta.url);
// 管理画面は、入口・管理HTML・管理JSを一つの版で揃えて読む設計（iframeのURLにも同じ版を書く）。
// 内容hashでは揃えられないため対象外。版の一致は test/final-release-static.mjs が検査する。
export const MANUAL_VERSION_PAGES = Object.freeze(['admin.html', 'admin-google.html']);
const LOCAL_ASSET_TAG = /<(?:script|link)\b[^>]*?\b(?:src|href)=["'](assets\/(?:js|css)\/[A-Za-z0-9._-]+\.(?:js|css)(?:\?[^"']*)?)["']/gi;

export async function auditAdminAssetVersions(root = ROOT) {
  const readAsset = name => readFile(new URL(name, root), 'utf8');
  const problems = [];
  const portalJs = await readAsset('assets/js/admin-portal.js');
  const frameMatch = portalJs.match(/frame\.src\s*=\s*['"]([^'"]+)['"]/);
  const frameUrl = frameMatch ? new URL(frameMatch[1], 'https://site.invalid/') : null;
  const expected = frameUrl ? frameUrl.searchParams.get('v') || '' : '';
  if (!expected) problems.push('assets/js/admin-portal.js の frame.src に ?v= 版番号がありません');
  for (const page of MANUAL_VERSION_PAGES) {
    const html = await readAsset(page);
    for (const match of html.matchAll(LOCAL_ASSET_TAG)) {
      const ref = match[1];
      const parsed = new URL(ref, 'https://site.invalid/');
      const token = parsed.searchParams.get('v') || '';
      if (!token) problems.push(`${page}: ${ref} に ?v= 版番号がありません`);
      else if (expected && token !== expected) problems.push(`${page}: ${ref} の版（${token}）が管理版（${expected}）と一致しません`);
    }
  }
  return { ok: problems.length === 0, version: expected, problems };
}

export async function staleAssetVersions(root = ROOT) {
  const readAsset = name => readFile(new URL(name, root), 'utf8');
  const stale = [];
  for (const name of (await readdir(root)).filter(file => file.endsWith('.html')
      && !MANUAL_VERSION_PAGES.includes(file)).sort()) {
    const previous = await readAsset(name);
    const next = await syncAssetVersions(previous, readAsset);
    if (next !== previous) stale.push({ name, next });
  }
  return stale;
}

const invokedPath = process.argv[1] ? await realpath(process.argv[1]).catch(() => '') : '';
if (fileURLToPath(import.meta.url) === invokedPath) {
  const mode = process.argv[2];
  if (!['--check', '--write'].includes(mode) || process.argv.length !== 3) {
    console.error('--check または --write を指定してください。');
    process.exitCode = 1;
  } else {
    const stale = await staleAssetVersions();
    const adminAudit = mode === '--check' ? await auditAdminAssetVersions() : { ok: true, problems: [] };
    if (!stale.length && adminAudit.ok) console.log('お客様向けHTML・管理画面HTMLの読込URLは、JS・CSSの現在の内容・管理版と一致しています。');
    else if (mode === '--check') {
      if (stale.length) {
        console.error('JS・CSSの内容と読込URLの版がずれています：' + stale.map(file => file.name).join('、')
          + '。node tools/sync-asset-versions.mjs --write で揃えてください。');
      }
      if (!adminAudit.ok) {
        console.error('管理画面HTMLの読込版に不備があります：\n  - ' + adminAudit.problems.join('\n  - '));
      }
      process.exitCode = 1;
    } else {
      for (const file of stale) await writeFile(new URL(file.name, ROOT), file.next, 'utf8');
      console.log('読込URLの版を揃えました：' + stale.map(file => file.name).join('、') + '。公開・commitは行っていません。');
    }
  }
}

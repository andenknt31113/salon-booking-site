// サイトURL（独自ドメイン移行・他サロン横展開）の全12ファイル一括検査・同期ツール。
// 使い方:
//   node tools/sync-site-url.mjs --check
//   node tools/sync-site-url.mjs --write https://example.jp/
import { readFile, realpath, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export const URL_HTML_PAGES = Object.freeze([
  'index.html', 'gallery.html', 'menu.html', 'staff.html',
  'reviews.html', 'reserve.html', 'mypage.html', 'privacy.html'
]);
export const SITEMAP_PAGES = Object.freeze([
  ['', '1.0'], ['reserve.html', '0.9'], ['menu.html', '0.8'],
  ['staff.html', '0.6'], ['gallery.html', '0.6'], ['reviews.html', '0.5'], ['privacy.html', '0.2']
]);

const SITE_URL_DECL = /(const SITE_URL\s*=\s*')([^']+)(';)/;
const CANONICAL_TAG = /(<link\s+rel="canonical"\s+href=")([^"]+)("\s*\/>)/;
const OG_URL_TAG = /(<meta\s+property="og:url"\s+content=")([^"]+)("\s*\/>)/;
const OG_IMAGE_TAG = /(<meta\s+property="og:image"\s+content=")([^"]+)("\s*\/>)/;
const ROBOTS_SITEMAP = /(^Sitemap:\s*)(\S+)(\s*$)/m;
const NOT_FOUND_BASE_LINE = /(base\.href\s*=\s*)([^;\n]+)(;)/;

function escapeRegex(text) {
  return text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
}

export function normalizeSiteUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) throw new Error('サイトURLを指定してください（例: https://example.jp/）。');
  let parsed;
  try { parsed = new URL(raw.trim()); } catch { throw new Error(`URLの形式が正しくありません: ${raw}`); }
  if (parsed.protocol !== 'https:') throw new Error('公開サイトURLは https:// で始めてください。');
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('サイトURLに認証情報・クエリ・ハッシュは含められません。');
  }
  if (/^(?:localhost|127\.0\.0\.1|\[::1\])$/i.test(parsed.hostname)) {
    throw new Error('ローカル検証用アドレスは公開サイトURLに設定できません。');
  }
  let pathname = parsed.pathname.replace(/\/+/g, '/');
  if (!pathname.endsWith('/')) pathname += '/';
  if (!/^\/(?:[A-Za-z0-9._-]+\/)*$/.test(pathname)) {
    throw new Error(`パスに利用できない文字が含まれています: ${pathname}`);
  }
  return `${parsed.origin}${pathname}`;
}

export async function readCanonicalSiteUrl(root = ROOT) {
  const code = await readFile(resolve(root, 'gas/Code.gs'), 'utf8');
  const match = code.match(SITE_URL_DECL);
  if (!match) throw new Error('gas/Code.gs から SITE_URL の定義を見つけられません。');
  return normalizeSiteUrl(match[2]);
}

function replaceExactlyOne(source, pattern, replacer, label) {
  const matches = [...source.matchAll(new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : pattern.flags + 'g'))];
  if (matches.length !== 1) throw new Error(`${label} の対象箇所が1件に特定できません（検出: ${matches.length}件）。`);
  return source.replace(pattern, replacer);
}

function baseHrefExpression(siteUrl) {
  const { pathname } = new URL(siteUrl);
  if (pathname === '/') return "'/'";
  const prefix = pathname.replace(/\/$/, '');
  return `/^${escapeRegex(prefix)}(?:\\/|$)/.test(location.pathname) ? '${pathname}' : '/'`;
}

export async function planSiteUrlSync({ root = ROOT, targetUrl } = {}) {
  const url = normalizeSiteUrl(targetUrl || await readCanonicalSiteUrl(root));
  const files = [];

  // 1. gas/Code.gs
  {
    const name = 'gas/Code.gs';
    const previous = await readFile(resolve(root, name), 'utf8');
    const next = replaceExactlyOne(previous, SITE_URL_DECL, (_m, a, _old, c) => `${a}${url}${c}`, `${name} SITE_URL`);
    files.push({ name, previous, next, changed: previous !== next });
  }

  // 2. HTML 8ページ（canonical / og:url / og:image）
  for (const name of URL_HTML_PAGES) {
    const previous = await readFile(resolve(root, name), 'utf8');
    const pageUrl = name === 'index.html' ? url : `${url}${name}`;
    const ogImageUrl = `${url}assets/ogp.png`;
    let next = replaceExactlyOne(previous, CANONICAL_TAG, (_m, a, _old, c) => `${a}${pageUrl}${c}`, `${name} canonical`);
    next = replaceExactlyOne(next, OG_URL_TAG, (_m, a, _old, c) => `${a}${pageUrl}${c}`, `${name} og:url`);
    next = replaceExactlyOne(next, OG_IMAGE_TAG, (_m, a, _old, c) => `${a}${ogImageUrl}${c}`, `${name} og:image`);
    files.push({ name, previous, next, changed: previous !== next });
  }

  // 3. sitemap.xml
  {
    const name = 'sitemap.xml';
    const previous = await readFile(resolve(root, name), 'utf8');
    const next = '<?xml version="1.0" encoding="UTF-8"?>\n'
      + '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n'
      + SITEMAP_PAGES.map(([page, priority]) => `  <url><loc>${url}${page}</loc><priority>${priority}</priority></url>`).join('\n')
      + '\n</urlset>';
    const normalizedPrev = previous.replace(/\r\n/g, '\n');
    const withTrailing = normalizedPrev.endsWith('\n') ? `${next}\n` : next;
    files.push({ name, previous, next: withTrailing, changed: normalizedPrev !== withTrailing });
  }

  // 4. robots.txt
  {
    const name = 'robots.txt';
    const previous = await readFile(resolve(root, name), 'utf8');
    const next = replaceExactlyOne(previous, ROBOTS_SITEMAP, (_m, a, _old, c) => `${a}${url}sitemap.xml${c}`, `${name} Sitemap`);
    files.push({ name, previous, next, changed: previous !== next });
  }

  // 5. 404.html
  {
    const name = '404.html';
    const previous = await readFile(resolve(root, name), 'utf8');
    const expr = baseHrefExpression(url);
    const next = replaceExactlyOne(previous, NOT_FOUND_BASE_LINE, (_m, a, _old, c) => `${a}${expr}${c}`, `${name} base.href`);
    files.push({ name, previous, next, changed: previous !== next });
  }

  const changed = files.filter(file => file.changed).map(file => file.name);
  return { url, files, changed };
}

export async function syncSiteUrl({ root = ROOT, targetUrl, write = false } = {}) {
  const plan = await planSiteUrlSync({ root, targetUrl });
  if (!write) return { ok: plan.changed.length === 0, url: plan.url, changed: plan.changed, total: plan.files.length };
  for (const file of plan.files) {
    if (file.changed) await writeFile(resolve(root, file.name), file.next, 'utf8');
  }
  return { ok: true, url: plan.url, changed: plan.changed, total: plan.files.length };
}

const invoked = process.argv[1] ? await realpath(process.argv[1]).catch(() => '') : '';
if (fileURLToPath(import.meta.url) === invoked) {
  try {
    const [, , mode, rawUrl] = process.argv;
    if (mode === '--check' && process.argv.length <= 4) {
      const result = await syncSiteUrl({ root: ROOT, targetUrl: rawUrl, write: false });
      if (result.ok) {
        console.log(`サイトURLは全 ${result.total} ファイルで一致しています：${result.url}`);
      } else {
        console.error(`サイトURL（${result.url}）と一致しないファイルがあります：${result.changed.join(', ')}`);
        process.exitCode = 1;
      }
    } else if (mode === '--write' && process.argv.length === 4) {
      const result = await syncSiteUrl({ root: ROOT, targetUrl: rawUrl, write: true });
      console.log(result.changed.length
        ? `サイトURLを ${result.url} へ揃えました（更新: ${result.changed.join(', ')}）。公開・commit・GASデプロイは行っていません。`
        : `サイトURLは既に全 ${result.total} ファイルで ${result.url} に揃っています。`);
    } else {
      throw new Error('使い方:\n  node tools/sync-site-url.mjs --check [https://.../]\n  node tools/sync-site-url.mjs --write https://.../');
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

// assets/js/data.js を正本として、gas/Code.gs の店舗基本定数と
// 各HTMLの og:site_name・タイトル店名を一括検査・同期するツール（他サロン横展開・店名/住所変更用）。
// 使い方:
//   node tools/sync-store-meta.mjs --check
//   node tools/sync-store-meta.mjs --write
import { readFile, realpath, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { URL_HTML_PAGES } from './sync-site-url.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function loadSalon(dataSource) {
  const ctx = vm.createContext({});
  vm.runInContext(dataSource + '\n;globalThis.__SALON = SALON;', ctx);
  return ctx.__SALON;
}

function escapeSingleQuoted(value) {
  return String(value ?? '').replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\r?\n/g, ' ');
}

function escapeHtmlAttr(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function replaceExactlyOne(source, pattern, replacer, label) {
  const flags = pattern.flags.includes('g') ? pattern.flags : pattern.flags + 'g';
  const matches = [...source.matchAll(new RegExp(pattern.source, flags))];
  if (matches.length !== 1) throw new Error(`${label} の対象箇所が1件に特定できません（検出: ${matches.length}件）。`);
  return source.replace(pattern, replacer);
}

function replaceBrandInTitle(title, previousBrand, nextBrand, isIndex) {
  if (previousBrand && title.includes(previousBrand)) {
    return title.replaceAll(previousBrand, nextBrand);
  }
  const parts = title.split('｜');
  if (parts.length === 2) {
    return isIndex ? `${nextBrand}｜${parts[1]}` : `${parts[0]}｜${nextBrand}`;
  }
  return title.includes(nextBrand) ? title : `${title}｜${nextBrand}`;
}

export async function planStoreMetaSync(root = ROOT) {
  const dataSource = await readFile(resolve(root, 'assets/js/data.js'), 'utf8');
  const salon = loadSalon(dataSource);
  const shortName = String(salon.name || '').trim();
  const fullBrand = `${shortName} ${String(salon.nameSub || '').trim()}`.trim();
  if (!shortName || !fullBrand) throw new Error('assets/js/data.js の SALON.name が空です。');
  const primaryStaff = Array.isArray(salon.staff) && salon.staff[0] ? salon.staff[0] : null;
  if (!primaryStaff || !primaryStaff.id || !primaryStaff.name) {
    throw new Error('assets/js/data.js の SALON.staff[0]（id / name）が必要です。');
  }

  const files = [];

  // 1. gas/Code.gs の基本店舗定数5件
  const gasPath = 'gas/Code.gs';
  const gasPrev = await readFile(resolve(root, gasPath), 'utf8');
  const prevGasBrand = gasPrev.match(/^const\s+SALON_NAME\s*=\s*'([^']*)'\s*;/m)?.[1] || '';
  let gasNext = gasPrev;
  const gasReplacements = [
    ['SALON_NAME', fullBrand],
    ['SALON_TEL', String(salon.tel || '')],
    ['SALON_ADDRESS', String(salon.address || '')],
    ['SALON_STAFF_ID', String(primaryStaff.id)],
    ['SALON_STAFF_NAME', String(primaryStaff.name)]
  ];
  for (const [constName, value] of gasReplacements) {
    const pattern = new RegExp(`(^const\\s+${constName}\\s*=\\s*')([^']*)(';.*$)`, 'm');
    gasNext = replaceExactlyOne(gasNext, pattern, (_m, a, _old, c) => `${a}${escapeSingleQuoted(value)}${c}`, `${gasPath} ${constName}`);
  }
  files.push({ name: gasPath, previous: gasPrev, next: gasNext, changed: gasPrev !== gasNext });

  // 2. 公開HTML 8件の og:site_name / title / og:title
  const safeBrand = escapeHtmlAttr(fullBrand);
  for (const page of URL_HTML_PAGES) {
    const previous = await readFile(resolve(root, page), 'utf8');
    const prevSiteName = previous.match(/<meta\s+property="og:site_name"\s+content="([^"]+)"/)?.[1] || prevGasBrand;
    const isIndex = page === 'index.html';
    let next = replaceExactlyOne(
      previous,
      /(<meta\s+property="og:site_name"\s+content=")([^"]+)("\s*\/>)/,
      (_m, a, _old, c) => `${a}${safeBrand}${c}`,
      `${page} og:site_name`
    );
    next = replaceExactlyOne(
      next,
      /(<title>)([^<]+)(<\/title>)/,
      (_m, a, oldTitle, c) => `${a}${replaceBrandInTitle(oldTitle, prevSiteName, safeBrand, isIndex)}${c}`,
      `${page} title`
    );
    next = replaceExactlyOne(
      next,
      /(<meta\s+property="og:title"\s+content=")([^"]+)("\s*\/>)/,
      (_m, a, oldTitle, c) => `${a}${replaceBrandInTitle(oldTitle, prevSiteName, safeBrand, isIndex)}${c}`,
      `${page} og:title`
    );
    if (isIndex) {
      if (salon.mapEmbedUrl) {
        next = replaceExactlyOne(
          next,
          /(<iframe\s+src=")([^"]+)("\s+title="[^"]*Googleマップ")/,
          (_m, a, _old, c) => `${a}${escapeHtmlAttr(salon.mapEmbedUrl)}${c}`,
          `${page} map iframe src`
        );
      }
      next = replaceExactlyOne(
        next,
        /(<iframe\s+src="[^"]+"\s+title=")([^"]*Googleマップ)(")/,
        (_m, a, _old, c) => `${a}${escapeHtmlAttr(`${shortName}の場所を示すGoogleマップ`)}${c}`,
        `${page} map iframe title`
      );
    }
    files.push({ name: page, previous, next, changed: previous !== next });
  }

  // 3. admin-google.html の title・eyebrow・workspace-bar 店名
  {
    const page = 'admin-google.html';
    const previous = await readFile(resolve(root, page), 'utf8');
    let next = replaceExactlyOne(
      previous,
      /(<title>店舗の管理\s*\|\s*)([^<]+)(<\/title>)/,
      (_m, a, _old, c) => `${a}${escapeHtmlAttr(shortName)}${c}`,
      `${page} title`
    );
    next = replaceExactlyOne(
      next,
      /(<p\s+class="eyebrow">)([^<]+)(<\/p>)/,
      (_m, a, _old, c) => `${a}${safeBrand}${c}`,
      `${page} eyebrow`
    );
    next = replaceExactlyOne(
      next,
      /(<header\s+class="workspace-bar">\s*<strong>)([^<]+?)(\s+店舗の管理<\/strong>)/,
      (_m, a, _old, c) => `${a}${escapeHtmlAttr(shortName)}${c}`,
      `${page} workspace-bar title`
    );
    files.push({ name: page, previous, next, changed: previous !== next });
  }

  const changed = files.filter(file => file.changed).map(file => file.name);
  return { brand: fullBrand, shortName, files, changed };
}

export async function syncStoreMeta({ root = ROOT, write = false } = {}) {
  const plan = await planStoreMetaSync(root);
  if (!write) return { ok: plan.changed.length === 0, brand: plan.brand, changed: plan.changed, total: plan.files.length };
  for (const file of plan.files) {
    if (file.changed) await writeFile(resolve(root, file.name), file.next, 'utf8');
  }
  return { ok: true, brand: plan.brand, changed: plan.changed, total: plan.files.length };
}

const invoked = process.argv[1] ? await realpath(process.argv[1]).catch(() => '') : '';
if (fileURLToPath(import.meta.url) === invoked) {
  try {
    const mode = process.argv[2];
    if (mode === '--check' && process.argv.length === 3) {
      const result = await syncStoreMeta({ root: ROOT, write: false });
      if (result.ok) {
        console.log(`店舗メタ情報は全 ${result.total} ファイルで一致しています：${result.brand}`);
      } else {
        console.error(`assets/js/data.js（${result.brand}）と一致しないファイルがあります：${result.changed.join(', ')}`);
        process.exitCode = 1;
      }
    } else if (mode === '--write' && process.argv.length === 3) {
      const result = await syncStoreMeta({ root: ROOT, write: true });
      console.log(result.changed.length
        ? `店舗メタ情報を ${result.brand} へ揃えました（更新: ${result.changed.join(', ')}）。公開・commit・GASデプロイは行っていません。`
        : `店舗メタ情報は既に全 ${result.total} ファイルで ${result.brand} に揃っています。`);
    } else {
      throw new Error('使い方:\n  node tools/sync-store-meta.mjs --check\n  node tools/sync-store-meta.mjs --write');
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

// 店舗設定の横断監査ツール（ZER01本番引渡し確認＆他サロン横展開時の設定漏れ検出）。
// 使い方:
//   node tools/audit-store-config.mjs [--strict] [--json] [--template-checklist]
import { existsSync } from 'node:fs';
import { readFile, realpath } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { syncSiteUrl, URL_HTML_PAGES } from './sync-site-url.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function loadSalonConfig(dataSource) {
  const ctx = vm.createContext({});
  vm.runInContext(dataSource + '\n;globalThis.__SALON = SALON;', ctx);
  return ctx.__SALON;
}

function extractGasConst(source, name) {
  const match = source.match(new RegExp(`^const\\s+${name}\\s*=\\s*'([^']*)'\\s*;`, 'm'));
  return match ? match[1] : null;
}

export async function auditStoreConfig(root = ROOT) {
  const errors = [];
  const warnings = [];

  const [dataSource, gasSource, privacyHtml] = await Promise.all([
    readFile(resolve(root, 'assets/js/data.js'), 'utf8'),
    readFile(resolve(root, 'gas/Code.gs'), 'utf8'),
    readFile(resolve(root, 'privacy.html'), 'utf8')
  ]);
  const salon = loadSalonConfig(dataSource);
  const fullBrand = `${salon.name || ''} ${salon.nameSub || ''}`.trim();

  // 1. data.js と gas/Code.gs の基本店舗情報一致
  const gasChecks = [
    ['SALON_NAME', fullBrand, '店名'],
    ['SALON_TEL', salon.tel || '', '電話番号'],
    ['SALON_ADDRESS', salon.address || '', '住所'],
    ['SALON_STAFF_ID', salon.staff?.[0]?.id || '', '代表スタッフID'],
    ['SALON_STAFF_NAME', salon.staff?.[0]?.name || '', '代表スタッフ名']
  ];
  for (const [constName, expected, label] of gasChecks) {
    const actual = extractGasConst(gasSource, constName);
    if (actual !== expected) {
      errors.push(`${label}が不一致です（data.js: "${expected}" / gas/Code.gs ${constName}: "${actual}"）`);
    }
  }

  // 2. 公開HTML 8件のタイトル・OGP、index.html の地図 iframe、admin-google.html の店名
  const shortName = String(salon.name || '').trim();
  for (const page of URL_HTML_PAGES) {
    const html = await readFile(resolve(root, page), 'utf8');
    const title = html.match(/<title>([^<]+)<\/title>/)?.[1] || '';
    const ogSite = html.match(/<meta\s+property="og:site_name"\s+content="([^"]+)"/)?.[1] || '';
    if (!title.includes(fullBrand)) errors.push(`${page} の <title> に店名「${fullBrand}」が含まれていません`);
    if (ogSite !== fullBrand) errors.push(`${page} の og:site_name（"${ogSite}"）が店名「${fullBrand}」と一致しません`);
    if (page === 'index.html') {
      const mapMatch = html.match(/<iframe\s+src="([^"]+)"\s+title="([^"]*Googleマップ)"/);
      if (!mapMatch) {
        errors.push('index.html の Googleマップ iframe が見つかりません');
      } else {
        const iframeSrc = mapMatch[1].replaceAll('&amp;', '&');
        const iframeTitle = mapMatch[2];
        if (salon.mapEmbedUrl && iframeSrc !== salon.mapEmbedUrl) {
          errors.push('index.html の Googleマップ iframe src が data.js の SALON.mapEmbedUrl と一致しません');
        }
        if (shortName && !iframeTitle.includes(shortName)) {
          errors.push(`index.html の Googleマップ iframe title（"${iframeTitle}"）に店名「${shortName}」が含まれていません`);
        }
      }
    }
  }
  const adminGoogleHtml = await readFile(resolve(root, 'admin-google.html'), 'utf8');
  const adminGoogleTitle = adminGoogleHtml.match(/<title>([^<]+)<\/title>/)?.[1] || '';
  if (!adminGoogleTitle.includes(shortName)) {
    errors.push(`admin-google.html の <title>（"${adminGoogleTitle}"）に店名「${salon.name}」が含まれていません`);
  }
  const adminGoogleEyebrow = adminGoogleHtml.match(/<p\s+class="eyebrow">([^<]+)<\/p>/)?.[1] || '';
  if (adminGoogleEyebrow !== fullBrand) {
    errors.push(`admin-google.html の eyebrow（"${adminGoogleEyebrow}"）が店名「${fullBrand}」と一致しません`);
  }
  const adminGoogleBar = adminGoogleHtml.match(/<header\s+class="workspace-bar">\s*<strong>([^<]+)<\/strong>/)?.[1] || '';
  if (!adminGoogleBar.includes(shortName)) {
    errors.push(`admin-google.html の管理ヘッダー（"${adminGoogleBar}"）に店名「${salon.name}」が含まれていません`);
  }

  // 3. サイトURL 12ファイルの一致
  const urlCheck = await syncSiteUrl({ root, write: false });
  if (!urlCheck.ok) {
    errors.push(`サイトURL（${urlCheck.url}）と一致しないファイルがあります: ${urlCheck.changed.join(', ')}`);
  }

  // 4. ローカル画像パスの実在確認
  const localImages = new Set();
  for (const value of [
    salon.logo, salon.heroImage,
    ...(salon.staff || []).map(s => s.image),
    ...(salon.styles || []).map(s => s.image),
    ...(salon.coupons || []).map(c => c.image),
    ...(salon.menuCategories || []).flatMap(cat => (cat.items || []).map(i => i.image))
  ]) {
    if (typeof value === 'string' && value.startsWith('assets/')) localImages.add(value);
  }
  for (const imgPath of localImages) {
    if (!existsSync(resolve(root, imgPath))) {
      errors.push(`data.js が参照する画像ファイルが見つかりません: ${imgPath}`);
    }
  }

  // 5. 本番公開・店主引渡し・横展開に向けた未設定チェック（警告）
  if (!salon.reservationEndpoint) warnings.push('SALON.reservationEndpoint が未設定です（予約が届きません）');
  if (!salon.operator) warnings.push('SALON.operator（事業者名）が未設定です（現在は店名で代替表示）');
  if (!salon.operatorName) warnings.push('SALON.operatorName（代表者名）が未設定です');
  if (!salon.contactEmail) warnings.push('SALON.contactEmail（プライバシー窓口メール）が未設定です');
  if (!salon.privacyUpdated) warnings.push('SALON.privacyUpdated（プライバシーポリシー制定日）が未設定です（「準備中」表示）');
  if (!salon.lineAddUrl) warnings.push('SALON.lineAddUrl（LINE公式アカウント友だち追加URL）が未設定です');
  if (/制作担当者のGoogleアカウントで予約システムを運用/.test(privacyHtml)) {
    warnings.push('privacy.html に制作担当者アカウント運用の暫定記載が残っています（店舗アカウント移管後に更新が必要）');
  }
  if (/\.github\.io\//i.test(urlCheck.url)) {
    warnings.push(`公開URLが github.io（${urlCheck.url}）のままです（独自ドメイン移行時は tools/sync-site-url.mjs --write を使用）`);
  }

  return {
    ok: errors.length === 0,
    brand: fullBrand,
    siteUrl: urlCheck.url,
    checkedImages: localImages.size,
    errors,
    warnings
  };
}

const TEMPLATE_CHECKLIST = [
  '1. assets/js/data.js の店舗情報・メニュー・スタッフ・スタイル・reservationEndpoint・事業者情報を新店舗へ更新',
  '2. assets/ 配下の写真（logo, shop, staff, style, ogp.png）を新店舗の素材へ差し替え',
  '3. privacy.html の保管文面・各ページの meta description 等を新店舗へ更新',
  '4. node tools/sync-store-meta.mjs --write で gas/Code.gs と HTML 9件の店名・電話・住所・スタッフを一括同期',
  '5. node tools/sync-site-url.mjs --write https://<新ドメインまたはPages URL>/ で12ファイルのURLを一括同期',
  '6. node tools/publish-menus.mjs --write-local && node tools/sync-asset-versions.mjs --write で初期HTMLとハッシュ版を同期',
  '7. node tools/audit-store-config.mjs --strict と node tools/verify-booking.mjs で漏れゼロを検証'
];

const invoked = process.argv[1] ? await realpath(process.argv[1]).catch(() => '') : '';
if (fileURLToPath(import.meta.url) === invoked) {
  const args = new Set(process.argv.slice(2));
  const report = await auditStoreConfig(ROOT);
  if (args.has('--json')) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`店舗設定監査：${report.brand}（${report.siteUrl} / 画像 ${report.checkedImages}件確認）`);
    if (report.errors.length) {
      console.error(`\n[エラー ${report.errors.length}件]`);
      for (const item of report.errors) console.error(`  - ${item}`);
    } else {
      console.log('整合エラー：0件');
    }
    if (report.warnings.length) {
      console.log(`\n[本番引渡し・公開前の確認事項 ${report.warnings.length}件]`);
      for (const item of report.warnings) console.log(`  - ${item}`);
    }
    if (args.has('--template-checklist')) {
      console.log('\n[他サロン横展開（複製立ち上げ）チェックリスト]');
      for (const line of TEMPLATE_CHECKLIST) console.log(`  ${line}`);
    }
  }
  if (!report.ok || (args.has('--strict') && report.warnings.length > 0)) {
    process.exitCode = 1;
  }
}

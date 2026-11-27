import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import vm from 'node:vm';

const ROOT = new URL('../', import.meta.url);
const read = name => readFile(new URL(name, ROOT), 'utf8');
export const PUBLICATION_PAGES = Object.freeze(['index.html', 'reviews.html', 'menu.html', 'staff.html', 'gallery.html',
  'privacy.html', 'reserve.html', 'mypage.html', 'design-a.html']);

// 公開データは内容がメニュー更新で変わるため、publicHtml が別に版を付ける。
const CATALOG_ASSET = 'assets/js/published-menus.js';
const ASSET_REFERENCE = /((?:src|href)=["'])(assets\/(?:js|css)\/[A-Za-z0-9._-]+\.(?:js|css))(?:\?[^"']*)?(["'])/g;

// HTMLが読み込むこのサイトのJS・CSSへ、ファイル内容のSHA-256を版として付ける。
// 中身を変えれば読込URLも変わるので、版の文字列を手で書き換える必要がない。
export async function syncAssetVersions(html, readAsset = read) {
  const versions = new Map();
  for (const match of html.matchAll(ASSET_REFERENCE)) {
    if (match[2] === CATALOG_ASSET || versions.has(match[2])) continue;
    versions.set(match[2], createHash('sha256').update(await readAsset(match[2])).digest('hex'));
  }
  return html.replace(ASSET_REFERENCE, (whole, start, asset, end) =>
    versions.has(asset) ? start + asset + '?v=' + versions.get(asset) + end : whole);
}

export async function publicHtml(catalogSource) {
  const context = vm.createContext({ URL, document: { addEventListener() {} } });
  for (const source of [await read('assets/js/data.js'), catalogSource,
    await read('assets/js/common.js'), await read('assets/js/pages.js')]) {
    vm.runInContext(source, context);
  }
  const fragments = vm.runInContext(`(() => {
    const info = { innerHTML: '', closest() { return null; } };
    renderSalonInfo(info);
    return {
      'hero-catch': homeCatchHtml(),
      'hero-desc': esc(SALON.description),
      'home-photo': homePhotoHtml(),
      'home-facts': homeFactsHtml(),
      'home-styles': homeStyles().map(styleCard).join(''),
      'home-access': homeAccessHtml(),
      'home-reviews': reviewEmptyHtml(),
      'google-review': googleReviewGuideHtml(),
      'hero-tagline': heroTaglineParts().map((text, index, parts) =>
        '<span>' + esc(text) + (index < parts.length - 1 ? '｜' : '') + '</span>').join(''),
      'salon-info': info.innerHTML,
      'home-coupons': SALON.coupons.slice(0, 3).map(couponCard).join(''),
      'home-staff': SALON.staff.map(staff => staffCard(staff, { preview: true })).join(''),
      'coupon-list': SALON.coupons.map(couponCard).join(''),
      'menu-list': SALON.menuCategories.map(menuGroupHtml).join(''),
      'staff-list': SALON.staff.map(staff => staffCard(staff)).join(''),
      'style-list': SALON.styles.map(styleCard).join(''),
      'staff-note': staffNoteHtml()
    };
  })()`, context);
  const targets = {
    'index.html': { 'hero-catch': 'h1', 'hero-desc': 'p', 'home-photo': 'figure', 'home-facts': 'section', 'home-styles': 'section', 'home-access': 'section', 'home-reviews': 'div', 'hero-tagline': 'p', 'salon-info': 'tbody', 'home-coupons': 'section', 'home-staff': 'section' },
    'reviews.html': { 'google-review': 'article' },
    'menu.html': { 'coupon-list': 'section', 'menu-list': 'section' },
    'staff.html': { 'staff-list': 'section', 'staff-note': 'aside' },
    'gallery.html': { 'style-list': 'section' }
  };
  const files = [];
  const version = createHash('sha256').update(catalogSource).digest('hex');
  for (const name of PUBLICATION_PAGES) {
    const regions = targets[name] || {};
    const previous = await read(name);
    let next = previous;
    for (const [id, tag] of Object.entries(regions)) {
      const pattern = new RegExp('(<'+ tag +'\\b[^>]*\\bid="'+ id +'"[^>]*>)[\\s\\S]*?(</'+ tag +'>)', 'g');
      if ([...next.matchAll(pattern)].length !== 1) throw new Error(`${name} の初期表示欄 ${id} を確認できません。ファイルは更新しません。`);
      if (new RegExp('</?' + tag + '\\b', 'i').test(fragments[id])) throw new Error(`${name} の初期表示欄 ${id} の構造を確認してください。ファイルは更新しません。`);
      next = next.replace(pattern, (_match, start, end) => start + fragments[id].replace(/[\t ]+$/gm, '') + end);
    }
    const script = /(<script\b[^>]*\bsrc=["'])assets\/js\/published-menus\.js(?:\?[^"']*)?(["'][^>]*>)/g;
    if ([...next.matchAll(script)].length !== 1) throw new Error(`${name} の公開データ読込位置を確認できません。ファイルは更新しません。`);
    next = next.replace(script, (_match, start, end) => start + 'assets/js/published-menus.js?v=' + version + end);
    next = await syncAssetVersions(next);
    files.push({ name, previous, next });
  }
  return files;
}

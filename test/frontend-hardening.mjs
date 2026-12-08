import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

const DATA_SOURCE = readFileSync(new URL('../assets/js/data.js', import.meta.url), 'utf8');
const COMMON_SOURCE = readFileSync(new URL('../assets/js/common.js', import.meta.url), 'utf8');
const RESERVE_SOURCE = readFileSync(new URL('../assets/js/reserve.js', import.meta.url), 'utf8');
const MYPAGE_SOURCE = readFileSync(new URL('../assets/js/mypage.js', import.meta.url), 'utf8');
const ADMIN_SOURCE = readFileSync(new URL('../assets/js/admin.js', import.meta.url), 'utf8');
const STYLE_CSS = readFileSync(new URL('../assets/css/style.css', import.meta.url), 'utf8');
const PUBLIC_CSS = readFileSync(new URL('../assets/css/public.css', import.meta.url), 'utf8');
const ADMIN_DESIGN_CSS = readFileSync(new URL('../assets/css/admin-design.css', import.meta.url), 'utf8');
const ADMIN_PORTAL_CSS = readFileSync(new URL('../assets/css/admin-portal.css', import.meta.url), 'utf8');
const RESERVE_HTML = readFileSync(new URL('../reserve.html', import.meta.url), 'utf8');
const MYPAGE_HTML = readFileSync(new URL('../mypage.html', import.meta.url), 'utf8');
const ADMIN_HTML = readFileSync(new URL('../admin.html', import.meta.url), 'utf8');

function createCommonContext({ pathname = '/salon-booking-site/', origin = 'https://andenknt31113.github.io', fetchImpl } = {}) {
  const appended = [];
  const context = vm.createContext({
    URL, URLSearchParams, AbortController, AbortSignal, DOMException, TextEncoder,
    setTimeout, clearTimeout, console: { log() {}, warn() {}, error() {} },
    location: { origin, pathname, href: origin + pathname, search: '', hash: '' },
    document: {
      addEventListener() {},
      title: '',
      body: { dataset: { page: 'index' } },
      head: { appendChild: node => appended.push(node) },
      createElement: tag => ({ tagName: tag.toUpperCase(), type: '', textContent: '' }),
      querySelector: () => null,
      querySelectorAll: () => []
    },
    window: { addEventListener() {} },
    fetch: fetchImpl || (async () => { throw new Error('unexpected fetch'); })
  });
  vm.runInContext(DATA_SOURCE + '\nglobalThis.SALON = SALON;', context);
  vm.runInContext(COMMON_SOURCE + '\nglobalThis.CHANGE_KEY = CHANGE_KEY; globalThis.allMenuItems = allMenuItems;', context);
  return { context, appended };
}

function loadReserve(context) {
  vm.runInContext(
    RESERVE_SOURCE + '\nglobalThis.state = state; globalThis.VALIDATORS = VALIDATORS; globalThis.DRAFT_KEY = DRAFT_KEY;',
    context
  );
}

test('parseJapaneseAddress は全国各地の住所を都道府県・市区町村・番地へ分解し、ZER01は従来どおり一致する', () => {
  const { context } = createCommonContext();
  const cases = [
    ['茨城県龍ケ崎市中根台1丁目1-1 ロイヤルヤエ 002', '茨城県', '龍ケ崎市', '中根台1丁目1-1 ロイヤルヤエ 002'],
    ['東京都渋谷区神宮前1-2-3', '東京都', '渋谷区', '神宮前1-2-3'],
    ['北海道札幌市中央区南1条西1丁目', '北海道', '札幌市中央区', '南1条西1丁目'],
    ['大阪府大阪市北区梅田1-1', '大阪府', '大阪市北区', '梅田1-1'],
    ['埼玉県北足立郡伊奈町小室123', '埼玉県', '北足立郡伊奈町', '小室123'],
    ['三重県四日市市諏訪栄町1-2', '三重県', '四日市市', '諏訪栄町1-2']
  ];
  for (const [input, region, locality, street] of cases) {
    const parsed = context.parseJapaneseAddress(input);
    assert.equal(parsed.addressRegion, region, input);
    assert.equal(parsed.addressLocality, locality, input);
    assert.equal(parsed.streetAddress, street, input);
  }
});

test('injectStructuredData は末尾スラッシュなしURLでも ogp.png を壊さず、別店舗住所にも自動追従する', () => {
  const { context, appended } = createCommonContext({ pathname: '/salon-booking-site' });
  context.currentPage = () => 'index.html';
  context.injectStructuredData();
  const ld = JSON.parse(appended.at(-1).textContent);
  assert.equal(ld.url, 'https://andenknt31113.github.io/salon-booking-site/');
  assert.equal(ld.image, 'https://andenknt31113.github.io/salon-booking-site/assets/ogp.png');
  assert.equal(ld.address.addressRegion, '茨城県');
  assert.equal(ld.address.addressLocality, '龍ケ崎市');
  assert.equal(ld.address.streetAddress, '中根台1丁目1-1 ロイヤルヤエ 002');

  context.SALON.address = '東京都目黒区自由が丘1-2-3';
  context.injectStructuredData();
  const other = JSON.parse(appended.at(-1).textContent);
  assert.equal(other.address.addressRegion, '東京都');
  assert.equal(other.address.addressLocality, '目黒区');
  assert.equal(other.address.streetAddress, '自由が丘1-2-3');
});

test('buildIcs は予約番号付き確認リンクを含め、改行・特殊文字をエスケープし、別店舗名にも自動追従する', () => {
  const { context } = createCommonContext({ pathname: '/salon-booking-site/reserve.html' });
  vm.runInContext(RESERVE_SOURCE, context);
  const ics = context.buildIcs({
    code: 'LM-ICS99', date: '2026-12-01', time: '10:00', endTime: '11:10',
    menus: [{ name: '骨格補正カット, 眉カット\r\nスパ' }],
    staffName: 'MATTEO', totalPrice: 6900
  });
  const lines = ics.split('\r\n');
  assert.equal(lines[0], 'BEGIN:VCALENDAR');
  assert.equal(lines.at(-1), 'END:VCALENDAR');
  assert.equal(lines.every(line => new TextEncoder().encode(line).length <= 75), true);
  const unfolded = ics.replace(/\r\n /g, '');
  assert.equal(unfolded.includes('PRODID:-//ZER01//reservation//JA'), true);
  assert.equal(unfolded.includes('UID:LM-ICS99@zer01'), true);
  assert.equal(unfolded.includes('mypage.html?code=LM-ICS99'), true, 'カレンダー予定からも番号付き確認ページへ遷移できる');
  assert.equal(unfolded.includes('\r\\n'), false, 'CRLF の生 CR を残さない');

  context.SALON.name = 'BARBER-K';
  const otherIcs = context.buildIcs({
    code: 'BK-001', date: '2026-12-01', time: '10:00', endTime: '11:00',
    menus: [{ name: 'カット' }], staffName: 'KEN', totalPrice: 5000
  });
  assert.equal(otherIcs.includes('PRODID:-//BARBER-K//reservation//JA'), true);
  assert.equal(otherIcs.includes('UID:BK-001@barber-k'), true);
});

test('sendReview は cache:no-store・HTTPエラー拒否・タイムアウト復帰を行う', async () => {
  let seenOptions = null;
  const { context } = createCommonContext({
    fetchImpl: async (_url, options) => {
      seenOptions = options;
      return { ok: false, status: 503, json: async () => ({ ok: true }) };
    }
  });
  const failed = await context.sendReview({ code: 'LM-1', tel: '09000000000', body: 'test', score: 5 });
  assert.equal(failed.ok, false);
  assert.equal(seenOptions.cache, 'no-store');
  assert.ok(seenOptions.signal, 'タイムアウト用 signal を渡す');

  const hanging = createCommonContext({
    fetchImpl: (_url, options) => new Promise((_resolve, reject) => {
      options.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    })
  });
  hanging.context.readJsonWithDeadline = async (req) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 15);
    await req(controller.signal);
  };
  const timedOut = await hanging.context.sendReview({ code: 'LM-1', tel: '09000000000', body: 'test', score: 5 });
  assert.equal(timedOut.ok, false);
  assert.match(timedOut.error, /時間がかかって/);
});

test('旧 adminPost はタイムアウト時にボタンを固めず transportError を返す', async () => {
  let seenOptions = null;
  const { context } = createCommonContext({
    fetchImpl: (_url, options) => {
      seenOptions = options;
      return new Promise((_resolve, reject) => {
        options.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      });
    }
  });
  context.SALON.bookingTransport = { writeTimeoutMs: 20 };
  vm.runInContext(ADMIN_SOURCE, context);
  const res = await context.adminPost({ type: 'adminData' });
  assert.equal(res.ok, false);
  assert.equal(res.transportError, true);
  assert.equal(seenOptions.cache, 'no-store');
  assert.ok(seenOptions.signal);
});

test('normalizeTel は +81 や括弧付き自動入力を国内番号に揃え、VALIDATORS.kana は中黒を許可する', () => {
  const { context } = createCommonContext({ pathname: '/salon-booking-site/reserve.html' });
  loadReserve(context);
  assert.equal(context.normalizeTel('+81 90-1234-5678'), '090-1234-5678');
  assert.equal(context.normalizeTel('+81-3-1234-5678'), '03-1234-5678');
  assert.equal(context.normalizeTel('+81 (0)90-1234-5678'), '090-1234-5678');
  assert.equal(context.normalizeTel('+81 090-1234-5678'), '090-1234-5678');
  assert.equal(context.normalizeTel('(090) 1234-5678'), '090-1234-5678');
  assert.equal(context.normalizeTel('03(1234)5678'), '03-1234-5678');
  assert.equal(context.normalizeTel('０９０ー１２３４ー５６７８'), '090-1234-5678');
  assert.equal(context.VALIDATORS.tel(context.normalizeTel('+81 90-1234-5678')), true);
  assert.equal(context.VALIDATORS.tel(context.normalizeTel('+81-3-1234-5678')), true);
  assert.equal(context.VALIDATORS.tel(context.normalizeTel('+1 555-123-4567')), false);
  assert.equal(context.VALIDATORS.kana('マッテオ・ロッシ'), true);
  assert.equal(context.VALIDATORS.kana('ヤマダ タロウ'), true);
  assert.equal(context.VALIDATORS.kana('やまだ'), false);
});

test('buildIcs は別端末変更の menuText とお見積り表記を落とさず、¥0 を出さない', () => {
  const { context } = createCommonContext({ pathname: '/salon-booking-site/reserve.html' });
  loadReserve(context);
  const ics = context.buildIcs({
    code: 'LM-XDEV1', date: '2026-12-01', time: '10:00', endTime: '12:00',
    menuText: 'カウンセリング相談コース', staffName: 'MATTEO', totalPrice: 0
  });
  const unfolded = ics.replace(/\r\n /g, '');
  assert.equal(unfolded.includes('メニュー：カウンセリング相談コース'), true);
  assert.equal(unfolded.includes('合計：お見積り'), true);
  assert.equal(unfolded.includes('¥0'), false);
  assert.equal(context.reservationTotalText({ totalPrice: 0 }), 'お見積り');
  assert.equal(context.reservationTotalText({ totalPrice: 0, totalLabel: 'お見積り' }), 'お見積り');
  assert.equal(context.reservationTotalText({ totalPrice: 6900 }), '¥6,900');
});

test('日時変更モードは ?change=1 の再読込でも保持し、通常アクセスでは解除する', () => {
  const store = new Map();
  const storage = {
    getItem: key => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => store.set(key, String(value)),
    removeItem: key => store.delete(key)
  };
  const { context } = createCommonContext({ pathname: '/salon-booking-site/reserve.html' });
  context.sessionStorage = storage;
  context.location.search = '?change=1';
  loadReserve(context);
  const target = { code: 'LM-CHG1', date: '2026-12-10', time: '10:00', staffName: 'MATTEO', totalMinutes: 60 };
  storage.setItem(context.CHANGE_KEY, JSON.stringify(target));
  storage.setItem(context.DRAFT_KEY, JSON.stringify({ step: 1 }));

  assert.equal(context.loadChangeTarget(), true);
  assert.ok(storage.getItem(context.CHANGE_KEY), '?change=1 の初回読込で変更対象を消さない');
  context.saveDraft();
  assert.equal(storage.getItem(context.DRAFT_KEY), JSON.stringify({ step: 1 }), '変更モード中は新規下書きを上書きしない');

  // 通常アクセスでは古い変更対象を消して新規予約へ戻す
  context.location.search = '';
  assert.equal(context.loadChangeTarget(), false);
  assert.equal(storage.getItem(context.CHANGE_KEY), null);
});

test('applyQueryParams は既存下書きの上から ?menu= / ?coupon= へ切り替えて日時・step を初期化する', () => {
  const { context } = createCommonContext({ pathname: '/salon-booking-site/reserve.html' });
  loadReserve(context);
  context.state.step = 3;
  context.state.couponId = context.SALON.coupons[0].id;
  context.state.date = '2026-12-01';
  context.state.time = '10:00';
  const singleId = context.allMenuItems()[0].id;

  context.applyQueryParams(`?menu=${encodeURIComponent(singleId)}`);
  assert.equal(context.state.couponId, null);
  assert.deepEqual(Array.from(context.state.menuIds), [singleId]);
  assert.equal(context.state.step, 1);
  assert.equal(context.state.date, null);
  assert.equal(context.state.time, null);
  assert.equal(vm.runInContext('selectionEdited', context), true);
  assert.equal(vm.runInContext('queryMenuSelected', context), true);

  const secondCoupon = context.SALON.coupons[1].id;
  context.state.step = 3;
  context.applyQueryParams(`?coupon=${encodeURIComponent(secondCoupon)}`);
  assert.equal(context.state.couponId, secondCoupon);
  assert.deepEqual(Array.from(context.state.menuIds), []);
  assert.equal(context.state.step, 1);
});

test('renderCalendar の #cal-next は受付最終日（60日目）まで進めて61日以降で止まる', () => {
  const { context } = createCommonContext({ pathname: '/salon-booking-site/reserve.html' });
  const elements = {
    '#cal-duration': { textContent: '' },
    '#cal-range': { textContent: '' },
    '#cal-prev': { disabled: false },
    '#cal-next': { disabled: false },
    '#cal-head': { innerHTML: '' },
    '#cal-body': { innerHTML: '' },
    '#cal-legend': { innerHTML: '' }
  };
  context.document.querySelector = selector => elements[selector] || null;
  loadReserve(context);
  context.SALON.business.calendarDays = 7;
  context.SALON.business.bookableDays = 60;

  context.state.calOffset = 49;
  context.renderCalendar();
  assert.equal(elements['#cal-next'].disabled, false, '56〜60日目へ進める');

  context.state.calOffset = 56;
  context.renderCalendar();
  assert.equal(elements['#cal-next'].disabled, true, '63日以降へは進めない');
});

test('mypage.js は過去の予約に安全な https の Google 口コミリンクを出し、不正URLは出さない', () => {
  const { context } = createCommonContext({ pathname: '/salon-booking-site/mypage.html' });
  vm.runInContext(MYPAGE_SOURCE, context);
  const pastRecord = {
    code: 'LM-PAST1', status: 'reserved', date: '2020-01-01', time: '10:00', endTime: '11:00',
    staffName: 'MATTEO', nominationFee: 0, menus: [{ name: 'カット' }],
    totalMinutes: 60, totalPrice: 5000, customer: { name: '山田 太郎', tel: '09000000000', request: '' }
  };

  context.SALON.googleReviewUrl = 'https://g.page/r/example/review';
  const html = context.bookingCard(pastRecord);
  assert.match(html, /Googleで口コミを書く/);
  assert.match(html, /target="_blank" rel="noopener noreferrer"/);
  assert.equal(html.includes('reviews.html#write'), false);

  for (const unsafe of ['', 'http://example.com', 'javascript:alert(1)']) {
    context.SALON.googleReviewUrl = unsafe;
    const omitted = context.bookingCard(pastRecord);
    assert.equal(omitted.includes('data-review='), false, `不正・空URLでは口コミリンクを出さない: ${unsafe}`);
  }
});

test('共通CSSに .btn-dark と --ink-3 が定義され、reserve.html / mypage.html の入力例とPWAタグが揃う', () => {
  assert.match(STYLE_CSS, /--ink-3:\s*#[0-9A-Fa-f]{6}/);
  assert.match(STYLE_CSS, /\.btn-dark\s*\{/);
  assert.equal(RESERVE_HTML.includes('山田 花子'), false);
  assert.equal(RESERVE_HTML.includes('ヤマダ ハナコ'), false);
  assert.equal(RESERVE_HTML.includes('placeholder="山田 太郎"'), true);
  assert.equal(RESERVE_HTML.includes('placeholder="ヤマダ タロウ"'), true);
  for (const [label, html] of [['reserve.html', RESERVE_HTML], ['mypage.html', MYPAGE_HTML]]) {
    assert.equal(html.includes('<meta name="theme-color" content="#17140F" />'), true, `${label}: theme-color`);
    assert.equal(html.includes('<link rel="apple-touch-icon" href="assets/apple-touch-icon.png" />'), true, `${label}: apple-touch-icon`);
    assert.equal(html.includes('<link rel="manifest" href="site.webmanifest" />'), true, `${label}: manifest`);
  }
});

test('mypage.js の rebookUrl は単体・おすすめ・複数メニュー・照会menuTextを組み立て、受付停止中や一致なしは省略する', () => {
  const { context } = createCommonContext({ pathname: '/salon-booking-site/mypage.html' });
  vm.runInContext(MYPAGE_SOURCE, context);
  context.SALON.draft = false;
  const firstCoupon = context.SALON.coupons[0];
  const items = context.allMenuItems();
  const single1 = items[0];
  const single2 = items[1];

  // 単体メニュー
  assert.equal(
    context.rebookUrl({ menus: [{ id: single1.id, name: single1.name }] }),
    `reserve.html?menu=${encodeURIComponent(single1.id)}&rebook=1`
  );
  // おすすめメニュー＋単体メニューの複数選択
  assert.equal(
    context.rebookUrl({ menus: [{ id: firstCoupon.id, name: firstCoupon.title }, { id: single2.id, name: single2.name }] }),
    `reserve.html?coupon=${encodeURIComponent(firstCoupon.id)}&menu=${encodeURIComponent(single2.id)}&rebook=1`
  );
  // 過去ID変更時もメニュー名から最新IDへ引き当て
  assert.equal(
    context.rebookUrl({ menus: [{ id: 'legacy-old', name: single1.name }] }),
    `reserve.html?menu=${encodeURIComponent(single1.id)}&rebook=1`
  );
  // 終了メニューIDは案内用に引き継ぐ
  assert.equal(
    context.rebookUrl({ menus: [{ id: 'retired-99', name: '終了メニュー' }] }),
    'reserve.html?menu=retired-99&rebook=1'
  );
  // 別端末照会（menuText）から一致するメニューを引き当て
  assert.equal(
    context.rebookUrl({ menuText: `${single1.name} ／ ${single2.name}` }),
    `reserve.html?menu=${encodeURIComponent(single1.id)}&menu=${encodeURIComponent(single2.id)}&rebook=1`
  );
  // 電話予約の自由文など一致なしはボタンを出さない
  assert.equal(context.rebookUrl({ menuText: '電話おまかせ' }), '');
  // 過去の予約カードにボタンが出る
  const cardHtml = context.bookingCard({
    code: 'LM-RBK1', status: 'reserved', date: '2020-01-01', time: '10:00', endTime: '11:00',
    staffName: 'MATTEO', nominationFee: 0, menus: [{ id: single1.id, name: single1.name }],
    totalMinutes: 60, totalPrice: 5000, customer: { name: '山田 太郎', tel: '09000000000', request: '' }
  });
  assert.match(cardHtml, /前回と同じ内容で予約/);
  assert.match(cardHtml, /data-rebook="LM-RBK1"/);

  // 受付停止中（draft=true）は再予約リンクを出さない
  context.SALON.draft = true;
  assert.equal(context.rebookUrl({ menus: [{ id: single1.id, name: single1.name }] }), '');
});

test('reserve.js は再予約（複数メニュー・終了メニュー）の引継ぎと案内バナーを安全に描画する', () => {
  const { context } = createCommonContext({ pathname: '/salon-booking-site/reserve.html' });
  const banner = { hidden: true, innerHTML: '', classList: { _s: new Set(), add(c) { this._s.add(c); }, remove(c) { this._s.delete(c); }, has(c) { return this._s.has(c); } } };
  context.document.querySelector = selector => (selector === '#menu-handoff-banner' ? banner : null);
  loadReserve(context);
  context.SALON.reservationEndpoint = '';

  const firstCoupon = context.SALON.coupons[0];
  const single1 = context.allMenuItems()[0];
  const single2 = context.allMenuItems()[1];

  // 複数メニュー再予約
  context.applyQueryParams(`?coupon=${encodeURIComponent(firstCoupon.id)}&menu=${encodeURIComponent(single1.id)}&menu=${encodeURIComponent(single2.id)}&rebook=1`);
  context.renderMenuHandoffBanner();
  assert.equal(context.state.couponId, firstCoupon.id);
  assert.deepEqual(Array.from(context.state.menuIds), [single1.id, single2.id]);
  assert.equal(banner.hidden, false);
  assert.match(banner.innerHTML, /前回のメニューを引き継ぎました/);
  assert.match(banner.innerHTML, /ほか2件/);
  assert.match(banner.innerHTML, /data-next="2"/);

  // 掲載終了メニューの再予約フォールバック
  context.applyQueryParams('?menu=discontinued-xyz&rebook=1');
  context.renderMenuHandoffBanner();
  assert.equal(context.state.couponId, null);
  assert.deepEqual(Array.from(context.state.menuIds), []);
  assert.equal(banner.hidden, false);
  assert.equal(banner.classList.has('is-warn'), true);
  assert.match(banner.innerHTML, /掲載が終了しているか、内容が変更されています/);
  assert.equal(banner.innerHTML.includes('data-next="2"'), false);
});

test('preferredScrollBehavior は prefers-reduced-motion に従い、#customer-form は単一行Enterとsubmitで確認画面へ進む', () => {
  const { context } = createCommonContext({ pathname: '/salon-booking-site/reserve.html' });
  const listeners = new Map();
  const fakeForm = {
    name: { value: '', focus() {} },
    kana: { value: '' },
    tel: { value: '' },
    email: { value: '' },
    request: { value: '' },
    agree: { checked: false },
    querySelector: () => null,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    }
  };
  const fakeElements = {
    '#customer-form': fakeForm,
    '#saved-profile': { hidden: true },
    '#h-step4': { textContent: '' },
    '#profile-edit': { addEventListener() {} },
    '#profile-clear': { addEventListener() {} }
  };
  const fieldNode = () => ({ hidden: false });
  context.document.querySelector = selector => fakeElements[selector] || (selector.startsWith('[data-field=') ? fieldNode() : null);
  context.matchMedia = query => ({ matches: query === '(prefers-reduced-motion: reduce)' });
  loadReserve(context);

  assert.equal(context.preferredScrollBehavior(), 'auto');
  context.matchMedia = () => ({ matches: false });
  assert.equal(context.preferredScrollBehavior(), 'smooth');

  const steps = [];
  context.goTo = step => steps.push(step);
  context.initStep4();

  // 単一行 input の Enter で STEP 5 へ進む（IME変換中と textarea は無視する）
  let prevented = false;
  for (const fn of listeners.get('keydown') || []) {
    fn({ key: 'Enter', isComposing: false, target: { tagName: 'INPUT', type: 'text' }, preventDefault() { prevented = true; } });
  }
  assert.equal(prevented, true);
  assert.deepEqual(steps, [5]);

  prevented = false;
  for (const fn of listeners.get('keydown') || []) {
    fn({ key: 'Enter', isComposing: true, target: { tagName: 'INPUT', type: 'text' }, preventDefault() { prevented = true; } });
    fn({ key: 'Enter', isComposing: false, target: { tagName: 'TEXTAREA', type: '' }, preventDefault() { prevented = true; } });
    fn({ key: 'Enter', isComposing: false, target: { tagName: 'INPUT', type: 'checkbox' }, preventDefault() { prevented = true; } });
  }
  assert.equal(prevented, false);
  assert.deepEqual(steps, [5]);

  // form submit でも default を止めて STEP 5 へ進む
  for (const fn of listeners.get('submit') || []) {
    fn({ preventDefault() { prevented = true; } });
  }
  assert.equal(prevented, true);
  assert.deepEqual(steps, [5, 5]);

  // mypage.js でも prefers-reduced-motion に追従する
  const mypageCtx = createCommonContext({ pathname: '/salon-booking-site/mypage.html' }).context;
  mypageCtx.matchMedia = () => ({ matches: true });
  vm.runInContext(MYPAGE_SOURCE, mypageCtx);
  assert.equal(mypageCtx.preferredScrollBehavior(), 'auto');
  mypageCtx.matchMedia = () => ({ matches: false });
  assert.equal(mypageCtx.preferredScrollBehavior(), 'smooth');
});

test('admin.js の施術メモ欄と画像URL欄は固有の aria-label を出力する', () => {
  const { context } = createCommonContext({ pathname: '/salon-booking-site/admin.html' });
  vm.runInContext(ADMIN_SOURCE, context);
  const noteHtml = context.noteEditorHtml({ code: 'LM-NOTE1', note: '次回は少し短め' });
  assert.match(noteHtml, /<textarea[^>]*class="note-input"[^>]*aria-label="施術メモ（次回への申し送り）"/);

  const imgHtml = context.imageField('トップ写真 "A"', 'assets/photos/hero.jpg', 'data-photo="hero"', 'hero');
  assert.match(imgHtml, /<input class="input" type="text"[^>]*aria-label="トップ写真 &quot;A&quot;の画像URL"/);
});

test('モバイル予約・マイページ・管理画面のUX/a11y基盤ルールとライブリージョンが保たれる', () => {
  // P0: カレンダー日付折返し防止・details.notice の block 化・reserve 限定 scroll-padding-bottom
  assert.match(STYLE_CSS, /\.calendar\s+\.cal-date\s*\{[^}]*white-space:\s*nowrap/s);
  assert.match(STYLE_CSS, /details\.notice\s*\{[^}]*display:\s*block/s);
  assert.match(STYLE_CSS, /details\.notice\s*>\s*summary\s*\{[^}]*min-height:\s*44px/s);
  assert.match(PUBLIC_CSS, /html:has\(body\[data-page="reserve"\]\s+\.step-cta:not\(\[hidden\]\)\)\s*\{[^}]*scroll-padding-bottom:/s);
  assert.match(PUBLIC_CSS, /@media\s*\(max-width:\s*720px\)\s*and\s*\(max-height:\s*480px\)\s*\{[^}]*body\[data-page="reserve"\]:has\(#customer-form\s*:focus\)\s+\.step-cta\s*\{[^}]*position:\s*static/s);

  // P1/P2/P3: フォーカスリング復元・iOS自動ズーム防止16px・フッター44px・blur撤去・skip-link視覚隠蔽・管理タブARIA
  assert.match(STYLE_CSS, /\.input:focus-visible,\s*\.select:focus-visible,\s*\.textarea:focus-visible\s*\{[^}]*outline:\s*2px solid/s);
  assert.match(STYLE_CSS, /\.input\[type="date"\]:focus-within,\s*\.input\[type="time"\]:focus-within\s*\{[^}]*outline:\s*2px solid/s);
  assert.match(STYLE_CSS, /\.toolbar\s+\.input,\s*\.toolbar\s+\.select\s*\{[^}]*font-size:\s*16px/s);
  assert.match(STYLE_CSS, /\.num-link-row\s+\.input\s*\{[^}]*font-size:\s*16px/s);
  assert.match(STYLE_CSS, /\.footer-grid\s+li\s+a\s*\{[^}]*min-height:\s*44px/s);
  assert.equal(STYLE_CSS.includes('backdrop-filter'), false, 'style.css に backdrop-filter を残さない');
  assert.match(PUBLIC_CSS, /\.skip-link:not\(:focus\):not\(:focus-visible\)\s*\{[^}]*clip-path:\s*inset\(50%\)/s);
  assert.match(ADMIN_DESIGN_CSS, /:is\(\.input,\s*\.select,\s*\.textarea,\s*\.note-input\):focus-visible\s*\{[^}]*outline:\s*2px solid/s);
  assert.match(ADMIN_DESIGN_CSS, /\.duration-chip\s*\{[^}]*min-height:\s*44px/s);
  assert.match(ADMIN_DESIGN_CSS, /\.admin-reservation-filters\s+\.admin-day-controls\s+\.input\s*\{[^}]*min-height:\s*44px;[^}]*font-size:\s*16px/s);
  assert.match(ADMIN_DESIGN_CSS, /\.admin-reservation-filters\s+#filter-status\s*\{[^}]*min-height:\s*44px;[^}]*font-size:\s*16px/s);
  assert.match(ADMIN_PORTAL_CSS, /\.workspace-bar\s+button\s*\{[^}]*min-height:\s*44px/s);
  assert.match(ADMIN_PORTAL_CSS, /\.workspace-bar\s+button:focus-visible\s*\{[^}]*outline-color:\s*#faf8f3/s);
  assert.match(ADMIN_HTML, /<div class="tabs" role="tablist" aria-label="予約とお客様の管理">/);
  assert.match(ADMIN_HTML, /<button class="tab" type="button" role="tab" data-pane="reserve" aria-selected="true">/);
  assert.match(ADMIN_HTML, /id="reserve-view" role="tablist"/);
  assert.match(ADMIN_HTML, /id="numbers-month" role="tablist"/);
  assert.equal(ADMIN_HTML.includes('🔔'), false, '管理画面の通知アイコンに絵文字を残さない');
  assert.match(ADMIN_HTML, /class="admin-bell-icon"[^>]*aria-hidden="true"/);

  // ライブリージョン（読込・送信・完了・エラー通知）
  assert.match(RESERVE_HTML, /id="cal-status"[^>]*role="status"[^>]*aria-live="polite"/);
  assert.match(RESERVE_HTML, /id="sending-note"[^>]*role="status"[^>]*aria-live="polite"/);
  assert.match(MYPAGE_HTML, /id="flash"[^>]*role="status"[^>]*aria-live="polite"/);
  assert.match(ADMIN_HTML, /id="ab-error"[^>]*role="alert"/);
  assert.match(ADMIN_HTML, /id="add-result"[^>]*role="status"[^>]*aria-live="polite"/);
  assert.match(ADMIN_HTML, /id="save-error"[^>]*role="alert"/);
  assert.match(ADMIN_HTML, /id="save-ok"[^>]*role="status"[^>]*aria-live="polite"/);
  assert.match(RESERVE_SOURCE, /status\.classList\.add\('is-warn'\)/);
  assert.match(RESERVE_SOURCE, /status\.setAttribute\('role',\s*'alert'\)/);
});

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

const DATA_SOURCE = readFileSync(new URL('../assets/js/data.js', import.meta.url), 'utf8');
const COMMON_SOURCE = readFileSync(new URL('../assets/js/common.js', import.meta.url), 'utf8');
const RESERVE_SOURCE = readFileSync(new URL('../assets/js/reserve.js', import.meta.url), 'utf8');
const ADMIN_SOURCE = readFileSync(new URL('../assets/js/admin.js', import.meta.url), 'utf8');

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
  vm.runInContext(COMMON_SOURCE, context);
  return { context, appended };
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

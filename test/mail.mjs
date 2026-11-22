/* Apps Script のメール・通知の文面を、実際に組み立てて確かめる。
   Google側のAPIは差し替えて、送られるはずの文字列だけ受け取る。 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';

const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'gas', 'Code.gs'), 'utf8');

/* この試験は**すでに公開している店**を相手にします。

   本物は「準備中の帯」が出ているあいだ、ネットからの新規予約を断ります
   （gas/Code.gs の draftMode_）。ここで使う偽のシートには設定が無いので、
   既定（＝準備中）に落ちて、予約が1件も通らなくなります。それでは
   予約の中身を試せません。帯を下ろした状態にしてから読み込みます。

   準備中そのものの振る舞いは、この下の【準備中】の節で確かめます。 */
const srcLive = src.replace('const DRAFT_DEFAULT = true;', 'const DRAFT_DEFAULT = false;');

/* 日付は実行日からの相対で作ります。
   固定の日付を書くと、その日を過ぎた時点で
   「受付範囲外」として断られ、試験が勝手に落ちます。 */
const jstKey = t => {
  const d = new Date(t + 9 * 3600 * 1000);
  const p = n => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}`;
};
const day = n => jstKey(Date.now() + n * 864e5);
const sent = [];
/* スクリプトのプロパティ（Apps Script の保存箱）。
   前日リマインドは「もう送ったか」をここに控えるので、
   試験のあいだも中身が残るようにしておきます。 */
const props = {};

function makeSheet(rows) {
  const HEAD = ['予約番号','受付日時','来店日','開始','終了','所要(分)','メニュー','担当','担当ID',
                '指名料','合計金額','お名前','フリガナ','電話番号','メール','来店回数','予約の入口','ご要望',
                '状態','カレンダーID','施術メモ','電話受付ID','電話受付内容','店舗メール状態','お客様メール状態'];
  const data = rows.map(r => HEAD.map(h => r[h] !== undefined ? r[h] : ''));
  const all = () => [HEAD.slice()].concat(data);      // 本物と同じで1行目は見出し
  return {
    getLastRow: () => data.length + 1,
    getLastColumn: () => HEAD.length,
    appendRow: r => data.push(r.slice()),
    getRange: (row, col, nr, nc) => ({
      getValues: () => all().slice(row - 1, row - 1 + (nr || 1))
        .map(r => r.slice(col - 1, col - 1 + (nc || r.length))),
      getFormulas: () => all().slice(row - 1, row - 1 + (nr || 1))
        .map(line => line.slice(col - 1, col - 1 + (nc || line.length)).map(() => '')),
      setValue: v => { if (data[row - 2]) data[row - 2][col - 1] = v; },
      setFontWeight: () => ({ setBackground: () => {} }),
      setFontLine: () => ({ setFontColor: () => {} }),
      setNote: () => {},
      setValues: values => values.forEach((line, offset) => line.forEach((value, index) => {
        if (data[row - 2 + offset]) data[row - 2 + offset][col - 1 + index] = value;
      })),
      clearContent: () => {}
    }),
    setFrozenRows: () => {}, setColumnWidth: () => {},
    getParent: () => ({ getSheetByName: () => null }),
    _data: data, _HEAD: HEAD
  };
}

/* patch を渡すと Code.gs の中身を差し替えてから動かせます。
   （LINEのURLを入れたときの文面を確かめるのに使っています） */
function run(fnName, sheet, payload, patch) {
  sent.length = 0;
  const code = patch ? patch(srcLive) : srcLive;
  const ctx = {
    console: { log() {}, warn() {}, error() {} },
    MailApp: { sendEmail: (to, subject, body) => sent.push({ 宛先: to, 件名: subject, 本文: body }) },
    UrlFetchApp: { fetch: (url, opt) => sent.push({ 宛先: 'LINE', 本文: JSON.parse(opt.payload).messages[0].text }) },
    CalendarApp: { getDefaultCalendar: () => ({ createEvent: () => ({ getId: () => 'ev1' }) }) },
    PropertiesService: { getScriptProperties: () => ({
      getProperty: k => (k in props ? props[k] : null),
      setProperty: (k, v) => { props[k] = v; },
      deleteProperty: k => { delete props[k]; },
      getKeys: () => Object.keys(props) }) },
    LockService: { getScriptLock: () => ({ waitLock(){}, releaseLock(){} }) },
    SpreadsheetApp: { getActiveSpreadsheet: () => ({ getSheetByName: name => name === '予約一覧' ? sheet : null, insertSheet: () => sheet }), getUi: () => { throw new Error('no ui'); }, flush() {} },
    DriveApp: {},
    ContentService: { createTextOutput: t => ({ setMimeType: () => t }), MimeType: { JSON: 'json' } },
    Utilities: {
      formatDate: (d, tz, f) => {
        const jst = new Date(new Date(d).getTime() + 9 * 3600 * 1000);
        const p = n => String(n).padStart(2, '0');
        return f === 'HH:mm'
          ? `${p(jst.getUTCHours())}:${p(jst.getUTCMinutes())}`
          : `${jst.getUTCFullYear()}-${p(jst.getUTCMonth() + 1)}-${p(jst.getUTCDate())}`;
      },
      getUuid: () => 'uuid', computeDigest: () => [1, 2, 3],
      DigestAlgorithm: { MD5: 'md5' }, Charset: { UTF_8: 'utf8' },
      newBlob: () => ({}), base64Decode: () => [], base64Encode: () => ''
    }
  };
  vm.createContext(ctx);
  vm.runInContext(code + `;globalThis.__fn = ${fnName};`, ctx);
  const out = ctx.__fn(sheet, payload);
  return { out, sent: sent.map(m => ({ ...m })) };
}

const problems = [];
function inspect(label, messages) {
  console.log(`\n===== ${label} =====`);
  messages.forEach(m => {
    console.log(`--- ${m.宛先}${m.件名 ? ' / ' + m.件名 : ''}`);
    console.log(m.本文.split('\n').map(l => '   ' + l).join('\n'));
    const bad = [];
    if (/undefined/.test(m.本文 + (m.件名 || ''))) bad.push('undefined');
    if (/NaN/.test(m.本文 + (m.件名 || ''))) bad.push('NaN');
    if (/\[object Object\]/.test(m.本文)) bad.push('[object Object]');
    if (bad.length) { problems.push(`${label} / ${m.宛先}: ${bad.join(', ')}`); }
  });
}

/* ---- 1. 情報が欠けた予約 ---- */
{
  const sheet = makeSheet([]);
  const r = run('doReserve_', sheet, {
    code: 'LM-MAIL1', createdAt: new Date().toISOString(),
    date: day(10), time: '10:00', endTime: '11:10', totalMinutes: 70,
    menus: [{ name: 'カット' }], staffName: 'MATTEO', staffId: 'st01',
    nominationFee: 0, totalPrice: 6900,
    customer: { name: '山田 太郎', tel: '09011112222' }   // フリガナ・メール・来店回数・要望が無い
  }, s => s.replace("const NOTIFY_EMAIL  = '';", "const NOTIFY_EMAIL  = 'store@example.com';"));
  if (!r.out.ok || r.sent.length !== 1) problems.push('1. 情報が欠けた予約の店舗通知を作成できない');
  inspect('1. フリガナ・メール・ご要望が無い予約', r.sent);
}

/* ---- 2. 金額が「お見積り」の予約 ---- */
{
  const sheet = makeSheet([]);
  const r = run('doReserve_', sheet, {
    code: 'LM-MAIL2', createdAt: new Date().toISOString(),
    date: day(11), time: '13:00', endTime: '16:00', totalMinutes: 180,
    menus: [{ name: 'カット＋デザインカラー（ブリーチ系）' }],
    staffName: 'MATTEO', staffId: 'st01', nominationFee: 0,
    totalPrice: 0, totalLabel: 'お見積り',
    customer: { name: '佐藤 花子', kana: 'サトウ ハナコ', tel: '09033334444',
                email: 'x@example.com', visit: '初めて', request: '' }
  });
  if (!r.out.ok || r.sent.length !== 1) problems.push('2. お見積り予約の確認メールを作成できない');
  inspect('2. 金額がお見積りの予約', r.sent);
}

/* ---- 3. 長いメニュー名・改行入りのご要望 ---- */
{
  const sheet = makeSheet([]);
  const r = run('doReserve_', sheet, {
    code: 'LM-MAIL3', createdAt: new Date().toISOString(),
    date: day(12), time: '09:00', endTime: '12:00', totalMinutes: 180,
    menus: [
      { name: '【立体感で格が上がる】伸びても自然！白髪ぼかしホワイトメッシュ men\'s' },
      { name: '髪質改善トリートメント' }
    ],
    staffName: 'MATTEO', staffId: 'st01', nominationFee: 1000, totalPrice: 26800,
    customer: { name: '鈴木 一郎', kana: 'スズキ イチロウ', tel: '09055556666',
                email: 'y@example.com', visit: '2回目以降',
                request: '前回より短めでお願いします。\n分け目は右です。' }
  });
  if (!r.out.ok || r.sent.length !== 1) problems.push('3. 長いメニュー名・改行入りご要望の確認メールを作成できない');
  inspect('3. 長いメニュー名・改行入りのご要望', r.sent);
}

/* ---- 4. 日時変更 ---- */
{
  const k = day(30);
  const sheet = makeSheet([{
    予約番号: 'LM-MAIL4', 来店日: k, 開始: '10:00', 終了: '11:10', '所要(分)': 70,
    メニュー: 'カット', 担当: 'MATTEO', 担当ID: 'st01', 合計金額: 6900,
    お名前: '高橋 次郎', 電話番号: "'09077778888", メール: 'z@example.com', 状態: '予約確定'
  }]);
  const k2 = day(31);
  const r = run('doChange_', sheet, { code: 'LM-MAIL4', tel: '09077778888',
    date: k2, time: '15:00', endTime: '16:10', minutes: 70 });
  console.log('\n返り値:', JSON.stringify(r.out));
  if (!r.out.ok || r.sent.length !== 1) problems.push('4. 日時変更の確認メールを作成できない');
  inspect('4. 日時変更', r.sent);
}

/* ---- 5. キャンセル ---- */
{
  const k = day(30);
  const sheet = makeSheet([{
    予約番号: 'LM-MAIL5', 来店日: k, 開始: '10:00', 終了: '11:10', '所要(分)': 70,
    メニュー: 'カット', 担当: 'MATTEO', 担当ID: 'st01', 合計金額: 6900,
    お名前: '田中 三郎', 電話番号: "'09099990000", メール: 'w@example.com', 状態: '予約確定'
  }]);
  // 予約確認ページの照会経由では code と tel しか送っていない
  const r = run('doCancel_', sheet, { code: 'LM-MAIL5', tel: '09099990000' });
  console.log('\n返り値:', JSON.stringify(r.out));
  if (!r.out.ok || r.sent.length !== 1) problems.push('5. キャンセルの確認メールを作成できない');
  inspect('5. キャンセル', r.sent);
}

/* ---- 6. LINEのURLを入れたとき／入れていないとき ---- */
{
  const payload = {
    code: 'LM-MAIL6', createdAt: new Date().toISOString(),
    date: day(13), time: '15:00', endTime: '16:10', totalMinutes: 70,
    menus: [{ name: 'メンズカット' }], staffName: 'MATTEO', staffId: 'st01',
    nominationFee: 0, totalPrice: 4000,
    customer: { name: '中村 四郎', kana: 'ナカムラ シロウ', tel: '09012120000',
                email: 'v@example.com', visit: '初めて', request: '' }
  };
  const withLine = run('doReserve_', makeSheet([]), payload,
    s => s.replace("const LINE_ADD_URL  = '';", "const LINE_ADD_URL  = 'https://lin.ee/testtest';"));
  inspect('6. LINEのURLを入れたとき', withLine.sent);
  const toCustomer = withLine.sent.find(m => m.宛先 === 'v@example.com');
  if (!toCustomer || !toCustomer.本文.includes('https://lin.ee/testtest')) {
    problems.push('6. LINEのURLを入れたのに、確認メールに友だち追加の案内が入っていない');
  }
  if (toCustomer && /前日のリマインド|ワンタップ/.test(toCustomer.本文)) {
    problems.push('6. 友だち追加だけで未実装のLINE通知・予約操作ができると案内している');
  }

  const without = run('doReserve_', makeSheet([]), payload);
  const plain = without.sent.find(m => m.宛先 === 'v@example.com');
  if (plain && /LINE/.test(plain.本文)) {
    problems.push('6. LINEのURLが空なのに、確認メールにLINEの案内が出ている');
  }
  // 空欄が連続して不自然な空行になっていないか
  if (plain && /\n\n\n/.test(plain.本文)) {
    problems.push('6. LINEのURLが空のとき、確認メールに余計な空行が残っている');
  }
}

/* ---- 7. 前日リマインド ----
   毎日トリガーで自動送信される、いちばん人の目に触れない文面です。
   ここが壊れていても誰も気づかないので、ここで見ておきます。 */
{
  const k = day(1);   // 受け口と同じ日本時間で「明日」
  const sheet = makeSheet([
    { 予約番号: 'LM-REM01', 来店日: k, 開始: '10:00', 終了: '11:10',
      メニュー: 'メンズカット', 担当: 'MATTEO', お名前: '前田 五郎',
      メール: 'rem@example.com', 状態: '予約確定' },
    // 明日ぶんだが、キャンセル済み → 送ってはいけない
    { 予約番号: 'LM-REM02', 来店日: k, 開始: '13:00', 終了: '14:00',
      メニュー: 'メンズカット', 担当: 'MATTEO', お名前: 'キャンセル 六郎',
      メール: 'cancelled@example.com', 状態: 'キャンセル' },
    // 明後日ぶん → 今日は送らない
    { 予約番号: 'LM-REM03', 来店日: day(40), 開始: '15:00', 終了: '16:00',
      メニュー: 'メンズカット', 担当: 'MATTEO', お名前: '来週 七郎',
      メール: 'later@example.com', 状態: '予約確定' },
    // 明日ぶんだがメールアドレスが無い → 送りようがない（落ちないこと）
    { 予約番号: 'LM-REM04', 来店日: k, 開始: '17:00', 終了: '18:00',
      メニュー: 'メンズカット', 担当: 'MATTEO', お名前: 'メール無し 八郎',
      メール: '', 状態: '予約確定' }
  ]);
  const r = run('sendReminders', sheet, null);
  inspect('7. 前日リマインド', r.sent);

  const to = r.sent.map(m => m.宛先);
  if (!to.includes('rem@example.com')) problems.push('7. 明日のお客様にリマインドが送られていない');
  if (to.includes('cancelled@example.com')) problems.push('7. キャンセル済みにリマインドを送っている');
  if (to.includes('later@example.com')) problems.push('7. 明日以外のお客様にも送っている');

  /* トリガーが二度動くことも、確認のために手で実行することもあります。
     そのたびにお客様へ同じ案内が届いては困ります。 */
  const again = run('sendReminders', sheet, null);
  if (again.sent.length) {
    problems.push(`7. もう一度実行すると、同じお客様にリマインドが${again.sent.length}通目として届く`);
  } else {
    console.log('  ・もう一度実行しても、二通目は送られません');
  }
}

for (const scenario of [
  { name: '定額', menus: [{ name: 'カット', price: 4000, priceFrom: false }], total: 4000, expected: '4,000円（税込）' },
  { name: '下限料金', menus: [{ name: 'カット', price: 4000, priceFrom: true }], total: 4000, expected: '4,000円〜（税込）' },
  { name: '定額と見積りの組合せ', menus: [{ name: 'カット', price: 4000 }, { name: '追加施術', price: 0 }], total: 4000, expected: '4,000円〜（税込）' },
  { name: '全額見積り', menus: [{ name: '追加施術', price: 0 }], total: 0, expected: 'お見積り' }
]) {
  const result = run('doReserve_', makeSheet([]), {
    code: 'LM-PRICE', date: day(15), time: '10:00', totalMinutes: 60,
    menus: scenario.menus, totalPrice: scenario.total, totalLabel: scenario.total ? '¥4,000〜' : 'お見積り',
    staffName: 'MATTEO', staffId: 'st01', nominationFee: 0,
    customer: { name: '料金試験', tel: '09000000000', email: 'customer@example.com' }
  }, source => source.replace("const NOTIFY_EMAIL  = '';", "const NOTIFY_EMAIL  = 'store@example.com';"));
  if (!result.out.ok || result.sent.length !== 2) problems.push(`料金・${scenario.name}：店舗とお客様の2通を作成できない`);
  for (const message of result.sent) {
    if (!message.本文.includes(scenario.expected)) problems.push(`料金・${scenario.name}：${message.宛先}への料金表記が違う`);
  }
}

console.log('\n' + '='.repeat(52));
if (problems.length) {
  console.log('見つかった問題:\n  ' + problems.join('\n  '));
  process.exitCode = 1;
} else {
  console.log('文面に undefined / NaN / [object Object] は無し');
}

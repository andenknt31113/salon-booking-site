import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

const SOURCE = readFileSync(new URL('../gas/Code.gs', import.meta.url), 'utf8');

function createHarness({ patch = source => source, base64Error = false, lineStatus = 200 } = {}) {
  const sent = [];
  const warns = [];
  const sheets = new Map();
  const makeSheet = (name, headers, records = []) => {
    const cells = [Array.from(headers), ...records.map(r => headers.map(h => r[h] ?? ''))];
    return {
      name, cells,
      getLastRow: () => cells.length,
      getLastColumn: () => cells[0]?.length || 0,
      appendRow: row => cells.push(Array.from(row)),
      getRange: (row, col, height = 1, width = 1) => ({
        getValues: () => Array.from({ length: height }, (_, ro) =>
          Array.from({ length: width }, (_, co) => cells[row - 1 + ro]?.[col - 1 + co] ?? '')),
        getFormulas: () => Array.from({ length: height }, () => Array.from({ length: width }, () => '')),
        setValue: value => { cells[row - 1][col - 1] = value; },
        setFontWeight: () => ({ setBackground: () => {} })
      }),
      setFrozenRows() {}, setColumnWidth() {},
      getParent: () => spreadsheet
    };
  };
  const spreadsheet = {
    getSheetByName: name => sheets.get(name) || null,
    insertSheet: name => {
      const sheet = makeSheet(name, []);
      sheet.cells.length = 0;
      sheets.set(name, sheet);
      return sheet;
    }
  };
  const properties = new Map([['ADMIN_PASSWORD', 'test-pass']]);
  const context = vm.createContext({
    console: { log() {}, warn: message => warns.push(String(message)), error() {} },
    PropertiesService: { getScriptProperties: () => ({
      getProperty: key => properties.get(key) || null,
      setProperty: (key, value) => properties.set(key, value),
      deleteProperty: key => properties.delete(key)
    }) },
    LockService: { getScriptLock: () => ({ waitLock() {}, releaseLock() {} }) },
    SpreadsheetApp: { getActiveSpreadsheet: () => spreadsheet, flush() {} },
    MailApp: { sendEmail: (to, subject, body) => sent.push({ to, subject, body }) },
    UrlFetchApp: { fetch: () => ({ getResponseCode: () => lineStatus, getContentText: () => '' }) },
    DriveApp: {
      getFoldersByName: () => ({ hasNext: () => true, next: () => ({
        createFile: () => ({ setSharing() {}, getId: () => 'file-1' })
      }) })
    },
    Utilities: {
      formatDate: (date, _tz, pattern) => {
        const jst = new Date(new Date(date).getTime() + 9 * 3600 * 1000);
        const pad = n => String(n).padStart(2, '0');
        if (pattern === 'yyyyMMdd-HHmmss') return '20261122-120000';
        return `${jst.getUTCFullYear()}-${pad(jst.getUTCMonth() + 1)}-${pad(jst.getUTCDate())}`;
      },
      base64Decode: value => {
        if (base64Error) throw new Error('Invalid base64');
        return Buffer.from(value, 'base64');
      },
      newBlob: (bytes, mime, name) => ({ bytes, mime, name })
    },
    ContentService: { createTextOutput: text => ({ setMimeType: () => text }), MimeType: { JSON: 'json' } }
  });
  vm.runInContext(patch(SOURCE), context);
  const headers = Array.from(vm.runInContext('HEADERS', context));
  return { context, sheets, sent, warns, headers, makeSheet };
}

test('口コミ本文は2000文字まで切り捨てずに保存し、件名・タイトルから改行を除く', () => {
  const app = createHarness({
    patch: s => s.replace("const NOTIFY_EMAIL  = '';", "const NOTIFY_EMAIL  = 'shop@example.test';")
  });
  const booking = app.makeSheet('予約一覧', app.headers, [{
    予約番号: 'LM-RV2000', 来店日: '2025-01-10', 開始: '10:00', 終了: '11:00',
    '所要(分)': 60, メニュー: 'カット', 担当: 'MATTEO', 電話番号: "'09011112222", 状態: '予約確定'
  }]);
  app.sheets.set('予約一覧', booking);

  const longBody = 'あ'.repeat(1500);
  const res = app.context.doReview_(booking, {
    code: 'LM-RV2000', tel: '09011112222', score: 5,
    nickname: '山田\r\n太郎'.repeat(10),
    title: '最高でした\nまた行きます',
    body: longBody
  });
  assert.equal(res.ok, true);
  const reviewSheet = app.sheets.get('口コミ');
  const reviewHeaders = reviewSheet.cells[0];
  const saved = reviewSheet.cells[1];
  assert.equal(saved[reviewHeaders.indexOf('本文')].length, 1500, '1001〜2000文字を切り捨てない');
  assert.equal(app.sent.length, 1);
  assert.equal(/[\r\n]/.test(app.sent[0].subject), false, 'メール件名に改行を入れない');
  assert.equal(app.sent[0].subject.length <= 'ZER01 barber/lounge 【口コミが届きました】'.length + 30, true);
  assert.equal(saved[reviewHeaders.indexOf('タイトル')].includes('\n'), false, 'タイトルに改行を入れない');
});

test('来店日時が欠損・不正な予約からは口コミを投稿できない', () => {
  const app = createHarness();
  const booking = app.makeSheet('予約一覧', app.headers, [{
    予約番号: 'LM-NODATE', 来店日: '', 開始: '', 電話番号: "'09011112222", 状態: '予約確定'
  }]);
  app.sheets.set('予約一覧', booking);
  const res = app.context.doReview_(booking, {
    code: 'LM-NODATE', tel: '09011112222', score: 5, body: '来店日欠損のテスト'
  });
  assert.equal(res.ok, false);
  assert.match(res.error, /ご来店後/);
});

test('画像アップロードは壊れたBase64や空データで例外終了せず、明示的なエラーを返す', () => {
  const broken = createHarness({ base64Error: true });
  const res1 = broken.context.doAdminUpload_({
    password: 'test-pass', slot: 'style1', mimeType: 'image/jpeg', dataBase64: '!!!invalid!!!'
  });
  assert.equal(res1.ok, false);
  assert.match(res1.error, /読み取れませんでした/);

  const empty = createHarness();
  const res2 = empty.context.doAdminUpload_({
    password: 'test-pass', slot: 'style1', mimeType: 'image/jpeg', dataBase64: 'data:image/jpeg;base64,'
  });
  assert.equal(res2.ok, false);
  assert.match(res2.error, /空/);
});

test('LINE通知がHTTPエラーを返した場合は警告ログを残し、トークン値を出さない', () => {
  const app = createHarness({
    lineStatus: 429,
    patch: s => s
      .replace("const LINE_TOKEN = '';", "const LINE_TOKEN = 'secret-line-token-value';")
      .replace("const LINE_TO    = '';", "const LINE_TO    = 'U123456';")
  });
  app.context.notifyLine_('テスト通知');
  assert.equal(app.warns.length, 1);
  assert.match(app.warns[0], /429/);
  assert.equal(app.warns[0].includes('secret-line-token-value'), false);
});

test('testReserve は固定の過去日付ではなく将来の相対日付を使ってロック内で実行する', () => {
  const app = createHarness({
    patch: s => s.replace('const DRAFT_DEFAULT = true;', 'const DRAFT_DEFAULT = false;')
  });
  const booking = app.makeSheet('予約一覧', app.headers, []);
  app.sheets.set('予約一覧', booking);
  const res = app.context.testReserve();
  assert.equal(res.ok, true);
  assert.equal(booking.cells.length, 2);
  const staffIndex = app.headers.indexOf('担当');
  assert.equal(booking.cells[1][staffIndex], vm.runInContext('SALON_STAFF_NAME', app.context));
});

test('verifyGoogleAdmin_ は60秒以内の時計ずれを許容し、61秒超の未来トークンは拒否する', () => {
  const fixedNowMs = Date.parse('2026-12-01T12:00:00.000Z');
  const now = Math.floor(fixedNowMs / 1000);
  const projectId = 'zer01-skew-test';
  const uid = 'admin-uid-1';
  const makeToken = payload => ['e30', Buffer.from(JSON.stringify(payload)).toString('base64url'), 'c2ln'].join('.');
  const runWithClaims = overrides => {
    const props = new Map(Object.entries({
      ADMIN_GOOGLE_PROJECT_ID: projectId,
      ADMIN_GOOGLE_API_KEY: 'test-api-key',
      ADMIN_GOOGLE_APP_ID: 'test-app-id',
      ADMIN_GOOGLE_UIDS: uid
    }));
    const context = vm.createContext({
      Date: class FixedDate extends Date {
        constructor(...args) { super(...(args.length ? args : [fixedNowMs])); }
        static now() { return fixedNowMs; }
      },
      console: { log() {}, warn() {}, error() {} },
      PropertiesService: { getScriptProperties: () => ({
        getProperty: key => props.get(key) || null,
        setProperty: (key, value) => props.set(key, value),
        deleteProperty: key => props.delete(key)
      }) },
      Utilities: {
        base64DecodeWebSafe: value => Buffer.from(value, 'base64url'),
        newBlob: value => ({ getDataAsString: () => Buffer.from(value).toString('utf8') })
      },
      UrlFetchApp: { fetch: () => ({
        getResponseCode: () => 200,
        getContentText: () => JSON.stringify({ users: [{ localId: uid, emailVerified: true, validSince: String(now - 1000) }] })
      }) }
    });
    vm.runInContext(SOURCE, context);
    const idToken = makeToken({
      aud: projectId, iss: `https://securetoken.google.com/${projectId}`,
      sub: uid, email_verified: true, firebase: { sign_in_provider: 'google.com' },
      exp: now + 3600, iat: now - 10, auth_time: now - 10, ...overrides
    });
    return context.verifyGoogleAdmin_(idToken);
  };
  assert.doesNotThrow(() => runWithClaims({ iat: now + 30, auth_time: now + 30 }), '30秒の時計ずれは許容する');
  assert.doesNotThrow(() => runWithClaims({ iat: now + 60, auth_time: now + 60 }), 'ちょうど60秒は許容する');
  assert.throws(() => runWithClaims({ iat: now + 61 }), /管理権限がありません/, '61秒超の未来 iat は拒否する');
  assert.throws(() => runWithClaims({ auth_time: now + 61 }), /管理権限がありません/, '61秒超の未来 auth_time は拒否する');
});

test('予約・変更・キャンセルメールの件名から改行を除き、予約メールの日時を正規化する', () => {
  const app = createHarness({
    patch: s => s.replace("const NOTIFY_EMAIL  = '';", "const NOTIFY_EMAIL  = 'shop@example.test';")
  });
  app.context.sendReservationEmails_(
    { code: 'LM-CRLF1', date: vm.runInContext("new Date('2026-12-10T00:00:00+09:00')", app.context), time: '9:5', endTime: '10:5',
      totalMinutes: 60, staffName: 'MATTEO', totalPrice: 6900, menus: [{ name: 'カット', price: 6900 }] },
    { name: '山田\r\nBcc:evil@example.test', kana: 'ヤマダ', tel: '09000000000', email: 'c@example.test', visit: '初めて' },
    'カット', false, {}
  );
  app.context.sendChangeEmails_('LM-CRLF1', '山田\n太郎', 'c@example.test', 'カット', '2026-12-10', '09:05', '2026-12-11', '10:00', false, {});
  app.context.sendCancelEmails_('LM-CRLF1', '山田\r太郎', 'c@example.test', '2026-12-11', '10:00', false, {});

  assert.equal(app.sent.length, 6);
  for (const mail of app.sent) {
    assert.equal(/[\r\n]/.test(mail.subject), false, `件名に改行を含めない: ${mail.subject}`);
  }
  assert.match(app.sent[0].subject, /2026-12-10 09:05/, 'Dateやゼロ無し時刻を正規化して件名へ出す');
  assert.match(app.sent[1].body, /2026-12-10 09:05〜10:05/, '本文の日時も正規化する');
});

test('前日リマインドメールに予約番号付きの確認ページURLを含める', () => {
  const app = createHarness();
  const tomorrow = app.context.Utilities.formatDate(new Date(Date.now() + 86400 * 1000), 'Asia/Tokyo', 'yyyy-MM-dd');
  const booking = app.makeSheet('予約一覧', app.headers, [{
    予約番号: 'LM-RMURL', 来店日: tomorrow, 開始: '10:00', メニュー: 'カット',
    担当: 'MATTEO', お名前: '山田 太郎', メール: 'rem@example.test', 状態: '予約確定'
  }]);
  app.sheets.set('予約一覧', booking);
  app.context.sendReminders();
  assert.equal(app.sent.length, 1);
  assert.match(app.sent[0].body, /mypage\.html\?code=LM-RMURL/);
});

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

const SOURCE = readFileSync(new URL('../gas/Code.gs', import.meta.url), 'utf8');
const PROJECT = 'zer01-local-test';
const UID = '試験用の管理者';
const now = Math.floor(Date.now() / 1000);
const claims = (change = {}) => ({ aud: PROJECT, iss: `https://securetoken.google.com/${PROJECT}`,
  sub: UID, email_verified: true, firebase: { sign_in_provider: 'google.com' },
  exp: now + 3600, iat: now - 60, auth_time: now - 60, ...change });
const token = payload => ['e30', Buffer.from(JSON.stringify(payload)).toString('base64url'), 'c2ln'].join('.');

function backend({ properties = {}, account = {}, status = 200, networkFailure = false } = {}) {
  const stored = new Map(Object.entries({ ADMIN_GOOGLE_PROJECT_ID: PROJECT,
    ADMIN_GOOGLE_API_KEY: '試験用の公開設定', ADMIN_GOOGLE_APP_ID: '試験用アプリ',
    ADMIN_GOOGLE_UIDS: UID, ...properties }));
  let lookupCalls = 0;
  let sheetCalls = 0;
  let accepted;
  const context = vm.createContext({
    console: { log() {}, warn() {}, error() {} },
    PropertiesService: { getScriptProperties: () => ({ getProperty: key => stored.get(key) || null,
      setProperty: (key, value) => stored.set(key, value), deleteProperty: key => stored.delete(key) }) },
    LockService: { getScriptLock: () => ({ waitLock() {}, releaseLock() {} }) },
    ContentService: { createTextOutput: body => ({ setMimeType: () => body }), MimeType: { JSON: 'json' } },
    Utilities: { base64DecodeWebSafe: value => Buffer.from(value, 'base64url'),
      newBlob: value => ({ getDataAsString: () => Buffer.from(value).toString('utf8') }) },
    UrlFetchApp: { fetch: (url, options) => {
      lookupCalls += 1;
      if (networkFailure) throw new Error('試験用の通信断');
      assert.match(url, /^https:\/\/identitytoolkit\.googleapis\.com\/v1\/accounts:lookup\?key=/);
      assert.equal(options.method, 'post');
      assert.deepEqual(Object.keys(JSON.parse(options.payload)), ['idToken']);
      return { getResponseCode: () => status,
        getContentText: () => JSON.stringify({ users: [{ localId: UID, emailVerified: true,
          validSince: String(now - 1000), ...account }] }) };
    } },
    SpreadsheetApp: new Proxy({}, { get: () => () => { sheetCalls += 1; throw new Error('認証前に台帳へ触れた'); } })
  });
  vm.runInContext(SOURCE, context);
  context.doAdminData_ = request => {
    accepted = request;
    context.requireAdmin_(request);
    return { ok: true, reservations: [] };
  };
  const send = body => JSON.parse(context.doPost({ postData: { contents: JSON.stringify(body) } }));
  return { context, stored, send, get lookupCalls() { return lookupCalls; },
    get sheetCalls() { return sheetCalls; }, get accepted() { return accepted; } };
}

test('Googleの本人確認と許可が揃った場合だけ管理操作へ進む', () => {
  const app = backend();
  const result = app.send({ type: 'googleAdmin', action: 'adminData', idToken: token(claims()), payload: {} });
  assert.equal(result.ok, true);
  assert.equal(app.lookupCalls, 1);
  assert.equal(app.sheetCalls, 0);
  assert.equal(app.accepted.type, 'adminData');
  assert.equal(Object.hasOwn(app.accepted, 'password'), false);
});

test('Google管理者だけが既存予約の施術メモを書き換え、他の台帳列を守る', () => {
  const app = backend({ properties: { ADMIN_GOOGLE_ONLY: 'true' } });
  const headers = Array.from(vm.runInContext('HEADERS', app.context));
  const reservation = headers.map(header => ({
    '予約番号': 'LM-TEST1', 'お名前': '試験太郎', 'ご要望': '前回のご要望',
    '状態': '予約確定', '施術メモ': '以前の申し送り'
  })[header] || '');
  const rows = [headers, reservation];
  let writes = 0;
  let reads = 0;
  const sheet = {
    getLastRow: () => rows.length,
    getLastColumn: () => headers.length,
    getRange: (rowIndex, columnIndex, height = 1, width = 1) => ({
      getValues: () => rows.slice(rowIndex - 1, rowIndex - 1 + height)
        .map(row => row.slice(columnIndex - 1, columnIndex - 1 + width)),
      getFormulas: () => Array.from({ length: height }, () => Array.from({ length: width }, () => '')),
      setValue: value => { rows[rowIndex - 1][columnIndex - 1] = value; writes += 1; }
    })
  };
  app.context.SpreadsheetApp = { getActiveSpreadsheet: () => {
    reads += 1;
    return { getSheetByName: name => name === '予約一覧' ? sheet : null };
  }, flush() {} };

  const request = { type: 'googleAdmin', action: 'adminNote',
    payload: { code: 'LM-TEST1', expectedNote: '以前の申し送り', note: '次回は右側を短めに' } };
  const denied = app.send({ ...request, idToken: token(claims({ sub: '許可していない利用者' })) });
  assert.equal(denied.ok, false, '未許可の利用者は保存できない');
  assert.equal(reads, 0, '未許可の利用者は台帳を読めない');
  assert.equal(writes, 0, '未許可の利用者は台帳を書けない');

  const saved = app.send({ ...request, idToken: token(claims()) });
  assert.equal(saved.ok, true, '許可済みのGoogleログインで保存できる');
  assert.equal(saved.note, '次回は右側を短めに', '保存結果を画面へ返す');
  assert.equal(rows[1][headers.indexOf('施術メモ')], saved.note, '指定した予約の施術メモへ記録する');
  assert.equal(rows[1][headers.indexOf('ご要望')], '前回のご要望', 'お客様の要望は変えない');
  assert.equal(rows[1][headers.indexOf('状態')], '予約確定', '予約状態は変えない');
  assert.equal(writes, 1, '台帳の書き換えは施術メモだけ');

  const stale = app.send({ ...request, idToken: token(claims()),
    payload: { ...request.payload, note: '別画面で書いたメモ' } });
  assert.equal(stale.ok, false, '古い内容のまま別のメモは保存できない');
  assert.equal(stale.conflict, true, '画面へ競合を伝える');
  assert.equal(rows[1][headers.indexOf('施術メモ')], saved.note, '先に保存したメモを残す');
  assert.equal(writes, 1, '競合時には台帳へ書かない');

  const retry = app.send({ ...request, idToken: token(claims()) });
  assert.equal(retry.ok, true, '返事を失った同じ保存は成功扱いにする');
  assert.equal(writes, 1, '再送でも台帳へ重ね書きしない');

  const fresh = app.send({ ...request, idToken: token(claims()),
    payload: { ...request.payload, expectedNote: saved.note, note: '確認後に追記したメモ' } });
  assert.equal(fresh.ok, true, '最新のメモを確認した後は保存できる');
  assert.equal(rows[1][headers.indexOf('施術メモ')], fresh.note);
  assert.equal(writes, 2);
});

test('Google管理者の電話予約は台帳へ一件だけ入り、同じ受付IDの再送で増えない', () => {
  const app = backend({ properties: { ADMIN_GOOGLE_ONLY: 'true' } });
  const headers = Array.from(vm.runInContext('HEADERS', app.context));
  const rows = [headers];
  const sheet = {
    getLastRow: () => rows.length,
    getLastColumn: () => headers.length,
    getRange: (rowIndex, columnIndex, height = 1, width = 1) => ({
      getValues: () => rows.slice(rowIndex - 1, rowIndex - 1 + height)
        .map(row => row.slice(columnIndex - 1, columnIndex - 1 + width)),
      getFormulas: () => Array.from({ length: height }, () => Array.from({ length: width }, () => ''))
    }),
    appendRow: row => rows.push(Array.from(row)),
    getParent: () => spreadsheet
  };
  const spreadsheet = { getSheetByName: name => name === '予約一覧' ? sheet : null };
  app.context.SpreadsheetApp = { getActiveSpreadsheet: () => spreadsheet, flush() {} };
  app.context.Utilities.formatDate = (value, zone, pattern) => {
    assert.equal(zone, 'Asia/Tokyo');
    return pattern === 'yyyy-MM-dd' ? '2026-10-08' : '2026/09/25 10:00';
  };

  const request = { type: 'googleAdmin', action: 'adminAdd', payload: {
    requestId: 'test-phone-request-0001', date: '2026-10-08', time: '12:00',
    minutes: 70, name: '試験太郎', tel: '09000000000', menu: '試験用カット', price: 6900
  } };
  assert.equal(app.send({ ...request, idToken: token(claims({ sub: '許可していない利用者' })) }).ok, false);
  assert.equal(rows.length, 1, '未許可の利用者は予約を追加できない');

  const first = app.send({ ...request, idToken: token(claims()) });
  assert.equal(first.ok, true, '許可済みのGoogleログインで電話予約を登録できる');
  assert.equal(first.duplicate, false);
  assert.equal(rows.length, 2, '予約台帳へ一行追加する');
  assert.equal(rows[1][headers.indexOf('予約の入口')], '電話・来店');
  assert.equal(rows[1][headers.indexOf('終了')], '13:10', '施術時間ぶん席を押さえる');

  const retry = app.send({ ...request, idToken: token(claims()) });
  assert.equal(retry.ok, true);
  assert.equal(retry.duplicate, true, '同じ受付IDの再送は元の予約を返す');
  assert.equal(retry.code, first.code);
  assert.equal(rows.length, 2, '返事が途切れて再送しても予約は増えない');
});

test('公開接続設定はWebアプリの識別情報だけを返し、許可リストと旧パスワードを漏らさない', () => {
  const app = backend({ properties: { ADMIN_PASSWORD: '試験用の旧パスワード' } });
  const result = app.send({ type: 'adminAuthConfig' });
  assert.equal(result.ok, true);
  assert.deepEqual(Object.keys(result.firebase).sort(), ['apiKey', 'appId', 'authDomain', 'projectId']);
  assert.equal(JSON.stringify(result).includes(UID), false);
  assert.equal(JSON.stringify(result).includes('試験用の旧パスワード'), false);
  assert.equal(app.lookupCalls, 0);
  assert.equal(app.sheetCalls, 0);
});

test('Google専用への切替後は、正しい旧パスワードと端末の合鍵も拒否する', () => {
  const app = backend({ properties: { ADMIN_GOOGLE_ONLY: 'true', ADMIN_PASSWORD: '試験用の旧パスワード' } });
  for (const body of [
    { type: 'adminLogin', password: '試験用の旧パスワード' },
    { type: 'adminData', password: '試験用の旧パスワード' },
    { type: 'adminData', token: '昔の合鍵' }
  ]) {
    const result = app.send(body);
    assert.equal(result.ok, false);
    assert.equal(result.error?.includes('旧ログイン'), true);
  }
  assert.equal(app.context.isAdmin_({ password: '試験用の旧パスワード' }), false, '取消の店側権限にも旧方式を使えない');
  const google = app.send({ type: 'googleAdmin', action: 'adminData', idToken: token(claims()), payload: {} });
  assert.equal(google.ok, true, 'Googleだけは管理画面へ進める');
  assert.equal(app.sheetCalls, 0, '旧方式では台帳を読まない');
});

test('管理者の自己申告、古いパスワード、偽の内部印は通さない', () => {
  const app = backend({ properties: { ADMIN_PASSWORD: '' } });
  for (const body of [
    { type: 'googleAdmin', action: 'adminData', payload: { isAdmin: true } },
    { type: 'googleAdmin', action: 'adminData', idToken: 'not-a-token', payload: {} },
    { type: 'googleAdmin', action: 'adminData', idToken: token(claims()), payload: { googleAdminContext: {}, isAdmin: true }, password: '旧方式' },
    { type: 'adminData', password: '旧方式', googleAdminContext: {} }
  ]) {
    const result = app.send(body);
    if (body.idToken && body.idToken !== 'not-a-token') assert.equal(result.ok, true, '内部印を利用者の値で置き換えない');
    else assert.equal(result.ok, false);
  }
  assert.equal(app.sheetCalls, 0);
});

test('別人・別プロジェクト・Google以外・未確認・期限切れ・失効・無効化は台帳より前に拒否する', () => {
  const cases = [
    { token: claims({ sub: '別人' }) },
    { token: claims({ aud: '別のプロジェクト' }) },
    { token: claims({ firebase: { sign_in_provider: 'password' } }) },
    { token: claims({ email_verified: false }) },
    { token: claims({ exp: now - 1 }) },
    { token: claims(), account: { validSince: String(now) } },
    { token: claims(), account: { disabled: true } },
    { token: claims(), account: { emailVerified: false } },
    { token: claims(), account: { localId: '別人' } },
    { token: claims(), status: 400 },
    { token: claims(), properties: { ADMIN_GOOGLE_UIDS: '' } }
  ];
  for (const item of cases) {
    const app = backend({ account: item.account, status: item.status, properties: item.properties });
    const result = app.send({ type: 'googleAdmin', action: 'adminData', idToken: token(item.token), payload: {} });
    assert.equal(result.ok, false, JSON.stringify(item));
    assert.equal(app.sheetCalls, 0, '認証拒否の間は台帳に触れない');
  }
});

test('許可しない管理操作と壊れた送信は本人確認や台帳へ進めない', () => {
  const app = backend();
  for (const action of ['reserve', 'lookup', 'adminLogin', 'unknown']) {
    assert.equal(app.send({ type: 'googleAdmin', action, idToken: token(claims()), payload: {} }).ok, false);
  }
  assert.equal(app.send({ type: 'googleAdmin', action: 'adminData', idToken: token(claims()), payload: [] }).ok, false);
  assert.equal(app.lookupCalls, 0);
  assert.equal(app.sheetCalls, 0);
});

test('Googleの通信断・混雑を権限失効にせず、管理操作は実行しない', () => {
  for (const failure of [{ networkFailure: true }, { status: 429 }, { status: 503 }]) {
    const app = backend(failure);
    for (const action of ['adminData', 'adminNote', 'adminAdd', 'cancel']) {
      const result = app.send({ type: 'googleAdmin', action, idToken: token(claims()), payload: {} });
      assert.equal(result.ok, false, '本人確認できない間は成功にしない');
      assert.equal(result.transportError, true, '認証サービスとの通信障害として伝える');
      assert.notEqual(result.authDenied, true, '書きかけを破棄する権限失効として返さない');
      assert.equal(app.sheetCalls, 0, '読込も保存も台帳へ進めない');
      assert.equal(app.accepted, undefined);
    }
  }
  const denied = backend({ status: 400 }).send({ type: 'googleAdmin', action: 'adminData',
    idToken: token(claims()), payload: {} });
  assert.equal(denied.authDenied, true, 'Googleが拒否したトークンは引き続き拒否する');
});

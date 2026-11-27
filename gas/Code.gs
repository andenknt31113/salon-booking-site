/**
 * ZER01 barber/lounge 予約サイト 受信スクリプト（Google Apps Script）
 *
 * 自作予約を使う場合、このスプレッドシートが予約台帳になります。
 *   ・予約一覧  … 入った予約が1行ずつ溜まります
 *   ・メニュー  … 行を足すとサイトのメニューが増えます
 *   ・おすすめメニュー … 同上
 *
 * 予約が入ると、店舗へのメール通知・お客様への確認メール・
 * Googleカレンダーへの登録（任意）が同時に行われます。
 *
 * 設置手順は README.md を参照してください。
 */

/* ============================================================
   設定：ここだけ書き換えてください
   ============================================================ */
const SHEET_NAME    = '予約一覧';
const MENU_SHEET    = 'メニュー';
const COUPON_SHEET  = 'おすすめメニュー';
const CLOSED_SHEET  = '休業日';
const SETTING_SHEET = '設定';
const STYLE_SHEET   = 'スタイル';
const REVIEW_SHEET  = '口コミ';

/* 管理者ページのパスワード。
   ここに直接書かず、スクリプトプロパティに保存します。
   Apps Script の「プロジェクトの設定 → スクリプト プロパティ」で
   ADMIN_PASSWORD という名前で登録してください。
   （サイトのソースには一切現れないため、パスワードが漏れません） */
function adminPassword_() {
  return PropertiesService.getScriptProperties().getProperty('ADMIN_PASSWORD') || '';
}

const GOOGLE_ADMIN_CONTEXT = {};
const GOOGLE_ADMIN_ACTIONS = ['adminData', 'adminSave', 'adminUpload', 'adminAdd',
  'adminAddStatus', 'adminNote', 'adminChange', 'cancel'];

function googleAdminConfig_() {
  const props = PropertiesService.getScriptProperties();
  const projectId = props.getProperty('ADMIN_GOOGLE_PROJECT_ID') || '';
  const apiKey = props.getProperty('ADMIN_GOOGLE_API_KEY') || '';
  const appId = props.getProperty('ADMIN_GOOGLE_APP_ID') || '';
  return /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(projectId) && apiKey && appId
    ? { projectId: projectId, apiKey: apiKey, appId: appId, authDomain: projectId + '.firebaseapp.com' }
    : null;
}

function verifyGoogleAdmin_(token) {
  const config = googleAdminConfig_();
  const props = PropertiesService.getScriptProperties();
  const allowed = String(props.getProperty('ADMIN_GOOGLE_UIDS') || '').split(',').map(function (uid) { return uid.trim(); }).filter(Boolean);
  if (!config || !allowed.length) throw userFacingError_('Google管理者の設定が未完了です。');
  if (typeof token !== 'string' || token.length > 8192
      || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token)) {
    throw userFacingError_('Googleログインを確認できません。もう一度ログインしてください。');
  }
  let account;
  let claims;
  let lookupStatus;
  try {
    const url = 'https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=' + encodeURIComponent(config.apiKey);
    const response = UrlFetchApp.fetch(url, { method: 'post', contentType: 'application/json',
      payload: JSON.stringify({ idToken: token }), muteHttpExceptions: true });
    lookupStatus = response.getResponseCode();
    if (lookupStatus !== 200) throw new Error();
    const users = JSON.parse(response.getContentText()).users;
    if (!Array.isArray(users) || users.length !== 1) throw new Error();
    account = users[0];
    claims = JSON.parse(Utilities.newBlob(Utilities.base64DecodeWebSafe(token.split('.')[1])).getDataAsString());
  } catch (error) {
    if (lookupStatus === undefined || lookupStatus === 429 || lookupStatus >= 500) {
      throw Object.assign(userFacingError_('Googleとの通信を確認できません。入力を残したまま、時間をおいて再確認してください。'),
        { authUnavailable: true });
    }
    throw userFacingError_('Googleログインを確認できません。もう一度ログインしてください。');
  }
  const CLOCK_SKEW_SECONDS = 60;
  const now = Math.floor(Date.now() / 1000);
  const validSince = Number(account.validSince);
  if (claims.aud !== config.projectId || claims.iss !== 'https://securetoken.google.com/' + config.projectId
      || claims.sub !== account.localId || claims.email_verified !== true
      || claims.firebase?.sign_in_provider !== 'google.com'
      || !Number.isSafeInteger(claims.exp) || claims.exp <= now
      || !Number.isSafeInteger(claims.iat) || claims.iat > now + CLOCK_SKEW_SECONDS
      || !Number.isSafeInteger(claims.auth_time) || claims.auth_time > now + CLOCK_SKEW_SECONDS
      || !Number.isSafeInteger(validSince) || claims.auth_time < validSince
      || account.emailVerified !== true || account.disabled === true
      || !allowed.includes(account.localId)) {
    throw userFacingError_('このGoogleアカウントには管理権限がありません。');
  }
}

function doGoogleAdmin_(data) {
  const action = String(data.action || '');
  const payload = data.payload;
  if (GOOGLE_ADMIN_ACTIONS.indexOf(action) < 0 || !payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { ok: false, error: '管理操作の内容をご確認ください。' };
  }
  try { verifyGoogleAdmin_(data.idToken); }
  catch (error) {
    if (error && error.authUnavailable) return { ok: false, transportError: true, error: publicErrorMessage_(error) };
    return { ok: false, authDenied: true, error: publicErrorMessage_(error) };
  }
  const request = Object.assign({}, payload, { type: action, googleAdminContext: GOOGLE_ADMIN_CONTEXT });
  if (action === 'adminUpload') return doAdminUpload_(request);
  return withLedgerLock_(function () {
    if (action === 'adminData') return doAdminData_(request);
    if (action === 'adminSave') return doAdminSave_(request);
    if (action === 'adminAdd') return doAdminAdd_(getSheet_(), request);
    if (action === 'adminAddStatus') return doAdminAddStatus_(getSheet_(), request);
    if (action === 'adminNote') return doAdminNote_(getSheet_(), request);
    if (action === 'adminChange') return doAdminChange_(getSheet_(), request);
    return doCancel_(getSheet_(), request);
  });
}

/* ---- 合言葉の入れまちがいを数える ----

   この受け口は誰でも呼べます（そうしないとお客様の予約が届きません）。
   つまり合言葉は、何度でも試せる状態に置かれています。短い合言葉なら
   いつかは当たります。そこで、まちがいが続いたら、しばらく受け付けません。

   記憶させた端末（トークン）はこの制限を通します。誰かがでたらめを
   送り続けているあいだ、店の人まで管理ページに入れなくなっては、
   困るのは店だからです。 */
const ADMIN_FAIL_PROP = 'ADMIN_FAILS';
const ADMIN_MAX_FAILS = 10;
const ADMIN_LOCK_MINUTES = 15;

function adminFails_() {
  try { return JSON.parse(PropertiesService.getScriptProperties().getProperty(ADMIN_FAIL_PROP) || '{}'); }
  catch (e) { return {}; }
}
/** まちがいが続いていて、いま止めている状態か。残り分数を返す（0なら通す） */
function adminLockedMinutes_() {
  const f = adminFails_();
  if (!f.n || f.n < ADMIN_MAX_FAILS) return 0;
  const until = Number(f.at || 0) + ADMIN_LOCK_MINUTES * 60 * 1000;
  const left = until - Date.now();
  if (left <= 0) { clearAdminFails_(); return 0; }
  return Math.ceil(left / 60000);
}
function noteAdminFail_() {
  const f = adminFails_();
  const now = Date.now();
  // 前のまちがいから時間が空いていれば、数え直します
  const fresh = Number(f.at || 0) + ADMIN_LOCK_MINUTES * 60 * 1000 > now;
  PropertiesService.getScriptProperties().setProperty(ADMIN_FAIL_PROP,
    JSON.stringify({ n: (fresh ? Number(f.n || 0) : 0) + 1, at: now }));
}
function clearAdminFails_() {
  PropertiesService.getScriptProperties().deleteProperty(ADMIN_FAIL_PROP);
}

/** 管理操作の認証。合っていなければ例外を投げる。
    パスワードそのものか、ログイン時に発行した端末トークンのどちらかで通ります。 */
function requireAdmin_(d) {
  if (d && d.googleAdminContext === GOOGLE_ADMIN_CONTEXT) return;
  if (PropertiesService.getScriptProperties().getProperty('ADMIN_GOOGLE_ONLY') === 'true') {
    throw userFacingError_('旧ログインは終了しました。Googleでログインしてください。');
  }
  const pw = adminPassword_();
  if (!pw) throw userFacingError_('管理パスワードが未設定です。スクリプトプロパティに ADMIN_PASSWORD を登録してください。');
  // 記憶させた端末は、止めているあいだも通します
  if (d.token && validToken_(String(d.token))) return;

  const left = adminLockedMinutes_();
  if (left) {
    throw userFacingError_(`パスワードのまちがいが続いたため、${left}分ほどお待ちください。`);
  }
  if (String(d.password || '') === pw) { clearAdminFails_(); return; }
  // 合言葉を入れたうえでまちがえたときだけ数えます
  if (String(d.password || '')) noteAdminFail_();
  throw userFacingError_('パスワードが違います。');
}

/** 管理者として通っているか（例外は投げない）。
    店が電話で受けたキャンセルを台帳に反映するときに使います。
    お客様は電話番号で本人確認しますが、店にお客様の番号を
    打たせるのは筋が違うので、こちらは認証で通します。 */
/* まちがいの数えかたは requireAdmin_ と同じ帳面を使います。
   こちらを数えずにおくと、キャンセルの入り口から合言葉を試し放題になるためです。 */
function isAdmin_(d) {
  try {
    requireAdmin_(d);
    return true;
  } catch (e) { return false; }
}

/* ---- 端末トークン ----
   「この端末を記憶する」を選ぶと、パスワードの代わりに使える文字列を発行します。
   パスワード本体を端末に残さずに済み、店側が使うたびに入力しなくてよくなります。
   スクリプトプロパティに保管し、期限切れは読み出し時に捨てます。 */
const TOKEN_PROP = 'ADMIN_TOKENS';
const TOKEN_DAYS = 60;

function readTokens_() {
  try { return JSON.parse(PropertiesService.getScriptProperties().getProperty(TOKEN_PROP) || '{}'); }
  catch (e) { return {}; }
}
function issueToken_() {
  const tokens = readTokens_();
  const now = Date.now();
  // 期限切れを捨ててから足す（貯まりっぱなしにしない）
  Object.keys(tokens).forEach(k => { if (tokens[k] < now) delete tokens[k]; });
  const t = Utilities.getUuid() + '-' + Utilities.getUuid();
  tokens[t] = now + TOKEN_DAYS * 24 * 60 * 60 * 1000;
  PropertiesService.getScriptProperties().setProperty(TOKEN_PROP, JSON.stringify(tokens));
  return t;
}
function validToken_(t) {
  const tokens = readTokens_();
  return !!tokens[t] && tokens[t] > Date.now();
}
/** 端末を全部ログアウトさせたいときに、エディタから手で実行します */
function revokeAllAdminTokens() {
  PropertiesService.getScriptProperties().deleteProperty(TOKEN_PROP);
  console.log('記憶させた端末をすべて解除しました');
}

/* 変更・キャンセルの受付期限。「来店日の◯日前の◯時」まで受け付けます。

   ★正は「設定」シートの2行です（CANCEL_DEADLINE_KEYS）。画面側（common.js の
     applySettings）も、この受け口（cancelDeadline_）も、同じ2行を読みます。

   以前はここと data.js の2か所に書いてありました。同じ値でなければならないのに、
   直せるのはコードを触れる人だけで、しかも片方だけ直せてしまいます。そうなると
   画面は「まだ変更できます」と出すのに送ると断られる、お客様にはどうしようも
   ない状態になり、店の人にも原因が分かりません。シートを正にすれば、
   店主が管理ページで直した瞬間に両方が同じ値に変わります。

   下の2つは、シートがまだ無い（設置直後）ときの控えです。data.js 側の控えとは
   同じ値にしてください（test/settings.mjs が突き合わせています）。 */
const CANCEL_DEADLINE_DAYS_BEFORE = 1;
const CANCEL_DEADLINE_HOUR = 18;
const CANCEL_DEADLINE_KEYS = ['変更・キャンセル期限（何日前）', '変更・キャンセル期限（何時）'];
const UNKNOWN_VISIT_DATE_ERROR = 'ご予約の来店日を確認できません。お手数ですが店舗までご連絡ください。';
const BOOKING_DATE_ERROR = '予約台帳に来店日を確認できない予約があります。店舗での確認が必要なため、ネットの空席確認・予約は一時的にご利用いただけません。';

/** いまの受付期限。設定シートを見て、読めなければ上の控えを使う */
function cancelDeadline_(settings) {
  const out = { daysBefore: CANCEL_DEADLINE_DAYS_BEFORE, hour: CANCEL_DEADLINE_HOUR };
  let st;
  try { st = settings || readSettings_(SpreadsheetApp.getActiveSpreadsheet()) || {}; } catch (e) { return out; }
  const d = settingInt_(st, CANCEL_DEADLINE_KEYS[0], 0, 30);
  const h = settingInt_(st, CANCEL_DEADLINE_KEYS[1], 0, 23);
  if (d !== null) out.daysBefore = d;
  if (h !== null) out.hour = h;
  return out;
}

/** 設定シートの数値。手で書く場所なので、範囲の外と読めない値は null を返す。

    null を返した項目は控えの値のままになります。「35日前」「99時」を
    そのまま通すと、お客様がいつまで経っても変更できない予約になり、
    しかも画面には期限が過ぎたとしか出ません。 */
function settingInt_(st, key, min, max) {
  const raw = st[key];
  if (raw === undefined || String(raw).trim() === '') return null;
  /* 数字だけを抜き出すやり方だと、「あした」が 0 になります
     （抜き出した結果が空文字で、Number('') は 0 のため）。
     0 は「当日まで」「0時」として通ってしまうので、丸ごと見ます。 */
  const t = halfWidth_(String(raw)).trim();
  if (!/^\d+$/.test(t)) return null;
  const n = Number(t);
  return (n < min || n > max) ? null : n;
}

/* 店舗の通知先メール。予約が入るたび、ここに届きます。
   ★ここが空だと通知が飛びません。設置したら必ず入れてください（selfCheck が警告します）。
   以前入れていた zer01.barber.ryugasaki@gmail.com は 2026/08/16 に Google に凍結され、
   もう受け取れません。凍結アドレスを入れたままにすると、予約通知が
   「送ったつもりで誰にも届かない」状態になり、いちばん気づきにくい壊れ方をします。
   そのため、いったん空に戻してあります。 */
const NOTIFY_EMAIL  = '';
const SALON_NAME    = 'ZER01 barber/lounge';
const SALON_TEL     = '080-4498-7036';           // メールの署名に入ります
const SALON_ADDRESS = '茨城県龍ケ崎市中根台1丁目1-1 ロイヤルヤエ 002';
/* 管理ページから電話予約を入れるときの担当。
   assets/js/data.js の staff の1人目と同じにしてください。
   ここがずれると、その予約が空席計算に入らず二重予約になります。 */
const SALON_STAFF_ID   = 'st01';
const SALON_STAFF_NAME = 'MATTEO';
/* 同じ時間に何人まで受けられるか（席の数）。
   1のあいだは、担当が誰であっても時間が重なれば「埋まっている」と見ます。
   スタッフが増えて同時に2人受けられるようになったら、ここを2にしてください。 */
const SEATS = 1;
const SITE_URL      = 'https://andenknt31113.github.io/salon-booking-site/';
/* LINE公式アカウントの友だち追加URL（https://lin.ee/xxxxxxx の形）。
   入れると予約確認メールの末尾にご案内が入ります。空なら何も足しません。
   assets/js/data.js の lineAddUrl と同じものを入れてください。 */
const LINE_ADD_URL  = '';

/* お客様へ予約確認メールを送るか（false にすると店舗への通知のみ） */
const MAIL_TO_CUSTOMER = true;

/* 予約をGoogleカレンダーにも入れる場合はカレンダーIDを設定。
   自分のメインカレンダーに入れるなら 'primary'。
   空にすると連携しません。
   予約用のカレンダーを分けたい場合は、Googleカレンダーで新しいカレンダーを作り、
   設定画面の「カレンダーの統合」にあるカレンダーIDを貼ってください。 */
const CALENDAR_ID = '';

/* LINE公式アカウントに通知を送る場合のみ設定します。
   LINE Developers の Messaging API チャネルで発行する
   「チャネルアクセストークン（長期）」を入れてください。
   空のままなら何もしません。

   LINE_TO には送信先のユーザーIDまたはグループIDを入れます。
   自分（店舗）宛に届けるだけなら、公式アカウントを友だち追加したうえで
   Webhookで取得したユーザーIDを入れてください。

   ▼ 設定する前に一度ご検討ください
   無料プラン（コミュニケーションプラン）の配信上限は月200通です。
   ここを設定すると、予約1件ごとに1通を消費します。
   予約が月100件あれば、それだけで100通です。

   店舗への通知はメールとGoogleカレンダーで足りているため、
   200通はお客様への再来のご案内に取っておくことをおすすめします。
   （1:1トークの返信や自動応答は通数を消費しません） */
const LINE_TOKEN = '';
const LINE_TO    = '';

/* ============================================================
   シートの列（順番を変えるとスクリプトも直す必要があります）
   ============================================================ */
/* 「予約の入口」「施術メモ」「電話受付ID」「電話受付内容」
   「店舗メール状態」「お客様メール状態」は、あとから足した列です。

   先に作られた台帳には、これらの見出しがありません。見出しが無い列は
   rowFor_ の書き先が消えるので、記録したつもりのものがどこにも残りません。
   getSheet_ が ensureHeaders_ で右端に足します（既存の列は動きません）。
   足したあとは、読み書きとも見出しの名前で位置を決めるので、
   ここでの並び順と実際のシートの並びが違っていても構いません。

   「施術メモ」は店が書く欄です。お客様は書けず、読めもしません
   （doLookup_ が返す項目を並べて書いてあり、そこに無いためです）。 */
const HEADERS = [
  '予約番号', '受付日時', '来店日', '開始', '終了', '所要(分)',
  'メニュー', '担当', '担当ID', '指名料', '合計金額',
  'お名前', 'フリガナ', '電話番号', 'メール', '来店回数', '予約の入口', 'ご要望',
  '状態', 'カレンダーID', '施術メモ', '電話受付ID', '電話受付内容',
  '店舗メール状態', 'お客様メール状態'
];
const PHONE_REQUEST_ID_PATTERN = /^[A-Za-z0-9-]{16,80}$/;
const PHONE_MINUTES_PER_DAY = 24 * 60;

/* 台帳の「施術メモ」列の見出し。名前を1か所に置いて、綴りのずれを防ぎます */
const NOTE_HEADER = '施術メモ';

/* 「予約の入口」に入れてよい言葉。
   ★画面側（assets/js/common.js の SOURCE_LABELS）と同じにしてください
     （test/settings.mjs が突き合わせています）。

   一覧に無いものは空にします。この受け口は公開されているので、
   ここを素通しにすると、台帳に好きな文字を書き込める欄になります。 */
const SOURCE_LABELS = ['LINE', 'Googleマップ', '名刺・店内QR', 'Instagram',
                       'ホットペッパー', '検索', 'ほかのサイト', '直接', '電話・来店'];

function sourceLabel_(v) {
  const t = String(v == null ? '' : v).trim();
  return SOURCE_LABELS.indexOf(t) >= 0 ? t : '';
}

const MENU_HEADERS   = ['区分', 'メニュー名', '価格', '所要(分)', '説明', '画像', '表示'];
const COUPON_HEADERS = ['メニュー名', '価格', '通常価格', '所要(分)', '説明', '条件', '対象', 'タグ', '画像', '表示'];
/* スタイルの「説明」は、掲載にある一文（「癖毛の方は曲がる縮毛矯正、…」）です。
   タイトルとタグだけだと語の羅列になり、どんなスタイルなのかが伝わりません。
   すでに5列で作られたシートには、入れ替えのときに右端へ足します（ensureHeaders_）。 */
const STYLE_HEADERS  = ['タイトル', '分類', 'タグ', '説明', '画像', '表示'];
const REVIEW_HEADERS = ['投稿日', '予約番号', 'ニックネーム', '年代', '性別',
                        '評価', 'タイトル', '本文', '担当', 'メニュー', '状態'];
const CLOSED_HEADERS = ['休業日', '開始', '終了', 'メモ'];

/* ============================================================
   受信の入口
   ============================================================ */
const REQUEST_LOCK_TIMEOUT_MS = 20000;
const POST_REQUEST_TYPES = ['adminAuthConfig', 'googleAdmin', 'menu', 'adminLogin', 'adminData',
  'adminSave', 'adminUpload', 'adminAdd', 'adminAddStatus', 'adminNote', 'adminChange',
  'availability', 'lookup', 'cancel', 'change', 'review', 'reserve'];
const LEGACY_ADMIN_REQUEST_TYPES = ['adminLogin', 'adminData', 'adminSave', 'adminUpload',
  'adminAdd', 'adminAddStatus', 'adminNote', 'adminChange'];

const UNKNOWN_REQUEST_ERROR = '処理の結果を確認できません。予約や保存を繰り返さず、現在の結果を確認するか、店舗または制作担当者へ連絡してください。';
const BOOKING_IDENTITY_ERROR = 'ご予約が確認できませんでした。予約番号と電話番号をご確認ください。';
const BOOKING_TARGET_CHANGED_ERROR = '予約台帳が更新されたため、処理を中止しました。最新の予約内容を確認してからお試しください。';
const USER_FACING_ERRORS = new WeakMap();

function userFacingError_(message) {
  const error = new Error(message);
  USER_FACING_ERRORS.set(error, String(message));
  return error;
}

function publicErrorMessage_(error) {
  return (error && (typeof error === 'object' || typeof error === 'function')
    ? USER_FACING_ERRORS.get(error) : '') || UNKNOWN_REQUEST_ERROR;
}

function withLedgerLock_(operation, timing, authorize) {
  const lock = LockService.getScriptLock();
  const started = Date.now();
  lock.waitLock(REQUEST_LOCK_TIMEOUT_MS);
  if (timing) timing.lockMs = Date.now() - started;
  try {
    if (authorize) authorize();
    recoverBookingChange_();
    return operation();
  }
  finally { lock.releaseLock(); }
}

function doPost(e) {
  let data;
  try {
    data = JSON.parse(e.postData.contents);
    if (!data || typeof data !== 'object' || Array.isArray(data)
        || (data.type !== undefined && typeof data.type !== 'string')) throw new Error();
  } catch (error) {
    return json_({ ok: false, error: '送信内容を読み取れませんでした。ページを読み込み直してからお試しください。' });
  }
  if (data.type !== undefined && POST_REQUEST_TYPES.indexOf(data.type) < 0) {
    return json_({ ok: false, invalid: true, error: '操作の種類を確認できません。ページを読み込み直してからお試しください。' });
  }
  try {
    if (data.type === 'adminAuthConfig') {
      const config = googleAdminConfig_();
      return json_(config ? { ok: true, firebase: config }
        : { ok: false, error: 'Google管理者の接続設定が未完了です。' });
    }
    if (data.type === 'googleAdmin')  return json_(doGoogleAdmin_(data));
    const authorize = LEGACY_ADMIN_REQUEST_TYPES.indexOf(data.type) >= 0 ? () => requireAdmin_(data) : null;
    if (authorize && PropertiesService.getScriptProperties().getProperty('ADMIN_GOOGLE_ONLY') === 'true') authorize();
    const timing = data.type === 'menu' && data.measure === true ? {} : null;
    const started = Date.now();
    const result = withLedgerLock_(function () {
      if (['adminAdd', 'adminAddStatus', 'adminNote', 'adminChange'].indexOf(data.type) >= 0) requireAdmin_(data);
      if (data.type === 'menu')         return doMenu_(data, timing);
      if (data.type === 'adminLogin')   return doAdminLogin_(data);
      if (data.type === 'adminData')    return doAdminData_(data);
      if (data.type === 'adminSave')    return doAdminSave_(data);
      if (data.type === 'adminUpload')  return doAdminUpload_(data);
      if (data.type === 'adminAdd')     return doAdminAdd_(getSheet_(), data);
      if (data.type === 'adminAddStatus') return doAdminAddStatus_(getSheet_(), data);
      if (data.type === 'adminNote')    return doAdminNote_(getSheet_(), data);
      if (data.type === 'adminChange')  return doAdminChange_(getSheet_(), data);
      if (data.type === 'availability') return doAvailability_();
      if (data.type === 'lookup')       return doLookup_(null, data);
      if (data.type === 'cancel')       return doCancel_(getSheet_(), data);
      if (data.type === 'change')       return doChange_(getSheet_(), data);
      if (data.type === 'review')       return doReview_(getSheet_(), data);
      const reservationContext = {};
      const reservationSheet = getSheet_(reservationContext);
      return doReserve_(reservationSheet, data, true, reservationContext.snapshot);
    }, timing, authorize);
    if (timing) result.timing = Object.assign(timing, { totalMs: Date.now() - started });
    return json_(result);

  } catch (err) {
    console.error(publicErrorMessage_(err));
    /* 画面にそのまま出る文字です。「Error: 」が頭に付いたままだと、
       店の人には何のことか分かりません。 */
    return json_({ ok: false, error: publicErrorMessage_(err),
      ...(err && err.restored ? { restored: true } : {}),
      ...(err && err.invalid === true && !err.unknown && !err.restored ? { invalid: true } : {}),
      ...(err && err.unknown ? { unknown: true } : {}) });
  }
}


/* ============================================================
   店が電話で受けた予約を、台帳に入れる
   ------------------------------------------------------------
   ここが無いと、電話で受けた予約が台帳に無いまま残り、
   同じ時間にネット予約が入ります。店で二重に受けるのが
   いちばん起きてはいけないことなので、押さえられるようにします。
   お客様宛のメールは送りません（電話で話がついているため）。
   ============================================================ */
function doAdminAdd_(sheet, d) {
  requireAdmin_(d);

  const date = normalizeDate_(d.date);
  const time = normalizeTime_(d.time);
  const minutes = d.minutes == null || d.minutes === '' ? 60 : Number(d.minutes);
  const requestId = d.requestId == null ? '' : String(d.requestId);
  if (requestId && !PHONE_REQUEST_ID_PATTERN.test(requestId)) return { ok: false, error: '受付IDが正しくありません。' };
  if (!date || !time) return { ok: false, error: '来店日と開始時刻をご確認ください。' };
  const dateValue = new Date(date + 'T12:00:00+09:00');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !isFinite(dateValue.getTime())
      || Utilities.formatDate(dateValue, 'Asia/Tokyo', 'yyyy-MM-dd') !== date) {
    return { ok: false, error: '実在する来店日をご入力ください。' };
  }
  if (!String(d.name || '').trim()) return { ok: false, error: 'お名前をご入力ください。' };

  if (!Number.isInteger(minutes) || minutes < MIN_MINUTES || minutes > MAX_MINUTES) {
    return { ok: false, error: '所要時間が正しくありません。' };
  }
  if (timeToMin_(time) == null) return { ok: false, error: '開始時刻が正しくありません。' };
  if (timeToMin_(time) + minutes >= PHONE_MINUTES_PER_DAY) return { ok: false, error: '日をまたがない終了時刻になるようにご確認ください。' };
  const price = Number(d.price || 0);
  if (!isFinite(price) || price < 0 || price > MAX_PRICE) {
    return { ok: false, error: '金額が正しくありません。' };
  }

  const endTime = addMinutes_(time, minutes);
  const staffId = SALON_STAFF_ID;
  const menuText = String(d.menu || '').trim() || '（電話予約）';
  const requestContent = JSON.stringify({ date: date, time: time, minutes: minutes, price: price,
    name: cell_(d.name, LIMITS.name), tel: telText_(d.tel).slice(0, LIMITS.tel),
    menu: cell_(menuText, LIMITS.menu), memo: cell_(d.memo, LIMITS.request) });
  const snapshot = readSheetSnapshot_(sheet, []);
  if (!validBookingHeaders_(snapshot.head, { requireCode: true })) throw userFacingError_(BOOKING_HEADERS_ERROR);
  const col = colIndex_(sheet, snapshot.head);
  if (requestId) {
    const previous = findPhoneRequest_(sheet, col, requestId, snapshot);
    if (previous) {
      if (String(previous[col('電話受付内容')]) !== requestContent) {
        return { ok: false, requestConflict: true, error: 'この受付は別の内容で登録済みです。登録結果を確認してください。' };
      }
      return phoneResult_(previous, col, requestId, true);
    }
  }

  /* 重なりと休みは、止めずに知らせます。
     店が承知のうえで入れる場合（常連さんを無理に入れる等）があるためです。 */
  if (!d.force) {
    if (isTaken_(sheet, date, time, minutes, staffId, '', snapshot)) {
      return { ok: false, confirm: true,
        error: 'この時間には、すでに別のご予約が入っています。それでも登録しますか？' };
    }
    if (hitsClosed_(sheet, date, time, minutes)) {
      return { ok: false, confirm: true,
        error: 'この時間は、休業日または受付を止めている時間帯です。それでも登録しますか？' };
    }
  }

  const code = issueCode_(sheet, snapshot);
  const customer = { name: d.name, tel: d.tel || '', kana: '', email: '', visit: '', request: d.memo || '' };

  const reservationHeaders = snapshot.head;
  const row = rowFor_(sheet, {
    '予約番号': code,
    '受付日時': formatTime_(new Date().toISOString()),
    '来店日': date, '開始': time, '終了': endTime, '所要(分)': minutes,
    'メニュー': cell_(menuText, LIMITS.menu),
    '担当': SALON_STAFF_NAME, '担当ID': staffId,
    '指名料': 0,
    '合計金額': price,
    'お名前': cell_(d.name, LIMITS.name),
    '電話番号': "'" + telText_(d.tel).slice(0, LIMITS.tel),
    '来店回数': '電話・来店',
    /* 電話・来店で受けた分を、サイト経由と混ぜません。
       混ぜると「自社サイトで何件取れているのか」が分からなくなり、
       掲載を止めてよいかの判断そのものが狂います。 */
    '予約の入口': '電話・来店',
    'ご要望': cell_(d.memo, LIMITS.request),
    '状態': '予約確定',
    'カレンダーID': '',
    '電話受付ID': requestId,
    '電話受付内容': requestId ? requestContent : ''
  }, reservationHeaders);
  const reservationRow = appendVerifiedBooking_(sheet, row, reservationHeaders,
    '電話予約の保存結果を確認できません。新しく登録せず、同じ電話受付の登録結果を確認してください。');
  const eventId = addToCalendar_({ code: code, date: date, time: time, totalMinutes: minutes,
    totalPrice: price, staffName: SALON_STAFF_NAME }, customer, menuText);
  if (eventId) {
    try {
      sheet.getRange(reservationRow, col('カレンダーID') + 1).setValue(eventId);
      row[col('カレンダーID')] = eventId;
    } catch (error) {
      removeFromCalendar_(eventId);
      console.warn('電話予約は登録済みですが、カレンダーの管理情報を保存できませんでした。');
    }
  }
  return phoneResult_(row, col, requestId, false);
}

function phoneResult_(row, col, requestId, duplicate) {
  const reservation = adminReservation_(row, col);
  return { ok: true, requestId: requestId, code: reservation.code, endTime: reservation.endTime,
    duplicate: duplicate, reservation: reservation, calendarWarning: !!CALENDAR_ID && !row[col('カレンダーID')] };
}

function doAdminAddStatus_(sheet, data) {
  requireAdmin_(data);
  const requestId = String(data.requestId || '');
  if (!PHONE_REQUEST_ID_PATTERN.test(requestId)) return { ok: false, error: '受付IDが正しくありません。' };
  const snapshot = readSheetSnapshot_(sheet, []);
  if (!validBookingHeaders_(snapshot.head, { requireCode: true })) throw userFacingError_(BOOKING_HEADERS_ERROR);
  const col = colIndex_(sheet, snapshot.head);
  const row = findPhoneRequest_(sheet, col, requestId, snapshot);
  return row ? { ...phoneResult_(row, col, requestId, true), found: true } : { ok: true, found: false, requestId: requestId };
}

function findPhoneRequest_(sheet, col, requestId, snapshot) {
  const rows = snapshot ? snapshot.rows : readRows_(sheet);
  const matches = rows.filter(record => String(record[col('電話受付ID')] || '') === requestId);
  if (matches.length > 1) throw userFacingError_('電話受付IDが重複しています。制作担当者へ連絡して台帳を確認してください。');
  if (matches.length) {
    const code = codeKey_(matches[0][col('予約番号')]);
    if (!code || rows.filter(record => codeKey_(record[col('予約番号')]) === code).length !== 1) {
      throw userFacingError_('電話受付の予約番号を一意に確認できません。新しく登録せず、制作担当者へ連絡してください。');
    }
  }
  return matches[0] || null;
}

/* ============================================================
   施術メモ（次回への申し送り）
   ------------------------------------------------------------
   店だけが書き、店だけが読みます。お客様の照会（doLookup_）は
   返す項目を並べて書いてあるので、そこに足さないかぎり外へ出ません。

   置き場所は予約台帳の行です。名簿を別に作っていないので、
   お客様に「消してほしい」と言われたら、その行を消せば
   ご来店の記録ごと消えます（DECISIONS.md）。
   ============================================================ */
function doAdminNote_(sheet, d) {
  requireAdmin_(d);

  const row = findRowByCode_(sheet, d.code);
  if (row === -1) return { ok: false, error: '該当する予約が見つかりません: ' + d.code };

  /* 先に作られた台帳には、この列がありません。
     無いまま書くと、colIndex_ が代用した番号に書くことになります。 */
  ensureHeaders_(SpreadsheetApp.getActiveSpreadsheet(), SHEET_NAME, HEADERS);

  const headers = headerRow_(sheet);
  const at = headers.indexOf(NOTE_HEADER);
  /* 列が作れなかったときは、書かずに断ります。
     どこかの列を潰すくらいなら、保存できないほうがましです。 */
  if (at < 0) return { ok: false, error: '台帳に「' + NOTE_HEADER + '」の列が作れませんでした。' };

  const note = cell_(d.note, LIMITS.note);
  const compareText = value => String(value == null ? '' : value).replace(/\r\n?/g, '\n').trim();
  const current = readBookingTargetRow_(sheet, row, d.code, headers);
  const saved = compareText(noteText_(current[at]));
  const expected = Object.prototype.hasOwnProperty.call(d, 'expectedNote');
  if (d.googleAdminContext === GOOGLE_ADMIN_CONTEXT && !expected) {
    return { ok: false, error: 'メモの元の内容を確認できません。画面を読み込み直してください。' };
  }
  readBookingTargetRow_(sheet, row, d.code, headers, current);
  if (expected && saved !== compareText(d.expectedNote)) {
    if (saved === compareText(noteText_(note))) return { ok: true, code: String(d.code), note: saved };
    return { ok: false, conflict: true,
      error: '別の画面で施術メモが更新されました。入力をコピーしてからページを再読み込みし、最新のメモを確認してください。' };
  }
  try {
    const noteRange = sheet.getRange(row, at + 1);
    noteRange.setValue(note);
    SpreadsheetApp.flush();
    const confirmed = readBookingTargetRow_(sheet, row, d.code, headers);
    if (compareText(noteText_(confirmed[at])) !== compareText(noteText_(note))) throw new Error();
  } catch (error) {
    throw Object.assign(userFacingError_('施術メモの保存結果を確認できません。入力をコピーしてから最新のメモを確認してください。'),
      { unknown: true });
  }
  // 切り詰めた・頭に ' が付いたときのために、保存した中身をそのまま返します
  return { ok: true, code: String(d.code), note: noteText_(note) };
}

/* cell_ が数式に見える文字列の頭に付けた ' を、表示のときだけ外します。
   「'」で始まるだけのメモを削らないよう、後ろが数式の形のときに限ります。 */
function noteText_(v) {
  const t = String(v == null ? '' : v);
  return /^'[=+\-@]/.test(t) ? t.slice(1) : t;
}

/** 'HH:MM' に分を足す */
function addMinutes_(hhmm, minutes) {
  const total = toMin_(hhmm) + Number(minutes || 0);
  const h = Math.floor(total / 60) % 24;
  const m = total % 60;
  return ('0' + h).slice(-2) + ':' + ('0' + m).slice(-2);
}


/* ============================================================
   受け取った内容の確認
   ------------------------------------------------------------
   この受け口は「全員」に公開されています（そうしないとお客様から
   予約が届きません）。つまり画面を通さない送信も届きます。
   台帳に書く前に、ここで必ず確かめます。
   ============================================================ */

/* 予約を受け付ける範囲。assets/js/data.js の business と合わせてください */
const BOOKABLE_DAYS = 60;    // 何日先まで
const MIN_LEAD_HOURS = 2;    // 何時間前まで受けるか（当日の直近）
const MIN_MINUTES   = 15;    // 所要時間の下限
const MAX_MINUTES   = 480;   // 所要時間の上限（8時間）
const MAX_PRICE     = 1000000;

/* 直前の予約を断るときの、時計のずれを見込んだ余裕。

   画面はお客様の端末の時計で、受け口はGoogleの時計で判断します。
   端末の時計が数分ずれていると、画面には出ていた枠が
   送った瞬間に「直前すぎます」と断られます。お客様には理由が分かりません。
   15分ぶんだけ甘くして、そこだけは通します。
   「10分後の予約」のような、店が本当に困るものは断ります。 */
const LEAD_GRACE_MINUTES = 15;

/* 文字の上限。長すぎる文字は台帳もメールも読めなくします */
/* note は店が書く施術メモです。お客様の入力ではありませんが、受け口は公開されて
   いるので、合言葉さえ通れば誰でも送れます。長さは同じように見ます。 */
const LIMITS = { name: 60, kana: 60, tel: 20, email: 120, visit: 20, request: 1000, review: 2000, menu: 300, note: 1000 };

/* シートに文字を書くときは必ずこれを通します。

   「=」「+」「-」「@」で始まる文字列は、スプレッドシートが
   **数式として実行します**。お名前欄に =IMPORTXML(...) と書いて
   送られると、店の台帳がその式を実行してしまいます。
   先頭に ' を付けると、表示は変わらないまま、ただの文字になります。 */
function cell_(v, limit) {
  let t = String(v == null ? '' : v).trim();
  if (limit && t.length > limit) t = t.slice(0, limit);
  return /^[=+\-@]/.test(t) ? "'" + t : t;
}

/** 'HH:MM' として読めるか。読めれば分に、読めなければ null */
function timeToMin_(v) {
  /* 「9時」「２０：００」や、時刻型のセルも読めるようにそろえてから見ます。
     ここが読めないと、営業時間の設定が黙って既定値に戻ります。 */
  const m = normalizeTime_(v).match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const h = Number(m[1]), mi = Number(m[2]);
  if (h > 23 || mi > 59) return null;
  return h * 60 + mi;
}

/** 営業時間。設定シートを見て、読めなければ既定値

    最終受付は「最後に始められる時刻」です。お客様の画面はここまでしか
    枠を出しません。受け口が見ていないと、設定を変える前に開いていた画面から
    送られた予約が、受付を締めたあとの時間に入ります。 */
function readBookingSettings_(sheet) {
  try { return readSettings_(sheet.getParent()) || {}; }
  catch (error) { throw userFacingError_('営業時間・定休日の設定を確認できません。時間をおいてお試しいただくか、店舗へお電話ください。'); }
}

function openHours_(sheet, settings) {
  const st = settings || readBookingSettings_(sheet);
  const open = timeToMin_(st['営業開始']);
  const close = timeToMin_(st['営業終了']);
  const last = timeToMin_(st['最終受付']);
  const hours = {
    open: open == null ? timeToMin_(DEFAULT_OPEN) : open,
    close: close == null ? timeToMin_(DEFAULT_CLOSE) : close
  };
  hours.last = (last == null || last > hours.close) ? hours.close : last;
  return hours;
}
const DEFAULT_OPEN  = '09:00';
const DEFAULT_CLOSE = '22:00';

/* 定休曜日。設定シートに「日,水」「日曜・水曜」のどちらで書かれていても読みます。
   画面側（common.js）と同じ読み方です。 */
const WEEKDAY_JA_GAS = ['日', '月', '火', '水', '木', '金', '土'];

function closedWeekdays_(sheet, settings) {
  const st = settings || readBookingSettings_(sheet);
  const raw = String(st['定休曜日'] == null ? '' : st['定休曜日']).trim();
  if (!raw) return [];
  const out = [];
  raw.split(/[,、・\s]+/).forEach(function (t) {
    const i = WEEKDAY_JA_GAS.indexOf(t.replace(/曜日?$/, ''));
    if (i >= 0 && out.indexOf(i) < 0) out.push(i);
  });
  return out;
}

/** その日が定休曜日か（日本時間の曜日で見ます） */
function isClosedWeekday_(sheet, dateKey, settings) {
  const days = closedWeekdays_(sheet, settings);
  if (!days.length) return false;
  const p = String(dateKey).split('-').map(Number);
  if (!p[0]) return false;
  // 時差で前日・翌日にならないよう、正午のUTCで曜日を出します
  const wd = new Date(Date.UTC(p[0], p[1] - 1, p[2], 12)).getUTCDay();
  return days.indexOf(wd) >= 0;
}

/** 今日（日本時間）の yyyy-MM-dd */
function todayKey_(now) {
  return Utilities.formatDate(now || new Date(), 'Asia/Tokyo', 'yyyy-MM-dd');
}

/* yyyy-MM-dd を「通し日数」に直す。日付どうしの引き算に使います。

   日付の引き算は、時差や夏時間で1日ずれることがあります。
   どちらも日本時間の「暦の日付」なので、日数だけで比べます。

   新規予約（checkReserve_）と日時変更（doChange_）が、どちらも同じ数え方で
   受付範囲を見ます。別々に書いていたころは、片方だけ直せば
   「予約は取れないのに、変更なら動かせる」抜け道になる形でした。 */
function dayNo_(k) {
  const p = String(k).split('-').map(Number);
  return Date.UTC(p[0], p[1] - 1, p[2]) / 86400000;
}

function validDateKey_(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value + 'T12:00:00Z');
  return !isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

/* 欠けている項目で「undefined」と書かない。
   フォームでは必須にしていますが、受け口は公開されているため
   項目が欠けたまま届くことがあります。
   長さも切ります。台帳側だけ切ってメールに元の文字を使うと、
   そこだけ何万文字にもなり、開けないメールが届きます。

   確認メール（doReserve_）とカレンダーの予定の中身（addToCalendar_）の
   両方から呼ぶので、トップレベルに置きます。doReserve_ の中に置いていたころは、
   addToCalendar_ から見えず、CALENDAR_ID を設定した瞬間に
   カレンダー登録が必ず失敗する形でした。 */
function or_(v, alt, limit) {
  let t = String(v == null ? '' : v).trim();
  const max = limit || 200;
  if (t.length > max) t = t.slice(0, max) + '…';
  return t === '' ? (alt || '—') : t;
}

/** いま何時何分か（日本時間・0時からの分） */
function nowMinJst_(now) {
  return timeToMin_(Utilities.formatDate(now || new Date(), 'Asia/Tokyo', 'HH:mm')) || 0;
}

/* 予約の内容を確かめる。問題があれば理由を返します。
   お客様の画面はここを通る前に同じ確認をしていますが、
   画面を通さない送信のために、ここでも見ます。 */
function checkReserve_(sheet, d, settings) {
  const c = d.customer || {};

  const date = normalizeDate_(d.date);
  if (!validDateKey_(date)) {
    return '来店日が正しくありません。';
  }
  const now = new Date();
  const ahead = dayNo_(date) - dayNo_(todayKey_(now));
  if (ahead < 0) return 'すでに過ぎた日付です。';
  if (ahead > BOOKABLE_DAYS) return `ご予約は${BOOKABLE_DAYS}日先まで承っております。`;

  const start = timeToMin_(normalizeTime_(d.time));
  if (start == null) return '開始時刻が正しくありません。';

  const minutes = Number(d.totalMinutes);
  if (!Number.isInteger(minutes) || minutes < MIN_MINUTES || minutes > MAX_MINUTES) {
    return '所要時間が正しくありません。';
  }

  const h = openHours_(sheet, settings);
  if (start < h.open || start > h.last || start + minutes > h.close) {
    return '営業時間外のご予約は承れません。';
  }

  /* 毎週の定休日。お客様の画面には出していない日ですが、
     設定を変える前に開いていた画面からは、まだ送られてきます。 */
  if (isClosedWeekday_(sheet, date, settings)) {
    return 'その日は定休日のため、ご予約を承れません。';
  }

  /* 直前すぎる予約。画面は2時間前で締めていますが、
     しばらく開きっぱなしだった画面からは、締めたあとの枠も送られてきます。
     30分後の予約が入っても、店は気づけないまま席を空けられません。 */
  const untilMin = ahead * 1440 + start - nowMinJst_(now);
  if (untilMin < MIN_LEAD_HOURS * 60 - LEAD_GRACE_MINUTES) {
    return `当日のご予約は${MIN_LEAD_HOURS}時間前までとなっております。お手数ですが店舗までお電話ください。`;
  }

  const price = Number(d.totalPrice || 0);
  if (!isFinite(price) || price < 0 || price > MAX_PRICE) return '金額が正しくありません。';

  if (!String(c.name || '').trim()) return 'お名前をご入力ください。';
  /* 全角のままの番号（０９０…）も digits_ で読み取ります。
     日本語入力を切り替え忘れただけで断られるのは、お客様には
     理由の分からない失敗になります。 */
  const tel = digits_(c.tel);
  if (!/^0\d{9,10}$/.test(tel)) return '電話番号をご確認ください。';
  const email = halfWidth_(c.email).trim();
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return 'メールアドレスをご確認ください。';

  const menuText = (d.menus || []).map(m => m && m.name).filter(Boolean).join(' / ')
    || String(d.menuText || '').trim();
  if (!menuText) return 'メニューをお選びください。';

  return '';   // 問題なし
}

/** 設置確認用。ブラウザでURLを開くとこれが返ります */
function doGet(event) {
  const params = event && event.parameter || {};
  if (params.transport !== 'frame') return json_({ ok: true, message: '予約の受信先として動作しています' });
  const origin = String(params.origin || '');
  const requestId = String(params.requestId || '');
  const validOrigin = /^https:\/\/[a-z0-9]+(?:[.-][a-z0-9]+)*(?::\d{1,5})?$/i.test(origin)
    || /^http:\/\/(?:localhost|127\.0\.0\.1):\d{1,5}$/.test(origin);
  if (!['menu', 'availability'].includes(params.type) || !validOrigin
      || (params.type === 'menu' && Object.prototype.hasOwnProperty.call(params, 'initialAvailability')
        && !['true', 'false'].includes(params.initialAvailability))
      || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(requestId)) {
    return json_({ ok: false, error: '読取要求を確認できません。' });
  }
  let result;
  try {
    result = withLedgerLock_(() => {
      if (params.type === 'menu') return doMenu_({ booking: true, initialAvailability: params.initialAvailability !== 'false' });
      const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_NAME);
      if (!sheet) throw userFacingError_('予約台帳を確認できません。');
      return doAvailability_(sheet);
    });
  } catch (error) {
    result = { ok: false, error: '最新の予約条件を確認できません。時間をおいて再確認してください。' };
  }
  const encode = value => JSON.stringify(value).replace(/[<>&\u2028\u2029]/g,
    character => '\\u' + character.charCodeAt(0).toString(16).padStart(4, '0'));
  const message = { type: 'zer01-public-read', requestId: requestId, result: result };
  return HtmlService.createHtmlOutput('<!doctype html><html><head><meta charset="utf-8"></head><body><script>window.top.postMessage('
    + encode(message) + ',' + encode(origin) + ');</script></body></html>')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
}

/* ============================================================
   予約の追記
   ============================================================ */
function doReserve_(sheet, d, verifyCatalog, reservationSnapshot) {
  const c = d.customer || {};

  /* 準備中のあいだは受けません。帯に「ご予約はまだお受けしていません」と
     書いてあるので、そのとおりに振る舞います。詳しくは draftMode_。 */
  let settings;
  try { settings = readBookingSettings_(sheet); }
  catch (error) {
    if (!DRAFT_DEFAULT) throw error;
    return { ok: false, draft: true, error: draftMessage_({}) };
  }
  if (draftMode_(settings)) return { ok: false, draft: true, error: draftMessage_(settings) };

  reservationSnapshot = reservationSnapshot || readSheetSnapshot_(sheet, HEADERS);
  if (typeof d.code !== 'string' || !/^[A-Za-z0-9-]{1,20}$/.test(d.code)
      || !codeKey_(d.code)) d.code = issueCode_(sheet, reservationSnapshot);

  const menuText = (Array.isArray(d.menus) ? d.menus : [])
    .map(m => m && m.name).filter(Boolean).join(' / ') || String(d.menuText || '').trim();
  const dup = findRowByCode_(sheet, d.code, reservationSnapshot);
  if (dup !== -1) {
    const hcol = colIndex_(sheet, reservationSnapshot.head);
    const before = reservationSnapshot.rows[dup - 2];
    const tel = digits_(c.tel);
    const sameCustomer = /^0\d{9,10}$/.test(tel)
      && digits_(before[hcol('電話番号')]) === tel;
    if (sameCustomer && isCancelled_(before[hcol('状態')])) {
      return { ok: false, cancelled: true,
        error: 'この予約番号はキャンセル済みです。予約確認ページで現在の内容を確認してください。' };
    }
    const sameContent = normalizeDate_(before[hcol('来店日')]) === normalizeDate_(d.date)
      && normalizeTime_(before[hcol('開始')]) === normalizeTime_(d.time)
      && Number(before[hcol('所要(分)')]) === Number(d.totalMinutes)
      && String(before[hcol('メニュー')] || '') === cell_(menuText, LIMITS.menu)
      && Number(before[hcol('指名料')]) === Number(d.nominationFee || 0)
      && Number(before[hcol('合計金額')]) === Number(d.totalPrice || 0)
      && String(before[hcol('お名前')] || '') === cell_(c.name, LIMITS.name)
      && String(before[hcol('フリガナ')] || '') === cell_(c.kana, LIMITS.kana)
      && String(before[hcol('メール')] || '') === cell_(halfWidth_(c.email), LIMITS.email)
      && String(before[hcol('来店回数')] || '') === cell_(c.visit, LIMITS.visit)
      && String(before[hcol('ご要望')] || '') === cell_(c.request, LIMITS.request)
      && String(before[hcol('担当')] || '') === cell_(d.staffName, LIMITS.name)
      && String(before[hcol('担当ID')] || '') === cell_(d.staffId, 20)
      && String(before[hcol('予約の入口')] || '') === sourceLabel_(d.source);
    if (sameCustomer && sameContent) {
      const existingEventId = String(before[hcol('カレンダーID')] || '');
      return { ok: true, code: d.code, duplicate: true,
        calendarWarning: CALENDAR_ID ? !existingEventId : !!existingEventId };
    }
    if (sameCustomer) return { ok: false, conflict: true,
      error: '同じ予約番号の内容が台帳と一致しません。予約確認ページで現在の内容を確認してください。' };
    d.code = issueCode_(sheet, reservationSnapshot);
  }

  /* 送られてきた内容そのものの確認。
     受け口は公開されているので、画面を通さない送信も届きます。 */
  if (verifyCatalog) {
    const menuError = verifyReservationMenus_(sheet.getParent(), d);
    if (menuError) return { ok: false, catalogChanged: true, error: menuError };
  }
  const bad = checkReserve_(sheet, d, settings);
  if (bad) {
    const scheduleChanged = bad === '営業時間外のご予約は承れません。'
      || bad === 'その日は定休日のため、ご予約を承れません。';
    return scheduleChanged
      ? { ok: false, scheduleChanged: true, error: bad }
      : { ok: false, invalid: true, error: bad };
  }
  d.endTime = addMinutes_(normalizeTime_(d.time), Number(d.totalMinutes));

  /* 枠の最終確認。
     画面側でも送信直前に見ていますが、2人がほぼ同時に押した場合は
     どちらも「空いている」と判断してしまいます。
     ここは doPost が順番待ちしたあとなので、ここで見れば必ず片方が弾かれます。 */
  /* 休業日・受けない時間帯に入っていないか。
     画面側でも×にしていますが、そこを通さずに送られてくることがあります。 */
  if (hitsClosed_(sheet, normalizeDate_(d.date), normalizeTime_(d.time), Number(d.totalMinutes) || 30)) {
    return { ok: false, closed: true,
      error: 'ご希望の時間は、店舗の都合により受付を止めております。別の日時をお選びください。' };
  }

  if (isTaken_(sheet, normalizeDate_(d.date), normalizeTime_(d.time),
               Number(d.totalMinutes) || 30, d.staffId || '', d.code, reservationSnapshot)) {
    return {
      ok: false,
      taken: true,
      error: 'ご希望の時間は、ちょうど他のお客様のご予約が入りました。別の日時をお選びください。'
    };
  }

  /* 文字は必ず cell_ を通します。
     数式として実行されうる先頭文字（= + - @）を無害化し、長さも切ります。

     並べる順番は台帳の見出しに合わせます。店の人が列を足していても、
     それぞれの値が正しい列に入るようにするためです。 */
  const reservationHeaders = reservationSnapshot.head;
  const reservationValues = rowFor_(sheet, {
    '予約番号': d.code,
    '受付日時': formatTime_(d.createdAt),
    '来店日': normalizeDate_(d.date),
    '開始': normalizeTime_(d.time),
    '終了': normalizeTime_(d.endTime),
    '所要(分)': Number(d.totalMinutes) || 0,
    'メニュー': cell_(menuText, LIMITS.menu),
    '担当': cell_(d.staffName, LIMITS.name),
    '担当ID': cell_(d.staffId, 20),
    '指名料': Number(d.nominationFee) || 0,
    '合計金額': Number(d.totalPrice) || 0,
    'お名前': cell_(c.name, LIMITS.name),
    'フリガナ': cell_(c.kana, LIMITS.kana),
    /* 先頭の0が消えないよう文字列として保存します。
       全角のまま台帳に入ると、店の端末からその番号に発信できません。
       半角に直したうえで、読みやすさのためハイフンは残します。 */
    '電話番号': "'" + telText_(c.tel).slice(0, LIMITS.tel),
    'メール': cell_(halfWidth_(c.email), LIMITS.email),
    '来店回数': cell_(c.visit, LIMITS.visit),
    /* 分からなければ空のままにします。埋めるために「直接」と書くと、
       実績として数えられてしまいます（数字を作らないこと）。 */
    '予約の入口': sourceLabel_(d.source),
    'ご要望': cell_(c.request, LIMITS.request),
    '状態': '予約確定',
    'カレンダーID': ''
  }, reservationHeaders);
  const queued = stageBookingEmails_(sheet, reservationValues, reservationHeaders, '新規予約', function () {
    return sendReservationEmails_(d, c, menuText, false, settings);
  });
  const reservationRow = appendVerifiedBooking_(sheet, reservationValues, reservationHeaders);
  if (queued) return { ok: true, code: d.code, notificationsQueued: true, calendarWarning: false };

  const eventId = addToCalendar_(d, c, menuText, settings);
  let calendarWarning = !!CALENDAR_ID && !eventId;
  if (eventId) {
    try {
      sheet.getRange(reservationRow, colIndex_(sheet)('カレンダーID') + 1).setValue(eventId);
    } catch (error) {
      removeFromCalendar_(eventId);
      calendarWarning = true;
      console.warn('予約は登録済みですが、カレンダーの管理情報を保存できませんでした。');
    }
  }

  const mail = sendReservationEmails_(d, c, menuText, calendarWarning, settings);
  recordMailStatus_(sheet, reservationRow, '新規予約', mail.shop, mail.customer);
  return { ok: true, code: d.code, calendarWarning: calendarWarning };
}

function mailSubjectSafe_(value, alt, limit) {
  return or_(value, alt, limit).replace(/[\r\n]+/g, ' ').replace(/\s{2,}/g, ' ').trim() || (alt || '');
}

function sendReservationEmails_(d, c, menuText, calendarWarning, settings) {
  /* 金額が決まっていない予約（デザインカラー等）は「0円」と書かない。
     店舗が無料と受け取ってしまうため。 */
  const priceVaries = (d.menus || []).some(menu => menu.priceFrom || Number(menu.price) === 0);
  const priceLine = d.totalLabel && !Number(d.totalPrice)
    ? d.totalLabel
    : `${Number(d.totalPrice || 0).toLocaleString('ja-JP')}円${priceVaries ? '〜' : ''}（税込）`;
  const dateText = normalizeDate_(d.date) || or_(d.date);
  const timeText = normalizeTime_(d.time) || or_(d.time);
  const endTimeText = normalizeTime_(d.endTime) || or_(d.endTime);
  const safeName = mailSubjectSafe_(c.name, 'お客様', LIMITS.name);

  const shopMailStatus = notify_(
    `【新規予約】${dateText} ${timeText} ${safeName}様`,
    [
      `予約番号：${d.code}`,
      `来店日時：${dateText} ${timeText}〜${endTimeText}（約${d.totalMinutes}分）`,
      `メニュー：${menuText}`,
      `担当　　：${or_(d.staffName)}`,
      '',
      `お名前　：${or_(c.name, 'お客様')} 様（${or_(c.kana)}）`,
      `電話番号：${or_(c.tel)}`,
      `メール　：${or_(c.email)}`,
      `来店回数：${or_(c.visit)}`,
      `合計金額：${priceLine}`,
      `ご要望　：${or_(c.request, 'なし')}`
    ].concat(calendarWarning ? ['', 'カレンダー連携は未確認です。予約台帳を確認してください。'] : []).join('\n'), settings
  );

  notifyLine_([
    '【新規予約】',
    `${dateText} ${timeText}〜${endTimeText}`,
    `${or_(c.name, 'お客様')} 様（${or_(c.visit)}）`,
    menuText,
    priceLine,
    `TEL ${or_(c.tel)}`,
    c.request ? `ご要望：${or_(c.request, '', LIMITS.request)}` : '',
    calendarWarning ? 'カレンダー連携は未確認です。予約台帳を確認してください。' : ''
  ].filter(Boolean).join('\n'));

  const lineUrl = lineAddUrl_(settings);
  const customerMailStatus = mailCustomer_(c.email, `ご予約を承りました（${dateText} ${timeText}）`, [
    `${or_(c.name, 'お客様')} 様`,
    '',
    `この度は${SALON_NAME}へのご予約をありがとうございます。`,
    '下記の内容で承りました。',
    '',
    '───────────────',
    `ご予約番号：${d.code}`,
    `ご来店日時：${dateText} ${timeText}〜${endTimeText}`,
    `メニュー　：${menuText}`,
    `ご担当　　：${or_(d.staffName)}`,
    `合計金額　：${priceLine}`,
    '───────────────',
    '',
    '【ご予約の確認・キャンセル】',
    reservationPageUrl_(d.code),
    'リンクを開いてお電話番号を入力すると、どの端末からでもご確認・変更・キャンセルができます。',
    /* 期限は設定シートから読みます。ここに「前日18時」と書いていたころは、
       店が期限を変えても、このメールだけが古い締切を案内し続けていました。 */
    deadlineLabel_(settings) + 'を過ぎてからのご変更・キャンセルは、お手数ですが店舗までご連絡ください。',
    '',
    lineUrl ? '【お店のLINE公式アカウント】' : '',
    lineUrl || '',
    lineUrl ? '友だち追加はこちらから。ご予約の確認・変更は、このサイトの予約確認ページをご利用ください。' : '',
    `${SALON_NAME}`,
    salonSignature_(null, settings)
  ].filter(Boolean).join('\n'));

  return { shop: shopMailStatus, customer: customerMailStatus };
}

/* ============================================================
   Googleカレンダー連携（CALENDAR_ID が空なら何もしない）
   ============================================================ */
function addToCalendar_(d, c, menuText, settings) {
  if (!CALENDAR_ID) return '';
  try {
    const cal = CALENDAR_ID === 'primary'
      ? CalendarApp.getDefaultCalendar()
      : CalendarApp.getCalendarById(CALENDAR_ID);
    if (!cal) return '';

    const start = parseDateTime_(d.date, d.time);
    const end = new Date(start.getTime() + (Number(d.totalMinutes) || 30) * 60000);

    const event = cal.createEvent(
      `${c.name || 'お客様'}様 / ${menuText}`,
      start, end,
      {
        description: [
          `予約番号：${d.code}`,
          `メニュー：${menuText}`,
          `担当：${d.staffName}`,
          `電話：${c.tel || ''}`,
          `メール：${c.email || ''}`,
          `来店回数：${c.visit || ''}`,
          `ご要望：${or_(c.request, 'なし', LIMITS.request)}`,
          `金額：${Number(d.totalPrice).toLocaleString()}円`
        ].join('\n'),
        location: salonAddress_(settings)
      }
    );
    return event.getId();
  } catch (err) {
    // カレンダーの失敗で予約の記録まで止めない
    console.warn('カレンダー登録に失敗しました');
    return '';
  }
}

function removeFromCalendar_(eventId) {
  if (!CALENDAR_ID || !eventId) return false;
  try {
    const cal = CALENDAR_ID === 'primary'
      ? CalendarApp.getDefaultCalendar()
      : CalendarApp.getCalendarById(CALENDAR_ID);
    if (!cal) return false;
    const event = cal.getEventById(eventId);
    if (event) event.deleteEvent();
    return true;
  } catch (err) {
    console.warn('カレンダーの削除に失敗しました');
    return false;
  }
}

/* ============================================================
   空席状況の応答（ダブルブッキング防止）
   埋まっている枠だけを返します。
   氏名・電話番号などの個人情報は一切含めません。
   ============================================================ */
function doAvailability_(sheet) {
  sheet = sheet || SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_NAME);
  if (!sheet) throw userFacingError_('予約台帳を確認できません。');
  const snapshot = readSheetSnapshot_(sheet, HEADERS);
  if (!validBookingHeaders_(snapshot.head)) throw userFacingError_(BOOKING_HEADERS_ERROR);
  const rows = snapshot.rows;
  const col = name => {
    const index = snapshot.head.indexOf(name);
    return index >= 0 ? index : HEADERS.indexOf(name);
  };
  const today = Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy-MM-dd');

  const booked = [];
  rows.forEach(row => {
    if (isCancelled_(row[col('状態')])) return;
    const date = occupiedDate_(row, col);
    if (!date || date < today) return;
    const occupied = occupiedWindow_(row, col);
    booked.push({
      date: date,
      time: occupied.time,
      minutes: occupied.end - occupied.start,
      staffId: String(row[col('担当ID')] || '') || null
    });
  });

  return { ok: true, booked: booked };
}

/* ============================================================
   メニューの応答
   「メニュー」「おすすめメニュー」シートの内容をサイトに反映します。
   シートが無い場合は空を返し、サイトは data.js の内容で動きます。
   ============================================================ */
/* この応答に入れてよい設定。**書いてあるものだけ**を返します。

   この受け口は合言葉なしで誰でも叩けます（そうしないとお客様の画面に
   メニューも空き枠も出せません）。ところが設定シートを丸ごと返していたので、
   店だけが見るはずの項目まで全訪問者の端末に配っていました。

     ・通知先メール … 店とスタッフのアドレス
     ・ホットペッパー手数料率／掲載料 … 店の契約条件そのもの

   いまは空なので実害は出ていませんが、店主が数字タブに入れた瞬間に配られます。
   「入れてください」と案内している項目なので、入る前提です。

   ★除くものを並べる形にはしません。あとから項目が増えたときに、
     並べ忘れたものが黙って出ていくためです。**出すものだけを並べます。**
     ここに足し忘れた設定は画面に出ないので、消えたことに気づけます
     （test/settings.mjs が applySettings の読む項目と突き合わせています）。 */
const PUBLIC_SETTING_KEYS = [
  '準備中の帯', '準備中の文言',
  '電話番号', '営業開始', '営業終了', '最終受付', '定休曜日',
  '変更・キャンセル期限（何日前）', '変更・キャンセル期限（何時）',
  'キャッチコピー', 'お知らせ', '店の紹介文', 'こだわり条件',
  '住所', '地図の検索文字列', 'アクセス', '道案内', '駐車場', '支払い方法', '席数',
  'スタッフの肩書き', 'スタッフの経験年数', 'スタッフの得意分野', 'スタッフの紹介文',
  'ロゴ画像', 'スタッフ写真', 'メイン写真',
  'LINE友だち追加URL', 'Google口コミURL',
  '事業者名', '代表者名', '問い合わせ先メール', 'プライバシーポリシー制定日'
];

function publicSettings_(st) {
  const out = {};
  PUBLIC_SETTING_KEYS.forEach(function (k) {
    if (Object.prototype.hasOwnProperty.call(st, k)) out[k] = st[k];
  });
  return out;
}

function verifyReservationMenus_(ss, data) {
  const error = 'メニュー・料金・所要時間を確認できません。ページを再読み込みしてメニューを選び直してください。';
  if (!Array.isArray(data.menus) || !data.menus.length) return error;
  const categories = readMenuSheet_(ss) || [];
  const coupons = readCouponSheet_(ss) || [];
  const available = categories.reduce(function (items, category) {
    return items.concat(category.items);
  }, []).concat(coupons.map(function (coupon) {
    return Object.assign({}, coupon, { name: coupon.title, isCoupon: true });
  }));
  const selected = [];
  const seen = new Set();
  for (const input of data.menus) {
    if (!input || typeof input.id !== 'string' || seen.has(input.id)) return error;
    const item = available.find(function (candidate) { return candidate.id === input.id; });
    if (!item || input.name !== item.name || Number(input.price) !== Number(item.price || 0)
        || Number(input.minutes) !== Number(item.minutes) || !!input.priceFrom !== !!item.priceFrom) return error;
    seen.add(input.id);
    selected.push({ id: item.id, name: item.name, price: Number(item.price || 0),
      minutes: Number(item.minutes), priceFrom: !!item.priceFrom, isCoupon: !!item.isCoupon });
  }
  if (selected.filter(function (item) { return item.isCoupon; }).length > 1) return error;
  if (data.staffId && data.staffId !== SALON_STAFF_ID) return error;
  const totalPrice = selected.reduce(function (sum, item) { return sum + item.price; }, 0);
  const totalMinutes = selected.reduce(function (sum, item) { return sum + item.minutes; }, 0);
  if (Number(data.nominationFee || 0) !== 0 || Number(data.totalPrice) !== totalPrice
      || Number(data.totalMinutes) !== totalMinutes) return error;
  data.menus = selected;
  data.totalPrice = totalPrice;
  data.totalMinutes = totalMinutes;
  data.nominationFee = 0;
  data.staffName = SALON_STAFF_NAME;
  data.totalLabel = totalPrice ? '¥' + totalPrice.toLocaleString('ja-JP')
    + (selected.some(function (item) { return !item.price || item.priceFrom; }) ? '〜' : '') : 'お見積り';
  return '';
}

function doMenu_(request, timing) {
  const started = Date.now();
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  if (request && request.publication === true) {
    if (request.initialAvailability === true) {
      throw userFacingError_('公開内容の取得に空席確認を混ぜることはできません。');
    }
    const menus = readPublicationSnapshot_(ss, MENU_SHEET, MENU_HEADERS);
    const coupons = readPublicationSnapshot_(ss, COUPON_SHEET, COUPON_HEADERS);
    const styles = readPublicationSnapshot_(ss, STYLE_SHEET, STYLE_HEADERS);
    const settings = readPublicationSnapshot_(ss, SETTING_SHEET, ['項目', '内容']);
    [menus, coupons].forEach(snapshot => {
      const nameColumn = snapshot.head.indexOf('メニュー名');
      const shownColumn = snapshot.head.indexOf('表示');
      const minutesColumn = snapshot.head.indexOf('所要(分)');
      if (snapshot.rows.some(row => String(row[nameColumn] || '').trim() && isShown_(row[shownColumn])
          && parseBookableMinutes_(row[minutesColumn]) === null)) {
        throw userFacingError_('公開メニューの所要時間を確認できません。公開ファイルは変更しないでください。');
      }
    });
    const keyColumn = settings.head.indexOf('項目');
    const valueColumn = settings.head.indexOf('内容');
    if (PUBLIC_SETTING_KEYS.some(key => settings.rows.filter(row => String(row[keyColumn]).trim() === key).length !== 1)) {
      throw userFacingError_('公開用の店舗設定を確認できません。公開ファイルは変更しないでください。');
    }
    const result = { ok: true, publicationReady: true,
      categories: readMenuSheet_(ss, menus) || [], coupons: readCouponSheet_(ss, coupons) || [],
      styles: readStyleSheet_(ss, styles) || [],
      settings: publicSettings_(readSettings_(ss, { rows: settings.rows
        .filter(row => PUBLIC_SETTING_KEYS.includes(String(row[keyColumn]).trim()))
        .map(row => [row[keyColumn], row[valueColumn]]) })) };
    if (timing) timing.catalogMs = Date.now() - started;
    return result;
  }
  const result = {
    ok: true,
    categories: readMenuSheet_(ss) || [],
    coupons: readCouponSheet_(ss) || []
  };
  if (!request || request.booking !== true) {
    result.styles = readStyleSheet_(ss);
    result.reviews = readReviewSheet_(ss);
  }
  result.closedDates = readClosedSheet_(ss);
  result.settings = publicSettings_(readSettings_(ss));
  if (request && request.booking === true && request.initialAvailability === true) {
    const sheet = ss.getSheetByName(SHEET_NAME);
    if (!sheet) throw userFacingError_('予約台帳を確認できませんでした。');
    result.booked = doAvailability_(sheet).booked;
  }
  if (timing) timing.catalogMs = Date.now() - started;
  return result;
}

function readPublicationSnapshot_(ss, name, headers) {
  const sheet = ss.getSheetByName(name);
  const snapshot = readSheetSnapshot_(sheet, []);
  if (!sheet || headers.some(header => !snapshot.head.includes(header))
      || snapshot.head.some((header, index) => header && snapshot.head.indexOf(header) !== index)) {
    throw userFacingError_('公開内容のシートを確認できません。公開ファイルは変更しないでください。');
  }
  return snapshot;
}

/* 「休業日」シートに書いた日付を、予約できない日としてサイトに渡します。
   出張や臨時休業はここに1行足すだけで塞げます。 */
/* 休業日シート。時間の指定が無ければ終日、あればその帯だけ止めます。
   サイト側は文字列（終日）とオブジェクト（時間帯）の両方を受け取れます。 */
function readClosedSheet_(ss) {
  const sheet = ss.getSheetByName(CLOSED_SHEET);
  const snapshot = readSheetSnapshot_(sheet, CLOSED_HEADERS);
  if (!snapshot.rows.length) return [];

  /* 休業日シートも、列は見出しの名前で探します。
     店の人が「メモ」を前に足しても、日付を読み違えないためです。 */
  const head = snapshot.head;
  const at = h => { const i = head.indexOf(h); return i >= 0 ? i : CLOSED_HEADERS.indexOf(h); };
  return snapshot.rows
    .map(function (r) {
      const date = normalizeDate_(r[at('休業日')]);
      if (!date) return null;
      const start = normalizeTime_(r[at('開始')]);
      const end = normalizeTime_(r[at('終了')]);
      const startMin = timeToMin_(start);
      const endMin = timeToMin_(end);
      if (startMin == null || endMin == null || endMin <= startMin) return date;   // 終日
      return { date: date, start: start, end: end };
    })
    .filter(Boolean);
}

/* その日時が「受けない」帯にかかるか。
   サイト側で止めていても、直接送られてくる場合があるのでここでも見ます。 */
function hitsClosed_(sheet, dateKey, time, minutes) {
  let closed;
  try {
    const ss = sheet.getParent();
    if (!ss) throw userFacingError_('休業日を読み取るためのシートがありません。');
    closed = readClosedSheet_(ss);
  } catch (error) {
    throw userFacingError_('休業日の設定を確認できません。時間をおいてお試しいただくか、店舗へお電話ください。');
  }
  const start = toMin_(time);
  const end = start + (Number(minutes) || 30);
  return closed.some(function (c) {
    if (typeof c === 'string') return c === dateKey;      // 終日休み
    if (c.date !== dateKey) return false;
    return start < toMin_(c.end) && toMin_(c.start) < end;
  });
}

function readMenuSheet_(ss, suppliedSnapshot) {
  const snapshot = suppliedSnapshot || readSheetSnapshot_(ss.getSheetByName(MENU_SHEET), MENU_HEADERS);
  if (!snapshot.rows.length) return null;

  const head = snapshot.head;
  const rows = snapshot.rows;
  const col = n => { const i = head.indexOf(n); return i >= 0 ? i : MENU_HEADERS.indexOf(n); };
  const groups = [];

  rows.forEach((r, i) => {
    const name = String(r[col('メニュー名')] || '').trim();
    if (!name) return;
    if (!isShown_(r[col('表示')])) return;
    const minutes = parseBookableMinutes_(r[col('所要(分)')]);
    if (minutes === null) return;

    const catName = String(r[col('区分')] || 'メニュー').trim();
    let group = groups.find(g => g.name === catName);
    if (!group) {
      group = { id: 'cat' + groups.length, name: catName, items: [] };
      groups.push(group);
    }
    const p = parsePrice_(r[col('価格')]);
    group.items.push({
      id: 'sm' + i,
      name: name,
      price: p.value,
      priceFrom: p.from,
      minutes: minutes,
      note: String(r[col('説明')] || ''),
      image: String(r[col('画像')] || '').trim()
    });
  });

  return groups.length ? groups : null;
}

function readCouponSheet_(ss, suppliedSnapshot) {
  const snapshot = suppliedSnapshot || readSheetSnapshot_(ss.getSheetByName(COUPON_SHEET), COUPON_HEADERS);
  if (!snapshot.rows.length) return null;

  const head = snapshot.head;
  const rows = snapshot.rows;
  const col = n => { const i = head.indexOf(n); return i >= 0 ? i : COUPON_HEADERS.indexOf(n); };
  const out = [];

  rows.forEach((r, i) => {
    const title = String(r[col('メニュー名')] || '').trim();
    if (!title) return;
    if (!isShown_(r[col('表示')])) return;
    const minutes = parseBookableMinutes_(r[col('所要(分)')]);
    if (minutes === null) return;

    const list = Number(r[col('通常価格')]) || null;
    const p = parsePrice_(r[col('価格')]);
    out.push({
      id: 'sc' + i,
      badge: String(r[col('対象')] || '全員').trim(),
      title: title,
      /* タグはメニューページの絞り込みに使います。シートに列が無い店では
         空になり、絞り込みの箱ごと出ません。14件を全部縦に送らせることに
         なるので、入れ替えのときに掲載の分類を書き込みます。 */
      tags: String(r[col('タグ')] || '').split(/[,、・\s]+/).filter(Boolean),
      detail: String(r[col('説明')] || ''),
      price: p.value,
      priceFrom: p.from,
      listPrice: list,
      minutes: minutes,
      terms: String(r[col('条件')] || ''),
      image: String(r[col('画像')] || '').trim()
    });
  });

  return out.length ? out : null;
}

/* 「スタイル」シート。ヘアカタログと店内写真をここで差し替えます。
   分類はギャラリーの絞り込みタブになります（ショート／カラー／店内 など）。 */
function readStyleSheet_(ss, suppliedSnapshot) {
  const sheet = suppliedSnapshot ? null : ss.getSheetByName(STYLE_SHEET);
  if (suppliedSnapshot ? !suppliedSnapshot.rows.length : !sheet || sheet.getLastRow() < 2) return null;

  const head = suppliedSnapshot ? suppliedSnapshot.head : sheetHeader_(sheet, STYLE_HEADERS);
  const rows = suppliedSnapshot ? suppliedSnapshot.rows : sheet.getRange(2, 1, sheet.getLastRow() - 1, head.length).getValues();
  const col = n => { const i = head.indexOf(n); return i >= 0 ? i : STYLE_HEADERS.indexOf(n); };
  const out = [];

  rows.forEach((r, i) => {
    const title = String(r[col('タイトル')] || '').trim();
    if (!title) return;
    if (!isShown_(r[col('表示')])) return;
    out.push({
      id: 'ss' + i,
      title: title,
      length: String(r[col('分類')] || 'スタイル').trim(),
      staffId: null,
      tags: String(r[col('タグ')] || '').split(/[,、・\s]+/).filter(Boolean),
      detail: String(r[col('説明')] || ''),
      image: String(r[col('画像')] || '').trim(),
      // 写真がまだ無い枠は、意匠の色みを少しずつ変えて並べる
      hue: (i * 37) % 360
    });
  });

  return out.length ? out : null;
}

/* 「口コミ」シート。
   状態が「掲載中」の行だけをサイトに出します。
   投稿された直後は「未承認」なので、店舗が確認するまで公開されません。 */
function readReviewSheet_(ss) {
  const sheet = ss.getSheetByName(REVIEW_SHEET);
  if (!sheet || sheet.getLastRow() < 2) return null;

  const head = sheetHeader_(sheet, REVIEW_HEADERS);
  const rows = sheet.getRange(2, 1, sheet.getLastRow() - 1, head.length).getValues();
  const col = n => { const i = head.indexOf(n); return i >= 0 ? i : REVIEW_HEADERS.indexOf(n); };
  const out = [];

  rows.forEach((r, i) => {
    if (String(r[col('状態')] || '').trim() !== '掲載中') return;
    const body = String(r[col('本文')] || '').trim();
    if (!body) return;
    out.push({
      id: 'rv' + i,
      score: Number(r[col('評価')]) || 5,
      nickname: String(r[col('ニックネーム')] || 'お客様'),
      age: String(r[col('年代')] || ''),
      gender: String(r[col('性別')] || ''),
      date: normalizeDate_(r[col('投稿日')]) || '',
      title: String(r[col('タイトル')] || ''),
      body: body,
      staffId: null,
      staffName: String(r[col('担当')] || ''),
      menu: String(r[col('メニュー')] || '')
    });
  });

  // 新しいものから
  out.sort(function (a, b) { return String(b.date).localeCompare(String(a.date)); });
  return out.length ? out : null;
}

/* 口コミの受付。
   予約番号と電話番号が一致した予約にだけ書けます。
   実際にご来店いただいた方の声だけを載せるためで、
   架空の口コミの掲載は景品表示法（ステルスマーケティング規制）に触れます。 */
function doReview_(sheet, d) {
  const body = String(d.body || '').trim();
  if (!body) return { ok: false, error: 'ご感想をご入力ください。' };
  if (body.length > LIMITS.review) return { ok: false, error: `ご感想が長すぎます（${LIMITS.review}文字まで）。` };

  const row = findRowByCode_(sheet, d.code);
  if (row === -1) return { ok: false, error: 'ご予約が確認できませんでした。' };

  const col = colIndex_(sheet);
  const r = readRow_(sheet, row);

  if (!digits_(d.tel) || digits_(r[col('電話番号')]) !== digits_(d.tel)) {
    return { ok: false, error: 'ご予約が確認できませんでした。' };
  }
  if (isCancelled_(r[col('状態')])) {
    return { ok: false, error: 'キャンセルされたご予約には投稿いただけません。' };
  }

  // 来店前の予約（または来店日時が読めない予約）には書けない
  const visit = parseDateTime_(normalizeDate_(r[col('来店日')]), normalizeTime_(r[col('開始')]));
  if (!visit || !Number.isFinite(visit.getTime()) || visit.getTime() > Date.now()) {
    return { ok: false, error: 'ご来店後にご投稿いただけます。' };
  }

  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const rv = ss.getSheetByName(REVIEW_SHEET) || ss.insertSheet(REVIEW_SHEET);
  if (rv.getLastRow() === 0) {
    rv.appendRow(REVIEW_HEADERS);
    rv.getRange(1, 1, 1, REVIEW_HEADERS.length).setFontWeight('bold').setBackground('#f3efea');
    rv.setFrozenRows(1);
  }
  // 同じ予約からの二重投稿を防ぐ
  if (rv.getLastRow() > 1) {
    const rvHead = sheetHeader_(rv, REVIEW_HEADERS);
    const codeCol = (rvHead.indexOf('予約番号') >= 0 ? rvHead.indexOf('予約番号') : REVIEW_HEADERS.indexOf('予約番号')) + 1;
    const codes = rv.getRange(2, codeCol, rv.getLastRow() - 1, 1).getValues();
    if (codes.some(function (x) { return codeKey_(x[0]) && codeKey_(x[0]) === codeKey_(d.code); })) {
      return { ok: false, error: 'このご予約にはすでにご感想をいただいています。ありがとうございます。' };
    }
  }

  const score = Math.min(5, Math.max(1, Number(d.score) || 5));
  const safeOneLine = (value, limit) => String(value == null ? '' : value).replace(/[\r\n]+/g, ' ').trim().slice(0, limit);
  const safeNickname = safeOneLine(d.nickname || 'お客様', 30) || 'お客様';
  const safeTitle = safeOneLine(d.title || '', 60);
  // 口コミもお客様が書く文字なので、台帳と同じく数式として動かないようにします
  const rvHead2 = sheetHeader_(rv, REVIEW_HEADERS);
  const rvValues = {
    '投稿日': Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy-MM-dd'),
    '予約番号': cell_(d.code, 20),
    'ニックネーム': cell_(safeNickname, 30),
    '年代': cell_(d.age, 10),
    '性別': cell_(d.gender, 10),
    '評価': score,
    'タイトル': cell_(safeTitle, 60),
    '本文': cell_(body, LIMITS.review),
    '担当': cell_(r[col('担当')], LIMITS.name),
    'メニュー': cell_(r[col('メニュー')], LIMITS.menu),
    '状態': '未承認'
  };
  rv.appendRow(rvHead2.map(function (h) {
    return Object.prototype.hasOwnProperty.call(rvValues, h) ? rvValues[h] : '';
  }));

  notify_(
    '【口コミが届きました】' + safeNickname,
    [
      '評価：' + score,
      'タイトル：' + safeTitle,
      '',
      body,
      '',
      '※「未承認」の状態です。管理ページの口コミタブで「掲載中」にすると公開されます。'
    ].join('\n')
  );

  return { ok: true };
}

/* 価格セルの読み取り。
   数値のほか「4000〜」「¥4,000〜」のような書き方も受け取ります。
   「〜」を付けると、サイトでも「¥4,000〜」と出ます。
   空欄・0 は「カウンセリングでお見積り」として扱われます。 */
/* 価格。「¥4,000〜」「4000円」「４０００」のどれで書かれても読みます。 */
function parsePrice_(v) {
  const s = halfWidth_(v).trim();
  const from = /[〜~]/.test(String(v == null ? '' : v));
  const n = Number(s.replace(/[^0-9.]/g, ''));
  return { value: isNaN(n) ? 0 : n, from: from };
}

/** 「表示」列の判定。空欄は表示扱い。×・✕・x・非表示・FALSE は非表示 */
function isShown_(v) {
  const s = halfWidth_(v).trim().toLowerCase();
  if (s === '') return true;
  return !['×', '✕', '✖', '✗', 'x', '非表示', '非公開', '休止', '停止', 'false', 'no', 'off', '0'].includes(s);
}

/* ============================================================
   予約の照会（予約番号 + 電話番号）
   ログイン機能の代わりです。両方が一致した場合だけ返します。
   ============================================================ */
function doLookup_(sheet, d) {
  if (!codeKey_(d.code) || !digits_(d.tel)) return { ok: false, error: 'ご予約が見つかりませんでした。' };
  sheet = sheet || SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_NAME);
  if (!sheet) throw userFacingError_('予約台帳を確認できません。');
  if (!sheet.getLastRow()) return { ok: false, error: 'ご予約が見つかりませんでした。' };
  const headers = sheetHeader_(sheet, []);
  if (!validBookingHeaders_(headers, { requireCode: true }) || !headers.includes('電話番号')) {
    throw userFacingError_(BOOKING_HEADERS_ERROR);
  }
  const row = findRowByCode_(sheet, d.code, null, headers);
  if (row === -1) return { ok: false, error: 'ご予約が見つかりませんでした。' };

  const r = readRow_(sheet, row, headers);
  const currentHeaders = sheetHeader_(sheet, []);
  if (headers.length !== currentHeaders.length || headers.some((header, index) => header !== currentHeaders[index])) {
    throw userFacingError_('予約台帳が更新されました。時間をおいて、もう一度ご予約を確認してください。');
  }
  const col = name => headers.indexOf(name);

  if (codeKey_(r[col('予約番号')]) !== codeKey_(d.code) || digits_(r[col('電話番号')]) !== digits_(d.tel)) {
    return { ok: false, error: 'ご予約が見つかりませんでした。' };
  }

  return {
    ok: true,
    reservation: {
      code: String(r[col('予約番号')]),
      date: normalizeDate_(r[col('来店日')]),
      time: normalizeTime_(r[col('開始')]),
      endTime: normalizeTime_(r[col('終了')]),
      totalMinutes: parseMinutes_(r[col('所要(分)')], 30),
      menuText: String(r[col('メニュー')] || ''),
      staffName: String(r[col('担当')] || ''),
      totalPrice: Number(r[col('合計金額')]) || 0,
      name: String(r[col('お名前')] || ''),
      /* 書き方のゆれは、ここで一つに揃えてから画面に渡します */
      status: isCancelled_(r[col('状態')]) ? 'キャンセル' : String(r[col('状態')] || '')
    }
  };
}

/** 数字だけを取り出して比較する（ハイフン・全角・先頭の ' を無視） */
/* 全角の英数字・記号を半角に直します。
   日本語入力のままメールアドレスを打つと「＠」になり、そのままでは届きません。 */
function halfWidth_(v) {
  return String(v == null ? '' : v)
    .replace(/[！-～]/g, s => String.fromCharCode(s.charCodeAt(0) - 0xFEE0))
    .replace(/　/g, ' ');
}

/* 台帳に残す電話番号。半角に直し、ハイフンは読みやすさのため残します。 */
function telText_(v) {
  return halfWidth_(v).replace(/[‐‑‒–—―ー−ｰ]/g, '-').replace(/[^0-9\-+()]/g, '').trim();
}

/* 半角カナを全角に直します。「ｷｬﾝｾﾙ」と手で書かれても読めるように。 */
const KANA_HALF_GAS = 'ｦｧｨｩｪｫｬｭｮｯｰｱｲｳｴｵｶｷｸｹｺｻｼｽｾｿﾀﾁﾂﾃﾄﾅﾆﾇﾈﾉﾊﾋﾌﾍﾎﾏﾐﾑﾒﾓﾔﾕﾖﾗﾘﾙﾚﾛﾜﾝ';
const KANA_FULL_GAS = 'ヲァィゥェォャュョッーアイウエオカキクケコサシスセソタチツテトナニヌネノハヒフヘホマミムメモヤユヨラリルレロワン';

function kanaFull_(v) {
  const t = String(v == null ? '' : v);
  let out = '';
  for (let i = 0; i < t.length; i++) {
    const j = KANA_HALF_GAS.indexOf(t.charAt(i));
    out += j >= 0 ? KANA_FULL_GAS.charAt(j) : t.charAt(i);
  }
  return out;
}

/* その予約はキャンセルされているか。

   台帳の「状態」は、店の人が手で書き換えることもあります。
   「キャンセル」「キャンセル済」「取消」――どれもふつうの書き方です。
   決め打ちで一致だけを見ていると、書き方が少し違うだけで
   「まだ生きている予約」として扱われ、その時間が空きに戻りません。
   お客様には、なぜか取れない時間として見えます。 */
const CANCELLED_WORDS = ['キャンセル', 'キャンセル済', 'キャンセル済み', '取消', '取り消し', '取消済', '中止'];

function isCancelled_(v) {
  const t = kanaFull_(halfWidth_(v)).replace(/\s|　/g, '');
  return t !== '' && CANCELLED_WORDS.indexOf(t) >= 0;
}

function digits_(v) {
  return String(v == null ? '' : v)
    .replace(/^'/, '')
    .replace(/[０-９]/g, s => String.fromCharCode(s.charCodeAt(0) - 0xFEE0))
    .replace(/\D/g, '');
}

/* ============================================================
   キャンセルの反映
   ============================================================ */
/* ============================================================
   日時の変更

   予約番号はそのままに、来店日時だけ書き換えます。
   キャンセルして取り直すのと違い、そのあいだに枠を他のお客様に
   取られる心配がありません。
   ============================================================ */
function doAdminChange_(sheet, d) {
  requireAdmin_(d);
  const head = headerRow_(sheet);
  const row = findRowByCode_(sheet, d.code, null, head);
  if (row === -1) return { ok: false, error: '該当する予約が見つかりません。最新の予定を読み込んでください。' };
  const col = colIndex_(sheet, head);
  const before = readBookingTargetRow_(sheet, row, d.code, head);
  const oldDate = normalizeDate_(before[col('来店日')]);
  const oldTime = normalizeTime_(before[col('開始')]);
  if (!d.fromDate || !d.fromTime) {
    return { ok: false, error: '変更前の日時が必要です。最新の予定を読み込んでください。' };
  }
  if (normalizeDate_(d.fromDate) !== oldDate || normalizeTime_(d.fromTime) !== oldTime) {
    return { ok: false, stale: true, error: '別の画面で予約日時が変わりました。最新の予定を確認してください。' };
  }
  if (isCancelled_(before[col('状態')])) return { ok: false, error: 'キャンセル済みのご予約は変更できません。' };
  const now = new Date();
  const today = todayKey_(now);
  if (dayNo_(oldDate) < dayNo_(today)) {
    return { ok: false, error: '過ぎたご予約の日時は変更できません。' };
  }
  if (normalizeDate_(d.date) === oldDate && normalizeTime_(d.time) === oldTime) {
    return { ok: false, error: '変更前と同じ日時です。' };
  }
  if (normalizeDate_(d.date) === today && timeToMin_(normalizeTime_(d.time)) < nowMinJst_(now)) {
    return { ok: false, error: 'すでに過ぎた時刻には変更できません。' };
  }
  const changed = doChange_(sheet, d);
  if (!changed.ok) return changed;
  let reservation;
  try {
    const savedHead = headerRow_(sheet);
    const savedRow = findRowByCode_(sheet, d.code, null, savedHead);
    const saved = readBookingTargetRow_(sheet, savedRow, d.code, savedHead);
    reservation = applyBookingEmailSummary_([adminReservation_(saved, colIndex_(sheet, savedHead))],
      bookingEmailSummary_(sheet, [saved], savedHead))[0];
  } catch (error) {
    throw Object.assign(userFacingError_('日時変更後の予約内容を確認できません。変更を繰り返さず、最新の予定を確認してください。'), { unknown: true });
  }
  return { ok: true, reservation: reservation, notificationsQueued: changed.notificationsQueued === true,
    calendarWarning: changed.calendarWarning };
}

function doChange_(sheet, d) {
  const head = headerRow_(sheet);
  const row = findRowByCode_(sheet, d.code, null, head);
  if (row === -1) return { ok: false, invalid: true, error: BOOKING_IDENTITY_ERROR };

  const col = colIndex_(sheet, head);
  const before = readBookingTargetRow_(sheet, row, d.code, head);
  const admin = isAdmin_(d);

  /* キャンセルと同じで、日時の変更も本人確認を省略できません。
     以前は「電話番号が送られてきたときだけ」見ていたため、
     番号を空にして送れば他人の予約を動かせる状態でした。
     店（管理ページ）からの変更はパスワードで通します。 */
  if (!admin
      && (!digits_(d.tel) || digits_(before[col('電話番号')]) !== digits_(d.tel))) {
    return { ok: false, invalid: true, error: BOOKING_IDENTITY_ERROR };
  }
  if (isCancelled_(before[col('状態')])) {
    return { ok: false, cancelled: true, error: 'キャンセル済みのご予約は変更できません。' };
  }
  if (!admin && !validDateKey_(normalizeDate_(before[col('来店日')]))) {
    return { ok: false, invalid: true, error: UNKNOWN_VISIT_DATE_ERROR };
  }
  const settings = readBookingSettings_(sheet);
  /* 変更前の来店日で判定する（間近の予約を遠い日へ逃がすのも受付期限の対象）。
     キャンセルと同じで、これはお客様の締め切りです。
     「今日の2時を4時にしてほしい」という電話に、店が応えられなくなります。 */
  if (!admin && !withinDeadline_(before[col('来店日')], settings)) {
    return { ok: false, deadline: true, error: deadlineMessage_(settings) };
  }

  const newDate = normalizeDate_(d.date);
  const newTime = normalizeTime_(d.time);
  if (!validDateKey_(newDate) || !newTime) return { ok: false, invalid: true, error: '日時が正しくありません。' };

  // 同じ担当の同じ時間に別の予約が入っていないか確認する。
  // 画面側でも確認していますが、送信までのあいだに埋まることがあります。
  const staffId = String(before[col('担当ID')] || '');
  const minutes = Number(before[col('所要(分)')]);
  /* 変更先も、新規予約と同じ条件で確かめます。
     ここを見ていないと「予約は今日以降しか取れないのに、
     変更なら過去や営業時間外に動かせる」という抜け道になります。 */
  const now = new Date();
  const ahead = dayNo_(newDate) - dayNo_(todayKey_(now));
  if (ahead < 0) return { ok: false, invalid: true, error: 'すでに過ぎた日付には変更できません。' };
  if (ahead > BOOKABLE_DAYS) {
    return { ok: false, invalid: true, error: `ご予約は${BOOKABLE_DAYS}日先まで承っております。` };
  }
  const startMin = timeToMin_(newTime);
  if (startMin == null) return { ok: false, invalid: true, error: '開始時刻が正しくありません。' };
  const untilMin = ahead * 1440 + startMin - nowMinJst_(now);
  if (!admin && untilMin < MIN_LEAD_HOURS * 60 - LEAD_GRACE_MINUTES) {
    return { ok: false, invalid: true, error: `当日のご予約は${MIN_LEAD_HOURS}時間前までとなっております。お手数ですが店舗までお電話ください。` };
  }
  if (!Number.isInteger(minutes) || minutes < MIN_MINUTES || minutes > MAX_MINUTES) {
    return { ok: false, invalid: true, error: '所要時間が正しくありません。' };
  }
  const hrs = openHours_(sheet, settings);
  if (startMin < hrs.open || startMin > hrs.last || startMin + minutes > hrs.close) {
    return { ok: false, scheduleChanged: true, error: '営業時間外のご予約は承れません。' };
  }
  if (isClosedWeekday_(sheet, newDate, settings)) {
    return { ok: false, scheduleChanged: true, error: 'その日は定休日のため、ご予約を承れません。' };
  }

  if (hitsClosed_(sheet, newDate, newTime, minutes)) {
    return { ok: false, closed: true, error: 'ご希望の時間は、店舗の都合により受付を止めております。別の日時をお選びください。' };
  }
  if (isTaken_(sheet, newDate, newTime, minutes, staffId, d.code)) {
    return { ok: false, taken: true, error: 'ご希望の時間は、ちょうど他のお客様のご予約が入りました。' };
  }

  const oldDate = normalizeDate_(before[col('来店日')]);
  const oldTime = normalizeTime_(before[col('開始')]);
  const previousEventId = String(before[col('カレンダーID')] || '');
  const hasPrevious = d.fromDate !== undefined || d.fromTime !== undefined;
  if (hasPrevious && (!d.fromDate || !d.fromTime)) {
    return { ok: false, invalid: true, error: '変更前の日時が必要です。予約確認画面を開き直してください。' };
  }
  if (newDate === oldDate && newTime === oldTime) {
    return { ok: true, unchanged: true,
      calendarWarning: !!CALENDAR_ID || !!previousEventId };
  }
  if (hasPrevious
      && (normalizeDate_(d.fromDate) !== oldDate || normalizeTime_(d.fromTime) !== oldTime)) {
    return { ok: false, stale: true, error: '別の画面で予約日時が変わりました。予約確認画面を開き直して最新の予定を確認してください。' };
  }
  const name = String(before[col('お名前')] || '');
  const email = String(before[col('メール')] || '');
  const menuText = String(before[col('メニュー')] || '');

  const next = before.slice();
  next[col('来店日')] = newDate;
  next[col('開始')] = newTime;
  next[col('終了')] = addMinutes_(newTime, minutes);
  readBookingTargetRow_(sheet, row, d.code, head, before);
  const queued = stageBookingEmails_(sheet, next, head, '日時変更', function () {
    return sendChangeEmails_(d.code, name, email, menuText, oldDate, oldTime, newDate, newTime, !!previousEventId, settings);
  });
  writeBookingWindow_(sheet, row, d.code, [newDate, newTime, addMinutes_(newTime, minutes)], head, before);
  if (queued) return { ok: true, notificationsQueued: true, calendarWarning: !!previousEventId };

  /* カレンダーの予定も入れ直す。
     addToCalendar_ の引数は（予約の中身, お客様, メニュー文）の3つ。
     新規予約と同じ形に組み直して渡します。以前はここだけ引数が1つずれていて、
     変更後の予定が「お客様様・30分・金額NaN円」になる形でした。 */
  const calendarColumn = col('カレンダーID') + 1;
  let canSyncCalendar = true;
  let calendarWarning = !CALENDAR_ID && !!previousEventId;
  if (CALENDAR_ID && previousEventId) {
    if (!removeFromCalendar_(previousEventId)) {
      canSyncCalendar = false;
      calendarWarning = true;
      console.warn('日時変更は保存済みですが、古いカレンダーの予定を削除できませんでした。');
    } else {
      try {
        sheet.getRange(row, calendarColumn).setValue('');
      } catch (error) {
        canSyncCalendar = false;
        calendarWarning = true;
        console.warn('日時変更は保存済みですが、カレンダーの管理情報を更新できませんでした。');
      }
    }
  }
  if (CALENDAR_ID && canSyncCalendar) {
    const eventId = addToCalendar_(
      {
        date: newDate, time: newTime, code: d.code,
        totalMinutes: minutes,
        staffName: String(before[col('担当')] || ''),
        totalPrice: Number(before[col('合計金額')] || 0)
      },
      {
        name: name,
        tel: String(before[col('電話番号')] || ''),
        email: email,
        visit: String(before[col('来店回数')] || ''),
        request: String(before[col('ご要望')] || '')
      },
      menuText, settings);
    if (eventId) {
      try {
        sheet.getRange(row, calendarColumn).setValue(eventId);
      } catch (error) {
        removeFromCalendar_(eventId);
        calendarWarning = true;
        console.warn('日時変更は保存済みですが、新しいカレンダーの管理情報を保存できませんでした。');
      }
    } else calendarWarning = true;
  }

  const mail = sendChangeEmails_(d.code, name, email, menuText, oldDate, oldTime, newDate, newTime, calendarWarning, settings);
  recordMailStatus_(sheet, row, '日時変更', mail.shop, mail.customer);
  return { ok: true, calendarWarning: calendarWarning };
}

/* メールから予約確認ページを開くリンク。
   メールアプリの中の画面は、予約したブラウザの控えを読めません。リンクに予約番号を
   付けておくと、ページが番号の欄を埋め、お客様は電話番号だけ入れれば確認できます。
   電話番号は本人確認なので付けません。番号として読めないものは付けません。 */
function reservationPageUrl_(code) {
  const text = String(code == null ? '' : code).trim();
  const valid = /^(?=.*[A-Za-z0-9])[A-Za-z0-9-]{1,20}$/.test(text);
  return SITE_URL + 'mypage.html' + (valid ? '?code=' + encodeURIComponent(text) : '');
}

function sendChangeEmails_(code, name, email, menuText, oldDate, oldTime, newDate, newTime, calendarWarning, settings) {
  const customerMailStatus = mailCustomer_(email, `ご予約の日時を変更しました（${newDate} ${newTime}）`, [
    `${name} 様`,
    '',
    'ご予約の日時を変更いたしました。',
    '',
    `ご予約番号：${code}（変更ありません）`,
    `変更前　　：${oldDate} ${oldTime}〜`,
    `変更後　　：${newDate} ${newTime}〜`,
    `メニュー　：${menuText}`,
    '',
    'お気をつけてお越しくださいませ。',
    `ご予約の確認： ${reservationPageUrl_(code)}`,
    '',
    `${SALON_NAME}`,
    salonSignature_({ address: false }, settings)
  ].filter(Boolean).join('\n'));

  notifyLine_([
    '【日時変更】',
    `${oldDate} ${oldTime}〜 → ${newDate} ${newTime}〜`,
    `${name} 様`,
    menuText,
    calendarWarning ? 'カレンダー連携は未確認です。予約台帳を確認してください。' : ''
  ].filter(Boolean).join('\n'));

  const shopMailStatus = notify_(
    `【日時変更】${newDate} ${newTime} ${mailSubjectSafe_(name, 'お客様', LIMITS.name)}様`,
    [
      `予約番号：${code}`,
      `変更前　：${oldDate} ${oldTime}〜`,
      `変更後　：${newDate} ${newTime}〜`,
      `お名前　：${name} 様`,
      `メニュー：${menuText}`,
      calendarWarning ? 'カレンダー連携は未確認です。予約台帳を確認してください。' : ''
    ].filter(Boolean).join('\n'), settings
  );

  return { shop: shopMailStatus, customer: customerMailStatus };
}

const BOOKING_CHANGE_JOURNAL = 'BOOKING_CHANGE_RECOVERY';
const BOOKING_WINDOW_HEADERS = ['来店日', '開始', '終了'];
const BOOKING_CHANGE_RECOVERY_ERROR = '日時変更と元の日時への復旧を確認できません。予約を取り直さず、店舗・制作担当者へ連絡して台帳を確認してください。';

function bookingWindowValue_(value, formula) {
  if (formula) return { formula: formula };
  return value instanceof Date ? { dateMs: value.getTime() } : { value: value };
}

function bookingWindowUpdates_(sheet, row, values, headers) {
  const head = headers || headerRow_(sheet);
  const groups = [];
  BOOKING_WINDOW_HEADERS.map((name, index) => {
    if (head.indexOf(name) < 0 || head.indexOf(name) !== head.lastIndexOf(name)) {
      throw userFacingError_('予約日時の列を確認できません。');
    }
    return { column: head.indexOf(name) + 1, value: values[index] };
  }).sort((left, right) => left.column - right.column).forEach(entry => {
    const group = groups[groups.length - 1];
    if (group && entry.column === group.column + group.values.length) group.values.push(entry.value);
    else groups.push({ column: entry.column, values: [entry.value] });
  });
  return groups.map(group => ({
    range: sheet.getRange(row, group.column, 1, group.values.length), values: [group.values]
  }));
}

function verifyBookingWindow_(sheet, row, expected, code) {
  const head = headerRow_(sheet);
  const range = sheet.getRange(row, 1, 1, head.length);
  const values = range.getValues()[0];
  const formulas = range.getFormulas()[0];
  if (code && (!validBookingHeaders_(head, { requireCode: true })
      || codeKey_(values[head.indexOf('予約番号')]) !== codeKey_(code))) return false;
  return BOOKING_WINDOW_HEADERS.every((name, index) => {
    const current = bookingWindowValue_(values[head.indexOf(name)], formulas[head.indexOf(name)]);
    if (expected[index].formula || current.formula) return expected[index].formula === current.formula;
    const normalize = name === '来店日' ? normalizeDate_ : normalizeTime_;
    const original = Number.isFinite(expected[index].dateMs) ? new Date(expected[index].dateMs) : expected[index].value;
    const wanted = normalize(original);
    return wanted ? normalize(values[head.indexOf(name)]) === wanted
      : JSON.stringify(current) === JSON.stringify(expected[index]);
  });
}

function recoverBookingChange_(sheet) {
  const props = PropertiesService.getScriptProperties();
  const raw = props.getProperty(BOOKING_CHANGE_JOURNAL);
  if (!raw) return;
  try {
    const record = JSON.parse(raw);
    if (!record || typeof record.code !== 'string' || !Array.isArray(record.previous)
        || record.previous.length !== BOOKING_WINDOW_HEADERS.length) throw new Error();
    sheet = sheet || SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_NAME);
    if (!sheet) throw new Error();
    const col = colIndex_(sheet);
    if (readRows_(sheet).filter(values => codeKey_(values[col('予約番号')]) === codeKey_(record.code)).length !== 1) {
      throw new Error();
    }
    const row = findRowByCode_(sheet, record.code);
    if (row < 2) throw new Error();
    const values = record.previous.map(value => {
      if (value && typeof value.formula === 'string') return value.formula;
      if (value && Number.isFinite(value.dateMs)) return new Date(value.dateMs);
      if (!value || !Object.prototype.hasOwnProperty.call(value, 'value')) throw new Error();
      return typeof value.value === 'string' && value.value.startsWith('=') ? "'" + value.value : value.value;
    });
    const head = headerRow_(sheet);
    readBookingTargetRow_(sheet, row, record.code, head);
    bookingWindowUpdates_(sheet, row, values, head).forEach(update => {
      readBookingTargetRow_(sheet, row, record.code, head);
      update.range.setValues(update.values);
    });
    SpreadsheetApp.flush();
    if (!verifyBookingWindow_(sheet, row, record.previous, record.code)) throw new Error();
    props.deleteProperty(BOOKING_CHANGE_JOURNAL);
    if (props.getProperty(BOOKING_CHANGE_JOURNAL)) throw new Error();
  } catch (error) {
    throw Object.assign(userFacingError_(BOOKING_CHANGE_RECOVERY_ERROR), { unknown: true });
  }
}

function writeBookingWindow_(sheet, row, code, values, headers, expected) {
  const head = headers || headerRow_(sheet);
  const range = sheet.getRange(row, 1, 1, head.length);
  const before = readBookingTargetRow_(sheet, row, code, head, expected);
  const formulas = range.getFormulas()[0];
  readBookingTargetRow_(sheet, row, code, head, before);
  const previous = BOOKING_WINDOW_HEADERS.map(name =>
    bookingWindowValue_(before[head.indexOf(name)], formulas[head.indexOf(name)]));
  const updates = bookingWindowUpdates_(sheet, row, values, head);
  const props = PropertiesService.getScriptProperties();
  const journal = JSON.stringify({ code: code, previous: previous });
  props.setProperty(BOOKING_CHANGE_JOURNAL, journal);
  if (props.getProperty(BOOKING_CHANGE_JOURNAL) !== journal) {
    throw userFacingError_('変更前の日時を記録できません。元の日時は変更していません。');
  }
  try {
    readBookingTargetRow_(sheet, row, code, head, before);
    updates.forEach(update => {
      readBookingTargetRow_(sheet, row, code, head);
      update.range.setValues(update.values);
    });
    SpreadsheetApp.flush();
    if (!verifyBookingWindow_(sheet, row, values.map(value => bookingWindowValue_(value, '')), code)) throw new Error();
    props.deleteProperty(BOOKING_CHANGE_JOURNAL);
    if (props.getProperty(BOOKING_CHANGE_JOURNAL)) throw new Error();
  } catch (error) {
    recoverBookingChange_(sheet);
    try {
      const restoredRow = findRowByCode_(sheet, code);
      if (restoredRow < 2 || !verifyBookingWindow_(sheet, restoredRow, previous, code)) throw new Error();
    } catch (verificationError) {
      throw Object.assign(userFacingError_(BOOKING_CHANGE_RECOVERY_ERROR), { unknown: true });
    }
    throw Object.assign(userFacingError_('日時変更に失敗したため、元の日時に戻しました。入力内容を残して、時間をおいてお試しください。'),
      { restored: true });
  }
}

/* 変更・キャンセルの受付期限内か。
   画面側でも判定していますが、期限の直前にページを開いたまま
   しばらくしてから押されると、画面の判定はすり抜けます。 */
function withinDeadline_(dateKey, settings) {
  const d = normalizeDate_(dateKey);
  if (!validDateKey_(d)) return false;
  const rule = cancelDeadline_(settings);
  const parts = d.split('-');
  const limit = new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]));
  limit.setDate(limit.getDate() - rule.daysBefore);
  limit.setHours(rule.hour, 0, 0, 0);
  return Date.now() < limit.getTime();
}

/** 「前日18時」のような、受付期限の言い方（画面側 mypage.js の deadlineLabel と同じ形） */
function deadlineLabel_(settings) {
  const rule = cancelDeadline_(settings);
  return rule.daysBefore === 1
    ? '前日' + rule.hour + '時'
    : rule.daysBefore + '日前の' + rule.hour + '時';
}

function deadlineMessage_(settings) {
  const tel = salonTel_(settings);
  const when = deadlineLabel_(settings);
  return 'ネットでの変更・キャンセルは' + when + 'までとなっております。'
    + 'お手数ですが店舗までご連絡ください。'
    + (tel ? '（TEL ' + tel + '）' : '');
}

function occupiedDate_(row, col) {
  const value = row[col('来店日')];
  const date = value instanceof Date && isNaN(value.getTime()) ? '' : normalizeDate_(value);
  if (validDateKey_(date)) return date;
  if (!date && row.every(cell => cell == null || String(cell).trim() === '')) return '';
  throw Object.assign(userFacingError_(BOOKING_DATE_ERROR), { invalid: true });
}

function occupiedWindow_(row, col) {
  const time = normalizeTime_(row[col('開始')]);
  const start = timeToMin_(time);
  const storedEnd = timeToMin_(row[col('終了')]);
  const minutes = parseMinutes_(row[col('所要(分)')], 0);
  if (start == null || (minutes === 0 && (storedEnd == null || storedEnd <= start))) {
    return { time: '00:00', start: 0, end: PHONE_MINUTES_PER_DAY };
  }
  return { time: time, start: start, end: Math.max(storedEnd == null ? 0 : storedEnd, start + minutes) };
}

/* その枠が既に埋まっているか（自分自身の予約は除く） */
function isTaken_(sheet, dateKey, time, minutes, staffId, ownCode, reservationSnapshot) {
  const snapshot = reservationSnapshot || readSheetSnapshot_(sheet, HEADERS);
  if (!validBookingHeaders_(snapshot.head, { requireCode: !!codeKey_(ownCode) })) {
    throw userFacingError_(BOOKING_HEADERS_ERROR);
  }
  const col = name => {
    const index = snapshot.head.indexOf(name);
    return index >= 0 ? index : HEADERS.indexOf(name);
  };
  const rows = snapshot.rows;

  const start = toMin_(time);
  const end = start + minutes;
  const ownKey = codeKey_(ownCode);

  return rows.some(r => {
    if (ownKey && codeKey_(r[col('予約番号')]) === ownKey) return false;
    if (isCancelled_(r[col('状態')])) return false;
    if (occupiedDate_(r, col) !== dateKey) return false;
    /* 席の数で見ます。

       以前は「担当が違えば別の予約」として素通りさせていました。
       この店は席が1つなので、担当が誰であっても、時間が重なれば
       同時には受けられません。指名なし（担当IDが空）で入った電話予約と、
       サイトからの指名予約が、同じ時間に2件入る状態でした。
       席が増えたら SEATS を増やしてください。 */
    if (SEATS === 1) { /* 担当は問わない */ }
    else if (String(r[col('担当ID')] || '') !== String(staffId || '')) return false;
    const occupied = occupiedWindow_(r, col);
    return start < occupied.end && occupied.start < end;   // 重なっていれば埋まっている
  });
}

function toMin_(hhmm) {
  const m = String(hhmm || '').match(/^(\d{1,2}):(\d{2})/);
  return m ? Number(m[1]) * 60 + Number(m[2]) : 0;
}

function doCancel_(sheet, d) {
  const head = headerRow_(sheet);
  const row = findRowByCode_(sheet, d.code, null, head);
  if (row === -1) return { ok: false, invalid: true, error: BOOKING_IDENTITY_ERROR };

  const before = readBookingTargetRow_(sheet, row, d.code, head);
  const col = colIndex_(sheet, head);
  const calendarEventId = String(before[col('カレンダーID')] || '');
  const admin = isAdmin_(d);

  /* お客様からのキャンセルは、電話番号の一致を必ず確認します。
     以前は「送られてきたときだけ」見ていたため、
     予約番号を知っているだけの人がキャンセルできる状態でした。
     受け口は公開されているので、省略できる確認にしてはいけません。

     店（管理ページ）からのキャンセルは、パスワードで通します。
     電話で受けたキャンセルを反映するのに、
     お客様の番号を打ち直させる必要はありません。 */
  if (!admin
      && (!digits_(d.tel) || digits_(before[col('電話番号')]) !== digits_(d.tel))) {
    return { ok: false, invalid: true, error: BOOKING_IDENTITY_ERROR };
  }
  if (isCancelled_(before[col('状態')])) {
    // すでにキャンセル済み。二重に通知やメールを送らない。
    return { ok: true, alreadyCancelled: true, calendarWarning: !!calendarEventId };
  }
  const hasPrevious = d.fromDate !== undefined || d.fromTime !== undefined;
  if (hasPrevious && (!d.fromDate || !d.fromTime)) {
    return { ok: false, invalid: true, error: '確認した日時が必要です。最新の予約を確認してください。' };
  }
  if (hasPrevious && (normalizeDate_(d.fromDate) !== normalizeDate_(before[col('来店日')])
      || normalizeTime_(d.fromTime) !== normalizeTime_(before[col('開始')]))) {
    return { ok: false, stale: true, error: '別の画面で予約日時が変わりました。キャンセルせず、最新の予約を確認してください。' };
  }
  if (!admin && !validDateKey_(normalizeDate_(before[col('来店日')]))) {
    return { ok: false, error: UNKNOWN_VISIT_DATE_ERROR };
  }
  const settings = readBookingSettings_(sheet);
  /* 受付期限（前日18時）は、お客様の締め切りです。店には掛けません。

     当日の「今日は行けなくなりました」という電話が、いちばん多いキャンセルです。
     ここで店まで断っていると、その予約は台帳に残ったままになり、
     空いたはずの枠がネット予約からも埋まりません。
     店は電話で話を聞いたうえで押しているので、締め切りを見る意味がありません。 */
  if (!admin && !withinDeadline_(before[col('来店日')], settings)) {
    return { ok: false, deadline: true, error: deadlineMessage_(settings) };
  }

  /* 日時とお名前は台帳から読む。
     予約確認ページの照会からは予約番号と電話番号しか送られてこないため、
     送られてきた値を当てにするとメールが「undefined」になる。 */
  const email = String(before[col('メール')] || '');
  const name = String(before[col('お名前')] || '') || d.name || 'お客様';
  const date = normalizeDate_(before[col('来店日')]) || d.date || '';
  const time = normalizeTime_(before[col('開始')]) || d.time || '';

  const next = before.slice();
  next[col('状態')] = 'キャンセル';
  readBookingTargetRow_(sheet, row, d.code, head, before);
  const queued = stageBookingEmails_(sheet, next, head, 'キャンセル', function () {
    return sendCancelEmails_(d.code, name, email, date, time, !!calendarEventId, settings);
  });

  readBookingTargetRow_(sheet, row, d.code, head, before);
  try {
    const statusRange = sheet.getRange(row, col('状態') + 1);
    statusRange.setValue('キャンセル');
    SpreadsheetApp.flush();
    if (!isCancelled_(statusRange.getValues()[0][0])) throw new Error();
    readBookingTargetRow_(sheet, row, d.code, head, next);
  } catch (error) {
    throw Object.assign(userFacingError_('取消の保存結果を確認できません。予約確認ページで現在の状態を確認するか、店舗へお電話ください。'),
      { unknown: true });
  }
  if (queued) return { ok: true, notificationsQueued: true, calendarWarning: !!calendarEventId };
  try {
    sheet.getRange(row, 1, 1, headerRow_(sheet).length)
      .setFontLine('line-through')
      .setFontColor('#999999');
  } catch (error) {
    console.warn('キャンセルは記録済みですが、台帳の表示書式を変更できませんでした。');
  }

  let calendarWarning = !!calendarEventId || !!CALENDAR_ID;
  if (CALENDAR_ID && calendarEventId && removeFromCalendar_(calendarEventId)) {
    try {
      sheet.getRange(row, col('カレンダーID') + 1).setValue('');
      calendarWarning = false;
    } catch (error) {
      console.warn('キャンセルは記録済みですが、カレンダーの管理情報を消せませんでした。');
    }
  }

  const mail = sendCancelEmails_(d.code, name, email, date, time, calendarWarning, settings);
  recordMailStatus_(sheet, row, 'キャンセル', mail.shop, mail.customer);
  return { ok: true, calendarWarning: calendarWarning };
}

function sendCancelEmails_(code, name, email, date, time, calendarWarning, settings) {
  const customerMailStatus = mailCustomer_(email, `ご予約をキャンセルしました（${date} ${time}）`, [
    `${name} 様`,
    '',
    '下記のご予約をキャンセルいたしました。',
    '',
    `ご予約番号：${code}`,
    `ご来店日時：${date} ${time}〜`,
    '',
    'またのご利用をお待ちしております。',
    `ご予約はこちら： ${SITE_URL}`,
    '',
    `${SALON_NAME}`,
    salonSignature_({ address: false }, settings)
  ].filter(Boolean).join('\n'));

  notifyLine_([
    '【キャンセル】',
    `${date} ${time}〜`,
    `${name} 様`,
    '枠が空きました。',
    calendarWarning ? 'カレンダー連携は未確認です。予約台帳を確認してください。' : ''
  ].filter(Boolean).join('\n'));

  const shopMailStatus = notify_(
    `【キャンセル】${date} ${time} ${mailSubjectSafe_(name, 'お客様', LIMITS.name)}様`,
    [
      `予約番号：${code}`,
      `来店日時：${date} ${time}〜`,
      `お名前　：${name} 様`,
      '',
      'キャンセルにより枠が空きました。'
    ].concat(calendarWarning ? ['カレンダー連携は未確認です。予約台帳を確認してください。'] : []).join('\n'), settings
  );

  return { shop: shopMailStatus, customer: customerMailStatus };
}

/* ============================================================
   管理者ページ用
   ============================================================ */
function doAdminLogin_(d) {
  requireAdmin_(d);
  // 「この端末を記憶する」が選ばれたときだけ発行する
  return d.remember ? { ok: true, token: issueToken_() } : { ok: true };
}

/** 管理者ページに必要な情報をまとめて返す */
function doAdminData_(d) {
  requireAdmin_(d);
  const hasPhoneCatalog = Object.prototype.hasOwnProperty.call(d, 'phoneCatalogOnly');
  if (hasPhoneCatalog && (d.phoneCatalogOnly !== true
      || ['notificationsOnly', 'reservationsOnly', 'reservationCodes', 'editorTarget', 'startupOnly', 'briefPast', 'deferMenus', 'ifNoneMatch']
        .some(key => Object.prototype.hasOwnProperty.call(d, key)))) {
    return { ok: false, error: '電話予約のメニュー取得を確認できません。管理画面を読み込み直してください。' };
  }
  const hasReservationCodes = Object.prototype.hasOwnProperty.call(d, 'reservationCodes');
  if (hasReservationCodes && (d.reservationsOnly !== true || d.briefPast === true || d.notificationsOnly === true
      || !Array.isArray(d.reservationCodes) || !d.reservationCodes.length
      || d.reservationCodes.some(code => typeof code !== 'string' || !code.trim())
      || new Set(d.reservationCodes).size !== d.reservationCodes.length)) {
    return { ok: false, error: '取得する予約番号を確認できません。管理画面を読み込み直してください。' };
  }
  const conditionalRefresh = Object.prototype.hasOwnProperty.call(d, 'ifNoneMatch');
  if (conditionalRefresh && (d.reservationsOnly !== true || typeof d.ifNoneMatch !== 'string'
      || !/^(?:[a-f0-9]{64})?$/.test(d.ifNoneMatch)
      || ['notificationsOnly', 'startupOnly', 'deferMenus', 'editorTarget', 'reservationCodes']
        .some(key => Object.prototype.hasOwnProperty.call(d, key))
      || d.briefPast !== undefined && typeof d.briefPast !== 'boolean')) {
    return { ok: false, error: '予定の更新確認を読み取れません。管理画面を読み込み直してください。' };
  }
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const headersByTarget = { menus: MENU_HEADERS, coupons: COUPON_HEADERS, styles: STYLE_HEADERS,
    reviews: REVIEW_HEADERS, closed: CLOSED_HEADERS, settings: ['項目', '内容'] };
  if (hasPhoneCatalog) {
    const editors = {};
    for (const target of ['menus', 'coupons']) {
      const headers = headersByTarget[target];
      const name = SAVE_TARGETS[target];
      const snapshot = readSheetSnapshot_(ss.getSheetByName(name), headers, true);
      editors[target] = { ok: true, editorTarget: target,
        rows: readSheetRows_(ss, name, headers, snapshot), stamp: snapshot.stamp };
    }
    return { ok: true, phoneCatalog: true, editors: editors };
  }
  if (d.notificationsOnly === true) return readAdminNotifications_(ss);
  if (d.reservationsOnly === true) {
    const result = readAdminReservations_(ss, hasReservationCodes ? d.reservationCodes : undefined,
      conditionalRefresh ? { ifNoneMatch: d.ifNoneMatch, briefPast: d.briefPast === true } : undefined);
    if (!conditionalRefresh && d.briefPast === true && result.ok) result.reservations = briefPastReservations_(result.reservations);
    return result;
  }
  if (d.editorTarget !== undefined) {
    if (!['menus', 'coupons', 'styles', 'reviews'].includes(d.editorTarget)) return { ok: false, error: '編集対象を確認できません。' };
    const headers = headersByTarget[d.editorTarget];
    const name = SAVE_TARGETS[d.editorTarget];
    const snapshot = readSheetSnapshot_(ss.getSheetByName(name), headers, true);
    return { ok: true, editorTarget: d.editorTarget,
      rows: readSheetRows_(ss, name, headers, snapshot), stamp: snapshot.stamp };
  }
  /* 設定シートに足りない項目があれば、ここで足しておきます。

     管理ページは、画面に出ている項目をまとめて保存します。シートに無い項目が
     あるまま開かせると、店主が電話番号だけ直して保存したときに、住所も
     支払い方法も空欄として書き込まれ、サイトから消えます。
     読み込む前に足りない行を掲載中の内容で埋めておけば、それが起きません。
     足りているときは何も書きません（印も変わりません）。 */
  let sheet = ss.getSheetByName(SHEET_NAME);
  if (!sheet || sheet.getLastRow() === 0) throw userFacingError_('予約台帳を確認できません。');
  let settingSnapshot = readSheetSnapshot_(ss.getSheetByName(SETTING_SHEET), ['項目', '内容'], true);
  if (ensureSettingRows_(ss, settingSnapshot)) settingSnapshot = null;
  /* 台帳にも、こちらが知っている列が全部あるようにしておきます。
     「施術メモ」はあとから足した列で、先に作られた台帳にはありません。
     ここで足しておかないと、店が書いたメモの行き先がなくなります。 */
  let reservationSnapshot = sheet ? readSheetSnapshot_(sheet, []) : null;
  if (!reservationSnapshot || HEADERS.some(header => reservationSnapshot.head.indexOf(header) < 0)) {
    sheet = getSheet_();
    reservationSnapshot = readSheetSnapshot_(sheet, []);
    if (HEADERS.some(header => reservationSnapshot.head.indexOf(header) < 0)) throw userFacingError_(BOOKING_HEADERS_ERROR);
  }
  if (!validBookingHeaders_(reservationSnapshot.head, { requireCode: true })) throw userFacingError_(BOOKING_HEADERS_ERROR);
  const col = header => {
    const index = reservationSnapshot.head.indexOf(header);
    return index >= 0 ? index : HEADERS.indexOf(header);
  };
  const reservationRows = reservationSnapshot.rows;
  const reservations = reservationRows.map(row => adminReservation_(row, col))
    .sort((first, second) => (second.date + second.time).localeCompare(first.date + first.time));
  const pending = d.startupOnly === true
    ? d.deferMenus === true ? ['menus', 'coupons', 'styles', 'reviews'] : ['styles', 'reviews'] : [];
  const snapshots = {};
  const stamps = {};
  Object.keys(headersByTarget).forEach(target => {
    if (pending.includes(target)) return;
    const snapshot = target === 'settings' && settingSnapshot ? settingSnapshot
      : readSheetSnapshot_(ss.getSheetByName(SAVE_TARGETS[target]), headersByTarget[target], true);
    snapshots[target] = snapshot;
    stamps[target] = snapshot.stamp;
  });

  const result = {
    ok: true,
    capabilities: { phoneRequestIds: true, adminChange: true, phoneCatalog: true },
    reservations: applyBookingEmailSummary_(reservations, bookingEmailSummary_(sheet, reservationRows, reservationSnapshot.head)),
    closedDates: readSheetRows_(ss, CLOSED_SHEET, CLOSED_HEADERS, snapshots.closed),
    settings: readSettings_(ss, snapshots.settings),
    stamps: stamps
  };
  for (const target of ['menus', 'coupons', 'styles', 'reviews']) {
    if (!pending.includes(target)) result[target] = readSheetRows_(ss, SAVE_TARGETS[target], headersByTarget[target], snapshots[target]);
  }
  if (d.startupOnly === true) result.pendingEditors = pending;
  if (d.startupOnly === true && d.briefPast === true) result.reservations = briefPastReservations_(result.reservations);
  return result;
}

function briefPastReservations_(reservations, today = todayKey_()) {
  reservations.forEach(reservation => {
    if (!validDateKey_(reservation.date) || reservation.date >= today
        || (!reservation.note && !reservation.request)) return;
    delete reservation.note;
    delete reservation.request;
    reservation.detailsPending = true;
  });
  return reservations;
}

const ADMIN_RESERVATION_VERSION_FORMAT = 1;

function readAdminReservations_(ss, reservationCodes, refresh) {
  const sheet = ss.getSheetByName(SHEET_NAME);
  if (!sheet || sheet.getLastRow() === 0) return { ok: false, error: '予約台帳を確認できません。' };
  const snapshot = readSheetSnapshot_(sheet, []);
  const headers = snapshot.head;
  const required = ['予約番号', '来店日', '開始', '終了', 'お名前', '電話番号', '状態'];
  if (reservationCodes !== undefined) required.push(NOTE_HEADER, 'ご要望');
  if (required.some(header => !headers.includes(header))
      || headers.some((header, index) => header && headers.indexOf(header) !== index)) {
    return { ok: false, error: '予約台帳の見出しを確認できません。管理画面を読み込み直してください。' };
  }
  let reservationRows = snapshot.rows;
  if (reservationCodes !== undefined) {
    const requested = new Set(reservationCodes);
    const found = new Set();
    const codeColumn = headers.indexOf('予約番号');
    reservationRows = [];
    for (const row of snapshot.rows) {
      const code = String(row[codeColumn]);
      if (!requested.has(code)) continue;
      if (found.has(code)) {
        return { ok: false, error: '取得する予約番号が台帳で重複しています。管理画面を読み込み直してください。' };
      }
      found.add(code);
      reservationRows.push(row);
    }
    if (found.size !== requested.size) {
      return { ok: false, error: '取得する予約番号が台帳に見つかりません。管理画面を読み込み直してください。' };
    }
  }
  const closed = ss.getSheetByName(CLOSED_SHEET);
  const closedSnapshot = readSheetSnapshot_(closed, []);
  if (closed && closed.getLastRow() > 0) {
    const closedHeaders = closedSnapshot.head;
    if (CLOSED_HEADERS.some(header => !closedHeaders.includes(header))
        || closedHeaders.some((header, index) => header && closedHeaders.indexOf(header) !== index)) {
      return { ok: false, error: '休業日の見出しを確認できません。表示中の予定は更新していません。' };
    }
  }
  const summary = bookingEmailSummary_(sheet, reservationRows, headers);
  const evaluatedAt = refresh ? Date.now() : undefined;
  const briefDay = refresh && refresh.briefPast ? todayKey_(new Date(evaluatedAt)) : null;
  let refreshVersion;
  if (refresh) {
    const mailStates = summary ? applyBookingEmailSummary_(Object.keys(summary).map(code => ({ code })), summary, evaluatedAt) : null;
    const versionSource = JSON.stringify([ADMIN_RESERVATION_VERSION_FORMAT, headers, typedSheetRows_(reservationRows),
      closedSnapshot.head, typedSheetRows_(closedSnapshot.rows), mailStates, briefDay]);
    const bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, versionSource, Utilities.Charset.UTF_8);
    refreshVersion = bytes.map(byte => ((byte & 0xFF) + 0x100).toString(16).slice(1)).join('');
    if (refresh.ifNoneMatch === refreshVersion) return { ok: true, unchanged: true, refreshVersion };
  }
  const result = {
    ok: true,
    reservations: applyBookingEmailSummary_(reservationRows.map(row => adminReservation_(row, header => headers.indexOf(header)))
      .sort((first, second) => (second.date + second.time).localeCompare(first.date + first.time)), summary, evaluatedAt),
    closedDates: readSheetRows_(ss, CLOSED_SHEET, CLOSED_HEADERS, closedSnapshot)
  };
  if (briefDay) result.reservations = briefPastReservations_(result.reservations, briefDay);
  if (refresh) result.refreshVersion = refreshVersion;
  return result;
}

function readAdminNotifications_(ss) {
  const sheet = ss.getSheetByName(SHEET_NAME);
  if (!sheet || sheet.getLastRow() === 0) return { ok: false, error: '通知用の予約台帳を確認できません。' };
  const snapshot = readSheetSnapshot_(sheet, []);
  const headers = snapshot.head;
  const fields = { code: '予約番号', name: 'お名前', date: '来店日', time: '開始', endTime: '終了', status: '状態' };
  if (Object.values(fields).some(header => !headers.includes(header))
      || !validBookingHeaders_(headers, { requireCode: true })) {
    return { ok: false, error: '予約台帳の見出しを確認できません。管理画面を読み込み直してください。' };
  }
  const reservationRows = snapshot.rows;
  const summary = bookingEmailSummary_(sheet, reservationRows, headers);
  const reservations = reservationRows.map(row => {
    const result = {};
    Object.keys(fields).forEach(key => { result[key] = String(row[headers.indexOf(fields[key])] || ''); });
    result.date = normalizeDate_(row[headers.indexOf(fields.date)]);
    result.time = normalizeTime_(row[headers.indexOf(fields.time)]);
    result.endTime = normalizeTime_(row[headers.indexOf(fields.endTime)]);
    if (isCancelled_(result.status)) result.status = 'キャンセル';
    if (summary) {
      result.shopMailStatus = String(row[headers.indexOf('店舗メール状態')] || '');
      result.customerMailStatus = String(row[headers.indexOf('お客様メール状態')] || '');
    }
    return result;
  });
  return summary ? { ok: true, reservations: applyBookingEmailSummary_(reservations, summary), mailStatuses: true }
    : { ok: true, reservations: reservations };
}

function adminReservation_(row, col) {
  return {
      code: String(row[col('予約番号')]),
      date: normalizeDate_(row[col('来店日')]),
      time: normalizeTime_(row[col('開始')]),
      endTime: normalizeTime_(row[col('終了')]),
      menu: String(row[col('メニュー')] || ''),
      staffName: String(row[col('担当')] || ''),
      price: Number(row[col('合計金額')]) || 0,
      name: String(row[col('お名前')] || ''),
      tel: String(row[col('電話番号')] || '').replace(/^'/, ''),
      email: String(row[col('メール')] || ''),
      shopMailStatus: String(row[col('店舗メール状態')] || ''),
      customerMailStatus: String(row[col('お客様メール状態')] || ''),
      visit: String(row[col('来店回数')] || ''),
      /* 列が無かったころの予約は空で返ります。数字タブは、それを
         「記録なし」として別に数えます（直接開いた分に混ぜません）。 */
      source: String(row[col('予約の入口')] || ''),
      request: String(row[col('ご要望')] || ''),
      // 店が書いた施術メモ。管理ページにしか渡りません（doLookup_ には入れないこと）
      note: noteText_(row[col(NOTE_HEADER)]),
      /* 書き方のゆれは、ここで一つに揃えてから画面に渡します */
      status: isCancelled_(row[col('状態')]) ? 'キャンセル' : String(row[col('状態')] || '')
  };
}

/* シートの中身から短い印を作る。
   読み込んだときと保存するときで違っていれば、
   そのあいだに誰かが別の端末から保存したということ。 */
function sheetStamp_(ss, name) {
  return readSheetSnapshot_(ss.getSheetByName(name), [], true).stamp;
}

function typedSheetRows_(rows) {
  return rows.map(row => row.map(value => {
    if (value instanceof Date) return ['date', String(value.getTime())];
    if (value === undefined) return ['undefined'];
    if (typeof value === 'number' && !Number.isFinite(value)) return ['number', String(value)];
    return value;
  }));
}

function stampValues_(values) {
  const text = JSON.stringify(typedSheetRows_(values));
  const bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, text, Utilities.Charset.UTF_8);
  return bytes.map(function (b) { return ((b & 0xFF) + 0x100).toString(16).slice(1); }).join('').slice(0, 12);
}

const SAVE_TARGETS = {
  menus:    MENU_SHEET,
  coupons:  COUPON_SHEET,
  styles:   STYLE_SHEET,
  reviews:  REVIEW_SHEET,
  closed:   CLOSED_SHEET,
  settings: SETTING_SHEET
};

function allStamps_(ss) {
  const out = {};
  Object.keys(SAVE_TARGETS).forEach(function (k) { out[k] = sheetStamp_(ss, SAVE_TARGETS[k]); });
  return out;
}

function closedRowProblem_(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) {
    return { field: '休業日', message: '休業日の形式をご確認ください。' };
  }
  const date = String(row['休業日'] || '').trim();
  if (!validDateKey_(date)) return { field: '休業日', message: '実在する日付を入力してください。' };
  const start = row['開始'] == null ? '' : String(row['開始']).trim();
  const end = row['終了'] == null ? '' : String(row['終了']).trim();
  if (!start && !end) return null;
  const clock = /^([01]\d|2[0-3]):[0-5]\d$/;
  if (!clock.test(start)) return { field: '開始', message: '開始時刻を00:00〜23:59で入力してください。終日休みは開始・終了を両方空にしてください。' };
  if (!clock.test(end)) return { field: '終了', message: '終了時刻を00:00〜23:59で入力してください。終日休みは開始・終了を両方空にしてください。' };
  if (end <= start) return { field: '終了', message: '終了時刻は開始時刻より後にしてください。日をまたぐ休みは日付ごとに分けてください。' };
  return null;
}

/** 管理者ページからの保存。シートまるごと書き換える */
function doAdminSave_(d) {
  requireAdmin_(d);
  const validRows = d.target === 'settings'
    ? d.rows && typeof d.rows === 'object' && !Array.isArray(d.rows)
    : Array.isArray(d.rows);
  if (!validRows) return { ok: false, error: '保存する内容の形式を確認できません。元の内容は変更していません。' };
  if (d.target === 'closed') {
    for (let rowIndex = 0; rowIndex < d.rows.length; rowIndex++) {
      const problem = closedRowProblem_(d.rows[rowIndex]);
      if (problem) return { ok: false, invalidClosed: true, invalidRow: rowIndex,
        invalidField: problem.field,
        error: '休業日の' + (rowIndex + 1) + '件目をご確認ください。' + problem.message + ' 元の休業設定は変更していません。' };
    }
  }
  const ss = SpreadsheetApp.getActiveSpreadsheet();

  /* 開いてから保存するまでのあいだに、別の端末から保存されていないか。
     このページはシートをまるごと書き換えるため、確認せずに保存すると
     相手の変更が黙って消えます。 */
  const sheetName = SAVE_TARGETS[d.target];
  /* 印が付いていない保存も断ります。以前は「印があるときだけ」見ていたので、
     印を外して送れば、相手の変更ごと上書きできる状態でした。
     管理ページは読み込んだときに必ず印を受け取っています。 */
  if (sheetName && d.stamp !== sheetStamp_(ss, sheetName)) {
    return {
      ok: false,
      stale: true,
      error: 'この内容は、別の端末から変更されています。'
        + '上書きすると相手の変更が消えてしまうため、いったん読み込み直してください。'
    };
  }

  if (d.target === 'menus' || d.target === 'coupons') {
    const invalidIndex = (d.rows || []).findIndex(function (row) {
      return row && String(row['メニュー名'] || '').trim()
        && isShown_(row['表示']) && parseBookableMinutes_(row['所要(分)']) === null;
    });
    if (invalidIndex >= 0) {
      return { ok: false, invalidDuration: true, invalidRow: invalidIndex,
        error: '予約に出すメニューの' + (invalidIndex + 1)
          + '件目の所要時間をご確認ください。15〜480分の整数を入力するか、表示を外してください。' };
    }
  }

  if (d.target === 'menus')   writeSheetRows_(ss, MENU_SHEET, MENU_HEADERS, d.rows);
  else if (d.target === 'coupons') writeSheetRows_(ss, COUPON_SHEET, COUPON_HEADERS, d.rows);
  else if (d.target === 'styles')  writeSheetRows_(ss, STYLE_SHEET, STYLE_HEADERS, d.rows);
  else if (d.target === 'reviews') writeSheetRows_(ss, REVIEW_SHEET, REVIEW_HEADERS, keepReviewWords_(ss, d.rows));
  else if (d.target === 'closed')  writeSheetRows_(ss, CLOSED_SHEET, CLOSED_HEADERS, d.rows);
  else if (d.target === 'settings') writeSettings_(ss, d.rows);
  else return { ok: false, error: '不明な保存先です: ' + d.target };

  // 保存後の印を返す。続けて保存しても弾かれないように。
  try {
    return { ok: true, stamps: d.stampScope === 'target'
      ? { [d.target]: sheetStamp_(ss, sheetName) } : allStamps_(ss) };
  } catch (error) {
    throw Object.assign(userFacingError_('保存の結果を確認できません。保存を繰り返さず、制作担当者へ連絡して保存先を確認してください。'), { unknown: true });
  }
}

/* お客様が書いた言葉は、店側からは書き換えられません。

   管理ページで触れるのは「載せるか、載せないか」と削除だけです。
   画面でもそうしていますが、受け口は公開されているので、ここでも
   同じにします。載せる文言をこちらで直せてしまうと、それは
   お客様の声ではなくなり、景品表示法（いわゆるステマ規制）にも触れます。

   本文・評価・ニックネーム・投稿日は、台帳にある元の言葉に戻します。
   台帳に無い予約番号の行は、こちらで作った口コミなので受け付けません。 */
function keepReviewWords_(ss, rows) {
  const sheet = ss.getSheetByName(REVIEW_SHEET);
  if (!sheet || sheet.getLastRow() < 2) return [];
  const head = sheetHeader_(sheet, REVIEW_HEADERS);
  const at = h => { const i = head.indexOf(h); return i >= 0 ? i : REVIEW_HEADERS.indexOf(h); };
  const before = sheet.getRange(2, 1, sheet.getLastRow() - 1, head.length).getValues();
  const key = r => codeKey_(r[at('予約番号')]);
  const WRITABLE = ['状態'];

  return (rows || []).map(function (row) {
    const src = before.filter(function (b) { return key(b) === codeKey_(row['予約番号']); })[0];
    if (!src) return null;                       // 元が無い＝こちらで書いた口コミ
    const out = {};
    REVIEW_HEADERS.forEach(function (h) {
      out[h] = WRITABLE.indexOf(h) >= 0 ? row[h] : src[at(h)];
    });
    // 「状態」も決められた3つ以外は受け付けません
    if (['未承認', '掲載中', '非掲載'].indexOf(String(out['状態'])) < 0) {
      out['状態'] = String(src[at('状態')] || '未承認');
    }
    return out;
  }).filter(Boolean);
}

/* ============================================================
   画像のアップロード

   管理者ページで選んだ写真を Google ドライブに保存し、
   サイトから表示できるURLを返します。
   写真は「ZER01サイト画像」フォルダに入り、リンクを知っていれば
   誰でも閲覧できる設定になります（サイトに載せる写真のため）。
   ============================================================ */
const IMAGE_FOLDER = 'ZER01サイト画像';
/* 1枚の上限。長辺1200pxの写真なら、まず超えません。 */
const MAX_IMAGE_BYTES = 6 * 1024 * 1024;

function imageFolder_() {
  const found = DriveApp.getFoldersByName(IMAGE_FOLDER);
  return found.hasNext() ? found.next() : DriveApp.createFolder(IMAGE_FOLDER);
}

function doAdminUpload_(d) {
  requireAdmin_(d);

  const raw = String(d.dataBase64 || '');
  if (!raw) return { ok: false, error: '画像が空です。' };

  // "data:image/jpeg;base64,...." の形で来ても受け取れるようにする
  const body = raw.indexOf(',') >= 0 ? raw.slice(raw.indexOf(',') + 1) : raw;
  const mime = String(d.mimeType || 'image/jpeg');

  /* 受け取る形式は、サイトに載せられる3つだけにします。
     image/ で始まれば何でも通していたので、SVGのように中に命令を書ける
     ファイルまで、誰でも見られる場所に置けてしまいました。 */
  const ext = { 'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' }[mime];
  if (!ext) return { ok: false, error: 'JPEG・PNG・WebP の画像をお選びください。' };

  /* 大きさの上限。画面側で長辺1200pxに縮めてから送っていますが、
     受け口は公開されているので、ここでも見ておきます。
     base64 の文字数は、元の大きさのおよそ4/3です。 */
  if (body.length * 3 / 4 > MAX_IMAGE_BYTES) {
    return { ok: false, error: '画像が大きすぎます。もう少し小さい写真をお選びください。' };
  }

  let bytes;
  try {
    bytes = Utilities.base64Decode(body);
  } catch (error) {
    return { ok: false, error: '画像データを読み取れませんでした。別の画像でお試しください。' };
  }
  if (!bytes || !bytes.length) return { ok: false, error: '画像が空です。' };
  if (bytes.length > MAX_IMAGE_BYTES) {
    return { ok: false, error: '画像が大きすぎます。もう少し小さい写真をお選びください。' };
  }

  // 元のファイル名は日本語や重複でつまずくので、用途＋日時で付け直す
  const slot = String(d.slot || 'image').replace(/[^A-Za-z0-9_-]/g, '') || 'image';
  const stamp = Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyyMMdd-HHmmss');
  const name = slot + '-' + stamp + '.' + ext;

  const blob = Utilities.newBlob(bytes, mime, name);
  const folder = d.googleAdminContext === GOOGLE_ADMIN_CONTEXT
    ? withLedgerLock_(imageFolder_) : imageFolder_();
  const file = folder.createFile(blob);
  file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);

  /* <img> から直接読める形式。ドライブの共有リンクそのままでは表示できません。

     はじめは drive.google.com/thumbnail?id=… を返していましたが、この入口は
     よそのページから続けて読みにいくと Google に断られることがあります。
     断られるかどうかはそのときの回数によるので、同じ写真が「出たり出なかったり」
     しました。店の人には、入れたはずの写真が勝手に消えたように見えます。
     画像用の配信元を通す形にします。 */
  return {
    ok: true,
    name: name,
    url: 'https://lh3.googleusercontent.com/d/' + file.getId() + '=w1200'
  };
}

/** シートを見出し付きの配列として読む（列は名前で探します） */
function readSheetRows_(ss, name, headers, snapshot) {
  const data = snapshot || readSheetSnapshot_(ss.getSheetByName(name), headers);
  const head = data.head;
  const col = h => { const i = head.indexOf(h); return i >= 0 ? i : headers.indexOf(h); };
  return data.rows
    .map(r => {
      const o = {};
      /* 日付と時刻の欄は、形をそろえてから管理ページに渡します。

         「14:00」と打つとGoogleはそれを時刻として覚えるので、そのまま渡すと
         管理ページの時刻欄には何も入りません。店の人には、入れたはずの
         「受けない時間帯」が消えたように見えます。 */
      headers.forEach(h => {
        const v = r[col(h)];
        if (h === '休業日') { o[h] = normalizeDate_(v); return; }
        if (h === '開始' || h === '終了') { o[h] = v === '' || v === undefined ? '' : normalizeTime_(v); return; }
        o[h] = (v === '' || v === undefined) ? '' : v;
      });
      return o;
    })
    .filter(o => String(o[headers[0]] || '').trim() !== '');
}

/** 見出しを残して中身を入れ替える

    書き換えるのは、こちらが知っている列だけです。店の人がそのシートに
    自分用の列（原価、仕入先など）を足していることがあり、
    保存のたびに消しては使えたものではありません。
    列の位置も、順番ではなく見出しの名前で探します。 */
function writeSheetRows_(ss, name, headers, rows) {
  if (!Array.isArray(rows) || rows.some(row => !row || typeof row !== 'object' || Array.isArray(row))) {
    throw userFacingError_('保存する一覧の形式を確認できません。元の内容は変更していません。');
  }
  const body = rows.map(row => headers.map(header => {
    const value = row[header];
    if (value === undefined || value === null) return '';
    if (typeof value === 'string') return value.startsWith('=') ? "'" + value : value;
    if (typeof value === 'boolean'
        || (typeof value === 'number' && Number.isFinite(value))
        || (value instanceof Date && Number.isFinite(value.getTime()))) return value;
    throw userFacingError_('保存する項目の形式を確認できません。元の内容は変更していません。');
  })).filter(cells => String(cells[0]).trim() !== '');
  const sheet = ss.getSheetByName(name) || ss.insertSheet(name);
  if (sheet.getLastRow() === 0) {
    sheet.appendRow(headers);
    sheet.getRange(1, 1, 1, headers.length).setFontWeight('bold').setBackground('#f3efea');
    sheet.setFrozenRows(1);
  }
  const head = sheetHeader_(sheet, headers);
  const at = h => { const i = head.indexOf(h); return (i >= 0 ? i : headers.indexOf(h)) + 1; };

  const last = sheet.getLastRow();
  const height = Math.max(last - 1, body.length);
  if (!height) return;
  const groups = [];
  headers.map((header, index) => ({ column: at(header), index: index }))
    .sort((left, right) => left.column - right.column)
    .forEach(entry => {
      const group = groups[groups.length - 1];
      if (group && entry.column === group.column + group.indices.length) group.indices.push(entry.index);
      else groups.push({ column: entry.column, indices: [entry.index] });
    });
  const updates = groups.map(group => {
    const range = sheet.getRange(2, group.column, height, group.indices.length);
    const values = range.getValues();
    const formulas = range.getFormulas();
    const previous = values.map((row, rowIndex) => row.map((value, columnIndex) =>
      formulas[rowIndex][columnIndex]
        || (typeof value === 'string' && value.startsWith('=') ? "'" + value : value)));
    const next = Array.from({ length: height }, (_unused, rowIndex) =>
      group.indices.map(index => rowIndex < body.length ? body[rowIndex][index] : ''));
    return { range: range, previous: previous, next: next };
  });
  const attempted = [];
  try {
    updates.forEach(update => { attempted.push(update); update.range.setValues(update.next); });
    SpreadsheetApp.flush();
  } catch (error) {
    let restored = true;
    attempted.reverse().forEach(update => {
      try { update.range.setValues(update.previous); } catch (restoreError) { restored = false; }
    });
    try { SpreadsheetApp.flush(); } catch (restoreError) { restored = false; }
    throw userFacingError_(restored
      ? '保存に失敗したため、元の内容に戻しました。入力内容を残して、時間をおいてお試しください。'
      : '保存と元の内容への復旧を確認できません。保存し直さず、制作担当者へ連絡して台帳とバックアップを確認してください。');
  }
}

/* 友だち追加URLは「設定」シートから読みます。
   管理ページから貼れる場所に置いておかないと、
   LINEを開設した日に、コードを触れる人を待つことになるためです。
   シートが空のときだけ、上の LINE_ADD_URL を使います。 */
function lineAddUrl_(settings) {
  try {
    const v = String((settings || readSettings_(SpreadsheetApp.getActiveSpreadsheet()))['LINE友だち追加URL'] || '').trim();
    if (/^https?:\/\//i.test(v)) return v;
  } catch (e) { /* シートが読めないときは下の定数で */ }
  return LINE_ADD_URL;
}

/* メールの署名に入れる電話番号と住所も、設定シートを先に見ます。

   番号を変えた・移転した、というのは店では普通に起きます。ここをコード側だけに
   しておくと、サイトの表示だけ新しくなって、確認メールとキャンセルメールの
   末尾だけが古い番号と古い住所を案内し続けます。しかもメールは店の人の目に
   触れないので、誰も気づけません。 */
/* 「準備中の帯」が出ているあいだは、ネットからの新規予約を受けません。

   帯には「ご予約はまだお受けしていません」と書いてあります。ところが
   これまでは文字を出すだけで、**送れば実際に通っていました。** 台帳に行が入り、
   確認メールも飛びます。帯を読み飛ばした方が当日いらして、席がありません。

   画面で止めるだけでは足りません。この受け口は公開されていて、
   画面を通さない送信も届きます（DECISIONS.md）。ここで断ります。

   変更とキャンセルは止めません。すでに入っている予約を動かせなくすると、
   お客様が自分では取り消せなくなります。店から入れる電話予約（doAdminAdd_）も
   止めません。合言葉が要るうえ、店が承知のうえで入れるものだからです。

   帯を下ろすのは管理ページの「店舗情報 → サイトの公開」からです。
   受け口側の停止を解除するだけで、公開サイト側の受付開始承認も必要です。 */
function draftMode_(settings) {
  try {
    const v = String((settings || readSettings_(SpreadsheetApp.getActiveSpreadsheet()))['準備中の帯'] || '').trim();
    /* 空欄は「シートに項目が無い」なので、こちらの既定（出す）に従います。
       画面側（common.js の applySettings）と同じ読み方にしてあります。 */
    if (/^(出さない|表示しない|しない|いいえ|false|off|no|×|x)/i.test(v)) return false;
    if (/^(出す|表示|する|はい|true|on|yes|○|o)/i.test(v)) return true;
  } catch (e) { /* シートが読めないときは下の既定で */ }
  return DRAFT_DEFAULT;
}

/* シートに設定が無いときの既定。assets/js/data.js の draft と同じにしてください
   （test/settings.mjs が突き合わせています）。 */
const DRAFT_DEFAULT = true;

function draftMessage_(settings) {
  const tel = salonTel_(settings);
  return 'ただいま準備中のため、ネットでのご予約はお受けしておりません。'
    + (tel ? 'お手数ですが、お電話（' + tel + '）でお問い合わせください。' : '');
}

function salonTel_(settings) {
  try {
    const v = String((settings || readSettings_(SpreadsheetApp.getActiveSpreadsheet()))['電話番号'] || '').trim();
    if (v) return v;
  } catch (e) { /* シートが読めないときは下の定数で */ }
  return SALON_TEL;
}
function salonAddress_(settings) {
  try {
    const v = String((settings || readSettings_(SpreadsheetApp.getActiveSpreadsheet()))['住所'] || '').trim();
    if (v) return v;
  } catch (e) { /* シートが読めないときは下の定数で */ }
  return SALON_ADDRESS;
}
/** メールの末尾に付ける「TEL ◯◯」と住所。番号が空なら住所だけになります。
    { address: false } を渡すと番号だけ（変更・キャンセルのお知らせで使います）。 */
function salonSignature_(opt, settings) {
  const tel = salonTel_(settings);
  const withAddress = !opt || opt.address !== false;
  return [tel ? 'TEL ' + tel : '', withAddress ? salonAddress_(settings) : '']
    .filter(Boolean).join('\n');
}

/** 設定シート（項目 / 内容 の2列） */
/* 時刻として書く項目。ここに入っているものは、セルが時刻型でも読めるようにします。

   スプレッドシートの空いたセルに 20:00 と打つと、Googleは
   それを「時刻」として覚えます。見た目は 20:00 のままですが、
   中身は日付つきの値です。そのままでは読めず、営業時間の設定が
   黙って既定の22時に戻り、閉めたはずの時間に予約が入ります。 */
const TIME_SETTINGS = ['営業開始', '営業終了', '最終受付'];

function readSettings_(ss, snapshot) {
  const data = snapshot || readSheetSnapshot_(ss.getSheetByName(SETTING_SHEET), ['項目', '内容']);
  const out = {};
  data.rows.forEach(r => {
    const k = String(r[0] || '').trim();
    if (!k) return;
    if (r[1] === '') { out[k] = ''; return; }
    /* サイトにもこの値がそのまま渡ります。読める形にして渡します。 */
    out[k] = TIME_SETTINGS.indexOf(k) >= 0 ? (normalizeTime_(r[1]) || String(r[1])) : r[1];
  });
  return out;
}

function writeSettings_(ss, obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw userFacingError_('保存する設定の形式を確認できません。元の内容は変更していません。');
  }
  const rows = Object.keys(obj).map(k => ({ '項目': k, '内容': obj[k] }));
  writeSheetRows_(ss, SETTING_SHEET, ['項目', '内容'], rows);
}

/* ============================================================
   台帳の列の見つけ方

   台帳は店の人が毎日開く場所です。「メモ」や「支払い」の列を
   途中に足したくなるのは自然なことで、止める理由もありません。

   ところが、決め打ちの順番で読んでいると、列が1つ増えただけで
   全部が1つずれます。電話番号の欄からメールアドレスを読み、
   状態の欄から要望を読む――そんな台帳になります。しかも画面には
   何も出ません。ですから、位置ではなく見出しの名前で探します。
   ============================================================ */
/** どのシートでも使える、1行目の見出しの読み取り */
const BOOKING_HEADERS_ERROR = '予約台帳の見出しを確認できません。保存し直さず、制作担当者へ連絡して元の台帳を確認してください。';

function validBookingHeaders_(head, options) {
  const required = ['来店日', '開始'];
  if (options && options.requireCode) required.push('予約番号');
  const missing = required.some(header => !head.includes(header))
    || (!head.includes('終了') && !head.includes('所要(分)'));
  const duplicate = head.some((header, index) => HEADERS.includes(header) && head.indexOf(header) !== index);
  return !duplicate && (!missing || !!(options && options.allowMissing));
}

function readSheetSnapshot_(sheet, fallback, withStamp) {
  if (sheet && typeof sheet.getDataRange === 'function') {
    const values = sheet.getDataRange().getValues();
    const usedWidth = (values[0] || []).length;
    if (!values.length || (values.length === 1 && usedWidth === 1 && values[0][0] === '' && !sheet.getLastRow())) {
      return { head: fallback.slice(), rows: [], ...(withStamp ? { stamp: '0' } : {}) };
    }
    const width = Math.max(usedWidth, fallback.length);
    const padded = values.map(row => row.concat(Array(Math.max(0, width - row.length)).fill('')));
    const head = (padded[0] || []).map(value => String(value == null ? '' : value).trim());
    return { head: head.some(Boolean) ? head : fallback.slice(), rows: padded.slice(1),
      ...(withStamp ? { stamp: stampValues_(values) } : {}) };
  }
  const last = sheet ? sheet.getLastRow() : 0;
  if (!last) return { head: fallback.slice(), rows: [], ...(withStamp ? { stamp: '0' } : {}) };
  const usedWidth = sheet.getLastColumn() || 0;
  const width = Math.max(usedWidth, fallback.length);
  const values = sheet.getRange(1, 1, last, width).getValues();
  const head = (values[0] || []).map(value => String(value == null ? '' : value).trim());
  return { head: head.some(Boolean) ? head : fallback.slice(), rows: values.slice(1),
    ...(withStamp ? { stamp: stampValues_(values.map(row => row.slice(0, usedWidth))) } : {}) };
}

function sheetHeader_(sheet, fallback) {
  const width = Math.max(sheet.getLastColumn() || 0, fallback.length);
  const row = (sheet.getRange(1, 1, 1, width).getValues()[0] || [])
    .map(v => String(v == null ? '' : v).trim());
  // 見出しが空（作りたてのシート）なら、こちらの並びを使います
  return row.some(Boolean) ? row : fallback.slice();
}

function headerRow_(sheet) {
  return sheetHeader_(sheet, HEADERS);
}

/** 見出しの名前から列番号（0始まり）を返す関数を作ります */
function colIndex_(sheet, headers) {
  const head = headers || headerRow_(sheet);
  return function (name) {
    const i = head.indexOf(name);
    return i >= 0 ? i : HEADERS.indexOf(name);
  };
}

/** 台帳の1行を、いまの列の並びのまま読みます */
function readRow_(sheet, row, headers) {
  return sheet.getRange(row, 1, 1, (headers || headerRow_(sheet)).length).getValues()[0];
}

function readBookingTargetRow_(sheet, row, code, headers, expected) {
  if (row < 2 || !validBookingHeaders_(headers, { requireCode: true })) {
    throw Object.assign(userFacingError_(BOOKING_TARGET_CHANGED_ERROR), { invalid: true });
  }
  const values = readRow_(sheet, row, headers);
  const currentHeaders = headerRow_(sheet);
  const sameHeaders = headers.length === currentHeaders.length
    && headers.every((header, index) => header === currentHeaders[index]);
  const sameValues = !expected || HEADERS.every(header => {
    const index = headers.indexOf(header);
    return index < 0 || JSON.stringify(values && values[index]) === JSON.stringify(expected[index]);
  });
  if (!sameHeaders || !Array.isArray(values) || values.length !== headers.length
      || codeKey_(values[headers.indexOf('予約番号')]) !== codeKey_(code) || !sameValues) {
    throw Object.assign(userFacingError_(BOOKING_TARGET_CHANGED_ERROR), { invalid: true });
  }
  return values;
}

/** 台帳の2行目以降を、いまの列の並びのまま読みます */
function readRows_(sheet) {
  const last = sheet.getLastRow();
  if (last < 2) return [];
  return sheet.getRange(2, 1, last - 1, headerRow_(sheet).length).getValues();
}

/** 見出し名で書いた値を、いまの列の並びに並べ替えます */
function rowFor_(sheet, values, headers) {
  return (headers || headerRow_(sheet)).map(function (h) {
    return Object.prototype.hasOwnProperty.call(values, h) ? values[h] : '';
  });
}

function appendVerifiedBooking_(sheet, values, headers, errorMessage) {
  if (!validBookingHeaders_(headers, { requireCode: true })) throw userFacingError_(BOOKING_HEADERS_ERROR);
  try {
    sheet.appendRow(values);
    SpreadsheetApp.flush();
    const row = sheet.getLastRow();
    const saved = sheet.getRange(row, 1, 1, headers.length).getValues()[0];
    const normalizers = { 予約番号: codeKey_, 来店日: normalizeDate_, 開始: normalizeTime_, 終了: normalizeTime_,
      '所要(分)': Number, 指名料: Number, 合計金額: Number, 電話番号: digits_, 担当ID: String, 状態: String,
      電話受付ID: String, 電話受付内容: String, メニュー: noteText_, 担当: noteText_, お名前: noteText_,
      フリガナ: noteText_, メール: noteText_, 来店回数: noteText_, 予約の入口: noteText_, ご要望: noteText_ };
    if (!Array.isArray(saved) || Object.keys(normalizers).some(header => {
      const column = headers.indexOf(header);
      return column >= 0 && normalizers[header](saved[column]) !== normalizers[header](values[column]);
    })) throw new Error();
    return row;
  } catch (error) {
    throw Object.assign(userFacingError_(errorMessage
      || '予約の保存結果を確認できません。同じ番号で予約確認ページを開くか、店舗へお電話ください。予約を取り直さないでください。'),
      { unknown: true });
  }
}

/* ============================================================
   補助
   ============================================================ */
function getSheet_(reservationContext, options) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(SHEET_NAME);
  const last = sheet ? sheet.getLastRow() : 0;
  if ((!sheet || last === 0) && !(options && options.initialize === true)) {
    throw userFacingError_('予約台帳を確認できません。');
  }
  if (!sheet) sheet = ss.insertSheet(SHEET_NAME);

  if (last === 0) {
    sheet.appendRow(HEADERS);
    sheet.getRange(1, 1, 1, HEADERS.length).setFontWeight('bold').setBackground('#f3efea');
    sheet.setFrozenRows(1);
    sheet.setColumnWidth(HEADERS.indexOf('メニュー') + 1, 240);
    sheet.setColumnWidth(HEADERS.indexOf('ご要望') + 1, 260);
  } else {
    /* 先に作られた台帳には、あとから増えた列がありません。
       見出しが無いと rowFor_ の書き先が消え、記録したつもりのものが
       どこにも残りません。右端に足すだけなので、店の人が足した列も、
       いま入っている値も動きません。 */
    const snapshot = reservationContext ? readSheetSnapshot_(sheet, []) : null;
    if (snapshot) {
      if (HEADERS.every(header => snapshot.head.includes(header))) {
        if (!validBookingHeaders_(snapshot.head, { requireCode: true })) throw userFacingError_(BOOKING_HEADERS_ERROR);
        reservationContext.snapshot = snapshot;
        return sheet;
      }
    }
    ensureHeaders_(ss, SHEET_NAME, HEADERS, snapshot);
  }
  return sheet;
}

/* 台帳にまだ無い予約番号を作る */
function issueCode_(sheet, snapshot) {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  for (let n = 0; n < 50; n++) {
    let code = 'LM-';
    for (let i = 0; i < 5; i++) {
      code += chars.charAt(Math.floor(Math.random() * chars.length));
    }
    if (findRowByCode_(sheet, code, snapshot) === -1) return code;
  }
  throw userFacingError_('予約番号を発行できませんでした。時間をおいて同じ受付を再試行してください。');
}

/* 予約番号の「見た目のゆれ」を吸収します。

   お客様は日本語入力のまま打つことがあります。そのとき「-」は「ー」や
   「－」になり、英字は小文字や全角になります。番号は合っているのに
   「見つかりません」と出るのがいちばん困るので、英数字だけを取り出して
   大文字に揃えたものどうしを突き合わせます。 */
function codeKey_(v) {
  return String(v == null ? '' : v)
    .replace(/^'/, '')
    .replace(/[Ａ-Ｚａ-ｚ０-９]/g, s => String.fromCharCode(s.charCodeAt(0) - 0xFEE0))
    .replace(/[^A-Za-z0-9]/g, '')
    .toUpperCase();
}

function findRowByCode_(sheet, code, snapshot, headers) {
  const key = codeKey_(code);
  if (!key) return -1;              // 空欄が空行に当たらないようにします
  if (snapshot && !validBookingHeaders_(snapshot.head, { requireCode: true })) throw userFacingError_(BOOKING_HEADERS_ERROR);
  const last = snapshot ? snapshot.rows.length + 1 : sheet.getLastRow();
  if (last < 2) return -1;
  const codeColumn = colIndex_(sheet, snapshot ? snapshot.head : headers)('予約番号') + 1;
  const codes = snapshot ? snapshot.rows.map(record => [record[codeColumn - 1]])
    : sheet.getRange(2, codeColumn, last - 1, 1).getValues();
  let matchedRow = -1;
  codes.forEach((record, index) => {
    if (codeKey_(record[0]) !== key) return;
    if (matchedRow !== -1) throw userFacingError_('予約台帳の予約番号が重複しています。店舗または制作担当者に確認を依頼してください。');
    matchedRow = index + 2;
  });
  return matchedRow;
}

/* 予約が入ったときの通知先。

   設定シートの「通知先メール」を先に見ます。上の NOTIFY_EMAIL は、
   シートが空のときの控えです。

   コード側だけに書いてあると、宛先を変えるのに貼り直しと再デプロイが
   要ります。店の人にはできません。ところが宛先を変えたい場面は必ず来ます。
   ・作業者のアドレスで動かしていたものを、店のアドレスに移すとき
   ・奥さんや従業員にも同じ通知を届けたいとき
   ・機種変更でアドレスを変えたとき
   どれも、その日のうちに直せないと予約が誰にも届きません。

   カンマ・読点・空白・改行のどれで区切っても読みます。手で書く場所なので。 */
function notifyList_(settings) {
  let raw = '';
  try { raw = String((settings || readSettings_(SpreadsheetApp.getActiveSpreadsheet()))['通知先メール'] || '').trim(); }
  catch (e) { /* シートが読めないときは下の定数で */ }
  if (!raw) raw = NOTIFY_EMAIL;
  const seen = {};
  const out = [];
  halfWidth_(raw).split(/[,、;；\s]+/).forEach(function (t) {
    const v = t.trim();
    /* 打ち間違いをそのまま送ると、Googleが送信ごとに失敗を返します。
       1件でも壊れていると他の宛先まで巻き添えで届かないため、
       読める形のものだけ通します。 */
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) return;
    const k = v.toLowerCase();
    if (seen[k]) return;
    seen[k] = true;
    out.push(v);
  });
  return out;
}

const BOOKING_EMAIL_SHEET = '予約メール配送';
const BOOKING_EMAIL_HEADERS = ['通知ID', '予約照合', '配送内容'];
const BOOKING_EMAIL_ENABLED = 'BOOKING_EMAIL_QUEUE_ENABLED';
const BOOKING_EMAIL_HEARTBEAT = 'BOOKING_EMAIL_WORKER_AT';
const BOOKING_EMAIL_DIRTY = 'BOOKING_EMAIL_WORK_PENDING';
const BOOKING_EMAIL_AUDIT = 'BOOKING_EMAIL_AUDIT_AT';
const BOOKING_EMAIL_TRIGGER_MINUTES = 5;
const BOOKING_EMAIL_AUDIT_MS = 30 * 60 * 1000;
const BOOKING_EMAIL_LEASE_MS = 15 * 60 * 1000;
const BOOKING_EMAIL_RUN_MS = 4 * 60 * 1000;
const BOOKING_EMAIL_MAX_CHANNELS = 10;
const BOOKING_EMAIL_MAX_CELL_LENGTH = 45000;
const BOOKING_EMAIL_ERROR = 'メール配送の記録を確認できません。予約を繰り返さず、制作担当者へ連絡してください。';
const BOOKING_EMAIL_FIELDS = ['予約番号', '来店日', '開始', '終了', '所要(分)', 'メニュー',
  '担当', '担当ID', '指名料', '合計金額', 'お名前', 'フリガナ', '電話番号', 'メール',
  '来店回数', '予約の入口', 'ご要望', '状態'];
const BOOKING_EMAIL_STATUSES = ['配送待ち', '配送処理中', '送信処理受付', '送信結果不明', '宛先なし', '停止中'];
let BOOKING_EMAIL_CAPTURE = null;

function bookingEmailColumns_(headers) {
  return BOOKING_EMAIL_FIELDS.map(function (header) {
    const index = headers.indexOf(header);
    if (index < 0 || index !== headers.lastIndexOf(header)) throw userFacingError_(BOOKING_EMAIL_ERROR);
    return index;
  });
}

function bookingEmailValues_(values, columns) {
  return BOOKING_EMAIL_FIELDS.map(function (header, position) {
    const value = values[columns[position]];
    if (header === '予約番号') return codeKey_(value);
    if (header === '来店日') return normalizeDate_(value);
    if (header === '開始' || header === '終了') return normalizeTime_(value);
    if (header === '電話番号') return digits_(value);
    if (header === '状態') return isCancelled_(value) ? 'キャンセル' : String(value || '');
    if (['所要(分)', '指名料', '合計金額'].indexOf(header) >= 0) {
      if (!Number.isFinite(Number(value))) throw userFacingError_(BOOKING_EMAIL_ERROR);
      return Number(value);
    }
    return String(value == null ? '' : value).replace(/^'/, '');
  });
}

function bookingEmailSignature_(values, headers) {
  return JSON.stringify(bookingEmailValues_(values, bookingEmailColumns_(headers)));
}

function bookingEmailSheet_(ss) {
  const queue = ss.getSheetByName(BOOKING_EMAIL_SHEET);
  if (!queue || queue.getLastRow() < 1 || queue.getLastColumn() !== BOOKING_EMAIL_HEADERS.length
      || JSON.stringify(sheetHeader_(queue, BOOKING_EMAIL_HEADERS)) !== JSON.stringify(BOOKING_EMAIL_HEADERS)) {
    throw userFacingError_(BOOKING_EMAIL_ERROR);
  }
  return queue;
}

function captureBookingEmail_(channel, to, subject, body) {
  const status = to ? '配送待ち' : '宛先なし';
  BOOKING_EMAIL_CAPTURE[channel] = { to: to, subject: subject, body: body, status: status, updated: Date.now() };
  return status;
}

function stageBookingEmails_(sheet, values, headers, action, buildMessages) {
  const props = PropertiesService.getScriptProperties();
  if (props.getProperty(BOOKING_EMAIL_ENABLED) !== 'true') return false;
  const heartbeat = Number(props.getProperty(BOOKING_EMAIL_HEARTBEAT));
  if (!heartbeat || heartbeat > Date.now() || Date.now() - heartbeat > BOOKING_EMAIL_LEASE_MS
      || CALENDAR_ID || LINE_TOKEN || LINE_TO) {
    throw userFacingError_('メール配送処理の稼働を確認できません。受付を繰り返さず、制作担当者へ連絡してください。');
  }
  const queue = bookingEmailSheet_(sheet.getParent());
  const signature = bookingEmailSignature_(values, headers);
  const messages = {};
  let statuses;
  BOOKING_EMAIL_CAPTURE = messages;
  try { statuses = buildMessages(); }
  finally { BOOKING_EMAIL_CAPTURE = null; }
  ['shop', 'customer'].forEach(function (channel) {
    if (!messages[channel]) messages[channel] = { to: '', subject: '', body: '', status: statuses[channel], updated: Date.now() };
  });
  const job = { version: 1, code: codeKey_(values[headers.indexOf('予約番号')]), action: action,
    created: Date.now(), messages: messages };
  const raw = JSON.stringify(job);
  if (raw.length > BOOKING_EMAIL_MAX_CELL_LENGTH) throw userFacingError_(BOOKING_EMAIL_ERROR);
  const record = [Utilities.getUuid(), signature, raw];
  try {
    props.setProperty(BOOKING_EMAIL_DIRTY, 'true');
    if (props.getProperty(BOOKING_EMAIL_DIRTY) !== 'true') throw new Error();
    const row = queue.getLastRow() + 1;
    queue.appendRow(record);
    SpreadsheetApp.flush();
    if (JSON.stringify(queue.getRange(row, 1, 1, record.length).getValues()[0]) !== JSON.stringify(record)) throw new Error();
  } catch (error) { throw userFacingError_(BOOKING_EMAIL_ERROR); }
  return true;
}

function readBookingEmailJobs_(queue) {
  const ids = new Set();
  const snapshot = readSheetSnapshot_(queue, []);
  if (JSON.stringify(snapshot.head) !== JSON.stringify(BOOKING_EMAIL_HEADERS)) {
    throw userFacingError_(BOOKING_EMAIL_ERROR);
  }
  return snapshot.rows.map(function (values, index) {
    try {
      const id = String(values[0]);
      const signature = JSON.parse(values[1]);
      const job = JSON.parse(values[2]);
      if (!/^[A-Za-z0-9-]{16,80}$/.test(id) || ids.has(id) || !job || job.version !== 1
          || !Array.isArray(signature) || signature.length !== BOOKING_EMAIL_FIELDS.length
          || !job.code || job.code !== signature[0] || codeKey_(job.code) !== job.code
          || ['新規予約', '日時変更', 'キャンセル'].indexOf(job.action) < 0
          || !Number.isFinite(job.created) || !job.messages) throw new Error();
      ['shop', 'customer'].forEach(function (channel) {
        const message = job.messages[channel];
        if (!message || BOOKING_EMAIL_STATUSES.indexOf(message.status) < 0
            || !Number.isFinite(message.updated) || typeof message.to !== 'string'
            || typeof message.subject !== 'string' || typeof message.body !== 'string'
            || (message.status === '配送処理中' && typeof message.claim !== 'string')) throw new Error();
      });
      ids.add(id);
      return { id: id, signature: String(values[1]), job: job, raw: String(values[2]), row: index + 2 };
    } catch (error) { throw userFacingError_(BOOKING_EMAIL_ERROR); }
  });
}

function currentBookingEmailJobs_(sheet, queue, reservationRows, reservationHeaders) {
  const snapshot = reservationRows ? { head: reservationHeaders || headerRow_(sheet), rows: reservationRows }
    : readSheetSnapshot_(sheet, HEADERS);
  const headers = snapshot.head;
  const codeColumn = headers.indexOf('予約番号');
  let columns;
  const current = Object.create(null);
  snapshot.rows.forEach(function (values) {
    const code = codeKey_(values[codeColumn]);
    if (!code) return;
    if (current[code]) current[code] = { duplicate: true };
    else {
      if (!columns) columns = bookingEmailColumns_(headers);
      current[code] = { values: bookingEmailValues_(values, columns) };
    }
  });
  const latest = Object.create(null);
  readBookingEmailJobs_(queue).forEach(function (record) {
    const booking = current[record.job.code];
    if (booking && booking.duplicate) throw userFacingError_(BOOKING_EMAIL_ERROR);
    if (booking && !booking.signature) booking.signature = JSON.stringify(booking.values);
    if (booking && booking.signature === record.signature) latest[record.job.code] = record;
  });
  return latest;
}

function saveBookingEmailJob_(queue, record) {
  const raw = JSON.stringify(record.job);
  try {
    const readCurrent = function () {
      const values = queue.getRange(record.row, 1, 1, BOOKING_EMAIL_HEADERS.length).getValues()[0];
      const headers = sheetHeader_(queue, BOOKING_EMAIL_HEADERS);
      if (queue.getLastColumn() !== BOOKING_EMAIL_HEADERS.length
          || JSON.stringify(headers) !== JSON.stringify(BOOKING_EMAIL_HEADERS)) throw new Error();
      return values;
    };
    const matches = function (values, content) {
      return Array.isArray(values) && values.length === BOOKING_EMAIL_HEADERS.length
        && String(values[0]) === record.id && String(values[1]) === record.signature
        && String(values[2]) === content;
    };
    if (!matches(readCurrent(), record.raw)) throw new Error();
    const range = queue.getRange(record.row, 3);
    range.setValue(raw);
    SpreadsheetApp.flush();
    if (!matches(readCurrent(), raw)) throw new Error();
    record.raw = raw;
  } catch (error) { throw userFacingError_(BOOKING_EMAIL_ERROR); }
}

function claimBookingEmail_(code, id, channel) {
  return withLedgerLock_(function () {
    if (PropertiesService.getScriptProperties().getProperty(BOOKING_EMAIL_ENABLED) !== 'true') return null;
    const reservationContext = {};
    const sheet = getSheet_(reservationContext);
    const queue = sheet.getParent().getSheetByName(BOOKING_EMAIL_SHEET);
    const snapshot = reservationContext.snapshot;
    const record = currentBookingEmailJobs_(sheet, queue, snapshot && snapshot.rows, snapshot && snapshot.head)[code];
    if (!record || record.id !== id) return null;
    const message = record.job.messages[channel];
    if (message.status === '配送処理中' && Date.now() - message.updated > BOOKING_EMAIL_LEASE_MS) {
      message.status = '送信結果不明';
      message.updated = Date.now();
      saveBookingEmailJob_(queue, record);
    }
    if (message.status !== '配送待ち') return null;
    message.status = '配送処理中';
    message.updated = Date.now();
    message.claim = Utilities.getUuid();
    saveBookingEmailJob_(queue, record);
    return { code: code, id: id, channel: channel, claim: message.claim,
      to: message.to, subject: message.subject, body: message.body };
  });
}

function finishBookingEmail_(delivery, status) {
  withLedgerLock_(function () {
    const queue = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(BOOKING_EMAIL_SHEET);
    const record = readBookingEmailJobs_(queue).find(function (candidate) { return candidate.id === delivery.id; });
    if (!record) throw userFacingError_(BOOKING_EMAIL_ERROR);
    const message = record.job.messages[delivery.channel];
    if (message.claim !== delivery.claim || message.status !== '配送処理中') throw userFacingError_(BOOKING_EMAIL_ERROR);
    message.status = status;
    message.updated = Date.now();
    saveBookingEmailJob_(queue, record);
  });
}

function readScriptPropertiesMap_(properties) {
  return typeof properties.getProperties === 'function' ? properties.getProperties() : null;
}

function readScriptProperty_(properties, all, key) {
  if (all) return Object.prototype.hasOwnProperty.call(all, key) ? all[key] : null;
  return properties.getProperty(key);
}

function deliverBookingEmails() {
  const properties = PropertiesService.getScriptProperties();
  const all = readScriptPropertiesMap_(properties);
  if (readScriptProperty_(properties, all, BOOKING_EMAIL_ENABLED) !== 'true') {
    return { processed: 0, disabled: true };
  }
  const started = Date.now();
  const audited = Number(readScriptProperty_(properties, all, BOOKING_EMAIL_AUDIT));
  if (readScriptProperty_(properties, all, BOOKING_EMAIL_DIRTY) !== 'true' && audited > 0
      && audited <= started && started - audited < BOOKING_EMAIL_AUDIT_MS) {
    const heartbeat = String(started);
    properties.setProperty(BOOKING_EMAIL_HEARTBEAT, heartbeat);
    if (properties.getProperty(BOOKING_EMAIL_HEARTBEAT) !== heartbeat) throw userFacingError_(BOOKING_EMAIL_ERROR);
    return { processed: 0, idle: true };
  }
  const candidates = withLedgerLock_(function () {
    const reservationContext = {};
    const sheet = getSheet_(reservationContext);
    const queue = sheet.getParent().getSheetByName(BOOKING_EMAIL_SHEET);
    const snapshot = reservationContext.snapshot;
    const latest = currentBookingEmailJobs_(sheet, queue, snapshot && snapshot.rows, snapshot && snapshot.head);
    const props = PropertiesService.getScriptProperties();
    const heartbeat = String(Date.now());
    props.setProperty(BOOKING_EMAIL_HEARTBEAT, heartbeat);
    if (props.getProperty(BOOKING_EMAIL_HEARTBEAT) !== heartbeat) throw userFacingError_(BOOKING_EMAIL_ERROR);
    props.setProperty(BOOKING_EMAIL_AUDIT, heartbeat);
    const pending = Object.keys(latest).filter(function (code) {
      return ['shop', 'customer'].some(function (channel) {
        return ['配送待ち', '配送処理中'].indexOf(latest[code].job.messages[channel].status) >= 0;
      });
    });
    props.setProperty(BOOKING_EMAIL_DIRTY, pending.length ? 'true' : 'false');
    return pending.map(function (code) { return { code: code, id: latest[code].id }; });
  });
  let processed = 0;
  candidates.some(function (candidate) {
    return ['shop', 'customer'].some(function (channel) {
      if (processed >= BOOKING_EMAIL_MAX_CHANNELS || Date.now() - started >= BOOKING_EMAIL_RUN_MS) return true;
      const delivery = claimBookingEmail_(candidate.code, candidate.id, channel);
      if (!delivery) return false;
      let status = '送信処理受付';
      try { MailApp.sendEmail(delivery.to, delivery.subject, delivery.body); }
      catch (error) { status = '送信結果不明'; }
      finishBookingEmail_(delivery, status);
      processed++;
      return false;
    });
  });
  return { processed: processed };
}

function enableBookingEmailQueue() {
  if (CALENDAR_ID || LINE_TOKEN || LINE_TO) throw userFacingError_('予定・LINE連携を使う構成では、通知分離の追加確認が必要です。');
  withLedgerLock_(function () {
    const props = PropertiesService.getScriptProperties();
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    let queue = ss.getSheetByName(BOOKING_EMAIL_SHEET);
    if (!queue) {
      queue = ss.insertSheet(BOOKING_EMAIL_SHEET);
      queue.appendRow(BOOKING_EMAIL_HEADERS);
      SpreadsheetApp.flush();
    }
    bookingEmailSheet_(ss);
    if (props.getProperty(BOOKING_EMAIL_ENABLED) !== 'true' && queue.getLastRow() > 1) {
      throw userFacingError_('既存の配送記録があります。二重配送を防ぐため、内容を確認してから切り替えてください。');
    }
    readBookingEmailJobs_(queue);
    const triggers = ScriptApp.getProjectTriggers().filter(function (trigger) { return trigger.getHandlerFunction() === 'deliverBookingEmails'; });
    if (triggers.length > 1) throw userFacingError_('配送トリガーが重複しています。削除せず制作担当者へ確認してください。');
    if (!triggers.length) ScriptApp.newTrigger('deliverBookingEmails').timeBased().everyMinutes(BOOKING_EMAIL_TRIGGER_MINUTES).create();
    const installed = ScriptApp.getProjectTriggers().filter(function (trigger) { return trigger.getHandlerFunction() === 'deliverBookingEmails'; });
    if (installed.length !== 1) throw userFacingError_('メール配送のトリガーを確認できません。受付設定は切り替えていません。');
    const heartbeat = String(Date.now());
    props.setProperty(BOOKING_EMAIL_HEARTBEAT, heartbeat);
    if (props.getProperty(BOOKING_EMAIL_HEARTBEAT) !== heartbeat) throw userFacingError_(BOOKING_EMAIL_ERROR);
    props.setProperty(BOOKING_EMAIL_DIRTY, 'true');
    if (props.getProperty(BOOKING_EMAIL_DIRTY) !== 'true') throw userFacingError_(BOOKING_EMAIL_ERROR);
    props.setProperty(BOOKING_EMAIL_ENABLED, 'true');
    if (props.getProperty(BOOKING_EMAIL_ENABLED) !== 'true') throw userFacingError_(BOOKING_EMAIL_ERROR);
  });
  return { ok: true };
}

function updateBookingEmailTrigger() {
  withLedgerLock_(function () {
    const props = PropertiesService.getScriptProperties();
    if (props.getProperty(BOOKING_EMAIL_ENABLED) !== 'true') {
      throw userFacingError_('メール配送が有効になっていません。先に有効化を確認してください。');
    }
    const existing = ScriptApp.getProjectTriggers().filter(function (trigger) { return trigger.getHandlerFunction() === 'deliverBookingEmails'; });
    if (existing.length > 1) throw userFacingError_('配送トリガーが重複しています。削除せず制作担当者へ確認してください。');
    const created = ScriptApp.newTrigger('deliverBookingEmails').timeBased().everyMinutes(BOOKING_EMAIL_TRIGGER_MINUTES).create();
    if (!created) throw userFacingError_('メール配送のトリガーを作成できません。既存のトリガーは残しています。');
    existing.forEach(function (trigger) { ScriptApp.deleteTrigger(trigger); });
    const installed = ScriptApp.getProjectTriggers().filter(function (trigger) { return trigger.getHandlerFunction() === 'deliverBookingEmails'; });
    if (installed.length !== 1) throw userFacingError_('メール配送のトリガーを確認できません。トリガー一覧を確認してください。');
    const heartbeat = String(Date.now());
    props.setProperty(BOOKING_EMAIL_HEARTBEAT, heartbeat);
    if (props.getProperty(BOOKING_EMAIL_HEARTBEAT) !== heartbeat) throw userFacingError_(BOOKING_EMAIL_ERROR);
  });
  return { ok: true, everyMinutes: BOOKING_EMAIL_TRIGGER_MINUTES };
}

function bookingEmailSummary_(sheet, reservationRows, reservationHeaders) {
  if (PropertiesService.getScriptProperties().getProperty(BOOKING_EMAIL_ENABLED) !== 'true') return null;
  const queue = sheet.getParent().getSheetByName(BOOKING_EMAIL_SHEET);
  return currentBookingEmailJobs_(sheet, queue, reservationRows, reservationHeaders);
}

function applyBookingEmailSummary_(reservations, summary, evaluatedAt) {
  if (!summary) return reservations;
  return reservations.map(function (reservation) {
    const record = summary[codeKey_(reservation.code)];
    if (!record) return reservation;
    const result = Object.assign({}, reservation);
    ['shop', 'customer'].forEach(function (channel) {
      const message = record.job.messages[channel];
      const stale = ['配送待ち', '配送処理中'].indexOf(message.status) >= 0
        && (evaluatedAt === undefined ? Date.now() : evaluatedAt) - message.updated > BOOKING_EMAIL_LEASE_MS;
      result[channel === 'shop' ? 'shopMailStatus' : 'customerMailStatus'] = record.job.action + '：'
        + (stale ? '配送状況を要確認' : message.status);
    });
    return result;
  });
}

function notify_(subject, body, settings) {
  const to = notifyList_(settings);
  if (BOOKING_EMAIL_CAPTURE) return captureBookingEmail_('shop', to.join(','), `${SALON_NAME} ${subject}`, body);
  if (!to.length) return '宛先なし';
  try {
    MailApp.sendEmail(to.join(','), `${SALON_NAME} ${subject}`, body);
    return '送信処理受付';
  } catch (err) {
    console.warn('メール送信に失敗しました');
    return '送信失敗';
  }
}

/** LINE公式アカウントへ通知を送る（LINE_TOKEN が空なら何もしない） */
function notifyLine_(text) {
  if (BOOKING_EMAIL_CAPTURE) return;
  if (!LINE_TOKEN || !LINE_TO) return;
  try {
    const res = UrlFetchApp.fetch('https://api.line.me/v2/bot/message/push', {
      method: 'post',
      contentType: 'application/json',
      headers: { Authorization: 'Bearer ' + LINE_TOKEN },
      payload: JSON.stringify({
        to: LINE_TO,
        messages: [{ type: 'text', text: text.slice(0, 4900) }]
      }),
      muteHttpExceptions: true
    });
    const status = res && typeof res.getResponseCode === 'function' ? res.getResponseCode() : 200;
    if (status >= 400) console.warn('LINE通知が拒否されました: HTTP ' + status);
  } catch (err) {
    // 通知の失敗で予約の記録まで止めない
    console.warn('LINE通知に失敗しました');
  }
}

function mailCustomer_(email, subject, body) {
  if (!MAIL_TO_CUSTOMER) return '停止中';
  const address = halfWidth_(email).trim();
  if (!address || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)) return '宛先なし';
  if (BOOKING_EMAIL_CAPTURE) return captureBookingEmail_('customer', address, `【${SALON_NAME}】${subject}`, body);
  try {
    MailApp.sendEmail(address, `【${SALON_NAME}】${subject}`, body);
    return '送信処理受付';
  } catch (err) {
    console.warn('お客様へのメール送信に失敗しました');
    return '送信失敗';
  }
}

function recordMailStatus_(sheet, row, action, shop, customer) {
  try {
    const col = colIndex_(sheet);
    const targetRow = row || sheet.getLastRow();
    sheet.getRange(targetRow, col('店舗メール状態') + 1).setValue(action + '：' + shop);
    sheet.getRange(targetRow, col('お客様メール状態') + 1).setValue(action + '：' + customer);
  } catch (err) {
    console.warn('予約は記録済みですが、メールの送信状態を記録できませんでした');
  }
}

/* 日付の書き方をそろえます。

   休業日はスプレッドシートに店長が手で書きます。そのとき
   「2026/9/1」「2026年9月1日」のように書くのがふつうです。
   ここで読めないと、休みにしたはずの日に予約が入ります。
   静かに間違えるので、いちばん気づきにくい壊れ方です。 */
function normalizeDate_(v) {
  if (v instanceof Date) return Utilities.formatDate(v, 'Asia/Tokyo', 'yyyy-MM-dd');
  const s = halfWidth_(v).trim();
  const m = s.match(/^(\d{4})\D{1,3}(\d{1,2})\D{1,3}(\d{1,2})\D?$/);
  if (!m) return s;
  const p = n => (n.length < 2 ? '0' + n : n);
  return m[1] + '-' + p(m[2]) + '-' + p(m[3]);
}

/* 時刻も同じです。「9:00」「9時」「０９：００」を同じものとして読みます。 */
function normalizeTime_(v) {
  if (v instanceof Date) return Utilities.formatDate(v, 'Asia/Tokyo', 'HH:mm');
  const s = halfWidth_(v).trim();
  const m = s.match(/^(\d{1,2})\s*[:：時]\s*(\d{1,2})?/);
  if (!m) return s;
  const p = n => (String(n).length < 2 ? '0' + n : String(n));
  return p(m[1]) + ':' + p(m[2] || '00');
}

/* 「所要(分)」は数字だけで書かれるとは限りません。
   「60分」や全角の「６０」を読み落とすと、施術の長さが既定の30分に
   なり、次のお客様と重なります。 */
function parseMinutes_(v, fallback) {
  const n = parseInt(halfWidth_(v).replace(/[^0-9]/g, ''), 10);
  return isFinite(n) && n > 0 ? n : fallback;
}

function parseBookableMinutes_(value) {
  const match = halfWidth_(value).trim().match(/^(\d+)\s*分?$/);
  const minutes = match ? Number(match[1]) : NaN;
  return Number.isInteger(minutes) && minutes >= MIN_MINUTES && minutes <= MAX_MINUTES
    ? minutes : null;
}

function parseDateTime_(dateKey, time) {
  if (!validDateKey_(dateKey)) return null;
  const startMin = timeToMin_(time);
  if (startMin === null) return null;
  const [y, m, d] = String(dateKey).split('-').map(Number);
  return new Date(y, m - 1, d, Math.floor(startMin / 60), startMin % 60, 0);
}

function formatTime_(iso) {
  const d = iso ? new Date(iso) : new Date();
  return Utilities.formatDate(d, 'Asia/Tokyo', 'yyyy/MM/dd HH:mm');
}

function json_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

/* ============================================================
   ★ 最初にこれだけ実行してください ★

   エディタ上部の関数選択で「はじめの準備」を選んで実行すると、
   次のことをまとめて行います。

   1. 予約台帳・単品メニュー・おすすめメニュー・スタイル・口コミ・休業日・設定 の7枚を作る
   2. 管理ログインの設定と、残っている準備を確認する
   3. 足りない設定があれば、実行ログに残りの手順を出す

   Google管理専用の構成では、パスワードの設定は行いません。
   ログの案内に従い、admin-google.htmlでログインと台帳の読込を確認してください。
   ============================================================ */
const PASSWORD = '';   // 例）'zer01-2026' のように決めてください

function はじめの準備() {
  const log = [];

  // 1. シートをそろえる
  getSheet_(null, { initialize: true });          // 予約台帳
  setupMenuSheets();    // 単品メニュー・おすすめメニュー・スタイル・休業日・設定
  log.push('✅ シートを作成しました（予約一覧／メニュー／おすすめメニュー／スタイル／口コミ／休業日／設定）');

  const props = PropertiesService.getScriptProperties();
  if (props.getProperty('ADMIN_GOOGLE_ONLY') === 'true') {
    const config = googleAdminConfig_();
    const allowed = String(props.getProperty('ADMIN_GOOGLE_UIDS') || '')
      .split(',').some(uid => uid.trim());
    if (!config) {
      log.push('❌ Google管理者の接続設定が未完了です。'
        + 'ADMIN_GOOGLE_PROJECT_ID／ADMIN_GOOGLE_API_KEY／ADMIN_GOOGLE_APP_IDを確認してください。');
    }
    if (!allowed) {
      log.push('❌ Google管理者の許可UIDが未設定です。ADMIN_GOOGLE_UIDSを確認してください。');
    }
    if (config && allowed) log.push('・Google管理者の設定は入力済みです。実際のログイン確認は別途必要です。');
    log.push('・管理の入口はadmin-google.htmlです。Googleでログインし、台帳を読み込めることを確認してください。');
  } else if (PASSWORD) {
    props.setProperty('ADMIN_PASSWORD', PASSWORD);
    log.push('✅ 管理ページのパスワードを設定しました');
    log.push('   → 保存できたので、上の PASSWORD の行は空 \'\' に戻してください。'
      + 'コードに書いたまま誰かに画面を見せると、そのまま読まれてしまいます。');
  } else if (props.getProperty('ADMIN_PASSWORD')) {
    log.push('✅ 管理ページのパスワードは設定済みです');
  } else {
    log.push('❌ 管理ページのパスワードが未設定です。'
      + 'このファイル上部の PASSWORD にお好きな文字列を書いて、もう一度実行してください。');
  }

  // 3. 残りの手順
  if (!notifyList_().length) {
    log.push('⚠️ 予約の通知先が空です。設定シートの「通知先メール」か、'
      + '上部の NOTIFY_EMAIL を入れてください。このままだと予約が入っても誰にも届きません。');
  } else {
    log.push('・予約の通知先： ' + notifyList_().join(' / ')
      + '（管理ページの「店舗情報」タブ →「通知先メール」から変えられます）');
  }
  /* お客様の氏名・電話番号・メールをお預かりする以上、誰が預かっているのかを
     書かないまま公開することはできません。ここは埋まるまで言い続けます。 */
  let owner = '';
  try { owner = String(readSettings_(SpreadsheetApp.getActiveSpreadsheet())['事業者名'] || '').trim(); }
  catch (e) { /* シートが読めないときは警告だけ出します */ }
  if (!owner) {
    log.push('⚠️ 事業者名が空です。管理ページの「店舗情報」タブ →「事業者の情報」から'
      + '入れてください。お客様の個人情報をお預かりするのに、誰が預かっているのかが'
      + 'プライバシーポリシーに出ていない状態です。');
  }
  log.push('');
  log.push('--- このあとの手順 ---');
  log.push('1. 「デプロイ → 新しいデプロイ → ウェブアプリ」を開く');
  log.push('2. 次のユーザーとして実行 → 自分／アクセスできるユーザー → 全員');
  log.push('   （「全員」にしないとお客様の予約が届きません）');
  log.push('3. 発行された .../exec のURLを、サイトの assets/js/data.js の');
  log.push('   reservationEndpoint に貼る');

  const text = log.join('\n');
  console.log(text);
  // スプレッドシートから実行したときは画面にも出す
  try { SpreadsheetApp.getUi().alert(text); } catch (e) { /* エディタ実行時は出せない */ }
  return text;
}

/* ============================================================
   初回だけ実行：メニューまわりのシートを作る
   （エディタ上部の関数選択で setupMenuSheets を選んで実行）

   実行すると現在サイトに入っている内容が書き込まれます。
   以降は、このシートの行を足す／消すだけでサイトのメニューが変わります。
   ============================================================ */
function setupMenuSheets() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();

  const menu = ss.getSheetByName(MENU_SHEET) || ss.insertSheet(MENU_SHEET);
  if (menu.getLastRow() === 0) {
    menu.appendRow(MENU_HEADERS);
    menu.getRange(1, 1, 1, MENU_HEADERS.length).setFontWeight('bold').setBackground('#f3efea');
    menu.setFrozenRows(1);
    menu.appendRow(['カット', 'メンテナンスカット', '4000〜', 40, 'ツーブロック・刈り上げ・フェードのメンテナンス', '', '○']);
    menu.setColumnWidth(2, 260);
    menu.setColumnWidth(5, 260);
    menu.setColumnWidth(6, 280);
    menu.getRange('C2').setNote('「4000〜」と書くと、サイトでも「¥4,000〜」と出ます。空欄はお見積り扱いです。');
    menu.getRange('F1').setNote('画像のURL。管理者ページから写真を選べば自動で入ります。');
  }

  const closed = ss.getSheetByName(CLOSED_SHEET) || ss.insertSheet(CLOSED_SHEET);
  if (closed.getLastRow() === 0) {
    closed.appendRow(CLOSED_HEADERS);
    closed.getRange(1, 1, 1, 4).setFontWeight('bold').setBackground('#f3efea');
    closed.setFrozenRows(1);
    closed.setColumnWidth(1, 130);
    closed.setColumnWidth(2, 80);
    closed.setColumnWidth(3, 80);
    closed.setColumnWidth(4, 240);
    closed.getRange('A2').setNote('日付を入れるとその日は予約できなくなります（例 2026-09-15）');
    closed.getRange('B2').setNote('開始と終了を入れると、その時間帯だけ予約を止めます（例 14:00〜16:00）。'
      + '空欄のままなら、その日は終日お休みになります。');
  }

  /* 設定シートは、作るのも足すのも ensureSettingRows_ に任せます。
     ここで「シートが空のときだけ」書いていたころは、あとから項目を増やしても
     すでにシートを作ってある店には出てきませんでした。 */
  ensureSettingRows_(ss);

  const style = ss.getSheetByName(STYLE_SHEET) || ss.insertSheet(STYLE_SHEET);
  if (style.getLastRow() === 0) {
    style.appendRow(STYLE_HEADERS);
    style.getRange(1, 1, 1, STYLE_HEADERS.length).setFontWeight('bold').setBackground('#f3efea');
    style.setFrozenRows(1);
    style.setColumnWidth(1, 300);
    style.setColumnWidth(4, 300);
    style.getRange('B2').setNote('ギャラリーの絞り込みタブになります。「ショート」「カラー」「店内」など。');
    [['白髪ぼかし・ホワイトメッシュ', 'カラー', '白髪ぼかし,ホワイトメッシュ', '', '', '○'],
     ['スパイキーショート', 'ショート', 'ショート,フェード', '', '', '○'],
     ['シャドウパーマ・マッシュ', 'パーマ', 'パーマ,マッシュ', '', '', '○'],
     ['店内', '店内', '半個室,ドリンクサービス', '', '', '○']].forEach(r => style.appendRow(r));
  }

  const review = ss.getSheetByName(REVIEW_SHEET) || ss.insertSheet(REVIEW_SHEET);
  if (review.getLastRow() === 0) {
    review.appendRow(REVIEW_HEADERS);
    review.getRange(1, 1, 1, REVIEW_HEADERS.length).setFontWeight('bold').setBackground('#f3efea');
    review.setFrozenRows(1);
    review.setColumnWidth(REVIEW_HEADERS.indexOf('本文') + 1, 420);
    review.getRange('K1').setNote('「掲載中」にした行だけがサイトに出ます。届いた直後は「未承認」です。');
  }

  const coupon = ss.getSheetByName(COUPON_SHEET) || ss.insertSheet(COUPON_SHEET);
  if (coupon.getLastRow() === 0) {
    coupon.appendRow(COUPON_HEADERS);
    coupon.getRange(1, 1, 1, COUPON_HEADERS.length).setFontWeight('bold').setBackground('#f3efea');
    coupon.setFrozenRows(1);
    [
      ["【清潔感と品が続く】men's骨格補正カット＋眉カット", 6900, '', 70,
        '骨格・髪質・雰囲気を見極めた大人メンズカジュアル。眉カットまで整えます。', '', '全員', '', '○'],
      ['【全ての身嗜み整える＋最高の体験を】ラグジュアリーカットコース', 10000, '', 110,
        'カットに加え、トリートメントとヘッドスパまで。身だしなみをトータルで整えます。', '', '全員', '', '○'],
      ['【毎朝のセット1分】品よく決まるお悩み解決メンズパーマ', 14500, '', 120,
        '直毛や動きが出にくい髪も、扱いやすく自然なメンズパーマに。', '', '全員', '', '○'],
      ['【彩で見せるワンランク上のお洒落を】カット＋カラー', 14500, '', 120,
        '髪の状態と仕上がりに合わせて薬剤を選び、品のある色味に仕上げます。', '', '全員', '', '○'],
      ["【立体感で格が上がる】伸びても自然！白髪ぼかしホワイトメッシュ men's", 19800, '', 150,
        '白髪を隠すのではなく活かす白髪ぼかし。伸びても境目が出にくい仕上がりに。', '', '全員', '', '○'],
      ['【地毛より綺麗】自然に柔らかく仕上げるメンズ縮毛矯正', 22000, '', 180,
        'クセや広がりを抑えつつ、不自然にならない自然な質感に。', '', '全員', '', '○']
    ].forEach(r => coupon.appendRow(r));
    coupon.setColumnWidth(1, 320);
    coupon.setColumnWidth(5, 300);
  }

  SpreadsheetApp.getUi
    ? console.log('メニューのシートを作成しました')
    : null;
}

/* ============================================================
   ★ 一度だけ実行：メニューまわりを掲載内容に入れ替える ★

   上の setupMenuSheets は「シートが空のときだけ」書きます。
   すでに中身のあるシートには何も起きません。ですから、掲載内容が
   分かったあとで差し替えるには、こちらを使います。

   ⚠️ この関数は、シートの中身を消して書き直します。
      手で足した行、手で直した価格や所要時間は残りません。
      実行前に「ファイル → コピーを作成」で控えを取ってください。

   ただし写真（画像の列）だけは消しません。メニュー名／タイトルが
   同じ行の画像URLを、新しい行に引き継ぎます。すでに登録した写真を
   入れ替えのたびに入れ直すことにならないためです。

   実行すると、実行ログに「入れ替えました（旧◯件 → 新◯件）」が出ます。
   ============================================================ */

/* 掲載（ホットペッパービューティー）の内容。
   assets/js/data.js の menuCategories / coupons / styles と同じものです。
   片方だけ直すと、シートを読む前と読んだあとで画面が変わります。
   （test/settings.mjs が両方を突き合わせています） */

/* 単品メニュー：[区分, メニュー名, 価格, 所要(分), 説明]
   価格の「〜」は波ダッシュ（U+301C）です。全角チルダ「～」だと
   parsePrice_ が「〜から」と読めず、「¥4,000」と言い切ってしまいます。
   所要(分)は、掲載の**予約画面**に出る「施術時間合計（目安）」です
   （2026-08-17 に読み取り。一覧ページには出ません）。
   ★掲載の目安であって、この店の実測ではありません。店主の言うほうが正です。 */
const LISTED_MENUS = [
  ['カット', 'ツーブロック、刈り上げ、フェードのメンテナンスカット', '4000〜', 30,
    '当店のご来店から３週以内の方のメンテナンスメニューになりますスキンフェードは＋500になります'],
  ['カット', 'カットコース', 7000, 60, ''],
  ['カット', 'ラグジュアリーカットコース', 10000, 90, ''],
  ['カット', '刈り上げ＋フェードメンテナンス', '4000〜', 30,
    '当店ご来店後３週間以内のメンテナンスメニューになります！'],
  ['カラー', 'カット＋カラー', '14900〜', 120,
    'カットコース＋カラーになります！ラグジュアリーコースにされる場合は＋3300になります！'],
  ['カラー', '追加カラー', 7700, 60,
    '他のメニュー＋カラーをご希望のお客様はこちも選択くださいカラーのみご希望の場合はシャンプーブロー代2200が追加でかかります'],
  ['パーマ', 'カットコース＋パーマ', 14900, 120,
    'カットコース＋パーマになります！ラグジュアリーコースにされる場合は＋3300になります'],
  ['縮毛矯正', 'カット＋縮毛矯正', '19800〜', 120,
    'レングスや髪のダメージによってはプラスケアが必須になる場合もあります。施術前にお伝えいたします。'],
  ['トリートメント', '髪質改善トリートメント', '7000〜', 30, '']
];

/* おすすめメニュー：[メニュー名, 価格, 所要(分)]
   説明・条件は掲載にないので空です。対象はすべて「全員」。
   価格が '' の2件は、掲載では「¥0」と出ているものです。無料ではなく
   価格未定（要相談）の意味なので、空にして「お見積り」と出します。
   ¥0 のまま出すと無料だと誤解されます（景品表示法の有利誤認）。
   所要(分)は、掲載の**予約画面**に出る「施術時間合計（目安）」です
   （2026-08-17 に読み取り。一覧ページには出ません）。
   ★掲載の目安であって、この店の実測ではありません。店主の言うほうが正です。 */
/* おすすめメニューに添える写真。

   掲載側にクーポンの写真はありませんでした。使えるのは、掲載の
   「得意分野」5枚（assets/skill*.jpg）とスタイルの写真です。

   ★施術が一致するものだけ割り当てます。
     「髪質改善トリートメント ¥7,000」にカットの写真を貼ると、
     その料金でその仕上がりになると読まれます。埋めるために貼るのは、
     やってはいけない類です。合う写真が無いものは空のままにします。

   引き継いだ写真（店主が管理ページから入れたもの）があれば、
   そちらが優先されます（replaceKeepingImages_）。 */
const COUPON_IMAGES = {
  /* skill5.jpg は掲載で「眉カット・ひげ整えまで…」と説明が付いていましたが、
     中身はロゴ画像でした。説明を信じて中を見ずに貼っていたので直します。
     眉だけを写した写真は手元にないので、カットの写真を使います。 */
  "【清潔感と品が続く】men's骨格補正カット＋眉カット": 'assets/style11.jpg',       // カット
  /* skill1.jpg はパーマのかかった頭でした。カットのコースに貼ると
     パーマ込みに見えるので、素のカットが分かる写真にします。 */
  '【全ての身嗜み整える＋最高の体験を】ラグジュアリーカットコース': 'assets/style6.jpg', // カット
  "【立体感で格が上がる】伸びても自然！白髪ぼかしホワイトメッシュ　men's": 'assets/skill4.jpg', // 白髪ぼかし
  '【地毛より綺麗】自然に柔らかく仕上げるメンズ縮毛矯正': 'assets/skill3.jpg',      // 縮毛矯正
  '【毎朝のセット1分】品よく決まるお悩み解決メンズパーマ': 'assets/skill2.jpg',     // パーマ
  '【彩で見せるワンランク上のお洒落を】カット＋カラー': 'assets/style2.jpg',        // ハイライト
  '【毎日をストレスフリーに】カット＋ベーシックストレートorアイパー': 'assets/style1.jpg', // 曲がる縮毛矯正
  '【ブリーチメニューはこれ！】カット+デザインカラー': 'assets/style5.jpg',         // ブリーチ
  '【髪の膨らみ、立ち上がり１発解決】カット+ダウンパーマ、アップパーマ': 'assets/style8.jpg' // パーマ
  /* 残る6件は空のままです。
     ・men's骨格補正カット＋眉カット
       … 掲載の「眉カット・ひげ整え」の枠に置かれているのは**店のロゴ**で、
         施術の写真ではありません。以前はこれ（assets/skill5.jpg）を
         貼っていましたが、ロゴを施術写真として出すと、
         その仕上がりの見本だと読まれます。上の★のとおり空にしました。
     ・ダメージケアトリートメント … 施術の写真がありません
     ・当日一緒に考えましょう！   … 中身が決まっていないメニューです
     ・眉毛WAX & 眉毛パーマ      … 眉だけの写真がありません
     ・髪質改善トリートメント     … 施術の写真がありません
     ・ヘアセット                … 施術の写真がありません */
};

/* 単品メニューは区分ごとに。ここも施術が一致するものだけです。 */
const MENU_IMAGES = {
  'カット': 'assets/style6.jpg',
  'カラー': 'assets/style2.jpg',
  'パーマ': 'assets/skill2.jpg',
  '縮毛矯正': 'assets/skill3.jpg'
  /* トリートメントは、施術の写真がないので空のままです */
};

/* おすすめメニューの分類（メニューページの絞り込みタブになります）。
   data.js の coupons[].tags と同じ内容です。ずれると、シートを読む前と
   読んだあとで絞り込みの中身が変わります。 */
const COUPON_TAGS = {
  "【清潔感と品が続く】men's骨格補正カット＋眉カット": 'カット',
  '【全ての身嗜み整える＋最高の体験を】ラグジュアリーカットコース': 'カット,トリートメント,ヘッドスパ',
  "【立体感で格が上がる】伸びても自然！白髪ぼかしホワイトメッシュ　men's": 'カット,カラー',
  '【地毛より綺麗】自然に柔らかく仕上げるメンズ縮毛矯正': 'カット,縮毛矯正,トリートメント',
  '【毎朝のセット1分】品よく決まるお悩み解決メンズパーマ': 'カット,パーマ',
  '【彩で見せるワンランク上のお洒落を】カット＋カラー': 'カット,カラー',
  '【毎日をストレスフリーに】カット＋ベーシックストレートorアイパー': 'カット,縮毛矯正',
  '【ブリーチメニューはこれ！】カット+デザインカラー': 'カット,カラー',
  '【全ての施術が＋クオリティ】ダメージケアトリートメント': 'トリートメント',
  '【髪の膨らみ、立ち上がり１発解決】カット+ダウンパーマ、アップパーマ': 'カット,パーマ',
  '【メニューも相談したい方へ】当日一緒に考えましょう！': 'その他',
  '第１印象確実UP！　眉毛WAX & 眉毛パーマ': 'その他',
  '【髪のハリ.ツヤ.コシ全てのチャージ】髪質改善トリートメント': 'トリートメント',
  'ヘアセット ※シャンプーブロー込み': 'ヘアセット'
};

const LISTED_COUPONS = [
  ["【清潔感と品が続く】men's骨格補正カット＋眉カット", 6900, 60],
  ['【全ての身嗜み整える＋最高の体験を】ラグジュアリーカットコース', 10000, 60],
  ["【立体感で格が上がる】伸びても自然！白髪ぼかしホワイトメッシュ　men's", 19800, 150],
  ['【地毛より綺麗】自然に柔らかく仕上げるメンズ縮毛矯正', 22000, 120],
  ['【毎朝のセット1分】品よく決まるお悩み解決メンズパーマ', 14500, 120],
  ['【彩で見せるワンランク上のお洒落を】カット＋カラー', 14500, 120],
  ['【毎日をストレスフリーに】カット＋ベーシックストレートorアイパー', 19800, 120],
  ['【ブリーチメニューはこれ！】カット+デザインカラー', '', 150],
  ['【全ての施術が＋クオリティ】ダメージケアトリートメント', 3300, 30],
  ['【髪の膨らみ、立ち上がり１発解決】カット+ダウンパーマ、アップパーマ', 11000, 90],
  ['【メニューも相談したい方へ】当日一緒に考えましょう！', '', 120],
  ['第１印象確実UP！　眉毛WAX & 眉毛パーマ', 6600, 60],
  ['【髪のハリ.ツヤ.コシ全てのチャージ】髪質改善トリートメント', 7000, 60],
  ['ヘアセット ※シャンプーブロー込み', 4000, 30]
];

/* スタイル：[タイトル, 分類, タグ, 説明]
   分類はギャラリーの絞り込みタブになります。掲載に「長さ」の区分が無いため、
   タイトルとタグの中にある語だけを使っています（タイトルにもタグにも無い語を
   足すと、掲載にない売り文句になります）。
   誤字に見える箇所（「感メッシュ」「出ずらい」）は掲載のままです。
   sy10 のタグは掲載に11個あり、先頭7個までにしています（data.js と同じ）。 */
const LISTED_STYLES = [
  ['ナチュラルセンターパート/曲がる縮毛矯正', 'センターパート',
    'メンズヘア,センターパート,テーパーフェード,メンズ縮毛矯正,ニュアンスパーマ,メンズパーマ,フェザー',
    '癖毛の方は曲がる縮毛矯正、直毛の方はニュアンスパーマで再現可能です'],
  ['ハイライト 外国人ヘア センターパート', 'センターパート',
    'ニュアンスパーマ,ブリーチ,ブリーチパーマ,メンズヘア,バレイヤージュ,ハイライト,センターパート',
    '外国人風にベースもブラウンベースにハイライトで立体感をプラスしたやりすぎないトレンドデザインです！'],
  ['白髪ぼかし、ホワイトメッシュ、 ハイライトデザイン', '白髪ぼかし',
    '白髪ぼかし,ハイライト,ホワイトメッシュ,ブリーチ,メンズヘア,センターパート,ニュアンスパーマ',
    '白髪は隠す時代から生かす時代へ、自分の個性をさらに活かし男性の魅力を最大限に引き出します！'],
  ['刈り上げ スイングバング 金メッシュ スパイキーショート', 'スパイキーショート',
    '刈り上げ,スイングバング,金メッシュ,スパイキーショート',
    '刈り上げのショートスタイルに感メッシュを全体に入れ立体感とコントラストを出した短髪スタイルです'],
  ['ホワイトカラー スパイキーショート ブリーチカラー', 'スパイキーショート',
    'ホワイトカラー,スパイキーショート,ブリーチカラー',
    'ホワイトカラーと短髪は相性◎ 伸びても黒と白のコントラストが立体感となりいい感じに馴染んでくれます！'],
  ['スパイキーショート', 'スパイキーショート', 'スパイキーショート',
    '校則対応◎ ビジネスシーン◎ どんなシーンにも合わせられるナチュラルなスパイキーショートスタイルです！動きが出ずらい人はピンパーマと合わせてもgoodです！'],
  ["ツイスパマッシュ　men'sパーマ", 'パーマ', 'メンズ,メンズパーマ,フェード',
    '刈り上げのショートマッシュにツイストスパイラルパーマをかけた清潔感もありどんな年代にも合わせやすいパーマスタイルです'],
  ['シャドウパーマ メンズパーマ マッシュ', 'パーマ', 'シャドウパーマ,メンズパーマ,マッシュ',
    '強さや質感で見せ方を変えれるシャドウパーマはトレンド感あってスタイリングもバッチリ簡単なおすすめヘアです！'],
  ['波巻き センターパート センターパートウルフ', 'センターパート', '波巻き,センターパート,センターパートウルフ',
    '無造作に抜け感のあるパーマで仕上げたセンターパートスタイルになります'],
  ['白髪ぼかし　サイドパート', '白髪ぼかし',
    'ショート,白髪ぼかし,ビジネススタイル,バーバー,メンズ,メンズヘア,刈り上げショート',
    '自然になんかいい感じを作る 白髪ボカシです！少なめに自然に馴染ませるようにしてるので染めた感も少ないのがポイント！'],
  ['ナチュラルショート　スパイキーショート', 'スパイキーショート',
    'ショート,メンズ,メンズヘア,フェード,スパイキーショート,フェザーショート,メンズパーマ',
    '上げてもおろしでもいける万能スタイルです！'],
  ['スペインカール　テーパーフェード　スパイキーショート', 'スパイキーショート',
    'パーマ,フェード,ショート,スパイキー,スペインカール',
    '暑い夏に向けて刈り上げ高めのスペインカール']
];

/* 「設定」シートの項目と、その初期値。
   assets/js/data.js に書いてある掲載内容と同じものです（test/settings.mjs が
   突き合わせています）。3つ目はシートのセルに付ける覚え書きです。

   ★空の初期値にしてよいのは、空でも画面が成り立つ項目だけです。
     住所や支払い方法を空で足すと、店主が電話番号だけ直して保存した瞬間に、
     触っていない項目まで空欄として保存され、サイトから消えます。
     店の人には、勝手に消えたようにしか見えません。 */
const LISTED_SETTINGS = [
  ['準備中の帯', '出す',
    '「出す」の間は新規ネット予約を断り、「出さない」を保存すると受け付けます。公開ページの帯や文章は別途更新が必要です。'],
  ['準備中の文言', '準備中：ご予約はまだお受けしていません。掲載内容も仮のものです。',
    '「準備中の帯」を出しているあいだ、画面のいちばん上に出る文です。'],
  ['電話番号', SALON_TEL, '空欄にすると電話ボタンが消えます。'],
  ['営業開始', '09:00', ''],
  ['営業終了', '22:00', ''],
  ['最終受付', '21:00', '最後に施術を始められる時刻です。'],
  ['定休曜日', '',
    '休みにする曜日を「日,水」のように書きます。毎週その曜日が予約できなくなります。'],
  [CANCEL_DEADLINE_KEYS[0], CANCEL_DEADLINE_DAYS_BEFORE,
    'お客様がネットで変更・キャンセルできる期限。1なら前日、2なら2日前です。'],
  [CANCEL_DEADLINE_KEYS[1], CANCEL_DEADLINE_HOUR,
    '上の日の何時までかを、0〜23の数字で書きます（18なら18時まで）。'],
  ['キャッチコピー',
    'イタリア発、東京経由。伝統と研ぎ澄まされた技術が生む、本格バーバーを日常に',
    'トップの大見出しに出ます。'],
  ['お知らせ', '', 'トップの上部に帯で出ます。空欄なら出ません。'],
  ['通知先メール', NOTIFY_EMAIL,
    'ご予約が入ったときに届く先。複数入れるときはカンマで区切ります。'
    + '★空欄にすると、ご予約が入っても誰にも届きません。'],
  /* 2026-08-17 に開設した店のアカウント（ID @070lzhwm）。
     ★いま使っているシートには既にこの行が空で入っているので、この既定値は
       効きません（ensureSettingRows_ は無い行しか足さないため）。
       いまのシートには管理ページから貼ってください。
       効いてくるのは、店主のアカウントへ移ってシートを作り直したときです。 */
  ['LINE友だち追加URL', 'https://line.me/R/ti/p/@070lzhwm',
    'LINE公式アカウントの友だち追加URL。入れると予約完了画面に案内が出ます。空欄にすると案内が消えます。'],
  ['Google口コミURL',
   'https://www.google.com/search?q=ZER01+barber+%26+lounge#lrd=0x602271a6a355aaa1:0x2dade64c4cecb546,3,,,',
   'Googleビジネスプロフィールの「クチコミを書く」URL。'
   + '★これは掲載から割り出した未確認の値です。一度押して投稿欄が出るか確かめてください。'
   + '正式なURLはGoogleビジネスプロフィールの「レビューをリクエスト」にあります'
   + '（https://g.page/r/…/review）。手に入ったら、そちらに貼り替えてください。'],
  ['店の紹介文',
    'ZER01 は毎日を簡単にカッコよくを基盤にフェードや白髪ぼかし、メンズ縮毛矯正、'
    + 'パーマまで幅広く対応するmen\'s専門サロンです。マンツーマン施術でお客様と丁寧に'
    + '向き合い、年齢やライフスタイルに合わせた"長く似合うスタイル"をご提案。'
    + '落ち着いた空間で、髪も気持ちも整う時間を提供します。',
    'トップのキャッチコピーの下に出る、お店の紹介です。'],
  ['こだわり条件',
    ['4席以下の小型サロン', '駐車場あり', '夜19時以降も受付OK',
     '1人のスタイリストが仕上げまで担当', '朝10時前でも受付OK',
     '店頭でのカード支払いOK', 'お子さま同伴OK', 'ドリンクサービスあり',
     '個室あり', '半個室あり', '完全予約制'].join('\n'),
    '1行に1つずつ書いてください。店舗情報の表に「／」でつないで出ます。'],
  ['住所', SALON_ADDRESS, '店舗情報の表と、フッターと、確認メールの末尾に出ます。'],
  ['地図の検索文字列', '茨城県龍ケ崎市中根台1-1-1 ロイヤルヤエ',
    '地図ボタンを押したときに検索させる文字です。部屋番号まで入れると出ないことがあります。'],
  ['アクセス', '龍ケ崎市駅より車5分・バス10分。「中根台二丁目」バス停から徒歩1分。', ''],
  ['道案内',
    '◯お車でお越しの方龍ケ崎市中根台の「ロイヤルヤエ」建物内 002号室が当店です。'
    + 'カーナビ・Googleマップには「龍ケ崎市中根台1-1-1 ロイヤルヤエ」と入力してください。'
    + '※建物の目の前に自社駐車場がございます。'
    + '◯ 公共機関ご利用の方龍ケ崎市駅から久保台方面行きのバスにご乗車ください。'
    + '約10分で「中根台二丁目」バス停に到着します。バス停からは徒歩1分で当店です。',
    '改行するとそのまま改行して出ます。'],
  ['駐車場', '自社駐車場が目の前に2台あります', ''],
  ['支払い方法',
    'Visa／JCB／American Express／Diners Club／現金、カードはタッチ決済のみ',
    'PayPay を入れたときなどは、ここに書き足してください。'],
  ['席数', 'セット面2席',
    '店舗情報の表に出る文字です。同時に受けられる人数は変わりません（コード側の SEATS）。'],
  ['スタッフの肩書き', 'owner', 'スタッフ紹介のお名前の上に出ます。'],
  ['スタッフの経験年数', 6, '「経験6年」と出ます。空欄にすると出ません。'],
  ['スタッフの得意分野',
    ['メンズカット', '白髪ぼかし', 'ホワイトメッシュ', 'フェード', 'バーバーヘア',
     '海外ヘア', '曲がる縮毛矯正', 'ダウンパーマ', '韓国ヘア'].join('\n'),
    '1行に1つずつ書いてください。スタッフ紹介の札になります。'],
  ['スタッフの紹介文',
    '【men\'sヘア全て得意です】イタリア・ミラノでのバーバー技術習得後、'
    + '東京で経験実績を積んできました！上質な技術でお客様のお悩み改善や理想を'
    + '一緒に叶えます！似合う髪がわからない、チャレンジしたいけど不安、'
    + '普段のスタイリングを楽にしたいなどお悩みがある方ぜひ一度お任せください！'
    + '一緒に見つけていきましょう！', ''],
  ['ロゴ画像', '', 'ヘッダーとトップに出るロゴ。管理ページから写真を選べます。'],
  ['スタッフ写真', '', 'スタッフ紹介に出る写真。'],
  ['メイン写真', '', 'トップの一番上に大きく出る写真。'],
  ['事業者名', '',
    'プライバシーポリシーに出ます。お客様の氏名・電話番号をお預かりする以上、'
    + '誰が預かっているのかを書く必要があります。'],
  ['代表者名', '', 'プライバシーポリシーに出ます。'],
  ['問い合わせ先メール', '', '個人情報の開示・削除のご請求先として出ます。'],
  ['プライバシーポリシー制定日', '', '例）2026年8月15日'],
  /* 掲載を止めるかどうかを、勘ではなく数字で決めるための2つです。
     ★初期値は必ず空です。率も掲載料も契約プランごとに違うので、
       こちらで置いた数字が、そのまま「浮いた金額」として画面に出ると
       それは作り話になります。入るまで、金額は1円も出しません。 */
  ['ホットペッパー手数料率（％）', '',
    '予約1件の売上のうち、手数料として引かれる割合。請求明細を見て入れてください。'
    + '入るまで、管理ページの「数字」タブに金額は出ません。'],
  ['ホットペッパー掲載料（月額・円）', '',
    '毎月かかる掲載料。予約が0件でもかかる分です。請求明細を見て入れてください。']
];

/* 「設定」シートに、こちらが知っている項目の行が無ければ、いちばん下に足します。

   列を足す ensureHeaders_ の、行版です。設定シートは項目が縦に並ぶので、
   足す先は右端ではなく下端になります。店の人が自分で足した行は動かしません。

   足りない行があるまま管理ページを開かせてはいけません。管理ページは
   画面にある項目をまとめて保存するので、シートに無い項目まで空欄として
   書き込まれ、触っていない住所や支払い方法がサイトから消えます。 */
function ensureSettingRows_(ss, snapshot) {
  const sheet = ss.getSheetByName(SETTING_SHEET) || ss.insertSheet(SETTING_SHEET);
  if (sheet.getLastRow() === 0) {
    sheet.appendRow(['項目', '内容']);
    sheet.getRange(1, 1, 1, 2).setFontWeight('bold').setBackground('#f3efea');
    sheet.setFrozenRows(1);
    sheet.setColumnWidth(1, 200);
    sheet.setColumnWidth(2, 420);
  }
  const have = {};
  const rows = snapshot ? snapshot.rows : sheet.getLastRow() >= 2
    ? sheet.getRange(2, 1, sheet.getLastRow() - 1, 1).getValues() : [];
  rows.forEach(function (row) { have[String(row[0] == null ? '' : row[0]).trim()] = true; });
  const add = LISTED_SETTINGS.filter(function (r) { return !have[r[0]]; });
  if (!add.length) return 0;

  const from = sheet.getLastRow() + 1;
  sheet.getRange(from, 1, add.length, 2)
    .setValues(add.map(function (r) { return [r[0], r[1]]; }));
  // セルの覚え書き。シートを直接開いた人にも、何を書く欄なのかが分かるように
  add.forEach(function (r, i) {
    if (r[2]) sheet.getRange(from + i, 2).setNote(r[2]);
  });
  return add.length;
}

function メニューを掲載内容に入れ替える() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const warn = 'メニュー・おすすめメニュー・スタイルの3枚を、掲載内容で書き直します。\n\n'
    + '手で足した行や、手で直した価格・所要時間は残りません。\n'
    + '（写真だけは、名前が同じ行から引き継ぎます）\n\n実行してよろしいですか？';

  /* スプレッドシートのメニューから実行したときは、消える前に一度止めます。
     エディタから実行したときは尋ねる相手がいないので、そのまま進みます。 */
  try {
    const ui = SpreadsheetApp.getUi();
    if (ui.alert('シートを入れ替えます', warn, ui.ButtonSet.OK_CANCEL) !== ui.Button.OK) {
      console.log('中止しました。シートは変えていません。');
      return '中止しました。シートは変えていません。';
    }
  } catch (e) { /* エディタ実行時は尋ねられないので、そのまま進みます */ }

  const log = ['シートを掲載内容に入れ替えました。'];

  log.push(replaceKeepingImages_(ss, MENU_SHEET, MENU_HEADERS, 'メニュー名',
    LISTED_MENUS.map(function (r) {
      return { '区分': r[0], 'メニュー名': r[1], '価格': r[2], '所要(分)': r[3],
               '説明': r[4], '画像': MENU_IMAGES[r[0]] || '', '表示': '○' };
    })));

  log.push(replaceKeepingImages_(ss, COUPON_SHEET, COUPON_HEADERS, 'メニュー名',
    LISTED_COUPONS.map(function (r) {
      return { 'メニュー名': r[0], '価格': r[1], '通常価格': '', '所要(分)': r[2],
               '説明': '', '条件': '', '対象': '全員', 'タグ': COUPON_TAGS[r[0]] || '',
               '画像': COUPON_IMAGES[r[0]] || '', '表示': '○' };
    })));

  log.push(replaceKeepingImages_(ss, STYLE_SHEET, STYLE_HEADERS, 'タイトル',
    LISTED_STYLES.map(function (r, i) {
      /* スタイルの写真は掲載から取り込んで assets/style1.jpg 〜 style12.jpg に
         置いてあります。ここを空にすると、入れ替えた瞬間にサイトから写真が
         消えます（サイトはシートを優先するため）。掲載の並び順で対応します。 */
      return { 'タイトル': r[0], '分類': r[1], 'タグ': r[2], '説明': r[3],
               '画像': 'assets/style' + (i + 1) + '.jpg', '表示': '○' };
    })));

  log.push('');
  log.push('・所要(分)は、掲載の予約画面に出ている「施術時間合計（目安）」です。');
  log.push('  掲載の目安であって、この店の実測ではありません。');
  log.push('  実際と違っていたら直してください（ずれると、次のお客様と重なります）。');
  log.push('・価格が空の2件は、掲載で「¥0」と出ているものです。');
  log.push('  無料ではなく「要相談」の意味なので、サイトには「お見積り」と出ます。');

  const text = log.join('\n');
  console.log(text);
  try { SpreadsheetApp.getUi().alert(text); } catch (e) { /* エディタ実行時は出せない */ }
  return text;
}

/** シートの中身を入れ替える。ただし画像の列だけは前の行から引き継ぐ。

    店主がすでに登録した写真を、入れ替えのたびに消してしまわないためです。
    写真を入れ直すには、また1枚ずつ選び直すことになります。
    引き継ぐ先は、keyHeader（メニュー名・タイトル）が一致する行だけです。 */
function replaceKeepingImages_(ss, name, headers, keyHeader, rows) {
  ensureHeaders_(ss, name, headers);
  const before = readSheetRows_(ss, name, headers);
  const images = {};
  before.forEach(function (r) {
    const key = String(r[keyHeader] || '').trim();
    const img = String(r['画像'] || '').trim();
    if (key && img) images[key] = img;
  });

  /* 店主が入れた写真だけを引き継ぎます。

     店主が管理ページから選んだ写真のほうが新しく、意図があります。
     既定で上書きすると、入れ替えるたびに消えて、そのたびに1枚ずつ
     選び直すことになります。

     ★ただし「前にこちらが入れた既定」まで守ってはいけません。
       それをやると、割り当てを直しても入れ替えのたびに古いものが
       生き残ります。実際、眉カットの欄に店のロゴが入ったまま
       引き継がれました。

     見分け方：店主が上げた写真は Googleドライブ（http…）になります。
     こちらの既定は assets/… で、リポジトリの中のファイルです。 */
  let kept = 0;
  rows.forEach(function (r) {
    const key = String(r[keyHeader] || '').trim();
    const before = images[key] || '';
    if (before && /^https?:\/\//.test(before)) { r['画像'] = before; kept++; }
  });

  writeSheetRows_(ss, name, headers, rows);
  return '・' + name + '：入れ替えました（旧' + before.length + '件 → 新' + rows.length + '件）'
    + (kept ? ' ／ 写真' + kept + '件を引き継ぎました' : '');
}

/** こちらが知っている列が見出しに無ければ、右端に足します。

    スタイルの「説明」のように、あとから増えた列があります。先に作られた
    シートには見出しがなく、書いても読み返せない場所に入ってしまいます。
    店の人が自分で足した列は動かしたくないので、消さずに右へ足すだけにします。 */
function ensureHeaders_(ss, name, headers, snapshot) {
  const sheet = ss.getSheetByName(name);
  const last = sheet ? sheet.getLastRow() : 0;
  if (!last) return;   // 作りたてなら writeSheetRows_ が見出しを書く
  /* 幅は sheetHeader_ ではなく、実際に使われている列数で見ます。

     sheetHeader_ は、こちらが知っている列数まで幅を広げて読みます
     （19列のシートに20個の見出しを渡すと、末尾が空の20個を返します）。
     その長さを足す先に使うと、空の列を1つ挟んだ21列目に見出しを書いて
     しまい、20列目が名前の無い列として残ります。 */
  const width = sheet.getLastColumn() || 0;
  const head = snapshot && snapshot.head.length === width ? snapshot.head
    : width ? sheet.getRange(1, 1, 1, width).getValues()[0]
      .map(function (v) { return String(v == null ? '' : v).trim(); }) : [];
  if (name === SHEET_NAME && !validBookingHeaders_(head, { requireCode: true, allowMissing: last < 2 })) {
    throw userFacingError_(BOOKING_HEADERS_ERROR);
  }
  if (!width) return;
  const missing = headers.filter(function (h) { return head.indexOf(h) < 0; });
  if (!missing.length) return;
  sheet.getRange(1, width + 1, 1, missing.length)
    .setValues([missing]).setFontWeight('bold').setBackground('#f3efea');
}

/* ============================================================
   前日リマインドメール（任意）

   使う場合は「トリガー」で
   ・実行する関数 → sendReminders
   ・イベントのソース → 時間主導型
   ・タイプ → 日付ベースのタイマー（例：午後6時〜7時）
   ============================================================ */
const REMINDER_PROGRESS_KEY = 'REMINDER_DELIVERY_PROGRESS';
const REMINDER_PROGRESS_ERROR = '前日通知の送信結果・進捗を確認できません。再送せず、制作担当者へ確認してください。';

function reminderProgress_(props, target) {
  const raw = props.getProperty(REMINDER_PROGRESS_KEY);
  if (!raw) return props.getProperty('REMINDED_DATE') === target ? null : { date: target, sent: [], pending: [] };
  try {
    const progress = JSON.parse(raw);
    if (!progress || !validDateKey_(progress.date) || !Array.isArray(progress.sent)
        || !Array.isArray(progress.pending) || progress.pending.length
        || progress.sent.some(code => typeof code !== 'string' || !/^[A-Z0-9-]{1,20}$/.test(code))
        || new Set(progress.sent.map(codeKey_)).size !== progress.sent.length) throw new Error();
    if (progress.date === target) return progress;
    return props.getProperty('REMINDED_DATE') === target ? null : { date: target, sent: [], pending: [] };
  } catch (error) {
    throw userFacingError_(REMINDER_PROGRESS_ERROR);
  }
}

function saveReminderProgress_(props, progress) {
  const raw = JSON.stringify(progress);
  props.setProperty(REMINDER_PROGRESS_KEY, raw);
  if (props.getProperty(REMINDER_PROGRESS_KEY) !== raw) throw userFacingError_(REMINDER_PROGRESS_ERROR);
}

function reminderRows_(sheet, target, snapshot) {
  snapshot = snapshot || readSheetSnapshot_(sheet, HEADERS);
  const col = colIndex_(sheet, snapshot.head);
  const counts = new Map();
  snapshot.rows.forEach(values => {
    const key = codeKey_(values[col('予約番号')]);
    if (key) counts.set(key, (counts.get(key) || 0) + 1);
  });
  return snapshot.rows.filter(values => !isCancelled_(values[col('状態')])
    && normalizeDate_(values[col('来店日')]) === target).map(values => {
    const code = halfWidth_(values[col('予約番号')]).replace(/^'/, '').trim().toUpperCase();
    const key = codeKey_(code);
    if (!/^[A-Z0-9-]{1,20}$/.test(code) || !key || counts.get(key) !== 1) throw userFacingError_(REMINDER_PROGRESS_ERROR);
    return { code: code, values: values, col: col };
  });
}

function sendReminders() {
  const tomorrow = new Date();
  tomorrow.setDate(tomorrow.getDate() + 1);
  const target = Utilities.formatDate(tomorrow, 'Asia/Tokyo', 'yyyy-MM-dd');
  const codes = withLedgerLock_(function () {
    const props = PropertiesService.getScriptProperties();
    if (!reminderProgress_(props, target)) return [];
    const reservationContext = {};
    const sheet = getSheet_(reservationContext);
    return reminderRows_(sheet, target, reservationContext.snapshot).map(record => record.code);
  });
  let sent = 0;
  let unsent = 0;
  codes.forEach(code => {
    const delivery = withLedgerLock_(function () {
      const props = PropertiesService.getScriptProperties();
      const progress = reminderProgress_(props, target);
      if (!progress || progress.sent.some(previous => codeKey_(previous) === codeKey_(code))) return;
      const reservationContext = {};
      const sheet = getSheet_(reservationContext);
      const record = reminderRows_(sheet, target, reservationContext.snapshot)
        .find(candidate => codeKey_(candidate.code) === codeKey_(code));
      if (!record) return;
      const values = record.values;
      const col = record.col;
      progress.pending.push(code);
      saveReminderProgress_(props, progress);
      return { progress: progress, raw: JSON.stringify(progress), email: values[col('メール')],
        subject: `明日のご予約のご案内（${normalizeTime_(values[col('開始')])}〜）`, body: [
        `${values[col('お名前')]} 様`,
        '',
        '明日のご予約をご案内いたします。お気をつけてお越しください。',
        '',
        `ご予約番号：${values[col('予約番号')]}`,
        `ご来店日時：${target} ${normalizeTime_(values[col('開始')])}〜`,
        `メニュー　：${values[col('メニュー')]}`,
        `ご担当　　：${values[col('担当')]}`,
        '',
        'ご都合が変わられた場合は、予約確認ページまたは店舗へのご連絡にてお知らせください。',
        `ご予約の確認・変更・キャンセル：${reservationPageUrl_(values[col('予約番号')])}`,
        '',
        `${SALON_NAME}`,
        salonSignature_()
      ].filter(Boolean).join('\n') };
    });
    if (!delivery) return;
    const status = mailCustomer_(delivery.email, delivery.subject, delivery.body);
    withLedgerLock_(function () {
      const props = PropertiesService.getScriptProperties();
      if (props.getProperty(REMINDER_PROGRESS_KEY) !== delivery.raw) throw userFacingError_(REMINDER_PROGRESS_ERROR);
      const progress = delivery.progress;
      if (status === '送信処理受付') { sent++; progress.sent.push(code); }
      else unsent++;
      progress.pending = [];
      saveReminderProgress_(props, progress);
    });
  });
  console.log(`リマインド送信処理受付: ${sent}件、未送信: ${unsent}件（対象日 ${target}）`);
}

/* ============================================================
   動作確認用：サイトを触らずに1件テスト登録する
   ============================================================ */
function testReserve() {
  const sampleDate = Utilities.formatDate(new Date(Date.now() + 7 * 86400 * 1000), 'Asia/Tokyo', 'yyyy-MM-dd');
  return withLedgerLock_(function () {
    return doReserve_(getSheet_(), {
      code: 'LM-TEST1',
      createdAt: new Date().toISOString(),
      date: sampleDate, time: '11:00', endTime: '12:10', totalMinutes: 70,
      menus: [{ name: "【清潔感と品が続く】men's骨格補正カット＋眉カット" }],
      staffId: SALON_STAFF_ID, staffName: SALON_STAFF_NAME, nominationFee: 0, totalPrice: 6900,
      customer: {
        name: 'テスト 太郎', kana: 'テスト タロウ',
        tel: '09000000000', email: 'test@example.com',
        visit: '初めて', request: 'これはテストです'
      }
    });
  });
}

/* ============================================================
   台帳の毎日バックアップ（推奨）

   使う場合は「トリガー」で
   ・実行する関数 → dailyBackup
   ・イベントのソース → 時間主導型
   ・タイプ → 日付ベースのタイマー（例：午前2時〜3時）

   曜日ごとに1部、合計7部の写しをドライブに置き、
   翌週の同じ曜日に古いほうを捨てて置き直します。
   台帳は顧客名簿そのものなので、誤って消しても
   最大7日前までの姿に戻せるようにしておきます。
   ============================================================ */
const BACKUP_RECORD_ERROR = '新しいバックアップの記録を確認できません。古い控えは削除していません。';
const BACKUP_SOURCE_ERROR = '予約台帳を確認できません。古いバックアップは削除していません。制作担当者へ連絡してください。';

function dailyBackup() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(0)) throw userFacingError_('処理中のためバックアップを作成できませんでした。再実行してください。');
  try {
    const sheet = SpreadsheetApp.getActiveSpreadsheet();
    const day = ['日', '月', '火', '水', '木', '金', '土'][new Date().getDay()];
    const properties = PropertiesService.getScriptProperties();
    const ledger = sheet.getSheetByName(SHEET_NAME);
    if (!ledger || !ledger.getLastRow() || !validBookingHeaders_(sheetHeader_(ledger, []), { requireCode: true })) {
      throw userFacingError_(BACKUP_SOURCE_ERROR);
    }
    if (properties.getProperty(BOOKING_EMAIL_ENABLED) === 'true' || sheet.getSheetByName(BOOKING_EMAIL_SHEET)) {
      readBookingEmailJobs_(bookingEmailSheet_(sheet));
    }
    const key = 'BACKUP_' + sheet.getId() + '_' + day;
    const oldId = properties.getProperty(key);
    const copy = DriveApp.getFileById(sheet.getId()).makeCopy(sheet.getName() + ' バックアップ（' + day + '）');
    const copyId = copy.getId();
    if (typeof copyId !== 'string' || !copyId.trim() || copyId !== copyId.trim() || copyId === sheet.getId()) {
      throw userFacingError_(BACKUP_RECORD_ERROR);
    }
    properties.setProperty(key, copyId);
    if (properties.getProperty(key) !== copyId) throw userFacingError_(BACKUP_RECORD_ERROR);
    if (oldId && oldId !== sheet.getId() && oldId !== copyId) {
      DriveApp.getFileById(oldId).setTrashed(true);
    }
  } finally {
    lock.releaseLock();
  }
}

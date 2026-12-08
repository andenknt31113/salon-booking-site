/* ============================================================
 *  予約確認・キャンセル（お客様向け）
 * ============================================================ */

let filterCode = '';
/* 直前に照会したご予約。別端末から日時変更するときに使います */
let lastLookup = null;
let lookupVersion = 0;
const pendingBookingActions = new Set();

/* この端末の記録は status:'cancelled'、照会結果は status:'キャンセル' と、
   出どころで言葉が違います。片方だけを見ていると、キャンセル済みの
   ご予約に「キャンセルする」を出してしまうので、1か所で吸収します。 */
function isCancelled(r) {
  return r.status === 'cancelled' || r.status === 'キャンセル';
}

function isUnconfirmed(reservation) {
  return pendingBookingActions.has(normalizeCode(reservation.code))
    || reservation.deliveryState === 'unknown' || reservation.delivered === false;
}

function checkBookingAction(code, fromLookup = false) {
  const pending = pendingBookingActions.has(normalizeCode(code));
  const message = pending
    ? `キャンセルを送信しています。予約番号 ${code}。画面を閉じた場合も、この番号で最新の状態をご確認ください。`
    : '店舗の受付結果が未確認です。変更・取消や予約の取り直しの前に、最新の状態をご確認ください。';
  return `<p class="booking-detail">${esc(message)}</p>`
    + (pending ? `<button class="btn btn-ghost btn-sm" type="button" data-${fromLookup ? 'lookup-cancel' : 'cancel'}="${esc(code)}" disabled>送信中…</button>` : '')
    + `<button class="btn btn-outline btn-sm" type="button" data-check-booking="${esc(code)}">この予約番号で受付結果を確認する</button>`;
}

function markBookingUnconfirmed(code, tel) {
  const cached = Store.find(code);
  const phoneDigits = value => normalizeTel(value || '').replace(/\D/g, '');
  const record = cached && (tel === undefined || phoneDigits(cached.customer?.tel) === phoneDigits(tel))
    ? cached : null;
  if (record) Store.replace(code, { delivered: false, deliveryState: 'unknown', deliveryError: '' });
  if (lastLookup && normalizeCode(lastLookup.code) === normalizeCode(code)) {
    lastLookup = { ...lastLookup, delivered: false, deliveryState: 'unknown' };
  }
  refreshView(true);
  return record;
}

function restoreBookingDelivery(code, record, lookup) {
  if (record) Store.replace(code, { delivered: record.delivered,
    deliveryState: record.deliveryState, deliveryError: record.deliveryError });
  if (lookup && lastLookup && normalizeCode(lastLookup.code) === normalizeCode(code)) {
    lastLookup = { ...lastLookup, delivered: lookup.delivered,
      deliveryState: lookup.deliveryState, deliveryError: lookup.deliveryError };
  }
  refreshView(true);
}

/** 予約の終わりの時刻（分）。endTime が無い古い記録は開始時刻で代用する */
function endMinutes(r) {
  const end = toMinutes(r.endTime || '');
  return Number.isFinite(end) ? end : toMinutes(r.time);
}

/* 予約が過去のものか。
   施術中はまだ「過去」ではありません。開始時刻で切ると、10時のご予約が
   10時5分には「ご来店済み」に変わり、席に座っている方に
   「ご感想を書く」を出すことになります。終わりの時刻で判定します。 */
function isPast(r) {
  const dt = fromKey(r.date);
  dt.setMinutes(endMinutes(r));
  return dt.getTime() < Date.now();
}

/* 変更・キャンセルの受付期限。設定は data.js の business.cancelDeadline。
   ここを通っても、Apps Script 側でもう一度確認します
   （期限の直前にページを開いたまま、しばらくして押された場合のため）。 */
function deadlineOf(dateKey) {
  const rule = SALON.business.cancelDeadline || { daysBefore: 1, hour: 18 };
  const d = fromKey(dateKey);
  d.setDate(d.getDate() - rule.daysBefore);
  d.setHours(rule.hour, 0, 0, 0);
  return d;
}
/* deadlineLabel() は common.js にあります（予約ページ・FAQ でも使うため） */

/* 店舗の台帳が「もう期限切れです」と答えたご予約。
   端末の時計は数分ずれていることがあり、こちらの計算では期限内に見えます。
   一度断られたのに同じボタンが残っていると、お客様は何度でも押します。
   台帳の答えのほうが正しいので、覚えておいて押せなくします。 */
const refusedByDeadline = new Set();

/** 変更・キャンセルができるか */
function isCancellable(r) {
  if (isUnconfirmed(r) || isCancelled(r) || isPast(r)) return false;
  if (refusedByDeadline.has(normalizeCode(r.code))) return false;
  return Date.now() < deadlineOf(r.date).getTime();
}

/* 押せなくなった理由を、そのとおりに伝えます。
   どの場合も「期限を過ぎました」と出すのは事実と違いますし、
   すでにキャンセル済みの方に電話をかけさせることになります。 */
function stopReasonText(r) {
  if (isUnconfirmed(r)) {
    return '店舗の受付結果が未確認です。この予約番号で最新の状態を確認してから、変更・キャンセルしてください。';
  }
  if (isCancelled(r)) {
    return 'このご予約は、すでにキャンセルを承っております。';
  }
  if (isPast(r)) {
    return 'このご予約は、ご来店の日時を過ぎています。';
  }
  return `恐れ入ります。ネットでの変更・キャンセルの受付は${deadlineLabel()}までとなっております。\n`
    + `お手数ですが${contactWay()}`;
}

/* 金額が決まっていないご予約の書き方。
   カウンセリングでお見積りするメニューや、店が電話で受けて価格欄を
   空けたままの予約があります。そこで「¥0」と出すと無料だと読めてしまうので、
   サイトの他の場所と同じ「お見積り」に揃えます。 */
/* 名前は totalDisplay。reserve.js にも同じ役目の totalText がありますが、
   あちらは選択中のメニューから計算するもので、引数の取り方が違います。
   同じ名前にすると、あとで1つのページに両方を読み込んだときに
   静かに片方が消えます。 */
function totalDisplay(r) {
  if (r.totalLabel) return esc(r.totalLabel);
  return r.totalPrice ? esc(yen(r.totalPrice)) : 'お見積り';
}
function totalLine(r) {
  return `<p class="booking-detail">合計：<strong>${totalDisplay(r)}</strong>`
    + `（${r.totalPrice ? '税込・' : ''}約${formatDuration(r.totalMinutes)}）</p>`;
}

/* 日時変更の受け渡し（CHANGE_KEY は common.js で定義） */
function startChange(reservation) {
  /* 期限を過ぎたご予約を変更画面へ送ってはいけません。
     日時を選び直し、お名前と電話番号まで確かめた最後の最後で断られます。
     開いたまま期限をまたいだ画面から押されることがあるので、ここで止めます。 */
  if (!isCancellable(reservation)) {
    alert(stopReasonText(reservation));
    refreshView(true);
    return;
  }
  try {
    sessionStorage.setItem(CHANGE_KEY, JSON.stringify(reservation));
  } catch (e) {
    alert('この設定では日時変更をご利用いただけません。お手数ですが店舗までご連絡ください。');
    return;
  }
  location.href = 'reserve.html?change=1';
}

function changeBtn(code) {
  return `<button class="btn btn-outline btn-sm" type="button" data-change="${esc(code)}">日時を変更する</button>`;
}

/* 送信中であることを見せる。
   スマホの電波が細いと応答まで数秒かかります。押しても何も変わらないと
   「効いていない」と読んで何度も押され、そのあいだに画面を閉じられます。 */
function busy(btn, on, label) {
  btn.disabled = on;
  if (on) {
    btn.dataset.label = btn.textContent;
    btn.textContent = '送信中…';
  } else {
    btn.textContent = btn.dataset.label || label;
  }
}

/* ご予約の今の状態を表す札。
   この端末の記録から描くカード（bookingCard）と、予約番号で照会した結果
   （renderLookupResult）の両方に出ます。同じ札を2か所に書き写していたころは、
   片方だけ言い方を直すと、同じご予約が画面によって違う状態に見えました。 */
function statusChipHtml(r) {
  if (isUnconfirmed(r)) return '<span class="status-chip is-unconfirmed">受付未確認</span>';
  if (isCancelled(r)) return '<span class="status-chip is-cancelled">キャンセル済み</span>';
  if (isPast(r)) return '<span class="status-chip is-past">過去の予約</span>';
  return '<span class="status-chip">予約確定</span>';
}

const SAFE_MENU_ID_PATTERN = /^[A-Za-z0-9_-]{1,40}$/;

function safeGoogleReviewUrl() {
  const raw = typeof SALON !== 'undefined' && typeof SALON.googleReviewUrl === 'string'
    ? SALON.googleReviewUrl.trim() : '';
  if (!raw) return '';
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'https:' ? parsed.href : '';
  } catch (e) {
    return '';
  }
}

/* 前回と同じメニューで1タップ再予約するための遷移先を組み立てる。
   個人情報（名前・電話番号）はURLに載せず、メニューIDと rebook=1 のみ渡す。 */
function rebookUrl(r) {
  if (!r || (typeof SALON !== 'undefined' && SALON.draft)) return '';
  const coupons = typeof SALON !== 'undefined' && Array.isArray(SALON.coupons) ? SALON.coupons : [];
  const items = typeof allMenuItems === 'function' ? allMenuItems() : [];
  let couponId = '';
  const menuIds = [];
  const pushMenu = id => {
    if (id && !menuIds.includes(id)) menuIds.push(id);
  };
  const matchCatalog = (id, name) => {
    const byCouponId = id ? coupons.find(c => c.id === id) : null;
    if (byCouponId) return { kind: 'coupon', id: byCouponId.id };
    const byItemId = id ? items.find(m => m.id === id) : null;
    if (byItemId) return { kind: 'menu', id: byItemId.id };
    if (name) {
      const byCouponName = coupons.find(c => c.title === name);
      if (byCouponName) return { kind: 'coupon', id: byCouponName.id };
      const byItemName = items.find(m => m.name === name);
      if (byItemName) return { kind: 'menu', id: byItemName.id };
    }
    return null;
  };

  if (Array.isArray(r.menus) && r.menus.length) {
    for (const m of r.menus) {
      if (!m || typeof m !== 'object') continue;
      const rawId = typeof m.id === 'string' && SAFE_MENU_ID_PATTERN.test(m.id.trim()) ? m.id.trim() : '';
      const rawName = typeof m.name === 'string' ? m.name.trim() : '';
      const matched = matchCatalog(rawId, rawName);
      if (matched) {
        if (matched.kind === 'coupon' && !couponId) couponId = matched.id;
        else if (matched.kind === 'menu') pushMenu(matched.id);
      } else if (rawId) {
        // 掲載終了・変更済みでも予約画面で丁寧に案内できるようIDを引き継ぐ
        pushMenu(rawId);
      }
    }
  } else if (typeof r.menuText === 'string' && r.menuText.trim()) {
    const parts = r.menuText.split(/\s*[\/／]\s*/).map(s => s.trim()).filter(Boolean);
    for (const name of parts) {
      const matched = matchCatalog('', name);
      if (!matched) continue;
      if (matched.kind === 'coupon' && !couponId) couponId = matched.id;
      else if (matched.kind === 'menu') pushMenu(matched.id);
    }
  }

  if (!couponId && !menuIds.length) return '';
  const params = new URLSearchParams();
  if (couponId) params.set('coupon', couponId);
  for (const id of menuIds) params.append('menu', id);
  params.set('rebook', '1');
  return 'reserve.html?' + params.toString();
}

function bookingCard(r) {
  const cancelled = isCancelled(r);
  const past = isPast(r);
  const chip = statusChipHtml(r);

  // ご来店後は、前回と同じ内容での再予約とGoogleの口コミ投稿ページをご案内する
  const rebookHref = (past && !cancelled && !isUnconfirmed(r)) ? rebookUrl(r) : '';
  const rebookLink = rebookHref
    ? `<a class="btn btn-outline btn-sm" href="${esc(rebookHref)}" data-rebook="${esc(r.code)}">前回と同じ内容で予約</a>`
    : '';
  const googleReviewUrl = safeGoogleReviewUrl();
  const reviewLink = (past && !cancelled && !isUnconfirmed(r) && googleReviewUrl)
    ? `<a class="btn btn-ghost btn-sm" href="${esc(googleReviewUrl)}" target="_blank" rel="noopener noreferrer" data-review="${esc(r.code)}">Googleで口コミを書く</a>`
    : '';

  const actions = isUnconfirmed(r)
    ? checkBookingAction(r.code)
    : isCancellable(r)
    ? changeBtn(r.code)
      + `<button class="btn btn-ghost btn-sm" type="button" data-cancel="${esc(r.code)}">この予約をキャンセルする</button>`
    : (!cancelled && !past)
      ? `<p style="font-size:12px;color:var(--ink-3);">※ネットでの変更・キャンセルは${deadlineLabel()}までです。お手数ですが${contactWay({ html: true })}</p>`
      : rebookLink + reviewLink;

  return `
    <article class="booking-card ${cancelled ? 'is-cancelled' : ''}">
      <div class="booking-head">
        ${chip}
        <span class="booking-code">予約番号 ${esc(r.code)}</span>
      </div>
      <p class="booking-when">${formatDateJa(r.date)} ${esc(r.time)}〜${esc(r.endTime || '')}</p>
      <p class="booking-detail">ご担当：${esc(r.staffName)}${r.nominationFee > 0 ? `（指名料 ${yen(r.nominationFee)}）` : ''}</p>
      <p class="booking-detail">メニュー：${r.menus.map(m => esc(m.name)).join(' ／ ')}</p>
      ${totalLine(r)}
      ${r.customer.request ? `<p class="booking-detail">ご要望：${esc(r.customer.request)}</p>` : ''}
      <div class="booking-actions">${actions}</div>
    </article>`;
}

/* この端末に記録が無い方の行き止まりを作らない。
   機種変更や、ご家族の端末から予約された方がここに来ます。
   「ありません」だけで終わらせると、確かめる手立てが無くなります。 */
function noRecordHint() {
  return SALON.reservationEndpoint
    ? '別の端末でご予約された場合も、'
      + '<a href="#lookup-box" style="text-decoration:underline">予約番号と電話番号で確認できます</a>。'
    : `お手数ですが${contactWay({ html: true })}`;
}

function render() {
  let list = Store.all();
  const storeWarning = $('#store-warning');
  if (storeWarning) storeWarning.hidden = !Store.readProblem;
  /* 絞り込みは、記録が1件しかない方には要りません。
     出しておくと「番号を入れないと見られないのか」と読ませてしまいます。
     絞り込み中は、解除できるように必ず出したままにします。 */
  const box = $('#search-box');
  if (box) box.hidden = !filterCode && list.length < 2;
  /* この端末に記録が1件も無い方には、「過去・キャンセル」の欄と一覧の但し書きを
     出しません。「ありません」の箱が2つ続き、同じ案内が3回並ぶと、
     いちばん使ってほしい確認の欄が埋もれます。
     控えを読めなかったときは、無いのか読めないのかを伝えるために残します。 */
  const noRecords = !list.length && !filterCode && !Store.readProblem;
  const pastSection = $('#past-bookings');
  if (pastSection) pastSection.hidden = noRecords;
  const savedNote = $('#saved-bookings-note');
  if (savedNote) savedNote.hidden = noRecords;
  if (filterCode) {
    list = list.filter(r => normalizeCode(r.code).includes(normalizeCode(filterCode)));
  }

  const upcoming = list.filter(r => !isPast(r) && !isCancelled(r))
    .sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time));
  const past = list.filter(r => isPast(r) || isCancelled(r))
    .sort((a, b) => (b.date + b.time).localeCompare(a.date + a.time));

  $('#upcoming-list').innerHTML = upcoming.length
    ? upcoming.map(bookingCard).join('')
    : `<div class="empty-state">
         ${filterCode
           ? 'ご指定の予約番号は、この端末の記録の中には見つかりませんでした。'
           : Store.readProblem ? 'この端末の控えを確認できません。'
           : noRecords ? 'この端末に、ご予約の記録はありません。'
           : 'この端末に、これからのご予約の記録はありません。'}
         <br />${noRecordHint()}
       </div>`;

  /* 絞り込み中に「過去のご予約はありません」とだけ出すと、
     打った番号のご予約そのものが無いように読めます。 */
  $('#past-list').innerHTML = past.length
    ? past.map(bookingCard).join('')
    : `<div class="empty-state">${filterCode
        ? 'ご指定の予約番号は、この端末の記録の中には見つかりませんでした。'
        : Store.readProblem ? '過去の控えを確認できません。'
        : '過去のご予約はありません。'}</div>`;
}

/* 手続きを受け付けたことを伝える場所。
   キャンセルすると、カードは「これからのご予約」から
   「過去・キャンセルのご予約」へ移ります。押した場所から消えるだけだと
   「効かなかった」とも「消えてしまった」とも読めるので、言葉で伝えます。 */
function preferredScrollBehavior() {
  return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches
    ? 'auto' : 'smooth';
}

function showFlash(msg) {
  const el = $('#flash');
  if (!el) return;
  el.textContent = msg;
  el.style.display = 'block';
  el.scrollIntoView({ behavior: preferredScrollBehavior(), block: 'center' });
}
/* 次の手続きを始めるときは消します。
   1件目のキャンセルが通ったあと2件目が送れなかったのに、
   「承りました」が画面に残っていると、2件とも済んだと読めてしまいます。 */
function clearFlash() {
  const el = $('#flash');
  if (el) el.style.display = 'none';
}

function confirmCancellation(reservation) {
  if (document.querySelector('.booking-cancel-dialog')) return Promise.resolve(false);
  const description = `予約番号 ${reservation.code}\n${formatDateJa(reservation.date)} ${reservation.time}〜${reservation.endTime || ''}\n`
    + `${reservation.menuText || (reservation.menus || []).map(menu => menu.name).join(' / ')}\n\n`
    + 'この予約をキャンセルします。この操作は取り消せません。';
  const dialog = document.createElement('dialog');
  if (typeof dialog.showModal !== 'function') return Promise.resolve(confirm(description));
  dialog.className = 'booking-cancel-dialog';
  dialog.setAttribute('aria-labelledby', 'booking-cancel-title');
  dialog.setAttribute('aria-describedby', 'booking-cancel-description');
  dialog.innerHTML = '<h2 id="booking-cancel-title">予約のキャンセル確認</h2>'
    + '<p id="booking-cancel-description"></p>'
    + '<div class="booking-cancel-actions"><button type="button" class="btn btn-outline" value="back" autofocus>予約を残して戻る</button>'
    + '<button type="button" class="btn btn-dark" value="confirm">キャンセルを確定する</button></div>';
  dialog.querySelector('p').textContent = description;
  dialog.querySelectorAll('button').forEach(button => button.addEventListener('click', () => dialog.close(button.value)));
  return new Promise(resolve => {
    dialog.addEventListener('close', () => {
      const confirmed = dialog.returnValue === 'confirm';
      dialog.remove();
      resolve(confirmed);
    }, { once: true });
    document.body.append(dialog);
    dialog.showModal();
  });
}

/* ============================================================
 *  予約番号 + 電話番号での照会
 * ============================================================ */
function renderLookupResult(r) {
  const cancelled = isCancelled(r);
  const past = isPast(r);
  const canCancel = isCancellable(r);
  const chip = statusChipHtml(r);
  const rebookHref = (past && !cancelled && !isUnconfirmed(r)) ? rebookUrl(r) : '';

  $('#lookup-result').innerHTML = `
    <article class="booking-card ${cancelled ? 'is-cancelled' : ''}">
      <div class="booking-head">
        ${chip}
        <span class="booking-code">予約番号 ${esc(r.code)}</span>
      </div>
      <p class="booking-when">${formatDateJa(r.date)} ${esc(r.time)}〜${esc(r.endTime || '')}</p>
      <p class="booking-detail">${esc(r.name)} 様</p>
      <p class="booking-detail">メニュー：${esc(r.menuText)}</p>
      <p class="booking-detail">ご担当：${esc(r.staffName)}</p>
      ${totalLine(r)}
      ${isUnconfirmed(r) ? `<div class="booking-actions">${checkBookingAction(r.code, true)}</div>` : canCancel
        ? `<div class="booking-actions">
             ${changeBtn(r.code)}
             <button class="btn btn-ghost btn-sm" type="button" data-lookup-cancel="${esc(r.code)}">この予約をキャンセルする</button>
           </div>`
        : (!cancelled && !past)
          ? `<p style="font-size:12px;color:var(--ink-3);margin-top:12px;">※ネットでの変更・キャンセルは${deadlineLabel()}までです。${contactWay({ html: true })}</p>`
          : rebookHref
            ? `<div class="booking-actions"><a class="btn btn-outline btn-sm" href="${esc(rebookHref)}" data-rebook="${esc(r.code)}">前回と同じ内容で予約</a></div>`
            : ''}
    </article>`;
}

/* いま画面に出ている「押せる／押せない」を1本の文字列にしたもの。
   毎分まるごと描き直すと、読んでいる途中で画面が跳ねます。
   中身が変わったときだけ描き直すための目印です。 */
function viewSignature() {
  const of = r => `${r.code}/${isCancelled(r) ? 1 : 0}${isPast(r) ? 1 : 0}${isCancellable(r) ? 1 : 0}${isUnconfirmed(r) ? 1 : 0}`;
  return filterCode + '|' + Store.all().map(of).join(',')
    + '|' + (lastLookup ? of(lastLookup) : '');
}
let shownSignature = '';

/* 画面を開いたまま時間が過ぎたときに、描き直します。

   スマホは、ほかの用事のあいだ画面をそのまま残します。夕方5時に開いた
   この画面を夜に見ると、受付期限（前日18時）を過ぎたご予約に
   「キャンセルする」「日時を変更する」が並んだままです。
   押せば店舗側で断られますが、それは押してみるまで分かりません。

   予約ページ（reserve.js）と同じ考え方です。あちらは空き状況を取り直すため
   5分ごとですが、こちらは手元の時計を見るだけなので毎分見直します。 */
function refreshView(force) {
  const sig = viewSignature();
  if (!force && sig === shownSignature) return;
  shownSignature = sig;
  render();
  if (lastLookup) renderLookupResult(lastLookup);
}

function syncLookupRecord(reservation, tel) {
  if (pendingBookingActions.has(normalizeCode(reservation.code))) return;
  const records = Store.all();
  const digits = value => normalizeTel(value || '').replace(/\D/g, '');
  const record = records.find(item => normalizeCode(item.code) === normalizeCode(reservation.code)
    && digits(item.customer?.tel) && digits(item.customer.tel) === digits(tel));
  if (!record) return;
  const { date, time, endTime, totalMinutes, staffName, totalPrice } = reservation;
  if (record.totalPrice !== totalPrice) record.totalLabel = '';
  Object.assign(record, { date, time, endTime, totalMinutes, staffName, totalPrice,
    status: isCancelled(reservation) ? 'cancelled' : 'reserved',
    delivered: true, deliveryState: 'confirmed', deliveryError: '' });
  Store.save(records);
}

async function doLookup() {
  const btn = $('#lookup-btn');
  if (btn.disabled) return;
  /* 日本語入力のまま打つと「LM-」が「ＬＭー」になります。
     番号は合っているので、直してから照会します。 */
  const code = normalizeCode($('#lookup-code').value);
  const tel = normalizeTel($('#lookup-tel').value);
  $('#lookup-tel').value = tel;
  const err = $('#lookup-error');

  err.style.display = 'none';
  lastLookup = null;
  $('#lookup-result').innerHTML = '';

  if (!code || !tel) {
    err.textContent = 'ご予約番号とお電話番号の両方をご入力ください。';
    err.style.display = 'block';
    return;
  }

  btn.disabled = true;
  btn.textContent = '確認中…';
  const version = ++lookupVersion;
  let res;
  try {
    res = await lookupReservation(code, tel);
  } catch (e) {
    res = { ok: false, error: '予約内容を確認できませんでした。通信状況をご確認のうえ、もう一度お試しください。' };
  } finally {
    btn.disabled = false;
    btn.textContent = 'ご予約を確認する';
  }
  if (version !== lookupVersion) return;

  if (!res.ok) {
    /* 「見つかりませんでした」だけで終わらせると、そこで手が止まります。
       番号の控えのありかと、連絡先まで書いておきます。
       お電話で予約された方は、そもそもここでは引けません。 */
    lastLookup = null;
    err.innerHTML = esc(res.error || 'ご予約が見つかりませんでした。')
      + '<br />ご予約番号は、ご予約完了画面と自動返信メールに記載しております。'
      + '<br />お分かりにならない場合は、' + contactWay({ html: true });
    err.style.display = 'block';
    return;
  }
  /* 照会に使った電話番号を控えます。
     このあとキャンセルや日時変更で本人確認に使いますが、入力欄から
     読み直すと、お客様が欄を消したり打ち直したりしたときに
     「ご予約が確認できませんでした」になり、理由が分かりません。 */
  lastLookup = { ...res.reservation, lookupTel: tel };
  syncLookupRecord(res.reservation, tel);
  refreshView(true);
}

/* メールのリンク（mypage.html?code=LM-8F3K2）から開いた方の予約番号。
   メールアプリの中の画面は、予約したブラウザの控えを読めません。
   同じスマホでも「記録はありません」になり、メールへ戻って番号を写すことになります。
   番号だけ受け取って欄へ入れておきます。電話番号は本人確認なので、URLでは受け取りません。
   番号として読めないものは使いません。 */
const LINKED_CODE_PATTERN = /^(?=.*[A-Za-z0-9])[A-Za-z0-9-]{1,20}$/;
function linkedCode(search) {
  let value = '';
  try { value = new URLSearchParams(search || '').get('code') || ''; } catch (e) { return ''; }
  value = toHalfWidth(value).trim().toUpperCase();
  return LINKED_CODE_PATTERN.test(value) ? value : '';
}

document.addEventListener('DOMContentLoaded', () => {
  refreshView(true);
  const linked = linkedCode(location.search);
  /* 番号はアドレス欄と履歴に残しません。画面を人に見せたり、
     アドレスを写して送ったりしたときに、番号まで渡さないためです。 */
  if (linked) {
    try { history.replaceState(null, '', location.pathname + location.hash); } catch (e) { /* noop */ }
  }
  /* この端末に同じご予約の控えがあれば、一覧にもう出ています。欄へは入れません。 */
  const known = Store.all().some(reservation => normalizeCode(reservation.code) === normalizeCode(linked));
  const needsLookup = !!linked && !known && !!SALON.reservationEndpoint;
  const hasUpcoming = Store.all().some(reservation => !isPast(reservation) && !isCancelled(reservation));
  if ((!hasUpcoming || needsLookup) && $('#saved-bookings-title') && $('#lookup-box')) {
    $('#saved-bookings-title').before($('#lookup-box'));
    document.body.classList.add('lookup-first');
  }
  if (needsLookup) {
    $('#lookup-code').value = linked;
    const note = $('#lookup-prefill-note');
    if (note) {
      note.textContent = `メールの予約番号 ${linked} を入力しました。ご予約時のお電話番号を入れて、確認してください。`;
      note.hidden = false;
    }
  }

  /* 受付期限の案内。期限も連絡先も設定で変わるので、まるごとここで組み立てます。
     電話番号が空のときに「までお電話ください」だけが残る、という出方をさせません。 */
  const renderDeadlineNote = () => {
    const help = $('#reservation-help-contact');
    if (help) help.innerHTML = contactWay({ html: true });
    const note = $('#deadline-note');
    if (!note) return;
    note.innerHTML = `ネットでの変更・キャンセルは<b>${deadlineLabel()}まで</b>です。`
      + `それ以降は、お手数ですが${contactWay({ html: true })}`;
  };
  renderDeadlineNote();

  /* 連絡先は、店が管理ページ（設定シート）から変えられます。
     ここで読み直さないと、番号を変えた翌日から、このページだけが
     古い番号で「お電話ください」と案内し続けます。
     期限を過ぎたお客様が最後に頼る場所なので、ここが古いと行き止まりです。 */
  Catalog.load().then(() => {
    renderDeadlineNote();
    refreshView(true);
  });

  $('#search-btn').addEventListener('click', () => {
    filterCode = $('#search-code').value.trim();
    refreshView(true);
  });
  $('#search-code').addEventListener('keydown', e => {
    if (e.key === 'Enter') $('#search-btn').click();
  });
  $('#clear-btn').addEventListener('click', () => {
    filterCode = '';
    $('#search-code').value = '';
    refreshView(true);
  });

  // 照会フォーム
  $('#lookup-btn').addEventListener('click', doLookup);
  document.addEventListener('click', async event => {
    const button = event.target.closest('[data-check-booking]');
    if (!button || $('#lookup-btn').disabled) return;
    const code = button.dataset.checkBooking;
    const reservation = Store.find(code)
      || (lastLookup && normalizeCode(lastLookup.code) === normalizeCode(code) ? lastLookup : null);
    if (!reservation) return;
    $('#lookup-code').value = code;
    $('#lookup-tel').value = reservation.customer?.tel || reservation.lookupTel || '';
    $('#lookup-box').scrollIntoView({ behavior: preferredScrollBehavior(), block: 'start' });
    if ($('#lookup-tel').value) await doLookup();
    else $('#lookup-tel').focus();
  });
  /* 予約番号の欄でも Enter で照会します。
     番号を打ったあと、そのまま確定キー（改行）を押す方がいます。
     電話番号の欄だけに付けておくと、その方は何も起きない画面を見ます。 */
  $('#lookup-code').addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.isComposing) doLookup();
  });
  $('#lookup-tel').addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.isComposing) doLookup();
  });
  /* 受信先が未設定のあいだは照会が使えません。
     ここで止めたままにすると、この端末に記録が無い方の行き止まりになるので、
     連絡先を必ず添えます。 */
  if (!SALON.reservationEndpoint) {
    $('#lookup-box').innerHTML =
      '<p class="empty-state" style="padding:20px;">'
      + 'ご予約番号での照会は、オンライン受付の準備が整い次第ご利用いただけます。<br />'
      + 'お急ぎの場合は、' + contactWay({ html: true })
      + '</p>';
  }

  // 照会結果からのキャンセル（電話番号の一致を店舗側でも確認します）
  document.addEventListener('click', async e => {
    const btn = e.target.closest('[data-lookup-cancel]');
    if (!btn || btn.disabled) return;
    const code = btn.dataset.lookupCancel;
    if (!lastLookup || lastLookup.code !== code) {
      alert('ご予約が見つかりませんでした。お手数ですが、もう一度照会してください。');
      return;
    }
    /* 期限をまたいで開いたままの画面から押されることがあります。
       「この操作は取り消せません」と念を押したうえで断るのは、
       お客様にとっていちばん分かりにくい断り方です。先に見ます。 */
    if (!isCancellable(lastLookup)) {
      alert(stopReasonText(lastLookup));
      refreshView(true);
      return;
    }
    const r = lastLookup;
    /* 何をキャンセルするのかを書きます。
       ご予約が複数ある方が、番号だけを見て取り違えないためです。 */
    const ok = await confirmCancellation(r);
    if (!ok) return;
    if (lastLookup !== r || !isCancellable(r)) {
      refreshView(true);
      showFlash('予約情報が更新されたか、受付期限を過ぎました。最新の内容をご確認ください。');
      return;
    }

    clearFlash();
    busy(btn, true);
    pendingBookingActions.add(normalizeCode(code));
    const originalReceipt = markBookingUnconfirmed(code, r.lookupTel);
    let res;
    try {
      res = await sendToEndpoint({ type: 'cancel', code, tel: r.lookupTel,
        fromDate: r.date, fromTime: r.time });
    } catch (err) {
      res = { ok: false };
    } finally {
      lookupVersion++;
      pendingBookingActions.delete(normalizeCode(code));
      clearFlash();
      busy(btn, false, 'この予約をキャンセルする');
    }

    if (res.noEndpoint || res.deadline) {
      restoreBookingDelivery(code, originalReceipt, r);
      if (res.noEndpoint) {
        showFlash('店舗へ送信できません。予約は取り消されていません。' + contactWay());
        return;
      }
      alert(res.error);
      // 台帳が期限切れと答えました。画面の側も期限切れの見た目に直します
      refusedByDeadline.add(normalizeCode(code));
      refreshView(true);
      return;
    }
    if (!res.ok) {
      markBookingUnconfirmed(code, r.lookupTel);
      showFlash(res.stale || res.invalid
        ? 'キャンセルは行われていません。' + (res.error || '最新の予約内容をご確認ください。')
          + '同じ予約番号で最新の状態を確認してから、次の操作をしてください。'
        : 'キャンセルの反映結果を確認できません。取り消されている可能性があります。同じ予約番号で最新の状態を確認してから、次の操作をしてください。');
      return;
    }
    /* 台帳への反映は済んでいます。ここで照会をやり直すと、直後に電波が
       切れただけで結果が消え、キャンセルできたのか分からなくなります。
       手元の表示だけ書き換えます。 */
    const cancelled = { ...r, status: 'キャンセル', delivered: true, deliveryState: 'confirmed', deliveryError: '' };
    if (lastLookup && normalizeCode(lastLookup.code) === normalizeCode(code)) lastLookup = cancelled;
    syncLookupRecord(cancelled, r.lookupTel);
    refreshView(true);
    showFlash('キャンセルを承りました。');
  });

  /* 日時の変更。
     予約の中身（メニュー・担当・お客様情報）はそのままに、
     日時だけ選び直してもらいます。予約番号も変わりません。 */
  document.addEventListener('click', e => {
    const btn = e.target.closest('[data-change]');
    if (!btn) return;
    const code = btn.dataset.change;

    // この端末で取った予約
    const mine = Store.find(code);
    const fromLookup = !!btn.closest('#lookup-result');
    const lookupMatches = lastLookup && normalizeCode(lastLookup.code) === normalizeCode(code);
    const ownTel = normalizeTel(mine?.customer?.tel || '').replace(/\D/g, '');
    const lookupTel = normalizeTel(lastLookup?.lookupTel || '').replace(/\D/g, '');
    if (mine && (!fromLookup || (lookupMatches && ownTel && ownTel === lookupTel))) { startChange(mine); return; }

    // 予約番号＋電話番号で照会した予約
    if (fromLookup && lookupMatches) {
      startChange({
        code: lastLookup.code,
        date: lastLookup.date,
        time: lastLookup.time,
        endTime: lastLookup.endTime,
        totalMinutes: lastLookup.totalMinutes,
        staffName: lastLookup.staffName,
        menuText: lastLookup.menuText,
        totalPrice: lastLookup.totalPrice,
        totalLabel: lastLookup.totalLabel,
        status: lastLookup.status,
        // 照会では個人情報を返していないので、変更時に電話番号で本人確認する
        lookupTel: lastLookup.lookupTel
      });
      return;
    }
    alert('ご予約が見つかりませんでした。お手数ですが、もう一度照会してください。');
  });

  document.addEventListener('click', async e => {
    const btn = e.target.closest('[data-cancel]');
    if (!btn || btn.disabled) return;
    const code = btn.dataset.cancel;
    const r = Store.find(code);
    if (!r) return;
    /* 開いたまま期限をまたいだ画面から押されることがあります。
       念を押したうえで断るより先に、押せなくなっていることを伝えます。 */
    if (!isCancellable(r)) {
      alert(stopReasonText(r));
      refreshView(true);
      return;
    }
    const ok = await confirmCancellation(r);
    if (!ok) return;
    const current = Store.find(code);
    if (!current || JSON.stringify(current) !== JSON.stringify(r) || !isCancellable(current)) {
      refreshView(true);
      showFlash('予約情報が更新されたか、受付期限を過ぎました。最新の内容をご確認ください。');
      return;
    }

    clearFlash();
    busy(btn, true);
    pendingBookingActions.add(normalizeCode(code));
    const originalReceipt = markBookingUnconfirmed(code);
    let res;
    try {
      res = await sendCancellation(r);
    } catch (err) {
      res = { ok: false };
    } finally {
      lookupVersion++;
      pendingBookingActions.delete(normalizeCode(code));
      clearFlash();
      busy(btn, false, 'この予約をキャンセルする');
    }

    if (res.noEndpoint || res.deadline) {
      restoreBookingDelivery(code, originalReceipt, r);
      if (res.noEndpoint) {
        showFlash('店舗へ送信できません。予約は取り消されていません。' + contactWay());
        return;
      }
      alert(res.error);
      refusedByDeadline.add(normalizeCode(code));
      refreshView(true);
      return;
    }
    if (!res.ok) {
      markBookingUnconfirmed(code);
      showFlash(res.stale || res.invalid
        ? 'キャンセルは行われていません。' + (res.error || '最新の予約内容をご確認ください。')
          + '同じ予約番号で最新の状態を確認してから、次の操作をしてください。'
        : 'キャンセルの反映結果を確認できません。取り消されている可能性があります。同じ予約番号で最新の状態を確認してから、次の操作をしてください。');
      return;
    }
    Store.replace(code, { delivered: true, deliveryState: 'confirmed', deliveryError: '' });
    Store.cancel(code);
    if (lastLookup && normalizeCode(lastLookup.code) === normalizeCode(code)) {
      lastLookup = { ...lastLookup, status: 'キャンセル', delivered: true, deliveryState: 'confirmed', deliveryError: '' };
    }
    refreshView(true);
    showFlash('キャンセルを承りました。');
  });

  /* 開きっぱなしの画面を、戻ってきたときと、毎分、見直します。
     期限が過ぎたら押せなくなり、ご来店が済んだら「過去」へ移ります。 */
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshView(); });
  window.addEventListener('focus', () => refreshView());
  setInterval(() => refreshView(), 60 * 1000);
});

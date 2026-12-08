/* ============================================================
 *  予約フロー（STEP1〜5 + 完了）
 * ============================================================ */

const DRAFT_KEY = 'salon.reserveDraft.v1';
const RESERVATION_CODE_PATTERN = /^(?=.*[A-Za-z0-9])[A-Za-z0-9-]{1,20}$/;
/* 日時変更モード。予約確認ページから渡された予約が入ります。
   null なら通常の新規予約です。 */
let changing = null;
let selectionEdited = false;
let queryMenuSelected = false;
let queryMenuIds = [];
let isRebookMode = false;
let rebookMissing = false;
let activeStyleRequest = '';

const state = {
  step: 1,
  couponId: null,
  menuIds: [],
  staffId: null,        // null = 指名なし
  staffChosen: false,   // 「指名なし」を明示的に選んだか
  date: null,
  time: null,
  calOffset: 0,
  customer: { name: '', kana: '', tel: '', email: '', visit: '', request: '', agree: false }
};

/* ---------- 下書きの保存・復元 ---------- */
/* IDだけでなく「名前」も一緒に控えます。
   メニューをスプレッドシート管理にすると、同じメニューでもIDが変わります
   （cp01 → sc0）。IDだけだと、読み込み直したときに選択が消えます。 */
function draftNames() {
  const coupon = state.couponId
    ? (SALON.coupons.find(c => c.id === state.couponId) || {}).title : '';
  const menus = state.menuIds
    .map(id => (allMenuItems().find(m => m.id === id) || {}).name)
    .filter(Boolean);
  return { couponName: coupon || '', menuNames: menus };
}

function saveDraft() {
  if (changing) return;
  try {
    sessionStorage.setItem(DRAFT_KEY, JSON.stringify({ ...state, ...draftNames(), menuDetails: selectedMenus() }));
  } catch (e) { /* プライベートモード等では保存しない */ }
}
function loadDraft() {
  try {
    const raw = sessionStorage.getItem(DRAFT_KEY);
    if (!raw) return null;
    const saved = JSON.parse(raw);
    if (!validDraft(saved)) return null;
    const restored = Object.fromEntries(Object.keys(state)
      .filter(key => Object.prototype.hasOwnProperty.call(saved, key)).map(key => [key, saved[key]]));
    restored.customer = Object.fromEntries(Object.keys(state.customer)
      .map(key => [key, saved.customer[key] ?? state.customer[key]]));
    Object.assign(state, restored, { calOffset: 0 });
    return { ...state, couponName: saved.couponName || '', menuNames: saved.menuNames || [],
      menuDetails: saved.menuDetails };
  } catch (e) { return null; }   // 破損時は無視
}

function validDraft(saved) {
  if (!saved || typeof saved !== 'object' || Array.isArray(saved)
    || !Number.isInteger(saved.step) || saved.step < 1 || saved.step > 5
    || !Array.isArray(saved.menuIds) || saved.menuIds.some(value => typeof value !== 'string')
    || !saved.customer || typeof saved.customer !== 'object' || Array.isArray(saved.customer)) return false;
  if (['couponId', 'staffId', 'date', 'time'].some(key => saved[key] !== undefined
    && saved[key] !== null && typeof saved[key] !== 'string')) return false;
  if (saved.staffChosen !== undefined && typeof saved.staffChosen !== 'boolean') return false;
  if (saved.date && (!/^\d{4}-\d{2}-\d{2}$/.test(saved.date) || toKey(fromKey(saved.date)) !== saved.date)) return false;
  if (saved.time && !/^([01]\d|2[0-3]):[0-5]\d$/.test(saved.time)) return false;
  if (['name', 'kana', 'tel', 'email', 'visit', 'request'].some(key => saved.customer[key] !== undefined
    && typeof saved.customer[key] !== 'string')) return false;
  if (saved.customer.agree !== undefined && typeof saved.customer.agree !== 'boolean') return false;
  if (saved.couponName !== undefined && typeof saved.couponName !== 'string') return false;
  if (saved.menuNames !== undefined && (!Array.isArray(saved.menuNames)
    || saved.menuNames.some(value => typeof value !== 'string'))) return false;
  return saved.menuDetails === undefined || (Array.isArray(saved.menuDetails)
    && saved.menuDetails.every(menu => menu && typeof menu.name === 'string'
      && Number.isFinite(menu.price) && menu.price >= 0 && Number.isFinite(menu.minutes) && menu.minutes > 0
      && typeof menu.isCoupon === 'boolean' && (menu.priceFrom === undefined || typeof menu.priceFrom === 'boolean')));
}
function clearDraft() {
  try { sessionStorage.removeItem(DRAFT_KEY); } catch (e) { /* noop */ }
}

/* ---------- お客様情報を「この端末」に覚えておく ----------
   2回目以降の予約はLINEからこのページに来ていただく想定なので、
   同じ端末なら名前・電話番号・メールを入力し直さずに済むようにします。
   保存先はその端末の localStorage だけで、店やサーバーには送りません。
   （LINEのアカウントと結びつけるにはLINEログインの契約が要るため、
     まずは端末に覚えておく方式にしています） */
const PROFILE_KEY = 'salon.customer.v1';

function saveProfile(c) {
  if (!c || !c.name || !c.tel) return;
  try {
    localStorage.setItem(PROFILE_KEY, JSON.stringify({
      name: c.name, kana: c.kana, tel: c.tel, email: c.email
    }));
  } catch (e) { /* プライベートモード等では覚えない */ }
}
function loadProfile() {
  try {
    const saved = JSON.parse(localStorage.getItem(PROFILE_KEY) || 'null');
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)
      || PROFILE_FIELDS.some(key => saved[key] !== undefined && typeof saved[key] !== 'string')
      || !saved.name || !saved.tel) return null;
    return Object.fromEntries(PROFILE_FIELDS.map(key => [key, saved[key] || '']));
  } catch (e) { return null; }
}
function clearProfile() {
  try { localStorage.removeItem(PROFILE_KEY); } catch (e) { /* noop */ }
}

/* 下書きに残っていたIDが、いまのメニューに無いことがあります。
   スプレッドシート管理に切り替えるとIDが変わるためです（cp01 → sc0）。

   そのまま消すと、読み込み直しただけで選択が消えて最初からになります。
   まず**名前で**同じものを探し、見つからないときだけ諦めます。
   （消さずに残すと「選択済みに見えるのに合計が0円」になります）

   名前で引き当てる手つきは、シート到着後の remapSelection でも同じものを使います。
   おすすめメニューは title、単品メニューは name と、持っている名前の欄が違うので、
   両方を見る形をここ1か所に置いています。 */
const byName = (list, name) => list.find(x => (x.title || x.name) === name);
function reconcileSelections(saved) {
  if (state.couponId && !SALON.coupons.some(c => c.id === state.couponId)) {
    const c = saved && saved.couponName ? byName(SALON.coupons, saved.couponName) : null;
    state.couponId = c ? c.id : null;
  }
  const known = new Set(allMenuItems().map(m => m.id));
  const names = (saved && saved.menuNames) || [];
  state.menuIds = state.menuIds.map((id, i) => {
    if (known.has(id)) return id;
    const m = names[i] ? byName(allMenuItems(), names[i]) : null;
    return m ? m.id : null;
  }).filter(Boolean);
}

/* ---------- 集計 ---------- */
function selectedMenus(coupons = SALON.coupons, menuItems = allMenuItems()) {
  const list = [];
  if (state.couponId) {
    const c = coupons.find(x => x.id === state.couponId);
    if (c) list.push({ id: c.id, name: c.title, price: c.price, priceFrom: !!c.priceFrom, minutes: c.minutes, isCoupon: true });
  }
  state.menuIds.forEach(id => {
    const m = menuItems.find(x => x.id === id);
    if (m) list.push({ id: m.id, name: m.name, price: m.price, priceFrom: !!m.priceFrom, minutes: m.minutes, isCoupon: false });
  });
  return list;
}
function nominationFee() {
  const st = findStaff(state.staffId);
  return st ? st.nominationFee : 0;
}
function totalPrice() {
  return selectedMenus().reduce((sum, m) => sum + m.price, 0) + nominationFee();
}
function totalMinutes() {
  const fromChange = changeMinutes();
  if (fromChange) return fromChange;
  return selectedMenus().reduce((sum, m) => sum + m.minutes, 0) || SALON.business.slotMinutes;
}
function hasMenu() {
  // 変更モードでは、メニューは元の予約のものが確定している
  return !!changing || selectedMenus().length > 0;
}

/* 1件ぶんの金額表示。
   price が 0 のものは金額が決まっていないので「お見積り」と出す。
   priceFrom が true のものは掲載どおり「〜」を付ける。 */
function priceText(m) {
  return m.price ? yen(m.price) + (m.priceFrom ? '〜' : '') : 'お見積り';
}

/* 合計の表示。
   すべて金額未定なら金額を出さず「お見積り」。
   金額未定や「〜」が混ざっていれば、分かっている分に「〜」を付けて出す。 */
function totalText() {
  const menus = selectedMenus();
  const total = totalPrice();
  /* まだ何も選んでいないとき「¥0」と出していました。
     金額の欄に0円と書いてあれば、それは「無料」と読めます。
     すぐ下に「メニューをお選びいただくと合計金額が表示されます」と
     書いてあるのに、その上で0円と言っているので、矛盾もしています。 */
  if (!menus.length) return '—';
  const unsure = menus.some(m => !m.price || m.priceFrom);
  if (!total) return 'お見積り';
  return yen(total) + (unsure ? '〜' : '');
}

function reservationTotalText(r) {
  if (r && r.totalLabel) return r.totalLabel;
  return r && r.totalPrice ? yen(r.totalPrice) : 'お見積り';
}

function renderStyleHandoffBanner() {
  const host = $('#style-handoff-banner');
  if (!host) return;
  if (!activeStyleRequest || changing) {
    host.hidden = true;
    host.innerHTML = '';
    return;
  }
  setHtml(host, `<span>ご希望スタイル<strong>「${esc(activeStyleRequest)}」</strong>をご要望欄に引き継ぎました。メニューをお選びください。</span>`);
  host.hidden = false;
}

function renderMenuHandoffBanner() {
  const host = $('#menu-handoff-banner');
  if (!host) return;
  const menus = selectedMenus();
  if (changing) {
    host.hidden = true;
    host.innerHTML = '';
    return;
  }
  if (rebookMissing && !menus.length) {
    host.classList.add('is-warn');
    setHtml(host, `
      <div class="handoff-banner-body">
        <span class="handoff-kicker">前回のメニューについて</span>
        <strong class="handoff-title">前回のメニューは現在掲載が終了しているか、内容が変更されています。</strong>
        <span class="handoff-note">お手数ですが、下の最新メニューからお選びください。</span>
      </div>`);
    host.hidden = false;
    return;
  }
  host.classList.remove('is-warn');
  if (!queryMenuSelected || !menus.length) {
    host.hidden = true;
    host.innerHTML = '';
    return;
  }
  const title = menus.length === 1
    ? menus[0].name
    : `${menus[0].name} ほか${menus.length - 1}件`;
  const kicker = isRebookMode ? '前回のメニューを引き継ぎました' : '選択中のメニュー';
  const metaSuffix = isRebookMode ? ' ・ このまま日時選択へ進めます。' : '';
  const missingNote = rebookMissing
    ? '<span class="handoff-note">※一部の前回メニューは掲載終了・変更のため外れています。内容をご確認ください。</span>'
    : '';
  const actionLabel = skipStaffStep() ? '日時の選択へ' : soloStylist() ? 'ご担当の確認へ' : 'スタッフ選択へ';
  const disabled = skipStaffStep() && !catalogVerified();
  setHtml(host, `
    <div class="handoff-banner-body">
      <span class="handoff-kicker">${esc(kicker)}</span>
      <strong class="handoff-title">${esc(title)}</strong>
      <span class="handoff-meta">${esc(totalText())} ／ 約${esc(formatDuration(totalMinutes()))}${esc(metaSuffix)}</span>
      ${missingNote}
    </div>
    <button class="btn btn-primary btn-sm" type="button" id="menu-handoff-next" data-next="2"${disabled ? ' disabled' : ''}>${esc(actionLabel)}</button>`);
  host.hidden = false;
}

/* ============================================================
 *  STEP1: メニュー選択
 * ============================================================ */
function renderChoiceList(host, html, key) {
  const focused = host.contains(document.activeElement) ? document.activeElement.dataset[key] : undefined;
  if (!setHtml(host, html) || focused === undefined) return;
  const buttons = $$('button', host);
  (buttons.find(button => button.dataset[key] === focused) || buttons[0])?.focus({ preventScroll: true });
}

function renderCouponChoices() {
  renderChoiceList($('#coupon-choices'), SALON.coupons.map(c => `
    <button class="selectable ${state.couponId === c.id ? 'is-selected' : ''}" type="button" data-coupon="${esc(c.id)}" aria-pressed="${state.couponId === c.id}">
      <span class="selectable-title"><span class="selectable-badge">［${esc(c.badge)}］</span>${esc(c.title)}</span>
      ${c.detail ? `<span class="selectable-sub">${esc(c.detail)}</span>` : ''}
      <span class="selectable-meta">
        <strong class="${c.price ? '' : 'is-quote'}">${priceText(c)}</strong>
        <span class="selectable-time">約${formatDuration(c.minutes)}</span>
      </span>
    </button>`).join(''), 'coupon');
}

function renderMenuChoices(catId) {
  const cats = catId === 'all' ? SALON.menuCategories : SALON.menuCategories.filter(c => c.id === catId);
  renderChoiceList($('#menu-choices'), cats.map(cat => `
    <h4 style="font-size:13px;color:var(--ink-3);margin:18px 0 8px;">${esc(cat.name)}</h4>
    ${cat.items.map(m => `
      <button class="selectable ${state.menuIds.includes(m.id) ? 'is-selected' : ''}" type="button" data-menu="${esc(m.id)}" aria-pressed="${state.menuIds.includes(m.id)}">
        <span class="selectable-title">${esc(m.name)}</span>
        ${m.note ? `<span class="selectable-sub">${esc(m.note)}</span>` : ''}
        <span class="selectable-meta">
          <strong class="${m.price ? '' : 'is-quote'}">${priceText(m)}</strong>
          <span class="selectable-time">約${formatDuration(m.minutes)}</span>
        </span>
      </button>`).join('')}
  `).join(''), 'menu');
}

function initStep1() {
  renderCouponChoices();

  const tabsHost = $('#menu-cat-tabs');
  const categories = [{ id: 'all', name: 'すべて' }, ...SALON.menuCategories];
  const selectedCategory = $('.tab[aria-pressed="true"]', tabsHost)?.dataset.cat;
  const category = categories.some(item => item.id === selectedCategory) ? selectedCategory : 'all';
  const focusedCategory = tabsHost.contains(document.activeElement) ? document.activeElement.dataset.cat : null;
  setHtml(tabsHost, categories
    .map(item => `<button class="tab" type="button" data-cat="${esc(item.id)}" aria-pressed="${item.id === category}">${esc(item.name)}</button>`)
    .join(''));
  if (focusedCategory) {
    const focusId = categories.some(item => item.id === focusedCategory) ? focusedCategory : 'all';
    $$('[data-cat]', tabsHost).find(button => button.dataset.cat === focusId)?.focus({ preventScroll: true });
  }
  renderMenuChoices(category);

  bindOnce('menu-cat-tabs', () => tabsHost.addEventListener('click', e => {
    const tab = e.target.closest('.tab');
    if (!tab) return;
    $$('.tab', tabsHost).forEach(button => button.setAttribute('aria-pressed', String(button === tab)));
    renderMenuChoices(tab.dataset.cat);
  }));

  bindOnce('coupon-choices', () => $('#coupon-choices').addEventListener('click', e => {
    const btn = e.target.closest('[data-coupon]');
    if (!btn) return;
    const id = btn.dataset.coupon;
    selectionEdited = true;
    queryMenuIds = [];
    rebookMissing = false;
    state.couponId = state.couponId === id ? null : id; // 再クリックで解除
    if (hasMenu()) $('#catalog-change-notice').hidden = true;
    resetDateTime();
    $$('[data-coupon]', $('#coupon-choices')).forEach(button => {
      const selected = button.dataset.coupon === state.couponId;
      button.classList.toggle('is-selected', selected);
      button.setAttribute('aria-pressed', String(selected));
    });
    updateSummary();
    saveDraft();
  }));

  bindOnce('menu-choices', () => $('#menu-choices').addEventListener('click', e => {
    const btn = e.target.closest('[data-menu]');
    if (!btn) return;
    const id = btn.dataset.menu;
    selectionEdited = true;
    queryMenuIds = [];
    rebookMissing = false;
    state.menuIds = state.menuIds.includes(id)
      ? state.menuIds.filter(x => x !== id)
      : [...state.menuIds, id];
    if (hasMenu()) $('#catalog-change-notice').hidden = true;
    resetDateTime();
    btn.classList.toggle('is-selected', state.menuIds.includes(id));
    btn.setAttribute('aria-pressed', String(state.menuIds.includes(id)));
    updateSummary();
    saveDraft();
  }));
}

/* ============================================================
 *  STEP2: スタッフ選択
 * ============================================================ */
/* スタイリストが1名の店では「指名」という考え方そのものがありません。
   誰に切ってもらうかは選びようがなく、指名料も発生しません。
   それでも「ご指名のスタッフをお選びください」「指名なしの場合は当日
   空いているスタッフが」と書いていたため、お客様は在りもしない
   「指名なし」を探すことになっていました（staff.html では
   すでに直っている言い方に、予約画面もそろえます）。 */
const soloStylist = () => SALON.staff.length <= 1;

function skipStaffStep() {
  const staff = SALON.staff[0];
  return !changing && SALON.staff.length === 1 && !!staff
    && typeof staff.id === 'string' && !!staff.id.trim()
    && typeof staff.name === 'string' && !!staff.name.trim()
    && Number(staff.nominationFee || 0) === 0;
}

function bookingStepTarget(step) {
  if (step !== 2 || !skipStaffStep()) return step;
  return state.step >= 3 ? 1 : 3;
}

function renderStaffLead() {
  const head = $('#h-step2');
  const lead = $('#staff-lead');
  if (!head || !lead) return;
  const solo = soloStylist();
  head.textContent = solo ? 'ご担当のご確認' : 'ご指名のスタッフをお選びください';
  lead.textContent = solo
    ? `当店は${SALON.staff[0] ? SALON.staff[0].name : 'スタイリスト'}が`
      + 'マンツーマンでお受けしています。そのまま日時の選択へお進みください。'
    : '指名なしの場合は、当日空いているスタッフが担当いたします。';
  // ステップ表示と、STEP1 の「進む」ボタンの言い方もそろえる
  const chip = $('#step2-label');
  if (chip) chip.textContent = solo ? 'ご担当' : 'スタッフ';
  const btn = $('#to-staff');
  if (btn) btn.textContent = skipStaffStep() ? '日時選択へ進む' : solo ? 'ご担当の確認へ進む' : 'スタッフ選択へ進む';
  const calendarStaff = $('#calendar-staff');
  if (calendarStaff) {
    calendarStaff.hidden = !skipStaffStep();
    calendarStaff.textContent = skipStaffStep() ? `ご担当：${SALON.staff[0].name}（マンツーマン）` : '';
  }
}

function renderStaffChoices() {
  // スタイリストが1名のサロンでは「指名なし」は出さない
  const none = soloStylist() ? '' : `
    <button class="selectable ${state.staffChosen && !state.staffId ? 'is-selected' : ''}" type="button" data-staff="" aria-pressed="${state.staffChosen && !state.staffId}">
      <span class="selectable-title">指名なし（おまかせ）</span>
      <span class="selectable-sub">当日空いているスタッフが担当いたします。指名料はかかりません。</span>
      <span class="selectable-meta"><span>指名料 <strong>¥0</strong></span></span>
    </button>`;

  const list = SALON.staff.map(s => {
    /* 選びようがなく、かからない指名料を「¥0」と書いても読む理由がありません。
       1名の店では、その行ごと出しません。 */
    const fee = (soloStylist() && !s.nominationFee) ? ''
      : `<span class="selectable-meta"><span>指名料 <strong>${s.nominationFee > 0 ? yen(s.nominationFee) : '¥0'}</strong></span></span>`;
    return `
    <button class="selectable ${state.staffId === s.id ? 'is-selected' : ''}" type="button" data-staff="${esc(s.id)}" aria-pressed="${state.staffId === s.id}">
      <span class="selectable-title">${esc(s.name)}（${esc(s.role)}）</span>
      <span class="selectable-sub">${esc(s.tags.map(t => '#' + t).join(' '))}／出勤：${s.workdays.map(d => WEEKDAY_JA[d]).join('・')}曜</span>
      ${fee}
    </button>`;
  }).join('');

  renderChoiceList($('#staff-choices'), none + list, 'staff');
}

function initStep2() {
  renderStaffLead();
  renderStaffChoices();
  bindOnce('staff-choices', () => $('#staff-choices').addEventListener('click', e => {
    const btn = e.target.closest('[data-staff]');
    if (!btn) return;
    state.staffId = btn.dataset.staff || null;
    state.staffChosen = true;
    resetDateTime();
    $$('[data-staff]', $('#staff-choices')).forEach(button => {
      const selected = button.dataset.staff === (state.staffId || '');
      button.classList.toggle('is-selected', selected);
      button.setAttribute('aria-pressed', String(selected));
    });
    updateSummary();
    saveDraft();
  }));
}

/* ============================================================
 *  STEP3: 空席カレンダー
 * ============================================================ */
function resetDateTime() {
  state.date = null;
  state.time = null;
}

/* カレンダーの記号の説明。
   ◎（余裕あり）と △（残りわずか）は、担当を指定したときと
   スタイリストが1名の店では slotInfo が返しません。
   出ない記号を並べておくと、お客様は「◎の日を探そう」として
   いつまでも見つけられません。出るものだけ書きます。 */
function renderLegend() {
  const host = $('#cal-legend');
  if (!host) return;
  const graded = !soloStylist() && !state.staffId;
  host.innerHTML = [
    graded ? '<li><b>◎</b> 空きに余裕あり</li>' : '',
    '<li><b>○</b> 予約できます</li>',
    graded ? '<li><span class="few">△</span> 残りわずか</li>' : '',
    '<li><span class="none">×</span> 予約できません</li>',
    '<li><span class="none">-</span> 休業日</li>'
  ].filter(Boolean).join('');
}

/* 他のお客様の予約状況を取りにいっているあいだの表示。
   届く前のカレンダーは、この端末の記録だけで描いた古い空き状況です。
   黙って出しておくと、それを最新だと思って選ばれます。 */
function showCalendarLoading(on) {
  const el = $('#cal-status');
  if (!el) return;
  const unavailable = !on && !!SALON.reservationEndpoint && Remote.loaded && Remote.booked === null;
  el.hidden = !on && !unavailable;
  if (on) {
    el.textContent = '最新の空き状況を確認しています…';
  } else if (unavailable) {
    el.innerHTML = '<span>空き状況を確認できません。現在ネット予約の日時を選べないため、時間をおいて再確認するか、店舗へお問い合わせください。</span>'
      + ' <button class="btn btn-outline btn-sm" type="button" data-cal-retry>もう一度確認する</button>';
  } else {
    el.textContent = '';
  }
}

function renderCalendar() {
  const dates = Availability.dateRange(state.calOffset);
  const times = Availability.timeSlots();
  const duration = totalMinutes();

  $('#cal-duration').textContent = formatDuration(duration);
  $('#cal-range').textContent =
    `${formatDateJa(dates[0], { short: true })} 〜 ${formatDateJa(dates[dates.length - 1], { short: true })}`;
  $('#cal-prev').disabled = state.calOffset === 0;
  $('#cal-next').disabled =
    state.calOffset + SALON.business.calendarDays > SALON.business.bookableDays;

  $('#cal-head').innerHTML = `<tr><th scope="col">時間</th>${dates.map(d => {
    const wd = fromKey(d).getDay();
    const cls = wd === 0 ? ' class="is-sun"' : wd === 6 ? ' class="is-sat"' : '';
    return `<th scope="col"${cls}>
        <span class="cal-date">${fromKey(d).getMonth() + 1}/${fromKey(d).getDate()}</span>
        <span class="cal-wd">${WEEKDAY_JA[wd]}</span>
      </th>`;
  }).join('')}</tr>`;

  $('#cal-body').innerHTML = times.map(t => `
    <tr>
      <th scope="row">${t}</th>
      ${dates.map(d => {
        const info = Availability.slotInfo(d, t, state.staffId, duration);
        const selected = state.date === d && state.time === t;
        const cls = [
          'slot',
          info.symbol === '△' ? 'is-few' : '',
          selected ? 'is-selected' : ''
        ].filter(Boolean).join(' ');
        const label = info.available
          ? `${formatDateJa(d, { short: true })} ${t} を選択`
          : `${formatDateJa(d, { short: true })} ${t} は予約できません`;
        return `<td><button class="${cls}" type="button" ${info.available ? '' : 'disabled'}
            data-date="${d}" data-time="${t}" aria-pressed="${selected}" aria-label="${esc(label)}">${info.symbol}</button></td>`;
      }).join('')}
    </tr>`).join('');

  renderLegend();
}

function initStep3() {
  $('#cal-prev').addEventListener('click', () => {
    state.calOffset = Math.max(0, state.calOffset - SALON.business.calendarDays);
    renderCalendar();
  });
  $('#cal-next').addEventListener('click', () => {
    state.calOffset += SALON.business.calendarDays;
    renderCalendar();
  });
  const calStatus = $('#cal-status');
  if (calStatus) {
    calStatus.addEventListener('click', async e => {
      const retry = e.target.closest('[data-cal-retry]');
      if (!retry || retry.disabled) return;
      retry.disabled = true;
      showCalendarLoading(true);
      const ok = await Remote.load(true);
      showCalendarLoading(false);
      if (ok && state.step === 3) renderCalendar();
    });
  }
  $('#cal-body').addEventListener('click', e => {
    const btn = e.target.closest('.slot');
    if (!btn || btn.disabled) return;
    const info = Availability.slotInfo(btn.dataset.date, btn.dataset.time, state.staffId, totalMinutes());
    if (!info.available) {
      renderCalendar();
      alert(slotStopMessage(info.reason));
      return;
    }
    state.date = btn.dataset.date;
    state.time = btn.dataset.time;
    $$('#cal-body .slot.is-selected').forEach(slot => {
      slot.classList.remove('is-selected');
      slot.setAttribute('aria-pressed', 'false');
    });
    btn.classList.add('is-selected');
    btn.setAttribute('aria-pressed', 'true');
    updateSummary();
    saveDraft();
  });
}

/* 予約が取れた直後は、LINEの友だち追加をいちばんお願いしやすい瞬間です。
   ここで登録していただけると、次回からホットペッパーを通さずに来ていただけます。
   data.js の lineAddUrl が空のあいだは何も出しません。 */
function renderLineInvite() {
  const host = $('#line-invite');
  if (!host) return;
  host.hidden = true;
  host.innerHTML = '';
  if (!SALON.lineAddUrl) return;
  host.innerHTML = `
    <p class="line-invite-title">お店のLINE公式アカウント</p>
    <p class="line-invite-text">
      友だち追加はこちらから。ご予約の確認・変更は、このサイトの予約確認ページをご利用ください。
    </p>
    <a class="btn btn-line" href="${esc(SALON.lineAddUrl)}" target="_blank" rel="noopener">
      LINEで友だち追加
    </a>`;
  host.hidden = false;
}

/* ============================================================
 *  STEP4: 入力フォーム
 * ============================================================ */
const CUSTOMER_TEXT_LIMITS = Object.freeze({ name: 60, kana: 60, email: 120, request: 1000 });
const VALIDATORS = {
  name: value => value.trim().length > 0 && value.trim().length <= CUSTOMER_TEXT_LIMITS.name,
  kana: value => /^[ァ-ヶー・\s　]+$/.test(value.trim()) && value.trim().length <= CUSTOMER_TEXT_LIMITS.kana,
  tel: v => /^0\d{9,10}$/.test(v.replace(/[-\s]/g, '')),
  email: value => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim()) && value.trim().length <= CUSTOMER_TEXT_LIMITS.email,
  request: value => value.trim().length <= CUSTOMER_TEXT_LIMITS.request,
  visit: v => v !== '',
  agree: v => v === true
};

/* 日本語入力のままでも困らないように、読み取れる形に直します。

   打っている最中に書き換えると、変換の途中で文字が飛んだり、
   カーソルが末尾へ跳んだりします。ですから直すのは、その欄から
   離れたときと、送る直前だけです。直した内容は入力欄にも書き戻し、
   お客様自身が「これで送られる」と確かめられるようにします。 */
const TIDY = {
  name: v => v.trim(),
  kana: v => toKatakana(v).trim(),
  tel: v => normalizeTel(v),
  email: v => normalizeEmail(v)
};

function tidyField(input) {
  const made = TIDY[input && input.name];
  if (!made) return;
  const next = made(input.value);
  if (next !== input.value) input.value = next;
}

function tidyForm() {
  const form = $('#customer-form');
  Object.keys(TIDY).forEach(k => { if (form[k]) tidyField(form[k]); });
}

function readForm() {
  const form = $('#customer-form');
  return {
    name: form.name.value,
    kana: form.kana.value,
    tel: form.tel.value,
    email: form.email.value,
    visit: (form.querySelector('input[name="visit"]:checked') || {}).value || '',
    request: form.request.value,
    agree: form.agree.checked
  };
}

function fillForm() {
  const form = $('#customer-form');
  const c = state.customer;
  form.name.value = c.name;
  form.kana.value = c.kana;
  form.tel.value = c.tel;
  form.email.value = c.email;
  /* スタイル一覧から「このスタイルで予約」で来た場合、そのスタイル名を
     ご要望欄に入れておきます。すでに書いてある内容は消しません
     （下書きを復元した人の文章を、こちらの都合で上書きしないため）。 */
  const wanted = takeStyleRequest();
  if (wanted) activeStyleRequest = wanted;
  if (wanted && !c.request.includes(wanted)) {
    const text = `「${wanted}」のようなイメージでお願いします。`;
    c.request = c.request ? `${c.request}\n${text}` : text;
  }
  form.request.value = c.request;
  if (wanted && !VALIDATORS.request(c.request)) setFieldError($('[data-field="request"]'), true);
  renderStyleHandoffBanner();
  form.agree.checked = !!c.agree;
  if (c.visit) {
    const radio = form.querySelector(`input[name="visit"][value="${CSS.escape(c.visit)}"]`);
    if (radio) radio.checked = true;
  }
}

function setFieldError(field, invalid) {
  field.classList.toggle('has-error', invalid);
  const error = $('.field-error', field);
  $$('input, textarea', field).forEach(input => {
    input.setAttribute('aria-invalid', String(invalid));
    if (invalid) input.setAttribute('aria-describedby', error.id);
    else input.removeAttribute('aria-describedby');
  });
}

function refreshFieldError(input) {
  const field = input.closest('.form-field');
  if (!field || !field.classList.contains('has-error')) return;
  const key = field.dataset.field;
  const check = VALIDATORS[key];
  if (check) setFieldError(field, !check(readForm()[key]));
}

function preferredScrollBehavior() {
  return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches
    ? 'auto' : 'smooth';
}

function validateForm(showErrors = true) {
  tidyForm();
  const c = readForm();
  state.customer = c;
  let firstInvalid = null;

  Object.entries(VALIDATORS).forEach(([key, check]) => {
    const field = $(`[data-field="${key}"]`);
    const ok = check(c[key]);
    if (showErrors) setFieldError(field, !ok);
    if (!ok && !firstInvalid) firstInvalid = field;
  });

  if (firstInvalid && showErrors) {
    // 覚えてある内容を畳んで隠しているときに不備が見つかったら、
    // 直せるように入力欄を開いてから案内する
    if (firstInvalid.hidden) showProfileForm();
    firstInvalid.scrollIntoView({ behavior: preferredScrollBehavior(), block: 'center' });
    const input = firstInvalid.querySelector('input, textarea');
    if (input) input.focus({ preventScroll: true });
  }
  return !firstInvalid;
}

/* 覚えてある内容を出しているあいだは、お名前〜メールの4項目を畳んでおきます。
   ご来店回数・ご要望・同意チェックは毎回ご本人に選んでいただくので残します。 */
const PROFILE_FIELDS = ['name', 'kana', 'tel', 'email'];

function showProfileCard(p) {
  $('#saved-profile-body').innerHTML = [
    ['お名前', `${esc(p.name)}（${esc(p.kana)}）様`],
    ['電話番号', esc(p.tel)],
    ['メールアドレス', esc(p.email)]
  ].map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('');
  $('#saved-profile').hidden = false;
  PROFILE_FIELDS.forEach(f => { $(`[data-field="${f}"]`).hidden = true; });
  // 入力するものがほとんど無いので、見出しも合わせる
  $('#h-step4').textContent = 'お客様情報のご確認';
}

function showProfileForm() {
  $('#saved-profile').hidden = true;
  PROFILE_FIELDS.forEach(f => { $(`[data-field="${f}"]`).hidden = false; });
  $('#h-step4').textContent = 'お客様情報をご入力ください';
}

function applySavedProfile() {
  const p = loadProfile();
  // 下書きに入力済みの内容があるときは、そちらを優先して邪魔しない
  if (!p || state.customer.name) { showProfileForm(); return; }
  Object.assign(state.customer, p);
  // 前にこの端末から予約されている＝初めてではない
  if (!state.customer.visit) state.customer.visit = '2回目以降';
  fillForm();
  showProfileCard(p);
}

function initStep4() {
  const form = $('#customer-form');
  fillForm();
  applySavedProfile();

  bindOnce('profile-edit', () => $('#profile-edit').addEventListener('click', () => {
    showProfileForm();
    form.name.focus();
  }));
  bindOnce('profile-clear', () => $('#profile-clear').addEventListener('click', () => {
    clearProfile();
    PROFILE_FIELDS.forEach(f => { form[f].value = ''; });
    state.customer = readForm();
    saveDraft();
    showProfileForm();
    form.name.focus();
  }));

  form.addEventListener('input', e => {
    state.customer = readForm();
    saveDraft();
    refreshFieldError(e.target);
  });
  form.addEventListener('change', e => {
    state.customer = readForm();
    saveDraft();
    refreshFieldError(e.target);
  });
  // 欄から離れたときに、全角の数字や半角カナをそっと直す
  form.addEventListener('focusout', e => {
    if (!e.target || !TIDY[e.target.name]) return;
    tidyField(e.target);
    state.customer = readForm();
    saveDraft();
    refreshFieldError(e.target);
  });
  // 単一行の入力欄で Enter / キーボード確定を押したときに確認画面へ進める
  form.addEventListener('submit', e => {
    e.preventDefault();
    if (!submitting) goTo(5);
  });
  form.addEventListener('keydown', e => {
    if (e.key !== 'Enter' || e.isComposing) return;
    const t = e.target;
    if (t && t.tagName === 'INPUT' && t.type !== 'checkbox' && t.type !== 'radio') {
      e.preventDefault();
      if (!submitting) goTo(5);
    }
  });
}

/* ============================================================
 *  STEP5: 確認 → 送信
 * ============================================================ */
function reservationSummaryRows() {
  if (changing) return changeSummaryRows();
  const menus = selectedMenus();
  const end = toHHMM(toMinutes(state.time) + totalMinutes());
  const fee = nominationFee();
  return [
    ['ご来店日時', `${formatDateJa(state.date)} ${state.time} 〜 ${end}（約${formatDuration(totalMinutes())}）`],
    ['ご担当', esc(staffLabel(state.staffId)) + (fee > 0 ? `（指名料 ${yen(fee)}）` : '')],
    ['メニュー', menus.map(m => `${esc(m.name)}（${priceText(m)}）`).join('<br />')],
    ['合計金額', `<strong style="font-size:17px;color:var(--accent);">${totalText()}</strong>${totalPrice() ? '（税込）' : ''}`],
    ['お名前', `${esc(state.customer.name)}（${esc(state.customer.kana)}）様`],
    ['電話番号', esc(state.customer.tel)],
    ['メールアドレス', esc(state.customer.email)],
    ['ご来店回数', esc(state.customer.visit)],
    ['ご要望', state.customer.request ? esc(state.customer.request).replace(/\n/g, '<br />') : '—']
  ];
}

/* 変更モードの確認画面。変更前後が並ぶようにする。 */
function changeSummaryRows() {
  const end = toHHMM(toMinutes(state.time) + totalMinutes());
  const menuText = changing.menus
    ? changing.menus.map(m => m.name).join(' ／ ')
    : (changing.menuText || '');
  return [
    ['ご予約番号', esc(changing.code) + '（変更ありません）'],
    ['変更前', `${formatDateJa(changing.date)} ${esc(changing.time)}〜`],
    ['変更後', `<strong style="color:var(--accent);">${formatDateJa(state.date)} ${esc(state.time)} 〜 ${end}</strong>（約${formatDuration(totalMinutes())}）`],
    ['ご担当', esc(changing.staffName || staffLabel(state.staffId))],
    ['メニュー', esc(menuText)],
    ['合計金額', esc(reservationTotalText(changing)) + '（変更ありません）']
  ];
}

function renderConfirm() {
  $('#confirm-body').innerHTML = reservationSummaryRows()
    .map(([k, v]) => `<tr><th>${esc(k)}</th><td>${v}</td></tr>`).join('');
}

function buildReservation() {
  const menus = selectedMenus();
  return {
    code: Store.issueCode(),
    status: 'reserved',
    createdAt: new Date().toISOString(),
    date: state.date,
    time: state.time,
    endTime: toHHMM(toMinutes(state.time) + totalMinutes()),
    staffId: state.staffId,
    staffName: staffLabel(state.staffId),
    menus: menus.map(m => ({ id: m.id, name: m.name, price: m.price, priceFrom: m.priceFrom, minutes: m.minutes })),
    nominationFee: nominationFee(),
    totalPrice: totalPrice(),
    /* 「お見積り」「¥7,000〜」など、金額をそのまま出せない場合の表示文字列。
       完了画面・予約確認ページで ¥0 と出てしまわないように持たせる。 */
    totalLabel: totalText(),
    totalMinutes: totalMinutes(),
    /* どこから来ていただいたか。お客様には尋ねず、URLの印と参照元から
       分かる範囲だけを common.js が控えています。
       分からなければ空で送り、台帳の欄も空のままになります。 */
    source: visitSource(),
    customer: { ...state.customer }
  };
}

/* ---------- カレンダーへの登録 ----------
   .ics ファイルを作ってダウンロードさせます。
   iPhone・Android・PC のどのカレンダーでも同じ形式で読めます。
   店舗側の予約はGoogleカレンダーに入りますが、これはお客様のための控えです。 */
function icsStamp(dateKey, time) {
  // ローカル時刻のまま書き、TZID で日本時間だと伝える
  return dateKey.replace(/-/g, '') + 'T' + time.replace(':', '') + '00';
}

function buildIcs(r) {
  const esc = t => String(t || '').replace(/\r\n?/g, '\n').replace(/([,;\\])/g, '\\$1').replace(/\n/g, '\\n');
  const salonId = String(SALON.name || 'salon').replace(/[^A-Za-z0-9_-]/g, '') || 'salon';
  const safeCode = typeof r.code === 'string' && /^(?=.*[A-Za-z0-9])[A-Za-z0-9-]{1,20}$/.test(r.code.trim())
    ? r.code.trim().toUpperCase() : '';
  let mypageUrl;
  try {
    mypageUrl = new URL('mypage.html', location.href).href;
  } catch (e) {
    mypageUrl = String(location.href || '').replace(/reserve\.html.*$/, 'mypage.html');
  }
  if (safeCode) mypageUrl += '?code=' + encodeURIComponent(safeCode);
  const place = [SALON.fullName || SALON.name, SALON.address].filter(Boolean).join(' ');
  const menuLine = (Array.isArray(r.menus) && r.menus.length)
    ? r.menus.map(m => m.name).join(' / ')
    : (r.menuText || '');
  const detail = [
    '予約番号：' + r.code,
    'メニュー：' + menuLine,
    'ご担当：' + r.staffName,
    '合計：' + reservationTotalText(r),
    SALON.tel ? 'TEL：' + SALON.tel : '',
    '予約の確認・キャンセル：' + mypageUrl
  ].filter(Boolean).join('\n');

  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//' + salonId + '//reservation//JA',
    'CALSCALE:GREGORIAN',
    'BEGIN:VTIMEZONE',
    'TZID:Asia/Tokyo',
    'BEGIN:STANDARD',
    'DTSTART:19700101T000000',
    'TZOFFSETFROM:+0900',
    'TZOFFSETTO:+0900',
    'TZNAME:JST',
    'END:STANDARD',
    'END:VTIMEZONE',
    'BEGIN:VEVENT',
    'UID:' + r.code + '@' + salonId.toLowerCase(),
    // DTSTAMP は「この予定を書き出した時刻」なので、来店日時ではなく今のUTC
    'DTSTAMP:' + new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+/, ''),
    'DTSTART;TZID=Asia/Tokyo:' + icsStamp(r.date, r.time),
    'DTEND;TZID=Asia/Tokyo:' + icsStamp(r.date, r.endTime),
    'SUMMARY:' + esc((SALON.name || 'サロン') + ' ご予約'),
    'LOCATION:' + esc(place),
    'DESCRIPTION:' + esc(detail),
    'BEGIN:VALARM',
    'TRIGGER:-PT2H',
    'ACTION:DISPLAY',
    'DESCRIPTION:' + esc((SALON.name || 'サロン') + ' のご予約が2時間後です'),
    'END:VALARM',
    'END:VEVENT',
    'END:VCALENDAR'
  ].map(foldIcs).join('\r\n');
}

/* カレンダーの決まりでは、1行は75バイトまでです。長い行は、次の行の
   先頭に空白を置いて続けます。日本語は1文字3バイトなので、メニュー名が
   少し長いだけで超えます。折らないと、取り込めないカレンダーがあります。
   文字の途中で切ると化けるので、バイト数を数えながら文字単位で折ります。 */
function foldIcs(line) {
  const enc = new TextEncoder();
  if (enc.encode(line).length <= 74) return line;
  const out = [];
  let cur = '', size = 0, limit = 73;   // 続きの行は先頭の空白ぶん1バイト使う
  for (const ch of line) {
    const n = enc.encode(ch).length;
    if (size + n > limit) { out.push(cur); cur = ''; size = 0; limit = 72; }
    cur += ch; size += n;
  }
  if (cur) out.push(cur);
  return out.join('\r\n ');
}

function downloadIcs(r) {
  const blob = new Blob([buildIcs(r)], { type: 'text/calendar;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${SALON.name || 'salon'}-${r.code}.ics`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/* 通信の失敗だけでは、店舗での受付結果は判断できません。 */
function deliveryFailureMessage(sent, what) {
  return [
    sent.restored ? '変更を保存できなかったため、元の日時に戻りました。'
      : `ご${what}の受付結果を確認できません。店舗では反映済みの可能性があります。`,
    sent.error ? `（${sent.error}）` : '',
    '',
    '同じ予約番号で最新の状態を確認し、確認できないまま予約を取り直さないでください。',
    contactWay()
  ].filter(Boolean).join('\n');
}

function showDeliveryWarning(sent, code = '') {
  const box = $('#done-warning');
  if (!box) return;

  /* 見出しも直します。
     警告の上に「✓ ご予約が完了しました」と大きく出ていると、
     急いでいる方はそれだけ見て画面を閉じます。受付結果が未確認なので、
     いちばん大きい文字が「完了」であってはいけません。 */
  const head = $('#h-done');
  if (head) head.textContent = 'ご予約の受付結果を確認できません';
  const icon = document.querySelector('#panel-6 .done-icon, [data-panel="6"] .done-icon');
  if (icon) { icon.textContent = '！'; icon.classList.add('is-warn'); }
  const desc = head && head.nextElementSibling;
  if (desc) desc.textContent = '店舗では受付済みの可能性があります。下記の予約番号を控え、最新の状態をご確認ください。';

  const safeCode = typeof code === 'string' && RESERVATION_CODE_PATTERN.test(code.trim())
    ? code.trim().toUpperCase() : '';
  const lookupHref = safeCode ? `mypage.html?code=${encodeURIComponent(safeCode)}#lookup-box` : 'mypage.html#lookup-box';

  box.hidden = false;
  box.innerHTML = `
    <b>ご確認ください</b>
    <span>
      この端末には申込内容を控えましたが、<strong>店舗での受付結果は未確認です</strong>。
      ${sent.error ? `（${esc(sent.error)}）` : ''}
      お手数ですが、下記のご予約番号をお控えのうえ${SALON.tel ? `お電話（${esc(SALON.tel)}）で` : '店舗まで'}
      ご連絡ください。確認できないまま予約を取り直さないでください。
    </span>
    <a href="${lookupHref}">この予約番号で受付結果を確認する</a>`;
}

/* 選んだ時間がもう取れないときの言い方。理由ごとに変えます。 */
function slotStopMessage(reason) {
  const tail = '\n別の日時をお選びください。';
  if (reason === 'unverified') {
    return '空き状況を確認できませんでした。時間をおいて再読み込みするか、店舗へお問い合わせください。';
  }
  if (reason === 'too-soon') {
    return `恐れ入ります。ご選択の時間は、当日のご予約の受付時刻（${SALON.business.minLeadHours}時間前まで）を過ぎました。`
      + tail + `\nお急ぎの場合は${SALON.tel ? `お電話（${SALON.tel}）で` : '店舗まで'}ご相談ください。`;
  }
  if (reason === 'closed' || reason === 'closed-range') {
    return '恐れ入ります。ご選択の時間は、店舗の都合により受付を止めております。' + tail;
  }
  if (reason === 'over-close') {
    return '恐れ入ります。ご選択の時間からですと、閉店までにお時間が足りません。' + tail;
  }
  return '申し訳ありません。ご選択の時間は、ちょうど他のお客様のご予約が入りました。' + tail;
}

/* 送信中であることを、ボタンの文字だけに頼らずに出します。
   電波の細い場所では応答まで数秒かかります。そのあいだボタンが画面の外に
   あると、お客様には何も起きていないように見え、戻るを押されます。
   送信が終わるまではステップ表示からの移動も止めます（飛んだ先で日時を
   選び直されると、送っている内容と画面が食い違うため）。 */
let submitting = false;

function setSubmitting(on, code = '') {
  const wasSubmitting = submitting;
  submitting = on;
  const note = $('#sending-note');
  if (note) {
    note.hidden = !on;
    if (on) note.textContent = '店舗へ送信し、最新の受付条件を確認しています。もう一度予約を送らずにお待ちください。'
      + (code ? ` 受付結果の確認用番号：${code}` : '')
      + (code && Store.temporary ? ' この端末に控えを保存できません。確認用番号を控えてください。' : '');
  }
  const btn = $('#submit-reservation');
  $$('[data-prev]', $('#reserve-layout')).forEach(button => { button.disabled = on; });
  if (!btn) return;
  btn.disabled = on;
  btn.textContent = on ? '送信中…'
    : (changing ? 'この日時に変更する' : 'この内容で予約する');
  if (on && !wasSubmitting) btn.scrollIntoView({ block: 'center' });
}

async function submitReservation() {
  if (submitting) return;   // 二重送信の入口をここで閉じる
  if (!catalogVerified() || (SALON.draft && !changing)) {
    $('#catalog-status').focus();
    return;
  }
  if (!changing && Object.entries(VALIDATORS).some(([field, check]) => !check(state.customer[field]))) {
    goTo(4);
    validateForm();
    return;
  }
  let reservation;
  let changeUnchanged = false;
  setSubmitting(true);
  if (changing) {
    const cached = Store.find(changing.code);
    const tel = changing.lookupTel || (changing.customer && changing.customer.tel) || '';
    const phoneDigits = value => normalizeTel(value || '').replace(/\D/g, '');
    const originalReceipt = cached && phoneDigits(cached.customer?.tel) === phoneDigits(tel) ? cached : null;
    if (originalReceipt) Store.replace(changing.code, {
      delivered: false, deliveryState: 'unknown', deliveryError: ''
    });
    setSubmitting(true, changing.code);
    // 予約番号はそのまま。日時だけ差し替える。
    reservation = { ...changing, date: state.date, time: state.time,
      endTime: toHHMM(toMinutes(state.time) + totalMinutes()) };
    const sent = await sendToEndpoint({
      type: 'change',
      code: changing.code,
      fromDate: changing.date,
      fromTime: changing.time,
      date: state.date,
      time: state.time,
      endTime: reservation.endTime,
      minutes: totalMinutes(),
      // 別端末から照会して変更する場合の本人確認
      tel
    });
    /* 結果不明のときは、控えの日時を書き換えず照会へ案内します。 */
    if (!sent.ok) {
      if (sent.noEndpoint || sent.restored || sent.deadline || sent.taken || sent.stale || sent.cancelled
        || sent.invalid || sent.closed || sent.scheduleChanged) {
        if (originalReceipt) Store.replace(changing.code, {
          delivered: originalReceipt.delivered, deliveryState: originalReceipt.deliveryState,
          deliveryError: originalReceipt.deliveryError
        });
        setSubmitting(false);
        alert(sent.noEndpoint ? '店舗へ送信できません。日時は変更されていません。' + contactWay()
          : sent.restored ? deliveryFailureMessage(sent, '変更') : sent.error);
        if (sent.taken) { state.time = null; await Remote.load(true); goTo(3); }
        return;
      }
      if (originalReceipt) Store.replace(changing.code, {
        delivered: false, deliveryState: 'unknown', deliveryError: sent.error || ''
      });
      showDeliveryWarning(sent, changing.code);
    } else {
      changeUnchanged = sent.unchanged === true;
      if (originalReceipt) {
        const confirmed = { ...reservation, delivered: true, deliveryState: 'confirmed', deliveryError: '' };
        if (changeUnchanged) Store.replace(changing.code, confirmed);
        else Store.reschedule(changing.code, confirmed);
      }
    }
    reservation.delivered = sent.ok;
    reservation.deliveryState = sent.ok ? 'confirmed' : 'unknown';
  } else {
    reservation = buildReservation();
    const requestCode = reservation.code;
    Store.add({ ...reservation, delivered: false, deliveryState: 'unknown', deliveryError: '' });
    setSubmitting(true, requestCode);
    // 送信は common.js の sendToEndpoint（text/plain で送る理由もそちらに記載）
    const response = await sendToEndpoint({ type: 'reserve', ...reservation });
    const sent = response.ok && (typeof response.code !== 'string' || !RESERVATION_CODE_PATTERN.test(response.code))
      ? { ok: false, unknown: true, error: '店舗から予約番号を確認できる応答が届きませんでした。この番号で最新の状態をご確認ください。' }
      : response;
    /* 端末側で作った予約番号が、別のお客様のものとぶつかっていた場合は
       店舗側で振り直されます。台帳と食い違わないよう、返ってきた番号を採用します。 */
    if (sent.ok && sent.code && sent.code !== reservation.code) {
      reservation.code = sent.code;
    }
    if (sent.noEndpoint) {
      Store.remove(requestCode);
      setSubmitting(false);
      alert('店舗へ送信できません。予約は登録されていません。' + contactWay());
      return;
    }
    /* 店舗側で「その枠はもう埋まっている」と判断された場合は、
       予約として保存せず日時の選び直しに戻す。
       画面側の確認をすり抜けて同時に押されたときにここへ来る。 */
    if (sent.taken) {
      Store.remove(requestCode);
      setSubmitting(false);
      alert(sent.error || 'ご希望の時間は、ちょうど他のお客様のご予約が入りました。');
      state.time = null;
      await Remote.load(true);
      goTo(3);
      return;
    }
    if (sent.draft) {
      Store.remove(requestCode);
      setSubmitting(false);
      SALON.draft = true;
      renderHeader();
      renderFooter();
      alert(sent.error || 'ただいま準備中のため、ネット予約はお受けしていません。');
      return;
    }
    if (!sent.ok && (sent.catalogChanged || sent.conflict || sent.cancelled || sent.closed || sent.scheduleChanged || sent.invalid)) {
      Store.remove(requestCode);
      setSubmitting(false);
      const reason = sent.error || '予約を受け付けられませんでした。';
      alert(reason + ((sent.closed || sent.scheduleChanged)
        ? '\n最新の受付状況を確認するため、ページを読み込み直してください。' : ''));
      return;
    }
    reservation.delivered = sent.ok;
    reservation.deliveryState = sent.ok ? 'confirmed' : 'unknown';
    reservation.deliveryError = sent.ok ? '' : (sent.error || '');
    if (!Store.replace(requestCode, reservation)) Store.add(reservation);
    // 受信先を設定しているのに届かなかった場合は、完了画面で正直に伝える
    if (!sent.ok && !sent.noEndpoint) showDeliveryWarning(sent, reservation.code);
  }

  if (changing && reservation.delivered) {
    $('#h-done').textContent = changeUnchanged ? 'すでにこの日時でご予約済みです' : '日時を変更しました';
    const desc = $('#h-done').nextElementSibling;
    if (desc) desc.textContent = changeUnchanged
      ? '予約番号は変わりません。現在の予約内容はこちらです。'
      : '予約番号は変わりません。変更後の内容はこちらです。';
  }

  $('#done-code').textContent = reservation.code;
  $('#done-body').innerHTML = [
    ['ご来店日時', esc(`${formatDateJa(reservation.date)} ${reservation.time}〜`)],
    ['ご担当', esc(reservation.staffName)],
    ['メニュー', reservation.menus
      ? reservation.menus.map(m => esc(m.name)).join('<br />')
      : esc(reservation.menuText || '')],
    ['合計金額', `${esc(reservationTotalText(reservation))}${reservation.totalPrice ? '（税込）' : ''}`]
  ].map(([k, v]) => `<tr><th>${esc(k)}</th><td>${v}</td></tr>`).join('');

  const mypageLink = $('#done-mypage-link');
  if (mypageLink) {
    const safeCode = typeof reservation.code === 'string' && RESERVATION_CODE_PATTERN.test(reservation.code.trim())
      ? reservation.code.trim().toUpperCase() : '';
    mypageLink.href = safeCode ? `mypage.html?code=${encodeURIComponent(safeCode)}` : 'mypage.html';
  }

  // 完了画面の「カレンダーに追加」に、いま取れた予約を渡す
  const calBtn = $('#add-to-calendar');
  if (calBtn) {
    calBtn.disabled = !reservation.delivered;
    calBtn.onclick = reservation.delivered ? () => downloadIcs(reservation) : null;
  }

  renderDoneFollow(reservation);
  renderLineInvite();

  clearChangeTarget();
  clearDraft();
  // 次回この端末から予約されるときに入力し直さなくて済むように覚えておく
  saveProfile(state.customer);
  state.step = 6;
  renderStep();
  setSubmitting(false);
  window.scrollTo({ top: 0, behavior: preferredScrollBehavior() });
}

/* ---------- 完了画面のあとの案内 ----------
   ここまで来たお客様が最後に抱えるのは「本当に取れたのか」と
   「都合が変わったらどうすればいいのか」の2つです。
   その場で答えておかないと、確かめるために店に電話がかかります。
   （届かなかったときは showDeliveryWarning が別の顔に直すので、
     そのときは「メールを送りました」と言い切らないようにします） */
function renderDoneFollow(r) {
  const host = $('#done-follow');
  if (!host) return;
  /* 期限の言い方は common.js の deadlineLabel() に1本化しています。
     ここで同じ組み立てを書き写していたころは、店主が管理ページで期限を
     変えたときに、この画面だけが古い時刻を案内する余地が残っていました。 */
  const limit = deadlineLabel();
  const mail = r.delivered && r.customer && r.customer.email
    ? `<span>確認メールの宛先：<b>${esc(r.customer.email)}</b>。
         メールが届かない場合も、予約番号でご予約を確認できます。迷惑メールフォルダもご確認ください。</span>` : '';
  host.innerHTML = (Store.temporary
    ? '<span>この端末に控えを保存できません。予約番号はコピーするか画面を保存してください。画面を閉じた後も、予約番号と電話番号でご予約を確認できます。</span>' : '')
    + mail
    + '<span>予約番号はコピーするか、画面を保存してお控えください。メールが届かない・番号が分からない場合は、<a href="mypage.html#reservation-help">予約確認ページのご案内</a>をご確認ください。確認できないまま新しく予約し直さないでください。</span>'
    + (r.delivered ? `<span>ご都合が変わった場合は、<b>${esc(limit)}まで</b>
         「予約内容を確認する」から日時の変更・キャンセルができます。
         それ以降は${contactWay({ html: true })}</span>`
      : '<span>受付結果が未確認です。「予約内容を確認する」から最新の状態を確認してから、変更・キャンセルしてください。</span>');
}

/* 予約番号を控える。
   外を歩きながら5文字を手で書き写すのは、まず無理です。
   コピーできない端末（対応していない・許可されない）では、
   番号そのものは上に出したままなので行き止まりにはなりません。 */
async function copyCode() {
  const code = ($('#done-code').textContent || '').trim();
  const done = $('#copy-done');
  if (!code) return;
  try {
    await navigator.clipboard.writeText(code);
  } catch (e) {
    // 許可されない端末では、せめて選択された状態にして手で写せるようにする
    const range = document.createRange();
    range.selectNodeContents($('#done-code'));
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    if (done) { done.textContent = '上の番号を長押しでコピーしてください'; done.hidden = false; }
    return;
  }
  if (!done) return;
  done.textContent = 'コピーしました';
  done.hidden = false;
  setTimeout(() => { done.hidden = true; }, 4000);
}

/* ============================================================
 *  サマリー・ステップ制御
 * ============================================================ */
function updateSummary() {
  const menus = selectedMenus();
  const fee = nominationFee();
  const rows = [];

  rows.push(['メニュー', menus.length
    ? menus.map(m => `${esc(m.name)}<br /><small style="color:var(--ink-3)">${priceText(m)}／約${formatDuration(m.minutes)}</small>`).join('<br />')
    : '<span style="color:var(--ink-3)">未選択</span>']);

  rows.push(['ご担当', state.staffChosen
    ? esc(staffLabel(state.staffId)) + (fee > 0 ? `<br /><small style="color:var(--ink-3)">指名料 ${yen(fee)}</small>` : '')
    : '<span style="color:var(--ink-3)">未選択</span>']);

  rows.push(['日時', state.date && state.time
    ? `${formatDateJa(state.date, { short: true })} ${state.time}〜<br /><small style="color:var(--ink-3)">所要 約${formatDuration(totalMinutes())}</small>`
    : '<span style="color:var(--ink-3)">未選択</span>']);

  $('#summary-body').innerHTML = rows
    .map(([k, v]) => `<div class="summary-row"><dt>${k}</dt><dd>${v}</dd></div>`).join('');
  $('#summary-total').textContent = totalText();
  const hasQuote = menus.some(m => !m.price);
  $('#summary-note').textContent = !menus.length
    ? '※メニューをお選びいただくと合計金額が表示されます。'
    : hasQuote
      ? '※価格はカウンセリングのうえでお見積りいたします。'
      : '※髪の長さ・毛量により追加料金をいただく場合がございます。';
  // 選んだ瞬間に、メニュー引継ぎバナーと下のボタンも押せる状態に変える
  renderMenuHandoffBanner();
  renderStepCta();
}

function renderStep() {
  document.body.classList.toggle('reservation-change', !!changing);
  $$('.reserve-panel').forEach(p => {
    p.classList.toggle('is-active', Number(p.dataset.panel) === state.step);
  });
  let visibleStep = 0;
  $$('.step').forEach(s => {
    const n = Number(s.dataset.step);
    s.hidden = n === 2 && skipStaffStep();
    if (!s.hidden) visibleStep++;
    $('b', s).textContent = `STEP ${visibleStep}`;
    s.classList.toggle('is-current', n === state.step);
    s.classList.toggle('is-done', n < state.step);
    // 変更モードで通らないステップは、押せないことが分かるように薄くする
    s.classList.toggle('is-skipped', !!changing && (n === 1 || n === 2 || n === 4));
    if (n === state.step) s.setAttribute('aria-current', 'step');
    else s.removeAttribute('aria-current');
    $('button', s).disabled = s.hidden || n >= state.step || s.classList.contains('is-skipped');
  });
  $('#steps').style.display = state.step === 6 ? 'none' : '';
  $('#summary').style.display = state.step >= 5 ? 'none' : '';
  $('#reserve-layout').style.gridTemplateColumns = state.step >= 5 ? '1fr' : '';
  updateSummary();   // この中で下のボタンも描き直します
}

/* 画面下に貼りつく「次へ」。
   メニューは23件あるので、選んでから一覧の最後まで送らないと次に進めない、
   というのは操作としてつらすぎます。選んだ時点で押せるようにします。
   STEP5（確認）には出しません。送信ボタンを2か所に置くと二重送信の元になるためです。 */
/* label が関数なのは、1名の店では「スタッフの選択」という言い方が
   合わないためです（選びようがありません）。 */
const STEP_CTA = {
  1: { to: 2, label: () => (skipStaffStep() ? '日時の選択へ' : soloStylist() ? 'ご担当の確認へ' : 'スタッフの選択へ'),
       ok: () => hasMenu(), hint: 'メニューをお選びください' },
  2: { to: 3, label: () => '日時の選択へ', ok: () => state.staffChosen, hint: 'ご担当をお選びください' },
  3: { to: 4, label: () => 'お客様情報の入力へ', ok: () => !!(state.date && state.time), hint: 'ご来店日時をお選びください' },
  4: { to: 5, label: () => '入力内容の確認へ', ok: () => true }
};

function catalogVerified() {
  return !SALON.reservationEndpoint || (Catalog.loaded && Catalog.source === 'sheet');
}

function renderStepCta() {
  const host = $('#step-cta');
  if (!host) return;
  // 変更モードでは日時だけ選び直すので、STEP3 のときにだけ出します
  const cta = STEP_CTA[state.step];
  if (!cta || (changing && state.step !== 3)) { host.hidden = true; return; }

  const waiting = bookingStepTarget(cta.to) >= 3 && !catalogVerified();
  const ready = cta.ok() && !waiting;
  const info = waiting ? '最新の料金・受付条件を確認中です' : ready ? stepCtaInfo() : (cta.hint || '');
  $$('[data-next="2"]', $('#reserve-layout')).forEach(button => {
    button.disabled = !hasMenu() || (skipStaffStep() && !catalogVerified());
  });
  $$('[data-next="3"]', $('#reserve-layout')).forEach(button => { button.disabled = !catalogVerified(); });
  $$('[data-next="4"]', $('#reserve-layout')).forEach(button => { button.disabled = !(state.date && state.time) || !catalogVerified(); });
  const description = $('.step-cta-info', host);
  if (description.textContent !== info) description.textContent = info;
  const button = $('button', host);
  const label = cta.label();
  button.dataset.next = String(cta.to);
  button.disabled = !ready;
  if (button.textContent !== label) button.textContent = label;
  host.hidden = false;
}

/* ボタンの左に出す、いま選ばれている内容の短い要約 */
function stepCtaInfo() {
  if (state.step === 1) {
    const n = (state.couponId ? 1 : 0) + state.menuIds.length;
    // 0件のときに「0件 ／ —」と並べても読む値が無いので、次にすることだけ出します
    return n ? `${n}件 ／ ${totalText()} ／ 約${formatDuration(totalMinutes())}` : 'メニューをお選びください';
  }
  if (state.step === 2) return staffLabel(state.staffId);
  if (state.step === 3) return `${formatDateJa(state.date)} ${state.time}〜`;
  return '';
}

function goTo(step) {
  step = bookingStepTarget(step);
  if (step >= 3 && (!catalogVerified() || (SALON.draft && !changing))) {
    $('#catalog-status').focus();
    return;
  }
  /* 変更モードでは、メニュー・担当・お客様情報は元の予約のまま。
     日時（STEP3）から確認（STEP5）へ直行させる。 */
  if (changing) {
    if (step === 4) step = 5;
    if (step === 1 || step === 2) return;
  }

  // 前に進むときだけ入力チェック
  if (step > state.step) {
    if (state.step === 1 && !hasMenu()) {
      alert('メニューを1つ以上お選びください。');
      return;
    }
    if (state.step === 2 && !state.staffChosen) {
      alert('ご希望のスタッフ、または「指名なし」をお選びください。');
      return;
    }
    if (state.step === 3 && !(state.date && state.time)) {
      alert('ご来店日時をお選びください。');
      return;
    }
    if (state.step === 4 && !changing && !validateForm()) return;
  }

  state.step = step;
  if (step === 3) renderCalendar();
  if (step === 5) renderConfirm();
  saveDraft();
  renderStep();
  const heading = $('.reserve-panel.is-active .section-title');
  if (heading) {
    heading.setAttribute('tabindex', '-1');
    heading.focus({ preventScroll: true });
  }
  $('#steps').scrollIntoView({ block: 'start', behavior: 'auto' });
}

/* ---------- 日時の変更 ----------
   予約確認ページで「日時を変更する」を押すと、対象の予約が
   sessionStorage に置かれた状態でこのページに来ます。
   メニュー・担当・お客様情報はそのまま、日時だけ選び直してもらいます。 */
function clearChangeTarget() {
  try { sessionStorage.removeItem(CHANGE_KEY); } catch (e) { /* noop */ }
}

function loadChangeTarget() {
  /* ?change=1 なしの通常アクセスや戻る操作では古い変更対象を消し、新規予約として開く。
     ?change=1 のまま再読み込み・再確認したときは変更モードを保つため、完了まで消さない。 */
  const isChangeMode = new URLSearchParams(location.search).get('change') === '1';
  if (!isChangeMode) {
    clearChangeTarget();
    return false;
  }
  let raw = null;
  try { raw = sessionStorage.getItem(CHANGE_KEY); } catch (e) { return false; }
  if (!raw) return false;

  let target;
  try { target = JSON.parse(raw); } catch (e) { clearChangeTarget(); return false; }
  if (!target || !target.code) { clearChangeTarget(); return false; }

  changing = target;

  // メニューの選択を復元する。IDが分かるのはこの端末で取った予約だけ。
  state.couponId = null;
  state.menuIds = [];
  (target.menus || []).forEach(m => {
    if (SALON.coupons.some(c => c.id === m.id)) state.couponId = m.id;
    else if (allMenuItems().some(x => x.id === m.id)) state.menuIds.push(m.id);
  });

  const staff = SALON.staff.find(x => x.name === target.staffName);
  state.staffId = staff ? staff.id : null;
  state.staffChosen = true;
  state.date = null;
  state.time = null;
  return true;
}

/* 変更モードのとき、所要時間は元の予約のものを使う。
   別端末から照会した予約はメニューIDが分からないため、
   合計時間だけは台帳の値を信用します。 */
function changeMinutes() {
  return (changing && changing.totalMinutes) || null;
}

function renderChangeBanner() {
  if (!changing) return;
  const host = $('#change-notice');
  if (!host) return;
  host.hidden = false;
  host.innerHTML = `
    <b>日時の変更</b>
    <span>
      予約番号 ${esc(changing.code)}（${formatDateJa(changing.date)} ${esc(changing.time)}〜）の日時を変更します。
      メニュー・ご担当・お客様情報はそのままです。新しい日時をお選びください。
    </span>`;
}

/* ---------- URLパラメータからの事前選択 ----------
   search を渡さなければ現在のURLから読む。
   全画面を1ファイルにまとめたプレビュー版から明示的に渡せるようにしてある。 */
function applyQueryParams(search) {
  const params = new URLSearchParams(search || location.search);
  const requestedCoupons = params.getAll('coupon').flatMap(v => String(v).split(',')).map(v => v.trim()).filter(Boolean);
  const requestedMenus = params.getAll('menu').flatMap(v => String(v).split(',')).map(v => v.trim()).filter(Boolean);
  const requested = [...new Set([...requestedCoupons, ...requestedMenus])];
  const staff = params.get('staff');
  isRebookMode = params.get('rebook') === '1' && requested.length > 0;
  rebookMissing = false;

  if (requested.length) {
    queryMenuIds = requested;
    resetDateTime();
    state.step = 1;
    selectionEdited = true;
    state.couponId = null;
    state.menuIds = [];
    let unmatched = false;
    for (const id of requested) {
      if (!state.couponId && SALON.coupons.some(c => c.id === id)) {
        state.couponId = id;
      } else if (allMenuItems().some(m => m.id === id)) {
        if (!state.menuIds.includes(id)) state.menuIds.push(id);
      } else {
        unmatched = true;
      }
    }
    queryMenuSelected = !!(state.couponId || state.menuIds.length);
    if (isRebookMode && unmatched && !SALON.reservationEndpoint) {
      rebookMissing = true;
    }
  }
  if (staff && findStaff(staff)) {
    state.staffId = staff;
    state.staffChosen = true;
  }
}

/* スプレッドシートが届いたあと、選択を引き継ぐ。
   シート管理に切り替わるとメニューのIDが変わる（cp01 → sc0）ため、
   IDでは追えない。名前で同じものを探し直す。
   取得を待たずに描いているので、待っているあいだに選ばれることがある。 */
function remapSelection(before) {
  if (!before.couponId && !before.menuIds.length) return false;

  if (before.couponName) {
    const c = byName(SALON.coupons, before.couponName);
    state.couponId = c ? c.id : null;
  }
  state.menuIds = before.menuNames
    .map(n => { const m = byName(allMenuItems(), n); return m ? m.id : null; })
    .filter(Boolean);

  // 見つからなかったものがあれば、日時は選び直してもらう（所要時間が変わるため）
  const lost = (before.couponName && !state.couponId)
    || state.menuIds.length !== before.menuIds.length;
  if (lost) resetDateTime();
  return !!lost;
}

/* ---------- 起動 ---------- */
document.addEventListener('DOMContentLoaded', () => {
  const draft = loadDraft();
  reconcileSelections(draft);

  /* 日時変更で来た場合は、下書きより変更対象を優先する。
     変更中の予約自身は空き枠の判定から除いておく（元の時間の前後を選べるように）。 */
  if (loadChangeTarget()) {
    Availability.ignoreCode = changing.code;
    Availability.ignoreSlot = { date: changing.date, time: changing.time, staffId: state.staffId };
    clearDraft();
    renderChangeBanner();
    state.step = 3;
    // ボタンの文言も「予約」ではなく「変更」にする
    $('#submit-reservation').textContent = 'この日時に変更する';
    const lead = $('#confirm-lead');
    if (lead) lead.textContent = '変更後の内容をご確認のうえ、「この日時に変更する」を押してください。';
  } else {
    applyQueryParams();
    if (state.step === 6) state.step = 1;
    /* 選択が見当たらないときは最初からにします。
       ただしシート管理のときは、この時点ではまだ data.js の内容しか無く、
       IDが違うだけで「消えた」ように見えます。
       名前で引き継げる見込みがあるなら、シートが届くまで判断を待ちます。 */
    const mayRecover = !!SALON.reservationEndpoint && !!draft
      && !!(draft.couponName || (draft.menuNames && draft.menuNames.length));
    if (!hasMenu() && !mayRecover) state.step = 1;
  }

  // スタイリストが1名なら、その人を初めから選んでおく
  if (SALON.staff.length === 1 && !changing
      && (!state.staffChosen || (skipStaffStep() && state.staffId !== SALON.staff[0].id))) {
    const changedStaff = state.staffChosen && state.staffId !== SALON.staff[0].id;
    state.staffId = SALON.staff[0].id;
    state.staffChosen = true;
    if (changedStaff) {
      resetDateTime();
      if (state.step >= 3) state.step = 3;
    }
  }
  if (skipStaffStep() && state.step === 2) state.step = 1;

  initStep1();
  initStep2();
  initStep3();
  initStep4();

  $('#reserve-layout').addEventListener('click', e => {
    if (submitting) return;
    const next = e.target.closest('[data-next]');
    if (next) { goTo(Number(next.dataset.next)); return; }
    const prev = e.target.closest('[data-prev]');
    if (prev) { goTo(Number(prev.dataset.prev)); }
  });

  /* 同意欄の文にも受付期限が入ります。直書きしてあると、店主が管理ページで
     期限を変えたときにここだけ古い時刻のままになります。お客様が同意する
     文言がずれているのは、いちばんまずい残り方です。 */
  const renderAgreeText = () => {
    const agree = $('#agree-text');
    if (!agree) return;
    agree.innerHTML = `キャンセルポリシー（${esc(deadlineLabel())}以降のキャンセルは`
      + 'お電話でご連絡ください）に同意します<span class="required">必須</span>';
  };
  renderAgreeText();

  $('#submit-reservation').addEventListener('click', submitReservation);
  $('#copy-code').addEventListener('click', copyCode);
  $('#catalog-status').addEventListener('click', event => {
    if (!event.target.closest('[data-catalog-retry]')) return;
    saveDraft();
    window.location.reload();
  });

  const previewCoupons = SALON.coupons;
  const previewMenus = allMenuItems();
  document.body.classList.toggle('catalog-preview', !changing && state.step <= 2);
  const catalogReady = Catalog.load();
  catalogReady.then(source => {
    document.body.classList.remove('catalog-preview');
    if (SALON.reservationEndpoint && source !== 'sheet') {
      const status = $('#catalog-status');
      if (status) {
        status.classList.add('is-warn');
        status.setAttribute('role', 'alert');
      }
      setHtml(status, '最新のメニューと受付条件を確認できません。日時の選択へは進めません。もう一度確認するか、店舗へお問い合わせください。'
        + ' <button class="btn btn-outline btn-sm" type="button" data-catalog-retry>もう一度確認する</button>'
        + (SALON.tel ? ` <a href="tel:${esc(SALON.tel.replace(/-/g, ''))}">店舗へ電話する</a>` : ''));
      return;
    }
    document.body.classList.remove('catalog-unverified');
    if (source !== 'sheet') return;
    renderAgreeText();
    let handledQuery = false;
    if (queryMenuIds.length && !changing) {
      const requested = queryMenuIds;
      queryMenuIds = [];
      let matchedCoupon = null;
      const matchedMenus = [];
      let unmatchedCount = 0;
      const liveItems = allMenuItems();
      for (const id of requested) {
        if (!matchedCoupon && SALON.coupons.some(c => c.id === id)) {
          matchedCoupon = id;
        } else if (liveItems.some(m => m.id === id)) {
          if (!matchedMenus.includes(id)) matchedMenus.push(id);
        } else {
          // 公開スナップショットID（例: cp01 / m01）がシートIDへ変わった場合は名前で引き継ぐ
          const prevCoupon = previewCoupons.find(c => c.id === id);
          const remappedCoupon = prevCoupon ? byName(SALON.coupons, prevCoupon.title) : null;
          const prevMenu = previewMenus.find(m => m.id === id);
          const remappedMenu = prevMenu ? byName(liveItems, prevMenu.name) : null;
          if (!matchedCoupon && remappedCoupon) {
            matchedCoupon = remappedCoupon.id;
          } else if (remappedMenu) {
            if (!matchedMenus.includes(remappedMenu.id)) matchedMenus.push(remappedMenu.id);
          } else {
            unmatchedCount++;
          }
        }
      }
      state.couponId = matchedCoupon;
      state.menuIds = matchedMenus;
      queryMenuSelected = !!(matchedCoupon || matchedMenus.length);
      rebookMissing = isRebookMode && unmatchedCount > 0;
      resetDateTime();
      state.step = 1;
      handledQuery = true;
    }
    if (!handledQuery) {
      const previous = !selectionEdited && draft && Array.isArray(draft.menuDetails)
        ? draft.menuDetails : selectedMenus(previewCoupons, previewMenus);
      const coupon = previous.find(menu => menu.isCoupon);
      const menus = previous.filter(menu => !menu.isCoupon);
      const saved = !selectionEdited && draft ? draft : {};
      const before = {
        couponId: state.couponId,
        couponName: (coupon && coupon.name) || saved.couponName || '',
        menuIds: [...state.menuIds],
        menuNames: menus.length ? menus.map(menu => menu.name) : (saved.menuNames || [])
      };
      if (!before.couponId && before.couponName) before.couponId = 'pending';
      if (!before.menuIds.length && before.menuNames.length) {
        before.menuIds = before.menuNames.map(() => 'pending');
      }
      const lost = remapSelection(before);
      const current = selectedMenus();
      const changed = lost || previous.some(menu => {
        const latest = current.find(item => item.name === menu.name && item.isCoupon === menu.isCoupon);
        return !latest || ['price', 'priceFrom', 'minutes'].some(key => latest[key] !== menu[key]);
      });
      if (changed && !changing) {
        state.couponId = null;
        state.menuIds = [];
        resetDateTime();
        state.step = 1;
        const notice = $('#catalog-change-notice');
        notice.hidden = false;
        notice.textContent = '選択したメニューの料金・所要時間、または掲載内容が更新されました。最新の内容でメニューを選び直してください。';
      }
    }
    // 引き継げなかったときは、ここで最初に戻します（待っていた判断）
    if (!hasMenu() && !changing) state.step = 1;
    if (!changing && state.step >= 4 && !(state.date && state.time)) state.step = 3;
    initStep1();
    renderStaffChoices();
    if (state.step === 3) renderCalendar();
    if (state.step === 5) renderConfirm();
    updateSummary();
    renderStep();
    saveDraft();
  });

  /* 他のお客様の予約状況を取得し、届いたらカレンダーを描き直す。
     取りにいっているあいだは、そう書いておきます。届く前のカレンダーは
     この端末の記録だけで描いた古いもので、黙って出しておくと
     お客様はそれを最新だと思って選びます。 */
  showCalendarLoading(true);
  catalogReady.then(source => {
    if (SALON.reservationEndpoint && source !== 'sheet') return false;
    return Remote.load();
  }).then(ok => {
    showCalendarLoading(false);
    if (ok && state.step === 3) renderCalendar();
  });

  /* 開きっぱなしのカレンダーを、戻ってきたときに描き直します。

     スマホは、ほかの用事のあいだ画面をそのまま残します。朝に開いた
     カレンダーを昼に見ると、もう過ぎた時間が「空いています」の顔で
     並んでいます。それを選んで、お名前も電話番号も入れたところで
     断られるのは、いちばん徒労です。

     選んでいた時間がもう取れないときは、その場でお伝えして選び直して
     いただきます。黙って選択を外すと、何が起きたのか分かりません。 */
  const refreshCalendar = async () => {
    if (state.step !== 3 || document.hidden) return;
    if (!Catalog.loaded || (SALON.reservationEndpoint && Catalog.source !== 'sheet')) return;
    showCalendarLoading(true);
    await Remote.load(true);
    showCalendarLoading(false);
    if (state.step !== 3 || document.hidden) return;
    const had = state.date && state.time
      ? { date: state.date, time: state.time } : null;
    const info = had ? Availability.slotInfo(had.date, had.time, state.staffId, totalMinutes()) : null;
    if (info && !info.available) {
      state.time = null;
      renderCalendar();
      updateSummary();
      renderStepCta();
      alert(info.reason === 'unverified'
        ? slotStopMessage(info.reason)
        : `${formatDateJa(had.date)} ${had.time} は、ただいまお受けできなくなりました。\n別の日時をお選びください。`);
      return;
    }
    renderCalendar();
  };
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshCalendar(); });
  window.addEventListener('focus', refreshCalendar);
  // 開いたまま眺めているあいだも、5分ごとに見直します
  setInterval(refreshCalendar, 5 * 60 * 1000);

  // ステップ表示をクリックして戻れるように
  $('#steps').addEventListener('click', e => {
    const step = e.target.closest('.step');
    if (!step) return;
    // 送信中に飛ばれると、送っている内容と画面が食い違う
    if (submitting) return;
    const n = Number(step.dataset.step);
    if (n < state.step) goTo(n);
  });

  if (!changing && state.step >= 4 && !(state.date && state.time)) state.step = 3;
  if (state.step === 3) renderCalendar();
  if (state.step === 5) renderConfirm();
  renderStep();
});

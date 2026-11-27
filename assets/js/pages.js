/* ============================================================
 *  一覧系ページ（TOP / メニュー / スタッフ / スタイル / 口コミ）の描画
 * ============================================================ */

/* ---------- 共通パーツ ---------- */

/* 写真が用意できていない箇所は、バーバーポールを思わせる斜めのストライプで埋めます。
   「画像が抜けている」ではなく、意図した意匠に見せるためです。

   写真は意匠の上に重ねる。ファイルが無ければ img が取り除かれ、
   下のストライプがそのまま見えるので、置くだけで切り替わります。 */
function safeHue(value) {
  const hue = Number(value);
  return Number.isFinite(hue) ? hue : 0;
}

function photoOrPlaceholder(item, label, cls, alt) {
  return `
    <div class="${cls} ph" style="--ph-hue:${safeHue(item.hue)};">
      <span class="ph-stripes" aria-hidden="true"></span>
      ${label ? `<span class="ph-label">${esc(label)}</span>` : ''}
      ${item.image ? `<img class="ph-photo" src="${esc(item.image)}" alt="${esc(alt)}" loading="lazy" />` : ''}
    </div>`;
}

/* 価格の表示。
   0 は「デザインにより変動」「相談」の意味なので金額を出さない。
   priceFrom が true のものは「〜」を付ける（掲載が ¥4,000〜 の形式）。 */
function priceLabel(item) {
  if (!item.price) return '<span class="price-quote">カウンセリングでお見積り</span>';
  return `${yen(item.price)}${item.priceFrom ? '〜' : ''}<small>（税込）</small>`;
}

function couponCard(c) {
  const badgeClass = c.badge === '再来' ? ' is-repeat' : c.badge === '全員' ? ' is-all' : '';
  const off = c.listPrice && c.listPrice > c.price
    ? `<div class="price-list">通常 ${yen(c.listPrice)}</div>` : '';
  /* 説明・条件はシートで空欄にできます（どちらも任意の欄です）。
     そのまま出していたころは、条件が空の行に「※」だけが残り、
     書きかけのメニューを出しているように見えました。中身があるときだけ出します。 */
  const detail = String(c.detail ?? '').trim();
  const terms = String(c.terms ?? '').trim();
  /* 掲載の「カット・カラー」などのタグ。何の施術が入っているのかが
     タイトルからは読み取りにくい（「当日一緒に考えましょう！」など）ので、
     掲載と同じく見出しの下に出します。
     シートから読んだおすすめメニューにはタグ欄がないので、無いこともあります。 */
  const tags = Array.isArray(c.tags) ? c.tags.filter(t => String(t).trim()) : [];
  return `
    <article class="coupon">
      ${c.image ? `<img class="coupon-photo ph-photo-opt" src="${esc(c.image)}" alt="" />` : ''}
      <div>
        <span class="coupon-badge${badgeClass}">${esc(c.badge)}</span>
        <h3>${esc(c.title)}</h3>
        ${tags.length ? `<ul class="tag-list">${tags.map(t => `<li class="tag">${esc(t)}</li>`).join('')}</ul>` : ''}
        ${detail ? `<p class="coupon-detail">${esc(detail)}</p>` : ''}
        ${terms ? `<p class="coupon-terms">※${esc(terms)}</p>` : ''}
      </div>
      <div class="coupon-price">
        <div>
          ${off}
          <div class="price-now">${priceLabel(c)}</div>
          <div class="price-min">所要 約${formatDuration(c.minutes)}</div>
        </div>
        <a class="btn btn-primary btn-sm" href="reserve.html?menu=${encodeURIComponent(c.id)}">${SALON.draft ? '予約について' : 'このメニューで予約'}</a>
      </div>
    </article>`;
}

/* 紹介文と、掲載の「得意な技術」「趣味・マイブーム」。
   後の2つは無い場合もある（シートから読んだスタッフには入っていません）ので、
   中身があるときだけ見出しを付けて出します。
   .staff-message は flex:1 で余白を吸う欄なので、3つ並べると余白の取り合いに
   なります。1つのまとまりとして包み、中で段落を分けています。 */
function staffTextHtml(s) {
  const extra = [['得意な技術', s.skills], ['趣味・マイブーム', s.hobby]]
    .filter(([, v]) => String(v ?? '').trim())
    .map(([label, v]) => `<div><dt>${esc(label)}</dt><dd>${esc(v)}</dd></div>`)
    .join('');
  return `<div class="staff-message"><p>${esc(s.message)}</p>${extra ? `<dl class="staff-details">${extra}</dl>` : ''}</div>`;
}

function staffCard(s, { preview = false } = {}) {
  const fee = s.nominationFee > 0 ? `指名料 ${yen(s.nominationFee)}` : '指名料なし';
  const meta = s.years ? `経験${s.years}年` : '';
  // 在籍1名のサロンでは、グリッドに1枚だけ置くと寂しいので横並びの大きめカードにする
  const isSolo = SALON.staff.length === 1;
  const solo = isSolo ? ' staff-card-solo' : '';
  /* 在籍1名の店では、予約画面に「指名なし」が出ません（reserve.js）。
     それなのに「指名して予約」と書くと、指名しない道もあるように読めます。
     選ばなかったときの担当を探して、お客様が予約画面で迷います。 */
  const cta = SALON.draft ? '予約について'
    : isSolo ? `${esc(s.name)}に予約する` : `${esc(s.name)}を指名して予約`;

  return `
    <article class="staff-card${solo}">
      <div class="avatar ph" style="--ph-hue:${safeHue(s.hue)};">
        <span class="ph-stripes" aria-hidden="true"></span>
        ${s.image ? `<img class="ph-photo" src="${esc(s.image)}" alt="${esc(s.name)}" loading="lazy" />` : ''}
      </div>
      <div class="staff-body">
        <h3 class="staff-name">${esc(s.name)}</h3>
        ${meta ? `<p class="staff-kana">${esc(meta)}</p>` : ''}
        <ul class="tag-list">${s.tags.map(t => `<li class="tag">${esc(t)}</li>`).join('')}</ul>
        ${preview ? `<div class="staff-message"><p>${esc(s.message)}</p></div>` : staffTextHtml(s)}
        <div class="staff-booking">
          <p class="staff-fee">${esc(fee)}</p>
          ${preview ? '<a class="btn btn-ghost btn-sm" href="staff.html">プロフィールを見る</a>' : ''}
          <a class="btn btn-outline btn-sm" href="reserve.html?staff=${encodeURIComponent(s.id)}">${cta}</a>
        </div>
      </div>
    </article>`;
}

function styleCard(sy) {
  /* 掲載の説明文（「癖毛の方は曲がる縮毛矯正、直毛の方は…」）。
     タイトルとタグだけだと語の羅列に見えて、どういうスタイルなのかが
     いちばん伝わる一文が読めません。シートで空にもできる欄なので、
     中身があるときだけ出します。 */
  const detail = String(sy.detail ?? '').trim();
  return `
    <article class="style-card">
      ${photoOrPlaceholder(sy, '', 'style-thumb', sy.title)}
      <div class="style-body">
        <h3 class="style-title">${esc(sy.title)}</h3>
        ${/* 灰色のままだと分類・タグと同じ見た目に埋もれるので、本文の色にします
              （style.css は別の作業者が触っているので、ここで指定しています） */ ''}
        ${detail ? `<p class="style-meta" style="color:var(--text-2);">${esc(detail)}</p>` : ''}
        ${/* 押すと、このスタイルの名前をご要望欄まで持っていきます
              （common.js の rememberStyleRequest → 予約ページの takeStyleRequest）。
              以前は一覧の下に「このイメージで予約する」が1つあるだけで、どのスタイルも
              指していませんでした。お客様は名前を自分で書き写すことになっていました。
              URLには載せません。この端末の中だけで渡します。
              文字を2つに分けているのは、折り返す場所を決めるためです。
              1つの文字列だと、狭い画面で「このスタイルで予」「約」と割れます。 */ ''}
        <a class="btn btn-outline btn-sm style-book" href="reserve.html"
           data-style="${esc(sy.title)}">${SALON.draft
             ? '<span>予約</span><span>について</span>'
             : '<span>このスタイルで</span><span>予約</span>'}</a>
      </div>
    </article>`;
}

function wireStylePhotos(root = document) {
  if (typeof HTMLDialogElement === 'undefined' || typeof HTMLDialogElement.prototype.showModal !== 'function') return;
  root.querySelectorAll('.style-thumb').forEach(thumb => {
    const photo = thumb.querySelector('img.ph-photo');
    if (!photo || thumb.querySelector('.style-photo-open')) return;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'style-photo-open';
    button.setAttribute('aria-label', `${photo.alt}の写真を拡大`);
    button.innerHTML = '<span>写真を拡大</span>';
    button.disabled = !photo.complete || !photo.naturalWidth;
    if (button.disabled) button.setAttribute('aria-hidden', 'true');
    photo.addEventListener('load', () => { button.disabled = false; button.hidden = false; button.removeAttribute('aria-hidden'); });
    photo.addEventListener('error', () => { button.disabled = true; button.hidden = true; });
    button.addEventListener('click', () => openStylePhoto(button));
    thumb.append(button);
  });
}

function openStylePhoto(button) {
  if (document.querySelector('.style-photo-dialog')) return;
  const photo = button.closest('.style-thumb').querySelector('img.ph-photo');
  if (!photo || !photo.complete || !photo.naturalWidth) return;
  const title = button.closest('.style-card').querySelector('.style-title').textContent;
  const dialog = document.createElement('dialog');
  dialog.className = 'style-photo-dialog';
  dialog.setAttribute('aria-labelledby', 'style-photo-title');
  dialog.innerHTML = '<form method="dialog"><button class="btn btn-outline btn-sm" autofocus>閉じる</button></form>'
    + `<figure><img src="${esc(photo.getAttribute('src'))}" alt="${esc(photo.alt)}" />`
    + `<figcaption id="style-photo-title">${esc(title)}</figcaption></figure>`;
  dialog.addEventListener('close', () => {
    dialog.remove();
    if (button.isConnected) button.focus({ preventScroll: true });
  }, { once: true });
  document.body.append(dialog);
  dialog.showModal();
}

/* スタイルのボタンは、一覧を描き直すたびに作り直されます。
   カード1枚ずつに付けると張り直しになるので、まとめて受けます。 */
function bindStyleBooking() {
  bindOnce('style-book', () => document.addEventListener('click', e => {
    const btn = e.target.closest('.style-book');
    if (btn) rememberStyleRequest(btn.dataset.style);
  }));
}

function reviewCard(r) {
  // 年代・性代はどちらも任意。空の項目で「（30代・）」のようにならないようにする
  const who = [r.age, r.gender].filter(Boolean).join('・');
  const meta = [who ? `（${esc(who)}）` : '', r.date ? '／' + formatDateJa(r.date, { short: true }) : ''].join('');

  // シート由来の口コミは担当を名前で持っている（IDは持たない）
  const st = findStaff(r.staffId);
  const staffName = (st && st.name) || r.staffName || '';

  const foot = [
    staffName ? `担当：${esc(staffName)}` : '',
    r.menu ? `ご利用メニュー：${esc(r.menu)}` : ''
  ].filter(Boolean).join('／');

  return `
    <article class="review">
      <div class="review-head">
        <span class="review-score">${stars(r.score)}</span>
        <strong style="font-family:var(--font-en);">${r.score.toFixed(1)}</strong>
        <span class="review-user">${esc(r.nickname)}さん${meta}</span>
      </div>
      ${r.title ? `<h3>${esc(r.title)}</h3>` : ''}
      <p class="review-body">${esc(r.body)}</p>
      ${foot ? `<p class="review-foot">${foot}</p>` : ''}
    </article>`;
}

/* 価格が決まっていない行（シートの価格欄が空 or 0）の呼び方。
   おすすめメニューは「カウンセリングでお見積り」、単品は場所が狭いので「お見積り」。
   同じ状態を「ご相談」と呼んでいたころは、店が README のとおり価格欄を空にしても
   ページによって別の言葉が出て、値段の付け忘れのように見えていました。
   予約ページ・予約確認ページも「お見積り」なので、そちらに揃えます。 */
function menuGroupHtml(cat) {
  const rows = cat.items.map(m => `
    <a class="menu-row" href="reserve.html?menu=${encodeURIComponent(m.id)}">
      ${m.image ? `<img class="menu-row-photo ph-photo-opt" src="${esc(m.image)}" alt="" />` : ''}
      <div>
        <p class="menu-row-name">${esc(m.name)}</p>
        ${m.note ? `<p class="menu-row-note">${esc(m.note)}</p>` : ''}
      </div>
      <div class="menu-row-meta">
        <p class="menu-row-price">${m.price ? yen(m.price) + (m.priceFrom ? '〜' : '') : 'お見積り'}</p>
        <p class="menu-row-time">約${formatDuration(m.minutes)}</p>
        <span class="menu-row-action">${SALON.draft ? '予約について' : 'このメニューで予約'}</span>
      </div>
    </a>`).join('');
  return `<div class="menu-group" id="cat-${esc(cat.id)}"><h3>${esc(cat.name)}</h3>${rows}</div>`;
}

/* 口コミが1件も無いときの案内。
   架空の口コミは載せないので（景品表示法）、ここは必ず通る道です。

   「ご来店後のアンケートにご協力ください」と書いていましたが、
   アンケートは送っていません。送られてくるものを待たれると、
   いつまでも書いていただけません。書ける場所をそのまま伝えます。
   受信先を入れる前は投稿フォーム自体を出していない（initReviewForm）ので、
   そのあいだは案内も出しません。無いものを探させないためです。 */
function reviewEmptyHtml({ formHere = false } = {}) {
  return `<a class="btn btn-outline" href="${esc(googleReviewViewUrl())}" target="_blank" rel="noopener noreferrer">Googleで口コミを見る</a>`;
}

/* トップを開いた方が最初に読む1行。
   いまトップの上半分にあるのは、英字のロゴと「ESTD 2026 — RYUGASAKI, IBARAKI」、
   そのあとに「イタリア発、東京経由。」というキャッチコピーです。
   龍ケ崎で「フェード」「白髪ぼかし」を探して流れてきた方には、
   自分向きの店かどうかがここまで読んでも分かりません。

   店が掲載名に自分で書いている「メンズカット/縮毛矯正 /白髪ぼかし」と、
   住所の市名だけを、日本語で先に出します。
   どちらも data.js にある店の言葉で、こちらで文章は作っていません。
   掲載名の書き方が変わって「」が無くなったときは、何も出しません。

   地名と専門を分けて返すのは、折り返す場所を決めるためです。
   1つの文字列にすると「茨城県龍ケ崎市｜メンズカ／ット/縮毛矯正…」のように
   語の途中で折れます（日本語はどこでも折り返せるため）。 */
function heroTaglineParts() {
  const rawSpec = (String(SALON.fullName || '').match(/「([^」]+)」/) || [])[1] || '';
  const spec = rawSpec.replace(/\s*\/\s*/g, ' / ').trim();
  const area = (String(SALON.address || '').match(/^.*?[市区町村]/) || [])[0] || '';
  return [area, spec].filter(Boolean);
}

function homeFactsHtml() {
  const b = SALON.business || {};
  const closedShort = Array.isArray(b.closedWeekdays) && b.closedWeekdays.length
    ? b.closedWeekdays.map(d => WEEKDAY_JA[d]).join('・') + '曜定休'
    : /不定休/.test(String(b.closedNote || '')) ? '不定休' : '年中無休';
  const hoursValue = b.openTime && b.closeTime ? `${b.openTime}–${b.closeTime}` : '';
  const hoursSub = [b.lastOrder ? `最終受付 ${b.lastOrder}` : '', closedShort].filter(Boolean).join('・');

  const isReservedOnly = Array.isArray(SALON.features) && SALON.features.includes('完全予約制');
  const styleValue = isReservedOnly ? '完全予約制' : '予約優先';
  const styleSub = SALON.staff && SALON.staff.length === 1
    ? '1名専任・マンツーマン'
    : SALON.staff && SALON.staff.length > 1 ? `スタイリスト${SALON.staff.length}名` : '';

  const accessFirst = String(SALON.access || '').split(/[。・]/)[0].trim().replace(/より/, ' ');
  const parkingRaw = String(SALON.parking || '').trim();
  const parkCount = parkingRaw.match(/(\d+)\s*台/)?.[1];
  const parkingSub = parkCount
    ? `${/目の前/.test(parkingRaw) ? '店舗前 ' : ''}駐車場${parkCount}台`
    : parkingRaw;

  const cutPrices = [
    ...(SALON.coupons || []).filter(c => Number(c.price) > 0 && Array.isArray(c.tags) && c.tags.includes('カット')).map(c => Number(c.price)),
    ...(SALON.menuCategories || []).filter(cat => /カット/.test(String(cat.name || '')))
      .flatMap(cat => (cat.items || []).filter(m => Number(m.price) > 0 && !/メンテナンス/.test(String(m.name || ''))).map(m => Number(m.price)))
  ];
  const minCut = cutPrices.length ? Math.min(...cutPrices) : null;
  const noFee = SALON.staff && SALON.staff.length === 1 && !(SALON.staff[0].nominationFee > 0);
  const priceValue = minCut ? `${yen(minCut)}〜` : '';
  const priceSub = noFee ? '税込・指名料なし' : '全メニュー税込';

  const items = [
    { en: 'HOURS', ja: '営業時間', value: hoursValue, sub: hoursSub },
    { en: 'STYLE', ja: '施術体制', value: styleValue, sub: styleSub },
    { en: 'ACCESS', ja: 'アクセス', value: accessFirst, sub: parkingSub },
    { en: 'CUT', ja: 'カット目安', value: priceValue, sub: priceSub }
  ].filter(item => item.value);

  if (!items.length) return '';
  return `<dl class="facts-strip">${items.map(item => `
      <div class="fact-item">
        <dt><span class="fact-en" lang="en">${esc(item.en)}</span><span>${esc(item.ja)}</span></dt>
        <dd><strong>${esc(item.value)}</strong>${item.sub ? `<span>${esc(item.sub)}</span>` : ''}</dd>
      </div>`).join('')}</dl>`;
}

/* 「ご担当」の案内。在籍人数で書き分けます。
   1名の店に「「指名なし」でご予約いただいた場合は空いているスタッフが担当」と
   書いてあると、他にも人がいるように読めます。実際は予約画面に「指名なし」が
   出ず（reserve.js）、お客様は無い選択肢を探すことになります。
   店舗情報の「スタイリスト1名（マンツーマン施術）」とも食い違います。 */
function staffNoteHtml() {
  if (SALON.staff.length === 1) {
    const s = SALON.staff[0];
    return '<b>ご担当について</b><span>当店はスタイリスト1名のマンツーマン施術です。'
      + `カウンセリングから仕上げまで、すべて${esc(s.name)}が担当いたします。`
      + (s.nominationFee > 0 ? '' : '指名料はいただきません。')
      + '</span>';
  }
  return '<b>指名について</b><span>指名料はスタイリストごとに異なります。'
    + '「指名なし」でご予約いただいた場合は、ご来店時に空いているスタッフが担当いたします。</span>';
}

/* ---------- FAQ ---------- */
function renderFaq(host) {
  if (!host) return;
  setHtml(host, SALON.faq.map((f, i) => `
    <div class="faq-item" data-faq="${i}">
      <button class="faq-q" type="button" aria-expanded="false" aria-controls="${esc(host.id)}-answer-${i}">${esc(f.q)}</button>
      <div class="faq-a" id="${esc(host.id)}-answer-${i}"><span>${esc(SALON.draft && f.q === '予約は必要ですか？' ? 'ご予約については店舗へお問い合わせください。' : String(f.a).replace(/\{受付期限\}/g, deadlineLabel()))}</span></div>
    </div>`).join(''));

  bindOnce('faq', () => host.addEventListener('click', e => {
    const btn = e.target.closest('.faq-q');
    if (!btn) return;
    const item = btn.closest('.faq-item');
    const open = item.classList.toggle('is-open');
    btn.setAttribute('aria-expanded', String(open));
  }));
}

/* ---------- 店舗情報 ---------- */
/* 道案内は「◯お車で…※駐車場…◯公共機関…」と一続きの文で届きます。
   文言は変えず、見出しの記号（◯・※）の前で改行して、行き方ごとに読めるようにします。 */
function directionsLines(text) {
  return String(text || '').replace(/[ \t\u3000]*(?=[◯○●※])/g, '\n').replace(/^\n+/, '');
}

function renderSalonInfo(host) {
  if (!host) return;
  const b = SALON.business;
  /* 定休日。曜日が決まっていない店で「年中無休」とだけ出すと、
     いつ行っても開いていると読まれます。この店は不定休で、出張の週は
     出勤日数が減ります。掲載の注記（closedNote）があればそれを出します。 */
  const closed = [b.closedWeekdays.map(d => WEEKDAY_JA[d] + '曜日').join('・'), b.closedNote]
    .filter(Boolean).join('\n') || '年中無休';
  const hours = `${b.openTime}〜${b.closeTime}（最終受付 ${b.lastOrder}）`
    + (b.note ? `\n※${b.note}` : '');

  /* 3つ目の要素を入れた行は、その HTML をそのまま出します（入れなければ文字のまま）。
     電話番号だけは押せるようにします。スマホ幅ではヘッダーのTEL表示が消えるので
     （style.css の .header-tel）、番号が出ているのはこの表だけです。
     文字のままだと、当日の遅れを伝えたい方が番号を選んで写す手間を踏みます。 */
  const rows = [
    ['店名', `${SALON.name} ${SALON.nameSub || ''}`.trim()],
    ['電話番号', SALON.tel,
      SALON.tel ? `<a href="tel:${esc(SALON.tel.replace(/-/g, ''))}">${esc(SALON.tel)}</a>` : ''],
    ['住所', SALON.address],
    ['アクセス', SALON.access],
    ['道案内', directionsLines(SALON.directions)],
    ['営業時間', hours],
    ['定休日', closed],
    ['駐車場', SALON.parking],
    ['支払方法', SALON.payment]
  ];
  // 未確認で空にしてある項目は、行ごと出さない
  host.innerHTML = rows
    .filter(([, v]) => v)
    .map(([k, v, html]) =>
      `<tr><th>${esc(k)}</th><td>${html || esc(v).replace(/\n/g, '<br />')}</td></tr>`)
    .join('');

  renderMapLinks(host.closest('section'));
}

function mapQuery() {
  return SALON.mapQuery || SALON.address;
}

function homeAccessHtml() {
  const query = encodeURIComponent(mapQuery() || '');
  let embedUrl = '';
  try {
    const url = new URL(SALON.mapEmbedUrl);
    if (url.origin === 'https://www.google.com' && url.pathname === '/maps/embed'
        && url.searchParams.has('pb') && !url.username && !url.password) embedUrl = url.href;
  } catch {}
  return `<div class="access-map">
      ${embedUrl ? `<iframe src="${esc(embedUrl)}" title="${esc(SALON.name)}の場所を示すGoogleマップ" width="600" height="450" loading="lazy" referrerpolicy="strict-origin-when-cross-origin" allowfullscreen></iframe>` : '<p class="map-note">地図はGoogleマップでご確認いただけます。</p>'}
      <div class="map-actions">
        <a class="btn btn-primary" href="https://www.google.com/maps/dir/?api=1&destination=${query}" target="_blank" rel="noopener noreferrer">ここへの経路を調べる</a>
        <a class="access-map-link" href="https://www.google.com/maps/search/?api=1&query=${query}" target="_blank" rel="noopener noreferrer">大きな地図で見る</a>
      </div>
    </div>`;
}

function renderMapLinks(section) {
  if (!section || $('.map-actions', section)) return;
  const q = encodeURIComponent(mapQuery());
  const table = $('.info-table', section);
  if (!table) return;

  table.insertAdjacentHTML('afterend', `
    <div class="map-actions">
      <a class="btn btn-outline" target="_blank" rel="noopener"
         href="https://www.google.com/maps/search/?api=1&query=${q}">地図で見る</a>
      <a class="btn btn-primary" target="_blank" rel="noopener"
         href="https://www.google.com/maps/dir/?api=1&destination=${q}">ここへの経路を調べる</a>
    </div>
    <p class="map-note">「経路を調べる」を押すと、今いる場所からの道順がGoogleマップで開きます。</p>`);
}

/* トップの「ヘアスタイル」に出す数点。

   ここは一覧ではありません。スタイルの一覧は gallery.html にあります。
   トップの節が答えるべきなのは「この店はどんな仕事をするのか」で、
   先頭から4件そのまま出すと、gallery.html の1画面目と同じものが並び、
   節が2つあるだけになります。掲載の並びが似たスタイルで始まっていると、
   4枚とも同じような髪型になることもあります。

   分類（センターパート・白髪ぼかし・スパイキーショート・パーマ）から
   1点ずつ拾って、店の幅が見えるようにします。分類が4つに満たないときは、
   残りを掲載の並びで埋めます。選んでいるだけで、内容は足していません。 */
function homeStyles(limit = 4) {
  const 出した分類 = new Set();
  const 代表 = SALON.styles.filter(s => {
    if (出した分類.has(s.length)) return false;
    出した分類.add(s.length);
    return true;
  });
  // 分類が少ない店では、そのぶんを掲載の並びから足す
  return [...new Set([...代表, ...SALON.styles])].slice(0, limit);
}

function renderHomeReviewLink() {
  const link = $('#home-review-link');
  if (!link) return;
  const box = link.parentElement;
  link.textContent = '口コミの投稿方法';
  link.href = 'reviews.html';
  box.hidden = false;
}

function homePhotoHtml() {
  return `${SALON.heroImage ? `<img class="hero-photo ph-photo-opt" src="${esc(SALON.heroImage)}" alt="${esc(SALON.name)}の店内" width="1280" height="1061" fetchpriority="high" />` : ''}`;
}

function homeCatchHtml() {
  return [SALON.name, SALON.nameSub].filter(Boolean)
    .map((text, index) => `<span class="${index === 0 ? 'hero-name' : 'hero-category'}">${esc(text)}</span>`).join(' ');
}

/* ---------- ページごとの初期化 ---------- */
function initHome() {
  /* 管理ページの「お知らせ」。入力されているときだけ帯を出します。
     入れても出ないと、店側は入力欄を信用しなくなります。 */
  const noticeBox = $('#shop-notice');
  if (noticeBox) {
    const notice = String(SALON.notice || '').trim();
    const paused = 'ネット予約は準備中です。ご予約については店舗へお問い合わせください。';
    const text = SALON.draft
      ? (notice.includes('準備中') ? notice : [paused, notice].filter(Boolean).join(' '))
      : notice;
    $('#shop-notice-text').textContent = text;
    noticeBox.hidden = !text;
  }

  const photo = $('#home-photo');
  const hero = $('.hero');
  if (photo) {
    if (setHtml(photo, homePhotoHtml())) photo.classList.remove('has-photo');
  } else if (hero) {
    $$('.hero-photo', hero).forEach(img => img.remove());
    if (SALON.heroImage) {
      hero.insertAdjacentHTML('afterbegin',
        `<img class="hero-photo ph-photo-opt" src="${esc(SALON.heroImage)}" alt="" />`);
    }
  }

  const heroBrand = $('#hero-brand');
  if (heroBrand) heroBrand.innerHTML = brandLockup({ size: 'lg', logo: false });
  const tagline = $('#hero-tagline');
  if (tagline) {
    /* 区切りは前の語にくっつけます。単独の span にすると、
       「｜」だけが行のあたまに残ることがあります。 */
    const parts = heroTaglineParts();
    tagline.innerHTML = parts
      .map((t, i) => `<span>${esc(t)}${i < parts.length - 1 ? '｜' : ''}</span>`).join('');
    tagline.hidden = !parts.length;
  }
  setHtml($('#hero-catch'), homeCatchHtml());
  setHtml($('#home-facts'), homeFactsHtml());
  $('#hero-desc').textContent = SALON.description;


  setHtml($('#home-coupons'), SALON.coupons.slice(0, 3).map(couponCard).join(''));
  setHtml($('#home-styles'), homeStyles().map(styleCard).join(''));
  bindStyleBooking();
  setHtml($('#home-staff'), SALON.staff.map(staff => staffCard(staff, { preview: true })).join(''));
  setHtml($('#home-reviews'), reviewEmptyHtml());
  renderHomeReviewLink();
  const access = $('#home-access');
  if (access) {
    const html = homeAccessHtml();
    if (access.__html === undefined) {
      const template = document.createElement('template');
      template.innerHTML = html;
      if (access.innerHTML.trim() === template.innerHTML.trim()) access.__html = html;
    }
    setHtml(access, html);
  }
  renderSalonInfo($('#salon-info'));
  renderFaq($('#faq-list'));
  wireImageFallbacks();
  wireStylePhotos();
}

function renderFilterButtons(host, options, key, label) {
  const attribute = `data-${key}`;
  const previous = host.querySelector('.tab[aria-pressed="true"]')?.getAttribute(attribute);
  const active = document.activeElement;
  const focused = host.contains(active) && active.matches('.tab') ? active.getAttribute(attribute) : null;
  const selected = options.some(option => option.value === previous) ? previous : options[0]?.value;
  host.setAttribute('role', 'group');
  host.setAttribute('aria-label', label);
  setHtml(host, options.map(option => `<button class="tab" type="button" ${attribute}="${esc(option.value)}" aria-pressed="${option.value === selected}">${esc(option.label)}</button>`).join(''));
  if (focused !== null) {
    const buttons = [...host.querySelectorAll('.tab')];
    const target = buttons.find(button => button.getAttribute(attribute) === focused)
      || buttons.find(button => button.getAttribute(attribute) === selected);
    target?.focus({ preventScroll: true });
  }
  return selected;
}

function initMenuPage() {
  initCouponFilter();

  const tabsHost = $('#menu-tabs');
  const listHost = $('#menu-list');
  const selected = renderFilterButtons(tabsHost,
    [{ id: 'all', name: 'すべて' }, ...SALON.menuCategories].map(category => ({ value: category.id, label: category.name })),
    'cat', '単品メニューの種類で絞り込む');

  /* 描くたびに SALON.menuCategories を読み直します。
     この関数はシートが届くともう一度走りますが、タブを押したときの処理は
     bindOnce で1回しか張り直しません（張り直すと1タップが2回分になるため）。
     ここで最初の配列を覚え込んでしまうと、押したときだけ古い一覧を見にいきます。
     シートのメニューは区分のIDが別物なので、絞り込むと1件も出ず一覧が真っ白になり、
     「すべて」に戻すと店が直す前の古い料金が並びました。 */
  const draw = catId => {
    const cats = SALON.menuCategories;
    const target = catId === 'all' ? cats : cats.filter(c => c.id === catId);
    if (setHtml(listHost, target.map(menuGroupHtml).join(''))) wireImageFallbacks(listHost);
    const count = $('#menu-count');
    const label = `${target.reduce((total, category) => total + category.items.length, 0)}メニューを表示`;
    if (count && count.textContent !== label) count.textContent = label;
  };
  draw(selected);

  bindOnce('menu-tabs', () => tabsHost.addEventListener('click', e => {
    const tab = e.target.closest('.tab');
    if (!tab) return;
    $$('.tab', tabsHost).forEach(option => option.setAttribute('aria-pressed', String(option === tab)));
    draw(tab.dataset.cat);
  }));
}

/* おすすめメニューの絞り込み。
   14件あります。390pxのスマホだと、上から順に読んで単品メニューにたどり着くまでに
   3画面ぶん送ることになり、カラーだけ見たい方もパーマだけ見たい方も
   全部を通り過ぎることになります。

   絞る材料は掲載のタグ（カット・カラー・縮毛矯正…）です。店の言葉で、
   couponCard がすでに画面に出しているものと同じです。こちらでは足していません。
   シートから読んだおすすめメニューにはタグ欄が無いので、
   絞れないときはタブごと出しません（押せない箱を残さないため）。 */
function initCouponFilter() {
  const host = $('#coupon-list');
  const tabsHost = $('#coupon-tabs');
  if (!host) return;

  /* menu-tabs と同じ理由で、描くたびに SALON.coupons を読み直します。
     ここで配列を覚え込むと、タブを押したときだけ古い一覧を見にいきます。 */
  const draw = tag => {
    const list = tag === 'すべて'
      ? SALON.coupons
      : SALON.coupons.filter(c => (c.tags || []).includes(tag));
    if (setHtml(host, list.map(couponCard).join(''))) wireImageFallbacks(host);
    const count = $('#coupon-count');
    const label = `${list.length}メニューを表示`;
    if (count && count.textContent !== label) count.textContent = label;
  };

  const tags = [...new Set(SALON.coupons
    .flatMap(c => (Array.isArray(c.tags) ? c.tags : []))
    .map(t => String(t).trim()).filter(Boolean))];

  let selected = 'すべて';
  if (tabsHost) {
    // タグが1種類しかなければ絞る意味がないので、そのときも出しません
    tabsHost.hidden = tags.length < 2;
    const choice = renderFilterButtons(tabsHost,
      tags.length < 2 ? [] : ['すべて', ...tags].map(tag => ({ value: tag, label: tag })),
      'tag', 'おすすめメニューの施術で絞り込む');
    selected = choice || selected;
  }
  draw(selected);

  if (!tabsHost) return;
  bindOnce('coupon-tabs', () => tabsHost.addEventListener('click', e => {
    const tab = e.target.closest('.tab');
    if (!tab) return;
    $$('.tab', tabsHost).forEach(option => option.setAttribute('aria-pressed', String(option === tab)));
    draw(tab.dataset.tag);
  }));
}

function initStaffPage() {
  setHtml($('#staff-list'), SALON.staff.map(staff => staffCard(staff)).join(''));
  const note = $('#staff-note');
  if (note) note.innerHTML = staffNoteHtml();
  wireImageFallbacks();
}

function initGalleryPage() {
  const host = $('#style-list');
  const tabsHost = $('#style-tabs');
  const lengths = ['すべて', ...new Set(SALON.styles.map(s => s.length))];
  const selected = renderFilterButtons(tabsHost, lengths.map(length => ({ value: length, label: length })),
    'len', 'スタイルの種類で絞り込む');

  const draw = len => {
    const list = len === 'すべて' ? SALON.styles : SALON.styles.filter(s => s.length === len);
    if (setHtml(host, list.map(styleCard).join(''))) wireImageFallbacks(host);
    wireStylePhotos(host);
    const count = $('#style-count');
    if (count) {
      const text = `${list.length}スタイルを表示`;
      if (count.textContent !== text) count.textContent = text;
    }
  };
  draw(selected);
  bindStyleBooking();

  bindOnce('style-tabs', () => tabsHost.addEventListener('click', e => {
    const tab = e.target.closest('.tab');
    if (!tab) return;
    $$('.tab', tabsHost).forEach(option => option.setAttribute('aria-pressed', String(option === tab)));
    draw(tab.dataset.len);
  }));
}

/* ---------- Google口コミ案内 ---------- */
function googleReviewViewUrl() {
  const query = encodeURIComponent([SALON.name, SALON.nameSub, SALON.address].filter(Boolean).join(' '));
  return 'https://www.google.com/maps/search/?api=1&query=' + query;
}

function googleReviewGuideHtml() {
  const viewUrl = googleReviewViewUrl();
  let writeUrl = '';
  try {
    const url = new URL(SALON.googleReviewUrl);
    if (url.protocol === 'https:' && url.hostname === 'g.page'
        && /^\/r\/[^/]+\/review\/?$/.test(url.pathname)) writeUrl = url.href;
  } catch {}
  return `
    <div class="google-review-guide">
      <div class="review-reading">
        <h2>口コミを見る</h2>
        <a class="btn btn-outline" href="${esc(viewUrl)}" target="_blank" rel="noopener noreferrer">Googleで口コミを見る（別タブ）</a>
        <p class="review-caption">Googleマップの店舗ページで「クチコミ」を選んでください。</p>
      </div>
      <div class="review-writing">
        <h2>口コミを書く</h2>
        ${writeUrl ? `<a class="btn btn-primary" href="${esc(writeUrl)}" target="_blank" rel="noopener noreferrer">Googleに口コミを書く（別タブ）</a>` : ''}
        ${writeUrl ? '' : '<ol class="review-steps"><li>「Googleで口コミを見る」を選ぶ</li><li>「クチコミ」から「クチコミを書く」を選ぶ</li><li>Googleにログインして投稿する</li></ol>'}
      </div>
      <p class="review-caption review-disclosure">このサイトでは口コミを収集・掲載しません。口コミの内容・評価はGoogleの店舗ページでご確認ください。</p>
    </div>`;
}

function renderGoogleReviewLink() {
  const host = $('#google-review');
  if (!host) return;
  setHtml(host, googleReviewGuideHtml());
  host.hidden = false;
}

function initReviewsPage() {
  renderGoogleReviewLink();
}

document.addEventListener('DOMContentLoaded', () => {
  const page = document.body.dataset.page;
  const init = {
    home: initHome,
    menu: initMenuPage,
    staff: initStaffPage,
    gallery: initGalleryPage,
    reviews: initReviewsPage
  }[page] || (() => {});

  init();
});

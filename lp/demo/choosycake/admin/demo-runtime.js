/* CHOOSY CAKE さま向けの管理画面の見本（2026-12-07）。web/lp/admin-demo/demo-runtime.js を写して、データだけ CHOOSY CAKE の商品・架空の配送予約にしたもの。
 * 画面のコードは scripts/build_admin_demo.mjs web/lp/demo/choosycake/admin /lp/demo/choosycake/ が今の管理画面から写す。手で書いてよいのはこのファイルと demo-banner.css だけ。
 * 通信はすべてここで返す（本番・DBには触れない）。変更はこのタブの中だけ（sessionStorage）。 */
(() => {
  const STORE = 'choosycake_admin_demo_v1', SESSION = 'cakebook_admin_demo_session', TENANT = 'choosycake-demo';
  const pad = (n) => String(n).padStart(2, '0');
  const jst = () => new Date(Date.now() + 9 * 3600e3);
  const ymd = (d) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
  const addDays = (s, n) => { const d = new Date(s + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return ymd(d); };
  const today = () => ymd(jst());
  const clone = (x) => JSON.parse(JSON.stringify(x));
  let seq = 1000;
  const newId = () => 'demo-' + Date.now().toString(36) + '-' + (++seq);

  /* ---------- 架空のデータ（CHOOSY CAKE さま向け・2026-12-07） ----------
   * 商品・写真は予約ページの見本（../catalog.js と同じ cake.jp の内容）。予約とお客様は架空（「（見本）」付き）。
   * 配送の予約は「発送日」が一覧の日付（pickup_date）、お届け日は delivery_date。カード払い済み。
   * フルオーダー（見積もり）×配送は1月に作る予定の形を見せている（いまの本番では受けられない） */
  const PH = '/lp/demo/choosycake/photos/';
  function seed() {
    const t0 = today();
    const tenant = {
      id: TENANT, name: 'CHOOSY CAKE', subdomain: 'choosycake-demo', timezone: 'Asia/Tokyo', contact_email: 'shop@example.invalid',
      billing_status: 'active', reservation_plan: 'standard', first_paid_at: '2026-12-01T00:00:00+09:00', trial_ends_at: null,
      theme: { accent: '#D98AA3', type: 'maru' }, closed_weekdays: [],
      default_deadline_days: 10, order_cutoff_time: '23:59:00', deadline_mode: 'calendar', booking_window_days: 30,
      self_manage_enabled: true, self_slot_days: 1, self_slot_time: '12:00:00', self_content_days: 2, self_content_time: '12:00:00', self_cancel_days: 1, self_cancel_time: '09:00:00',
      kitchen_breakdown: { groups: ['ケーキのデザイン', 'お花のカラー', 'ケーキの形'], combine: false },
      reminder_enabled: true, reminder_send_at: '18:00:00', public_form_url: 'https://cakebook.jp/', customer_form: {},
      cancel_policy: 'ご注文確定後のキャンセルは承っておりません。ご予定が確定してからご注文ください。',
      tokushoho: { text: 'CHOOSY CAKE（見本）' }, email_texts: {}, preview_note: '※写真はイメージです。', square_prepay_enabled: false,
      quote_chat: true, stripe_account_id: 'acct_demo', stripe_charges_enabled: true, stripe_requirements: null, card_prepay: true,
      delivery_settings: {
        enabled: true, free_over: null, note: '山形の工房から冷凍便（ヤマト運輸）でお届けします。',
        time_windows: ['指定なし', '午前中', '14〜16時', '16〜18時', '18〜20時', '19〜21時'],
        regions: Object.fromEntries([['hokkaido', 2], ['kita_tohoku', 1], ['minami_tohoku', 1], ['kanto', 1], ['shinetsu', 1], ['hokuriku', 1], ['chubu', 1], ['kansai', 1], ['chugoku', 2], ['shikoku', 2], ['kyushu', 2], ['okinawa', 3]]
          .map(([k, days]) => [k, { on: true, fee: 1100, days }])),
      },
    };
    const products = [
      { id: 'p-heart3', name: '【色が選べる】3 heart letter cake', photo: 'heart3', size: ['ランチボックスサイズ（直径約10cm）', 3000],
        group: ['ケーキの形', [['丸型', 0], ['ハート型', 0]]], desc: '真ん中のハートの中に数字や文字を入れられます。色は8色から。' },
      { id: 'p-bouquet', name: '【色変更可能】韓国スタイルの花束ケーキ・4号ショートケーキ', photo: 'bouquet-pink', size: ['4号（直径12cm・高さ約6cm）', 5200],
        group: ['お花のカラー', [['ピンク（基本）', 0], ['レッド', 500]]], desc: '花束のように見える、華やかな韓国スタイルのデザインケーキ。' },
      { id: 'p-lunch', name: '【デザイン選べる】韓国スタイルのランチボックスショートケーキ', photo: 'lunch', size: ['3号（直径約10cm・高さ約5cm）', 3300],
        group: ['ケーキのデザイン', [['① ピンク×グリーン', 0], ['② モノトーン×リボン', 0], ['③ パーティーくま', 0], ['④ クローバー', 0], ['⑤ カレンダー', 0], ['⑥ どうぶつ', 0]]], desc: '1〜2人でシェアするのにちょうどいいサイズ。' },
      { id: 'p-puffy', name: '【翌日配送】ぷっくりハートケーキ', photo: 'puffy', size: ['4号（直径12cm・約3〜4名様）', 4600], desc: 'ぷっくりした真っ赤なハートを散りばめたアニバーサリーケーキ。' },
      { id: 'p-xlogo', name: 'クリスマスロゴケーキ クリスマス2026', photo: 'xmas-logo', size: ['3号（直径9cm・ランチボックス）', 3300], xmas: true, desc: 'Merry Christmas のロゴに、ちらちら雪を降らせました。' },
      { id: 'p-xbear', name: '【チョコクリーム】クリスマスホワイトベアーケーキ クリスマス2026', photo: 'xmas-bear', size: ['底面 直径約12cm・高さ約7cm', 4900], xmas: true, desc: 'しましまのマフラーを巻いたクリスマスベア。' },
      { id: 'p-xsnow', name: '【数量限定】韓国風スノーマンケーキ クリスマス2026', photo: 'xmas-snowman', size: ['底面 直径約9cm・高さ約12cm', 6300], xmas: true, desc: 'ころんとした雪だるまがそのままケーキに。' },
      { id: 'p-full', name: 'フルオーダーケーキ（ご相談・お見積もり）', photo: 'full-order', size: ['5号（直径15cm）目安', 5980], full: true, desc: 'デザインのご相談を受けて、お見積もりをお送りします。' },
    ];
    const slots = [{ id: 'slot-delivery', tenant_id: TENANT, label: '配送', start_time: '00:00:00', is_active: true, daily_capacity: null, display_order: 0, is_delivery: true }];
    const people = ['佐藤', '鈴木', '高橋', '田中', '伊藤', '渡辺', '山本', '中村', '小林', '加藤', '吉田', '山田', '松本', '井上', '木村', '林', '清水', '山口', '森', '池田'];
    const places = [['東京都', '世田谷区', 1], ['神奈川県', '横浜市青葉区', 1], ['大阪府', '大阪市北区', 1], ['愛知県', '名古屋市中区', 1], ['宮城県', '仙台市青葉区', 1], ['福岡県', '福岡市中央区', 2], ['北海道', '札幌市中央区', 2], ['埼玉県', 'さいたま市浦和区', 1], ['広島県', '広島市中区', 2], ['山形県', '山形市', 1]];
    const windows = ['指定なし', '午前中', '14〜16時', '18〜20時', '19〜21時'];
    const heartColors = ['ピンク', 'レッド', 'ラベンダー', 'ブルー', 'ミント', 'ブラック'];
    const msgs = [['our', '1st', 'anniv.'], ['happy', '100', 'day'], ['Happy', '25', 'Day'], ['HBD', '♡', 'MIKA']];
    const names = ['MIHO', 'YUNA', 'はるくん', 'SORA', 'KAITO', 'RIN'];
    let r = 11; const rnd = () => (r = (r * 9301 + 49297) % 233280) / 233280;
    const orders = [], order_messages = [], order_quotes = []; let no = 100;
    const cust = (n) => ({ customer_name: people[(n * 7) % people.length] + '（見本）', customer_kana: 'サンプル', customer_phone: '00000000000', customer_email: 'customer@example.invalid', line_user_id: null });
    const shipTo = (n, place) => ({ ship_name: people[(n * 3) % people.length] + '（見本）', ship_phone: '00000000000', ship_postal_code: '000-0000', ship_prefecture: place[0], ship_address: place[1] + '1-2-3（見本）' });
    for (let i = 0; i <= 30; i++) {
      const ship = addDays(t0, i), dow = new Date(ship + 'T00:00:00Z').getUTCDay();
      const n = Math.max(1, Math.round((dow === 4 || dow === 5 ? 6 : 3) * (0.5 + rnd()) * (i < 18 ? 1 : 0.5)));
      for (let k = 0; k < n; k++) {
        const place = places[Math.floor(rnd() * places.length)], delivery = addDays(ship, place[2]);
        let pool = products.filter((p) => !p.full && (!p.xmas || delivery <= '2026-12-25'));
        if (delivery >= '2026-12-20' && delivery <= '2026-12-25' && rnd() < 0.6) pool = pool.filter((p) => p.xmas);
        const p = pool[Math.floor(rnd() * pool.length)];
        const opt = p.group ? p.group[1][Math.floor(rnd() * p.group[1].length)] : null;
        const id = 'order-' + (++no), price = p.size[1] + (opt?.[1] || 0), total = price + 1100;
        const recent = i <= 4 ? rnd() < 0.4 : false;
        const answers = [];
        if (p.id === 'p-heart3') { const m = msgs[no % msgs.length]; answers.push(['カラー（ハートと文字の色）', heartColors[no % heartColors.length]], ['メッセージ（前）', m[0]], ['メッセージ（ハートの中）', m[1]], ['メッセージ（後）', m[2]]); }
        if (p.id === 'p-lunch') { answers.push(['メッセージ（「NAME」の部分）', names[no % names.length]]); if (opt[0].startsWith('⑤')) answers.push(['カレンダーに入れる日付', '12月24日']); }
        if (p.id === 'p-puffy') answers.push(['メッセージ', ['1 year anniversary', 'I love you', 'Happy Birthday'][no % 3]]);
        orders.push({
          id, tenant_id: TENANT, order_number: no, pickup_date: ship, pickup_slot_id: 'slot-delivery', pickup_slot_label: '配送',
          fulfillment: 'delivery', delivery_date: delivery, delivery_time: windows[no % windows.length], shipping_fee: 1100, ...shipTo(no, place),
          status: recent ? 'new' : 'confirmed', review_state: 'none', created_via: 'web', staff_note: null, ...cust(no),
          total_amount: total, paid_amount: total, payment_status: 'paid', payment_method: 'card', card_required: true, payment_due_at: null,
          mail_failed: false, current_quote_id: null, quote: null, change_requests: [],
          created_at: new Date(Math.min(Date.now() - (1 + k * 3) * 3600e3, Date.parse(ship + "T12:00:00+09:00") - (3 + Math.floor(rnd() * 12)) * 86400e3 - k * 2.3 * 3600e3)).toISOString(),
          order_images: [], order_refunds: [], order_previews: [], order_payments: [{ provider: 'stripe', status: 'completed' }],
          order_items: [{ id: 'item-' + id, order_id: id, product_id: p.id, variant_id: p.id + '-v', product_name_snapshot: p.name, variant_label_snapshot: p.size[0], quantity: 1, unit_price: price,
            order_item_options: opt ? [{ id: 'oio-' + id, option_id: `o-${p.id}-${p.group[1].indexOf(opt)}`, group_name_snapshot: p.group[0], option_name_snapshot: opt[0], price_snapshot: opt[1], price_delta: opt[1], quantity: 1 }] : [] }],
          order_answers: answers.map(([label, text], j) => ({ id: `ans-${id}-${j}`, question_id: null, label_snapshot: label, answer_text: text })),
        });
      }
    }
    // フルオーダーのご相談（見積もり）：お届け希望日つき。やり取りはチャットの形
    const full = products.find((p) => p.full);
    const consult = [
      { days: 16, place: places[0], design: 'ベースは淡いラベンダー、白いリボンとパールで。ハート型で、真ん中に「HAPPY BIRTHDAY YUNA」と入れたいです。', use: 'お誕生日', state: 'requested',
        chat: [['cust', 'message', 'イメージの写真はインスタで見たものです。色はもう少し淡くしたいです。', 20], ['shop', 'question', { text: 'リボンの色は白とピンク、どちらがよいですか？', type: 'choice', choices: ['白', 'ピンク'] }, 40, '白']] },
      { days: 20, place: places[2], design: '推しの誕生日（センイル）用です。メンバーカラーの水色で、名前とお誕生日の日付を入れてください。', use: '推し活・センイル', state: 'requested', chat: [] },
      { days: 24, place: places[5], design: '結婚1周年のケーキ。白ベースに赤いハート、「1st anniversary」と2人の名前。', use: '記念日', state: 'quoted', chat: [['cust', 'message', 'よろしくお願いします。', 70]],
        quote: { items: [{ label: 'フルオーダーケーキ 5号', amount: 5980 }, { label: 'ハート型', amount: 400 }, { label: '色の指定（赤）', amount: 300 }, { label: '送料', amount: 1100 }], amount: 7780 } },
    ];
    for (const c of consult) {
      const id = 'order-' + (++no), ship = addDays(t0, c.days - c.place[2]), created = new Date(Date.now() - 4 * 3600e3 * (c.days - 10));
      const o = {
        id, tenant_id: TENANT, order_number: no, pickup_date: ship, pickup_slot_id: 'slot-delivery', pickup_slot_label: '配送',
        fulfillment: 'delivery', delivery_date: addDays(t0, c.days), delivery_time: '指定なし', shipping_fee: 1100, ...shipTo(no, c.place),
        status: 'new', review_state: c.state, created_via: 'web', staff_note: null, ...cust(no),
        total_amount: full.size[1], paid_amount: 0, payment_status: 'unpaid', payment_method: 'card', card_required: true, payment_due_at: null,
        mail_failed: false, current_quote_id: null, quote: null, change_requests: [], created_at: created.toISOString(),
        order_images: [], order_refunds: [], order_previews: [], order_payments: [],
        order_items: [{ id: 'item-' + id, order_id: id, product_id: full.id, variant_id: full.id + '-v', product_name_snapshot: full.name, variant_label_snapshot: full.size[0], quantity: 1, unit_price: full.size[1],
          order_item_options: [{ id: 'oio-' + id, option_id: 'o-full-0', group_name_snapshot: 'ご注文のしかた', option_name_snapshot: 'デザインを相談して、お見積もりを依頼する', price_snapshot: 0, price_delta: 0, quantity: 1, requires_review: true }] }],
        order_answers: [['ご希望のデザイン', c.design], ['ご用途', c.use]].map(([label, text], j) => ({ id: `ans-${id}-${j}`, question_id: null, label_snapshot: label, answer_text: text })),
      };
      c.chat.forEach(([who, kind, body, minsAfter, answer], j) => order_messages.push({
        id: `msg-${id}-${j}`, tenant_id: TENANT, order_id: id, sender: who === 'shop' ? 'shop' : 'customer', kind,
        body: kind === 'message' ? body : null, question: kind === 'question' ? body : null, answer: answer ?? null, answered_at: answer ? new Date(created.getTime() + (minsAfter + 20) * 60e3).toISOString() : null,
        images: [], created_at: new Date(created.getTime() + minsAfter * 60e3).toISOString() }));
      if (c.quote) {
        const q = { id: 'quote-' + id, tenant_id: TENANT, order_id: id, revision: 1, is_revision: false, created_at: new Date(created.getTime() + 120 * 60e3).toISOString(),
          amount: c.quote.amount, quoted_amount: c.quote.amount, items: c.quote.items, shop_message: 'デザインを拝見しました。この内容でお作りできます。', questions: [], accepted_at: null,
          expires_at: new Date(Date.now() + 3 * 86400e3).toISOString(), note: null, answers: null, description: null };
        order_quotes.push(q); o.current_quote_id = q.id; o.quote = clone(q);
      }
      orders.push(o);
    }
    return {
      tenants: [tenant],
      tenant_users: [{ tenant_id: TENANT, user_id: 'demo-user', role: 'owner' }],
      orders, order_messages, order_quotes,
      pickup_time_slots: slots,
      capacity_rules: [{ id: 'rule-all', tenant_id: TENANT, name: '全体上限', scope: 'all', daily_limit: 10, slot_limit: null, is_active: true }],
      capacity_rule_date_overrides: [], capacity_rule_products: [], date_overrides: [],
      products: products.map((p, i) => ({ id: p.id, tenant_id: TENANT, name: p.name, description: p.desc, photo_url: PH + p.photo + '.jpg',
        is_published: true, display_order: i, deleted_at: null, category_id: null, layer_url: null, size_layer_urls: null, fulfillment: 'delivery',
        sale_start_at: null, sale_end_at: null, pickup_start_date: null, pickup_end_date: p.xmas ? '2026-12-25' : null, order_deadline_days: null, booking_window_days: p.full ? 60 : null,
        created_at: '2026-12-01T00:00:00Z' })),
      product_variants: products.map((p) => ({ id: p.id + '-v', tenant_id: TENANT, product_id: p.id, size_label: p.size[0], price: p.size[1], is_available: true, display_order: 0 })),
      option_groups: products.filter((p) => p.group || p.full).map((p) => ({ id: 'g-' + p.id, tenant_id: TENANT, product_id: p.id, name: p.full ? 'ご注文のしかた' : p.group[0], description: null,
        selection: 'single', is_required: true, min_select: 1, max_select: 1, display_order: 0, created_at: '2026-12-01T00:00:00Z' })),
      options: products.filter((p) => p.group || p.full).flatMap((p) => (p.full ? [['デザインを相談して、お見積もりを依頼する', 0]] : p.group[1]).map(([n, d], j) => ({
        id: p.full ? 'o-full-0' : `o-${p.id}-${j}`, tenant_id: TENANT, group_id: 'g-' + p.id, name: n, price_delta: d, is_available: true, shared_list_item_id: null, display_order: j,
        photo_url: p.id === 'p-lunch' ? `${PH}lunch-${j + 1}.jpg` : p.id === 'p-bouquet' ? `${PH}bouquet-${j ? 'red' : 'pink'}.jpg` : null, layer_url: null, requires_review: !!p.full }))),
      option_exclusions: [], categories: [],
      common_questions: [{ id: 'q-msg', tenant_id: TENANT, option_id: null, label: 'メッセージ', input_type: 'text', scope: 'all', is_active: true, is_required: false, display_order: 0, placeholder: null, created_at: '2026-12-01T00:00:00Z' }],
      common_question_choices: [], common_question_products: [], selfcheck_results: [],
    };
  }
  let db;
  try { db = JSON.parse(sessionStorage.getItem(STORE)); } catch {}
  if (!db || db._day !== today()) { db = seed(); db._day = today(); }
  const save = () => { try { sessionStorage.setItem(STORE, JSON.stringify(db)); } catch {} };
  save();
  // 管理画面は「ログイン済み」で開く（デモ専用の保存場所。本物のログインとは別）
  const session = { access_token: 'demo-only', refresh_token: 'demo-only', token_type: 'bearer', expires_in: 86400, expires_at: 4102444800, user: { id: 'demo-user', email: 'demo@example.invalid' } };
  try { if (!localStorage.getItem(SESSION)) localStorage.setItem(SESSION, JSON.stringify(session)); } catch {}

  /* ---------- PostgREST のまね（読む・足す・直す・消す） ---------- */
  const SKIP = new Set(['select', 'order', 'limit', 'offset', 'on_conflict', 'or', 'and', 'columns']);
  function match(row, key, raw) {
    let v = raw, not = false;
    if (v.startsWith('not.')) { not = true; v = v.slice(4); }
    const i = v.indexOf('.'), op = v.slice(0, i), arg = v.slice(i + 1), cell = row[key];
    const s = cell == null ? null : String(cell);
    let ok;
    switch (op) {
      case 'eq': ok = s === arg; break;
      case 'neq': ok = s !== arg; break;
      case 'gt': ok = s != null && (typeof cell === 'number' ? cell > +arg : s > arg); break;
      case 'gte': ok = s != null && (typeof cell === 'number' ? cell >= +arg : s >= arg); break;
      case 'lt': ok = s != null && (typeof cell === 'number' ? cell < +arg : s < arg); break;
      case 'lte': ok = s != null && (typeof cell === 'number' ? cell <= +arg : s <= arg); break;
      case 'in': ok = arg.replace(/^\(|\)$/g, '').split(',').map((x) => x.replace(/^"|"$/g, '')).includes(s); break;
      case 'is': ok = arg === 'null' ? cell == null : arg === 'true' ? cell === true : arg === 'false' ? cell === false : true; break;
      default: ok = true; // like・ilike など、デモでは絞らない
    }
    return not ? !ok : ok;
  }
  function filter(rows, params) {
    for (const [k, v] of params) if (!SKIP.has(k) && !k.includes('.')) rows = rows.filter((r) => match(r, k, v));
    const order = params.get('order');
    if (order) {
      const keys = order.split(',').map((x) => x.split('.'));
      rows = [...rows].sort((a, b) => {
        for (const [k, dir] of keys) { const x = a[k] ?? '', y = b[k] ?? ''; if (x < y) return dir === 'desc' ? 1 : -1; if (x > y) return dir === 'desc' ? -1 : 1; }
        return 0;
      });
    }
    return rows;
  }
  const json = (body, status = 200, headers = {}) => new Response(body == null ? null : JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
  const refuse = (message) => json({ message, error: message, msg: message }, 400);

  // 埋め込み（PostgREST の select=*,子(*)）のまね。商品の設定ページが読む形だけ
  const kids = (t, col, id) => clone((db[t] || []).filter((r) => r[col] === id)).sort((a, b) => (a.display_order ?? 0) - (b.display_order ?? 0));
  function embed(table, rows, select) {
    const has = (name) => select.includes(name);
    for (const r of rows) {
      if (table === 'products') {
        if (has('product_variants')) r.product_variants = kids('product_variants', 'product_id', r.id);
        if (has('option_groups')) r.option_groups = kids('option_groups', 'product_id', r.id).map((g) => ({ ...g, options: kids('options', 'group_id', g.id).map((o) => ({ ...o, shared_list_items: null })) }));
        if (has('option_exclusions')) r.option_exclusions = kids('option_exclusions', 'product_id', r.id);
      }
      if (table === 'option_groups' && has('options')) r.options = kids('options', 'group_id', r.id).map((o) => ({ ...o, shared_list_items: null }));
      if (table === 'common_questions') {
        if (has('common_question_choices')) r.common_question_choices = kids('common_question_choices', 'question_id', r.id);
        if (has('common_question_products')) r.common_question_products = kids('common_question_products', 'question_id', r.id);
      }
      if (table === 'capacity_rules' && has('capacity_rule_products')) r.capacity_rule_products = kids('capacity_rule_products', 'rule_id', r.id);
    }
    return rows;
  }
  function rest(table, method, params, body, prefer) {
    const all = db[table] || (db[table] = []);
    let rows = filter(all, params);
    // capacity_rules?…&capacity_rule_products.product_id=eq.X（!inner）＝その商品に結んだルールだけ
    const linked = params.get('capacity_rule_products.product_id');
    if (table === 'capacity_rules' && linked) rows = rows.filter((r) => (db.capacity_rule_products || []).some((l) => l.rule_id === r.id && 'eq.' + l.product_id === linked));
    if (method === 'GET' || method === 'HEAD') {
      const off = +(params.get('offset') || 0), lim = params.has('limit') ? +params.get('limit') : rows.length;
      const page = rows.slice(off, off + lim);
      const range = { 'content-range': `${page.length ? off : '*'}-${page.length ? off + page.length - 1 : ''}/${rows.length}`.replace('*-/', '*/') };
      if (method === 'HEAD') return new Response(null, { status: 200, headers: range });
      return json(embed(table, clone(page), params.get('select') || ''), 200, range);
    }
    if (method === 'POST') {
      const list = Array.isArray(body) ? body : [body];
      const keys = (params.get('on_conflict') || '').split(',').filter(Boolean);
      const out = [];
      for (const r of list) {
        const hit = keys.length && prefer.includes('merge-duplicates') ? all.find((x) => keys.every((k) => String(x[k]) === String(r[k]))) : null;
        if (hit) { Object.assign(hit, r); out.push(hit); } else { const row = { id: newId(), is_active: true, ...r }; all.push(row); out.push(row); }
      }
      save();
      return prefer.includes('return=minimal') ? new Response(null, { status: 201 }) : json(clone(out), 201);
    }
    if (method === 'PATCH') {
      for (const r of rows) Object.assign(r, body);
      save();
      return json(clone(rows));
    }
    if (method === 'DELETE') {
      db[table] = all.filter((r) => !rows.includes(r));
      save();
      return json(clone(rows));
    }
    return refuse('この操作はデモの対象外です');
  }

  function rpc(name, body) {
    if (name === 'fn_staff_change_slot') {
      const o = db.orders.find((x) => x.id === body.p_order), s = db.pickup_time_slots.find((x) => x.id === body.p_slot);
      if (!o || !s) return json({ ok: false, message: '予約が見つかりません' });
      Object.assign(o, { pickup_date: body.p_date, pickup_slot_id: s.id, pickup_slot_label: s.label });
      save();
      return json({ ok: true, notified: false });
    }
    if (name === 'fn_reservation_usage') return json([]);
    // お客様とのやり取り（チャット）：送ると画面の中だけで増える
    const msgOrder = db.orders.find((x) => x.id === body.p_order);
    if ((name === 'fn_staff_send_order_message' || name === 'fn_staff_send_order_question') && msgOrder) {
      const q = name === 'fn_staff_send_order_question';
      (db.order_messages ||= []).push({ id: newId(), tenant_id: TENANT, order_id: msgOrder.id, sender: 'shop', kind: q ? 'question' : 'message',
        body: q ? null : body.p_body, question: q ? { text: body.p_text, type: body.p_type, choices: body.p_choices } : null, answer: null, answered_at: null, images: [], created_at: new Date().toISOString() });
      save();
      return json({ ok: true, mailed: false });
    }
    if (name === 'fn_issue_order_quote' && msgOrder) {
      const prev = (db.order_quotes ||= []).filter((x) => x.order_id === msgOrder.id).length;
      const amount = (body.p_items || []).reduce((s, it) => s + (Number(it.amount) || 0), 0) || body.p_amount;
      const q = { id: newId(), tenant_id: TENANT, order_id: msgOrder.id, revision: prev + 1, is_revision: false, created_at: new Date().toISOString(), amount, quoted_amount: amount,
        items: body.p_items, shop_message: body.p_shop_message, questions: body.p_questions || [], accepted_at: null, expires_at: body.p_expires_at, note: null, answers: null, description: body.p_description };
      db.order_quotes.push(q); Object.assign(msgOrder, { current_quote_id: q.id, quote: clone(q), review_state: 'quoted' });
      save();
      return json({ ok: true, mailed: false });
    }
    if (name === 'fn_log_form_event') return json({ ok: true });
    return refuse('この操作は見本では行えません');
  }

  const realFetch = window.fetch.bind(window);
  // 返事はページのスクリプトが全部読み込まれてから返す。すぐ返すと、管理画面の最初の表示（予約カレンダーを開く）が
  // order-calendar.js より先に終わってしまい、カレンダーが空のまま出ることがあった（本物は通信に時間がかかるので起きない）
  const ready = new Promise((ok) => document.readyState !== 'loading' ? ok() : document.addEventListener('DOMContentLoaded', () => setTimeout(ok, 0)));
  window.fetch = async (input, init = {}) => {
    await ready;
    try {
      const u = new URL(typeof input === 'string' ? input : input.url, location.href);
      if (!u.pathname.startsWith('/demo-api/')) {
        // 同じサイトの静的ファイル（ヘルプなど）だけは読む。それ以外の外部通信はしない
        const m = (init.method || (typeof input !== 'string' && input.method) || 'GET').toUpperCase();  // Request で渡された POST も素通りさせない
        if (u.origin === location.origin && m === 'GET') return realFetch(input, init);
        return refuse('デモでは外部への通信は行いません');
      }
      const p = u.pathname.slice('/demo-api'.length), method = (init.method || (typeof input !== 'string' && input.method) || 'GET').toUpperCase();
      let body = null; try { body = typeof init.body === 'string' ? JSON.parse(init.body) : null; } catch {}
      const headers = new Headers(init.headers || {}), prefer = headers.get('Prefer') || '';
      if (p.startsWith('/auth/v1/token')) return json(session);
      if (p.startsWith('/auth/v1/user')) return json(session.user);
      if (p.startsWith('/auth/v1/')) return json({});
      if (p.startsWith('/storage/v1/object/sign/')) {
        // デザインイメージ：デモ同梱の画像を指す（CONFIG.url + "/storage/v1" + signedURL がこのフォルダの画像になる）
        const file = (x) => '/../../../lp/demo/choosycake/photos/' + String(x).split('/').pop().replace(/[^a-z0-9.-]/gi, '');
        if (body?.paths) return json(body.paths.map((x) => ({ path: x, signedURL: file(x) })));
        return json({ signedURL: file(p) });
      }
      if (p.startsWith('/storage/')) return refuse('デモでは画像のアップロードは行いません');
      // 商品設定アシストの入口は出す（押したときは見本を出すだけ・AIへは送らない）
      if (p.startsWith('/functions/v1/suggest-product') && method === 'GET') return json({ available: true });
      if (p.startsWith('/functions/')) return refuse('メール・LINEの送信、決済、AIの機能は見本では動きません');
      if (p.startsWith('/rest/v1/rpc/')) return rpc(p.split('/').pop(), body || {});
      if (p.startsWith('/rest/v1/')) {
        const table = p.split('/').pop();
        if (table === 'v_public_tenant') return json(clone(db.tenants));
        return rest(table, method, u.searchParams, body, prefer);
      }
      return refuse('この操作はデモの対象外です');
    } catch (e) { return refuse(e.message); }
  };

  /* ---------- 画面のまわり ---------- */
  const NOTE = 'この操作は見本では行えません。ご契約後の管理画面で実際にお使いいただけます。';
  window.open = () => { alert(NOTE); return null; };
  // 商品の設定：予約画面での確認（別のページを開く）・AIの商品設定アシスト・商品のコピーはデモでは動かさない
  document.addEventListener('click', (e) => {
    // AIは見本だけ（本物のAIのページ・iframe は開かない＝同じブラウザの本物のログインでAIに送らない）
    const ai = e.target.closest('#btn-ai-product, .admin-help-launcher, a[href*="assistant.html"]');
    if (ai) { e.preventDefault(); e.stopImmediatePropagation(); showFeature(ai.id === 'btn-ai-product' ? 'assist' : 'help'); return; }
    const b = e.target.closest('#draft-preview-open, #btn-p-copy');
    if (b) { e.preventDefault(); e.stopImmediatePropagation(); alert(NOTE); }
  }, true);
  document.addEventListener('click', (e) => {
    const a = e.target.closest('a[href]');
    if (!a || a.closest('.admin-demo-banner')) return;
    const href = a.getAttribute('href') || '';
    if (/menu-sheets\.html|reset\.html|assistant\.html/.test(href) || a.id === 'preview-link' || a.origin !== location.origin) { e.preventDefault(); alert(NOTE); }
  }, true);
  /* AIの機能は、デモでは動かさずに「こんな機能です」の見本を出す（2026-10-10 まりほ「存在だけアピールできませんか」）。
   * 中身は使い方マニュアル（第2章・第4章）の手順に合わせた例。AIには何も送らない */
  const FEATURES = {
    assist: {
      title: '商品設定アシスト（AI）',
      lead: 'ケーキの内容を文章で書くだけで、AIが商品の設定案を作ります。確認して直してから、非公開で保存します。',
      body: '<p class="fd-label">たとえば、こう書くと</p>' +
        '<p class="fd-input">いちごのショートケーキ。12cm 3,800円、15cm 4,800円。フルーツは いちご か シャインマスカット（+300円）。メッセージプレートは無料で、文字を聞きたい。</p>' +
        '<p class="fd-label">こんな設定案ができます</p>' +
        '<ul class="fd-result"><li><b>商品名</b>いちごのショートケーキ</li><li><b>サイズと価格</b>12cm 3,800円／15cm 4,800円</li>' +
        '<li><b>選択肢</b>フルーツ：いちご（+0円）・シャインマスカット（+300円）</li><li><b>質問</b>プレートのメッセージ（文字を入力）</li></ul>' +
        '<p class="fd-note">写真や細かい条件は、あとから商品画面で整えて公開します。AIの案はお店で確認してからお使いください。</p>',
    },
    help: {
      title: '使い方をAIに質問',
      lead: '管理画面からそのまま質問できます。使い方マニュアルをもとに、手順を答えます。',
      body: '<div class="fd-chat"><p class="fd-q">定休日はどこで設定する？</p>' +
        '<p class="fd-a">左のメニューの「予約設定」を開き、「定休日」で休みの曜日を押して選びます。画面下の「保存する」を押すと決まります。選んだ曜日は、お客様が受取日に選べなくなります。</p>' +
        '<p class="fd-q">クリスマスだけ定休日に営業したい</p>' +
        '<p class="fd-a">「予約設定」の「臨時休業・臨時営業」で日付を選び、「定休日だけど営業」にして「追加」を押してください。その日はお客様が受取日に選べるようになります。</p></div>' +
        '<p class="fd-note">答えはお店で確認してからお使いください。</p>',
    },
  };
  function showFeature(kind) {
    const f = FEATURES[kind];
    document.getElementById('demo-feature')?.remove();
    const d = document.createElement('dialog');
    d.id = 'demo-feature'; d.className = 'demo-feature';
    d.innerHTML = `<div class="fd-head"><strong>${f.title}</strong><span class="fd-tag">Standard</span><button type="button" class="fd-close" aria-label="閉じる">×</button></div>` +
      `<p class="fd-lead">${f.lead}</p>${f.body}` +
      '<p class="fd-demo">この見本ではAIは動きません（画面の見本です）。</p>' +
      '<p class="fd-actions"><button type="button" class="fd-close2">閉じる</button></p>';
    document.body.append(d);
    const close = () => d.close();
    d.querySelector('.fd-close').onclick = close; d.querySelector('.fd-close2').onclick = close;
    d.addEventListener('click', (e) => { if (e.target === d) close(); });
    d.showModal();
  }

  window.addEventListener('DOMContentLoaded', () => {
    const bar = document.createElement('div');
    bar.className = 'admin-demo-banner';
    bar.innerHTML = '<strong>管理画面の見本</strong><span>CHOOSY CAKE さま向けの見本です。予約・お客様は架空で、操作はこの画面の中だけ（メールなどは送られません）。</span>' +
      '<nav><a href="/lp/demo/choosycake/">お客様の予約ページ（見本）</a><button type="button" id="admin-demo-reset">最初から</button></nav>';
    document.body.prepend(bar);
    const off = () => document.documentElement.style.setProperty('--demo-off', Math.max(0, bar.offsetHeight - window.scrollY) + 'px');
    off(); window.addEventListener('scroll', off, { passive: true }); window.addEventListener('resize', off);
    document.getElementById('admin-demo-reset').onclick = () => {
      try { sessionStorage.removeItem(STORE); localStorage.setItem(SESSION, JSON.stringify(session)); } catch {}
      location.href = location.pathname;
    };
  });
})();

// LPに埋め込まれたとき（2026-10-14）：自動スクロールで外側のLPまで動かさない。
// scrollIntoView はデモの枠の中だけをスクロールし、focus でもページが飛ばないようにする
if(window.top!==window.self){
 // LPの中では上の黄色い帯（説明・切り替え・リンク）を出さない。切り替えはLP側の枠の外に置く
 document.documentElement.classList.add('in-lp');
 // 見ている人がデモに触るまでは、自動スクロールしない（開いた直後に中身が動かないように）
 let touched=false;for(const ev of ['pointerdown','touchstart','keydown','wheel'])addEventListener(ev,()=>{touched=true;},{capture:true,passive:true});
 Element.prototype.scrollIntoView=function(opt){
  if(!touched)return;
  const o=opt&&typeof opt==='object'?opt:{block:opt===false?'end':'start'},b=o.block||'start',beh=o.behavior==='smooth'?'smooth':'auto';
  // デモの中のスクロールする箱（一覧・ダイアログなど）は、先にその箱の中を動かす
  for(let p=this.parentElement;p&&p!==document.body&&p!==document.documentElement;p=p.parentElement){
   const cs=getComputedStyle(p);
   if(!/(auto|scroll|overlay)/.test(cs.overflowY)||p.scrollHeight<=p.clientHeight)continue;
   const pr=p.getBoundingClientRect(),er=this.getBoundingClientRect();let t=p.scrollTop+er.top-pr.top;
   if(b==='center')t-=(p.clientHeight-er.height)/2;else if(b==='end')t-=p.clientHeight-er.height;
   else if(b==='nearest'){if(er.top>=pr.top&&er.bottom<=pr.bottom)continue;t=er.top<pr.top?t:p.scrollTop+er.bottom-pr.bottom;}
   p.scrollTo({top:Math.max(0,t),behavior:beh});
  }
  const r=this.getBoundingClientRect();
  let y=scrollY+r.top;
  if(b==='center')y-=(innerHeight-r.height)/2;
  else if(b==='end')y-=innerHeight-r.height;
  else if(b==='nearest'){if(r.top>=0&&r.bottom<=innerHeight)return;y=r.top<0?scrollY+r.top:scrollY+r.bottom-innerHeight;}
  window.scrollTo({top:Math.max(0,y),behavior:beh});
 };
 const focus=HTMLElement.prototype.focus;
 HTMLElement.prototype.focus=function(o){focus.call(this,Object.assign({},o,{preventScroll:true}));};
}

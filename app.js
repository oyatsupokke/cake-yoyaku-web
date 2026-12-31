/* =====================================================================
 * pokke予約システム 顧客フォーム v1（ビルド不要の静的アプリ）
 * - カタログ取得: PostgREST（anonキー・RLSで公開範囲のみ）
 * - 残枠: RPC fn_get_availability（open/few/full/closed）
 * - 注文確定: RPC fn_place_order（金額・制約はすべてサーバー側で最終検証）
 * - 排他ペア: 矛盾する選択肢は理由つきで無効表示。前段の選択を変えたら後段を自動で外して通知
 * ===================================================================== */

const CONFIG = {
  url: "https://teqqbcsxiknwttiftzel.supabase.co",
  anonKey: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InRlcXFiY3N4aWtud3R0aWZ0emVsIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODQ5MDU0ODEsImV4cCI6MjEwMDQ4MTQ4MX0.KpNEUy0s4k8XGJAImdDSVpEVFVfYBdyLWcaZQMYAxDw",
  // 店舗の公開URLは /<店舗名>/。旧 ?shop= リンクも引き続き受け付ける。
  shop: (() => {
    const queryShop = new URLSearchParams(location.search).get("shop");
    const pathShop = location.pathname.match(/^\/([a-z0-9][a-z0-9-]{0,48})\/?$/)?.[1];
    const slug = queryShop || (pathShop === "reserve" ? null : pathShop) || "pokke";
    return slug === "oyatsupokke" ? "pokke" : slug;
  })(),
};

// 営業用の仮の画面（店名が -demo で終わる店）は検索に出さない。実在のお店の名前を使っているため（2026-11-14）。
// cakebook.jp では .htaccess の X-Robots-Tag でも止めている。これは旧URL（GitHub Pages）や ?shop= で開いたときの分。
if (/-demo$/.test(CONFIG.shop)) {
  const robots = document.createElement("meta");
  robots.name = "robots";
  robots.content = "noindex, nofollow";
  document.head.appendChild(robots);
}

const $ = (id) => document.getElementById(id);
const yen = (n) => "¥" + n.toLocaleString("ja-JP");

function productCancelNotice() {
  const days = state.sel.product?.self_cancel_days;
  if (days == null) return "";
  const effective = Math.max(Number(days), Number(state.tenant.self_cancel_days) || 0);
  const time = String(state.tenant.self_cancel_time || "09:00").slice(0, 5).replace(/^0/, "");
  return `お受け取り日の${effective}日前の${time}まで`;
}
function productCancelPolicy() {
  const policy = state.tenant.cancel_policy || "";
  const notice = productCancelNotice();
  if (!notice) return policy;
  return policy.includes("・キャンセル：")
    ? policy.replace(/・キャンセル：[^\n]*/, `・キャンセル：${notice}`)
    : `${policy}\nキャンセルは、${notice}です。`;
}

// 管理画面のデザイン見本。お客様の下書きや外側の画面位置に干渉しない。
const EDITOR_PREVIEW = new URLSearchParams(location.search).get("preview") === "editor";
const THEME_PREVIEW = EDITOR_PREVIEW || (window.self !== window.top
  && new URLSearchParams(location.search).get("preview") === "theme");
let editorCatalog;
let receiveEditorCatalog;
const editorCatalogReady = EDITOR_PREVIEW ? new Promise(resolve => { receiveEditorCatalog = resolve; }) : null;
if (EDITOR_PREVIEW) {
  window.addEventListener("message", e => {
    if (e.origin !== location.origin || e.source !== window.parent || e.data?.type !== "cake-editor-catalog" || editorCatalog) return;
    const c = e.data.catalog;
    if (!c?.tenant?.id || !Array.isArray(c.products) || !Array.isArray(c.questions) || !Array.isArray(c.slots)) return;
    editorCatalog = c;
    receiveEditorCatalog(c);
  });
  // Defense in depth: this mode permits only reads, including the two availability RPCs.
  const previewFetch = window.fetch.bind(window);
  window.fetch = (input, init = {}) => {
    const method = (init.method || input?.method || "GET").toUpperCase();
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url, location.href);
    const availability = url.origin === new URL(CONFIG.url).origin
      && ["/rest/v1/rpc/fn_get_availability", "/rest/v1/rpc/fn_get_slot_availability"].includes(url.pathname);
    if (!["GET", "HEAD"].includes(method) && !(method === "POST" && availability))
      return Promise.reject(new Error("プレビューでは送信・保存できません"));
    return previewFetch(input, init);
  };
  window.parent.postMessage({type:"cake-editor-ready"}, location.origin);
}

/* ---------- 変更モード（?edit=<manage_token> で既存予約を読み込んで差し替え） ---------- */
const TRIAL_MODE = !EDITOR_PREVIEW && new URLSearchParams(location.search).get("trial") === "1";
const EDIT_TOKEN = new URLSearchParams(location.search).get("edit");
const EDIT_MODE = !EDITOR_PREVIEW && !TRIAL_MODE && !!EDIT_TOKEN;
let EDIT_ORDER = null;   // fn_manage_get_order の order（変更前の内容）
/* 本体価格。SELECTTYPEから移行した予約は、同じケーキ・同じサイズなら予約時の値段のまま
 * （orders.price_lock・2026-09-30）。実際の請求はサーバー側 fn_apply_price_lock が決め、ここは表示を合わせるだけ */
function basePrice(v) {
  const lock = EDIT_MODE ? EDIT_ORDER?.price_lock : null;
  const locked = lock && lock.variant_id === v?.id ? Number(lock.unit_price) : NaN;
  return Number.isInteger(locked) && locked >= 0 && locked < v.price ? locked : v.price;
}

/* ---------- 代行登録モード（?staff=1・管理画面ログイン中のみ） ----------
 * 電話で受けた予約をお店が入力する。締切後・満枠・休業日はオレンジ表示になり、
 * 警告つきで選べる（サーバー側も fn_staff_place_order で店のログインを検証）。
 * メールアドレスは空欄OK＝空欄なら確認メールは送られない */
const STAFF_MODE = !EDITOR_PREVIEW && !TRIAL_MODE && new URLSearchParams(location.search).get("staff") === "1";
/* 店側からの内容変更（2026-10-03）＝ ?staff=1&edit=<order_id>。管理画面の「内容を変更」から開く。
 * お客様の変更モードと同じ画面を使い、送信だけ fn_staff_replace（店のログイン・期限なし・満枠は確認して強行）。
 * この組み合わせでは edit の値は manage_token ではなく予約のID */
const STAFF_EDIT = STAFF_MODE && EDIT_MODE;
function staffSession() {
  try { return JSON.parse(localStorage.getItem("pokke_admin_session")); } catch { return null; }
}

const SUBMIT_LABEL = TRIAL_MODE ? "テスト予約を確認する" : EDIT_MODE ? "この内容に変更する"
  : STAFF_MODE ? "この内容で登録する" : "この内容で注文する";

const state = {
  tenant: null,
  products: [],
  questions: [],
  slots: [],
  sel: {
    product: null,     // 商品オブジェクト
    variant: null,     // サイズオブジェクト
    options: new Map(),// option_id -> {qty, text}（textは記入欄付きオプション用）
    answers: new Map(),// question_id -> {text, choiceIds[]}（チェックボックスは複数入る）
    date: null,        // 'YYYY-MM-DD'
    slot: null,        // slotオブジェクト
  },
  calMonth: null,      // カレンダー表示月（Date, 1日固定）
  avail: {},           // 'YYYY-MM-DD' -> status
};

/* ---------- API ---------- */
async function api(path) {
  if (EDITOR_PREVIEW) {
    const c = await editorCatalogReady;
    const table = path.split("?")[0].split("/").pop();
    const data = {v_public_tenant:[c.tenant], products:c.products, option_groups:c.globalGroups || [],
      common_questions:c.questions, pickup_time_slots:c.slots}[table];
    if (!data) throw new Error("このデータはプレビューでは取得できません");
    return structuredClone(data);
  }
  if (TRIAL_MODE && path.startsWith("/rest/v1/v_public_tenant?")) return staffRpc("fn_trial_preview", { p_action: "catalog", p: { shop: CONFIG.shop } });
  const res = await fetch(CONFIG.url + path, {
    headers: { apikey: CONFIG.anonKey, Authorization: `Bearer ${TRIAL_MODE ? staffSession()?.access_token : CONFIG.anonKey}` },
  });
  if (!res.ok) throw new Error(`API ${res.status}: ${await res.text()}`);
  return res.json();
}
async function rpc(name, args) {
  if (TRIAL_MODE) return staffRpc("fn_trial_preview", { p_action: name, p: { ...args, shop: CONFIG.shop } });
  const res = await fetch(`${CONFIG.url}/rest/v1/rpc/${name}`, {
    method: "POST",
    headers: {
      apikey: CONFIG.anonKey, Authorization: `Bearer ${CONFIG.anonKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(args),
  });
  if (!res.ok) throw new Error(`RPC ${name} ${res.status}: ${await res.text()}`);
  return res.json();
}

/* ---------- 代行登録の送信（管理画面のログイントークンで呼ぶ） ---------- */
async function staffRpc(name, args) {
  const s = staffSession();
  if (!s?.access_token) throw new Error("管理画面にログインしてから、もう一度この画面を開いてください");
  const call = (token) => fetch(`${CONFIG.url}/rest/v1/rpc/${name}`, {
    method: "POST",
    headers: {
      apikey: CONFIG.anonKey, Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(args),
  });
  let res = await call(s.access_token);
  if (res.status === 401 && s.refresh_token) {
    // トークン切れ→管理画面と同じ保存場所で更新（管理画面側もそのまま使い続けられる）
    const r2 = await fetch(`${CONFIG.url}/auth/v1/token?grant_type=refresh_token`, {
      method: "POST",
      headers: { apikey: CONFIG.anonKey, "Content-Type": "application/json" },
      body: JSON.stringify({ refresh_token: s.refresh_token }),
    });
    if (r2.ok) {
      const ns = await r2.json();
      localStorage.setItem("pokke_admin_session", JSON.stringify(ns));
      res = await call(ns.access_token);
    }
  }
  if (res.status === 401) throw new Error("ログインの有効期限が切れました。管理画面にログインし直してください");
  if (!res.ok) throw new Error(`RPC ${name} ${res.status}: ${await res.text()}`);
  return res.json();
}

async function staffReplaceOrder(p) {
  const notify = !!$("staff-notify")?.checked;
  let r = await staffRpc("fn_staff_replace", { p_order: EDIT_TOKEN, p, p_force: false, p_notify: notify });
  if (!r.ok && r.staff_confirm) {
    const go = confirm(`${r.message}\n\nこのまま変更しますか？（変更後の分も台数として数えられます）`);
    if (!go) return r;
    r = await staffRpc("fn_staff_replace", { p_order: EDIT_TOKEN, p, p_force: true, p_notify: notify });
  }
  return r;
}

async function staffPlaceOrder(p) {
  let r = await staffRpc("fn_staff_place_order", { p, p_force: false });
  if (!r.ok && r.staff_confirm) {
    const go = confirm(`${r.message}\n\nこのまま登録しますか？（登録した分も台数として数えられます）`);
    if (!go) return r;
    r = await staffRpc("fn_staff_place_order", { p, p_force: true });
  }
  return r;
}

/* 店側の内容変更：確認画面に「お客様に変更のご案内（メール・LINE）を送る」（既定ON。メールもLINEも無ければ出さない） */
function renderStaffNotify() {
  let box = $("staff-notify-box");
  const canMail = !!$("cust-email").value.trim();
  const canLine = !!EDIT_ORDER?.line_linked;
  if (!canMail && !canLine) { box?.remove(); return; }
  if (!box) {
    box = document.createElement("div");
    box.id = "staff-notify-box"; box.className = "confirm-box";
    box.innerHTML = `<label class="check"><input type="checkbox" id="staff-notify" checked> <span></span></label>`;
    document.querySelector("#view-confirm .preview-note").before(box);
  }
  box.querySelector("span").textContent = "お客様に変更のご案内を送る（" +
    [canMail ? "メール" : "", canLine ? "LINE" : ""].filter(Boolean).join("・") + "）";
}

/* ---------- 郵便番号→住所の自動入力（zipcloud） ---------- */
function setupPostalLookup() {
  const postal = $("cust-postal");
  if (!postal) return;
  let lastLooked = "";
  postal.addEventListener("input", async () => {
    const digits = postal.value.replace(/[^0-9]/g, "");
    if (digits.length !== 7 || digits === lastLooked) return;
    lastLooked = digits;
    try {
      const r = await fetch(`https://zipcloud.ibsnet.co.jp/api/search?zipcode=${digits}`);
      const j = await r.json();
      const hit = j?.results?.[0];
      if (!hit) { $("postal-hint").textContent = "該当する住所が見つかりませんでした。手入力をお願いします"; return; }
      const auto = `${hit.address1}${hit.address2}${hit.address3}`;
      const addr = $("cust-address");
      // 手で入力済みの住所は消さない（自動入力より人の入力を優先）
      if (!addr.value.trim() || addr.value === addr.dataset.autofilled) {
        addr.value = auto;
        addr.dataset.autofilled = auto;
        $("postal-hint").textContent = "続けて番地・建物名をご記入ください";
        addr.focus();
        addr.setSelectionRange(addr.value.length, addr.value.length);
      }
    } catch { /* 検索できなくても手入力できるので何もしない */ }
  });
}
setupPostalLookup();

/* ---------- 計測（プレビュー効果の検証用・個人情報は送らない） ---------- */
const SESSION_ID = (crypto.randomUUID
  ? crypto.randomUUID()
  : String(Date.now()) + Math.random().toString(16).slice(2));
function track(step, detail) {
  if (THEME_PREVIEW || TRIAL_MODE || !state.tenant || RESTORING || EDIT_MODE || STAFF_MODE) return;  // 変更・代行モードは新規のファネル計測を汚さない
  fetch(`${CONFIG.url}/rest/v1/rpc/fn_log_form_event`, {
    method: "POST",
    headers: {
      apikey: CONFIG.anonKey, Authorization: `Bearer ${CONFIG.anonKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ p: {
      tenant_id: state.tenant.id,
      session_id: SESSION_ID,
      step,
      product_id: state.sel?.product?.id ?? null,
      detail: detail ?? {},
    } }),
    keepalive: true,
  }).catch(() => {});   // 計測の失敗が注文の邪魔をしないこと
}
// 止まったお客様の記録（2026-10-04・運営日報）。エラー文と code だけを送る（お客様の入力は入れない）。
// 内容変更で止まった人も知りたいので EDIT_MODE でも送る（mode で区別）。代行・お試し・見本では送らない
function trackStuck(step, message, code) {
  if (THEME_PREVIEW || EDITOR_PREVIEW || TRIAL_MODE || STAFF_MODE || RESTORING || !state.tenant || !message) return;
  fetch(`${CONFIG.url}/rest/v1/rpc/fn_log_form_event`, {
    method: "POST",
    headers: { apikey: CONFIG.anonKey, Authorization: `Bearer ${CONFIG.anonKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ p: {
      tenant_id: state.tenant.id, session_id: SESSION_ID, step,
      product_id: state.sel?.product?.id ?? null,
      detail: { message: String(message).slice(0, 200), code: code || null, mode: EDIT_MODE ? "edit" : "new" },
    } }),
    keepalive: true,
  }).catch(() => {});
}

/* ---------- 入力途中の自動保存（更新しても続きから再開できる） ---------- */
const SAVE_KEY = `cake_form_${CONFIG.shop}`;
const RETRY_ENABLED = !EDIT_MODE && !TRIAL_MODE && !THEME_PREVIEW;
let bookingRetry;
function retryStore() {
  return bookingRetry ||= new BookingRetry(sessionStorage, `cake_pending_${CONFIG.url}_${CONFIG.shop}${STAFF_MODE ? "_staff" : ""}`);
}
let RESTORING = false;

function saveState() {
  if (THEME_PREVIEW || TRIAL_MODE) return;
  if (RESTORING || EDIT_MODE || STAFF_MODE || !state.tenant) return;  // 変更・代行モードは自動保存を使わない（お客様の下書きを壊さない）
  try {
    localStorage.setItem(SAVE_KEY, JSON.stringify({
      savedAt: Date.now(),
      product_id: state.sel.product?.id ?? null,
      variant_id: state.sel.variant?.id ?? null,
      // 下書きに残すのは「選んだもの」だけ（2026-10-03 監査対応）。
      // お名前・連絡先・住所、写真の縮小画像、プレート文言などの自由記入、写真の「ひとこと」は保存しない。
      // 店頭のiPadや家族で共用の端末だと、前の人の氏名・電話・顔写真が次の人の画面に復元されていたため。
      options: [...state.sel.options].map(([id, v]) => [id, { qty: v?.qty ?? 1 }]),
      answers: [...state.sel.answers].map(([qid, a]) => [qid, { choiceIds: a?.choiceIds ? [...a.choiceIds] : [] }]),
      date: state.sel.date,
      slot_id: state.sel.slot?.id ?? null,
    }));
  } catch { /* ストレージが使えない環境では保存しないだけ */ }
}

/** 古い形の下書き（お客様情報・写真の縮小画像・自由記入入り）から、個人情報になりうるものを落とす。
 *  公開した時点で、端末に残っている既存の下書きの個人情報も消えるように、読み込み時に書き戻す */
function stripDraftPersonalData(saved) {
  if (!saved || typeof saved !== "object") return saved;
  return {
    savedAt: saved.savedAt, product_id: saved.product_id ?? null, variant_id: saved.variant_id ?? null,
    options: (saved.options || []).map(([id, v]) => [id, { qty: v?.qty ?? 1 }]),
    answers: (saved.answers || []).map(([qid, a]) => [qid, { choiceIds: a?.choiceIds ? [...a.choiceIds] : (a?.choiceId ? [a.choiceId] : []) }]),
    date: saved.date ?? null, slot_id: saved.slot_id ?? null,
  };
}
let _saveTimer = null;
document.addEventListener("input", () => { clearTimeout(_saveTimer); _saveTimer = setTimeout(saveState, 400); });

function clearSavedState() { if (THEME_PREVIEW || TRIAL_MODE) return; try { localStorage.removeItem(SAVE_KEY); } catch {} }

// 商品設定が変わった後も、前回入力に「同じ1択グループの複数選択」や排他違反を持ち込まない。
// 大分類から順に復元し、後段で矛盾する選択だけを落とす。
function sanitizeSavedOptions(product, entries) {
  const saved = new Map(entries || []), kept = new Map();
  const pairs = product.option_exclusions || [];
  for (const g of sortedGroups(product, true)) {
    for (const o of sortedOpts(g)) {
      if (!o.is_available || !saved.has(o.id)) continue;
      if (g.selection_type === "single" && [...kept.keys()].some((id) => g.options.some((x) => x.id === id))) continue;
      const conflict = pairs.some((e) =>
        (e.option_a === o.id && kept.has(e.option_b)) || (e.option_b === o.id && kept.has(e.option_a)));
      if (!conflict) kept.set(o.id, saved.get(o.id));
    }
  }
  return kept;
}

async function restoreSaved() {
  if (THEME_PREVIEW || TRIAL_MODE) return;
  let saved = null, raw = null;
  try { raw = localStorage.getItem(SAVE_KEY); saved = JSON.parse(raw); } catch {}
  if (!saved) return;
  if (Date.now() - (saved.savedAt || 0) > 24 * 3600 * 1000) { clearSavedState(); return; }  // 期限切れは端末に残さない
  // 古い形の下書きに入っている個人情報（お名前・連絡先・写真・自由記入）は捨ててから使い、端末側も書き換える
  saved = stripDraftPersonalData(saved);
  try { const next = JSON.stringify(saved); if (next !== raw) localStorage.setItem(SAVE_KEY, next); } catch {}

  RESTORING = true;   // 復元中は計測イベントと再保存を止める
  try {
    // お名前・連絡先は下書きに入れていないので、復元しない（欄は空のまま）
    const p = state.products.find((x) => x.id === saved.product_id);
    if (!p || (!onSale(p) && !preSale(p)) || !p.product_variants.some(validVariant)) return;
    selectProduct(p);
    const v = p.product_variants.find((x) => x.id === saved.variant_id && validVariant(x));
    if (!v) return;
    selectVariant(v);
    // 選択肢: いまも存在するものだけ復元
    const validIds = new Set(p.option_groups.flatMap((g) => g.options.map((o) => o.id)));
    state.sel.options = sanitizeSavedOptions(p, (saved.options || []).filter(([id]) => validIds.has(id)));
    ensureRequiredFallbacks();
    state.sel.answers = new Map((saved.answers || []).map(([qid, a]) => {
      const n = normAnswer(a);
      // 写真は下書きに残さない（縮小画像＝顔写真などが端末に残るため）。選び直してもらう
      n.images = [];
      return [qid, n];
    }));
    renderGroups();
    updatePreview();
    updatePriceBar();
    // 受取日: 過去日になっていたら日付だけ諦める（他は残す）
    const todayKey = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
    if (saved.date && saved.date >= todayKey && state.sel.fulfill === "pickup") {   // 配送の日付は下書きに戻さない
      await selectDate(saved.date);
      const slot = state.slots.find((x) => x.id === saved.slot_id);
      if (slot && !state.slotFull?.[slot.id]) { state.sel.slot = slot; renderSlots(); }
    }
    renderQuestions();
    toast("前回の入力内容を復元しました");
  } finally {
    RESTORING = false;
  }
}

/** 予約完了の画面からSquareの支払い画面へ自動で移ってよいか（予約1件につき、このタブで1回だけ）。
 *  ページが復元されたり読み込み直されたりしても、2回目は移らない。保存できない環境ではページ内の印だけで判断する。 */
const prepayAutoDone = new Set();
function prepayAutoOnce(orderNumber) {
  // 印は固定のキー1つに「店＋予約番号」で持つ。予約の操作トークンはストレージのキー名に使わない（2026-10-03 監査対応）
  const key = "prepay_auto_done";
  const mark = `${CONFIG.shop}:${orderNumber}`;
  if (prepayAutoDone.has(mark)) return false;
  prepayAutoDone.add(mark);
  try {
    if (sessionStorage.getItem(key) === mark) return false;
    sessionStorage.setItem(key, mark);
  } catch { /* 保存できなくても1回目は移る */ }
  return true;
}

/* ---------- お支払い方法（Squareでの事前払い・2026-10-02） ----------
 * 事前払いをONにした店だけ「店頭／事前にカード」を選べる。カードを選んだ人は、
 * 予約が成立したあと予約確認ページ（?pay=1）経由でそのままSquareの支払い画面へ進む。
 * 予約を先に成立させるので、払わずに閉じても店頭払いの予約として残る。 */
function prepayOffered() {
  // Square（pokke）か、Stripe をつないで事前払いをONにした店（card_prepay・2026-10-05）
  return !!(state.tenant?.square_prepay_enabled || state.tenant?.card_prepay) && !STAFF_MODE && !TRIAL_MODE && !EDIT_MODE && !EDITOR_PREVIEW;
}
// 店頭受取も「事前のカード払いのみ」の店（v_public_tenant.card_required・2026-11-09）。
// 予約のあとそのまま支払い画面へ。30分以内に払われなければ取り消し（配送と同じ流れ・判定の本体はSQL）
function cardRequired() {
  return !!state.tenant?.card_required && !STAFF_MODE && !TRIAL_MODE && !EDIT_MODE && !EDITOR_PREVIEW;
}
const CARD_ONLY_NOTE = "お支払い方法：<strong>事前のお支払い</strong>（カードなど。ご予約のあと、お支払い画面に進みます。30分以内にお支払いください）";
function setupPayChoice() {
  const box = $("pay-note");
  if (box && cardRequired()) { box.innerHTML = CARD_ONLY_NOTE; return; }
  if (!box || !prepayOffered()) return;
  box.classList.add("pay-choice");
  box.innerHTML =
    `<div class="pay-title">お支払い方法</div>` +
    `<label class="pick"><input type="radio" name="pay-method" value="store" checked> 店頭でお支払い（受取時）</label>` +
    `<label class="pick"><input type="radio" name="pay-method" value="card"> 事前にお支払い（カードなど）</label>` +
  `<p class="small pay-card-note hidden">ご予約のあと、お支払い画面に進みます（事前のお支払いは受取日の前日までです）。</p>`;
  box.addEventListener("change", () => {
    box.querySelector(".pay-card-note").classList.toggle("hidden", payChoice() !== "card");
  });
}
// 事前払いは受取日の前日まで（2026-10-22 まりほ「当日だと紙を出した後に払われるとわからなくなる」）。
// 当日受取の予約では「事前にカード」を選んでも店頭払いとして扱う（判定の本体はSQLの fn_prepay_state）。
function prepayDateOk() {
  return !state.sel?.date || state.sel.date > BookingWindow.bounds(windowTenant()).today;
}
function payChoice() {
  if (isDelivery()) return "store";   // 配送は注文のあと必ずカード（Stripe）。Squareの事前払いの選択は出さない
  if (cardRequired()) return "card";  // 当日受取でも（「前日まで」は任意の事前払いだけ）
  return prepayOffered() && prepayDateOk() && document.querySelector('input[name="pay-method"]:checked')?.value === "card" ? "card" : "store";
}

/* ---------- 配送（2026-10-05・設計＝kaihatsu/haisou-card-sekkei-2026-10-05.md） ----------
 * 商品ごとに「店頭のみ／配送のみ／両方」。配送ではお客様はお届け日を選び、台数・締切は発送日（＝作る日）で
 * 判定する。カレンダーは fn_get_delivery_availability（発送日の空きを地域の日数だけずらしたもの）。
 * 選択肢の「選べない日」などの判定は発送日で行うので、state.sel.date には発送日を入れ、
 * お届け日は state.sel.deliveryDate に持つ。送料の正本はサーバー（ここの計算は表示用）。
 * 店のStripeがつながっていない店・代行登録・内容変更では出さない（テスト予約では、つなぐ前でも出る・2026-12-30）。 */
const DELIVERY_REGIONS = [
  ["hokkaido", ["北海道"]], ["kita_tohoku", ["青森県", "岩手県", "秋田県"]],
  ["minami_tohoku", ["宮城県", "山形県", "福島県"]],
  ["kanto", ["茨城県", "栃木県", "群馬県", "埼玉県", "千葉県", "東京都", "神奈川県", "山梨県"]],
  ["shinetsu", ["新潟県", "長野県"]], ["hokuriku", ["富山県", "石川県", "福井県"]],
  ["chubu", ["岐阜県", "静岡県", "愛知県", "三重県"]],
  ["kansai", ["滋賀県", "京都府", "大阪府", "兵庫県", "奈良県", "和歌山県"]],
  ["chugoku", ["鳥取県", "島根県", "岡山県", "広島県", "山口県"]],
  ["shikoku", ["徳島県", "香川県", "愛媛県", "高知県"]],
  ["kyushu", ["福岡県", "佐賀県", "長崎県", "熊本県", "大分県", "宮崎県", "鹿児島県"]], ["okinawa", ["沖縄県"]],
];
const REGION_EXTRA_DEFAULT = { hokkaido: 1, okinawa: 1 };
const prefRegion = (pref) => DELIVERY_REGIONS.find(([, ps]) => ps.includes(pref))?.[0] || null;
function deliverySettings() {
  return (!STAFF_MODE && !EDIT_MODE && !EDITOR_PREVIEW && state.tenant?.delivery_settings?.enabled)
    ? state.tenant.delivery_settings : null;
}
// 商品は「店頭受取」か「配送」のどちらか（2026-11-09 まりほ決定：配送の商品は配送用に別に作る）。開発中の "both" は店頭受取として扱う
const productFulfillment = (p) => p?.fulfillment === "delivery" ? "delivery" : "pickup";
function isDelivery() { return state.sel?.fulfill === "delivery"; }
/** 店が「配送する」にした地域か（開発中の古い形＝on なしは送料の有無で見る。DBの fn_delivery_region_rule と同じ） */
const regionOn = (r) => !!r && r.fee != null && ("on" in r ? !!r.on : true);
/** 送料（表示用）。配送できない地域は null */
function regionFee(pref, subtotal) {
  const s = deliverySettings();
  const r = s?.regions?.[prefRegion(pref)];
  if (!regionOn(r)) return null;
  if (s.free_over != null && subtotal >= s.free_over) return 0;
  return r.fee;
}
function shippingFee() {
  if (!isDelivery() || !state.sel.pref) return 0;
  return regionFee(state.sel.pref, currentSubtotal() ?? 0) ?? 0;
}
const prefShippable = (pref) => regionOn(deliverySettings()?.regions?.[prefRegion(pref)]);
function setupDelivery() {
  const sel = $("ship-pref");
  if (!sel || !deliverySettings()) return;
  for (const [, prefs] of DELIVERY_REGIONS) for (const pf of prefs) {
    const o = document.createElement("option");
    o.value = pf;
    o.textContent = pf + (prefShippable(pf) ? "" : "（配送できません）");
    o.disabled = !prefShippable(pf);
    sel.appendChild(o);
  }
  sel.addEventListener("change", () => {
    state.sel.pref = sel.value || null;
    resetDeliveryDate();
    renderFulfill();
    loadCalendar();
    updatePriceBar();
  });
  $("ship-same").addEventListener("change", () => $("ship-person").classList.toggle("hidden", $("ship-same").checked));
  // お届け先の郵便番号→住所（都道府県は上で選んだものと照らし合わせる）
  let lastLooked = "";
  $("ship-postal").addEventListener("input", async () => {
    const digits = $("ship-postal").value.replace(/[^0-9]/g, "");
    if (digits.length !== 7 || digits === lastLooked) return;
    lastLooked = digits;
    try {
      const j = await (await fetch(`https://zipcloud.ibsnet.co.jp/api/search?zipcode=${digits}`)).json();
      const hit = j?.results?.[0];
      if (!hit) { $("ship-postal-hint").textContent = "該当する住所が見つかりませんでした。手入力をお願いします"; return; }
      if (state.sel.pref && hit.address1 !== state.sel.pref) {
        $("ship-postal-hint").textContent = `この郵便番号は${hit.address1}です。お届け先の都道府県（${state.sel.pref}）をご確認ください`;
        return;
      }
      const addr = $("ship-address");
      const auto = `${hit.address2}${hit.address3}`;
      if (!addr.value.trim() || addr.value === addr.dataset.autofilled) {
        addr.value = auto; addr.dataset.autofilled = auto;
        $("ship-postal-hint").textContent = "続けて番地・建物名をご記入ください";
        addr.focus();
      }
    } catch { /* 検索できなくても手入力できる */ }
  });
}
function resetDeliveryDate() {
  state.sel.deliveryDate = null;
  state.sel.date = null;
  state.sel.slot = null;
  $("dtime-area")?.classList.add("hidden");
  $("slot-area").classList.add("hidden");
  renderGroups();
  renderQuestions();
}
/** 商品を選んだ時の受け取り方＝その商品の受け取り方（店頭受取か配送か） */
function initFulfill(p) {
  state.sel.fulfill = deliverySettings() ? productFulfillment(p) : "pickup";
  state.sel.deliveryTime = null;
  state.sel.deliveryDate = null;
}
function renderFulfill() {
  const area = $("fulfill-area");
  if (!area) return;
  const p = state.sel.product;
  const f = deliverySettings() ? productFulfillment(p) : "pickup";
  area.classList.toggle("hidden", f === "pickup");
  $("date-title").textContent = isDelivery() ? "お届け日を選ぶ" : "受取日を選ぶ";
  $("field-ship-pref").classList.toggle("hidden", !isDelivery());
  $("ship-pref").value = state.sel.pref || "";
  const fee = $("delivery-fee");
  if (isDelivery() && state.sel.pref) {
    const s = deliverySettings();
    const base = regionFee(state.sel.pref, 0);
    fee.textContent = base == null ? `${state.sel.pref}へは配送していません。`
      : `送料：${yen(base)}` + (s.free_over != null ? `（${yen(s.free_over)}以上のご注文で送料無料）` : "");
    fee.classList.remove("hidden");
  } else fee.classList.add("hidden");
  // 店頭受取／配送で、下の欄を出し分ける
  $("ship-box").classList.toggle("hidden", !isDelivery());
  $("ship-pref-label").textContent = state.sel.pref || "";
  const note = (deliverySettings()?.note || "").trim();
  $("delivery-note").textContent = note;
  $("delivery-note").classList.toggle("hidden", !note || !isDelivery());
  const pay = $("pay-note");
  if (isDelivery()) {
    pay.dataset.saved ??= pay.innerHTML;
    pay.classList.remove("pay-choice");
    pay.innerHTML = "お支払い方法：<strong>事前のお支払い</strong>（カードなど。ご注文のあと、お支払い画面に進みます。30分以内にお支払いください）" +
      (state.sel.product?.option_groups?.some((g) => g.options?.some((o) => o.requires_review)) ? "<br>お見積もりが必要な内容を選んだ場合は、お見積もりの承諾後にお支払いいただきます。" : "");
  } else if (pay.dataset.saved != null) {
    pay.innerHTML = pay.dataset.saved;
    delete pay.dataset.saved;
    if (prepayOffered() && !cardRequired()) pay.classList.add("pay-choice");
  }
}
function renderDeliveryTimes() {
  const wrap = $("dtime-pills");
  wrap.innerHTML = "";
  const windows = deliverySettings()?.time_windows?.length ? deliverySettings().time_windows : ["指定なし"];
  if (!state.sel.deliveryTime && windows.includes("指定なし")) state.sel.deliveryTime = "指定なし";
  for (const w of windows) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "pill" + (state.sel.deliveryTime === w ? " selected" : "");
    b.textContent = w;
    b.onclick = () => {
      state.sel.deliveryTime = w;
      renderDeliveryTimes();
      if (!THEME_PREVIEW && !$("sec-groups").classList.contains("hidden"))
        $("sec-groups").scrollIntoView({ behavior: "smooth", block: "start" });
    };
    wrap.appendChild(b);
  }
}
async function selectDeliveryDate(key) {
  const ship = state.delivShip?.[key];
  if (!ship) return;
  state.sel.deliveryDate = key;
  await selectDate(ship);
}
const mdLabel = (iso) => { const [, m, d] = String(iso).split("-").map(Number); return `${m}/${d}`; };

/* ---------- 初期ロード ---------- */
async function load() {
  const tenants = await api(`/rest/v1/v_public_tenant?subdomain=eq.${CONFIG.shop}&select=*`);
  if (!tenants.length) { $("shop-name").textContent = "店舗が見つかりません"; return; }
  state.tenant = tenants[0];
  setupPayChoice();
  setupDelivery();
  if (EDITOR_PREVIEW) {
    const note = document.createElement("p");
    note.className = "confirm-box";
    note.textContent = "編集内容のプレビュー：予約は送信されません。公開前の商品も表示します。空き状況と受付締切は保存済みの設定で確認します。";
    document.getElementById("app").prepend(note);
    $("btn-submit").disabled = true;
  }
  if (TRIAL_MODE) {
    const note = document.createElement("p");
    note.textContent = "店舗専用テスト：実予約は作成されず、メール・LINEは送信されません。画像は端末内で確認します。";
    note.className = "confirm-box";
    document.getElementById("app").prepend(note);
  }
  track("form_open");
  // お客様情報の項目設定（住所を聞くか・必須か）は店の設定に従う
  const addrCfg = state.tenant.customer_form?.address ?? { enabled: false, required: false };
  if (addrCfg.enabled && $("field-postal")) {
    $("field-postal").classList.remove("hidden");
    $("field-address").classList.remove("hidden");
    if (addrCfg.required) {
      $("req-postal").classList.remove("hidden");
      $("req-address").classList.remove("hidden");
    }
  }
  // プレビュー枠の注意書きは店ごとの設定（空欄なら1行も出さない）
  const pnote = (state.tenant.preview_note || "").trim();
  $("preview-note").textContent = pnote;
  $("preview-note").classList.toggle("hidden", !pnote);
  // 予約ページの上のお知らせ（店ごとの設定・空欄なら出さない。2026-10-03）
  const notice = (state.tenant.page_notice || "").trim();
  $("page-notice").textContent = notice;
  $("page-notice").classList.toggle("hidden", !notice);
  // 受取時間の注意書き（店ごとの設定・空欄なら出さない。2026-10-03）
  const knote = (state.tenant.pickup_note || "").trim();
  $("pickup-note").textContent = knote;
  $("pickup-note").classList.toggle("hidden", !knote);
  document.title = `${state.tenant.name}｜オーダーケーキのご予約`;
  $("shop-name").textContent = state.tenant.name;
  applyTheme(state.tenant.theme);

  const T = state.tenant.id;
  const jstToday = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
  const [products, globalGroups, questions, slots, optionStops] = await Promise.all([
    // お試し中のテスト予約は店のログインで読むので、非公開・削除した商品、止めた受取時間まで返ってくる。
    // お客様（anon）にはもともと返らないものなので、ここで同じ条件に絞る
    api(`/rest/v1/products?tenant_id=eq.${T}&is_published=is.true&deleted_at=is.null&order=display_order` +
        `&select=*,categories!products_category_id_fkey(name,display_order),product_variants!product_variants_product_id_fkey(*),option_groups!option_groups_product_id_fkey(*,options!options_group_id_fkey(*,shared_list_items!options_shared_list_item_id_fkey(*))),option_exclusions!option_exclusions_product_id_fkey(*)`),
    api(`/rest/v1/option_groups?tenant_id=eq.${T}&product_id=is.null&order=display_order` +
        `&select=*,options!options_group_id_fkey(*,shared_list_items!options_shared_list_item_id_fkey(*))`),
    api(`/rest/v1/common_questions?tenant_id=eq.${T}&order=display_order,id` +
        `&select=*,common_question_choices!common_question_choices_question_id_fkey(*,choice_availability_overrides!choice_availability_overrides_choice_id_fkey(date)),common_question_products!common_question_products_question_id_fkey(*)`),
    api(`/rest/v1/pickup_time_slots?tenant_id=eq.${T}&is_active=is.true&is_delivery=is.false&order=display_order&select=*`),
    // 選択肢の「選べない日」。どの選択肢のせいでその日が選べないかを出すためだけに使う
    // （受付の可否はサーバーが決める）ので、読めなくても予約ページは止めない
    api(`/rest/v1/option_availability_overrides?tenant_id=eq.${T}&date=gte.${jstToday}&select=option_id,date&order=date`).catch(() => []),
  ]);
  state.optionStops = new Map();
  for (const r of optionStops || []) {
    if (!state.optionStops.has(r.option_id)) state.optionStops.set(r.option_id, new Set());
    state.optionStops.get(r.option_id).add(r.date);
  }
  // 共通グループも商品別グループと同じ集合で扱う。復元・価格・必須確認もここを見る。
  state.products = products.map((p) => ({
    ...p,
    option_groups: [...(p.option_groups || []), ...globalGroups].filter(g => QuestionFlow.groupApplies(g, p.id)),
  }));
  state.questions = questions;
  state.slots = slots;
  renderMode();
  renderProducts();
  if (EDIT_MODE) {
    if (STAFF_EDIT) enterStaffMode();
    await enterEditMode();
  } else if (STAFF_MODE) {
    enterStaffMode();
    if (RETRY_ENABLED && retryStore().pending()) {
      $('view-form').classList.add('hidden');$('view-confirm').classList.remove('hidden');
      $('confirm-detail').textContent='前回の電話予約の登録結果を確認します。';
      $('btn-submit').textContent='前回の登録結果を確認する';$('btn-back').disabled=true;
    }
  } else {
    await restoreSaved();
    if (RETRY_ENABLED && retryStore().pending()) {
      $("view-form").classList.add("hidden");
      $("view-confirm").classList.remove("hidden");
      $("confirm-detail").textContent = "前回のお申し込みは、送信が完了していません。下のボタンを押して、もう一度送信してください。";
      $("btn-submit").textContent = "もう一度送信する";
      $("btn-back").disabled = true;
    }
  }
}

/* ---------- 代行登録モードの初期化 ---------- */
function enterStaffMode() {
  document.querySelector(".shop-sub").textContent = "予約の代行登録（お店の入力用）";
  document.title = `${state.tenant.name}｜予約の代行登録`;
  const b = document.createElement("div");
  b.className = "staff-banner";
  if (staffSession()?.access_token) {
    b.innerHTML = "📞 <strong>予約の直接登録モード</strong>：" +
      "締切後・満枠・休業の日もオレンジ表示で選べます（登録前に確認が出ます）。" +
      "メールアドレスは空欄OK。空欄の場合、確認メールは送られません。";
  } else {
    b.innerHTML = "⚠️ 代行登録には管理画面へのログインが必要です。" +
      '<a href="admin/">ログイン画面をひらく</a>';
  }
  document.querySelector(".shop-header").insertAdjacentElement("afterend", b);
  // 電話では聞いていないことが多い項目を任意に（フリガナ・メール）
  $("cust-sei-kana").closest(".field")?.querySelector(".req")?.remove();
  $("cust-email").closest(".field")?.querySelector(".req")?.remove();
  // 確認画面の文言もお店向けに
  document.querySelector("#view-confirm .confirm-title").textContent = "登録内容の確認";
  document.querySelector("#view-confirm .preview-note").textContent =
    "内容を確認のうえ「この内容で登録する」を押すと、予約として登録されます。";
}

/* 旧フォーム（SELECTTYPE）から移ったご予約は、前の選択肢を今のフォームに引き継げない。
 * 選び直してもらうために、前のご予約内容を変更画面の先頭に見せる（2026-09-30） */
// 旧フォームの商品名はサイズ込み（例「生クリームデコレーション15cm」）なので、サイズを二重に書かない
function legacyCakeName(name, size) {
  const n = String(name || ""), sz = String(size || "");
  return !sz || n.includes(sz) ? n : `${n} ${sz}`;
}
function legacyPrefill() {
  const pre = EDIT_ORDER?.legacy_prefill;
  const saved = (EDIT_ORDER?.options || []).some((o) => o.option_id) || (EDIT_ORDER?.answers || []).some((a) => a.question_id);
  return pre && !saved ? pre : null;
}
function showLegacyOrderNote(validIds) {
  const legacy = (EDIT_ORDER?.options || []).filter((o) => !o.option_id || !validIds.has(o.option_id));
  const locked = !!EDIT_ORDER?.price_lock;
  if (!legacy.length && !locked) return;
  const box = document.createElement("div");
  box.className = "legacy-order-note";
  const items = legacy.map((o) => `<li>${esc(o.option_name || "")}${o.quantity > 1 ? ` ×${o.quantity}` : ""}${o.text ? `「${esc(o.text)}」` : ""}</li>`).join("");
  box.innerHTML =
    `<p class="legacy-title">前のご予約内容</p>` +
    `<p>${esc(legacyCakeName(EDIT_ORDER.product_name, EDIT_ORDER.variant_label))}</p>` +
    (items ? `<ul>${items}</ul><p class="legacy-help">${legacyPrefill()
      ? "予約フォームが新しくなったため、上の内容を新しいフォームの選択肢に置き換えて選んであります。追加・変更したいところだけ直してください。新しいフォームに同じものが無い内容は選ばれていないので、ご確認ください。"
      : "予約フォームが新しくなったため、上の内容は引き継がれていません。同じ内容をご希望の場合は、下から選び直してください。"}</p>` : "") +
    (locked ? `<p class="legacy-help">同じケーキ・同じサイズなら、ケーキ本体はご予約時の価格のままです。前のご予約で選んでいたオプションも、ご予約時の価格のままです。新しく追加するオプションは、表示の価格が加わります。</p>` : "");
  const first = document.querySelector("#view-form .step");
  if (first) first.before(box); else $("view-form").prepend(box);
}

/* ---------- 変更モードの初期化：既存予約を読み込んでフォームに展開 ---------- */
async function enterEditMode() {
  let r = null;
  try {
    r = STAFF_EDIT ? await staffRpc("fn_staff_get_order", { p_order: EDIT_TOKEN })
                   : await rpc("fn_manage_get_order", { p_token: EDIT_TOKEN });
  } catch (e) { if (STAFF_EDIT) r = { ok: false, message: e.message }; }
  if (STAFF_EDIT && (!r?.ok || !r.allowed?.content)) {
    $("view-form").classList.add("hidden");
    const b = document.querySelector(".staff-banner");
    if (b) b.innerHTML = "⚠️ " + esc(r?.message || "このご予約はいま変更できません（キャンセル済み・受渡済み・追加希望の途中）。") +
      '　<a href="admin/">管理画面に戻る</a>';
    return;
  }
  if (!r?.ok || !r.allowed?.content) {
    // 期限切れ・キャンセル済みなどは管理ページに戻して理由を表示させる
    location.replace(`manage.html?t=${encodeURIComponent(EDIT_TOKEN)}`);
    return;
  }
  EDIT_ORDER = r.order;
  RESTORING = true;
  try {
    document.querySelector(".shop-sub").textContent = `ご予約内容の変更（No.${EDIT_ORDER.order_number}）` + (STAFF_EDIT ? "　お店の操作" : "");
    document.title = `${state.tenant.name}｜ご予約内容の変更`;
    if (STAFF_EDIT) {
      const b = document.querySelector(".staff-banner");
      if (b) b.innerHTML = `📞 <strong>No.${esc(String(EDIT_ORDER.order_number))} ${esc(EDIT_ORDER.customer?.name || "")}様のご予約を変更しています</strong>：` +
        "予約番号・お客様の変更リンクはそのまま。お客様向けの変更期限は見ません。満枠・休業の日は確認のうえ強行できます。";
      document.querySelector("#view-confirm .confirm-title").textContent = "変更内容の確認";
      document.querySelector("#view-confirm .preview-note").textContent =
        "内容を確認のうえ「この内容に変更する」を押すと、このご予約が変更後の内容に置き換わります。";
    }
    $("btn-submit").textContent = SUBMIT_LABEL;

    const c = EDIT_ORDER.customer || {};
    const [sei = "", mei = ""] = (c.name || "").split(/[ 　]+/);
    const [seiK = "", meiK = ""] = (c.kana || "").split(/[ 　]+/);
    $("cust-sei").value = sei; $("cust-mei").value = mei;
    $("cust-sei-kana").value = seiK; $("cust-mei-kana").value = meiK;
    $("cust-phone").value = c.phone || ""; $("cust-email").value = c.email || "";
    paintCarrierMailNote();
    if ($("cust-postal")) {
      $("cust-postal").value = c.postal_code || "";
      $("cust-address").value = c.address || "";
    }

    const p = state.products.find((x) => x.id === EDIT_ORDER.product_id);
    if (!p) {
      toast("このご予約の商品は現在お取り扱いがないため、この画面では変更できません。お店までご連絡ください");
      return;
    }
    selectProduct(p);
    const v = p.product_variants.find((x) => x.id === EDIT_ORDER.variant_id);
    if (v) selectVariant(v);

    const validIds = new Set(p.option_groups.flatMap((g) => g.options.map((o) => o.id)));
    // 旧フォームから移した予約は、前の内容を今の選択肢に置き換えた下書き（orders.legacy_prefill）で開く。
    // お客様が一度変更して今の選択肢で保存された後は使わない（2026-10-02）
    const prefill = legacyPrefill();
    state.sel.options = new Map((prefill?.options || EDIT_ORDER.options || [])
      .filter((o) => o.option_id && validIds.has(o.option_id))
      .map((o) => [o.option_id, { qty: o.quantity || 1, text: o.text || "" }]));
    state.sel.answers = new Map();
    for (const a of prefill?.answers || EDIT_ORDER.answers || []) {
      if (!a.question_id) continue;
      const cur = state.sel.answers.get(a.question_id) || { text: null, choiceIds: [] };
      if (a.choice_id) cur.choiceIds.push(a.choice_id);
      if (a.answer_text) cur.text = a.answer_text;
      state.sel.answers.set(a.question_id, cur);
    }
    renderGroups();
    updatePreview();
    updatePriceBar();
    showLegacyOrderNote(validIds);

    // 受取日時：予約中の日時をそのまま展開（日を変えなければ締切に関係なく変更を確定できる）
    const [ey, em] = EDIT_ORDER.pickup_date.split("-").map(Number);
    state.calMonth = new Date(ey, em - 1, 1);
    await loadCalendar();
    await selectDate(EDIT_ORDER.pickup_date);
    const slot = state.slots.find((x) => x.id === EDIT_ORDER.pickup_slot_id);
    if (slot) { state.sel.slot = slot; renderSlots(); }
    renderQuestions();
    await loadOrderImages(EDIT_TOKEN);
    toast("いまのご予約内容を読み込みました。変更したいところを直してください");
  } finally {
    RESTORING = false;
  }
}

/* ---------- ユーティリティ ---------- */
/* 販売期間（受付開始・受付終了）。これまでこの判定はサーバー側の日付チェック
 * （fn_date_orderable）にしか無く、受付前・受付終了後の商品も一覧に並んでいた。
 * お客様から見ると「選べるのにカレンダーが全部灰色の商品」になる（2026-09-06 修正）。 */
function onSale(p) {
  if (EDITOR_PREVIEW) return !p.deleted_at;
  if (p.new_orders_closed && !STAFF_MODE) {
    const original = state.products.find(x => x.id === EDIT_ORDER?.product_id);
    if (!EDIT_MODE || !original?.new_orders_closed || original.category_id !== p.category_id) return false;
  }
  const now = Date.now();
  if (p.sale_start_at && now < Date.parse(p.sale_start_at)) return false;
  if (p.sale_end_at   && now > Date.parse(p.sale_end_at))   return false;
  return true;
}
/* 受付開始前でも「見るだけ」でお客様に出す商品（products.show_before_sale・2026-11-17 まりほ要望）。
 * サイズとケーキの内容を選んでデザインイメージと金額を見られるが、受取日・お客様情報・送信は出さない。
 * 注文はサーバーが受付開始前を弾く（fn_date_orderable）ので、ここは表示だけの切り替え。
 * 代行登録はもともと全部出して予約もできる。変更モードは開いた予約の商品をいつもどおり扱う。 */
function preSale(p) {
  if (!p || STAFF_MODE || EDITOR_PREVIEW || EDIT_MODE) return false;
  if (p.new_orders_closed) return false;
  return !!p.show_before_sale && !!p.sale_start_at && Date.now() < Date.parse(p.sale_start_at);
}
/* 受付が終わっても「受付終了」の札をつけて一覧に残す商品（products.show_after_sale・2026-11-18 まりほ要望）。
 * 合計上限（product_total_limits）に達すると sale_end_at が入る＝一覧から消えると「まだ出ないの？」の問い合わせが来るため。
 * 選べない札だけで、受取日・送信は出さない。代行登録・変更モードはいつもどおり */
function afterSale(p) {
  if (!p || STAFF_MODE || EDITOR_PREVIEW || EDIT_MODE) return false;
  if (p.new_orders_closed) return true;
  return !!p.show_after_sale && !!p.sale_end_at && Date.now() > Date.parse(p.sale_end_at);
}
function saleStartLabel(p) {
  const d = new Date(p.sale_start_at);
  return `${d.getMonth() + 1}月${d.getDate()}日 ${d.getHours()}:${String(d.getMinutes()).padStart(2, "0")}`;
}
/* 受付開始前の案内（受取日の場所と、いちばん下）。受付が始まったら消して、いつもの手順を出す */
let preSaleTimer = null;
function renderPreSale() {
  const p = state.sel.product;
  const on = preSale(p) && !!state.sel.variant;
  for (const id of ["sec-presale", "sec-presale-end"]) $(id)?.classList.toggle("hidden", !on);
  if (on) {
    const when = saleStartLabel(p);
    $("presale-text").textContent = `このケーキのご予約は ${when} から受け付けます。それまでは、デザインと金額をご覧いただけます。`;
    $("presale-end-text").textContent = `ご予約の受付は ${when} からです。受付が始まりましたら、このページからお申し込みください。`;
  }
  // 開いたまま受付開始を迎えたら、読み込み直さなくても予約に進めるようにする。
  // setTimeout は約24.8日までしか待てないので、それより先は上限で起きて掛け直す（何日も前から開いたままのページでも切り替わる）
  clearTimeout(preSaleTimer);
  const now = Date.now();
  const next = state.products.filter(preSale).map((x) => Date.parse(x.sale_start_at) - now).sort((a, b) => a - b)[0];
  if (next != null) preSaleTimer = setTimeout(() => {
    renderMode(); renderProducts();
    const sp = state.sel.product;
    if (sp && state.sel.variant && !preSale(sp) && $("sec-date").classList.contains("hidden")) {
      openDateStep();
      toast("ご予約の受付が始まりました。受取日を選んでください");
    }
    renderPreSale();
  }, Math.min(next + 1000, 2147483647));
}
/* 何日先の受取まで予約できるか。商品に設定があればそれ、無ければ店の設定（Liteは店の設定のみ）。
 * サーバーの fn_booking_window_days と同じ決め方（2026-10-09：普段のケーキは30日・クリスマスは45日、など） */
function windowDays(p = state.sel.product) {
  const own = state.tenant?.reservation_plan !== "lite" ? p?.booking_window_days : null;
  return own ?? state.tenant?.booking_window_days ?? 90;
}
const windowTenant = (p) => ({ ...state.tenant, booking_window_days: windowDays(p) });
/* 一覧に出す商品。
 *  ・代行登録（お店の入力）は、受付前・受付終了後も店の判断で登録できるので全部出す
 *  ・すでに選んでいる商品は残す＝変更モードで開いた予約の商品が、受付終了後に
 *    消えてお客様が内容変更できなくなるのを防ぐ */
function listableProducts() {
  // 配送の商品は、配送を受けられるとき（お客様の予約ページ・Stripe接続済み）だけ出す
  const fulfillable = (p) => EDITOR_PREVIEW || productFulfillment(p) !== "delivery" || !!deliverySettings();
  if (STAFF_MODE) return state.products.filter(fulfillable);
  return state.products.filter((p) => (onSale(p) || preSale(p) || afterSale(p) || p.id === state.sel.product?.id) && fulfillable(p));
}
/** 店頭受取の商品と配送の商品の両方がある店だけ、最初に受け取り方を選んでもらう（2026-11-09） */
function needsModeChoice() {
  if (STAFF_MODE || EDITOR_PREVIEW || EDIT_TOKEN) return false;
  const kinds = new Set(listableProducts().map(productFulfillment));
  return kinds.size > 1;
}
function visibleProducts() {
  const list = listableProducts();
  if (!needsModeChoice()) return list;
  if (!state.mode && state.sel.product) state.mode = productFulfillment(state.sel.product);   // 下書きから戻った時
  return state.mode ? list.filter((p) => productFulfillment(p) === state.mode) : [];
}
function renderMode() {
  const area = $("sec-mode");
  if (!area) return;
  const show = needsModeChoice();
  area.classList.toggle("hidden", !show);
  $("products-step-no").textContent = show ? "2" : "1";
  for (const [id, n] of [["size-step-no", 2], ["date-step-no", 3], ["groups-step-no", 4], ["questions-step-no", 5]])
    if ($(id)) $(id).textContent = String(show ? n + 1 : n);
  if (!show) return;
  if (!state.mode && state.sel.product) state.mode = productFulfillment(state.sel.product);
  const pills = $("mode-pills");
  pills.innerHTML = "";
  for (const [val, label] of [["pickup", "店頭で受け取る"], ["delivery", "配送で届けてもらう"]]) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "pill" + (state.mode === val ? " selected" : "");
    b.textContent = label;
    b.onclick = () => {
      if (state.mode === val) return;
      state.mode = val;
      // 受け取り方を変えたら、選んでいたケーキからやり直し（並ぶ商品が変わるため）
      state.sel.product = null;
      state.sel.variant = null;
      state.sel.options.clear();
      state.sel.date = null;
      state.sel.slot = null;
      state.sel.deliveryDate = null;
      ["sec-size", "sec-groups", "sec-date", "sec-questions", "sec-customer"].forEach((x) => $(x)?.classList.add("hidden"));
      renderPreSale();
      renderMode();
      renderProducts();
      updatePreview();
      updatePriceBar();
      if (!THEME_PREVIEW) $("sec-products").scrollIntoView({ behavior: "smooth", block: "start" });
    };
    pills.appendChild(b);
  }
}
const optName = (o) => o.name || o.shared_list_items?.name || "";
function optionPickupPeriod(o) {
  const item = o.shared_list_items;
  return {
    pickup_from: [o.pickup_from, item?.available_from].filter(Boolean).sort().at(-1) || null,
    pickup_until: [o.pickup_until, item?.available_until].filter(Boolean).sort()[0] || null,
  };
}
const optionStopped = (o, date) => !!date && !!state.optionStops?.get(o.id)?.has(date);
// 選んだ受取日に選べない選択肢（ご用意できない日・選択肢ごとの締切）。サーバーが数えた結果
const optionBlockedOnDate = (o, date) => !!date && date === state.dateBlockedFor && !!state.dateBlocked?.has(o.id);
function optionAvailableOnPickup(o, date = state.sel.date) {
  return !optionStopped(o, date) && !optionBlockedOnDate(o, date) && o.is_available !== false && (!o.shared_list_item_id || !!o.shared_list_items)
    && o.shared_list_items?.is_available !== false && choiceAvailableOnPickup(optionPickupPeriod(o), date);
}
const optNote = (o) => o.note || o.shared_list_items?.note || "";
const optDesc = (o) => o.description || "";
function sortedGroups(p, includeHidden = false) {
  return QuestionFlow.ordered(p, p.option_groups || [], []).map(entry => entry.data)
    .filter(g => includeHidden || QuestionFlow.conditionMatches(g, state.sel.options));
}
function pruneHiddenQuestions() {
  if (state.sel.product) QuestionFlow.prune(state.sel.product, state.sel.product.option_groups,
    state.questions, state.sel.options, state.sel.answers);
}

function sortedOpts(g) { return [...g.options].sort((a, b) => a.display_order - b.display_order); }
function findOption(id) {
  for (const g of state.sel.product.option_groups)
    for (const o of g.options) if (o.id === id) return { o, g };
  return null;
}
// 排他: idと衝突する選択済みオプションの一覧
function conflictsWithSelected(id) {
  const pairs = state.sel.product.option_exclusions || [];
  const hits = [];
  for (const pr of pairs) {
    const other = pr.option_a === id ? pr.option_b : pr.option_b === id ? pr.option_a : null;
    if (other && state.sel.options.has(other)) hits.push(other);
  }
  return hits;
}
const DETACHED_TOPPING_OPTION = "選んだトッピングを別添えにする";
function detachedOptionEntry() {
  for (const [id, value] of state.sel.options) {
    const f=findOption(id);
    if (f && optName(f.o) === DETACHED_TOPPING_OPTION) return { id, value, ...f };
  }
  return null;
}
function detachedToppingNames() {
  const text=detachedOptionEntry()?.value?.text || "";
  return new Set(text.split("、").map(x=>x.trim()).filter(Boolean));
}
function setDetachedToppingNames(names) {
  const entry=detachedOptionEntry();
  if(entry)entry.value.text=[...names].join("、");
}
function sanitizeDetachedToppingNames() {
  const entry=detachedOptionEntry();
  if(!entry)return;
  const valid=new Set(entry.g.options.filter(o=>o.id!==entry.id&&state.sel.options.has(o.id)).map(optName));
  setDetachedToppingNames([...detachedToppingNames()].filter(name=>valid.has(name)));
}
function optionIsDetached(name) { return detachedToppingNames().has(name); }
const MERINGUE_NAMES = new Set(["わんこメレンゲ", "うさぎメレンゲ", "くまメレンゲ"]);
function selectedMeringueCount() {
  return [...state.sel.options].reduce((sum,[id,v]) => sum + (MERINGUE_NAMES.has(optName(findOption(id)?.o || {})) ? Number(v.qty || 1) : 0),0);
}
function selectedAnimalToppingCount() {
  return [...state.sel.options].reduce((sum,[id,v]) => {
    const name=optName(findOption(id)?.o || {});
    return sum + (ANIMAL_TOPPING_NAMES.has(name) && !optionIsDetached(name) ? Number(v.qty || 1) : 0);
  },0);
}
function toppingCapacityError() {
  if(CONFIG.shop!=="pokke")return "";
  if(selectedMeringueCount()>4)return "メレンゲは種類を合わせて合計4個までです";
  const names=[...state.sel.options.keys()].map(id=>optName(findOption(id)?.o||{}));
  const largeOnCake=names.includes("ナンバークッキー大")&&!optionIsDetached("ナンバークッキー大");
  const calendarOnCake=names.some(name=>CALENDAR_OPTION_NAMES.has(name));
  if(calendarOnCake&&selectedAnimalToppingCount()>2)
    return "カレンダーケーキの側面に付けられる動物トッピングは合計2個までです";
  return largeOnCake&&selectedAnimalToppingCount()>2
    ? "ナンバークッキー大と一緒に載せる動物トッピングは合計2個までです" : "";
}
function toppingQuantityConflict(o, quantity) {
  if(CONFIG.shop!=="pokke")return "";
  const previous = state.sel.options;
  state.sel.options = new Map(previous);
  state.sel.options.set(o.id,{...previous.get(o.id),qty:quantity});
  try { return toppingCapacityError(); } finally { state.sel.options=previous; }
}
function toppingCapacityConflict(o) {
  return state.sel.options.has(o.id) ? "" : toppingQuantityConflict(o,1);
}
function meringueCapacityGuide(g) {
  if(CONFIG.shop!=="pokke" || !g.options.some(o=>MERINGUE_NAMES.has(optName(o))))return "";
  const names=[...state.sel.options.keys()].map(id=>optName(findOption(id)?.o||{}));
  const limited=names.some(name=>CALENDAR_OPTION_NAMES.has(name)) || (names.includes("ナンバークッキー大")&&!optionIsDetached("ナンバークッキー大"));
  return `<p class="group-desc">メレンゲは合計4個まで・現在${selectedMeringueCount()}個${limited ? `（ケーキに載せる動物は合計2個まで・現在${selectedAnimalToppingCount()}個）` : ""}</p>`;
}
// 「なし」を含む必須1択は、ほかの選択で現在値が外れたときも未選択にしない。
// 現在は oyatsupokke の「フルーツの飾り方」で使用する。
function ensureRequiredFallbacks() {
  for (const g of sortedGroups(state.sel.product)) {
    if (!g.is_required || g.selection_type !== "single") continue;
    if (g.options.some((o) => state.sel.options.has(o.id))) continue;
    const fallback = sortedOpts(g).find((o) =>
      optionAvailableOnPickup(o) && optName(o) === "上面のフルーツなし" && !conflictsWithSelected(o.id).length);
    if (fallback) state.sel.options.set(fallback.id, { qty: 1, text: "" });
  }
}
function toast(msg, ms = 3200) {
  const t = $("toast");
  t.textContent = msg;
  t.classList.remove("hidden");
  t.style.opacity = 1;
  clearTimeout(t._h);
  t._h = setTimeout(() => { t.style.opacity = 0; setTimeout(() => t.classList.add("hidden"), 400); }, ms);
}

/* ---------- 金額 ---------- */
function optionPrice(o) {
  const price = o.size_prices?.[state.sel.variant?.size_label];
  const now = Number.isInteger(price) ? price : o.price_delta;
  // 移行予約で前に選んでいたオプションは予約時の値段のまま（price_lock.options・2026-10-02）。
  // 実際の請求はサーバー側 fn_apply_price_lock が決め、ここは表示を合わせるだけ
  const locked = EDIT_MODE ? Number(EDIT_ORDER?.price_lock?.options?.[o.id]) : NaN;
  return Number.isInteger(locked) && locked >= 0 && locked < now ? locked : now;
}
function optionPriceLocked(o) {
  const price = o.size_prices?.[state.sel.variant?.size_label];
  return optionPrice(o) < (Number.isInteger(price) ? price : o.price_delta);
}
// 個数の単位は選択肢ごとに店が決める（options.quantity_unit・空欄なら「個」・2026-11-11）
function optionQuantityUnit(o) {
  return (o.quantity_unit || "").trim() || "個";
}
function optionMaxQuantity(o) {
  // タルト・バスク上に無理なく載せられるナンバークッキー大は2枚まで。
  if (CONFIG.shop === "pokke" && ["フルーツタルト","バスクチーズケーキ"].includes(state.sel.product?.name)
      && optName(o) === "ナンバークッキー大") return Math.min(o.max_quantity || 1, 2);
  return o.max_quantity || 1;
}
function requiresReview() {
  return [...state.sel.options.keys()].some(id => findOption(id)?.o.requires_review);
}
function currentTotal() {
  const sub = currentSubtotal();
  return sub == null ? null : sub + shippingFee();
}
/** 送料を除いた合計（送料無料の判定にも使う） */
function currentSubtotal() {
  if (!state.sel.variant) return null;
  let total = basePrice(state.sel.variant);
  for (const [id, v] of state.sel.options) {
    const f = findOption(id);
    if (f) total += optionPrice(f.o) * v.qty;
  }
  const askedIds = new Set(askedQuestions().map(q => q.id));
  for (const [qid, raw] of state.sel.answers) {
    if (!askedIds.has(qid)) continue;
    const q = state.questions.find((x) => x.id === qid);
    if (!q) continue;
    for (const cid of normAnswer(raw).choiceIds) {
      const c = q.common_question_choices.find((x) => x.id === cid);
      if (c && choiceAvailableOnPickup(c)) total += c.price_delta;
    }
  }
  return total;
}
function updatePriceBar() {
  const t = currentTotal();
  if (t == null) {
    $("price-summary").textContent = state.sel.product
      ? "サイズを選んでください" : "ケーキを選んでください";
    $("price-total").textContent = "";
  } else {
    $("price-summary").textContent =
      `${state.sel.product.name} ${state.sel.variant.size_label}`;
    $("price-total").textContent = yen(t) + (requiresReview() ? "（選択分・追加希望は別途見積もり）"
      : isDelivery() && state.sel.pref ? "（税込・送料込）" : "（税込）");
  }  saveState();
}

/* ---------- 1. 商品 ---------- */
const EMOJI = { "生クリームデコレーション": "🍰", "フルーツタルト": "🥧", "チョコレートケーキ": "🍫", "バスクチーズケーキ": "🧀" };
const validVariant = (v) => v.is_available && Number.isInteger(v.price) && v.price >= 0 && !!v.size_label?.trim();
function renderProducts() {
  const wrap = $("product-cards");
  wrap.innerHTML = "";
  const choose = needsModeChoice() && !state.mode;
  $("sec-products").classList.toggle("hidden", choose);
  // カテゴリが2つ以上並ぶときだけ、商品名の上にカテゴリ名の札を出す（2026-11-18 まりほ要望：クリスマスと通常を見分けたい）。
  // 一覧でいちばん上のカテゴリ（期間限定を上に置く店が多い）は塗り、ほかは白抜き
  const shown = visibleProducts();
  const cats = [...new Map(shown.filter((p) => p.categories?.name).map((p) => [p.category_id, p.categories])).entries()]
    .sort((a, b) => (a[1].display_order ?? 0) - (b[1].display_order ?? 0));
  const catBadge = (p) => cats.length < 2 || !p.categories?.name ? ""
    : `<span class="card-cat${p.category_id === cats[0][0] ? " first" : ""}">${esc(p.categories.name)}</span>`;
  for (const p of shown) {
    const prices = p.product_variants.filter(validVariant).map((v) => v.price);
    const el = document.createElement("div");
    const ended = afterSale(p);
    el.className = "card" + (state.sel.product?.id === p.id ? " selected" : "") + (ended ? " ended" : "");
    const visual = p.photo_url
      ? `<div class="card-photo"><img src="${esc(safeImageUrl(p.photo_url))}" alt="${esc(p.name)}" loading="lazy"></div>`
      : `<div class="card-emoji">${EMOJI[p.name] || "🎂"}</div>`;
    el.innerHTML = `
      ${visual}
      ${catBadge(p)}
      <div class="card-name">${esc(p.name)}</div>
      <div class="card-desc">${esc(p.description || "")}</div>
      <div class="card-price">${prices.length ? yen(Math.min(...prices)) + "〜" : "ただいま準備中です"}</div>
      ${preSale(p) ? `<div class="card-presale">${esc(saleStartLabel(p))} 受付開始</div>` : ""}
      ${ended ? `<div class="card-ended">${p.new_orders_closed ? "新規ご予約受付終了" : "ご予約受付終了"}</div>` : ""}`;
    el.setAttribute("aria-disabled", String(!prices.length || ended));
    if (prices.length && !ended) el.onclick = () => selectProduct(p);
    wrap.appendChild(el);
  }
  // テスト予約で一覧が空のまま黙っていると、店は故障に見える（新しい商品は非公開で作られる）
  if (TRIAL_MODE && !wrap.children.length) {
    const none = document.createElement("p");
    none.className = "confirm-box";
    none.style.gridColumn = "1 / -1";
    none.textContent = "いま表示できる商品がありません。商品の画面の「公開と販売期間」で「公開する」を選んで保存した商品が、ここに並びます（受付期間の外の商品は並びません）。";
    wrap.appendChild(none);
  }
  if (!STAFF_MODE && !EDITOR_PREVIEW && shown.some(p => p.new_orders_closed)) {
    const notice = document.createElement("p");
    notice.className = "confirm-box";
    notice.style.gridColumn = "1 / -1";
    notice.textContent = EDIT_MODE
      ? "新規受付は終了しました。ご予約の変更は、期限内・空き枠のある商品と日時に限り承ります。台数は増やせません。"
      : "新規受付が終了した商品も、ご予約済みの方は予約メールのURLから変更・キャンセルができます。変更は期限内・空き枠のみ、キャンセルはご案内の期限まで承ります。";
    wrap.prepend(notice);
  }
  renderNoProductsNotice(wrap);
  renderPreSale();   // 一覧を見ているだけのときも、受付開始の時刻に印を外す
}
/* お客様の画面で商品が1つも並ばないとき（受付開始前・受付終了後）に理由を出す。
 * 2026-11-15 HelloBake：全商品の受付開始を当日18:00にしていて、開始前に開くと
 * 「1 ケーキを選ぶ」の下が空白のまま＝壊れて見えた。開始時刻が来たら読み込み直さなくても並ぶ。 */
let saleStartTimer = null;
function renderNoProductsNotice(wrap) {
  if (STAFF_MODE || TRIAL_MODE || EDITOR_PREVIEW) return;
  clearTimeout(saleStartTimer);
  if (wrap.children.length) return;
  const now = Date.now();
  const upcoming = state.products
    .filter((p) => p.sale_start_at && Date.parse(p.sale_start_at) > now)
    .map((p) => Date.parse(p.sale_start_at));
  const none = document.createElement("p");
  none.className = "confirm-box product-empty";
  none.style.gridColumn = "1 / -1";
  if (upcoming.length) {
    const d = new Date(Math.min(...upcoming));
    const hm = `${d.getHours()}:${String(d.getMinutes()).padStart(2, "0")}`;
    none.textContent = `ご予約の受付開始前です。${d.getMonth() + 1}月${d.getDate()}日 ${hm} から受付を開始します。`;
    const wait = d.getTime() - now;
    // 店頭受取と配送の両方がある店は、先に「受け取り方」の選択を出し直す（renderProducts だけだと一覧が隠れたままになる）
    if (wait < 24 * 60 * 60 * 1000) saleStartTimer = setTimeout(() => { renderMode(); renderProducts(); }, wait + 1000);
  } else if (state.products.length) {
    none.textContent = "ご予約の受付は終了しました。";
  } else {
    none.textContent = "ただいま準備中です。";
  }
  wrap.appendChild(none);
}
/* ---------- プレビュー ----------
 * 優先順位（商品ごとに自動で切り替わる。店側のモード設定は不要）
 *   1. イラスト土台がある → 選択内容に応じてレイヤーを合成
 *   2. 商品写真がある     → 写真を表示
 *   3. どちらもない       → 絵文字
 */
// サイズ別素材は960px四方を共通の座標面として作る。
// 従来の15cm素材（800px）は中央へ置き、12cm・18cmの960px素材を
// 縮小せず描くことで、実物どおり 12cm＜15cm＜18cm の幅になる。
const LAYER_CANVAS = 960;
const LEGACY_LAYER_CANVAS = 800;
const LEGACY_LAYER_OFFSET = (LAYER_CANVAS - LEGACY_LAYER_CANVAS) / 2;
const imgCache = new Map();
const alphaBoundsCache = new Map();
const CALENDAR_FONT = "oyatsupokkefont";
const CALENDAR_BROWN = "#644A32";
const CALENDAR_15_LAYOUT = {
  headerY: 150,
  headerSize: 52,
  dateSize: 36,
  startX: 226,
  columnGap: 56,
  // フォント・文字サイズ・全体位置は変えず、見本に合わせて行間だけを詰める。
  rowYs: [221, 268, 318, 375, 432, 486],
};
const CALENDAR_OPTION_NAMES = new Set([
  "カレンダーケーキに変更",
  "わんこ・うさぎ付きカレンダーケーキに変更",
  "カレンダーケーキ（動物なし）",
  "カレンダーケーキ（動物付き）",
]);
const ANIMAL_TOPPING_NAMES = new Set([
  "わんこメレンゲ", "うさぎメレンゲ", "くまメレンゲ", "ねこクッキー",
]);
const PREVIEW_POSITION_NOTICE_NAMES = new Set([
  ...ANIMAL_TOPPING_NAMES, "ナンバークッキー大", "ナンバークッキー小",
]);
const BACK_ANIMAL_TOPPING_NAMES = new Set(["ねこクッキー", "うさぎメレンゲ"]);
const HERB_TOPPING_NAMES = new Set([
  "ハーブ、エディブルフラワー1周", "ハーブ、エディブルフラワートッピング",
]);
const MOCO_OPTION_NAMES = new Set([
  "全面・白", "全面・カラー", "フチのみ・白", "フチのみ・カラー",
]);
const MOCO_FULL_OPTION_NAMES = new Set(["全面・白", "全面・カラー"]);
const MOCO_EDGE_OPTION_NAMES = new Set(["フチのみ・白", "フチのみ・カラー"]);
// 素材はサイトの直下（/assets/）にある。cakebook.jp の予約ページは /<店舗ID>/ で開くので、
// ページの場所（location.href）基準だと /oyatsupokke/assets/… を探して404になる。
// <base href="/"> を反映する document.baseURI 基準にする（旧URLのgithub.ioはどちらでも同じ）。2026-09-30
const cakeLayerAsset = (name) => new URL(`assets/cake-layers/${name}`, document.baseURI).href;
const corrected18cmLayerAsset = (name) => cakeLayerAsset(`${name}?v=20260921-corrected`);
const sizeSpecificMocoLayerAsset = (size, name) => cakeLayerAsset(
  `${size}/${MOCO_FULL_OPTION_NAMES.has(name) ? "moco-full.png" : "moco-edge.png"}?v=20260921-size`
);
const sizeSpecificMocoEdgePipingAsset = (size) => {
  // チョコケーキの「フチのみ」は、境目の丸絞りもチョコクリームにする。
  if(state.sel.product?.name === "チョコレートケーキ" && ["12cm", "15cm", "18cm"].includes(size))
    return cakeLayerAsset(`chocolate/${size}/round-piping.png`);
  return cakeLayerAsset(["12cm", "18cm"].includes(size) ? `${size}/round-piping.png` : "round-piping.png");
};
// oyatsupokkeの12cmデコレーションは、15cmと同じ素材を縮小するのではなく、
// 実物の比率で描かれた専用素材へ差し替える。素材URLがStorage配信でも
// ファイル名で解決できるようにし、DB側の設定は15cm・18cmと共用する。
const OYATSU_DECORATION_LAYER_FILES_BY_SIZE = {
  "12cm": {
    "naked-decoration.png": "12cm/naked-decoration.png",
    "chocolate-drip.png": "12cm/chocolate-drip.png",
    "strawberry-drip.png": "12cm/strawberry-drip.png",
    "round-piping.png": "12cm/round-piping.png",
    "fruit-ring-muscat.png": "12cm/fruit-ring-muscat.png",
    "fruit-side-muscat.png": "12cm/fruit-side-muscat.png",
    "fruit-pile-muscat.png": "12cm/fruit-pile-muscat.png",
    "fruit-ring-fig.png": "12cm/fruit-ring-fig.png",
    "fruit-side-fig.png": "12cm/fruit-side-fig.png",
    "fruit-pile-fig.png": "12cm/fruit-pile-fig.png",
    "fruit-ring-kyoho.png": "12cm/fruit-ring-kyoho.png",
    "fruit-side-kyoho.png": "12cm/fruit-side-kyoho.png",
    "fruit-pile-kyoho.png": "12cm/fruit-pile-kyoho.png",
    "fruit-side-herb.png": "12cm/fruit-side-herb.png",
    "herb-ring.png": "12cm/herb-ring.png",
    "dog-cake.png": "12cm/dog-cake.png",
  },
  "18cm": {
    "naked-decoration.png": "18cm/naked-decoration.png",
    "chocolate-drip.png": "18cm/chocolate-drip.png",
    "strawberry-drip.png": "18cm/strawberry-drip.png",
    "round-piping.png": "18cm/round-piping.png",
    "fruit-ring-muscat.png": "18cm/fruit-ring-muscat.png",
    "fruit-side-muscat.png": "18cm/fruit-side-muscat.png",
    "fruit-pile-muscat.png": "18cm/fruit-pile-muscat.png",
    "fruit-ring-fig.png": "18cm/fruit-ring-fig.png",
    "fruit-side-fig.png": "18cm/fruit-side-fig.png",
    "fruit-pile-fig.png": "18cm/fruit-pile-fig.png",
    "fruit-ring-kyoho.png": "18cm/fruit-ring-kyoho.png",
    "fruit-side-kyoho.png": "18cm/fruit-side-kyoho.png",
    "fruit-pile-kyoho.png": "18cm/fruit-pile-kyoho.png",
    "fruit-side-herb.png": "18cm/fruit-side-herb.png",
    "herb-ring.png": "18cm/herb-ring.png",
    "dog-cake.png": "18cm/dog-cake.png",
  },
};
const OYATSU_CHOCOLATE_LAYER_FILES_BY_SIZE = {
  "12cm": {
    "naked-chocolate.png": "chocolate/12cm/naked-chocolate.png",
    "chocolate-drip.png": "12cm/chocolate-drip.png",
    "round-piping.png": "chocolate/12cm/round-piping.png",
    "herb-ring.png": "12cm/herb-ring.png",
  },
  "15cm": {
    "round-piping.png": "chocolate/15cm/round-piping.png",
  },
  "18cm": {
    "naked-chocolate.png": "chocolate/18cm/naked-chocolate.png",
    "chocolate-drip.png": "chocolate/18cm/chocolate-drip.png",
    "round-piping.png": "chocolate/18cm/round-piping.png",
    "herb-ring.png": "18cm/herb-ring.png",
  },
};
function layerFileName(url) {
  try { return decodeURIComponent(new URL(url, location.href).pathname.split('/').pop() || ""); }
  catch { return String(url || "").split('/').pop() || ""; }
}
function sizeSpecificLayerUrl(url, role = "option", optionName = "") {
  if (CONFIG.shop !== "pokke") return url;
  // カレンダー専用の小さい丸絞りを通常サイズの画像で上書きしない。
  if (url?.includes("/calendar/15cm/round-piping.png")) return url;
  const size=state.sel.variant?.size_label;
  if(!size)return url;
  if (["12cm", "15cm", "18cm"].includes(size) && MOCO_OPTION_NAMES.has(optionName))
    return sizeSpecificMocoLayerAsset(size, optionName);
  if(state.sel.product?.name === "チョコレートケーキ"){
    const files=OYATSU_CHOCOLATE_LAYER_FILES_BY_SIZE[size];
    if(!files)return url;
    if(role === "base" && ["12cm","18cm"].includes(size))
      return size === "18cm"
        ? corrected18cmLayerAsset("chocolate/18cm/chocolate-base.png")
        : cakeLayerAsset("chocolate/12cm/chocolate-base.png");
    const file=files[layerFileName(url)];
    return file
      ? (size === "18cm" && layerFileName(url) === "naked-chocolate.png"
          ? corrected18cmLayerAsset(file)
          : cakeLayerAsset(file))
      : url;
  }
  if (state.sel.product?.name !== "デコレーションケーキ"
      || !OYATSU_DECORATION_LAYER_FILES_BY_SIZE[size]) return url;
  if (role === "base") return size === "18cm"
    ? corrected18cmLayerAsset("18cm/decoration-base.png")
    : cakeLayerAsset(`${size}/decoration-base.png`);
  const file = OYATSU_DECORATION_LAYER_FILES_BY_SIZE[size][layerFileName(url)];
  return file
    ? (size === "18cm" && ["naked-decoration.png", "chocolate-drip.png", "strawberry-drip.png"].includes(layerFileName(url))
        ? corrected18cmLayerAsset(file)
        : cakeLayerAsset(file))
    : url;
}
// バスクの既存イラストは専用の合成を使う。タルトの果物は通常の選択肢レイヤーで登録する。
const OYATSU_PRODUCT_EXTRA_LAYERS = {
  "バスクチーズケーキ": [{ file: "basque-fruit-muscat.png", z: 35 }],
};
const OYATSU_FIG_DECORATION_LAYERS = {
  "フルーツ1周": "fruit-ring-fig.png",
  "フルーツサイド寄せ": "fruit-side-fig.png",
  "フルーツ盛り": "fruit-pile-fig.png",
};
const DEFAULT_PASTEL = { hue: 340, softness: 0 };
const DEFAULT_COLOR = "#D97A86";
const isColorQuestionType = (type) => type === "pastel_color" || type === "color";
/* 淡さスライダーの色域。0＝いちばん濃い／100＝いちばん淡い。
 * まりほ指示 2026-09-21：赤系 #F2E0E1 級をいちばん濃い上限にする。
 * 淡い側は彩度を落とさず、グレーではなく「色に白を足した」見え方にする。 */
const PASTEL_RANGE = { sDark: 41, sPale: 50, lDark: 91.4, lPale: 95 };
/* 質問の設定「濃い色まで選べる」（common_questions.pastel_deep・2026-12-01 まりほ）。
 * 淡さ 0〜30＝黒に近い色〜濃い色（L9→72%・S20→55%）、30〜100＝「案2」（L72→95%・S55→50%）。淡い端は同じ。
 * 選択肢を分けずにスライダー1本で黒まで届くように（まりほ「分かれるのは違う」）。サーバーの確かめ（fn_valid_pastel_answer）も同じ範囲。 */
const PASTEL_RANGE_DEEP = { sDark: 55, sPale: 50, lDark: 72, lPale: 95 };
const PASTEL_DEEP_BLACK = { split: 0.3, s: 20, l: 9 };
const pastelRange = (deep) => deep ? PASTEL_RANGE_DEEP : PASTEL_RANGE;
function pastelSL(softness, deep) {
  const t = Math.max(0, Math.min(100, Number(softness) || 0)) / 100;
  const { sDark, sPale, lDark, lPale } = pastelRange(deep);
  if (deep && t < PASTEL_DEEP_BLACK.split) {
    const u = t / PASTEL_DEEP_BLACK.split;
    return { s: PASTEL_DEEP_BLACK.s + (sDark - PASTEL_DEEP_BLACK.s) * u, l: PASTEL_DEEP_BLACK.l + (lDark - PASTEL_DEEP_BLACK.l) * u };
  }
  const u = deep ? (t - PASTEL_DEEP_BLACK.split) / (1 - PASTEL_DEEP_BLACK.split) : t;
  return { s: sDark + (sPale - sDark) * u, l: lDark + (lPale - lDark) * u };
}
function hslToHex(h, s, l) {
  s /= 100; l /= 100;
  const a = s * Math.min(l, 1 - l);
  const f = n => {
    const k = (n + h / 30) % 12;
    return l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1));
  };
  return "#" + [f(0), f(8), f(4)].map(x => Math.round(255*x).toString(16).padStart(2,"0")).join("").toUpperCase();
}
function pastelHex(hue, softness, deep = false) {
  // 淡くするほど明度と彩度を上げ、白っぽくても色味が残るようにする。
  const { s, l } = pastelSL(softness, deep);
  return hslToHex((Number(hue) || 0) % 360, s, l);
}
function hexToHsl(hex) {
  const m = /^#([0-9a-f]{6})$/i.exec(hex || ""); if (!m) return null;
  const [r,g,b]=[0,2,4].map(i=>parseInt(m[1].slice(i,i+2),16)/255),hi=Math.max(r,g,b),lo=Math.min(r,g,b),d=hi-lo;
  let h=0,s=0,l=(hi+lo)/2;
  if(d){s=d/(1-Math.abs(2*l-1));h=hi===r?((g-b)/d)%6:hi===g?(b-r)/d+2:(r-g)/d+4;h=Math.round(h*60);if(h<0)h+=360;}
  return {h,s:s*100,l:l*100};
}
function parsePastelAnswer(text, deep = false) {
  const m=/^(#[0-9A-F]{6})(／連動：同色)?(?:／補足：([^\n]{1,200}))?$/i.exec(String(text||""));
  // 答えがまだ無いときの初めの位置。濃い色まで選べる質問は、左端（黒に近い）ではなく中ほどから始める
  if(!m){const softness=deep?65:DEFAULT_PASTEL.softness;return {hue:DEFAULT_PASTEL.hue,softness,hex:pastelHex(DEFAULT_PASTEL.hue,softness,deep),note:""};}
  const hsl=hexToHsl(m[1])||{};
  const {lDark,lPale}=pastelRange(deep),l=hsl.l??lDark;
  // つまみの位置に戻す（濃い色まで選べる質問は、黒に近い側の3割を別の割合で数える）
  const t=deep&&l<lDark?PASTEL_DEEP_BLACK.split*(l-PASTEL_DEEP_BLACK.l)/(lDark-PASTEL_DEEP_BLACK.l)
    :deep?PASTEL_DEEP_BLACK.split+(1-PASTEL_DEEP_BLACK.split)*(l-lDark)/(lPale-lDark):(l-lDark)/(lPale-lDark);
  return {hue:Math.round(hsl.h??DEFAULT_PASTEL.hue),softness:Math.round(Math.max(0,Math.min(100,t*100))),hex:m[1].toUpperCase(),linked:!!m[2],note:m[3]||""};
}
function parseColorAnswer(text) {
  const m=/^(#[0-9A-F]{6})(／連動：同色)?(?:／補足：([^\n]{1,200}))?$/i.exec(String(text||""));
  return m ? {hex:m[1].toUpperCase(),linked:!!m[2],note:m[3]||""}
    : {hex:DEFAULT_COLOR,linked:false,note:""};
}
const pastelAnswerText = (hex,note,linked=false) => hex.toUpperCase() + (linked?'／連動：同色':'') + (note.trim()?`／補足：${note.trim().slice(0,200)}`:"");
function pastelLinkMatches(targetName, optionName) {
  if (!targetName || !optionName) return false;
  if (targetName === optionName) return true;
  // 「上の丸絞り」は、果物1周の白い絞りと「カラー」を選んだもこもこだけを含む。
  // 「全面・白」「フチのみ・白」は、ベースカラーを変えても白のままにする。
  return targetName === "丸絞り1周"
    && (["フルーツ1周", "フルーツ盛り"].includes(optionName) || optionName.endsWith("・カラー"));
}
function questionColorLinksTo(q, option) {
  if (q.pastel_link_option_id) {
    if (q.pastel_link_option_id === option.id) return true;
    return CONFIG.shop === "pokke" && q.pastel_link_option_name !== optName(option)
      && pastelLinkMatches(q.pastel_link_option_name, optName(option));
  }
  return CONFIG.shop === "pokke" ? pastelLinkMatches(q.pastel_link_option_name, optName(option))
    : !!q.pastel_link_option_name && q.pastel_link_option_name === optName(option);
}
function pastelHueName(hue) {
  const h=((Number(hue)||0)%360+360)%360;
  if(h<15||h>=345)return "赤系";
  if(h<40)return "コーラル系";
  if(h<70)return "黄色系";
  if(h<150)return "緑系";
  if(h<195)return "ミント系";
  if(h<250)return "水色・青系";
  if(h<295)return "紫系";
  return "ピンク系";
}
function loadImg(url) {
  url = safeImageUrl(url);
  if (!url) return Promise.resolve(null);
  // 公開済みの同名PNGは長くキャッシュされるため、描き直さず色だけ替えた版を読み直す。
  if (CONFIG.shop === "pokke" && layerFileName(url).endsWith("-kyoho.png")) {
    const freshUrl = new URL(url, location.href);
    freshUrl.searchParams.set("v", "20260930-color-only");
    url = freshUrl.href;
  }
  if (imgCache.has(url)) return imgCache.get(url);
  const p = new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null); // 読めない素材は飛ばす（プレビューは止めない）
    img.src = url;
  });
  imgCache.set(url, p);
  return p;
}

function layerDrawRect(img) {
  const w=img.naturalWidth||img.width,h=img.naturalHeight||img.height;
  if(w===LEGACY_LAYER_CANVAS&&h===LEGACY_LAYER_CANVAS)
    return {x:LEGACY_LAYER_OFFSET,y:LEGACY_LAYER_OFFSET,w,h};
  return {x:0,y:0,w:LAYER_CANVAS,h:LAYER_CANVAS};
}

function drawLayerImage(ctx,img) {
  // 小粒の絞りを、各サイズの既存の輪の位置・幅へ合わせて表示する。
  if (CONFIG.shop === "pokke" && state.sel.product?.name === "デコレーションケーキ"
      && ["12cm", "18cm"].includes(state.sel.variant?.size_label) && img.src.includes("/calendar/15cm/round-piping.png")) {
    const target = state.sel.variant.size_label === "12cm" ? [170,158,642,515] : [54,92,852,600];
    ctx.drawImage(img,110,107,734,569,...target);
    return;
  }
  const r=layerDrawRect(img);
  // 15cmのもこもこホイップ（全面・フチ）は、15cmの土台（800px版）より上面が4〜13px下に描かれていて、
  // 土台の白いフチが上にはみ出していた（2026-10-02 まりほ指摘）。12cmと同じ重なり方になるよう16px上げる
  if (CONFIG.shop === "pokke" && state.sel.variant?.size_label === "15cm" && /\/cake-layers\/15cm\/moco-(full|edge)\.png/.test(img.src)) {
    ctx.drawImage(img,r.x,r.y-16,r.w,r.h);
    return;
  }
  ctx.drawImage(img,r.x,r.y,r.w,r.h);
}

function imageAlphaBounds(img, key) {
  if (alphaBoundsCache.has(key)) return alphaBoundsCache.get(key);
  const c=document.createElement('canvas');c.width=img.naturalWidth||img.width;c.height=img.naturalHeight||img.height;
  const x=c.getContext('2d');x.drawImage(img,0,0);
  const d=x.getImageData(0,0,c.width,c.height).data;
  let left=c.width,top=c.height,right=-1,bottom=-1;
  for(let py=0;py<c.height;py++)for(let px=0;px<c.width;px++)if(d[(py*c.width+px)*4+3]>8){
    if(px<left)left=px;if(px>right)right=px;if(py<top)top=py;if(py>bottom)bottom=py;
  }
  const b=right<left?{x:0,y:0,w:c.width,h:c.height}:{x:left,y:top,w:right-left+1,h:bottom-top+1};
  alphaBoundsCache.set(key,b);return b;
}

const DOG_WHIP_NAMES = ["わんこホイップ絞り", "犬ケーキに変更"];
/* わんこホイップ＋ナンバークッキーの配置（2026-10-02 まりほ）。数字も犬も実物大のまま描く。
 * ・大1〜2枚だけ：犬を上面の左、数字を右に並べる（上の弧はメッセージ用に空ける）
 * ・それ以上（3枚以上・2人分・大＋小）：実物大では上面に入らないので、犬はいつもの位置のまま、
 *   数字はケーキ手前の側面に立てて付ける（直書きメッセージのときと同じ考え方）
 * 数字の画像は大・小とも同じ縮尺で描かれている（小は大の約0.53倍）ので、1つの倍率で描く。
 * 座標は960pxの合成キャンバス上。上面の範囲（実測）：12cm 上153〜下693・左165〜右821／
 * 15cm 104〜680・103〜854／18cm 114〜706・33〜934 */
const NUMBER_COOKIE_SCALE = 220 / 510;   // 大の数字（画像の高さ約510px）を、普段どおり高さ220pxで描く倍率
const DOG_NUMBER_PLAN = {
  // plate：クッキープレートは上面の上側（楕円の幅にプレートが収まる高さから下へ）。そのとき犬は真ん中のまま少し下げる（dogUnderPlate）
  "12cm": { dog: { cx: 342, cy: 470 }, top: { cx: 662, bottom: 580 }, side: { cx: 493, bottom: 840 }, plate: { cx: 493, top: 199 }, dogUnderPlate: { cx: 493, cy: 510 } },
  "15cm": { dog: { cx: 333, cy: 480 }, top: { cx: 690, bottom: 590 }, side: { cx: 478, bottom: 835 }, plate: { cx: 478, top: 141 }, dogUnderPlate: { cx: 478, cy: 459 } },
  "18cm": { dog: { cx: 280, cy: 495 }, top: { cx: 705, bottom: 605 }, side: { cx: 483, bottom: 865 }, plate: { cx: 483, top: 140 }, dogUnderPlate: { cx: 483, cy: 466 } },
};
function dogNumberPlan() {
  if (CONFIG.shop !== "pokke") return null;
  const plan = DOG_NUMBER_PLAN[state.sel.variant?.size_label];
  if (!plan) return null;
  const names = [...state.sel.options.keys()].map((id) => optName(findOption(id)?.o || {}));
  if (!DOG_WHIP_NAMES.some((n) => names.includes(n))) return null;
  const hasL = names.includes("ナンバークッキー大") && numberCookieHasPreviewDigits("ナンバークッキー大");
  const hasS = names.includes("ナンバークッキー小") && numberCookieHasPreviewDigits("ナンバークッキー小");
  const plate = names.includes("クッキープレート");
  if (!hasL && !hasS && !plate) return null;
  // 大1〜2枚（1人分）だけなら上面に並べる。それ以外は側面へ
  const largeOpt = [...state.sel.options.keys()].map((id) => findOption(id)?.o).find((o) => o && optName(o) === "ナンバークッキー大");
  const text = largeOpt ? normAnswer(state.sel.answers.get(previewQuestionForOption(largeOpt, "number")?.id)).text : "";
  const groups = numberCookieDigitGroups(text);
  // ナンバークッキー小だけのときは、犬がいても「いつもの場所」（上面の右）に置く（2026-10-20 まりほ「いつもここじゃない」）。
  // プレートなし＝犬を左へ寄せて右に数字、プレートあり＝犬はプレートの下・数字はふだんの小の位置（smallUsual）
  if (hasS && !hasL) return plate ? { ...plan, onTop: false, withPlate: true, smallUsual: true } : { ...plan, onTop: true, withPlate: false };
  // クッキープレートがあるときは、上面の上側をプレートが使うので、犬は真ん中のまま少し下げ・数字は側面へ
  const onTop = !plate && hasL && !hasS && groups.length === 1 && groups[0].length <= 2;
  return { ...plan, onTop, withPlate: plate };
}
// 犬の位置：数字を上面に並べるときは左へ、プレートがあるときは真ん中のまま少し下へ（大きさはそのまま）
function drawPlannedDog(ctx, img, key, plan) {
  const b = imageAlphaBounds(img, key);
  const at = plan.onTop ? plan.dog : plan.dogUnderPlate;
  // プレートと一緒のときは犬を少し小さく（0.85倍・2026-10-02 まりほ）。数字だけのときは元の大きさ
  const k = plan.onTop ? 1 : 0.85, w = b.w * k, h = b.h * k;
  ctx.drawImage(img, b.x, b.y, b.w, b.h, at.cx - w / 2, at.cy - h / 2, w, h);
}
// 数字を実物大で1列に並べる（上面の右、または手前の側面）。2人分の間は少し広く空ける。縮めない
function drawPlannedNumbers(ctx, entries, plan) {
  const spot = plan.onTop ? plan.top : plan.side;
  const ordered = [...entries.filter(({ layer }) => layer.numberCookie.size === "L"), ...entries.filter(({ layer }) => layer.numberCookie.size === "S")];
  const items = ordered.map(({ img, layer }) => {
    const b = imageAlphaBounds(img, layer.url);
    return { img, b, w: b.w * NUMBER_COOKIE_SCALE, h: b.h * NUMBER_COOKIE_SCALE, key: `${layer.numberCookie.size}${layer.numberCookie.group ?? 0}` };
  });
  const gaps = items.slice(1).map((it, i) => it.key === items[i].key ? 10 : 40);
  const raw = items.reduce((n, x) => n + x.w, 0) + gaps.reduce((n, g) => n + g, 0);
  // 実物大のまま描く（縮めない。実物のクッキーは小さくならない＝普段の並べ方と同じ）
  let x = spot.cx - raw / 2;
  items.forEach((it, i) => {
    ctx.drawImage(it.img, it.b.x, it.b.y, it.b.w, it.b.h, x, spot.bottom - it.h, it.w, it.h);
    x += it.w + (gaps[i] || 0);
  });
}
function numberCookieLayout(size, layouts, selectedNames) {
  if (size === 'L' && selectedNames.has('メッセージをケーキに直書き')) {
    // 直書きの上面を空け、実物どおりケーキ手前の側面へ付ける。
    return {height:270,maxWidth:440,centerX:400,bottom:780,gap:14};
  }
  if (size === 'L' && selectedNames.has('フルーツサイド寄せ')) {
    return {height:250,maxWidth:350,centerX:265,bottom:330,gap:14};
  }
  return layouts[size];
}

function numberCookieScale(rawWidth, count, layoutMaxWidth) {
  // 実物のクッキーはケーキサイズや桁数で小さくならない。
  // 4枚以上は縮小せず、描画時に複数段へ分ける。
  return 1;
}

function numberCookieStartX(centerX, totalWidth) {
  return Math.max(20, Math.min(centerX - totalWidth / 2, LAYER_CANVAS - 20 - totalWidth));
}

function numberCookieCenterX(layout, count) {
  // 右側に置く「小」も、3枚以上では列全体がはみ出して見えるためケーキ中央へ寄せる。
  return (count >= 3 ? 400 : layout.centerX) + LEGACY_LAYER_OFFSET;
}

function numberCookieDigitGroups(value) {
  const normalized=normalizeNumberCookieText(value).trim();
  // 2人分は空白で区切る。以前案内していた中点も既存入力との互換性のため受け付ける。
  // ハイフン等は区切り扱いにせず、数字4枚の1グループとして描画する。
  const groups=normalized
    .split(/(?:\s+|[・･]+)/)
    .map(part=>part.match(/[0-9]/g)||[])
    .filter(group=>group.length);
  return groups.length?groups:[[]];
}

function numberCookieRows(items) {
  const grouped=new Map();
  for(const item of items){
    const group=item.group??0;
    if(!grouped.has(group))grouped.set(group,[]);
    grouped.get(group).push(item);
  }
  return [...grouped.values()];
}

function numberCookieGroupPlacement(product, rowIndex, rowCount, height, layout, totalCount) {
  // 丸いデコレーションで2人分に区切った場合は、動物の左右のすき間へ1組ずつ置く。
  if(rowCount===2 && !["フルーツタルト","バスクチーズケーキ"].includes(product)){
    return {
      centerX:[235,600][rowIndex]+LEGACY_LAYER_OFFSET,
      bottom:300+height/2+LEGACY_LAYER_OFFSET,
    };
  }
  const baseBottom=layout.bottom+LEGACY_LAYER_OFFSET,rowStep=height*.82;
  return {
    centerX:numberCookieCenterX(layout,totalCount),
    bottom:baseBottom+(rowIndex-(rowCount-1)/2)*rowStep,
  };
}

function normalizeNumberCookieText(value) {
  return String(value || "").replace(/[０-９]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0));
}

function numberCookieDigits(value) {
  return normalizeNumberCookieText(value).match(/[0-9]/g) || [];
}

// Explicit question IDs survive renaming and reordering. Legacy data is matched only when unambiguous.
function previewQuestionForOption(option, kind) {
  if (!option) return null;
  const qs = state.questions.filter(q => qLive(q) && qOptionId(q) === option.id);
  if (option.preview_question_id) return qs.find(q => q.id === option.preview_question_id) || null;
  const suitable = qs.filter(q => kind === "calendar" ? q.input_type === "date"
    : ["text", "textarea"].includes(q.input_type));
  const pattern = kind === "number" ? /数字|ナンバー/ : kind === "message" ? /メッセージ|直書き/ : /日|カレンダー/;
  const named = suitable.filter(q => pattern.test(q.label || ""));
  return named.length === 1 ? named[0] : suitable.length === 1 ? suitable[0] : null;
}

function numberCookieHasPreviewDigits(optionName) {
  for(const id of state.sel.options.keys()){
    const option=findOption(id)?.o;
    if(!option||optName(option)!==optionName||optionIsDetached(optionName))continue;
    const q=previewQuestionForOption(option,"number");
    const qty=Math.max(1,state.sel.options.get(id)?.qty||1);
    return numberCookieDigits(normAnswer(state.sel.answers.get(q?.id)).text).slice(0,qty).length>0;
  }
  return false;
}

function numberCookieLayouts(product, animalCount) {
  if(product==='フルーツタルト')return {
    L:{height:250,maxWidth:420,centerX:400,bottom:375,gap:14},
    // 動物と一緒のときは、見本どおり手前中央の側面へ置く。
    S:animalCount
      ? {height:150,maxWidth:220,centerX:340,bottom:650,gap:7}
      : {height:165,maxWidth:240,centerX:575,bottom:600,gap:7},
  };
  if(product==='バスクチーズケーキ')return {
    L:{height:250,maxWidth:390,centerX:280,bottom:380,gap:14},
    S:animalCount
      ? {height:145,maxWidth:215,centerX:400,bottom:485,gap:7}
      : {height:140,maxWidth:220,centerX:635,bottom:390,gap:7},
  };
  return {L:{height:220,maxWidth:560,centerX:400,bottom:420,gap:14},S:{height:170,maxWidth:245,centerX:635,bottom:370,gap:8}};
}

// 透過余白を除いた数字だけを、組み合わせごとの定位置へ横並びにする。
function drawNumberCookieLayers(ctx, entries) {
  if(!entries.length)return;
  const dogPlan=dogNumberPlan();
  if(dogPlan&&!dogPlan.smallUsual){drawPlannedNumbers(ctx,entries,dogPlan);return;}
  const product=state.sel.product?.name;
  const selectedNames=new Set([...state.sel.options.keys()].map(id=>findOption(id)?.o).filter(Boolean).map(optName));
  const animalCount=selectedAnimalToppingCount();
  const layouts=numberCookieLayouts(product,animalCount);
  for(const size of ['L','S']){
    const selected=entries.filter(({layer})=>layer.numberCookie.size===size);
    if(!selected.length)continue;
    const layout=numberCookieLayout(size,layouts,selectedNames),height=layout.height;
    const items=selected.map(({img,layer})=>{
      const b=imageAlphaBounds(img,layer.url),h=height;
      return {img,b,h,w:h*b.w/b.h,group:layer.numberCookie.group??0};
    });
    const gap=layout.gap,rows=numberCookieRows(items);
    // 大は中央。小は参考写真どおり右側へ。4枚以上は原寸のまま2段にする。
    rows.forEach((row,rowIndex)=>{
      const raw=row.reduce((n,x)=>n+x.w,0)+gap*(row.length-1);
      const scale=numberCookieScale(raw,items.length,layout.maxWidth);
      const total=raw*scale;
      const {centerX,bottom}=numberCookieGroupPlacement(product,rowIndex,rows.length,height,layout,items.length);
      let x=numberCookieStartX(centerX,total);
      for(const item of row){
        const w=item.w*scale,h=item.h*scale;
        ctx.drawImage(item.img,item.b.x,item.b.y,item.b.w,item.b.h,x,bottom-h,w,h);
        x+=w+gap*scale;
      }
    });
  }
}

// まりほ作成の実物配置見本（2026-09-18）に合わせた定位置。
// 選択順に関係なく、中央はメッセージプレート用に空ける。
const ANIMAL_TOPPING_LAYOUTS = {
  round: {
    "ねこクッキー":   { cx: 235, cy: 185, h: 230 },
    "うさぎメレンゲ": { cx: 600, cy: 165, h: 205 },
    "くまメレンゲ":   { cx: 215, cy: 420, h: 205 },
    "わんこメレンゲ": { cx: 595, cy: 440, h: 190 },
  },
  tart: {
    "ねこクッキー":   { cx: 245, cy: 375, h: 210 },
    "うさぎメレンゲ": { cx: 550, cy: 510, h: 200 },
    "くまメレンゲ":   { cx: 165, cy: 510, h: 210 },
    "わんこメレンゲ": { cx: 635, cy: 375, h: 195 },
  },
  basque: {
    "ねこクッキー":   { cx: 285, cy: 200, h: 210 },
    "うさぎメレンゲ": { cx: 565, cy: 390, h: 170 },
    "くまメレンゲ":   { cx: 185, cy: 405, h: 185 },
    "わんこメレンゲ": { cx: 585, cy: 205, h: 180 },
  },
};

function currentAnimalToppingLayout() {
  if(state.sel.product?.name==='フルーツタルト')return ANIMAL_TOPPING_LAYOUTS.tart;
  if(state.sel.product?.name==='バスクチーズケーキ')return ANIMAL_TOPPING_LAYOUTS.basque;
  return ANIMAL_TOPPING_LAYOUTS.round;
}

function selectedAnimalToppingNames() {
  if (!state.sel.product) return [];
  // ナンバー大との組み合わせでは、選んだ順に左枠→右枠へ入れる。
  return [...state.sel.options.keys()]
    .map(id=>optName(findOption(id)?.o||{}))
    .filter(name=>ANIMAL_TOPPING_NAMES.has(name)&&!optionIsDetached(name));
}

function dynamicLargeNumberSelected() {
  return ['フルーツタルト','バスクチーズケーキ'].includes(state.sel.product?.name)
    && numberCookieHasPreviewDigits('ナンバークッキー大');
}

function animalToppingIsBack(name, productName, copy = 0) {
  if(copy){
    const position=animalToppingPlacement(name,copy);
    const slot=Object.entries(currentAnimalToppingLayout()).find(([,value])=>value===position);
    if(slot)name=slot[0];
  }
  // 丸ケーキと、タルト・バスクでは奥側に置く動物が異なる。
  // タルトのねこは手前左に置くため、プレートより前へ重ねる。
  if (productName === "フルーツタルト") return name === "わんこメレンゲ";
  if (productName === "バスクチーズケーキ")
    return name === "ねこクッキー" || name === "わんこメレンゲ";
  return BACK_ANIMAL_TOPPING_NAMES.has(name);
}

function selectedAnimalQuantity(name) {
  return [...state.sel.options].reduce((n,[id,v])=>n+(optName(findOption(id)?.o||{})===name ? Number(v.qty||1):0),0);
}
function animalToppingPlacement(name, copy = 0) {
  if(selectedCalendarOption()){
    const index=selectedAnimalToppingNames().slice(0,selectedAnimalToppingNames().indexOf(name)).reduce((n,x)=>n+selectedAnimalQuantity(x),0)+copy;
    // カレンダーの文字面を空け、選んだ順に左側面→右側面へ配置する。
    return [{cx:250,cy:665,h:205},{cx:520,cy:675,h:205}][index] || null;
  }
  if(dynamicLargeNumberSelected()){
    const index=selectedAnimalToppingNames().slice(0,selectedAnimalToppingNames().indexOf(name)).reduce((n,x)=>n+selectedAnimalQuantity(x),0)+copy;
    const slots=state.sel.product?.name==='バスクチーズケーキ'
      ? [{cx:585,cy:205,h:180},{cx:250,cy:395,h:175}]
      : [{cx:165,cy:405,h:205},{cx:635,cy:405,h:195}];
    return slots[index] || null;
  }
  const layout=currentAnimalToppingLayout();
  if(!copy)return layout[name];
  const names=selectedAnimalToppingNames();
  const unused=Object.keys(layout).filter(x=>!names.includes(x));
  const offset=names.slice(0,names.indexOf(name)).reduce((n,x)=>n+Math.max(0,selectedAnimalQuantity(x)-1),0)+copy-1;
  return layout[unused[offset]] || {cx:120+offset*140,cy:550,h:140};
}

function drawAnimalToppingLayers(ctx, entries) {
  if (!entries.length) return;
  entries.forEach(({img,layer}) => {
    const b = imageAlphaBounds(img, layer.url);
    const layout = animalToppingPlacement(layer.animalTopping,layer.animalCopy || 0);
    if (!layout) return;
    const {cx,cy,h} = layout;
    const w = h * b.w / b.h;
    ctx.drawImage(img, b.x, b.y, b.w, b.h, cx+LEGACY_LAYER_OFFSET-w/2, cy+LEGACY_LAYER_OFFSET-h/2, w, h);
  });
}

function messagePlateLayout(img, url, mode) {
  const b=imageAlphaBounds(img,url),product=state.sel.product?.name;
  // サイド寄せでは、まりほ作成の配置見本どおり左側へ大きく置く。
  // ナンバー大と一緒のときは、数字の下（上面の手前の真ん中）に実寸大で置く（2026-10-22 まりほ「普段は真ん中・実寸大で」。
  // 以前は左端・半分の大きさで、文字が読めなかった）。
  if(!mode){const o=layerDrawRect(img).x;return {b,cx:b.x+b.w/2+o,cy:b.y+b.h/2+o,w:b.w,h:b.h};}
  // わんこホイップと一緒：上面の上側（犬の上・まりほ判断）。犬は少し下げる（drawPlannedDog）
  if(mode==='dog'){
    // プレートは形・大きさが決まっていないので、犬と一緒のときは少し小さく（0.75倍・2026-10-02 まりほ）。文字も合わせて縮む
    const spot=(DOG_NUMBER_PLAN[state.sel.variant?.size_label]||DOG_NUMBER_PLAN["15cm"]).plate;
    const w=b.w*.75,h=b.h*.75;
    return {b,cx:spot.cx,cy:spot.top+h/2+10,w,h};
  }
  const layout=mode==='fruit-side-number-large'?{cx:410,cy:430,w:410}
    :mode==='fruit-side'?{cx:265,cy:275,w:410}
    :product==='フルーツタルト'&&mode==='number-large'?{cx:400,cy:545,w:370}
    :product==='フルーツタルト'?{cx:150,cy:440,w:180}
    :product==='バスクチーズケーキ'&&mode==='number-large'?{cx:570,cy:370,w:370}
    :product==='バスクチーズケーキ'?{cx:150,cy:360,w:180}
    // ナンバー大：数字の下・上面の手前の真ん中に、ナンバーなしのときと同じ大きさ（実寸大）で
    :mode==='number-large'?{cx:395,cy:520,w:b.w}
    :{cx:155,cy:350,w:215};
  const {cx,cy,w}=layout,h=w*b.h/b.w;
  return {b,cx:cx+LEGACY_LAYER_OFFSET,cy:cy+LEGACY_LAYER_OFFSET,w,h};
}

function drawShiftedMessagePlate(ctx, img, url, mode) {
  const {b,cx,cy,w,h}=messagePlateLayout(img,url,mode);
  ctx.drawImage(img,b.x,b.y,b.w,b.h,cx-w/2,cy-h/2,w,h);
}

function wrapMessageParagraph(ctx, text, maxWidth) {
  const clean=String(text||"").replace(/[\t ]+/g," ").trim();
  if(!clean)return [""];
  const words=clean.split(" "),units=words.length>1?words:[...clean],joiner=words.length>1?" ":"";
  const lines=[];let line="";
  for(const unit of units){
    const next=line?line+joiner+unit:unit;
    if(line&&ctx.measureText(next).width>maxWidth){lines.push(line);line=unit;}else line=next;
  }
  if(line)lines.push(line);
  return lines;
}

function messageLines(ctx, text, maxWidth, maxLines) {
  const lines=[];
  for(const paragraph of String(text||"").split(/\r?\n/)){
    for(const line of wrapMessageParagraph(ctx,paragraph,maxWidth)){
      if(lines.length>=maxLines)return lines;
      lines.push(line);
    }
  }
  return lines.slice(0,maxLines);
}

function drawMessagePlateText(ctx,img,url,mode,text){
  if(!String(text||"").trim())return;
  const {cx,cy,w,h}=messagePlateLayout(img,url,mode);
  const maxWidth=w*.72,maxHeight=h*.52,maxLines=3;
  let size=Math.max(18,Math.min(38,h*.23)),lines=[];
  ctx.save();
  ctx.fillStyle="#49352F";ctx.textAlign="center";ctx.textBaseline="middle";
  for(;size>=16;size-=2){
    ctx.font=`${size}px ${CALENDAR_FONT}, sans-serif`;
    lines=messageLines(ctx,text,maxWidth,maxLines);
    const lineHeight=size*1.18;
    if(lines.length*lineHeight<=maxHeight&&lines.every(line=>ctx.measureText(line).width<=maxWidth))break;
  }
  const lineHeight=size*1.18,firstY=cy-(lines.length-1)*lineHeight/2;
  lines.forEach((line,i)=>ctx.fillText(line,cx,firstY+i*lineHeight,maxWidth));
  ctx.restore();
}

function selectedCalendarOption() {
  if (CONFIG.shop !== "pokke") return null;
  for (const g of sortedGroups(state.sel.product)) {
    const option = g.options.find((o) => state.sel.options.has(o.id) && CALENDAR_OPTION_NAMES.has(optName(o)));
    if (option) return option;
  }
  return null;
}

function parseIsoDate(text) {
  const value = String(text || "").trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!m) return null;
  const year = Number(m[1]), month = Number(m[2]), day = Number(m[3]);
  const date = new Date(year, month - 1, day);
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) return null;
  return { year, month, day };
}

// 新しい日付選択は YYYY-MM-DD。以前の「8/18」「8月18日」も予約変更時のために読み続ける。
function parseCalendarDate(text) {
  const value = String(text || "").trim()
    .replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0))
    .replace(/／/g, "/");
  const iso = parseIsoDate(value);
  if (iso) return iso;
  const pickup = /^(\d{4})-(\d{2})-(\d{2})$/.exec(state.sel.date || "");
  let month, day;
  let m = /^(\d{1,2})\s*(?:\/|月)\s*(\d{1,2})(?:\s*日)?$/.exec(value);
  if (m) {
    month = Number(m[1]); day = Number(m[2]);
  } else if ((m = /^(\d{1,2})(?:\s*日)?$/.exec(value)) && pickup) {
    month = Number(pickup[2]); day = Number(m[1]);
  } else return null;
  const year = pickup ? Number(pickup[1]) : new Date().getFullYear();
  const date = new Date(year, month - 1, day);
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) return null;
  return { year, month, day };
}

function currentCalendarLayer() {
  const option = selectedCalendarOption();
  if (!option) return null;
  const question = previewQuestionForOption(option, "calendar");
  const date = parseCalendarDate(normAnswer(state.sel.answers.get(question?.id)).text);
  return date ? { ...date, optionId: option.id, questionId: question?.id } : null;
}

let oyatsupokkeFontPromise;
function loadOyatsupokkeFont() {
  if (!document.fonts?.load) return Promise.resolve();
  oyatsupokkeFontPromise ||= document.fonts.load(`32px ${CALENDAR_FONT}`).catch(() => []);
  return oyatsupokkeFontPromise;
}

function currentDirectMessageLayer() {
  const p = state.sel.product;
  if (!p) return null;
  for (const g of sortedGroups(p)) {
    const option = g.options.find((o) => state.sel.options.has(o.id) && optName(o) === "メッセージをケーキに直書き");
    if (!option) continue;
    const question = previewQuestionForOption(option, "message");
    const text = String(normAnswer(state.sel.answers.get(question?.id)).text || "").trim();
    return text ? { text, optionId: option.id, questionId: question?.id } : null;
  }
  return null;
}

function currentOptionMessage(option) {
  const question=previewQuestionForOption(option,"message");
  if(question)return String(normAnswer(state.sel.answers.get(question.id)).text||"").trim();
  return String(state.sel.options.get(option.id)?.text||"").trim();
}

function wrapDirectMessage(ctx, text, maxWidth, maxLines) {
  return messageLines(ctx,text,maxWidth,maxLines);
}

function directMessageLayout(selectedNames, calendarCake, calendarRows) {
  const fruitSide=selectedNames.has("フルーツサイド寄せ");
  const dogCake=selectedNames.has("わんこホイップ絞り")||selectedNames.has("犬ケーキに変更");
  // 12cmの6段の月は、下の輪にかからないようメッセージを少しカレンダーへ寄せる（2026-10-02）
  if(calendarCake)return { cx:400, cy:calendarRows>5?(state.sel.variant?.size_label==="12cm"?530:550):505, maxWidth:430, size:46, lineHeight:56 };
  // 12cmは上面が小さいので、果物の左の空きに収まる幅に（2026-10-20 まりほ「文字がずれる」＝ケーキの外へはみ出していた）
  if(fruitSide&&state.sel.variant?.size_label==="12cm")return { cx:245, cy:300, maxWidth:250, size:56, lineHeight:64, maxHeight:300 };
  if(fruitSide)return { cx:235, cy:295, maxWidth:320, size:64, lineHeight:74, maxHeight:340 };   // 行間は詰める（2026-10-20 まりほ「行間が広い」）
  // 犬の顔に重ねず、見本で示された上側の弧の間へ置く。
  if(dogCake)return { cx:400, cy:210, maxWidth:430, size:48, lineHeight:60 };
  return { cx:400, cy:315, maxWidth:430, size:48, lineHeight:78 };
}

function drawDirectMessageLayer(ctx, message) {
  const detachedNames=detachedToppingNames();
  const selectedNames = new Set([...state.sel.options.keys()].map((id) => findOption(id)?.o).filter(Boolean).map(optName)
    .filter(name=>name!==DETACHED_TOPPING_OPTION&&!detachedNames.has(name)));
  const calendarCake = [...selectedNames].some(name=>CALENDAR_OPTION_NAMES.has(name));
  const calendar = calendarCake ? currentCalendarLayer() : null;
  const calendarRows = calendar
    ? Math.ceil((new Date(calendar.year, calendar.month - 1, 1).getDay() + new Date(calendar.year, calendar.month, 0).getDate()) / 7)
    : 0;
  const fruitSide = selectedNames.has("フルーツサイド寄せ");
  const layout = directMessageLayout(selectedNames,calendarCake,calendarRows);
  ctx.save();
  ctx.fillStyle = calendarCake ? CALENDAR_BROWN : "#49352F";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  // 入力された文は全部描く（以前は2行で切れて、3行目以降や日付が消えていた）。入らないときは文字を小さくして収める
  const text = String(message.text || "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean).join("\n");
  const maxLines = calendarCake ? 2 : 4;
  const maxHeight = layout.maxHeight || layout.lineHeight * 2.4;
  let size = layout.size, lines = [], lineHeight = layout.lineHeight;
  for (; size >= 26; size -= 2) {
    ctx.font = `${size}px ${CALENDAR_FONT}, sans-serif`;
    lines = wrapDirectMessage(ctx, text, layout.maxWidth, maxLines);
    // 片側寄せの英語2語は、参考見本どおり上下2段にする。
    if (fruitSide && lines.length === 1 && text.split(/\s+/).length === 2) lines = text.split(/\s+/);
    lineHeight = layout.lineHeight * size / layout.size;
    if (lines.length * lineHeight <= maxHeight && lines.every((l) => ctx.measureText(l).width <= layout.maxWidth)) break;
  }
  const firstY = layout.cy - (lines.length - 1) * lineHeight / 2;
  lines.forEach((line, i) => ctx.fillText(line, layout.cx, firstY + i * lineHeight, layout.maxWidth));
  ctx.restore();
}

/* 記入欄の答えを「選択中のケーキ」の絵の上に文字で出す（どの店でも・質問ごとの設定 common_questions.preview_text・2026-11-12）
 * 描き方は管理画面の見本と共用の preview-text.js。ここでは「どの質問の答えを・何色・どの字体で」を決める */
const LEGACY_MESSAGE_OPTIONS = new Set(["メッセージをケーキに直書き", "クッキープレート"]);
function pickedChoice(q) {
  if (!q) return null;
  const picked = normAnswer(state.sel.answers.get(q.id)).choiceIds;
  return qChoices(q).find((c) => picked.includes(c.id)) || null;
}

function currentPreviewTexts() {
  if (!window.PreviewText) return [];
  const asked = askedQuestions(), out = [];
  for (const q of asked) {
    const cfg = q.preview_text;
    if (!cfg || typeof cfg !== "object" || !["text", "textarea"].includes(q.input_type)) continue;
    // oyatsupokke の直書き・クッキープレートは専用の描き方があるので二重に描かない
    if (CONFIG.shop === "pokke" && LEGACY_MESSAGE_OPTIONS.has(optName(findOption(qOptionId(q))?.o || {}))) continue;
    const text = String(normAnswer(state.sel.answers.get(q.id)).text || "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean).join("\n");
    if (!text) continue;
    // 色見本の質問の答えの色・字体を聞く質問の答えの字体（答えが無ければ店の決めた色・字体）
    const hex = pickedChoice(cfg.color_question_id && asked.find((x) => x.id === cfg.color_question_id))?.color_hex;
    const fontChoice = pickedChoice(cfg.font_question_id && asked.find((x) => x.id === cfg.font_question_id));
    const fontKey = fontChoice && cfg.font_map && typeof cfg.font_map === "object" ? cfg.font_map[fontChoice.id] : null;
    out.push(PreviewText.item(cfg, text, /^#[0-9A-Fa-f]{6}$/.test(hex || "") ? hex : cfg.color, fontKey || cfg.font));
  }
  return out;
}

function drawHeartOutline(ctx, cx, cy, width, height) {
  ctx.save();
  ctx.beginPath();
  ctx.moveTo(cx, cy + height * .43);
  ctx.bezierCurveTo(cx - width * .08, cy + height * .34, cx - width * .48, cy + height * .08, cx - width * .48, cy - height * .16);
  ctx.bezierCurveTo(cx - width * .48, cy - height * .50, cx - width * .10, cy - height * .55, cx, cy - height * .25);
  ctx.bezierCurveTo(cx + width * .10, cy - height * .55, cx + width * .48, cy - height * .50, cx + width * .48, cy - height * .16);
  ctx.bezierCurveTo(cx + width * .48, cy + height * .08, cx + width * .08, cy + height * .34, cx, cy + height * .43);
  ctx.closePath();
  ctx.strokeStyle = "#EFA8B7";
  ctx.lineWidth = 9;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.stroke();
  ctx.restore();
}

// 参考写真の手絞りに合わせ、曜日見出しなしの7列カレンダーをケーキ上面に描く。
function drawCalendarLayer(ctx, cal) {
  const monthNames = ["January","February","March","April","May","June","July","August","September","October","November","December"];
  ctx.save();
  ctx.fillStyle = CALENDAR_BROWN;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.font = `${CALENDAR_15_LAYOUT.headerSize}px ${CALENDAR_FONT}, sans-serif`;
  ctx.fillText(`${monthNames[cal.month - 1]} ${cal.year}`, 400, CALENDAR_15_LAYOUT.headerY, 440);

  const firstDay = new Date(cal.year, cal.month - 1, 1).getDay();
  const days = new Date(cal.year, cal.month, 0).getDate();
  ctx.font = `${CALENDAR_15_LAYOUT.dateSize}px ${CALENDAR_FONT}, sans-serif`;
  for (let day = 1; day <= days; day++) {
    const index = firstDay + day - 1;
    const col = index % 7, row = Math.floor(index / 7);
    const x = CALENDAR_15_LAYOUT.startX + col * CALENDAR_15_LAYOUT.columnGap;
    const y = CALENDAR_15_LAYOUT.rowYs[row];
    if (day === cal.day) drawHeartOutline(ctx, x, y + 1, 54, 48);
    ctx.fillStyle = CALENDAR_BROWN;
    ctx.fillText(String(day), x, y);
  }
  ctx.restore();
}

function calendarLayerTransform(size) {
  // 12cmは文字組みを縮め、土台イラストの上面中央に合わせて右へ寄せる。
  // 下にメッセージを入れても輪の内側に収まるよう .93 → .80 に縮めた（2026-10-02 まりほ指摘）
  if (size === "12cm") return { scale: .80, offsetX: LEGACY_LAYER_OFFSET + 16, offsetY: LEGACY_LAYER_OFFSET + 10 };
  return { scale: 1, offsetX: LEGACY_LAYER_OFFSET, offsetY: LEGACY_LAYER_OFFSET };
}

function applyCalendarTransform(ctx) {
  const t = calendarLayerTransform(state.sel.variant?.size_label);
  ctx.translate(t.offsetX, t.offsetY);
  if (t.scale !== 1) {
    // 横中心は変えず、カレンダーが載る上面中央を基準に縮小する。
    ctx.translate(400, 300);
    ctx.scale(t.scale, t.scale);
    ctx.translate(-400, -300);
  }
}
function drawSizedCalendarLayer(ctx, cal) {
  ctx.save();
  applyCalendarTransform(ctx);
  drawCalendarLayer(ctx, cal);
  ctx.restore();
}

// 今の選択内容から、重ねる素材を下から順に並べる
/* サイズ別のイラスト（店が商品設定で登録・2026-09-30）。選んだサイズ用があればそのURL、無ければ null。
 * 登録があるときは、oyatsupokke用の直書きの差し替え（sizeSpecificLayerUrl）より優先する */
function ownSizedLayer(item, key = "size_layer_urls") {
  const size = state.sel.variant?.size_label;
  const map = item?.[key];
  const url = size && map && typeof map === "object" ? map[size] : null;
  return typeof url === "string" && url ? url : null;
}
/* 組み合わせ別のイラスト（2026-09-30）。この選択肢と一緒に選ばれている選択肢の絵があればそのURL。
 * 先頭から見て最初に当たったものを使い、その組み合わせにサイズ別があればそれを優先する */
function comboLayer(o) {
  const rules = Array.isArray(o?.combo_layers) ? o.combo_layers : [];
  const size = state.sel.variant?.size_label;
  for (const rule of rules) {
    if (!rule?.when || !state.sel.options.has(rule.when)) continue;
    const sized = size && rule.sizes && typeof rule.sizes === "object" ? rule.sizes[size] : null;
    const url = (typeof sized === "string" && sized) || (typeof rule.url === "string" && rule.url) || null;
    if (url) return url;
  }
  return null;
}
function currentLayers() {
  const p = state.sel.product;
  if (!p) return null;
  const baseUrl = ownSizedLayer(p) || (p.layer_url ? sizeSpecificLayerUrl(p.layer_url, "base") : null);
  if (!baseUrl) return null;
  const ownPreview = CONFIG.shop === "pokke";
  const layers = [{ url: baseUrl, z: 0 }];
  if (CONFIG.shop === "pokke") {
    const chosenFruit = new Set([...state.sel.options.keys()].map((id) => optName(findOption(id)?.o || {})));
    for (const x of OYATSU_PRODUCT_EXTRA_LAYERS[p.name] || []) {
      let file = p.name === "バスクチーズケーキ" && chosenFruit.has("フルーツミックス")
        ? "basque-fruit-mix.png"
        : p.name === "バスクチーズケーキ" && chosenFruit.has("いちじく")
        ? "basque-fruit-fig.png"
        : chosenFruit.has("ナガノパープル") ? x.file.replace("-muscat.png", "-kyoho.png") : x.file;
      layers.push({ url: cakeLayerAsset(file), z: x.z });
    }
  }
  const detachedNames=detachedToppingNames();
  const selectedNames = new Set((ownPreview ? [...state.sel.options.keys()] : []).map((id) => findOption(id)?.o).filter(Boolean).map(optName)
    .filter(name=>name!==DETACHED_TOPPING_OPTION&&!detachedNames.has(name)));
  // フルーツミックスの原画は果物のみ。1周と盛りは元の白い絞りをサイズ別に残す。
  const mixSize = state.sel.variant?.size_label;
  if (ownPreview && p.name === "デコレーションケーキ" && ["12cm", "15cm", "18cm"].includes(mixSize)
      && selectedNames.has("フルーツミックス")
      && (selectedNames.has("フルーツ1周") || selectedNames.has("フルーツ盛り"))
      && !selectedNames.has("丸絞り1周"))
    layers.push({ url: cakeLayerAsset(mixSize === "15cm" ? "round-piping.png" : `${mixSize}/round-piping.png`), z: 38 });
  // 片側寄せは既存の絞り付きレイヤーを下に残し、原画のミックスを重ねる。
  if (ownPreview && p.name === "デコレーションケーキ" && ["12cm", "15cm", "18cm"].includes(mixSize)
      && selectedNames.has("フルーツミックス") && selectedNames.has("フルーツサイド寄せ"))
    layers.push({ url: cakeLayerAsset(mixSize === "15cm" ? "fruit-side-muscat.png" : `${mixSize}/fruit-side-muscat.png`), z: 38 });
  const largeNumberVisible=numberCookieHasPreviewDigits("ナンバークッキー大");
  // わんこホイップ＋ナンバークッキーは、以前は専用イラスト（顔＋前足）に差し替えていたが、
  // 実物どおりのプレビューが難しいため、いつもの犬のまま数字を犬の下へ並べる（numberCookieLayout・2026-10-02 まりほ）
  const calendarCake = [...selectedNames].some(name=>CALENDAR_OPTION_NAMES.has(name));
  for (const g of sortedGroups(p)) {
    const selectedInGroup = g.options.filter((o) => state.sel.options.has(o.id));
    if (selectedInGroup.length) {
      for (const o of selectedInGroup) {
        const name=optName(o);
        // 個別に別添えを選んだものだけ、注文内容には残してケーキ上から外す。
        if(name===DETACHED_TOPPING_OPTION||detachedNames.has(name))continue;
        // 専用の盛り絵ができるまでは、いちじくの上にマスカットを重ねない。
        if(ownPreview && p.name==="バスクチーズケーキ" && selectedNames.has("いちじく")
          && name==="フルーツ盛り" && !comboLayer(o))continue;
        // サイド寄せの果物には1周ハーブではなく、同じ片側へ寄せた専用レイヤーを使う。
        const rawLayerUrl=CONFIG.shop==="pokke" && p.name==="デコレーションケーキ"
          && selectedNames.has("いちじく") && OYATSU_FIG_DECORATION_LAYERS[name]
          ? cakeLayerAsset(OYATSU_FIG_DECORATION_LAYERS[name])
          :CONFIG.shop==="pokke" && calendarCake && p.name==="デコレーションケーキ"
          && ["12cm","15cm","18cm"].includes(state.sel.variant?.size_label) && name==="丸絞り1周"
          ? cakeLayerAsset("calendar/15cm/round-piping.png")
          :CONFIG.shop==="pokke" && ["フルーツタルト","バスクチーズケーキ"].includes(p.name) && name==="クッキープレート"
            ? cakeLayerAsset(p.name==="フルーツタルト"?"tart-message-plate.png":"basque-message-plate.png")
          :CONFIG.shop==="pokke" && selectedNames.has("フルーツサイド寄せ") && HERB_TOPPING_NAMES.has(name)
            ? cakeLayerAsset("fruit-side-herb.png") : o.layer_url;
        // サイズ別の登録は「選択肢そのものの絵」のときだけ使う。ほかの選択で絵が替わる場合
        // （サイド寄せのハーブ・いちじく・カレンダーの丸絞り・タルト等のプレート）はそちらを優先する
        // 店が登録した組み合わせの絵がいちばん優先（例：いちじく×フルーツ1周）
        const layerUrl=comboLayer(o)||(rawLayerUrl===o.layer_url&&ownSizedLayer(o))||sizeSpecificLayerUrl(rawLayerUrl,name==="ベースカラー変更"?"base":"option",name);
        if (layerUrl) {
          // カレンダーケーキのクッキープレートは別添え。注文には残し、ケーキ上には描かない。
          if(calendarCake && name==="クッキープレート")continue;
          if(layerUrl.includes('{digit}')){
            const q=previewQuestionForOption(o,"number");
            const rawNumber=normAnswer(state.sel.answers.get(q?.id)).text;
            const groupedDigits=numberCookieDigitGroups(rawNumber);
            const digits=groupedDigits.flatMap((groupDigits,group)=>groupDigits.map(digit=>({digit,group})));
            const qty=Math.max(1,state.sel.options.get(o.id)?.qty||1);
            for(const {digit,group} of digits.slice(0,qty))layers.push({
              url:layerUrl.replace('{digit}',digit),z:o.layer_z??80,
              numberCookie:{size:name.includes('小')?'S':'L',group}
            });
            continue;
          }
          const q=state.questions.find(q=>qLive(q)&&qOptionId(q)===o.id&&isColorQuestionType(q.input_type));
          const linkedQ=state.questions.find(q=>qLive(q)&&isColorQuestionType(q.input_type)
            &&questionColorLinksTo(q,o)&&state.sel.options.has(qOptionId(q))
            &&parsePastelAnswer(normAnswer(state.sel.answers.get(q.id)).text).linked);
          // 色見本から選ぶ質問は、選んだ色でこの選択肢のイラストを染める（カラーチャートと同じ）
          const paletteQ=!q&&!linkedQ?state.questions.find(x=>qLive(x)&&qOptionId(x)===o.id&&x.input_type==="palette"):null;
          const paletteHex=paletteQ?qChoices(paletteQ).find(c=>normAnswer(state.sel.answers.get(paletteQ.id)).choiceIds.includes(c.id))?.color_hex:null;
          const tint=q ? parsePastelAnswer(normAnswer(state.sel.answers.get(q.id)).text).hex
            :linkedQ ? parsePastelAnswer(normAnswer(state.sel.answers.get(linkedQ.id)).text).hex
            :/^#[0-9A-Fa-f]{6}$/.test(paletteHex||"") ? paletteHex.toUpperCase() : null;
          const animalName=ownPreview&&ANIMAL_TOPPING_NAMES.has(name)?name:null;
          const messagePlatePlacement=ownPreview&&name==="クッキープレート"
            // わんこホイップがいるときは、上面の上側（犬の上）に置く（2026-10-02 まりほ判断）
            ? DOG_WHIP_NAMES.some((n)=>selectedNames.has(n))?"dog"
            : largeNumberVisible&&selectedNames.has("フルーツサイド寄せ")?"fruit-side-number-large"
              :largeNumberVisible?"number-large"
              :selectedNames.has("フルーツサイド寄せ")?"fruit-side":null
            :null;
          const messagePlateText=ownPreview&&name==="クッキープレート"?currentOptionMessage(o):null;
          const dynamicLargeAnimal=animalName && ["フルーツタルト","バスクチーズケーキ"].includes(p.name) && selectedNames.has("ナンバークッキー大");
          for(let animalCopy=0;animalCopy<(animalName ? state.sel.options.get(o.id).qty : 1);animalCopy++) layers.push({
            animalCopy,
            url: layerUrl, z: animalName
              ? (o.layer_z == null || Number(o.layer_z) === 75
                ? (dynamicLargeAnimal || !animalToppingIsBack(animalName,p.name,animalCopy) ? 90 : 64)
                : Number(o.layer_z ?? 75))
              : (o.layer_z ?? 50), tint,
            creamOnlyTint: !!linkedQ && ["フルーツ1周", "フルーツ盛り"].includes(name),
            dogWhip: DOG_WHIP_NAMES.includes(name),
            animalTopping: animalName,
            dynamicLargeAnimal,
            messagePlatePlacement,
            messagePlateText,
          });
          // 「ふちのみ」は、実物どおりホイップとの境目に丸絞りが必ず付く。
          // 注文オプションや料金は増やさず、プレビュー上だけ自動で重ねる。
          if (ownPreview && MOCO_EDGE_OPTION_NAMES.has(name) && !selectedNames.has("丸絞り1周")) {
            layers.push({
              url: calendarCake && p.name==="デコレーションケーキ" && ["12cm","15cm","18cm"].includes(state.sel.variant?.size_label)
                ? cakeLayerAsset("calendar/15cm/round-piping.png")
                : sizeSpecificMocoEdgePipingAsset(state.sel.variant?.size_label),
              z: 38,
              // 「フチのみ・カラー」はもこもこのフチだけを着色し、境目の丸絞りは白のまま。
              tint: null,
              autoMocoEdgePiping: true,
            });
          }
        }
      }
    } else if (g.default_layer_url || ownSizedLayer(g, "default_size_layer_urls")) {
      // 何も選ばれていないグループの既定イラスト（例: 仕上げ未選択時のノーマルデコ）
      layers.push({ url: ownSizedLayer(g, "default_size_layer_urls") || sizeSpecificLayerUrl(g.default_layer_url), z: g.default_layer_z ?? 50 });
    }
  }
  const calendar = currentCalendarLayer();
  for (const q of askedQuestions()) {
    const ids = normAnswer(state.sel.answers.get(q.id)).choiceIds;
    for (const c of qChoices(q)) {
      const choiceLayer = ownSizedLayer(c) || c.layer_url;
      if (ids.includes(c.id) && choiceAvailableOnPickup(c) && choiceLayer) {
        layers.push({ url: choiceLayer, z: c.layer_z ?? 50 });
      }
    }
  }
  if (calendar) layers.push({ z: 60, calendarCake: calendar });
  const directMessage = ownPreview ? currentDirectMessageLayer() : null;
  if (directMessage) layers.push({ z: 66, directMessage });
  for (const previewText of currentPreviewTexts()) layers.push({ z: 66, previewText });
  return layers.sort((a, b) => a.z - b.z);
}

let previewToken = 0;
async function updatePreview() {
  const box = $("preview-canvas");
  const p = state.sel.product;
  const layers = currentLayers();
  // 写真を出す商品は、商品一覧のカードと同じ横長4:3の枠にする（イラストは正方形のまま・2026-09-30）
  box.classList.toggle("is-photo", !layers && !!p?.photo_url);
  // 店の注意書きは、商品ごとに出さないこともできる（2026-11-18 まりほ要望：クリスマスケーキの写真に
  // 通常ケーキ向けの「フルーツの大きさ…」が出ていた）。拡大の画面も同じ文を写すので、文ごと空にする
  const pnote = p?.hide_preview_note ? "" : (state.tenant.preview_note || "").trim();
  $("preview-note").textContent = pnote;
  $("preview-note").classList.toggle("hidden", !pnote);

  if (layers) {
    const token = ++previewToken;
    let canvas = box.querySelector("canvas");
    if (!canvas) {
      box.innerHTML = "";
      canvas = document.createElement("canvas");
      canvas.width = LAYER_CANVAS;
      canvas.height = LAYER_CANVAS;
      box.appendChild(canvas);
    }
    const imgs = await Promise.all(layers.map((l) => loadImg(l.url)));
    if (layers.some((l) => l.calendarCake || l.directMessage || l.messagePlateText)) await loadOyatsupokkeFont();
    if (layers.some((l) => l.previewText)) await PreviewText.load(layers.filter((l) => l.previewText).map((l) => l.previewText));
    if (token !== previewToken) return; // 描画中に選択が変わったら破棄
    const ctx = canvas.getContext("2d");
    ctx.clearRect(0, 0, LAYER_CANVAS, LAYER_CANVAS);
    const numberEntries=[],dogPawEntries=[],frontAnimalEntries=[];
    const dogPlan=dogNumberPlan();
    const numberZ = layers.find(layer => layer.numberCookie)?.z;
    for (let i=0;i<imgs.length;i++) {
      if(layers[i].calendarCake){drawSizedCalendarLayer(ctx,layers[i].calendarCake);continue;}
      // カレンダーケーキの下のメッセージは、カレンダーと同じ縮小・位置合わせで描く（12cmで下にはみ出していた・2026-10-02）
      if(layers[i].previewText){PreviewText.draw(ctx,layers[i].previewText);continue;}
      if(layers[i].directMessage){ctx.save();if(layers.some(l=>l.calendarCake))applyCalendarTransform(ctx);else ctx.translate(LEGACY_LAYER_OFFSET,LEGACY_LAYER_OFFSET);drawDirectMessageLayer(ctx,layers[i].directMessage);ctx.restore();continue;}
      const img=imgs[i]; if(!img)continue;
      // わんこホイップ＋ナンバークッキー（大1〜2枚）：犬は上面の左へずらす（数字は drawNumberCookieLayers で右へ）
      if(layers[i].dogWhip&&(dogPlan?.onTop||dogPlan?.withPlate)){drawPlannedDog(ctx,img,layers[i].url,dogPlan);continue;}
      if(layers[i].messagePlatePlacement){drawShiftedMessagePlate(ctx,img,layers[i].url,layers[i].messagePlatePlacement);drawMessagePlateText(ctx,img,layers[i].url,layers[i].messagePlatePlacement,layers[i].messagePlateText);continue;}
      if(layers[i].dogPaw){dogPawEntries.push(img);continue;}
      if(layers[i].numberCookie){numberEntries.push({img,layer:layers[i]});continue;}
      // z=64の奥2匹 → z=65のプレート → z=70の手前2匹、の順にその場で描く。
      if(layers[i].animalTopping){
        if (numberZ !== undefined ? layers[i].z < numberZ
          : animalToppingIsBack(layers[i].animalTopping,state.sel.product?.name,layers[i].animalCopy || 0))
          drawAnimalToppingLayers(ctx,[{img,layer:layers[i]}]);
        else frontAnimalEntries.push({img,layer:layers[i]});
        continue;
      }
      if(layers[i].tint){
        const mask=document.createElement('canvas');mask.width=mask.height=LAYER_CANVAS;
        const mx=mask.getContext('2d');drawLayerImage(mx,img);
        // 元画像のRGBを明暗情報として使う。白は選択色そのまま、薄い影や刷毛跡は
        // 同系色の少し濃い色になり、透明度と輪郭も元画像のまま残る。
        const rgb=[1,3,5].map(n=>parseInt(layers[i].tint.slice(n,n+2),16));
        const pixels=mx.getImageData(0,0,LAYER_CANVAS,LAYER_CANVAS);
        for(let p=0;p<pixels.data.length;p+=4){
          if(!pixels.data[p+3])continue;
          const r=pixels.data[p],g=pixels.data[p+1],b=pixels.data[p+2];
          // 果物1周は果物の色を残し、白い絞りだけを土台色に連動させる。
          if(layers[i].creamOnlyTint && (Math.max(r,g,b)-Math.min(r,g,b)>22 || Math.min(r,g,b)<185))continue;
          pixels.data[p]=Math.round(rgb[0]*r/255);
          pixels.data[p+1]=Math.round(rgb[1]*g/255);
          pixels.data[p+2]=Math.round(rgb[2]*b/255);
        }
        mx.putImageData(pixels,0,0);
        ctx.drawImage(mask,0,0);
      } else drawLayerImage(ctx,img);
      if(layers[i].messagePlateText)drawMessagePlateText(ctx,img,layers[i].url,null,layers[i].messagePlateText);
    }
    drawNumberCookieLayers(ctx,numberEntries);
    // 正面から、くま・わんこ → 数字 → ねこ・うさぎの奥行きに見えるよう、
    // 手前側の動物は数字を描いた後に重ねる。
    drawAnimalToppingLayers(ctx,frontAnimalEntries);
    for(const img of dogPawEntries)drawLayerImage(ctx,img);
    return;
  }

  if (p?.photo_url) {
    box.innerHTML = `<img src="${esc(safeImageUrl(p.photo_url))}" alt="${esc(p.name)}">`;
  } else {
    box.innerHTML = `<span class="preview-placeholder">${p ? (EMOJI[p.name] || "🎂") : "🎂"}</span>`;
  }
}

function selectProduct(p) {
  if (!p.product_variants.some(validVariant)) { toast("この商品はただいま準備中です"); return; }
  state.sel.product = p;
  // 下書きから戻った時も、選んだ商品の受け取り方をボタンに反映する（CodeRabbit #31）
  if (needsModeChoice() && state.mode !== productFulfillment(p)) { state.mode = productFulfillment(p); renderMode(); }
  track("product_selected");
  state.sel.variant = null;
  state.sel.options.clear();
  state.sel.date = null;
  state.sel.slot = null;
  initFulfill(p);
  renderProducts();
  updatePreview();
  renderSizes();
  $("sec-size").classList.remove("hidden");
  ["sec-groups", "sec-date", "sec-questions", "sec-customer"].forEach((s) => $(s).classList.add("hidden"));
  renderPreSale();
  if (!THEME_PREVIEW) $("sec-size").scrollIntoView({ behavior: "smooth", block: "center" });
  updatePriceBar();
}

/* ---------- 2. サイズ ---------- */
function renderSizes() {
  const wrap = $("size-pills");
  wrap.innerHTML = "";
  const vs = [...state.sel.product.product_variants]
    .filter(validVariant)
    .sort((a, b) => a.display_order - b.display_order);
  for (const v of vs) {
    const el = document.createElement("button");
    el.type = "button";
    el.className = "pill" + (state.sel.variant?.id === v.id ? " selected" : "");
    el.textContent = `${v.size_label}　${yen(basePrice(v))}`;
    el.onclick = () => selectVariant(v);
    wrap.appendChild(el);
  }
}
function selectVariant(v) {
  state.sel.variant = v;
  track("size_selected");
  ensureRequiredFallbacks();
  renderSizes();
  renderGroups();
  // 受取日 → ケーキの内容の順（2026-10-02 まりほ決定）。内容は受取日を選んでから出す
  $("sec-groups").classList.add("hidden");
  // 受取日はサイズ確定後に（サイズ別上限があるため）
  state.sel.date = null;
  state.sel.slot = null;
  state.sel.deliveryDate = null;
  $("dtime-area")?.classList.add("hidden");
  renderFulfill();
  // 受付開始前に見せている商品は、受取日・お客様情報を出さずにケーキの内容だけ出す（2026-11-17）
  if (preSale(state.sel.product)) {
    ["sec-date", "sec-questions", "sec-customer"].forEach((s) => $(s).classList.add("hidden"));
    $("slot-area").classList.add("hidden");
    renderPreSale();
    renderQuestions();
    updatePriceBar();
    updatePreview();
    return;
  }
  openDateStep();
  $("sec-questions").classList.add("hidden");
  renderPreSale();
  updatePriceBar();
  // サイズごとの専用土台・装飾へ、その場でプレビューを切り替える。
  updatePreview();
}
/* 受取日の手順を開く（サイズを選んだとき・開いたまま受付開始を迎えたとき） */
function openDateStep() {
  // 受取できる期間が先にある商品（クリスマスなど）は、その最初の月から開く。
  // 今月から開くと、12月受取の商品なのに真っ白な今月のカレンダーが出てしまう
  const sp = state.sel.product;
  const pStartKey = sp.pickup_mode === "dates" ? [...(sp.pickup_dates || [])].sort()[0] : sp.pickup_start_date;
  const pStart = pStartKey ? new Date(pStartKey + "T00:00:00") : null;
  const bounds = BookingWindow.bounds(windowTenant());
  const today = new Date(bounds.today + "T00:00:00");
  const end = new Date(bounds.end + "T00:00:00");
  const calBase = pStart && pStart > today ? (STAFF_MODE || pStart <= end ? pStart : end) : today;
  state.calMonth = new Date(calBase.getFullYear(), calBase.getMonth(), 1);
  $("sec-date").classList.remove("hidden");
  $("slot-area").classList.add("hidden");
  $("sec-customer").classList.remove("hidden");
  loadCalendar();
  renderQuestions();
}

function resetDesign() {
  if (!state.sel.product || !state.sel.variant) return;
  if (!confirm("選んだ装飾・色・メッセージをすべて初期状態に戻しますか？\nケーキの種類とサイズはそのままです。")) return;
  const productOptionIds=new Set(state.sel.product.option_groups.flatMap(g=>g.options.map(o=>o.id)));
  state.sel.options.clear();
  // 色・数字・メッセージ・写真など、商品内の選択肢に付いた回答だけ消す。
  // 店全体の質問やお客様情報、受取日時はそのまま残す。
  for(const q of state.questions)if(productOptionIds.has(qOptionId(q)))state.sel.answers.delete(q.id);
  const preferredDefaults=["通常デザイン","つけない","上面のフルーツなし"];
  for(const g of sortedGroups(state.sel.product)){
    if(!g.is_required||g.selection_type!=="single")continue;
    const available=sortedOpts(g).filter(o=>optionAvailableOnPickup(o));
    const fallback=preferredDefaults.map(name=>available.find(o=>optName(o)===name)).find(Boolean)
      ||available.find(o=>!conflictsWithSelected(o.id));
    if(fallback&&!conflictsWithSelected(fallback.id).length)state.sel.options.set(fallback.id,{qty:1,text:""});
  }
  ensureRequiredFallbacks();
  renderGroups();
  renderQuestions();
  $("sec-questions").classList.add("hidden");
  updatePriceBar();
  updatePreview();
  saveState();
  track("design_reset");
  toast("デザインを初期状態に戻しました");
}

$("btn-reset-design").onclick=resetDesign;

/* ---------- 3. 選択グループ（排他＝理由つき無効表示） ---------- */
function buildDetachedToppingPicker(g, detachedId) {
  const wrap=document.createElement("div");
  wrap.className="detached-picker";
  const candidates=sortedOpts(g).filter(o=>o.id!==detachedId&&state.sel.options.has(o.id));
  const title=document.createElement("p");
  title.className="detached-picker-title";
  title.textContent="別添えにするものを選んでください";
  wrap.appendChild(title);
  if(!candidates.length){
    const empty=document.createElement("p");
    empty.className="detached-picker-empty";
    empty.textContent="先にメレンゲまたはクッキーを選んでください。";
    wrap.appendChild(empty);
    return wrap;
  }
  const detached=detachedToppingNames();
  for(const option of candidates){
    const name=optName(option),label=document.createElement("label"),input=document.createElement("input");
    label.className="detached-picker-choice";
    input.type="checkbox";
    input.checked=detached.has(name);
    label.append(input,document.createTextNode(name));
    input.onchange=()=>{
      const next=detachedToppingNames();
      if(input.checked)next.add(name);else next.delete(name);
      const previous=detachedToppingNames();
      setDetachedToppingNames(next);
      const capacityError=toppingCapacityError();
      if(capacityError){setDetachedToppingNames(previous);toast(capacityError);}
      renderGroups();
      updatePriceBar();
      updatePreview();
    };
    wrap.appendChild(label);
  }
  return wrap;
}

function linkedPastelQuestionForTarget(option) {
  return state.questions.find((q) => qLive(q) && isColorQuestionType(q.input_type)
    && (q.pastel_link_option_id ? q.pastel_link_option_id === option.id : q.pastel_link_option_name === optName(option))
    && state.sel.options.has(qOptionId(q)));
}

function buildOptionPastelLink(option) {
  const optionName=optName(option);
  const q=linkedPastelQuestionForTarget(option);
  if(!q)return null;
  const saved=parsePastelAnswer(normAnswer(state.sel.answers.get(q.id)).text);
  const label=document.createElement("label");
  label.className="pastel-link option-pastel-link";
  label.innerHTML=`<input type="checkbox" ${saved.linked?"checked":""}>${esc(q.pastel_link_label||`${optionName}も同じ色にする`)}`;
  label.onclick=(e)=>e.stopPropagation();
  label.querySelector("input").onchange=(e)=>{
    const current=parsePastelAnswer(normAnswer(state.sel.answers.get(q.id)).text);
    state.sel.answers.set(q.id,{text:pastelAnswerText(current.hex,current.note,e.target.checked),choiceIds:[]});
    updatePreview();
    saveState();
  };
  return label;
}

function openOptionSamplePhoto(url, optionName) {
  const src=safeImageUrl(url);
  if(!src)return;
  let dialog=document.getElementById('option-sample-dialog');
  if(!dialog){
    dialog=document.createElement('dialog');
    dialog.id='option-sample-dialog';
    dialog.className='option-sample-dialog';
    dialog.innerHTML='<button type="button" class="option-sample-close" aria-label="閉じる">×</button><p class="option-sample-title"></p><img alt="">';
    dialog.querySelector('.option-sample-close').onclick=()=>dialog.close();
    dialog.onclick=(event)=>{if(event.target===dialog)dialog.close();};
    document.body.appendChild(dialog);
  }
  dialog.querySelector('.option-sample-title').textContent=optionName ? `${optionName}の見本` : '見本';
  const image=dialog.querySelector('img');
  image.src=src;
  image.alt=optionName ? `${optionName}の見本写真` : '見本写真';
  if(typeof dialog.showModal==='function')dialog.showModal();
  else window.open(src,'_blank','noopener,noreferrer');
}

// 選択肢がすべて「期間外は表示しない」で隠れているグループ、選べる選択肢が1つも無い（全部停止した）グループは、見出しごと出さない。
// サーバーの fn_group_visible も選べる選択肢が無いグループを必須にしない
function groupAllHidden(g) {
  const live = (g.options || []).filter((o) => o.is_available && !(o.shared_list_item_id && !o.shared_list_items));
  return live.length === 0 || live.every((o) => hiddenOutsidePeriod(o, optionPickupPeriod(o)) && !state.sel.options.has(o.id));
}
function renderGroups() {
  pruneHiddenQuestions();
  const wrap = $("group-list");
  wrap.innerHTML = "";
  // 商品の注意書き（あれば先頭に表示）
  if (state.sel.product.note) {
    const pn = document.createElement("p");
    pn.className = "group-note product-note" + (state.sel.product.note_accent ? " note-accent" : "");
    pn.textContent = state.sel.product.note;
    wrap.appendChild(pn);
  }
  if (productCancelNotice()) {
    const pn = document.createElement("p");
    pn.className = "group-note product-note note-accent";
    pn.textContent = `この商品のキャンセルは、${productCancelNotice()}です。`;
    wrap.appendChild(pn);
  }
  for (const g of sortedGroups(state.sel.product)) {
    if (groupAllHidden(g)) continue;
    const box = document.createElement("div");
    box.className = "group";
    box.dataset.questionKey = `group:${g.id}`;
    box.innerHTML = `<h3>${esc(g.name)}${g.is_required ? '<span class="req">必須</span>' : ""}</h3><div class="group-guide">` +
      (g.description ? `<p class="group-desc">${esc(g.description)}</p>` : "") + meringueCapacityGuide(g) +
      (g.selection_type !== "single" && g.max_select != null ? `<p class="group-desc">${g.max_select}種類まで選べます</p>` : "") +
      (CONFIG.shop === "pokke" && g.name === "メレンゲ・クッキートッピング" && g.options.some((o) =>
        state.sel.options.has(o.id) && PREVIEW_POSITION_NOTICE_NAMES.has(optName(o)))
        ? '<p class="group-preview-note">※実際の配置はプレビュー通りではなく、全体のバランスを見て調整いたします。</p>' : "") +
      (g.note ? `<p class="group-note${g.note_accent ? " note-accent" : ""}">${esc(g.note)}</p>` : "") +
      (safeImageUrl(g.sample_image_url) ? `<p class="group-sample-caption">見本（タップで拡大）</p>${sampleImageHtml(g.sample_image_url)}` : "") +
      `</div><p class="group-choice-label">${g.selection_type === "single" ? "下から1つお選びください" : "下からお選びください（複数選択可）"}</p>`;
    wireSampleImage(box);
    for (const o of sortedOpts(g)) {
      if (!o.is_available) continue;
      // 共有リスト由来なのに項目が取れない=停止中（RLSで非表示）→ 出さない
      if (o.shared_list_item_id && !o.shared_list_items) continue;
      if (hiddenOutsidePeriod(o, optionPickupPeriod(o)) && !state.sel.options.has(o.id)) continue;
      const conflictIds = conflictsWithSelected(o.id);
      // 上にある大分類はいつでも変更できる。選ぶと、矛盾する後段の選択を toggleOption が外す。
      // 後段側は無効表示にし、「なぜ選べないか」が分かるようにする。
      const blockingIds = conflictIds.filter((id) => {
        const f = findOption(id);
        return f && sortedGroups(state.sel.product).findIndex(x => x.id === f.g.id) <= sortedGroups(state.sel.product).findIndex(x => x.id === g.id);
      });
      const capacityConflict = toppingCapacityConflict(o);
      const row = document.createElement("label");
      // 選んだ受取日に選べないものも灰色で残す（消すと、その飾りを選びたい人が日付を変えられない・2026-10-02 まりほ）
      row.className = "opt" + ((blockingIds.length || capacityConflict || !optionAvailableOnPickup(o)) && !state.sel.options.has(o.id) ? " opt-disabled" : "");
      const type = g.selection_type === "single" ? "radio" : "checkbox";
      const selected = state.sel.options.has(o.id);
      const sel = selected ? state.sel.options.get(o.id) : null;
      const maxQty = optionMaxQuantity(o);
      const quantityUnit = optionQuantityUnit(o);
      const price = o.requires_review ? `${optionPrice(o) ? '+'+yen(optionPrice(o))+'・' : ''}別途見積もり` : optionPrice(o) ? `+${yen(optionPrice(o))}` : "無料";
      // 枚数はステッパー（−/＋）で。数字入力欄だけだと枚数と気づけない（まりほ指摘 2026-08-24）
      const qtyUi = maxQty > 1 && selected
        ? `<span class="qty-stepper" role="group" aria-label="個数">
             <button type="button" class="qty-btn qty-minus" aria-label="減らす">−</button>
             <span class="qty-count">${esc(sel.qty)}<small>${quantityUnit}</small></span>
             <button type="button" class="qty-btn qty-plus" aria-label="増やす">＋</button>
           </span>`
        : "";
      const period = optionPickupPeriod(o);
      const hasPeriod = !!(period.pickup_from || period.pickup_until);
      const blockedReason = optionBlockedOnDate(o, state.sel.date) ? state.dateBlocked.get(o.id) : null;
      const conflictNote = blockedReason === "deadline"
        ? `受取日の${o.order_deadline_days}日前が締切のため、${mdText(state.sel.date)}の受取には間に合いません`
        : optionStopped(o, state.sel.date) || blockedReason === "stop"
        ? `${mdText(state.sel.date)}の受取ではご用意できません`
        : !optionAvailableOnPickup(o)
        ? hasPeriod && optionAvailableOnPickup(o, null)   // 停止中ではなく、期間だけが合わない
          ? `${periodText(period)}です。選んだ受取日（${mdText(state.sel.date)}）では選べません`
          : "この受取日は提供期間外です。受取日または選択肢を変更してください"
        : !selected && capacityConflict
        ? capacityConflict
        : blockingIds.length && !selected
          ? `「${blockingIds.map((id) => optName(findOption(id).o)).join("」「")}」とは組み合わせできません`
          : "";
      row.innerHTML = `
        <input type="${type}" name="g-${esc(g.id)}" ${selected ? "checked" : ""} ${conflictNote ? "disabled" : ""}>
        <span class="opt-name">${esc(optName(o))}${hasPeriod && !conflictNote ? `<span class="opt-desc">${esc(periodText(period))}</span>` : ""}${o.order_deadline_days != null && blockedReason !== "deadline" ? `<span class="opt-desc">受取日の${esc(o.order_deadline_days)}日前締切</span>` : ""}${o.self_cancel_days != null ? `<span class="opt-desc">受取日の${esc(o.self_cancel_days)}日前を過ぎるとキャンセル・内容変更はできません</span>` : ""}${optDesc(o) ? `<span class="opt-desc">${esc(optDesc(o))}</span>` : ""}${optNote(o) ? `<span class="opt-note${o.note_accent ? " note-accent" : ""}">${esc(optNote(o))}</span>` : ""}${conflictNote ? `<span class="opt-conflict">${esc(conflictNote)}</span>` : ""}</span>
        ${safeImageUrl(o.photo_url) ? '<button type="button" class="opt-sample-button">見本を見る</button>' : ""}
        ${qtyUi}
        <span class="opt-price">${price}</span>`;
      const input = row.querySelector("input");
      input.onclick = (e) => { e.stopPropagation(); toggleOption(g, o, input); };
      const sampleButton=row.querySelector('.opt-sample-button');
      if(sampleButton)sampleButton.onclick=(e)=>{
        e.preventDefault();e.stopPropagation();
        openOptionSamplePhoto(o.photo_url,optName(o));
      };
      const stepper = row.querySelector(".qty-stepper");
      if (stepper) {
        stepper.onclick = (e) => e.stopPropagation();
        const step = (delta) => {
          const cur = state.sel.options.get(o.id).qty;
          const v = Math.max(1, Math.min(maxQty, cur + delta));
          const error=delta>0 ? toppingQuantityConflict(o,v) : "";
          if(error){toast(error);return;}
          state.sel.options.get(o.id).qty = v;
          renderGroups();updatePriceBar();updatePreview();saveState();
        };
        stepper.querySelector(".qty-minus").onclick = (e) => { e.preventDefault();e.stopPropagation(); step(-1); };
        stepper.querySelector(".qty-plus").onclick = (e) => { e.preventDefault();e.stopPropagation(); step(1); };
        stepper.querySelector(".qty-minus").disabled = sel.qty <= 1;
        stepper.querySelector(".qty-plus").disabled = sel.qty >= maxQty || !!toppingQuantityConflict(o,sel.qty+1);
      }
      box.appendChild(row);
      const optionPastelLink=buildOptionPastelLink(o);
      if(optionPastelLink)box.appendChild(optionPastelLink);
      if(selected && optName(o)===DETACHED_TOPPING_OPTION){
        box.appendChild(buildDetachedToppingPicker(g,o.id));
      }
      // 選択肢の質問: この選択肢を選んだ人にだけ、選択肢のすぐ下に出す
      const optionQs = selected ? state.questions.filter((x) => qLive(x) && qOptionId(x) === o.id && QuestionFlow.conditionMatches(x, state.sel.options, state.sel.answers)) : [];
      if (optionQs.length) {
        const wrapQ = document.createElement("div");
        wrapQ.className = "opt-question";
        wrapQ.onclick = (e) => e.stopPropagation();  // 選択肢の行の開閉に巻き込まれないように
        for (const q of optionQs) wrapQ.appendChild(buildQuestionField(q));
        box.appendChild(wrapQ);
      } else if (selected && o.text_prompt) {
        // 移行前の店（options.text_prompt がまだ残っている）は従来どおりの記入欄を出す
        const tf = document.createElement("div");
        tf.className = "opt-textfield";
        tf.innerHTML = `<input type="text" placeholder="${esc(o.text_prompt)}" value="${esc(sel.text || "")}">`;
        const ti = tf.querySelector("input");
        ti.oninput = () => { state.sel.options.get(o.id).text = ti.value; };
        box.appendChild(tf);
      }
    }
    wrap.appendChild(box);
  }
  renderQuestions();
}
function toggleOption(g, o, input) {
  if (!optionAvailableOnPickup(o)) { input.checked = false; return; }
  if (!state.sel.options.has(o.id) && g.selection_type !== "single" && g.max_select != null
      && g.options.filter(x => state.sel.options.has(x.id)).length >= g.max_select) {
    input.checked = false;
    toast(`「${g.name}」は${g.max_select}種類まで選べます`);
    return;
  }
  if (!state.sel.options.has(o.id)) {
    const capacityConflict = toppingCapacityConflict(o);
    if (capacityConflict) { input.checked = false; toast(capacityConflict); return; }
  }
  if (g.selection_type === "single") {
    const wasSelected = state.sel.options.has(o.id);
    // 同グループの他選択を外す
    for (const other of g.options) state.sel.options.delete(other.id);
    if (!wasSelected) state.sel.options.set(o.id, { qty: 1, text: "" });
    input.checked = !wasSelected; // ラジオでも再クリックで解除できるように
  } else {
    if (state.sel.options.has(o.id)) state.sel.options.delete(o.id);
    else state.sel.options.set(o.id, { qty: 1, text: "" });
  }
  // 新しい選択と矛盾する既選択を自動で外して通知（例: 桃 → チョコがけ茶が外れる）
  if (state.sel.options.has(o.id)) {
    for (const otherId of conflictsWithSelected(o.id)) {
      const f = findOption(otherId);
      state.sel.options.delete(otherId);
      toast(`「${optName(f.o)}」は「${optName(o)}」と組み合わせできないため外れました`);
    }
  }
  pruneHiddenQuestions();
  sanitizeDetachedToppingNames();
  ensureRequiredFallbacks();
  renderGroups();
  renderQuestions(); // 条件付き質問（選択肢トリガー）の表示を更新
  $("sec-questions").classList.add("hidden");
  updatePriceBar();
  updatePreview(); // 選択に応じてイラストを組み直す
}

/* ---------- 4. カレンダー・時間枠 ---------- */
const fmtDate = (d) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
let calendarRequest = 0;
async function loadCalendar() {
  const request = ++calendarRequest;
  const m = state.calMonth;
  const first = new Date(m.getFullYear(), m.getMonth(), 1);
  const last = new Date(m.getFullYear(), m.getMonth() + 1, 0);
  $("cal-title").textContent = `${m.getFullYear()}年${m.getMonth() + 1}月`;
  // 両方できる商品で受け取り方がまだ／配送で都道府県がまだ：カレンダーの代わりに案内
  const waiting = !state.sel.fulfill ? "上で受け取り方を選んでください"
    : isDelivery() && !state.sel.pref ? "お届け先の都道府県を選ぶと、お届けできる日が出ます" : null;
  if (waiting) { state.avail = {}; $("cal-grid").innerHTML = `<div class="dow cal-wait">${waiting}</div>`; return false; }
  $("cal-grid").innerHTML = '<div class="dow">読み込み中…</div>';
  if (isDelivery()) {
    try {
      const rows = await rpc("fn_get_delivery_availability", {
        p_tenant: state.tenant.id, p_product: state.sel.product.id, p_variant: state.sel.variant.id,
        p_pref: state.sel.pref, p_from: fmtDate(first), p_to: fmtDate(last),
      });
      if (request !== calendarRequest) return false;
      state.avail = Object.fromEntries(rows.map((r) => [r.d, r.status]));
      // お届け日＝発送日＋届くまでの日数。受付の範囲（発送日で数える）をお届け日に直して案内するため
      state.deliveryOffset = null;
      if (rows.length) state.deliveryOffset = Math.round((new Date(rows[0].d) - new Date(rows[0].ship_date)) / 86400000);
      state.delivShip = Object.fromEntries(rows.map((r) => [r.d, r.ship_date]));
      renderCalendar();
      return true;
    } catch {
      if (request !== calendarRequest) return false;
      state.avail = {};
      $("cal-grid").innerHTML = '<div class="dow">読み込みに失敗しました</div>';
      return false;
    }
  }
  try {
    const rows = await rpc("fn_get_availability", {
      p_tenant: state.tenant.id,
      p_product: state.sel.product.id,
      p_variant: state.sel.variant.id,
      p_from: fmtDate(first),
      p_to: fmtDate(last),
      // 選んだ選択肢では日を絞らない（2026-10-02）。受取日が先なので、選択肢で日を絞ると
      // 「その日にしか合わない飾り」が必須の欄に入ったまま日付も飾りも変えられなくなる。
      // 日付を変えて合わなくなった選択肢は selectDate が名前を出して外す
      p_options: null,
    });
    if (request !== calendarRequest) return false;
    state.avail = Object.fromEntries(rows.map((r) => [r.d, r.status]));
    // 変更前の予約自身で満枠になっていても、元の日を選び直せるようにする。
    // 時間枠と同様に表示だけの例外。サイズ別上限・数量・期限は変更確定時にサーバーで再検証する。
    // 予約可能期間の短縮前に成立した予約の同日編集も維持する。
    if (EDIT_MODE && EDIT_ORDER && Object.hasOwn(state.avail, EDIT_ORDER.pickup_date) &&
        (state.avail[EDIT_ORDER.pickup_date] === "full" ||
         EDIT_ORDER.pickup_date > BookingWindow.bounds(windowTenant()).end)) {
      state.avail[EDIT_ORDER.pickup_date] = "few";
    }
    renderCalendar();
    return true;
  } catch (e) {
    if (request !== calendarRequest) return false;
    state.avail = {};
    $("cal-grid").innerHTML = '<div class="dow">読み込みに失敗しました</div>';
    return false;
  }
}
function renderCalendar() {
  const grid = $("cal-grid");
  grid.innerHTML = "";
  for (const d of ["日", "月", "火", "水", "木", "金", "土"]) {
    const el = document.createElement("div");
    el.className = "dow";
    el.textContent = d;
    grid.appendChild(el);
  }
  const m = state.calMonth;
  const first = new Date(m.getFullYear(), m.getMonth(), 1);
  for (let i = 0; i < first.getDay(); i++) grid.appendChild(document.createElement("div"));
  const days = new Date(m.getFullYear(), m.getMonth() + 1, 0).getDate();
  const MARK = { open: "●", few: "▲", full: "×", closed: "" };
  const todayKey = BookingWindow.bounds(state.tenant).today;
  // 受取日が先なので、選んだ選択肢・回答ではカレンダーを絞らない（loadCalendar と同じ理由）
  for (let day = 1; day <= days; day++) {
    const key = fmtDate(new Date(m.getFullYear(), m.getMonth(), day));
    const st = state.avail[key] || "closed";
    // 代行登録：本来受付できない日（締切・満枠・休業）も今日以降なら警告つきで選べる
    const staffPick = STAFF_MODE && (st === "full" || st === "closed") && key >= todayKey;
    const el = document.createElement("div");
    el.className = `cal-day ${st}` +
      ((st === "open" || st === "few") ? " clickable" : "") +
      (staffPick ? " clickable staff-warn" : "") +
      ((isDelivery() ? state.sel.deliveryDate : state.sel.date) === key ? " selected" : "");
    el.innerHTML = `<span>${day}</span><span class="mark">${staffPick ? "△" : MARK[st]}</span>`;
    if (st === "open" || st === "few") el.onclick = () => isDelivery() ? selectDeliveryDate(key) : selectDate(key);
    else if (staffPick) el.onclick = () => {
      toast("この日は通常は受付できない日です（締切・満枠・休業のいずれか）。代行登録なので選べます");
      selectDate(key);
    };
    grid.appendChild(el);
  }
  // 前月ボタンは今月まで
  const bounds = BookingWindow.update(windowTenant(), m, STAFF_MODE);
  // 配送：受付の範囲は発送日で数えるので、案内と次の月ボタンはお届け日（発送日＋届くまでの日数）に直す
  if (isDelivery() && state.deliveryOffset != null) {
    const lastDelivery = new Date(bounds.end + "T00:00:00Z");
    lastDelivery.setUTCDate(lastDelivery.getUTCDate() + state.deliveryOffset);
    const lastKey = lastDelivery.toISOString().slice(0, 10);
    const monthKey = `${m.getFullYear()}-${String(m.getMonth() + 1).padStart(2, "0")}`;
    $("cal-next").disabled = monthKey >= lastKey.slice(0, 7);
    $("booking-window-note").textContent = `${lastKey.replaceAll("-", "/")}のお届けまで予約できます。締切・定休日・満枠の日は選べません。`;
  }
  const product = state.sel.product;
  const start = product.pickup_mode === 'dates' ? [...(product.pickup_dates || [])].sort()[0] : product.pickup_start_date;
  if (!STAFF_MODE && start && start > bounds.end) {
    const opens = new Date(start + 'T00:00:00Z');
    opens.setUTCDate(opens.getUTCDate() - windowDays(product));
    $("booking-window-note").textContent += ` この商品の受取期間はまだ先です。最初の受取日の予約は${opens.toISOString().slice(0,10).replaceAll('-','/')}から可能です（商品の受付開始日時も適用されます）。`;
  }
}
async function loadDateBlockedOptions(key) {
  state.dateBlocked = new Map();
  state.dateBlockedFor = key;
  if (STAFF_MODE || !state.sel.product) return;   // 代行登録は店の判断で選べる（サーバーも同じ）
  try {
    const rows = await rpc("fn_options_unavailable_on", { p_tenant: state.tenant.id, p_product: state.sel.product.id, p_date: key });
    if (state.dateBlockedFor !== key) return;
    for (const r of rows || []) state.dateBlocked.set(r.option_id, r.reason);
  } catch { /* 取れなくても注文の確定時にサーバーが確認する */ }
}
async function selectDate(key) {
  const firstDate = !state.sel.date;
  state.sel.date = key;
  await loadDateBlockedOptions(key);
  if (state.sel.date !== key) return;   // 待っている間に別の日が押された
  const cleared = [];
  for (const id of [...state.sel.options.keys()]) {
    const f = findOption(id);
    if (f && !optionAvailableOnPickup(f.o)) {
      state.sel.options.delete(id);
      for (const q of state.questions) if (qOptionId(q) === id) state.sel.answers.delete(q.id);
      cleared.push(`${f.g.name}「${optName(f.o)}」`);
    }
  }
  cleared.push(...pruneUnavailableChoiceAnswers());
  ensureRequiredFallbacks();
  renderGroups();
  renderQuestions();
  updatePriceBar();
  // 何が外れたかを名前で伝える（「解除しました」だけでは分からない・2026-10-02 まりほ指摘）
  if (cleared.length) {
    const when = isDelivery() && state.sel.deliveryDate ? `${mdLabel(state.sel.deliveryDate)}のお届け` : `${mdLabel(key)}の受取`;
    toast(`${when}では選べないため、${cleared.join("、")}の選択を外しました。選び直してください`, 7000);
  }
  track("date_selected");
  state.sel.slot = null;
  renderCalendar();
  updatePreview();
  if (isDelivery()) {
    // 配送：受取時間の代わりにお届け時間帯
    $("slot-area").classList.add("hidden");
    renderDeliveryTimes();
    $("dtime-area").classList.remove("hidden");
    saveState();
    if (!THEME_PREVIEW && !RESTORING && firstDate) $("dtime-area").scrollIntoView({ behavior: "smooth", block: "center" });
    return;
  }
  $("dtime-area")?.classList.add("hidden");
  await loadSlotAvailability(key);
  renderSlots();
  saveState();
  $("slot-area").classList.remove("hidden");
  if (!THEME_PREVIEW && !RESTORING && firstDate) $("slot-area").scrollIntoView({ behavior: "smooth", block: "center" });
}
// 枠ごとの満員状況を取得（満員の時間帯はグレーアウト）
async function loadSlotAvailability(key) {
  try {
    const rows = await rpc("fn_get_slot_availability", {
      p_tenant: state.tenant.id, p_date: key,
      p_product: state.sel.product.id, p_variant: state.sel.variant.id,
    });
    if (state.sel.date !== key) return;   // 待っている間に別の日が選ばれた＝古い日の結果は使わない
    state.slotFull = Object.fromEntries(rows.map((r) => [r.slot_id, r.is_full]));
    // 変更モード：いま予約している枠は「満員」でも選べる（自分の分を除けば空くため。最終判定はサーバー）
    if (EDIT_MODE && EDIT_ORDER && key === EDIT_ORDER.pickup_date) {
      state.slotFull[EDIT_ORDER.pickup_slot_id] = false;
    }
  } catch { if (state.sel.date === key) state.slotFull = {}; }
}
/* 送信した瞬間に、ほかのお客様の予約で満員になったとき（2026-10-09 負荷テストで確認）。
 * 以前は確認画面に「この時間帯は満員です」と出るだけで、時間の一覧には満員の印が付かず、
 * 選んだ時間もそのまま残っていた＝お客様は空いている時間を当てずっぽうで探すしかなかった。
 * 空き状況を読み直して満員の時間を灰色にし、入力はそのままで時間（または日付）の欄に戻す。 */
async function handleCapacityRejection(r) {
  const s = state.sel, lost = s.slot, date = s.date;
  await loadSlotAvailability(date);
  await loadCalendar();
  if (lost && state.slotFull?.[lost.id]) s.slot = null;
  const dayFull = state.avail?.[date] === "full" || state.slots.every((x) => state.slotFull?.[x.id]);
  // 日の上限で断られたときは時間ごとの空きでは分からないので、その日の時間を全部満員にする（別の日を選んでもらう）
  if (dayFull) {
    s.slot = null;
    state.slotFull = { ...state.slotFull, ...Object.fromEntries(state.slots.map((x) => [x.id, true])) };
  }
  renderSlots();
  saveState();
  $("view-confirm").classList.add("hidden");
  $("view-form").classList.remove("hidden");
  $("price-bar").classList.remove("hidden");
  const [, mm, dd] = date.split("-").map(Number);
  const msg = dayFull
    ? `${mm}/${dd}は、ほかのお客様のご予約で満員になりました。別の日を選び直してください（ご入力の内容はそのまま残っています）`
    : `${lost ? lost.label : "選んだ時間"}は、ほかのお客様のご予約で満員になりました。空いている時間を選び直してください（ご入力の内容はそのまま残っています）`;
  let note = $("slot-full-note");
  if (!note) {
    note = document.createElement("p");
    note.id = "slot-full-note";
    note.className = "error";
    note.setAttribute("role", "alert");
    $("slot-pills").before(note);
  }
  note.textContent = msg;
  toast(msg, 8000);
  trackStuck("order_rejected", r.message || "満員", r.code);
  const box = dayFull ? $("cal-grid") : $("slot-area");
  box.scrollIntoView({ behavior: "smooth", block: "center" });
  box.classList.remove("error-flash"); void box.offsetWidth; box.classList.add("error-flash");
  setTimeout(() => box.classList.remove("error-flash"), 4000);
}
function renderSlots() {
  // 選び直したら「満員になりました」の案内は消す
  if (state.sel.slot) $("slot-full-note")?.remove();
  const wrap = $("slot-pills");
  wrap.innerHTML = "";
  for (const s of state.slots) {
    const full = state.slotFull?.[s.id];
    const el = document.createElement("button");
    el.type = "button";
    el.className = "pill" + (state.sel.slot?.id === s.id ? " selected" : "") + (full ? " full" : "")
      + (full && STAFF_MODE ? " staff-warn" : "");
    el.textContent = s.label + (full ? "（満員）" : "");
    if (full && !STAFF_MODE) el.disabled = true;
    else el.onclick = () => {
      if (full) toast("この時間帯は満員です。代行登録なので選べます（登録前に確認が出ます）");
      const first = !state.sel.slot;
      state.sel.slot = s; renderSlots(); saveState();
      // 時間まで決まったら、次の「ケーキの内容」へ
      if (first && !THEME_PREVIEW && !$("sec-groups").classList.contains("hidden"))
        $("sec-groups").scrollIntoView({ behavior: "smooth", block: "start" });
    };
    wrap.appendChild(el);
  }
}
$("cal-prev").onclick = () => { state.calMonth = new Date(state.calMonth.getFullYear(), state.calMonth.getMonth() - 1, 1); loadCalendar(); };
$("cal-next").onclick = () => { state.calMonth = new Date(state.calMonth.getFullYear(), state.calMonth.getMonth() + 1, 1); loadCalendar(); };

/* ---------- 5. 質問（共通の質問／選択肢の質問） ----------
 * 覚える概念は「質問」1つ。置き場所が2つあるだけ（2026-08-30 作り直し）:
 *   ・共通の質問   = option_id が null。どのケーキで聞くかは scope/対象商品で決まる
 *   ・選択肢の質問 = option_id あり。その選択肢を選んだ人にだけ、選択肢のすぐ下に出す
 * 旧・表示条件（trigger_option_id）は選択肢の質問と同じ意味なので同列に扱う。
 */
const qOptionId = (q) => q.option_id || q.trigger_option_id || null;
const qLive = (q) => q.is_active !== false && (q.label || "").trim() !== "";
// 回答の選択肢の「選べない日」（2026-10-02）。お店が日付を1日ずつ登録する
const choiceStopped = (c, date) => !!date && (c.choice_availability_overrides || []).some((s) => s.date === date);
function choiceAvailableOnPickup(c, date = state.sel.date) {
  return c.is_available !== false && (!date ||
    ((!c.pickup_from || date >= c.pickup_from) && (!c.pickup_until || date <= c.pickup_until) && !choiceStopped(c, date)));
}
const choiceUnavailableNote = (c) => choiceAvailableOnPickup(c) ? "" : choiceStopped(c, state.sel.date) ? "・この日は選べません" : "・期間外";
/* 「期間外はお客様に表示しない」にした選択肢・回答の選択肢（2026-09-30・10-02 見直し）。
 * どの受取日でも選べないもの＝期間が終わった／予約できる範囲より先に始まるものだけ隠す。
 * お店の代行登録と管理画面の見本では全部出す */
function hiddenOutsidePeriod(item, period = item) {
  if (!item?.hide_outside_period || STAFF_MODE || EDITOR_PREVIEW) return false;
  const from = period?.pickup_from || null, until = period?.pickup_until || null;
  if (!from && !until) return false;
  // 選んだ受取日では判断しない：受取日によって選べないものは灰色で見せ、日付を変えれば選べると分かるようにする。
  // 隠すのは、予約できる範囲のどの日でも選べないもの（期間が終わった／予約できる範囲より先に始まる）だけ
  const day = (offset) => new Date(Date.now() + 9 * 3600e3 + offset * 86400e3).toISOString().slice(0, 10);
  return (!!until && until < day(0)) || (!!from && from > day(windowDays()));
}
const visibleChoices = (cs) => cs.filter((c) => !hiddenOutsidePeriod(c));
function choicePeriodText(c) {
  return c.pickup_from || c.pickup_until ? `（${periodText(c)}）` : "";
}
// 受取期間を「受取日 10/1〜10/31 のみ」の形に（年は出さない＝お客様が読むのは月日だけ）
const mdText = (iso) => { const [, m, d] = String(iso).split("-").map(Number); return `${m}/${d}`; };
function periodText(p) {
  const from = p.pickup_from ? mdText(p.pickup_from) : "", until = p.pickup_until ? mdText(p.pickup_until) : "";
  return `受取日 ${from && until ? `${from}〜${until}` : from ? `${from}以降` : `${until}まで`} のみ`;
}
// 受取日に合わない回答を外し、外したものを「質問「回答」」の形で返す（何が外れたかお客様に伝えるため）
function pruneUnavailableChoiceAnswers() {
  const cleared = [];
  for (const q of state.questions) {
    const answer = normAnswer(state.sel.answers.get(q.id));
    const choices = q.common_question_choices || [];
    const ids = answer.choiceIds.filter(id => choices.some(c => c.id === id && choiceAvailableOnPickup(c)));
    if (ids.length !== answer.choiceIds.length) {
      for (const id of answer.choiceIds) if (!ids.includes(id)) cleared.push(`${q.label}「${choices.find(c => c.id === id)?.label || ""}」`);
      state.sel.answers.set(q.id, { ...answer, choiceIds: ids });
    }
  }
  return cleared;
}
const qChoices = (q) => (q.common_question_choices || [])
  .filter((c) => c.is_available !== false && String(c.label || "").trim() !== "")
  .sort((a, b) => a.display_order - b.display_order || a.id.localeCompare(b.id));
// 回答は1つの質問に複数入りうる（チェックボックス）。古い保存データの {choiceId} も受ける
function normAnswer(a) {
  return {
    text: a?.text ?? null,
    choiceIds: a?.choiceIds ? [...a.choiceIds] : (a?.choiceId ? [a.choiceId] : []),
    images: a?.images ?? [],   // 「画像を貼ってもらう」形式の質問の添付（配列は共有して持ち回る）
  };
}
function visibleQuestions() {
  if (!state.sel.product) return [];
  return QuestionFlow.ordered(state.sel.product, [], state.questions).map(entry => entry.data)
    .filter(q => qLive(q) && QuestionFlow.conditionMatches(q, state.sel.options, state.sel.answers));
}
function optionQuestions() {   // いま選ばれている選択肢にぶら下がる質問
  const out = [];
  for (const id of state.sel.options.keys()) {
    out.push(...state.questions.filter((x) => qLive(x) && qOptionId(x) === id && QuestionFlow.conditionMatches(x, state.sel.options, state.sel.answers)));
  }
  return out;
}
const askedQuestions = () => [...visibleQuestions(), ...optionQuestions()];

function isMessageQuestion(q){
  const option=qOptionId(q)?findOption(qOptionId(q))?.o:null;
  return ["クッキープレート","メッセージをケーキに直書き"].includes(optName(option||{}))
    || /メッセージ/.test(String(q.label||""));
}

function answerInputsHtml(q) {
  const cs = visibleChoices(qChoices(q)); // 「期間外は表示しない」の回答は隠す
  const plus = (c) => (c.price_delta ? `（+${yen(c.price_delta)}）` : "");
  if (q.input_type === "image") {
    return `<span class="img-box" id="img-box-${esc(q.id)}">` +
      `<span class="img-list"></span>` +
      `<span class="img-pick"><input type="file" accept="image/*" multiple hidden>` +
      `<span class="img-pick-label">写真を選ぶ</span></span>` +
      `<span class="small img-note"></span></span>`;
  }
  if(q.input_type==='pastel_color') {
    return `<span class="pastel-picker"><span class="pastel-swatch" aria-hidden="true"></span>`+
    `<label>色の種類<input class="pastel-hue" type="range" min="0" max="359" step="1"></label>`+
    `<span class="pastel-hue-labels" aria-hidden="true"><i>赤</i><i>黄</i><i>緑</i><i>水色</i><i>青</i><i>紫</i><i>ピンク</i><i>赤</i></span>`+
    `<label>淡さ<input class="pastel-soft" type="range" min="0" max="100" step="1"></label>`+
    `<span class="pastel-soft-labels" aria-hidden="true"><i>${q.pastel_deep?"黒に近い":"濃いめ（上限）"}</i><i>とても淡い</i></span>`+
    `<span class="pastel-name"></span><span class="pastel-value"></span>`+
    `<textarea class="pastel-note" rows="2" maxlength="200" placeholder="色の補足（任意）例：くすみピンク寄り"></textarea>`+
    `<span class="help">${q.pastel_deep?"左端は黒に近い色です。":"最も濃い位置でも、お店で対応できるパステルの淡さに制限しています。"}画面と実物の色には差が出る場合があります。</span></span>`;
  }
  if(q.input_type==='color') {
    return `<span class="color-picker"><span class="color-picker-row">`+
      `<input class="color-value" type="color" value="${DEFAULT_COLOR}" aria-label="色を選ぶ">`+
      `<span><strong>色を選ぶ</strong><span class="color-hex"></span></span></span>`+
      `<textarea class="color-note" rows="2" maxlength="200" placeholder="色の補足（任意）例：少しくすんだ赤"></textarea>`+
      `<span class="help">通常のカラーチャートから選べます。画面と実物の色には差が出る場合があります。</span></span>`;
  }
  if (q.input_type === "date") return `<input type="date">`;
  if (q.input_type === "textarea" || (q.input_type === "text" && isMessageQuestion(q))) {
    // 例文は店が質問ごとに書ける（2026-10-02）。空欄のときだけ既定の例文
    const placeholder = (q.placeholder || "").trim() || (isMessageQuestion(q) ? "例：Happy Birthday"
      : /伝達事項/.test(q.label || "") ? "例：予約者本人には知らせず、当日持参する封筒でお伝えします"
      : "こちらにご記入ください");
    return `<textarea rows="3" placeholder="${esc(placeholder)}"></textarea>`;
  }
  if (q.input_type === "select") {
    return `<select><option value="">選択してください</option>` +
      cs.map((c) => `<option value="${esc(c.id)}" ${choiceAvailableOnPickup(c) ? "" : "disabled"}>${esc(c.label)}${plus(c)}${esc(choicePeriodText(c))}${choiceUnavailableNote(c)}</option>`).join("") + `</select>`;
  }
  // 色見本から選ぶ（2026-10-02）：店が決めた色の丸から1つ選ぶ。中身はラジオボタン
  if (q.input_type === "palette") {
    return `<span class="palette-list">` + cs.map((c) => {
      const hex = /^#[0-9A-Fa-f]{6}$/.test(c.color_hex || "") ? c.color_hex : "#FFFFFF";
      return `<label class="pick palette-pick"><input type="radio" name="q-${esc(q.id)}" value="${esc(c.id)}" ${choiceAvailableOnPickup(c) ? "" : "disabled"}>` +
        `<i class="palette-chip" style="background:${hex}" aria-hidden="true"></i>` +
        `<span class="palette-name">${esc(c.label)}${plus(c)}${esc(choicePeriodText(c))}${choiceUnavailableNote(c)}</span></label>`;
    }).join("") + `</span>`;
  }
  if (q.input_type === "radio" || q.input_type === "checkbox") {
    const t = q.input_type === "radio" ? "radio" : "checkbox";
    return `<span class="pick-list">` + cs.map((c) =>
      `<label class="pick"><input type="${t}" name="q-${esc(q.id)}" value="${esc(c.id)}" ${choiceAvailableOnPickup(c) ? "" : "disabled"}><span class="pick-text">${esc(c.label)}${plus(c)}${esc(choicePeriodText(c))}${choiceUnavailableNote(c)}</span>` +
      // 回答の見本写真は、その回答の右に小さく出す（押すと大きく開く）。一覧の下にまとめると、どれの写真か分からず欄からはみ出していた（2026-10-02）
      (safeImageUrl(c.photo_url) ? `<button type="button" class="opt-sample-button pick-sample" data-src="${esc(safeImageUrl(c.photo_url))}" data-name="${esc(c.label)}" aria-label="${esc(c.label)}の見本を見る">見本を見る</button>` : "") +
      `</label>`).join("") + `</span>`;
  }
  return `<input type="text" placeholder="${esc((q.placeholder || "").trim())}">`;
}
/* 質問1つ分の入力欄を作る。共通の質問も選択肢の質問も同じ部品を使う */
/* 店が用意した「見本の画像」（色見本・仕上がりの例など）。
 * プレビュー合成には使わない、ただの見本（2026-09-06）。 */
function sampleImageHtml(url) {
  const src = safeImageUrl(url);
  return src ? `<span class="sample-img"><img src="${esc(src)}" alt="見本" loading="lazy"></span>` : "";
}
function wireSampleImage(el) {
  for (const s of el.querySelectorAll(".sample-img")) {
  // labelの中にあるので、押しただけで選択が変わらないように止めてから開く
  // 別タブで開かず、選択肢の「見本を見る」と同じくページの上で大きく開く（2026-10-14 まりほ指摘）
  s.onclick = (e) => { e.preventDefault(); e.stopPropagation(); const img = s.querySelector("img"); const head = s.closest(".group")?.querySelector("h3")?.firstChild?.textContent || ""; openOptionSamplePhoto(img.src, s.dataset.name || head.trim()); };
  }
}

function buildQuestionField(q) {
  // 中に押せる部品が複数ある回答方法は label にしない。label だと枠のどこを押しても中の最初の部品が押されたことになり、
  // 写真を押すと「×」が押されて消える／質問文を押すと最初の回答が選ばれる（2026-10-02 まりほ指摘）
  const field = document.createElement(["image", "radio", "checkbox", "palette", "pastel_color", "color"].includes(q.input_type) ? "div" : "label");
  field.className = "field";
  field.innerHTML = `${esc(q.label)}${q.is_required ? '<span class="req">必須</span>' : ""}` +
    (q.help_text ? `<span class="help ${q.help_accent ? "note-accent" : ""}">${esc(q.help_text)}</span>` : "") +
    sampleImageHtml(q.sample_image_url) + answerInputsHtml(q) +
    (q.input_type === "select" ? qChoices(q).filter(c => c.photo_url).map(c => `<span class="help">${esc(c.label)}の見本${sampleImageHtml(c.photo_url)}</span>`).join("") : "") +
    (!state.sel.date && qChoices(q).some(c => c.pickup_from || c.pickup_until)
      ? '<span class="help">受取日を選ぶと、提供期間に合う回答を確認できます。期間外の回答は解除されます。</span>' : "");
  wireSampleImage(field);
  for (const b of field.querySelectorAll(".pick-sample")) {
    b.onclick = (e) => { e.preventDefault(); e.stopPropagation(); openOptionSamplePhoto(b.dataset.src, b.dataset.name); };
  }

  if(q.input_type==='pastel_color'){
    field.classList.add('pastel-field');
    const hue=field.querySelector('.pastel-hue'),soft=field.querySelector('.pastel-soft'),note=field.querySelector('.pastel-note'),link=field.querySelector('.pastel-link input');
    const saved=parsePastelAnswer(normAnswer(state.sel.answers.get(q.id)).text,!!q.pastel_deep);
    hue.value=saved.hue;soft.value=saved.softness;note.value=saved.note;if(link)link.checked=saved.linked;
    const commit=()=>{const hex=pastelHex(hue.value,soft.value,!!q.pastel_deep);field.querySelector('.pastel-swatch').style.background=hex;field.querySelector('.pastel-name').textContent=pastelHueName(hue.value);field.querySelector('.pastel-value').textContent=hex;hue.style.setProperty('--pastel-thumb',hslToHex(Number(hue.value),55,68));const linked=link?link.checked:parsePastelAnswer(normAnswer(state.sel.answers.get(q.id)).text).linked;state.sel.answers.set(q.id,{text:pastelAnswerText(hex,note.value,linked),choiceIds:[]});updatePreview();updatePriceBar();};
    [hue,soft,note,link].filter(Boolean).forEach(i=>{i.oninput=commit;i.onchange=commit;});commit();return field;
  }
  if(q.input_type==='color'){
    field.classList.add('color-field');
    const picker=field.querySelector('.color-value'),note=field.querySelector('.color-note');
    const saved=parseColorAnswer(normAnswer(state.sel.answers.get(q.id)).text);
    picker.value=saved.hex;
    note.value=saved.note;
    const commit=()=>{const hex=picker.value.toUpperCase();field.querySelector('.color-hex').textContent=hex;state.sel.answers.set(q.id,{text:pastelAnswerText(hex,note.value,saved.linked),choiceIds:[]});updatePreview();updatePriceBar();};
    [picker,note].forEach(i=>{i.oninput=commit;i.onchange=commit;});commit();return field;
  }

  if (q.input_type === "image") {
    // labelの中にfileを置くと、サムネイルを消すボタンを押しただけでも
    // ファイル選択が開いてしまう。押せる場所を「写真を選ぶ」だけに絞る
    // 受付開始前に見せているだけの間は、写真は預からない（予約にならないため）。選択肢に付けた写真の質問もここで隠す
    field.className = "field img-field" + (preSale(state.sel.product) ? " hidden" : "");
    const picker = field.querySelector(".img-pick");
    const file = picker.querySelector("input[type=file]");
    picker.onclick = (e) => {
      if (e.target === file) return;  // file.click() から戻ってきたクリックは止めない（止めると選択画面が開かない）
      e.preventDefault();
      if (!picker.classList.contains("disabled")) file.click();
    };
    file.onchange = async (e) => {
      // 先に配列へ写す。value を空にすると FileList も空になり「画像ファイルをお選びください」になっていた（2026-10-02）
      const files = [...(e.target.files || [])];
      e.target.value = "";        // 同じ写真をもう一度選べるように
      await addImageFiles(q, files);
    };
    answerImages(q.id);           // 保存先の配列を用意しておく
    setTimeout(() => paintImageAnswer(q), 0);
    return field;
  }

  const inputs = [...field.querySelectorAll("input,textarea,select")];
  const saved = normAnswer(state.sel.answers.get(q.id));
  const questionOption=qOptionId(q)?findOption(qOptionId(q))?.o:null;
  const numberCookieQuestion=!!questionOption?.layer_url?.includes('{digit}');
  if(numberCookieQuestion&&inputs[0]){
    inputs[0].setAttribute('inputmode','text');
    inputs[0].setAttribute('pattern','[0-9０-９\\s・･]*');
    const groupHelp=document.createElement('span');
    groupHelp.className='help number-cookie-group-help';
    groupHelp.textContent='2人分の場合は、数字の間をスペースで空けてください。例：1 12';
    inputs[0].insertAdjacentElement('afterend',groupHelp);
  }
  const multi = q.input_type === "radio" || q.input_type === "checkbox" || q.input_type === "palette";
  if (multi) inputs.forEach((i) => { i.checked = saved.choiceIds.includes(i.value); });
  else if (q.input_type === "select") inputs[0].value = saved.choiceIds[0] || "";
  else inputs[0].value = saved.text || "";
  const onChange = (event) => {
    if(numberCookieQuestion&&!event?.isComposing)inputs[0].value=normalizeNumberCookieText(inputs[0].value);
    if (multi) {
      state.sel.answers.set(q.id, { text: null, choiceIds: inputs.filter((i) => i.checked).map((i) => i.value) });
    } else if (q.input_type === "select") {
      state.sel.answers.set(q.id, { text: null, choiceIds: inputs[0].value ? [inputs[0].value] : [] });
    } else {
      state.sel.answers.set(q.id, { text: inputs[0].value, choiceIds: [] });
    }
    updatePriceBar();
    updatePreview();
    // この回答を表示条件にしている質問があれば、出し入れのために描き直す（2026-10-02）
    if ((multi || q.input_type === "select") && qChoices(q).some((c) => state.questions.some((x) => QuestionFlow.conditionChoiceIds(x).includes(c.id)))) {
      renderGroups();
      renderQuestions();
    }
  };
  inputs.forEach((i) => { i.oninput = onChange; i.onchange = onChange; });
  return field;
}
// ケーキの内容（選択肢・質問）を出してよいか。受取日を選んでから（見本表示では常に出す）
const contentReady = () => !!state.sel.date || THEME_PREVIEW || EDITOR_PREVIEW || preSale(state.sel.product);
function renderQuestions() {
  pruneHiddenQuestions();
  const wrap = $("group-list");
  wrap.querySelectorAll(':scope > .standalone-question').forEach(el => el.remove());
  $("question-list").replaceChildren();
  for (const q of visibleQuestions()) {
    const row = document.createElement('div'); row.className = 'group standalone-question';
    row.dataset.questionKey = `question:${q.id}`; row.appendChild(buildQuestionField(q)); wrap.appendChild(row);
    if (q.input_type === "image" && preSale(state.sel.product)) row.classList.add("hidden");
  }
  const rows = new Map([...wrap.children].map(el => [el.dataset.questionKey, el]));
  for (const entry of QuestionFlow.ordered(state.sel.product, state.sel.product.option_groups, state.questions)) {
    if (rows.has(entry.key)) wrap.appendChild(rows.get(entry.key));
  }
  $("sec-groups").classList.toggle("hidden", !contentReady() || !wrap.querySelector('[data-question-key]'));
  for (const q of askedQuestions()) if (q.input_type === "image") paintImageAnswer(q);
}

/* ---------- 画像の添付（2026-09-06：質問の回答のしかたの1つ） ----------
 * 「回答のしかた＝画像を貼ってもらう」の質問だけに出る欄。
 * お客様が選んだ瞬間にブラウザで長辺1600pxへ縮小し、非公開バケットへ仮置きする。
 * 注文が成立した時点でその注文と質問に紐づく（成立しなかったものは24時間で消える）。
 * 実体は署名付きURLでしか読めない＝公開URLにはならない。
 */
const IMG_ENDPOINT = () => `${CONFIG.url}/functions/v1/order-images`;
const IMG_MAX_SIDE = 1600;
const imgMax = (q) => Math.min(Math.max(parseInt(q.image_max, 10) || 3, 1), 3);
function answerImages(qid) {
  let a = state.sel.answers.get(qid);
  if (!a || !a.images) { a = normAnswer(a); state.sel.answers.set(qid, a); }
  return a.images;
}

// スマホの写真はそのままだと数MBある。送る前に縮めるので5MB超の写真も選べる
function shrinkImage(file, maxSide = IMG_MAX_SIDE, quality = 0.85) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      URL.revokeObjectURL(url);
      const scale = Math.min(1, maxSide / Math.max(img.width, img.height));
      const w = Math.round(img.width * scale);
      const h = Math.round(img.height * scale);
      const canvas = document.createElement("canvas");
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = "#fff";      // 透過PNG対策（白で塗ってから描く）
      ctx.fillRect(0, 0, w, h);
      ctx.drawImage(img, 0, 0, w, h);
      canvas.toBlob(
        (blob) => (blob ? resolve({ blob, w, h }) : reject(new Error("画像を変換できませんでした"))),
        "image/jpeg", quality);
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("画像を読み込めませんでした")); };
    img.src = url;
  });
}

async function uploadOneImage(file, q) {
  const { blob, w, h } = await shrinkImage(file);
  if (TRIAL_MODE || EDITOR_PREVIEW) return { id: crypto.randomUUID(), url: URL.createObjectURL(blob), note: "" };
  const res = await fetch(IMG_ENDPOINT(), {
    method: "POST",
    headers: {
      apikey: CONFIG.anonKey, Authorization: `Bearer ${CONFIG.anonKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      action: "upload",
      tenant_id: state.tenant.id,
      product_id: state.sel.product.id,
      question_id: q.id,
      content_type: "image/jpeg",
      bytes: blob.size, width: w, height: h,
    }),
  });
  const j = await res.json().catch(() => null);
  if (!j?.ok) throw new Error(j?.message || "画像を受け付けられませんでした");
  const put = await fetch(j.upload_url, {
    method: "PUT",
    headers: { "Content-Type": "image/jpeg" },
    body: blob,
  });
  if (!put.ok) throw new Error("画像を送れませんでした。電波の良いところでもう一度お試しください");
  return { id: j.id, url: URL.createObjectURL(blob), note: "" };
}

/* レイヤー商品は、予約時点の完成イメージを1枚にして非公開保存する。
 * 商品設定を後から変えても、過去予約の見た目を変えないためのスナップショット。 */
async function uploadOrderPreview() {
  if (TRIAL_MODE || EDITOR_PREVIEW || !currentLayers()) return null;
  await updatePreview();
  const canvas = $("preview-canvas").querySelector("canvas");
  if (!canvas) return null;
  const blob = await new Promise((resolve, reject) => {
    try {
      canvas.toBlob((b) => b ? resolve(b) : reject(new Error("完成イメージを作成できませんでした")), "image/webp", 0.9);
    } catch { reject(new Error("完成イメージを作成できませんでした")); }
  });
  const contentType = ["image/webp", "image/png", "image/jpeg"].includes(blob.type) ? blob.type : "image/png";
  const res = await fetch(IMG_ENDPOINT(), {
    method: "POST",
    headers: {
      apikey: CONFIG.anonKey, Authorization: `Bearer ${CONFIG.anonKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      action: "upload_preview", tenant_id: state.tenant.id, product_id: state.sel.product.id,
      content_type: contentType, bytes: blob.size, width: canvas.width, height: canvas.height,
    }),
  });
  const j = await res.json().catch(() => null);
  if (!j?.ok) throw new Error(j?.message || "完成イメージを保存できませんでした");
  const put = await fetch(j.upload_url, { method: "PUT", headers: { "Content-Type": contentType }, body: blob });
  if (!put.ok) throw new Error("完成イメージを保存できませんでした。通信状態を確認して、もう一度お試しください");
  return j.id;
}

// 添付写真の表示元。表示中は仮の住所（blob:）、下書きから戻した後は保存しておいた縮小画像（JPEGのdata URL）
const slotImageSrc = (slot) => safeImageUrl(slot?.url)
  || (/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(slot?.thumb || "") ? slot.thumb : "");
// 下書き用の小さな縮小画像（data URL）。表示中の写真は仮の住所（blob:）なので、更新すると表示できなくなる
async function imageThumbDataUrl(blob, side = 240) {
  try {
    const bmp = await createImageBitmap(blob);
    const r = Math.min(1, side / Math.max(bmp.width, bmp.height));
    const c = document.createElement("canvas");
    c.width = Math.max(1, Math.round(bmp.width * r)); c.height = Math.max(1, Math.round(bmp.height * r));
    c.getContext("2d").drawImage(bmp, 0, 0, c.width, c.height);
    return c.toDataURL("image/jpeg", 0.7);
  } catch { return null; }
}

async function addImageFiles(q, files) {
  const list = [...files].filter((f) => f.type.startsWith("image/") || /\.(jpe?g|png|webp|heic)$/i.test(f.name));
  if (!list.length) { toast("画像ファイルをお選びください"); return; }
  const images = answerImages(q.id);
  const room = imgMax(q) - images.length;
  if (room <= 0) { toast(`「${q.label}」は${imgMax(q)}枚までです`); return; }
  if (list.length > room) toast(`あと${room}枚まで追加できます`);
  for (const file of list.slice(0, room)) {
    // 元の写真を手元に残す＝「切り取る」を何度押しても元の写真から切り直せる
    const slot = { id: null, url: null, note: "", busy: true, file };
    images.push(slot);
    paintImageAnswer(q);
    try {
      const up = await uploadOneImage(file, q);
      if (!images.includes(slot)) continue;   // 送信中に×で取り消された（送った画像は予約に紐づかず24時間で消える）
      slot.id = up.id;
      slot.url = up.url;
      slot.thumb = await imageThumbDataUrl(file);
      slot.busy = false;
    } catch (e) {
      if (images.includes(slot)) images.splice(images.indexOf(slot), 1);
      toast(e.message);
    }
    paintImageAnswer(q);
    saveState();
  }
}

/* 貼った写真を切り取って差し替える。切った画像を新しく送り、この枠の画像を入れ替える
 * （前の画像は予約に紐づかないまま残り、サーバー側の24時間の掃除で消える） */
async function cropImageSlot(q, slot) {
  const cropped = await ImageCrop.open(slot.file, { allowOriginal: false, title: "写真の使う範囲を決める" });
  if (!cropped) return;
  const before = { id: slot.id, url: slot.url, thumb: slot.thumb };
  slot.busy = true;
  paintImageAnswer(q);
  try {
    const up = await uploadOneImage(cropped, q);
    slot.id = up.id;
    slot.url = up.url;
    slot.thumb = await imageThumbDataUrl(cropped);
  } catch (e) {
    Object.assign(slot, before);
    toast(e.message);
  }
  slot.busy = false;
  paintImageAnswer(q);
  saveState();
}

/* 質問1つぶんの添付欄を描き直す（サムネイル・×・「写真を選ぶ」の出し分け） */
function paintImageAnswer(q) {
  const box = document.getElementById(`img-box-${q.id}`);
  if (!box) return;
  const images = answerImages(q.id);
  const max = imgMax(q);
  const list = box.querySelector(".img-list");
  list.innerHTML = "";
  for (const slot of images) {
    const cell = document.createElement("span");
    cell.className = "img-cell";
    if (slot.busy) {
      // 送信中でも取り消せるように×を付ける
      cell.innerHTML = `<span class="img-thumb busy">送信中…<button type="button" class="rm" title="取り消す">×</button></span>`;
      cell.querySelector(".rm").onclick = () => {
        images.splice(images.indexOf(slot), 1);
        paintImageAnswer(q);
        saveState();
      };
    } else {
      // 写真ごとにひとこと（「1枚目はこの形、2枚目はこの色」が書けるように）
      cell.innerHTML =
        `<span class="img-thumb"><img src="${esc(slotImageSrc(slot))}" alt="">` +
        `<button type="button" class="rm" title="外す">×</button></span>` +
        (slot.file instanceof Blob && window.ImageCrop ? `<button type="button" class="img-crop-btn">切り取る</button>` : "") +
        // 説明は写真の右に広く取る（サムネイル幅に押し込むと読めない・2026-10-02 まりほ指摘）。サーバーの上限は200字
        `<textarea class="img-note-input" rows="4" maxlength="200" placeholder="この写真について（任意）&#10;例：このお花の配置で、色はピンクにしたいです"></textarea>`;
      cell.querySelector(".rm").onclick = () => {
        images.splice(images.indexOf(slot), 1);
        paintImageAnswer(q);
        saveState();   // 外した写真が更新で戻ってこないように
      };
      // 切り取りは押したときだけ（2026-09-30）。お客様の手順は増やさない
      cell.querySelector(".img-crop-btn")?.addEventListener("click", () => cropImageSlot(q, slot));
      const noteEl = cell.querySelector(".img-note-input");
      noteEl.value = slot.note || "";
      noteEl.oninput = () => { slot.note = noteEl.value; };
    }
    list.appendChild(cell);
  }
  box.querySelector(".img-pick").classList.toggle("disabled", images.length >= max);
  box.querySelector(".img-pick-label").textContent = images.length ? "写真を追加する" : "写真を選ぶ";
  box.querySelector(".img-note").textContent =
    `${max}枚まで・1枚5MBまで（JPEG・PNG）。スマホの写真はそのまま選べます。` +
    `写真ごとに「この形で」などのひとことを添えられます`;
}

/* 変更モード：いまの予約に付いている画像を、質問ごとに読み込む（署名付きURLは1時間有効） */
async function loadOrderImages(token) {
  try {
    const res = await fetch(IMG_ENDPOINT(), {
      method: "POST",
      headers: {
        apikey: CONFIG.anonKey, Authorization: `Bearer ${CONFIG.anonKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ action: "view", manage_token: token }),
    });
    const j = await res.json();
    if (!j?.ok) return;
    for (const x of j.images || []) {
      if (!x.question_id) continue;
      const a = normAnswer(state.sel.answers.get(x.question_id));
      a.images.push({ id: x.id, url: x.url, note: x.note || "", busy: false });
      state.sel.answers.set(x.question_id, a);
    }
    renderQuestions();
  } catch { /* 読めなくても、変更そのものは進められる */ }
}

/* ---------- 6. 確認 → 注文 ---------- */
function validate() {
  const s = state.sel;
  if (!s.product || !s.variant) return "ケーキとサイズを選んでください";
  if (!s.fulfill) return "受け取り方（店頭／配送）を選んでください";
  if (isDelivery()) {
    if (!s.pref) return "お届け先の都道府県をお選びください";
    if (!s.date || !s.deliveryDate) return "お届け日を選んでください";
    if (!s.deliveryTime) return "お届け時間帯を選んでください";
  } else {
    if (!s.date) return "受取日を選んでください";
    if (!s.slot) return "受取時間を選んでください";
  }
  pruneHiddenQuestions();
  const capacityError=toppingCapacityError();
  if(capacityError)return capacityError;
  for (const g of sortedGroups(s.product)) {
    if (g.is_required && !groupAllHidden(g) && ![...s.options.keys()].some((id) => g.options.some((o) => o.id === id)))
      return `「${g.name}」を選択してください`;
  }
  for (const [id, v] of s.options) {
    const f = findOption(id);
    if (f && v.qty > optionMaxQuantity(f.o))
      return `「${optName(f.o)}」は${optionMaxQuantity(f.o)}${optionQuantityUnit(f.o)}までです`;
    if (f && optName(f.o)===DETACHED_TOPPING_OPTION) {
      const selectedNames=new Set(f.g.options.filter(o=>o.id!==id&&state.sel.options.has(o.id)).map(optName));
      const detached=[...detachedToppingNames()].filter(name=>selectedNames.has(name));
      if(!detached.length)return '別添えにするものを1つ以上お選びください';
    }
    if (f?.o.text_prompt && !(v.text || "").trim())
      return `「${optName(f.o)}」：${f.o.text_prompt}`;
    if (f?.o.layer_url?.includes('{digit}')) {
      const q=previewQuestionForOption(f.o,f.o.layer_url?.includes("{digit}") ? "number" : "calendar");
      const digits=numberCookieDigits(normAnswer(state.sel.answers.get(q?.id)).text);
      if(digits.length!==v.qty)return `「${optName(f.o)}」は、選んだ枚数分の数字をご記入ください`;
    }
    if (CONFIG.shop === "pokke" && f && CALENDAR_OPTION_NAMES.has(optName(f.o))) {
      const q=previewQuestionForOption(f.o,f.o.layer_url?.includes("{digit}") ? "number" : "calendar");
      const value=normAnswer(state.sel.answers.get(q?.id)).text;
      if((value||'').trim()&&!parseCalendarDate(value))return `「${q?.label || '印をつける日にち'}」をカレンダーからお選びください`;
    }
  }
  for (const q of askedQuestions()) {
    const a = normAnswer(s.answers.get(q.id));
    if (q.input_type === "image") {
      if (a.images.some((x) => x.busy)) return "画像の送信が終わるまで少しお待ちください";
      if (q.is_required && !a.images.length) return `「${q.label}」の画像を1枚以上お選びください`;
      if (a.images.length > imgMax(q)) return `「${q.label}」の画像は${imgMax(q)}枚までです`;
      continue;
    }
    if ((a.text || "").trim() && q.input_type === "date" && !parseIsoDate(a.text))
      return `「${q.label}」をカレンダーからお選びください`;
    if (!q.is_required) continue;
    if (!a.choiceIds.length && !(a.text || "").trim()) return `「${q.label}」にご記入ください`;
  }
  if (!$("cust-sei").value.trim() || !$("cust-mei").value.trim()) return "お名前（姓・名）をご記入ください";
  if (!STAFF_MODE && (!$("cust-sei-kana").value.trim() || !$("cust-mei-kana").value.trim()))
    return "フリガナ（セイ・メイ）をご記入ください";
  const addrReq = state.tenant.customer_form?.address;
  if (!STAFF_MODE && addrReq?.enabled && addrReq?.required && $("cust-postal")) {
    if (!$("cust-postal").value.trim()) return "郵便番号をご記入ください";
    if (!$("cust-address").value.trim()) return "ご住所をご記入ください";
  }
  if (!$("cust-phone").value.trim()) return "お電話番号をご記入ください";
  const email = $("cust-email").value.trim();
  if (STAFF_MODE) {
    // 代行登録はメール空欄OK。書いてあるなら形式だけ確認
    if (email && !email.includes("@")) return "メールアドレスをご確認ください";
  } else if (!email || !email.includes("@")) {
    return "メールアドレスをご確認ください";
  }
  if (isDelivery()) {
    if (!$("ship-same").checked) {
      if (!$("ship-name").value.trim()) return "「お届け先のお名前」をご記入ください";
      if (!$("ship-phone").value.trim()) return "「お届け先の電話番号」をご記入ください";
    }
    if ($("ship-postal").value.replace(/[^0-9]/g, "").length !== 7) return "「お届け先の郵便番号」を7桁でご記入ください";
    if (!$("ship-address").value.trim()) return "「お届け先の住所」をご記入ください";
  }
  return null;
}
/** 送るお届け先（ご注文者と同じなら、お名前・電話番号はご注文者のもの） */
function shipPayload() {
  const same = $("ship-same").checked;
  return {
    name: same ? `${$("cust-sei").value.trim()} ${$("cust-mei").value.trim()}` : $("ship-name").value.trim(),
    phone: same ? $("cust-phone").value.trim() : $("ship-phone").value.trim(),
    postal_code: $("ship-postal").value.trim(),
    prefecture: state.sel.pref,
    address: $("ship-address").value.trim(),
  };
}
const fmtJpDate = (iso) => { const [y, m, d] = iso.split("-").map(Number); return `${y}年${m}月${d}日（${"日月火水木金土"[new Date(y, m - 1, d).getDay()]}）`; };


/* ---------- エラーの場所まで戻る（2026-10-03 まりほ要望） ----------
 * 入力チェックやサーバーの拒否は、押したボタンの近くに文だけ出ていた。スマホでは該当の欄が画面の
 * ずっと上にあり、「どこを直せばいいか」が分からない（10/10受取のお客様が確認画面で止まった件）。
 * エラー文の「…」の中の名前から、選択グループ・選択肢・質問・お客様情報の欄を探して、そこまで
 * スクロールし、数秒だけ枠を光らせる。見つからないときは従来どおり文だけ出す。 */
const firstText = (el) => {
  const n = [...(el?.childNodes || [])].find((x) => x.nodeType === 3 && x.textContent.trim());
  return (n ? n.textContent : el?.textContent || "").trim();
};
function findErrorTarget(msg) {
  const m = /「([^」]+)」/.exec(msg || "");
  const name = m ? m[1] : null;
  const form = $("view-form");
  if (name) {
    for (const g of form.querySelectorAll(".group")) if (firstText(g.querySelector("h3")) === name) return g;
    for (const r of form.querySelectorAll(".opt")) if (firstText(r.querySelector(".opt-name")) === name) return r;
    for (const f of form.querySelectorAll(".field")) if (firstText(f) === name) return f;
  }
  const t = msg || "";
  if (/ケーキとサイズ/.test(t)) return $("sec-size").classList.contains("hidden") ? $("sec-products") : $("sec-size");
  if (/受け取り方|都道府県/.test(t)) return $("fulfill-area");
  if (/お届け時間帯/.test(t)) return $("dtime-area");
  if (/お届け日/.test(t)) return $("sec-date");
  if (/受取時間/.test(t)) return $("slot-area");
  if (/受取日/.test(t)) return $("sec-date");
  if (/お名前/.test(t)) return $("cust-sei");
  if (/フリガナ/.test(t)) return $("cust-sei-kana");
  if (/郵便番号/.test(t)) return $("cust-postal");
  if (/ご住所/.test(t)) return $("cust-address");
  if (/電話/.test(t)) return $("cust-phone");
  if (/メールアドレス/.test(t)) return $("cust-email");
  return null;
}
function showErrorAt(msg) {
  const el = findErrorTarget(msg);
  toast(msg, el ? 6000 : 3200);
  if (!el) return false;
  // 確認画面にいたら入力画面へ戻す（サーバーに弾かれたとき）
  if (!$("view-confirm").classList.contains("hidden")) {
    $("view-confirm").classList.add("hidden");
    $("view-form").classList.remove("hidden");
    $("price-bar").classList.remove("hidden");
  }
  const box = el.closest(".group, .opt, .field, .step") || el;
  box.scrollIntoView({ behavior: "smooth", block: "center" });
  box.classList.remove("error-flash"); void box.offsetWidth; box.classList.add("error-flash");
  setTimeout(() => box.classList.remove("error-flash"), 4000);
  if (el.matches("input, textarea, select")) setTimeout(() => el.focus({ preventScroll: true }), 400);
  return true;
}

$("btn-confirm").onclick = () => {
  if (preSale(state.sel.product)) { toast(`このケーキのご予約は ${saleStartLabel(state.sel.product)} から受け付けます`); return; }
  const err = validate();
  if (err) { trackStuck("confirm_blocked", err); showErrorAt(err); return; }
  renderConfirm();
  if (STAFF_EDIT) renderStaffNotify();
  track("confirm_viewed", { option_count: state.sel.options.size });
  $("view-form").classList.add("hidden");
  $("view-confirm").classList.remove("hidden");
  $("price-bar").classList.add("hidden");
  window.scrollTo({ top: 0 });
};
$("btn-back").onclick = () => {
  $("view-confirm").classList.add("hidden");
  $("view-form").classList.remove("hidden");
  $("price-bar").classList.remove("hidden");
};

function renderConfirm() {
  const s = state.sel;
  const review = requiresReview();
  $("btn-submit").textContent = review && !TRIAL_MODE ? "この内容で見積もりを依頼する" : SUBMIT_LABEL;
  document.querySelector("#view-confirm .preview-note").textContent = review
    ? "追加希望の対応内容と金額をお店が確認します。この送信では予約は確定しません。お見積もりへの承諾後に確定します。"
    : TRIAL_MODE ? "テスト予約です。予約は保存されず、お支払いもありません。"
    : STAFF_MODE ? "内容を確認のうえ登録してください。" : EDIT_MODE ? "内容を確認のうえ変更を確定してください。"
    : isDelivery() ? "「お支払いへ進む」を押すとお支払い画面に進みます。お支払いが済んだ時点でご注文が確定します。"
    : cardRequired() ? "「お支払いへ進む」を押すとお支払い画面に進みます。お支払いが済んだ時点でご予約が確定します。"
    : "この内容で注文すると、ご注文が確定します。";
  if ((isDelivery() || cardRequired()) && !review && !TRIAL_MODE) $("btn-submit").textContent = "お支払いへ進む";
  // 確認画面で止めて「予約したつもり」になる人がいるので、まだ終わっていないことを赤字で出す
  const doneWord = TRIAL_MODE ? "これはお試しのテスト予約です（予約は保存されません）。"
    : review ? "まだお見積もりの依頼は送信されていません。" : STAFF_MODE ? "まだ登録されていません。"
    : EDIT_MODE ? "まだご予約の変更は完了していません。" : isDelivery() ? "まだご注文は完了していません。" : "まだご予約は完了していません。";
  const doneVerb = TRIAL_MODE ? "テスト予約の流れを最後まで確認できます" : review ? "送信されます" : STAFF_MODE ? "登録されます" : EDIT_MODE ? "変更が確定します" : isDelivery() ? "お支払い画面に進みます（お支払いが済むとご注文が確定します）"
    : cardRequired() ? "お支払い画面に進みます（お支払いが済むとご予約が確定します）" : "ご予約が確定します";
  $("confirm-not-done").innerHTML = `${esc(doneWord)}<br>ページの一番下の「${esc($("btn-submit").textContent)}」を押すと、${esc(doneVerb)}。`;
  const rows = [];
  // 見出しが長い行（質問文など）は上下2段に組む＝スマホで値の列が潰れない（2026-10-03）
  const rowCls = (k) => `confirm-row${String(k || "").length > 12 ? " stack" : ""}`;
  const row = (k, v) => rows.push(`<div class="${rowCls(k)}"><span class="k">${esc(k)}</span><span>${esc(v)}</span></div>`);
  row("ケーキ", `${s.product.name} ${s.variant.size_label}`);
  row("価格", basePrice(s.variant) < s.variant.price ? `${yen(basePrice(s.variant))}（ご予約時の価格）` : yen(s.variant.price));
  for (const [id, v] of s.options) {
    const f = findOption(id);
    const price = (f.o.requires_review ? `${optionPrice(f.o) ? '+'+yen(optionPrice(f.o)*v.qty)+'・' : ''}追加希望は別途見積もり` : optionPrice(f.o) ? `+${yen(optionPrice(f.o) * v.qty)}` : "無料") +
      (optionPriceLocked(f.o) ? "・ご予約時の価格" : "");
    const text = (v.text || "").trim() ? `「${v.text.trim()}」` : "";
    row(f.g.name, `${optName(f.o)}${v.qty > 1 ? ` ×${v.qty}` : ""}${text}（${price}）`);
  }
  for (const q of askedQuestions()) {
    const a = normAnswer(s.answers.get(q.id));
    if (q.input_type === "image") {
      if (a.images.length) {
        rows.push(`<div class="${rowCls(q.label)}"><span class="k">${esc(q.label)}</span>` +
          `<span class="confirm-thumbs">` +
          a.images.map((x) => `<span class="confirm-thumb"><img src="${esc(slotImageSrc(x))}" alt="">` +
            ((x.note || "").trim() ? `<span class="cap">${esc((x.note || "").trim())}</span>` : "") +
            `</span>`).join("") + `</span></div>`);
      }
      continue;
    }
    let v = a.text || "";
    if (a.choiceIds.length) {
      v = a.choiceIds.map((cid) => {
        const c = q.common_question_choices.find((x) => x.id === cid);
        return c ? c.label + (c.price_delta ? `（+${yen(c.price_delta)}）` : "") : "";
      }).filter(Boolean).join("、");
    }
    if (v && q.input_type === "date") {
      const date = parseIsoDate(v);
      if (date) v = `${date.year}年${date.month}月${date.day}日`;
      row(q.label, v);
    } else if (v && q.input_type === "palette") {
      const c = q.common_question_choices.find((x) => x.id === a.choiceIds[0]);
      const hex = /^#[0-9A-Fa-f]{6}$/.test(c?.color_hex || "") ? c.color_hex : null;
      rows.push(`<div class="${rowCls(q.label)}"><span class="k">${esc(q.label)}</span><span>${hex ? `<i class="answer-swatch" style="background:${hex}" aria-hidden="true"></i>` : ""}${esc(v)}</span></div>`);
    } else if (v && isColorQuestionType(q.input_type)) {
      rows.push(`<div class="${rowCls(q.label)}"><span class="k">${esc(q.label)}</span><span>${answerValueHtml(v)}</span></div>`);
    } else if (v) row(q.label, v);
  }
  if (isDelivery()) {
    const sp = shipPayload();
    row("受け取り方", "配送");
    row("お届け日", `${fmtJpDate(s.deliveryDate)} ${s.deliveryTime}`);
    row("お届け先", `〒${sp.postal_code} ${sp.prefecture}${sp.address}　${sp.name} 様（${sp.phone}）`);
    if ((deliverySettings()?.note || "").trim()) row("配送について", deliverySettings().note.trim());
  } else {
    const [y, m, d] = s.date.split("-");
    row("受取日時", `${y}年${+m}月${+d}日 ${s.slot.label}`);
    if ((state.tenant.pickup_note || "").trim()) row("受取時間について", state.tenant.pickup_note.trim());
  }
  row("お名前", `${$("cust-sei").value.trim()} ${$("cust-mei").value.trim()}`);
  const kana = `${$("cust-sei-kana").value.trim()} ${$("cust-mei-kana").value.trim()}`.trim();
  if (kana || !STAFF_MODE) row("フリガナ", kana);
  row("お電話", $("cust-phone").value.trim());
  row("メール", $("cust-email").value.trim() ||
    (STAFF_MODE ? "（なし・確認メールは送られません）" : ""));
  if ($("cust-address") && $("cust-address").value.trim())
    row("ご住所", `${$("cust-postal").value.trim()} ${$("cust-address").value.trim()}`.trim());
  if (isDelivery()) row("送料", yen(shippingFee()));
  row("お支払い", isDelivery() ? review ? "事前のお支払い（お見積もりの承諾後に、ご予約の確認ページからお支払いいただきます）"
    : "事前のお支払い（このあとお支払い画面に進みます。30分以内にお支払いがないと、ご注文は取り消されます）"
    : cardRequired() ? (review ? "事前のお支払い（お見積もりの承諾後に、ご予約の確認ページからお支払いいただきます）"
      : "事前のお支払い（このあとお支払い画面に進みます。30分以内にお支払いがないと、ご予約は取り消されます）")
    : payChoice() !== "card" ? "店頭でのお支払い"
    : review ? "事前のお支払い（お見積もりの承諾後に、ご予約の確認ページからお支払いいただけます）"
    : "事前のお支払い（このあとお支払い画面に進みます）");
  rows.push(`<div class="confirm-row total"><span class="k">${review ? "選択分（税込・仮）" : "合計（税込）"}</span><span>${yen(currentTotal())}</span></div>`);
  $("confirm-detail").innerHTML = rows.join("");
  $("cancel-policy").textContent = productCancelPolicy();
  // 特商法の表記。店が設定していれば確認画面に折りたたみで出す（未設定なら丸ごと非表示）
  const toku = (state.tenant.tokushoho?.text || "").trim();
  $("tokushoho-text").textContent = toku;
  $("tokushoho-box").classList.toggle("hidden", !toku);
}

$("btn-submit").onclick = async () => {
  if (EDITOR_PREVIEW) { toast("プレビューでは予約を送信できません"); return; }
  const btn = $("btn-submit");
  if (btn.disabled) return;
  btn.disabled = true;
  btn.textContent = "送信中…";
  $("submit-error").classList.add("hidden");
  try {
    const s = state.sel;
    let pending = RETRY_ENABLED ? retryStore().pending() : null;
    const previewId = pending ? null : await uploadOrderPreview();
    let payload = pending?.payload;
    if (!payload) payload = {
      p: {
        tenant_id: state.tenant.id,
        product_id: s.product.id,
        variant_id: s.variant.id,
        quantity: EDIT_MODE && EDIT_ORDER?.quantity > 1 ? EDIT_ORDER.quantity : 1,   // 変更は元の数量を保つ
        ...(isDelivery()
          ? { fulfillment: "delivery", delivery_date: s.deliveryDate, delivery_time: s.deliveryTime, ship: shipPayload() }
          : { pickup_date: s.date, pickup_slot_id: s.slot.id }),
        customer: {
          name: `${$("cust-sei").value.trim()} ${$("cust-mei").value.trim()}`,
          kana: `${$("cust-sei-kana").value.trim()} ${$("cust-mei-kana").value.trim()}`,
          phone: $("cust-phone").value.trim(),
          email: $("cust-email").value.trim(),
          postal_code: $("cust-postal") ? $("cust-postal").value.trim() || null : null,
          address: $("cust-address") ? $("cust-address").value.trim() || null : null,
        },
        payment_method: "store",
        // 事前にカードを選んだ印（確認メールの「お支払い」の行を変える。支払いそのものは予約のあと）
        ...(payChoice() === "card" ? { prepay: true } : {}),
        preview_id: previewId,
        options: [...s.options].map(([option_id, v]) => ({
          option_id, quantity: v.qty, text: (v.text || "").trim() || null,
        })),
        // 非表示になった質問の残骸は送らない。チェックボックスは選んだ数だけ行を作る
        answers: (() => {
          const asked = new Set(askedQuestions().map((q) => q.id));
          const out = [];
          for (const [question_id, raw] of s.answers) {
            if (!asked.has(question_id)) continue;
            const a = normAnswer(raw);
            // 画像の回答（仮置きのid。成立した時点でサーバー側が注文と質問に紐づける）
            const imgs = a.images.filter((x) => x.id)
              .map((x) => ({ id: x.id, note: (x.note || "").trim() || null }));
            if (imgs.length) {
              out.push({ question_id, answer_text: null, choice_id: null, images: imgs });
            } else if (a.choiceIds.length) {
              for (const choice_id of a.choiceIds) out.push({ question_id, answer_text: null, choice_id });
            } else if ((a.text || "").trim()) {
              out.push({ question_id, answer_text: a.text.trim(), choice_id: null });
            }
          }
          return out;
        })(),
      },
    };
    if (RETRY_ENABLED && !pending) {
      pending = retryStore().begin(payload, isDelivery() ? `配送（お届け ${s.deliveryTime}）` : s.slot.label);
      payload = pending.payload;
    }
    const r = STAFF_EDIT
      ? await staffReplaceOrder(payload.p)
      : EDIT_MODE
      ? await rpc("fn_manage_replace", { p_token: EDIT_TOKEN, p: payload.p })
      : STAFF_MODE
        ? await staffPlaceOrder(payload.p)
        : await rpc("fn_place_order", payload);
    if (!r.ok) {
      // A business rejection is definitive; transport errors remain pending.
      if (RETRY_ENABLED && r.code !== "request_conflict") retryStore().clear();
      // 満員：時間（日付）を選び直してもらう。代行登録は店が確認して強行できるので従来どおり
      if (r.code === "capacity" && !STAFF_MODE && state.sel.date) { await handleCapacityRejection(r); return; }
      const why = r.message || (EDIT_MODE ? "ご変更を受け付けられませんでした" : "ご注文を受け付けられませんでした");
      trackStuck("order_rejected", why, r.code);
      throw new Error(why);
    }

    // 確認メールの送信をキック（失敗しても注文は成立済みなので握りつぶす）
    if (!TRIAL_MODE) fetch(`${CONFIG.url}/functions/v1/send-order-emails`, {
      method: "POST",
      headers: { apikey: CONFIG.anonKey, Authorization: `Bearer ${CONFIG.anonKey}` },
    }).catch(() => {});
    track("order_placed", { option_count: s.options.size, amount: r.total_amount });
    if (EDIT_MODE) {
      $("view-done").querySelector("h2").textContent = "ご予約内容を変更しました";
    }
    if (STAFF_MODE) {
      $("view-done").querySelector("h2").textContent = STAFF_EDIT ? "ご予約内容を変更しました" : "予約を登録しました";
      $("view-done").querySelector(".done-emoji").textContent = "📞";
    }
    $("done-number").textContent = `No.${r.order_number}`;
    $("done-total").textContent = yen(r.total_amount);
    const [y, m, d] = (payload.p.pickup_date || payload.p.delivery_date).split("-");
    const slotText = pending?.slotLabel || s.slot?.label || "";   // 配送のテスト予約には受取時間が無い
    $("done-pickup").textContent =
      `${y}年${+m}月${+d}日 ${slotText} に${state.tenant.name}でお渡しします。` +
      (STAFF_EDIT ? (r.notified ? "「確認済」のまま変更しました。お客様に変更のご案内をお送りします。"
                               : "「確認済」のまま変更しました（お客様へのご案内は送っていません）。")
       : EDIT_MODE ? "変更後の内容で確認メールをお送りします。"
       : STAFF_MODE ? ($("cust-email").value.trim()
           ? "「確認済」で登録し、お客様に確認メールをお送りします。"
           : "「確認済」で登録しました（メール未記入のため確認メールは送られません）。")
       : "ご予約は完了しています。");
    if (TRIAL_MODE) {
      $("view-done").querySelector("h2").textContent = "テスト予約を確認しました";
      $("done-number").textContent = "テスト（保存なし）";
      $("done-pickup").textContent = "この内容で予約できることを確認しました。実予約・メール・LINEは作成されていません。";
    }
    if (r.review_state === "requested" && !TRIAL_MODE) {
      $("view-done").querySelector("h2").textContent = "追加希望を受け付けました（予約未確定）";
      // まだ予約は確定していないので、お祝いの🎉は出さない（2026-10-28 まりほ指摘）
      $("view-done").querySelector(".done-emoji").classList.add("hidden");
      $("done-total").textContent = yen(r.total_amount) + "［選択分・追加希望分は未確定］";
      if (r.card_required) $("done-total").parentElement.lastChild.textContent = "（お見積もりの承諾後に事前のお支払い）";
      $("done-pickup").textContent = `${y}年${+m}月${+d}日 ${slotText} の受取希望として受け付けました。対応内容と金額をご案内します。専用ページで承諾すると予約が確定します。`;
      if (payload.p.delivery_date) {   // 配送のフルオーダー（2026-12-30）
        $("done-total").textContent = yen(r.total_amount) + "［選択分と送料・追加希望分は未確定］";
        $("done-total").parentElement.lastChild.textContent = "（お見積もりの承諾後に事前のお支払い）";
        $("done-pickup").textContent = `${fmtJpDate(payload.p.delivery_date)} ${payload.p.delivery_time} のお届け希望として受け付けました。対応内容と金額（送料込み）をご案内します。専用ページで承諾すると予約が確定し、お支払いに進めます。`;
      }
    }
    if (r.payment_required && !TRIAL_MODE) {   // テスト予約は保存されないので支払いの案内を出さない
      // 配送・カード払いのみの店：お支払いが済むまで予約は確定しない。予約確認ページ経由でカードのお支払い画面へ
      $("view-done").querySelector("h2").textContent = "お支払いに進んでください";
      $("view-done").querySelector(".done-emoji").textContent = "💳";
      if (payload.p.delivery_date) {
        $("done-total").parentElement.lastChild.textContent = "（送料込み・事前のお支払い）";
        $("done-pickup").textContent = `${fmtJpDate(payload.p.delivery_date)} ${payload.p.delivery_time} のお届けで承りました。` +
          "30分以内にお支払いいただくと、ご注文が確定し確認メールをお送りします。お支払いがない場合、ご注文は自動で取り消されます。";
      } else {
        $("done-total").parentElement.lastChild.textContent = "（事前のお支払い）";
        $("done-pickup").textContent = `${y}年${+m}月${+d}日 ${slotText} の受取で承りました。` +
          "30分以内にお支払いいただくと、ご予約が確定し確認メールをお送りします。お支払いがない場合、ご予約は自動で取り消されます。";
      }
    }
    // 予約が成立したお客様には、メールを待たなくてよいことをはっきり伝える（2026-11-18 まりほ：
    // 「メールが届かない、スクショはある」の問い合わせが続いた。これまでは「確認のご連絡をお待ちください」だった）
    if (!STAFF_MODE && !EDIT_MODE && !TRIAL_MODE && r.review_state !== "requested" && !r.payment_required && !$("done-mail-note")) {
      const mn = document.createElement("p");
      mn.className = "small";
      mn.id = "done-mail-note";
      mn.textContent = "確認メールが届かない場合は、迷惑メールフォルダをご確認の上、ご連絡ください。";
      $("done-pickup").after(mn);
    }
    $("view-confirm").classList.add("hidden");
    if (!EDIT_MODE && !STAFF_MODE) clearSavedState();
    if (STAFF_MODE && !$("done-staff-back")) {
      const back = document.createElement("p");
      back.id = "done-staff-back";
      back.innerHTML = `<a href="admin/">← 管理画面に戻る</a>　` +
        (STAFF_EDIT ? "" : `<a href="?shop=${encodeURIComponent(CONFIG.shop)}&staff=1">続けてもう1件登録する</a>`);
      $("view-done").querySelector(".done-box").appendChild(back);
    }
    // 変更・キャンセル用の専用リンク（確認メールにも同じものが載る）
    if (!STAFF_MODE && r.manage_token && !$("done-manage-link")) {
      const p2 = document.createElement("p");
      p2.className = "small";
      p2.id = "done-manage-link";
      p2.innerHTML = `${r.review_state === 'requested' ? '依頼内容・お見積もりの確認は' : 'ご予約の変更・キャンセルは'}<a href="manage.html?t=${encodeURIComponent(r.manage_token)}">こちらのページ</a>から（確認メールにも同じリンクが届きます）`;
      $("view-done").querySelector(".done-box").appendChild(p2);
    }
    // Squareでの事前払い（任意・2026-10-02）。払う処理は予約確認ページに寄せ、?pay=1 でそのまま支払い画面へ進む
    if (!STAFF_MODE && !TRIAL_MODE && !EDIT_MODE && r.manage_token && prepayOffered() && !r.payment_required &&
        r.review_state !== "requested" && r.total_amount >= 50 && prepayDateOk() && !$("done-prepay")) {
      const div = document.createElement("div");
      div.id = "done-prepay";
      div.className = "done-prepay";
      div.innerHTML =
        `<a class="btn-primary" href="manage.html?t=${encodeURIComponent(r.manage_token)}&pay=1">事前にお支払いする（任意）</a>` +
        `<p class="small">ご希望の方だけ。お支払いがなければ、受取の際に店頭でお支払いください。受取日の前日までなら、あとでご予約の確認ページからもお支払いいただけます。</p>`;
      $("view-done").querySelector(".done-box").appendChild(div);
    }
    // LINE通知の案内（店側でONのときだけ。メールは変わらず届く。代行登録では出さない）
    if (!STAFF_MODE && r.manage_token && state.tenant.line_notify_enabled && !$("done-line-link")) {
      const div = document.createElement("div");
      div.id = "done-line-link";
      div.className = "line-invite";
      div.innerHTML =
        `<a class="line-btn" href="${CONFIG.url}/functions/v1/line-link?t=${encodeURIComponent(r.manage_token)}">` +
        `LINEで通知を受け取る</a>` +
        `<p class="small">ご予約の控えやお知らせがLINEにも届きます（メールも変わらず届きます）</p>`;
      $("view-done").querySelector(".done-box").appendChild(div);
    }
    $("view-done").classList.remove("hidden");
    $("view-form").classList.add("hidden");
    if (RETRY_ENABLED) retryStore().clear();
    window.scrollTo({ top: 0 });
    // 事前にカードを選んだ人は、そのまま支払い画面へ（予約はもう成立している）。
    // 自動で移るのは1回だけ。Squareからブラウザの「戻る」でこの画面に戻ってきたときに、
    // また自動で飛ぶとSquareの認証コード（SMS）が送り直されるため（2026-10-03 まりほ指摘・iPhone）。
    // 戻ってきた人には「事前にカードでお支払いする」のボタンだけを出す。
    if (r.payment_required && r.manage_token && !$("done-prepay")) {
      const div = document.createElement("div");
      div.id = "done-prepay";
      div.className = "done-prepay";
      div.innerHTML = `<a class="btn-primary" href="manage.html?t=${encodeURIComponent(r.manage_token)}&pay=1">お支払いへ進む</a>`;
      $("view-done").querySelector(".done-box").appendChild(div);
    }
    if ((payChoice() === "card" || r.payment_required) && r.manage_token && r.review_state !== "requested" && r.total_amount > 0) {
      const link = $("done-prepay")?.querySelector("a");
      const label = link?.textContent;
      if (prepayAutoOnce(r.order_number)) {
        if (link) link.textContent = "お支払い画面に移動しています…";
        setTimeout(() => {
          if (link) link.textContent = label;   // 戻ってきたとき（ページの復元）は元のボタンに戻っている
          location.href = `manage.html?t=${encodeURIComponent(r.manage_token)}&pay=1`;
        }, 800);
      }
    }
  } catch (e) {
    let uncertain = false;
    try { uncertain = RETRY_ENABLED && !!retryStore().pending(); } catch { /* storage error */ }
    $("submit-error").textContent = uncertain
      ? "送信が完了しませんでした。もう一度ボタンを押してください。"
      : e.message;
    $("submit-error").classList.remove("hidden");
    // サーバーが「どの欄か」を名指しで弾いたときは、入力画面のその欄まで戻る（文だけ残しても直せないため）
    if (!uncertain) showErrorAt(e.message);
  } finally {
    btn.disabled = false;
    let pending = false;
    try { pending = RETRY_ENABLED && !!retryStore().pending(); } catch { /* storage unavailable */ }
    btn.textContent = pending ? "もう一度送信する" : requiresReview() && !TRIAL_MODE ? "この内容で見積もりを依頼する"
      : (isDelivery() || cardRequired()) && !TRIAL_MODE ? "お支払いへ進む" : SUBMIT_LABEL;
    $("btn-back").disabled = pending;
  }
};

load().catch((e) => {
  console.error(e);
  // お客様には「何が起きたか」と「どうすればいいか」だけを出す（2026-10-02）
  $("shop-name").textContent = "ただいま予約ページを表示できません";
  const box = document.createElement("div");
  box.className = "load-error";
  box.innerHTML = `<p>少し時間をおいてから、もう一度開いてください。</p>
    <p><button type="button" class="btn-primary">もう一度読み込む</button></p>`;
  box.querySelector("button").addEventListener("click", () => location.reload());   // インラインの onclick は使わない（CSP対応）
  const form = $("view-form");
  if (form) { form.replaceChildren(box); form.classList.remove("hidden"); }
});

/* ---------- 見た目（tenants.theme） ----------
 * 形：{ accent, type:'maru'|'kaku'|'min', logo_url, sub, adv:{bg,ink,boxbg,box,line,on,sel,selbox,selink} }
 * adv に無い色は styles.css の自動値（基調色から計算）が使われる。
 * 旧形式 { primary } は accent として読む。 */
const THEME_ADV_KEYS = ["bg", "ink", "boxbg", "box", "line", "on", "sel", "selbox", "selink"];
function applyTheme(th) {
  th = th || {};
  const root = document.documentElement;
  const accent = th.accent || th.primary || null;
  if (accent) root.style.setProperty("--accent", accent); else root.style.removeProperty("--accent");
  const adv = th.adv || {};
  for (const k of THEME_ADV_KEYS) {
    if (adv[k]) root.style.setProperty("--" + k, adv[k]); else root.style.removeProperty("--" + k);
  }
  root.classList.remove("type-maru", "type-kaku", "type-min");
  if (th.type) root.classList.add("type-" + th.type);
  const logo = document.getElementById("shop-logo"), name = document.getElementById("shop-name");
  if (logo && name) {
    if (safeImageUrl(th.logo_url)) { logo.src = safeImageUrl(th.logo_url); logo.classList.remove("hidden"); name.classList.add("hidden"); }
    else { logo.classList.add("hidden"); name.classList.remove("hidden"); }
  }
  const sub = document.getElementById("shop-sub");
  if (sub) sub.textContent = th.sub || "オーダーケーキのご予約";
}
// 管理画面「設定 › 見た目」の見本用：保存前の設定を受け取ってその場で反映（同一オリジンのみ）
window.addEventListener("message", (e) => {
  if (e.origin !== location.origin) return;
  if (e.data && e.data.type === "pokke-theme") applyTheme(e.data.theme);
});

/* ---------- 見出しの番号（1〜）を、いま出ている手順だけで上から振り直す（2026-10-03 点検指摘） ----------
 * 「ご記入欄」（#sec-questions）は質問の作り直し（cb0dcfd）以降、質問をケーキの内容の中に並べるため出ない。
 * 「ケーキの内容」（#sec-groups）も選択肢・質問の無い商品では出ない。HTMLの番号のままだと
 * 「1,2,3,5」のように飛ぶので、見えている手順を数え直す。
 * ただし「ケーキの内容」は受取日を選ぶまで隠しているだけ（中身はある）のときも数に入れる。
 * そうしないと受取日を選んだ瞬間に下の「お客様情報」の番号が 4→5 と変わってしまう。
 * 表示の切り替えは app.js のあちこち（選択・リセット・変更モード・見本表示）で起きるので、
 * 呼び忘れが出ないよう、手順の class の変化と「ケーキの内容」の中身の変化を見張って振り直す。 */
function stepPending(sec) {
  if (sec.id !== "sec-groups") return false;
  const date = $("sec-date");
  return !!date && !date.classList.contains("hidden") && !contentReady() &&
    !!$("group-list")?.querySelector("[data-question-key]");
}
function renumberSteps() {
  let n = 0;
  for (const sec of document.querySelectorAll("#view-form .step")) {
    const no = sec.querySelector(".step-no");
    if (!no) continue;
    if (sec.classList.contains("hidden") && !stepPending(sec)) continue;
    const label = String(++n);
    if (no.textContent !== label) no.textContent = label;
  }
}
(() => {
  const steps = document.querySelectorAll("#view-form .step");
  if (!steps.length || typeof MutationObserver !== "function") return;
  const observer = new MutationObserver(renumberSteps);
  steps.forEach((sec) => observer.observe(sec, { attributes: true, attributeFilter: ["class"] }));
  const groups = $("group-list");
  if (groups) observer.observe(groups, { childList: true });
  renumberSteps();
})();

/* 携帯会社のメールアドレスには、その場で注意を出す（入力は止めない）。
 * 2026-11-18 oyatsupokke のクリスマス受付：確認メールは送信済みなのに、au・ソフトバンク・ワイモバイルの
 * お客様から「届かない」の問い合わせが続いた。店の画面（STAFF_MODE）では出さない */
const CARRIER_MAIL = /@(?:[a-z0-9-]+\.)*(?:docomo\.ne\.jp|ezweb\.ne\.jp|au\.com|softbank\.ne\.jp|i\.softbank\.jp|vodafone\.ne\.jp|ymobile\.ne\.jp|ymail\.ne\.jp|y-mobile\.ne\.jp|emobile\.ne\.jp|emnet\.ne\.jp|uqmobile\.jp|rakumail\.jp|disney\.ne\.jp|willcom\.com|pdx\.ne\.jp)$/i;
function paintCarrierMailNote() {
  const note = $("carrier-mail-note");
  if (!note) return;
  note.classList.toggle("hidden", STAFF_MODE || !CARRIER_MAIL.test($("cust-email").value.trim()));
}
$("cust-email")?.addEventListener("input", paintCarrierMailNote);
$("cust-email")?.addEventListener("change", paintCarrierMailNote);

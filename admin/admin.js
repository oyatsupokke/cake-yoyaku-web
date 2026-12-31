/* =====================================================================
 * 管理画面 v1（店頭・厨房・設定）
 * - 認証: Supabase Auth（メール+パスワード）。RLSによりログインスタッフの
 *   自店データのみ読める・書ける（テナント分離はDB層で強制）
 * - 受取リスト: 状態管理（未確認→確認済／キャンセル）。旧状態は確認済として表示。
 * - 厨房: 商品×サイズの製造集計＋製造カード＋印刷帳票
 * - 設定: 1日上限・臨時休業・商品の公開切替
 * ===================================================================== */

const CONFIG = {
  url: "https://teqqbcsxiknwttiftzel.supabase.co",
  anonKey: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InRlcXFiY3N4aWtud3R0aWZ0emVsIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODQ5MDU0ODEsImV4cCI6MjEwMDQ4MTQ4MX0.KpNEUy0s4k8XGJAImdDSVpEVFVfYBdyLWcaZQMYAxDw",
};

const $ = (id) => document.getElementById(id);
const yen = (n) => "¥" + n.toLocaleString("ja-JP");
// DB由来の文字列は、顧客入力・店舗設定とも必ずエスケープしてからHTMLに入れる。
// 管理画面のセッションはlocalStorageにあるため、stored XSSは店舗アカウント乗っ取りに直結する。
const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (ch) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
})[ch]);
const answerValueHtml = (value) => {
  const text = String(value ?? "");
  const match = /^(#[0-9A-Fa-f]{6})(／連動：同色)?(?:／補足：([^\n]{1,200}))?$/.exec(text);
  const shown = match ? match[1]+(match[2]?'／連動する装飾も同色':'')+(match[3]?`／補足：${match[3]}`:'') : text;
  return match
    ? `<i class="answer-swatch" style="background:${match[1]}" aria-hidden="true"></i>${esc(shown)}`
    : esc(text);
};
const STATUS = {
  new: "未確認", confirmed: "確認済", in_production: "確認済",
  completed: "確認済", canceled: "キャンセル",
};
const REVIEW = {requested:"追加希望・確認待ち",quoted:"見積もり・承諾待ち",accepted:"追加希望・承諾済み"};
const reviewPending = o => ['requested','quoted'].includes(o.review_state);
// 配送・店頭受取の「カード払いのみ」の店の、注文直後の支払い待ち（払われると確定・30分で自動取り消し）。確認済にするのは払われてから
const awaitingPay = o => o.payment_status !== "paid" && (o.fulfillment === "delivery" || o.card_required) && !!o.payment_due_at;
// コンビニ払い・銀行振込を選んで入金待ちの支払い（2026-12-08）。無ければ null
const laterPay = o => o.status === "canceled" || o.payment_status === "paid" ? null
  : (o.order_payments || []).find((p) => p.status === "pending" && p.awaiting_since) || null;
const LATER_NAME = { konbini: "コンビニ", bank_transfer: "銀行振込" };
const laterPayText = (p) => {
  const d = p.later_pay_by ? new Date(p.later_pay_by) : null;
  return `入金待ち（${LATER_NAME[p.method] || "後払い"}${d && !isNaN(d) ? `・${d.getMonth() + 1}/${d.getDate()}まで` : ""}）`;
};
const laterPayBadge = (o) => {
  const p = laterPay(o);
  const required = o.fulfillment === "delivery" || o.card_required;
  return p ? `<span class="status-badge st-unpaid" title="お客様が${LATER_NAME[p.method] || "後払い"}を選びました。${o.payment_due_at ? "期限までに入金があると確定します（期限を過ぎると自動で取り消し）" : required ? "入金があると支払い済みになります（期限を過ぎたら、お客様が確認ページから払い直します）" : "期限までに入金がなければ店頭払いのままです"}">${esc(laterPayText(p))}</span>` : "";
};

const state = { session: null, tenantId: null, tenantName: "", date: null, orders: [], tab: "calendar",
  // お客様へのメール文面（設定タブ）。編集中の種類と、種類ごとの下書き
  mailKind: "customer", mailCh: "mail", formUrl: "", mailTexts: {}, mailLight: null, mailBound: false };

function toast(msg) {
  const t = $("toast");
  t.textContent = msg;
  t.classList.remove("hidden");
  t.style.opacity = 1;
  clearTimeout(t._h);
  t._h = setTimeout(() => { t.style.opacity = 0; setTimeout(() => t.classList.add("hidden"), 400); }, 2600);
}

/* ---------- 入力欄をスクロールから守る（2026-09-06） ----------
 * ブラウザの仕様で、数値・日時の入力欄はフォーカスされているとホイールで値が変わる。
 * 空の datetime-local はそれだけで「いまの日時」が入る。
 * 実際に本番で「受付開始」に身に覚えのない日時（保存の86秒前・秒は00）が入っていた。
 * 価格や台数でも同じ事故が起きるので、ホイールが来たらフォーカスを外して値を守る。 */
const SPINNABLE = /^(number|date|datetime-local|time|month|week)$/;
document.addEventListener("wheel", (e) => {
  const el = document.activeElement;
  if (!el || el !== e.target || !SPINNABLE.test(el.type)) return;
  e.preventDefault();   // 値を動かさない（passiveだと止められないので、この監視は非passive）
  el.blur();
  // 日付欄はblurしても中の桁にフォーカスが残る（Chrome）。
  // そのままだとページが動かず固まって見えるので、代わりに自分でスクロールする
  if (document.activeElement === el) window.scrollBy(0, e.deltaY);
}, { passive: false });

/* ---------- 認証 ---------- */
function saveSession(s) { localStorage.setItem("pokke_admin_session", JSON.stringify(s)); state.session = s; }
function loadSession() {
  try { state.session = JSON.parse(localStorage.getItem("pokke_admin_session")); } catch { state.session = null; }
}
async function login(email, password) {
  const res = await fetch(`${CONFIG.url}/auth/v1/token?grant_type=password`, {
    method: "POST",
    headers: { apikey: CONFIG.anonKey, "Content-Type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  const body = await res.json();
  if (!res.ok) throw new Error(body.error_description || body.msg || "ログインに失敗しました");
  saveSession(body);
}
async function refreshSession() {
  if (!state.session?.refresh_token) return false;
  const res = await fetch(`${CONFIG.url}/auth/v1/token?grant_type=refresh_token`, {
    method: "POST",
    headers: { apikey: CONFIG.anonKey, "Content-Type": "application/json" },
    body: JSON.stringify({ refresh_token: state.session.refresh_token }),
  });
  if (!res.ok) return false;
  saveSession(await res.json());
  return true;
}
function logout() {
  if (typeof resetReports === "function") resetReports();
  localStorage.removeItem("pokke_admin_session");
  state.session = null;
  showLogin();
}

/* ---------- API（自動リフレッシュ付き） ---------- */
async function api(method, path, body, opts = {}) {
  const doFetch = () => fetch(CONFIG.url + path, {
    method,
    headers: {
      apikey: CONFIG.anonKey,
      Authorization: `Bearer ${state.session.access_token}`,
      "Content-Type": "application/json",
      Prefer: opts.prefer || "return=representation",
    },
    body: body != null ? JSON.stringify(body) : undefined,
  });
  let res = await doFetch();
  if (res.status === 401 && await refreshSession()) res = await doFetch();
  if (res.status === 401) { showLogin(); throw new Error("再ログインしてください"); }
  if (!res.ok) throw new Error(`API ${res.status}: ${await res.text()}`);
  const t = await res.text();
  const data = t ? JSON.parse(t) : null;
  const table = path.match(/^\/rest\/v1\/([a-z_]+)(?:\?|$)/)?.[1];
  if (method === "DELETE" && table && Array.isArray(data)) {
    const ids = data.map(row => row.id);
    drafts.forget(table, ids);
    state.fields = state.fields.filter(f => f.table !== table || !ids.includes(f.id));
  }
  return method === "GET" && table ? drafts.overlay(table, data) : data;
}

/* ---------- 画面切替 ---------- */
function showLogin() {
  $("view-login").classList.remove("hidden");
  $("view-app").classList.add("hidden");
}
async function showApp() {
  const tu = await api("GET", "/rest/v1/tenant_users?select=tenant_id");
  if (!tu.length) { toast("店舗が紐付いていません"); logout(); return; }
  state.tenantId = tu[0].tenant_id;
  const t = await api("GET",
    `/rest/v1/tenants?id=eq.${state.tenantId}&select=id,name,subdomain,billing_status,trial_ends_at,theme,reservation_plan,first_paid_at,billing_term,billing_period_end,billing_cancel_at_period_end`);
  state.tenantName = t[0]?.name || "";
  // 管理画面の基調色は店の色（見出し・選んだタブ・保存ボタン）。無ければ admin.css の既定色
  const accent = t[0]?.theme?.accent || t[0]?.theme?.primary;
  if (accent) document.documentElement.style.setProperty("--accent", accent);
  state.subdomain = t[0]?.subdomain || "";
  $("admin-shop-name").textContent = `${state.tenantName}｜管理`;
  // 電話予約の代行登録：お客様フォームを代行モードで開く（同じログインを使う）
  const staffBtn = $("btn-staff-order");
  if (staffBtn) staffBtn.onclick = () => {
    window.open(`../?shop=${encodeURIComponent(state.subdomain)}${state.billingStatus === "setup_trial" ? "&trial=1" : "&staff=1"}`, "_blank");
    $("admin-body").classList.remove("menu-open");
    $("menu-btn").setAttribute("aria-expanded", "false");
  };
  renderBillingBanner(t[0]);
  // Stripe口座の確認のお願い・停止（2026-11-25）。列が無い古いDBでも画面は止めない
  api("GET", `/rest/v1/tenants?id=eq.${state.tenantId}&select=reservation_plan,stripe_account_id,stripe_charges_enabled,stripe_requirements`)
    .then((r) => renderStripeAlert(r[0])).catch(() => {});
  loadKitchenBreakdown();
  // 運営者だけ「運営：店舗一覧」を出す。確かめられなければ出さないだけ（画面は止めない）
  $("operator-link")?.classList.add("hidden");
  api("POST", "/rest/v1/rpc/fn_is_platform_operator", {})
    .then(isOperator => $("operator-link")?.classList.toggle("hidden", isOperator !== true))
    .catch(() => $("operator-link")?.classList.add("hidden"));
  $("view-login").classList.add("hidden");
  $("view-app").classList.remove("hidden");
  setDate(new Date());
  loadSettings();
  window.Onboarding?.refresh();
  // 独立した商品設定ページからも、選んだ管理画面へ直接戻れる。
  const requestedTab = new URLSearchParams(location.search).get("tab");
  if (state.tab === "calendar") window.OrderCalendar?.open();
  if (["calendar", "pickup", "kitchen", "reports", "settings", "design", "support", "account", "billing"].includes(requestedTab)) {
    // 旧「製造ケーキ一覧」へのリンクも、統合後の「予約・製造」を開く。
    const tab = requestedTab === "kitchen" ? "pickup" : requestedTab;
    document.querySelector(`.tab[data-tab="${tab}"]`)?.click();
  }
}

/* ---------- 課金状態バナー（SaaS） ---------- */
async function callBillingFn(name, body) {
  const res = await fetch(`${CONFIG.url}/functions/v1/${name}`, {
    method: "POST",
    headers: { apikey: CONFIG.anonKey, Authorization: `Bearer ${state.session.access_token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body || {}),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json.url) throw new Error(json.error || "処理に失敗しました");
  location.href = json.url;
}
// 支払いの間隔（Standardの半年・年間まとめ払い・2026-10-26）
const TERM_NAMES = { month: "月払い", half: "半年契約", year: "年間契約" };
const TERM_PRICES = { half: "半年ごとに28,080円（税込・一括）", year: "1年ごとに53,760円（税込・一括）" };
const checkoutTerm = () => $("billing-term")?.classList.contains("hidden") ? "month"
  : document.querySelector('input[name="billing-term"]:checked')?.value || "month";
const startCheckout = () => callBillingFn("create-checkout-session", { term: checkoutTerm() });
document.querySelectorAll('input[name="billing-term"]').forEach((input) =>
  input.addEventListener("change", () => renderBillingBanner(state.billingTenant)));
function renderBillingBanner(t) {
  const el = $("billing-banner");
  if (!el || !t) return;
  state.billingTenant = t;
  const status = t.billing_status || "exempt";
  state.billingStatus = status;
  const lite=t.reservation_plan==='lite';
  const amount=lite?'1,980':'4,980';
  // 初回割引は初めての契約ならいつでも（2026-10-22 受付開始まで無料に切り替え）
  const intro=lite&&!t.first_paid_at&&!['active','trialing','past_due','exempt'].includes(status);
  const priceText=intro?'最初の３か月は月額1,480円（税込）、４か月目から月額1,980円（税込）':`月額${amount}円（税込）`;
  const planName=lite?'Lite':'Standard';
  const canCheckout=["setup_trial", "none", "canceled", "incomplete_expired"].includes(status);
  $("billing-term").classList.toggle("hidden", lite || !canCheckout);
  const term=checkoutTerm();
  const termText=TERM_PRICES[term]||priceText;
  // お試し中は金額を説明文に出し、ボタンは短く（スマホで1行に収める）
  $('btn-billing-page-checkout').textContent=status==='setup_trial'?`${planName}で有料契約へ進む`:`有料契約へ（${termText}）`;
  renderLiteUsage(t);
  globalThis.ReservationUpgrade?.render(t);
  globalThis.TrialPlan?.render(t);
  const labels = { setup_trial: "お試し中（受付開始まで無料）", exempt: "課金対象外", none: "お支払い未登録", trialing: "無料トライアル中", active: "ご契約中", past_due: "お支払いの確認が必要です", unpaid: "未払いのため利用停止中", canceled: "解約済み", incomplete: "お支払い手続き中", incomplete_expired: "お支払い手続きの期限切れ", paused: "ご契約を一時停止中" };
  const contractTerm = t.billing_term && t.billing_term !== "month" ? `（${TERM_NAMES[t.billing_term]}）` : "";
  $("billing-page-status").textContent = status === "active" ? `${lite ? "Lite" : "Standard"}${contractTerm}でご契約中` : labels[status] || "ご契約状況を確認してください";
  const periodEnd = t.billing_period_end ? new Date(t.billing_period_end).toLocaleDateString("ja-JP") : "";
  $("billing-page-trial").textContent = status === "trialing" && t.trial_ends_at
    ? `無料期間の終了日：${new Date(t.trial_ends_at).toLocaleDateString("ja-JP")}`
    : ["active", "past_due"].includes(status) && periodEnd
      ? (t.billing_cancel_at_period_end ? `解約の手続き済みです。${periodEnd}までご利用いただけます。` : `次回の更新日：${periodEnd}`)
      : "";
  $("billing-page-help").textContent = status === "exempt"
    ? "この店舗は課金対象外です。お支払い登録は不要です。"
    : "カードの変更・請求書の確認・解約は、Stripeのお支払い管理で行えます。";
  $("btn-billing-page-checkout").classList.toggle("hidden", !["setup_trial", "none", "canceled", "incomplete_expired"].includes(status));
  $("btn-billing-page-portal").classList.toggle("hidden", ["setup_trial", "exempt", "none", "incomplete_expired"].includes(status));
  const portalBtn = `<button type="button" class="pill" id="btn-billing-portal">お支払い管理</button>`;
  let html = "";
  if (status === "setup_trial") {
    // 受付開始まで無料（期限なし・2026-10-22）
    $("billing-page-status").textContent = "お試し中（受付開始まで無料）";
    $("billing-page-help").textContent = `${planName}：${termText}。有料契約の決済が終わると、本予約の受付が始まります。`;
    html = "お試し中です。設定とテスト予約は、受付を始めるまで無料・期限なしで使えます。本予約は有料契約から受け付けます。";
    html += ` <a class="pill" href="../?shop=${encodeURIComponent(t.subdomain)}&trial=1" target="_blank">テスト予約を試す</a>`;
    html += ` <button type="button" class="pill" id="btn-billing-checkout">${planName}で有料契約へ進む</button>`;
  } else if (status === "none") {
    html = `⚠️ お支払い登録が未完了のため、予約フォームはまだ公開されていません。
      <button type="button" class="pill" id="btn-billing-checkout">有料契約へ（${priceText}）</button>`;
  } else if (status === "trialing") {
    const days = t.trial_ends_at
      ? Math.max(0, Math.ceil((new Date(t.trial_ends_at) - Date.now()) / 86400000)) : null;
    html = `🎀 無料トライアル中${days !== null ? `（あと${days}日）` : ""}。期間が終わると月額課金が始まります。 ${portalBtn}`;
  } else if (status === "past_due") {
    html = `⚠️ お支払いに問題があります。カード情報をご確認ください。 ${portalBtn}`;
  } else if (status === "canceled") {
    html = `ご契約が終了しています（予約フォームは非公開）。再開するにはお支払い登録をしてください。
      <button type="button" class="pill" id="btn-billing-checkout">お支払い登録へ</button>`;
  } else {
    el.classList.add("hidden"); // active / exempt はバナーなし
    return;
  }
  el.innerHTML = html;
  el.classList.remove("hidden");
  const co = $("btn-billing-checkout");
  if (co) co.onclick = () => startCheckout().catch((e) => toast(e.message));
  const po = $("btn-billing-portal");
  if (po) po.onclick = () => callBillingFn("create-portal-session").catch((e) => toast(e.message));
}

/* ---------- Stripe口座の帯（2026-11-25 まりほ「管理画面側で止まってることはわからないの？」） ----------
 * Stripeが「◯日までに確認を」と求めているとき・カード払いが止まったときだけ、課金の帯の下に出す。
 * 状態の判定は delivery-settings.js の stripeAccountState（設定の「カード払い」の欄と同じ）。
 * 登録の途中・Stripeの確認待ちは帯にしない（店にできることが無い／「はじめにやること」で案内している） */
function renderStripeAlert(t) {
  let box = $("stripe-alert");
  if (!box) {
    box = document.createElement("div");
    box.id = "stripe-alert";
    box.className = "billing-banner no-print hidden";
    $("billing-banner").after(box);
  }
  const s = t && t.reservation_plan !== "lite" ? window.stripeAccountState?.(t) : null;
  const text = {
    due: `⚠️ Stripeから確認のお願いが来ています${s?.date ? `（${s.date}まで）` : ""}。期限を過ぎると、お客様のカード払いが止まります。`,
    stopped: "⚠️ Stripeで確認が必要なことがあり、お客様のカード払いが止まっています。止まっている間のご予約は店頭払いで入ります。",
    rejected: "⚠️ Stripeの審査で、カード払いが使えなくなっています。Stripeにお問い合わせください。止まっている間のご予約は店頭払いで入ります。",
  }[s?.kind];
  box.classList.toggle("hidden", !text);
  if (!text) return;
  box.innerHTML = `${esc(text)} <button type="button" class="pill" id="btn-stripe-alert">カード払いの設定を開く</button>`;
  $("btn-stripe-alert").onclick = () => {
    document.querySelector('.tab[data-tab="settings"]')?.click();
    setTimeout(() => $("settings-card")?.scrollIntoView({ behavior: "smooth", block: "start" }), 300);
  };
}
window.renderStripeAlert = renderStripeAlert;

/* ---------- 日付 ---------- */
const fmt = (d) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
function setDate(d) {
  endOrderSearch();
  state.date = fmt(d);
  $("date-input").value = state.date;
  loadOrders();
}
// "YYYY-MM-DD" を端末の時刻のその日として作る（new Date("2026-12-24") はUTC扱いになり、
// 日本より西の時差の端末では前日にずれるため）
const parseYmd = (s) => { const [y, m, d] = String(s).split("-").map(Number); return new Date(y, m - 1, d); };
$("date-prev").onclick = () => { const d = parseYmd(state.date); d.setDate(d.getDate() - 1); setDate(d); };
$("date-next").onclick = () => { const d = parseYmd(state.date); d.setDate(d.getDate() + 1); setDate(d); };
$("date-today").onclick = () => setDate(new Date());
$("date-tomorrow").onclick = () => { const d = new Date(); d.setDate(d.getDate() + 1); setDate(d); };
$("date-input").onchange = () => { if ($("date-input").value) setDate(parseYmd($("date-input").value)); };

/* ---------- 注文ロード ---------- */
// order_previews は注文1件に1枚（order_id が unique）なので、APIは配列でなく1件のまとまりか null で返す。
// 画面側は「配列」として扱うので、読み込んだ直後にそろえる（2026-10-02 これで9/8から一度も表示されていなかった）。
function normalizeOrder(o) {
  o.order_previews = [].concat(o.order_previews || []);
  return o;
}
/* ---------- お客様で探す（2026-11-24 まりほ要望「名前とかで検索する機能欲しい」） ----------
 * 受取日に関係なく、その店の全部の予約から お名前・フリガナ・電話番号・メール・予約番号 で探す（キャンセル済みも出す）。
 * 名前の空白（「中川 まりほ」と「中川まりほ」）・ひらがなとカタカナ・全角と半角・電話のハイフンの違いは無視する。
 * サーバーには文字の間に * を挟んだゆるい条件で聞き、画面側で空白などを除いた形で絞り直す。 */
const searching = () => !!state.orderSearch;
const toKatakana = (s) => s.replace(/[\u3041-\u3096]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0x60));
const toHiragana = (s) => s.replace(/[\u30a1-\u30f6]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60));
const searchKey = (s) => toKatakana(String(s ?? "").normalize("NFKC").toLowerCase()).replace(/[\s-]/g, "");
const digitsOf = (s) => String(s ?? "").normalize("NFKC").replace(/\D/g, "");
// 予約番号として読むのは「24」「No.24」のように数字だけのとき
const orderNumberOf = (q) => { const m = q.normalize("NFKC").trim().match(/^(?:no\.?\s*)?(\d{1,7})$/i); return m ? Number(m[1]) : null; };
const searchPhoneDigits = (q) => /^[\d\s()+\-ー－‐]+$/.test(q.normalize("NFKC")) && digitsOf(q).length >= 4 ? digitsOf(q) : "";
function orderSearchPath(q) {
  const key = searchKey(q), conds = [];
  const quote = (v) => `"${v.replace(/[\\"]/g, "\\$&")}"`;
  const loose = (str) => "*" + [...str].join("*") + "*";
  if (key) {
    for (const k of new Set([key, toHiragana(key)])) {
      conds.push(`customer_name.ilike.${quote(loose(k))}`, `customer_kana.ilike.${quote(loose(k))}`);
    }
    conds.push(`customer_email.ilike.${quote(loose(key))}`);
  }
  const phone = searchPhoneDigits(q);
  if (phone) conds.push(`customer_phone.ilike.${quote(loose(phone))}`);
  const no = orderNumberOf(q);
  if (no != null) conds.push(`order_number.eq.${no}`);
  return `&or=${encodeURIComponent(`(${conds.join(",")})`)}`;
}
function matchesOrderSearch(o, q) {
  const key = searchKey(q), phone = searchPhoneDigits(q), no = orderNumberOf(q);
  return (no != null && Number(o.order_number) === no) ||
    (!!phone && digitsOf(o.customer_phone).includes(phone)) ||
    (!!key && [o.customer_name, o.customer_kana, o.customer_email].some((v) => searchKey(v).includes(key)));
}
function endOrderSearch() {
  state.orderSearch = "";
  $("order-search-q").value = "";
  $("order-search-clear").classList.add("hidden");
  $("review-filter").disabled = false;
}
$("order-search").onsubmit = (e) => {
  e.preventDefault();
  const q = $("order-search-q").value.trim();
  if (!q) { if (searching()) { endOrderSearch(); loadOrders().catch(() => {}); } return; }
  if (!searchKey(q) && orderNumberOf(q) == null) return;
  state.orderSearch = q;
  $("order-search-clear").classList.remove("hidden");
  $("review-filter").disabled = true;
  loadOrders().catch(() => toast("探せませんでした。通信状態を確認して、もう一度お試しください。"));
};
$("order-search-clear").onclick = () => {
  endOrderSearch();
  loadOrders().catch(() => toast("読み込めませんでした。通信状態を確認して、もう一度お試しください。"));
};

let orderLoadGeneration = 0;
async function loadOrders() {
  const query = state.orderSearch || "";
  const filter = query ? "" : $("review-filter")?.value || "";
  const generation = ++orderLoadGeneration, tenant = state.tenantId, date = state.date;
  $("tab-kitchen").classList.toggle("hidden", !!filter || !!query);
  const path = `/rest/v1/orders?tenant_id=eq.${tenant}` +
    // 支払い待ち（配送・カード払いのみの店の店頭受取＝支払い期限あり・30分で自動取り消し）は「未確認」に入れない（2026-10-05・11-09）
    (query ? orderSearchPath(query)
      : filter === "new" ? `&status=eq.new&review_state=eq.none&payment_due_at=is.null`
      : filter ? `&review_state=eq.${filter}&status=neq.canceled` : `&pickup_date=eq.${date}`) +
    // 探すときは受取日の新しい順（これからの予約・最近の予約が上に来る）
    (query ? `&order=pickup_date.desc,pickup_slot_label.asc,order_number.desc` : `&order=pickup_date.asc,pickup_slot_label.asc,order_number.asc`) +
    `&select=*,quote:order_quotes!orders_current_quote_id_fkey(*),change_requests:order_quote_change_requests!order_quote_change_requests_order_id_fkey(id,quote_id,reasons,comment,images,answers,created_at),order_items!order_items_order_id_fkey(*,order_item_options!order_item_options_order_item_id_fkey(*)),order_answers!order_answers_order_id_fkey(*),order_images!order_images_order_id_fkey(id,path,question_id,note,created_at),order_previews!order_previews_order_id_fkey(id,path,created_at),order_refunds!order_refunds_order_id_fkey(amount,status,error,created_at),order_payments!order_payments_order_id_fkey(provider,status,method,awaiting_since,later_pay_by)`;
  const orders = [];
  for (;;) {
    const page = await api("GET",path + `&limit=500&offset=${orders.length}`);
    if (generation !== orderLoadGeneration || tenant !== state.tenantId) return;
    orders.push(...page.map(normalizeOrder));
    if (page.length < 500) break;
  }
  await attachPendingQuotes(orders);
  await attachChatTurns(orders);
  state.orders = query ? orders.filter((o) => matchesOrderSearch(o, query)) : orders;
  if (query) {
    renderPickup();
    refreshUnconfirmedCount().catch(() => {});
    return;
  }
  // 質問→選択肢の対応は待たずに一覧を出し、読めたら製造数だけ描き直す。
  ensureQuestionOptions().then((loaded) => {
    if (!loaded || generation !== orderLoadGeneration || tenant !== state.tenantId) return;
    if (!$("kitchen-range-mode").checked || kitchenRange) renderKitchen();
  });
  renderPickup();
  if ($("kitchen-range-mode").checked) await loadKitchenRange();
  else renderKitchen();
  refreshUnconfirmedCount().catch(() => {});
}
$("review-filter").onchange = () => loadOrders().catch(() => toast("読み込めませんでした。通信状態を確認して、もう一度お試しください。"));

/* ---------- 未確認をまとめて確認（2026-10-03・まりほ要望） ----------
 * 絞り込み「全日の未確認」は、受取日に関係なく status=new（追加希望の確認待ちは除く）を受取日順に並べる。
 * 一覧の上のボタンで、いま画面に出ている分だけをまとめて「確認済」にする（見ていない予約は対象にしない）。
 * 選択肢の名前には件数を添え、絞り込みを開かなくても未確認が残っているか分かるようにする。 */
let unconfirmedCountGeneration = 0;
async function refreshUnconfirmedCount() {
  const opt = $("review-filter")?.querySelector('option[value="new"]');
  if (!opt || !state.tenantId) return;
  const generation = ++unconfirmedCountGeneration, tenant = state.tenantId;
  const res = await fetch(CONFIG.url + `/rest/v1/orders?tenant_id=eq.${tenant}&status=eq.new&review_state=eq.none&payment_due_at=is.null&select=id`, {
    method: "HEAD",
    headers: { apikey: CONFIG.anonKey, Authorization: `Bearer ${state.session.access_token}`, Prefer: "count=exact" },
  });
  // 要求が重なったときは最新の応答だけを出す（古い応答で、まとめて確認した後の件数を戻さない）
  if (!res.ok || generation !== unconfirmedCountGeneration || tenant !== state.tenantId) return;
  const n = Number(res.headers.get("content-range")?.split("/")[1]);
  opt.textContent = Number.isFinite(n) && n > 0 ? `全日の未確認（${n}件）` : "全日の未確認";
}
function renderBulkConfirm() {
  const box = $("bulk-confirm");
  if (!box) return;
  const targets = !searching() && $("review-filter")?.value === "new" ? state.orders.filter((o) => o.status === "new" && !reviewPending(o)) : [];
  box.classList.toggle("hidden", !targets.length);
  if (!targets.length) return;
  $("bulk-confirm-note").textContent = `未確認 ${targets.length}件（受取日順）。内容を見てから、まとめて確認済にできます。`;
  $("bulk-confirm-btn").textContent = `→ ${targets.length}件をまとめて確認済にする`;
}
$("bulk-confirm-btn").onclick = async () => {
  const targets = state.orders.filter((o) => o.status === "new" && !reviewPending(o));
  if (!targets.length) return;
  const lines = targets.slice(0, 8).map((o) => `No.${o.order_number} ${o.pickup_date} ${o.customer_name}様`).join("\n");
  if (!confirm(`表示中の未確認 ${targets.length}件を「確認済」にしますか？\n（お客様へのメールは送りません）\n\n${lines}${targets.length > 8 ? `\n…ほか${targets.length - 8}件` : ""}`)) return;
  const btn = $("bulk-confirm-btn"); btn.disabled = true;
  let done;
  try {
    // 画面に出ている予約だけを対象にする。読み込み後に状態が変わった分（キャンセル等）は条件で外れる
    const ids = targets.map((o) => o.id).join(",");
    done = await api("PATCH", `/rest/v1/orders?tenant_id=eq.${state.tenantId}&id=in.(${ids})&status=eq.new&review_state=eq.none&payment_due_at=is.null`, { status: "confirmed" });
  } catch { toast("確認済みにできませんでした。通信状態を確認して、もう一度お試しください。"); btn.disabled = false; return; }
  toast(`${Array.isArray(done) ? done.length : targets.length}件を「確認済」にしました`);
  // 更新は済んでいるので、再読み込みの失敗は別の案内にする（一覧が古いままなのを伝える）
  try { await loadOrders(); }
  catch { toast("確認済にしましたが、一覧を読み直せませんでした。ページを再読み込みしてください。"); }
  finally { btn.disabled = false; }
};

/* お店のメモ（orders.staff_note・2026-10-03）。カードには印だけ、中身は詳細の欄で読み書きする */
const staffNoteBadge = (o) => (o.staff_note || "").trim()
  ? `<span class="status-badge st-note" title="${esc((o.staff_note || "").trim().slice(0, 80))}">📝 メモ</span>` : "";

/* 追加のプレート（2026-12-29 まりほ「予約一覧であるかどうかが分かりづらい」）。選択肢の名前で見分ける
 * （例「メッセージプレート追加」「2枚目のプレート」）。1枚目のプレートだけの予約には出さない */
const EXTRA_PLATE = /プレート.*追加|(追加|2枚目).*プレート/;
function extraPlateBadge(o) {
  const n = (o.order_items || []).flatMap((i) => i.order_item_options || [])
    .filter((op) => EXTRA_PLATE.test(String(op.option_name_snapshot || "").normalize("NFKC")))
    .reduce((sum, op) => sum + (op.quantity || 1), 0);
  return n ? `<span class="status-badge st-plate">プレート追加${n > 1 ? ` ×${n}` : ""}</span>` : "";
}

/* ---------- 並び順（2026-10-13 まりほ要望「予約が入った順に並べたい。どこまで仕込んだか分からなくなる」） ----------
 * 「受取時間順」（従来）か「予約が入った順」（受付日時→予約番号）。予約・製造の一覧と製造カードの印刷、
 * 集計・CSVの受取リストに効く。製造数の表（台数）は並び順に関係しない。選んだ順はこの端末に覚え、両方の画面でそろえる。 */
const ORDER_SORT_KEY = "cakebook_order_sort";
function orderSortMode() {
  try { return localStorage.getItem(ORDER_SORT_KEY) === "received" ? "received" : "pickup"; } catch { return "pickup"; }
}
function setOrderSortMode(mode) {
  try { localStorage.setItem(ORDER_SORT_KEY, mode); } catch { /* 覚えられなくても今の画面には効く */ }
  for (const el of document.querySelectorAll("select.order-sort")) el.value = mode;
  $("pickup-heading").textContent = mode === "received" ? "予約が入った順の予約" : "受取時間順の予約";
}
const receivedFirst = () => orderSortMode() === "received";
// 読み込みは受取時間順。予約が入った順のときだけ並べ替えた写しを返す
const sortForView = (orders) => receivedFirst() ? [...orders].sort(BookingReport.compareReceived) : orders;
setOrderSortMode(orderSortMode());
$("order-sort").onchange = () => {
  setOrderSortMode($("order-sort").value);
  renderPickup();
  if (!$("kitchen-range-mode").checked || kitchenRange) renderKitchen();
};

/* ---------- 受取リスト ---------- */
// 旧予約フォーム（SELECTTYPE）から移したご予約。管理メモの先頭で見分ける（2026-09-28の移行時の印）
const legacyOrder = (o) => String(o.internal_memo || "").startsWith("SELECTTYPE");
/* 送り状CSV（2026-10-05）：選んだ日に発送する配送の予約（支払い済み）があるときだけ出す */
function renderShipCsv() {
  const box = $("ship-csv");
  const list = !searching() && !$("review-filter")?.value && !$("kitchen-range-mode").checked && window.ShippingCsv ? ShippingCsv.targets(state.orders) : [];
  box.classList.toggle("hidden", !list.length);
  if (!list.length) return;
  $("ship-csv-note").textContent = `この日に発送する配送 ${list.length}件`;
  $("ship-csv-btn").onclick = async () => {
    try {
      const [t] = await api("GET", `/rest/v1/tenants?id=eq.${state.tenantId}&select=name,phone,address`);
      await ShippingCsv.download(list, t || { name: state.tenantName }, state.date);
    } catch { toast("送り状CSVを作れませんでした。もう一度お試しください"); }
  };
}
// 「期間を指定してまとめる」を使っている間は、下の予約一覧も同じ期間を出す
// （2026-10-15 まりほ指摘「期間を指定しても明らかに少ない数しか並ばない」＝一覧だけ1日分のままだった）。
const pickupRange = () => !searching() && !$("review-filter")?.value && $("kitchen-range-mode").checked && kitchenRange ? kitchenRange : null;
function renderPickup() {
  const wrap = $("pickup-list");
  wrap.innerHTML = "";
  const range = pickupRange();
  $("pickup-heading").textContent = searching()
    ? `「${state.orderSearch}」で探した予約（${state.orders.length}件・${receivedFirst() ? "予約が入った順" : "受取日の新しい順"}）`
    : (receivedFirst() ? "予約が入った順の予約" : "受取時間順の予約") + (range ? `（受取日 ${range.from} 〜 ${range.to}）` : "");
  renderBulkConfirm();
  renderShipCsv();
  if (!searching() && !range && !$("review-filter")?.value && $("kitchen-range-mode").checked) {
    // 期間の読み込み中・読み込めなかったときに、1日分を期間の一覧と取り違えないようにする
    wrap.innerHTML = '<p class="empty-note">期間の予約を読み込むと、ここに並びます</p>';
    return;
  }
  const active = sortForView(range ? range.orders : state.orders);
  if (!active.length) {
    const filter = $("review-filter")?.value;
    wrap.innerHTML = `<p class="empty-note">${searching() ? `「${esc(state.orderSearch)}」に当たる予約はありません（お名前は一部だけでも探せます）` : filter === "new" ? '未確認の予約はありません' : filter ? '該当する依頼はありません' : range ? 'この期間の予約はありません' : 'この日の予約はありません'}</p>`;
    return;
  }
  for (const o of active) {
    const item = o.order_items[0] || {};
    const card = document.createElement("div");
    card.className = "order-card" + (o.status === "canceled" ? " canceled" : "");
    card.dataset.orderId = o.id;
    card.innerHTML = `
      <div class="order-head">
        <span class="order-time">${searching() || $("review-filter")?.value || range ? esc(o.pickup_date) + " " : ""}${esc(o.pickup_slot_label)}${
          // 受付日時は並び順に関係なくいつも出す（2026-10-20 まりほ「いつ入った予約なのかわからない」）
          // （旧フォームから移した予約は移した日時になるので出さない）
          !legacyOrder(o) && BookingReport.receivedLabel(o) ? `<span class="order-received">受付 ${esc(BookingReport.receivedLabel(o))}</span>` : ""}</span>
        <span class="order-name">${esc(o.customer_name)} 様${o.customer_kana ? ` <span class="order-kana">（${esc(o.customer_kana)}）</span>` : ""}
          <span class="order-product">No.${esc(o.order_number)}　${esc(item.product_name_snapshot)} ${esc(item.variant_label_snapshot)}</span>
        </span>
        ${(o.order_previews || []).length ? `<button type="button" class="order-thumb" aria-label="デザインイメージを大きく見る"></button>` : ""}
        <span class="order-total">${yen(o.quote?.amount ?? o.total_amount)}${reviewPending(o) ? "（未確定）" : ""}</span>
        <span class="status-badge st-${o.status}">${STATUS[o.status]}</span>
        ${REVIEW[o.review_state] ? `<span class="status-badge st-image${o.chatTurn === 'shop' ? ' st-myturn' : ''}">${REVIEW[o.review_state]}${o.chatTurn === 'shop' ? '・お店の番' : ''}${o.review_state==='quoted' && new Date(o.quote?.expires_at)<=new Date() ? '・回答期限切れ' : ''}${o.pending ? (new Date(o.pending.expires_at)<=new Date() ? '・変更の回答期限切れ' : '・変更の承諾待ち') : ''}</span>` : ""}
        ${pendingChange(o) ? `<span class="status-badge st-change">修正のお願いあり</span>` : ""}
        ${legacyOrder(o) ? `<span class="status-badge st-legacy" title="旧予約フォーム（SELECTTYPE）で受けたご予約">旧フォーム</span>`
          : o.created_via === "staff" ? `<span class="status-badge st-staff">電話</span>` : ""}
        ${deliveryBadges(o)}
        <span class="pay-badges">${prepayBadge(o)}${storePaidBadge(o)}</span>
        ${(o.order_images || []).length ? `<button type="button" class="status-badge st-image photo-badge" aria-label="お客様の添付画像を見る（${o.order_images.length}枚）">📷${o.order_images.length}</button>` : ""}
        ${o.mail_failed ? `<span class="status-badge st-mailfail">メール未送信</span>` : ""}
        ${extraPlateBadge(o)}
        ${staffNoteBadge(o)}
      </div>
      ${o.status === "new" && !reviewPending(o) && !awaitingPay(o) ? '<div class="order-actions"><button type="button" class="pill confirm-order-btn">→ 確認済にする</button></div>' : ''}
      <div class="order-body hidden"></div>`;
    card.querySelector('.confirm-order-btn')?.addEventListener('click', async (e) => {
      const button = e.currentTarget;
      button.disabled = true;
      try { await updateStatus(o, "confirmed"); }
      catch { toast("確認済みにできませんでした。通信状態を確認して、もう一度お試しください。"); button.disabled = false; }
    });
    const body = card.querySelector(".order-body");
    card.querySelector(".order-thumb")?.addEventListener("click", async (e) => {
      e.stopPropagation();   // 小さな絵を押したときは詳細を開閉せず、その場で大きく見せる
      openOrderGallery(await orderGallery(o));
    });
    card.querySelector(".photo-badge")?.addEventListener("click", async (e) => {
      e.stopPropagation();   // 📷を押したら、添付画像の1枚目から大きく見せる
      const list = await orderGallery(o);
      openOrderGallery(list, o._preview_url && list.length > 1 ? 1 : 0);
    });
    card.querySelector(".order-head").onclick = () => {
      if (body.classList.contains("hidden")) { fillOrderBody(body, o); body.classList.remove("hidden"); }
      else body.classList.add("hidden");
    };
    wrap.appendChild(card);
  }
  paintPickupThumbs(active);
}
/* 予約カードの左に、予約時のデザインイメージを小さく出す（開かなくても一目で分かるように）。
 * 署名はその日の分をまとめて1回で取る。 */
async function paintPickupThumbs(orders) {
  const need = orders.filter((o) => (o.order_previews || [])[0]?.path && !o._preview_url);
  const urls = await signOrderPaths(need.map((o) => o.order_previews[0].path));
  for (const o of need) o._preview_url ||= urls.get(o.order_previews[0].path) || null;
  // 画像を取っている間に並び順・日付が変わることがあるので、位置でなく予約IDでカードを探す
  const cards = new Map([...$("pickup-list").querySelectorAll(".order-card")].map((c) => [c.dataset.orderId, c]));
  orders.forEach((o) => {
    const thumb = cards.get(String(o.id))?.querySelector(".order-thumb");
    if (!thumb) return;
    if (o._preview_url) thumb.innerHTML = `<img src="${esc(o._preview_url)}" alt="">`;
    else thumb.remove();
  });
}
/* 非公開バケットの画像の署名付きURLを、まとめて1回で取る（path → URL）。
 * まとめての署名が通らないときは1枚ずつ取り直す。 */
async function signOrderPaths(paths) {
  const out = new Map();
  const list = [...new Set(paths.filter(Boolean))];
  if (!list.length) return out;
  try {
    const r = await api("POST", "/storage/v1/object/sign/order-images", { expiresIn: 3600, paths: list });
    for (const x of r || []) if (x?.signedURL && x.path) out.set(x.path, CONFIG.url + "/storage/v1" + x.signedURL);
  } catch { /* 下で1枚ずつ */ }
  for (const path of list.filter((x) => !out.has(x))) {
    try {
      const r = await api("POST", `/storage/v1/object/sign/order-images/${path}`, { expiresIn: 3600 });
      if (r?.signedURL) out.set(path, CONFIG.url + "/storage/v1" + r.signedURL);
    } catch { /* 1枚読めなくても残りは見せる */ }
  }
  return out;
}
/* その予約の画像を、大きく見る順（デザインイメージ → 添付画像）に並べる */
async function orderGallery(o) {
  const [preview, images] = await Promise.all([ensureOrderPreviewUrl(o), ensureOrderImageUrls(o)]);
  const label = new Map((o.order_answers || []).map((a) => [a.question_id, a.label_snapshot]));
  return [
    ...(preview ? [{ url: preview, caption: "デザインイメージ（予約時にお客様が見ていたもの）", design: true }] : []),
    ...images.map((x) => ({ url: x.url, caption: [label.get(x.question_id), x.note].filter(Boolean).join("：") || "お客様の添付画像" })),
  ];
}
async function ensureOrderImageUrls(o) {
  if (!o._images_signed) o._images_signed = await signOrderImages(o.order_images);
  return o._images_signed;
}
/* お客様が添付した画像（非公開バケット）を見るための署名付きURL。
 * 店のログインで Storage に直接署名を頼む（ポリシー order_images_staff_object_read）。
 * 有効期限は1時間。画面を開き直せばまた新しいURLが出る。 */
async function signOrderImages(images) {
  const sorted = [...(images || [])].sort((a, b) => (a.created_at || "").localeCompare(b.created_at || ""));
  const urls = await signOrderPaths(sorted.map((im) => im.path));
  return sorted.filter((im) => urls.has(im.path)).map((im) => ({
    id: im.id, question_id: im.question_id, note: im.note, url: urls.get(im.path),
  }));
}

async function ensureOrderPreviewUrl(o) {
  if (o._preview_url) return o._preview_url;
  const preview = (o.order_previews || [])[0];
  if (!preview?.path) return null;
  try {
    const r = await api("POST", `/storage/v1/object/sign/order-images/${preview.path}`, { expiresIn: 3600 });
    if (r?.signedURL) o._preview_url = CONFIG.url + "/storage/v1" + r.signedURL;
  } catch { /* 完成イメージだけ読めなくても予約詳細は見せる */ }
  return o._preview_url || null;
}

/* 別添えにしたトッピング（完成イメージには描かれない）。画像を見て作ると抜けるので目立たせる（2026-10-20 まりほ
 * 「画像を見て作ってるから、別添えにするが現れると見忘れる」）。ナンバークッキーは数字も添える */
function detachedSummary(o) {
  const opt = (o.order_items || []).flatMap((i) => i.order_item_options || []).find((x) => x.option_name_snapshot === "選んだトッピングを別添えにする");
  const names = String(opt?.option_text || "").split("、").map((x) => x.trim()).filter(Boolean);
  return names.map((n) => {
    const m = n.match(/ナンバークッキー(大|小)/);
    if (!m) return n;
    const a = (o.order_answers || []).find((x) => (x.label_snapshot || "").includes(`ナンバークッキー${m[1]}`));
    const v = (a?.answer_text || "").trim();
    return v ? `${n}（${v}）` : n;
  }).join("・");
}
const detachedNoteHtml = (o) => { const d = detachedSummary(o); return d ? `<p class="detached-note">別添えあり：${esc(d)}<small>（完成イメージには描かれていません）</small></p>` : ""; };
async function paintOrderPreview(box, o) {
  const url = await ensureOrderPreviewUrl(o);
  if (!url) { box.remove(); return; }
  box.innerHTML = `<button type="button" class="zoom-img design-img" data-url="${esc(url)}" aria-label="デザインイメージを大きく見る"><img src="${esc(url)}" alt="予約時のデザインイメージ"></button>` +
    `<span>予約時にお客様が見ていたデザインイメージです。押すと大きく見られます</span>`;
}
/* 予約詳細に画像を並べる（押すとその場で大きく表示） */
async function paintOrderImages(box, o) {
  const signed = await ensureOrderImageUrls(o);
  if (!signed.length) { box.remove(); return; }
  const cell = (list) => list.map((x) =>
    `<span class="order-image"><button type="button" class="zoom-img" data-url="${esc(x.url)}" aria-label="添付画像を大きく見る">` +
    `<img src="${esc(x.url)}" alt="お客様の添付画像"></button>` +
    (x.note ? `<span class="cap">${esc(x.note)}</span>` : "") + `</span>`).join("");
  // 質問ごとにまとめて、その質問の行（「2枚」と出ている行）を画像そのものに置き換える
  const byQ = new Map();
  const rest = [];
  for (const x of signed) {
    if (!x.question_id) { rest.push(x); continue; }
    byQ.set(x.question_id, [...(byQ.get(x.question_id) || []), x]);
  }
  const body = box.parentElement;
  for (const [qid, list] of byQ) {
    const target = body.querySelector(`[data-q="${qid}"] .v`);
    if (target) target.outerHTML = `<span class="order-images">${cell(list)}</span>`;
    else rest.push(...list);
  }
  if (!rest.length) { box.previousElementSibling?.remove(); box.remove(); return; }
  box.innerHTML = cell(rest);
}

function fillOrderBody(el, o) {
  const rows = [];
  const row = (k, v) => rows.push(`<div class="confirm-row"><span class="k">${esc(k)}</span><span>${esc(v)}</span></div>`);
  for (const it of o.order_items) {
    for (const op of it.order_item_options) {
      row(op.group_name_snapshot,
        `${op.option_name_snapshot}${op.quantity > 1 ? ` ×${op.quantity}` : ""}` +
        (op.option_text ? `「${op.option_text}」` : ""));
    }
  }
  for (const a of o.order_answers) {
    const v = a.answer_text || a.choice_label_snapshot;
    if (!v) continue;
    // 画像の回答は、あとで paintOrderImages がこの行にサムネイルを入れる
    rows.push(`<div class="confirm-row" data-q="${esc(a.question_id || "")}">` +
      `<span class="k">${esc(a.label_snapshot)}</span><span class="v">${answerValueHtml(v)}</span></div>`);
  }
  if (legacyOrder(o)) {
    row("受付", "旧予約フォーム（SELECTTYPE）から移したご予約");
    if (o.price_lock) row("価格", "ご予約時の価格のまま（お客様が内容を変更しても、前に選んだ分は同じ価格）");
    rows.push(`<div class="confirm-row"><span class="k">移行時の記録</span><span class="v pre">${esc(o.internal_memo)}</span></div>`);
  }
  if (o.fulfillment === "delivery") {
    row("受け取り方", "配送");
    row("お届け日", `${o.delivery_date} ${o.delivery_time || "指定なし"}（発送日 ${o.pickup_date}）`);
    row("お届け先", `〒${o.ship_postal_code || ""} ${o.ship_prefecture || ""}${o.ship_address || ""}`);
    row("お届け先のお名前", `${o.ship_name || ""} 様（${o.ship_phone || ""}）`);
    // 見積もりの途中は、送料は見積もりの内訳に出ている（承諾されるとここに入る）
    if (!(o.review_state === "quoted")) row("送料", yen(o.shipping_fee || 0));
  }
  const phone = String(o.customer_phone ?? "");
  const tel = phone.replace(/[^0-9+*#,;]/g, "");
  rows.push(`<div class="confirm-row"><span class="k">電話</span><span><a href="tel:${esc(tel)}">${esc(phone)}</a></span></div>`);
  // メールは明示のリンクにする。ただの文字だと iPhone が「メール」の見出しまでアドレスとして拾い、
  // Gmail で開くと宛先の先頭に「メール」が付いて送れなかった（2026-10-04 まりほ実機）
  const email = String(o.customer_email ?? "").trim();
  // 予約ページは「@がある」しか見ないので、?bcc= などを混ぜた値はリンクにしない（文字のまま出す）
  const linkable = /^[^\s@?#%&<>"',;:/\\]+@[^\s@?#%&<>"',;:/\\]+\.[^\s@?#%&<>"',;:/\\]+$/.test(email);
  if (linkable) rows.push(`<div class="confirm-row"><span class="k">メール</span><span><a href="mailto:${esc(email)}">${esc(email)}</a></span></div>`);
  else row("メール", email);
  // ご住所（店の設定でお客様に聞いているとき・2026-11-24 まりほ指摘「住所聞いてるはずなのに出ない」＝保存はされていたが画面に出していなかった）
  const address = String(o.customer_address ?? "").trim(), zip = String(o.customer_postal_code ?? "").trim();
  if (address || zip) row("ご住所", `${zip ? `〒${zip} ` : ""}${address}`);
  if (o.paid_amount > 0 || (o.order_refunds || []).length) {
    const p = prepayNumbers(o);
    row("支払い", o.fulfillment === "delivery" || o.card_required ? `カード払い ${yen(o.paid_amount)}（Stripe）` : `事前払い ${yen(o.paid_amount)}（${PAY_PROVIDER(o)}）`);
    if (o.fulfillment !== "delivery")
      row("当日のお支払い", p.over > 0 ? `なし（${yen(p.over)} の返金が必要）` : p.due > 0 ? `${yen(p.due)}（差額）` : "なし");
  } else {
    row("支払い", laterPay(o) ? `${laterPayText(laterPay(o))}・${o.payment_due_at ? "期限までに入金がなければ自動で取り消し" : o.fulfillment === "delivery" || o.card_required ? "入金がなければ、お客様が確認ページから払い直します" : "入金がなければ店頭払い"}` :
      (o.fulfillment === "delivery" || o.card_required) && o.payment_due_at ? (o.status === "canceled" ? "お支払いなし（期限切れで取り消し）" : "支払い待ち（カードなど）") :
      o.fulfillment === "delivery" || o.card_required ? (o.status === "canceled" ? "お支払いなし" : reviewPending(o) ? "事前のお支払い（お見積もりの承諾後に、お客様が確認ページから払います）" : "カード払い（まだ払われていません・お客様が確認ページから払います）") :
      (o.payment_method === "store" ? "店頭払い" : o.payment_method) +
      (legacyOrder(o) ? "（旧フォームでのお支払い済みかは未照合）" : ""));
  }
  if (o.store_paid_at) {
    row("店頭でのお支払い", `${yen(o.store_paid_amount)}（${storePaidDate(o)} 受け取り済み）`);
    if (!(o.paid_amount > 0)) row("当日のお支払い", storeDue(o) > 0 ? `${yen(storeDue(o))}（残り）` : "なし");
  }
  let actions = "";
  // 店側からの変更（2026-10-03）。未確認・確認済で、追加希望（見積もり）の途中でないものだけ
  // 配送の予約は日時・内容を変えない（キャンセル＝返金して入れ直す・2026-10-05）
  // 支払い待ち（カード払いのみの店・30分）の間は変えない＝開いている支払い画面の金額とずれるため
  // 見積もりのある予約は受取日時だけ変えられる（金額は変わらない・承諾済み 2026-11-22／承諾前も 2026-12-16）。内容の変更は見積もりとずれるので出さない
  const staffChangeable = ["new", "confirmed"].includes(o.status) && o.fulfillment !== "delivery" && !awaitingPay(o);
  const review = o.review_state || "none";
  if (staffChangeable) {
    actions += `<button type="button" class="pill slot-btn">受取日時を変更</button>`;
  }
  if (staffChangeable && review === "none") {
    actions += `<button type="button" class="pill content-btn">内容を変更</button>`;
  }
  if (o.status !== "canceled") {
    actions += `<button type="button" class="pill danger cancel-btn">キャンセル</button>`;
  }
  if (o.status !== "canceled" && o.customer_email && !awaitingPay(o)) {
    actions += `<button type="button" class="pill mail-btn">確認メールを再送</button>`;
  }
  const hasImages = (o.order_images || []).length > 0;
  const hasPreview = (o.order_previews || []).length > 0;
  el.innerHTML = detachedNoteHtml(o) + (hasPreview ? `<div class="order-preview">読み込み中…</div>` : "") + rows.join("") +
    (hasImages ? `<div class="confirm-row"><span class="k">添付画像</span></div>
       <div class="order-images">読み込み中…</div>` : "") +
    (actions ? `<div class="order-actions">${actions}</div>` : "");
  renderMailDelivery(el, o);
  renderStorePaid(el, o);
  renderStaffNote(el, o);
  if (o.review_state && o.review_state !== "none") renderQuoteEditor(el,o);
  if (o.paid_amount > 0 || (o.order_refunds || []).length) renderRefundBox(el, o);
  if (hasImages) paintOrderImages(el.querySelector(".order-images"), o);
  if (hasPreview) paintOrderPreview(el.querySelector(".order-preview"), o);
  // 詳細を下まで読んだら、そのまま確認済にできるように一番下にも置く（上に戻らなくてよい・2026-10-04 まりほ要望）
  if (o.status === "new" && !reviewPending(o) && !awaitingPay(o)) {
    const bottom = document.createElement("div");
    bottom.className = "order-actions order-confirm-bottom";
    bottom.innerHTML = `<button type="button" class="pill confirm-order-btn">→ 確認済にする</button>`;
    el.appendChild(bottom);
    bottom.querySelector("button").addEventListener("click", async (e) => {
      const button = e.currentTarget;
      button.disabled = true;
      try { await updateStatus(o, "confirmed"); }
      catch { toast("確認済みにできませんでした。通信状態を確認して、もう一度お試しください。"); button.disabled = false; }
    });
  }
  // 画像を押したら、その予約の画像（デザインイメージ＋添付画像）をその場で大きく見せる
  el.onclick = async (e) => {
    const btn = e.target.closest(".zoom-img");
    if (!btn) return;
    const list = await orderGallery(o);
    openOrderGallery(list, Math.max(0, list.findIndex((x) => x.url === btn.dataset.url)));
  };
  el.querySelector(".mail-btn")?.addEventListener("click", (event) => resendMail(o, event.currentTarget));
  el.querySelector(".content-btn")?.addEventListener("click", () => {
    // 予約ページを「代行＋変更」で開く（番号・お客様の変更リンクは維持。送信は fn_staff_replace）
    window.open(`../?shop=${encodeURIComponent(state.subdomain)}&staff=1&edit=${encodeURIComponent(o.id)}`, "_blank");
  });
  el.querySelector(".slot-btn")?.addEventListener("click", (e) => {
    const button = e.currentTarget;   // 非同期の失敗時には currentTarget が null になるため先に取る
    button.disabled = true;
    renderSlotChange(el, o).catch(() => { toast("受取時間の一覧を読み込めませんでした"); button.disabled = false; });
  });
  el.querySelector(".cancel-btn")?.addEventListener("click", () => {
    // カードで払われている予約は、キャンセルだけでは返金されない（返金ボタンは別。キャンセル料を引くこともあるため）
    const paidNote = o.paid_amount > 0
      ? `\n\n⚠️ 事前に ${yen(o.paid_amount)} 払われています。キャンセルだけでは返金されません。キャンセルのあと、詳細の「${PAY_PROVIDER(o)}で返金する」から返金してください。` : "";
    if (confirm(`No.${o.order_number} ${o.customer_name}様の予約をキャンセルしますか？（枠が1つ戻ります）${paidNote}`))
      updateStatus(o, "canceled");
  });
}
/* 詳細を開いたときだけ送信結果を読む。一覧や予約ページの読み込みは増やさない。 */
function renderMailDelivery(el, o) {
  const tenant = state.tenantId;
  const box = document.createElement("section");
  box.className = "confirm-box mail-delivery";
  const heading = document.createElement("h3");
  heading.textContent = "メールの送信状況";
  const content = document.createElement("div");
  content.className = "mail-delivery-content";
  content.setAttribute("aria-live", "polite");
  const refresh = document.createElement("button");
  refresh.type = "button";
  refresh.className = "pill mail-delivery-refresh";
  refresh.textContent = "状況を更新";
  box.append(heading, content, refresh);
  el.appendChild(box);
  async function load() {
    refresh.disabled = true;
    content.textContent = "読み込み中…";
    try {
      const mails = await api("GET", `/rest/v1/order_emails?tenant_id=eq.${tenant}&order_id=eq.${o.id}&select=kind,status,last_error&order=kind.asc`);
      if (!box.isConnected || tenant !== state.tenantId) return;
      content.replaceChildren();
      if (!mails?.length) {
        content.textContent = "確認メールの送信履歴はありません。";
        return;
      }
      for (const mail of mails) {
        const info = MailDelivery.describe(mail);
        const item = document.createElement("div");
        item.className = "mail-delivery-item";
        const title = document.createElement("strong");
        title.textContent = `${info.target}：${info.status}`;
        item.appendChild(title);
        for (const text of [info.reason, info.action].filter(Boolean)) {
          const line = document.createElement("p");
          line.textContent = text;
          item.appendChild(line);
        }
        content.appendChild(item);
      }
      const note = document.createElement("p");
      note.className = "small";
      note.textContent = "「送信済み」は配信サービスが受け付けた状態です。受信箱への到着を保証するものではありません。";
      content.appendChild(note);
    } catch {
      if (box.isConnected && tenant === state.tenantId)
        content.textContent = "送信状況を読み込めませんでした。「状況を更新」で再度お試しください。";
    } finally {
      refresh.disabled = false;
    }
  }
  refresh.onclick = load;
  load();
}
/* ---------- お店のメモ（2026-10-03・まりほ要望） ----------
 * 予約ごとに店内向けのメモを残す（例：電話で聞いた補足・当日の受け渡しの注意）。お客様には見えない。
 * 保存はこの欄だけで完結し（まとめて保存バーは使わない）、保存するとカードの印と製造カードにも出る。 */
function renderStaffNote(el, o) {
  const box = document.createElement("div");
  box.className = "confirm-box staff-note";
  box.innerHTML = `<label class="field">お店のメモ（お客様には見えません）<textarea class="staff-note-text" rows="3" maxlength="2000" placeholder="例：電話で「ろうそく5本つけて」と追加依頼あり"></textarea></label>
    <div class="order-actions"><button type="button" class="pill staff-note-save" disabled>メモを保存</button><span class="staff-note-state small"></span></div>`;
  const ta = box.querySelector(".staff-note-text"), btn = box.querySelector(".staff-note-save"), st = box.querySelector(".staff-note-state");
  ta.value = o.staff_note || "";
  ta.addEventListener("input", () => { btn.disabled = ta.value === (o.staff_note || ""); st.textContent = btn.disabled ? "" : "未保存"; });
  btn.onclick = async () => {
    const value = ta.value.trim() || null;
    btn.disabled = true; st.textContent = "保存中…";
    try {
      const rows = await api("PATCH", `/rest/v1/orders?id=eq.${o.id}&tenant_id=eq.${state.tenantId}`, { staff_note: value });
      // 更新された行が、この予約の1件であることを確かめる（所属が外れた・予約が消えた等で0件なら失敗扱い）
      if (!Array.isArray(rows) || rows.length !== 1 || rows[0]?.id !== o.id) throw new Error("not updated");
      o.staff_note = value;
      // 期間表示の製造カードは別の注文オブジェクトを使うので、そちらにも写す
      const rangeOrder = kitchenRange?.orders?.find((item) => item.id === o.id);
      if (rangeOrder) rangeOrder.staff_note = value;
      // カードの印を描き直す（詳細は開いたまま）
      const head = el.closest(".order-card")?.querySelector(".order-head");
      head?.querySelector(".st-note")?.remove();
      if (value) head?.insertAdjacentHTML("beforeend", staffNoteBadge(o));
      toast(`No.${o.order_number} のメモを保存しました`);
      renderKitchen();
      // 保存を待つ間に書き足した分は未保存のまま残す
      const dirty = ta.value !== (o.staff_note || "");
      btn.disabled = !dirty; st.textContent = dirty ? "未保存" : "保存しました";
    } catch { st.textContent = "保存できませんでした。通信状態を確認して、もう一度お試しください。"; btn.disabled = false; }
  };
  el.appendChild(box);
}

/* ---------- 店側からの受取日時の変更（2026-10-03・まりほ指摘「お店側で変更できなくない？」） ----------
 * 電話で「別の日にしたい」と言われたときに、キャンセル＋入れ直しをせずに動かす（番号・変更リンク・内容はそのまま）。
 * 期限はお店の判断なので見ない。満枠・休業・締切は fn_staff_change_slot が staff_confirm で返し、確認して強行する。 */
let activeSlotsCache = null;
async function activeSlots() {
  if (activeSlotsCache?.tenant === state.tenantId) return activeSlotsCache.rows;
  const rows = await api("GET", `/rest/v1/pickup_time_slots?tenant_id=eq.${state.tenantId}&is_active=is.true&is_delivery=is.false&select=id,label,start_time&order=start_time`);
  activeSlotsCache = { tenant: state.tenantId, rows };
  return rows;
}
async function renderSlotChange(el, o) {
  const slots = await activeSlots();
  el.querySelector(".slot-change")?.remove();
  const box = document.createElement("form");
  box.className = "confirm-box slot-change";
  const canNotify = !!(o.customer_email || "").trim() || !!o.line_user_id;
  box.innerHTML = `
    <p>受取日時だけを変えます。予約番号・ご予約内容・お客様の変更リンクはそのままです。</p>
    <div class="slot-change-row">
      <label class="field">受取日<input type="date" class="slot-date" required value="${esc(o.pickup_date)}"></label>
      <label class="field">受取時間<select class="slot-id" required>${slots.map((s) => `<option value="${esc(s.id)}" ${s.id === o.pickup_slot_id ? "selected" : ""}>${esc(s.label)}</option>`).join("")}</select></label>
    </div>
    ${canNotify ? `<label class="slot-notify-label"><input type="checkbox" class="slot-notify" checked> お客様に変更のご案内を送る（${[(o.customer_email || "").trim() ? "メール" : "", o.line_user_id ? "LINE" : ""].filter(Boolean).join("・")}）</label>`
                : `<p class="small">メール未記入・LINE未連携のため、お客様へのご案内は送られません。</p>`}
    <div class="order-actions">
      <button type="submit" class="pill slot-save">この日時に変更する</button>
      <button type="button" class="pill slot-cancel">やめる</button>
    </div>
    <p class="slot-error error" role="status"></p>`;
  box.querySelector(".slot-cancel").onclick = () => { box.remove(); el.querySelector(".slot-btn")?.removeAttribute("disabled"); };
  box.onsubmit = async (e) => {
    e.preventDefault(); if (!box.reportValidity()) return;
    const date = box.querySelector(".slot-date").value, slot = box.querySelector(".slot-id").value;
    const notify = !!box.querySelector(".slot-notify")?.checked;
    const label = slots.find((s) => s.id === slot)?.label || "";
    const err = box.querySelector(".slot-error"); err.textContent = "";
    const btn = box.querySelector(".slot-save"); btn.disabled = true;
    try {
      let r = await api("POST", "/rest/v1/rpc/fn_staff_change_slot", { p_order: o.id, p_date: date, p_slot: slot, p_force: false, p_notify: notify });
      if (!r.ok && r.staff_confirm) {
        if (!confirm(`${r.message}\n\nそれでも ${date} ${label} に変更しますか？（変更後の分も台数として数えられます）`)) { btn.disabled = false; return; }
        r = await api("POST", "/rest/v1/rpc/fn_staff_change_slot", { p_order: o.id, p_date: date, p_slot: slot, p_force: true, p_notify: notify });
      }
      if (!r.ok) throw new Error(r.message || "変更できませんでした");
      // お客様へのご案内はアウトボックスに積んであるので、送信ワーカーを起こす（失敗しても変更は成立済み）
      if (r.notified) fetch(`${CONFIG.url}/functions/v1/send-order-emails`, { method: "POST", headers: { apikey: CONFIG.anonKey, Authorization: `Bearer ${CONFIG.anonKey}` } }).catch(() => {});
      toast(`No.${o.order_number} を ${date} ${label} に変更しました${r.notified ? "（お客様へご案内を送ります）" : ""}`);
      await loadOrders();
    } catch (error) { err.textContent = error.message; btn.disabled = false; }
  };
  const anchor = el.querySelector(".order-actions");
  if (anchor) anchor.after(box); else el.appendChild(box);
}

/* ---------- Squareでの事前払い・返金（2026-10-02） ----------
 * 当日のお支払い＝合計 − 事前払い。安くなった・キャンセルした分は、店がここから返金する（自動では返さない） */
function prepayNumbers(o) {
  const total = o.status === "canceled" ? 0 : (o.total_amount || 0);
  const paid = o.paid_amount || 0;
  // 当日のお支払いは、店頭で先に受け取った分（store_paid_amount）も引く。返金の要否は事前払いだけで決める
  return { due: Math.max(total - paid - storePaidAmount(o), 0), over: Math.max(paid - total, 0) };
}
/* ---------- 店頭で先に受け取った（2026-11-25 Spoonさんの質問「店頭払いで受取日より前に払ってもらったら？」） ----------
 * orders.store_paid_at / store_paid_amount。予約の詳細の「店頭でお支払い済みにする」で付ける（日時はサーバーが入れる）。
 * 一覧の印・詳細・製造カードに出す。お客様の画面・メールには出さない */
const storePaidAmount = (o) => (o.store_paid_at ? o.store_paid_amount || 0 : 0);
const storePaidDate = (o) => { const d = new Date(o.store_paid_at); return `${d.getMonth() + 1}/${d.getDate()}`; };
// まだ受け取っていない金額（見積もりを承諾した予約は見積もりの金額）
const storeDue = (o) => o.status === "canceled" ? 0
  : Math.max((o.quote?.amount ?? o.total_amount ?? 0) - (o.paid_amount || 0) - storePaidAmount(o), 0);
// 店頭で受け取る予約か（配送・カード払いのみの店の予約はカードで払うので出さない）
const storePayable = (o) => o.fulfillment !== "delivery" && !o.card_required;
function storePaidBadge(o) {
  if (!o.store_paid_at) return "";
  const left = storeDue(o);
  return `<span class="status-badge st-prepaid st-storepaid" title="${storePaidDate(o)} に店頭で ${yen(o.store_paid_amount)} 受け取り済み">✓ 店頭で支払い済</span>` +
    (left > 0 && !(o.paid_amount > 0) ? `<span class="status-badge st-prepaid st-storepaid">残り ${yen(left)}</span>` : "");
}
function renderStorePaid(el, o) {
  if (!storePayable(o) || o.status === "canceled" || legacyOrder(o)) return;
  const due = storeDue(o);
  if (!o.store_paid_at && due <= 0) return;   // 事前のカード払いで全額済み
  const box = document.createElement("div");
  box.className = "order-actions store-paid";
  box.innerHTML = o.store_paid_at
    ? `<span class="small">${storePaidDate(o)} に店頭で ${yen(o.store_paid_amount)} 受け取り済み</span><button type="button" class="pill store-paid-btn">お支払い済みを取り消す</button>`
    : `<button type="button" class="pill store-paid-btn">店頭でお支払い済みにする（${yen(due)}）</button>`;
  const btn = box.querySelector(".store-paid-btn");
  btn.onclick = async () => {
    const undo = !!o.store_paid_at;
    if (undo && !confirm(`No.${o.order_number} の「店頭でお支払い済み」を取り消しますか？`)) return;
    btn.disabled = true;
    try {
      const rows = await api("PATCH", `/rest/v1/orders?id=eq.${o.id}&tenant_id=eq.${state.tenantId}`,
        undo ? { store_paid_at: null, store_paid_amount: null } : { store_paid_at: new Date().toISOString(), store_paid_amount: due });
      if (!Array.isArray(rows) || rows.length !== 1 || rows[0]?.id !== o.id) throw new Error("not updated");
      o.store_paid_at = rows[0].store_paid_at; o.store_paid_amount = rows[0].store_paid_amount;
      const rangeOrder = kitchenRange?.orders?.find((item) => item.id === o.id);
      if (rangeOrder) Object.assign(rangeOrder, { store_paid_at: o.store_paid_at, store_paid_amount: o.store_paid_amount });
      // カードの印と詳細を描き直す（詳細は開いたまま）
      const badges = el.closest(".order-card")?.querySelector(".pay-badges");
      if (badges) badges.innerHTML = prepayBadge(o) + storePaidBadge(o);
      fillOrderBody(el, o);
      renderKitchen();
      toast(undo ? `No.${o.order_number} のお支払い済みを取り消しました` : `No.${o.order_number} を店頭でお支払い済みにしました`);
    } catch (e) {
      toast(e?.message?.includes("キャンセル済み") ? "キャンセル済みのご予約は、お支払い済みにできません" : "保存できませんでした。通信状態を確認して、もう一度お試しください。");
      btn.disabled = false;
    }
  };
  el.appendChild(box);
}
// 支払いの決済会社：配送は Stripe。店頭受取の事前払いは、実際の支払いの記録で決める（Square の店・Stripe の店がある）
const PAY_PROVIDER = (o) => o.fulfillment === "delivery" || o.card_required || (o.order_payments || []).some((p) => p.provider === "stripe" && p.status === "completed") ? "Stripe" : "Square";
/* 配送の予約（2026-10-05）。一覧の受取日の欄は「発送日」（＝作る日）。カードの印でお届け日・支払い待ちが分かるように */
function deliveryBadges(o) {
  if (o.fulfillment !== "delivery") return "";
  const [, m, d] = String(o.delivery_date || "").split("-").map(Number);
  return `<span class="status-badge st-delivery" title="配送のご予約。一覧の日付は発送日です">🚚 配送・お届け ${m}/${d} ${esc(o.delivery_time || "")}</span>` +
    (laterPay(o) ? laterPayBadge(o)
      : reviewPending(o) ? ""   // 見積もりの途中（承諾のあとに払う・2026-12-30）
      : o.payment_status !== "paid" && o.status !== "canceled" && !o.payment_due_at
        ? `<span class="status-badge st-unpaid" title="お見積もりは承諾済み。お客様が予約の確認ページから払います（期限なし）。払われるまで発送しないでください">カード未払い</span>`
      : o.payment_status !== "paid" && o.status !== "canceled" ? `<span class="status-badge st-unpaid" title="お客様がカードなどで支払うと確定します。30分で払われなければ自動で取り消されます">支払い待ち</span>` : "");
}
function prepayBadge(o) {
  const refunding = (o.order_refunds || []).some((r) => r.status === "pending");
  if (!(o.paid_amount > 0)) return refunding ? `<span class="status-badge st-refund">返金処理中</span>`
    : o.card_required || o.fulfillment === "delivery" ? cardRequiredBadge(o) : laterPayBadge(o);
  if (o.fulfillment === "delivery" || o.card_required) return `<span class="status-badge st-prepaid" title="お客様がご注文のときにカード（Stripe）でお支払い済み">💳 カード払い済み</span>` +
    (refunding ? `<span class="status-badge st-refund">返金処理中</span>` : "");
  const p = prepayNumbers(o);
  return `<span class="status-badge st-prepaid" title="${PAY_PROVIDER(o)}で事前にお支払い済み">💳 事前払い ${yen(o.paid_amount)}</span>` +
    (p.over > 0 ? `<span class="status-badge st-refund">返金 ${yen(p.over)} 未対応</span>`
      : p.due > 0 ? `<span class="status-badge st-prepaid">当日 ${yen(p.due)}</span>` : "") +
    (refunding ? `<span class="status-badge st-refund">返金処理中</span>` : "");
}
/* 店頭受取の「カード払いのみ」の店の予約（2026-11-09）。注文直後は配送と同じ「支払い待ち」、見積もりの承諾後は「カード未払い」 */
function cardRequiredBadge(o) {
  if (!o.card_required || o.fulfillment === "delivery" || o.payment_status === "paid" || o.status === "canceled") return "";
  if (laterPay(o)) return laterPayBadge(o);
  return o.payment_due_at
    ? `<span class="status-badge st-unpaid" title="お客様がカードで支払うと確定します。30分で払われなければ自動で取り消されます">支払い待ち</span>`
    : `<span class="status-badge st-unpaid" title="お客様が予約の確認ページからカードで払います（期限なし）">カード未払い</span>`;
}
function renderRefundBox(el, o) {
  const box = document.createElement("div");
  box.className = "confirm-box refund-box";
  const p = prepayNumbers(o);
  const lines = (o.order_refunds || []).map((r) =>
    `<li>${new Date(r.created_at).toLocaleString("ja-JP")}　${yen(r.amount)}　${
      { pending: "返金処理中", completed: "返金済み", failed: "返金できませんでした" }[r.status] || esc(r.status)}${
      r.status === "failed" && r.error ? `<br><small>${esc(r.error)}</small>` : ""}</li>`).join("");
  box.innerHTML = (lines ? `<p>返金の記録</p><ul class="refund-list">${lines}</ul>` : "") +
    (o.paid_amount > 0 ? `<label class="field">返金する金額（円）
        <input class="refund-amount" type="number" min="1" max="${esc(o.paid_amount)}" step="1" value="${esc(p.over || o.paid_amount)}"></label>
      <button type="button" class="pill danger refund-btn">${PAY_PROVIDER(o)}で返金する</button>
      <p class="small">お客様が払った方法（カード・PayPayなど）へ返金されます。取り消しはできません。コンビニ払い・銀行振込で払われた分は、Stripeがお客様に返金先の口座をメールで聞いてから返金します（それまで「返金処理中」）。</p>` : "");
  el.appendChild(box);
  box.querySelector(".refund-btn")?.addEventListener("click", async (e) => {
    const button = e.currentTarget;
    const amount = Number(box.querySelector(".refund-amount").value);
    if (!Number.isInteger(amount) || amount < 1 || amount > o.paid_amount) { toast(`1〜${o.paid_amount}円で入れてください`); return; }
    if (!confirm(`No.${o.order_number} ${o.customer_name}様に ${yen(amount)} を返金しますか？\n（${PAY_PROVIDER(o)}からお客様が払った方法へ返金されます。取り消しはできません）`)) return;
    button.disabled = true;
    try {
      // 配送のカード払いは Stripe（delivery-payments）、店頭予約の事前払いは Square（square-payments）
      const res = await fetch(`${CONFIG.url}/functions/v1/${PAY_PROVIDER(o) === "Stripe" ? "delivery-payments" : "square-payments"}`, {
        method: "POST",
        headers: { apikey: CONFIG.anonKey, Authorization: `Bearer ${state.session.access_token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ action: "refund", order_id: o.id, amount }),
      });
      const r = await res.json().catch(() => ({}));
      if (!r.ok) throw new Error(r.message || "返金できませんでした");
      toast("返金を受け付けました");
    } catch (err) { toast(err.message); }
    await loadOrders();
  });
}
/* 承諾済みの予約に出し直した見積もり（お客様の承諾待ち）を、予約に付ける（2026-12-01）。
 * 予約の読み込みに埋め込まず別に読む＝列がまだ無いDB・読み込み失敗でも、予約一覧そのものは出る */
async function attachPendingQuotes(orders) {
  const ids = [...new Set(orders.map((o) => o.pending_quote_id).filter(Boolean))];
  for (const o of orders) o.pending = null;
  if (!ids.length) return;
  try {
    const rows = await api("GET", `/rest/v1/order_quotes?tenant_id=eq.${state.tenantId}&id=in.(${ids.join(",")})&select=*`);
    const byId = new Map((rows || []).map((q) => [q.id, q]));
    for (const o of orders) o.pending = byId.get(o.pending_quote_id) || null;
  } catch { /* 出し直しの表示だけあきらめる */ }
}
/* ---------- 見積もり中のやり取り（チャット型・2026-12-03 まりほ「DMみたいにチャットみたいになってるのが一番使いやすい」） ----------
 * 確定前（確認待ち・承諾待ち）の予約で、お店とお客様がメッセージ・質問カード・見積もりを送り合う。
 * 店ごとの切り替え tenants.quote_chat が false の店・列がまだ無いDBでは、今までの見積もり欄のまま。 */
const chatOn = (o) => !!state.quoteChat && reviewPending(o) && o.status !== 'canceled';
// どちらの番か（shop＝お店の番／cust＝お客様の返事待ち）：最後に動いたのがお客様なら、お店の番
function chatTurn(o, msgs) {
  let at = new Date(o.created_at).getTime(), who = 'cust';
  const put = (iso, w) => { const t = iso ? new Date(iso).getTime() : NaN; if (t >= at) { at = t; who = w; } };
  if (o.quote) put(o.quote.created_at, 'shop');
  for (const r of o.change_requests || []) put(r.created_at, 'cust');
  for (const m of msgs || []) { put(m.created_at, m.sender === 'shop' ? 'shop' : 'cust'); if (m.answered_at) put(m.answered_at, 'cust'); }
  return who === 'cust' ? 'shop' : 'cust';   // 返す値は「次に動く側」
}
async function attachChatTurns(orders) {
  for (const o of orders) o.chatTurn = null;
  try {
    if (state.quoteChat === undefined || state.quoteChatTenant !== state.tenantId) {
      const tenant = state.tenantId;
      const [t] = await api("GET", `/rest/v1/tenants?id=eq.${tenant}&select=quote_chat`);
      state.quoteChat = !!t?.quote_chat; state.quoteChatTenant = tenant;
    }
    const targets = orders.filter(chatOn);
    if (!targets.length) return;
    const by = new Map();
    for (let i = 0; i < targets.length; i += 100) {
      const rows = await api("GET", `/rest/v1/order_messages?tenant_id=eq.${state.tenantId}&order_id=in.(${targets.slice(i, i + 100).map((o) => o.id).join(",")})&select=order_id,sender,kind,answered_at,created_at&limit=5000`);
      for (const m of rows || []) { if (!by.has(m.order_id)) by.set(m.order_id, []); by.get(m.order_id).push(m); }
    }
    for (const o of targets) o.chatTurn = chatTurn(o, by.get(o.id));
  } catch { if (state.quoteChatTenant !== state.tenantId) { state.quoteChat = false; state.quoteChatTenant = state.tenantId; } /* やり取りの印だけあきらめる（列・表がまだ無いDBでも一覧は出す） */ }
}
const kickMailWorker = () => fetch(`${CONFIG.url}/functions/v1/send-order-emails`, { method: "POST", headers: { apikey: CONFIG.anonKey, Authorization: `Bearer ${CONFIG.anonKey}` } }).catch(() => {});

/** やり取りの箱を作る。quoteForm＝今までの見積もりの入力欄（「見積もりを送る」を選んだときだけ出す）。
 *  readOnly＝確定後・キャンセル後に、それまでのやり取りを読むだけ（メッセージが1つも無ければ箱ごと出さない） */
/* お店がやり取りに付ける画像を上げる（2026-12-03）。長辺1600pxのJPEGに縮め、先に台帳の行を作ってから非公開の置き場へ置く */
async function uploadStaffChatImage(orderId, file) {
  const { blob, w, h } = await new Promise((resolve, reject) => {
    const img = new Image(), url = URL.createObjectURL(file);
    img.onload = () => {
      URL.revokeObjectURL(url);
      const k = Math.min(1, 1600 / Math.max(img.width, img.height)), w = Math.round(img.width * k), h = Math.round(img.height * k);
      const c = document.createElement('canvas'); c.width = w; c.height = h;
      const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, w, h); g.drawImage(img, 0, 0, w, h);
      c.toBlob((blob) => blob ? resolve({ blob, w, h }) : reject(new Error('画像を変換できませんでした')), 'image/jpeg', 0.85);
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('画像を読み込めませんでした')); };
    img.src = url;
  });
  const r = await api('POST', '/rest/v1/rpc/fn_staff_new_message_image', { p_order: orderId, p_content_type: 'image/jpeg', p_bytes: blob.size, p_width: w, p_height: h });
  if (!r?.ok) throw new Error(r?.message || '画像を受け付けられませんでした');
  const put = await fetch(`${CONFIG.url}/storage/v1/object/order-images/${r.path}`, {
    method: 'POST', headers: { apikey: CONFIG.anonKey, Authorization: `Bearer ${state.session.access_token}`, 'Content-Type': 'image/jpeg' }, body: blob,
  });
  if (!put.ok) throw new Error('画像を送れませんでした。もう一度お試しください');
  return { id: r.id, url: URL.createObjectURL(blob) };
}
// カードを閉じる・一覧を読み直すとカードの中身は作り直されるので、送っていない文はここに持っておく（2026-12-15）
const chatDrafts = new Map();
const keepDraft = (input, key) => { input.value = chatDrafts.get(key) || ''; input.addEventListener('input', () => { if (input.value.trim()) chatDrafts.set(key, input.value); else chatDrafts.delete(key); }); };
function renderOrderChat(o, quoteForm, readOnly = false) {
  const mk = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  const when = (iso) => new Date(iso).toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  const wrap = mk('div', 'chat');
  const head = mk('div', 'chat-head'); const turn = mk('span', 'chat-turn');
  head.append(mk('p', 'qv-title', 'お客様とのやり取り'), turn);
  const thread = mk('div', 'chat-thread'); thread.append(mk('p', 'chat-sys', '読み込み中…'));
  wrap.append(head, thread);

  // 質問の回答に金額が付いていたら、見積もり欄の上に「内訳に入れる」を出す（もう内訳にある品名は出さない）
  const imgUrl = new Map();   // 画像の番号 → 署名つきURL
  const sug = mk('div', 'chat-sug'); sug.hidden = true;
  const paintSug = (msgs) => {
    sug.replaceChildren();
    const have = new Set([...(quoteForm ? quoteForm.querySelectorAll('.qi-label') : [])].map((i) => i.value.trim()));
    for (const m of msgs) {
      const hit = m.kind === 'question' && m.question?.type === 'choice' && m.answer != null && /^(.+)（([＋−])([\d,]+)円）$/.exec(m.answer);
      if (!hit || have.has(hit[1])) continue;
      const amount = Number(hit[3].replace(/,/g, '')) * (hit[2] === '−' ? -1 : 1);
      const line = mk('div', 'chat-sug-row'); const b = mk('button', 'btn-secondary', '内訳に入れる'); b.type = 'button';
      b.onclick = () => {
        const add = quoteForm.querySelector('.qi-add'); if (!add) return;
        add.click();
        const r = [...quoteForm.querySelectorAll('.qi-row')].pop(); if (!r) return;
        r.querySelector('.qi-label').value = hit[1];
        const a = r.querySelector('.qi-amount'); a.value = String(amount); a.dispatchEvent(new Event('input', { bubbles: true }));
        line.remove(); if (!sug.children.length) sug.hidden = true;
      };
      line.append(mk('span', null, `回答：${m.answer}`), b); sug.append(line);
    }
    sug.hidden = !sug.children.length;
  };
  const paint = (msgs, quotes) => {
    if (!readOnly && quoteForm) paintSug(msgs);
    if (readOnly) { if (!msgs.length) { wrap.remove(); return; } turn.hidden = true; }
    const ev = [{ at: o.created_at, type: 'sys', text: '追加のご希望つきで、ご予約が入りました（未確定）' }];
    for (const q of quotes) ev.push({ at: q.created_at, type: 'quote', q });
    for (const r of o.change_requests || []) ev.push({ at: r.created_at, who: 'cust', type: 'msg', text: `修正のお願い：${(r.reasons || []).join('・')}${r.comment ? '\n' + r.comment : ''}`, photos: (r.images || []).length });
    for (const m of msgs) ev.push(m.kind === 'question' ? { at: m.created_at, type: 'question', m } : { at: m.created_at, who: m.sender === 'shop' ? 'shop' : 'cust', type: 'msg', text: m.body, ids: m.images || [], photos: (m.images || []).length });
    ev.sort((a, b) => new Date(a.at) - new Date(b.at));
    thread.replaceChildren();
    for (const e of ev) {
      if (e.type === 'sys') { thread.append(mk('p', 'chat-sys', `${when(e.at)}　${e.text}`)); continue; }
      const mine = e.type !== 'msg' || e.who === 'shop';
      const row = mk('div', 'chat-row ' + (mine ? 'mine' : 'them'));
      row.append(mk('span', 'chat-meta', `${mine ? (state.tenantName || 'お店') : (o.customer_name || 'お客様') + ' 様'}　${when(e.at)}`));   // 「お店」でなく店名（2026-12-06 まりほ）
      if (e.type === 'msg') {
        const b = mk('div', 'chat-bubble', e.text);
        const pics = (e.ids || []).map((id) => imgUrl.get(id)).filter(Boolean);
        if (pics.length) { const g = mk('span', 'chat-pics'); for (const u of pics) { const a = mk('a'); a.href = u; a.target = '_blank'; a.rel = 'noopener'; const im = mk('img'); im.src = u; im.alt = '送られた画像'; a.append(im); g.append(a); } b.append(g); }
        else if (e.photos) b.append(mk('span', 'chat-photo', `📷 写真${e.photos}枚（「添付画像」に出ます）`));
        row.append(b);
      } else if (e.type === 'question') {
        const c = mk('div', 'chat-card'); const x = e.m.question || {};
        const st = mk('span', e.m.answer != null ? 'chat-st ok' : 'chat-st', e.m.answer != null ? '回答済み' : 'お客様の回答待ち');
        c.append(mk('span', 'chat-tag q', '質問'), st, mk('p', 'chat-q', x.text));
        if (e.m.answer != null) c.append(mk('p', 'chat-a', `→ ${e.m.answer}`));
        else c.append(mk('p', 'chat-opts', x.type === 'choice' ? `選択肢：${(x.choices || []).join('／')}` : '自由に書いて答えてもらいます'));
        row.append(c);
      } else {
        const q = e.q, cur = q.id === o.current_quote_id, c = mk('div', 'chat-card' + (cur ? '' : ' old'));
        c.append(mk('span', 'chat-tag est', `お見積もり${q.revision > 1 ? `（${q.revision}回目）` : ''}`),
          mk('span', q.accepted_at ? 'chat-st ok' : cur ? 'chat-st' : 'chat-st gray', q.accepted_at ? '確定済み' : cur ? (new Date(q.expires_at) <= new Date() ? '回答期限切れ' : 'お客様の確定待ち') : '古い見積もり'));
        if ((q.shop_message || '').trim()) c.append(mk('p', 'chat-opts', q.shop_message));
        if (Array.isArray(q.items)) for (const it of q.items) { const l = mk('div', 'chat-line'); l.append(mk('span', null, it.label), mk('span', null, it.amount == null ? '' : yen(it.amount))); c.append(l); }
        // 「仕上がりの条件・補足」に書いた文もお客様に届いているので、ここに出す（2026-12-15 まりほ「送ったはずの文が見えない」）。内訳の無い古い見積もりは description に全部入っている
        const extra = Array.isArray(q.items) ? (q.note || '').trim() : (q.description || '').trim();
        if (extra) c.append(mk('p', 'chat-opts', Array.isArray(q.items) ? `仕上がりの条件・補足：\n${extra}` : extra));
        const sum = mk('div', 'chat-line chat-sum'); sum.append(mk('span', null, '税込総額'), mk('span', null, yen(q.quoted_amount ?? q.amount))); c.append(sum);
        if (Array.isArray(q.questions) && q.questions.length) c.append(mk('p', 'chat-opts', `質問 ${q.questions.length}件つき${cur ? '（確定するときに答えてもらいます）' : ''}`));
        row.append(c);
      }
      thread.append(row);
    }
    if (readOnly) { thread.scrollTop = thread.scrollHeight; return; }
    const t = chatTurn(o, msgs); o.chatTurn = t;
    turn.className = 'chat-turn ' + (t === 'shop' ? 'me' : 'wait');
    turn.textContent = t === 'shop' ? 'お店の番です' : 'お客様の返事待ち';
    // 一覧の印も合わせる（送った直後に「お店の番」のまま残らないように）
    let n = wrap.parentElement; while (n && !n.querySelector(':scope > .order-head')) n = n.parentElement;
    const badge = n && n.querySelector(':scope > .order-head .status-badge.st-image:not(.photo-badge)');
    if (badge) {
      const base = badge.textContent.replace('・お店の番', ''), label = REVIEW[o.review_state] || '';
      badge.textContent = t === 'shop' && label && base.startsWith(label) ? label + '・お店の番' + base.slice(label.length) : base;
      badge.classList.toggle('st-myturn', t === 'shop');
    }
    thread.scrollTop = thread.scrollHeight;
  };
  const refresh = async () => {
    try {
      const [msgs, quotes] = await Promise.all([
        api("GET", `/rest/v1/order_messages?tenant_id=eq.${state.tenantId}&order_id=eq.${o.id}&select=id,sender,kind,body,question,answer,answered_at,images,created_at&order=created_at.asc,id.asc`),
        api("GET", `/rest/v1/order_quotes?tenant_id=eq.${state.tenantId}&order_id=eq.${o.id}&is_revision=is.false&select=id,revision,created_at,amount,quoted_amount,items,note,description,shop_message,questions,accepted_at,expires_at&order=revision.asc`),
      ]);
      // メッセージに付いた画像（お客様の写真・お店の画像）を、やり取りの中に小さく出す。読めなくても枚数は出る
      const ids = [...new Set((msgs || []).flatMap((m) => m.images || []))];
      if (ids.some((id) => !imgUrl.has(id))) {
        try {
          const rows = await api("GET", `/rest/v1/order_images?tenant_id=eq.${state.tenantId}&order_id=eq.${o.id}&select=id,path`);
          const signed = await signOrderPaths((rows || []).filter((r) => ids.includes(r.id)).map((r) => r.path));
          for (const r of rows || []) if (signed.has(r.path)) imgUrl.set(r.id, signed.get(r.path));
        } catch { /* 枚数の表示にする */ }
      }
      paint(msgs || [], quotes || []);
    } catch (e) { thread.replaceChildren(mk('p', 'chat-sys', `やり取りを読み込めませんでした（${e.message}）`)); }
  };
  refresh();
  if (readOnly) {
    wrap.append(mk('p', 'chat-closed', o.status === 'canceled' ? 'キャンセル済みのため、やり取りは閉じています。' : 'ご予約が確定したため、やり取りは閉じています。'));
    return wrap;
  }

  // 送る欄：メッセージ／質問を送る／見積もりを送る
  const comp = mk('div', 'chat-comp'); const kinds = mk('div', 'chat-kinds');
  const panes = {}, tabs = {};
  const pick = (k) => { for (const [n, b] of Object.entries(tabs)) b.classList.toggle('on', n === k); for (const [n, p] of Object.entries(panes)) p.hidden = n !== k; };
  for (const [k, label] of [['msg', 'メッセージ'], ['q', '質問を送る'], ['est', o.quote ? '見積もりを作り直す' : '見積もりを送る']]) {
    const b = mk('button', 'chat-kind', label); b.type = 'button'; b.onclick = () => pick(k); tabs[k] = b; kinds.append(b);
  }
  const err = mk('p', 'quote-error error'); err.setAttribute('role', 'status');
  const send = async (button, name, args, done) => {
    err.textContent = ''; button.disabled = true;
    try {
      const r = await api('POST', `/rest/v1/rpc/${name}`, args);
      if (!r.ok) throw new Error(r.message);
      toast(r.mailed ? '送りました（お客様にメールでお知らせします）' : '送りました（メールアドレスの無いご予約のため、お知らせメールは送りません）');
      kickMailWorker(); done(); await refresh();
    } catch (e) { err.textContent = e.message; }
    button.disabled = false;
  };
  // メッセージ
  const pm = mk('div', 'chat-pane'); const pmRow = mk('div', 'chat-sendrow'); const ta = mk('textarea'); ta.rows = 2; ta.maxLength = 1000; ta.placeholder = 'お客様へのメッセージ';
  const bm = mk('button', 'btn-primary', '送る'); bm.type = 'button'; keepDraft(ta, o.id + ':msg');
  // 画像（3枚まで）：選んだらすぐ非公開の置き場へ上げ、「送る」でメッセージに付ける（送らなければ24時間で消える）
  const shots = [], pick3 = mk('div', 'quote-photos'), thumbs = mk('div', 'quote-photo-list');
  const fin = mk('input'); fin.type = 'file'; fin.accept = 'image/*'; fin.multiple = true; fin.hidden = true;
  const addImg = mk('button', 'btn-secondary quote-photo-add', '📷 画像を選ぶ（3枚まで）'); addImg.type = 'button';
  const imgMsg = mk('p', 'quote-photo-msg');
  const drawShots = () => {
    thumbs.replaceChildren(...shots.map((p, n) => {
      const f = mk('figure'); const im = mk('img'); im.src = p.url; im.alt = '送る画像';
      const x = mk('button', null, '×'); x.type = 'button'; x.setAttribute('aria-label', 'この画像を外す'); x.onclick = () => { shots.splice(n, 1); drawShots(); };
      f.append(im, x); return f;
    }));
    addImg.hidden = shots.length >= 3;
  };
  addImg.onclick = () => fin.click();
  fin.onchange = async () => {
    const files = [...fin.files].slice(0, 3 - shots.length); fin.value = '';
    addImg.disabled = true; bm.disabled = true;   // 上げている間は、続けて選ぶ・送るを止める
    for (const file of files) {
      imgMsg.textContent = '送信中…';
      try { shots.push(await uploadStaffChatImage(o.id, file)); drawShots(); imgMsg.textContent = ''; }
      catch (e) { imgMsg.textContent = e.message; break; }
    }
    addImg.disabled = false; bm.disabled = false;
  };
  pick3.append(thumbs, addImg, fin, imgMsg);
  bm.onclick = () => {
    const v = ta.value.trim(); if (!v && !shots.length) return;
    send(bm, 'fn_staff_send_order_message', { p_order: o.id, p_body: v, p_images: shots.length ? shots.map((p) => p.id) : null }, () => { ta.value = ''; chatDrafts.delete(o.id + ':msg'); shots.length = 0; drawShots(); });
  };
  pmRow.append(ta, bm); pm.append(pmRow, pick3); panes.msg = pm;
  // 質問カード
  const pq = mk('div', 'chat-pane');
  const qt = mk('textarea', 'qq-text'); qt.rows = 3; qt.maxLength = 500; qt.placeholder = '質問（例：中のフルーツはどれにしますか？）';
  const qk = mk('select'); qk.innerHTML = '<option value="choice">選んでもらう</option><option value="text">自由に書いてもらう</option>';
  const cl = mk('div', 'chat-choices'), tools = mk('div', 'chat-tools');
  const addC = (label = '') => { const r = mk('div', 'chat-choice'); const i = mk('input', 'cc-label'); i.maxLength = 45; i.placeholder = '選択肢'; i.value = label; const a = mk('input', 'cc-amount'); a.type = 'number'; a.step = '1'; a.inputMode = 'numeric'; a.placeholder = '金額（任意）'; a.setAttribute('aria-label', 'この選択肢の金額（任意）'); const x = mk('button', 'qi-del', '×'); x.type = 'button'; x.setAttribute('aria-label', 'この選択肢を消す'); x.onclick = () => r.remove(); r.append(i, a, x); cl.append(r); };
  // 金額を入れた選択肢は「2段にする（＋2,000円）」の形でお客様に出す。合計には自動で入らない（見積もりの内訳に入れる）
  const withAmount = (label, n) => !n ? label : `${label}（${n > 0 ? '＋' : '−'}${Math.abs(n).toLocaleString('ja-JP')}円）`;
  const amountNote = mk('p', 'chat-opts', '金額を入れると、選択肢に「（＋500円）」のように出ます。合計には自動で入らないので、見積もりの内訳に入れてください。');
  const syncQ = () => { const on = qk.value === 'choice'; cl.hidden = !on; tools.hidden = !on; amountNote.hidden = !on; };
  const resetQ = () => { qt.value = ''; chatDrafts.delete(o.id + ':q'); qk.value = 'choice'; cl.replaceChildren(); addC(); addC(); syncQ(); };
  const ba = mk('button', 'btn-secondary', '＋ 選択肢を足す'); ba.type = 'button'; ba.onclick = () => addC();
  const by = mk('button', 'btn-secondary', 'はい／いいえを入れる'); by.type = 'button'; by.onclick = () => { cl.replaceChildren(); addC('はい'); addC('いいえ'); };
  tools.append(ba, by); qk.onchange = syncQ;
  const bq = mk('button', 'btn-primary', '質問を送る'); bq.type = 'button';
  bq.onclick = () => {
    const text = qt.value.trim(), type = qk.value;
    const raw = [...cl.querySelectorAll('.chat-choice')].map((r) => ({ label: r.querySelector('.cc-label').value.trim(), amount: r.querySelector('.cc-amount').value.trim() })).filter((c) => c.label);
    if (type === 'choice' && raw.some((c) => c.amount && !/^-?\d+$/.test(c.amount))) { err.textContent = '選択肢の金額は整数で入れてください（なしでも送れます）'; return; }
    const choices = raw.map((c) => withAmount(c.label, Number(c.amount) || 0));
    if (!text) { err.textContent = '質問の文を入れてください'; return; }
    if (type === 'choice' && choices.length < 2) { err.textContent = '選択肢を2つ以上入れてください'; return; }
    send(bq, 'fn_staff_send_order_question', { p_order: o.id, p_text: text, p_type: type, p_choices: type === 'choice' ? choices : null }, resetQ);
  };
  pq.append(qt, qk, cl, tools, amountNote, bq); panes.q = pq; { const d = chatDrafts.get(o.id + ':q'); resetQ(); keepDraft(qt, o.id + ':q'); if (d) { qt.value = d; chatDrafts.set(o.id + ':q', d); } }
  // 見積もり（今までの入力欄をそのまま使う）
  const pe = mk('div', 'chat-pane'); pe.append(sug, quoteForm); panes.est = pe;
  comp.append(kinds, pm, pq, pe, err);
  wrap.append(comp);
  pick(!chatDrafts.get(o.id + ':msg') && chatDrafts.get(o.id + ':q') ? 'q' : 'msg');
  return wrap;
}

/* お客様からの「修正のお願い」のうち、今の見積もりに対するもの（お店が作り直すまで残る・2026-10-20） */
function pendingChange(o) {
  const id = o.pending ? o.pending.id : (o.review_state === 'quoted' ? o.current_quote_id : null);
  if (!id) return null;
  return (o.change_requests || []).find(r => r.quote_id === id) || null;
}
function renderQuoteEditor(el,o) {
  const box = document.createElement('div'); box.className = 'confirm-box quote-editor';
  const q = o.quote;
  const ch = pendingChange(o);
  // 修正のお願い／今の見積もり／質問と回答を、それぞれ見出し付きのまとまりで出す（2026-11-06 まりほ指摘「どうなってるかわからん」）
  const mk = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  const kv = (k, v) => { const r = mk('div', 'qv-kv'); r.append(mk('span', 'qv-k', k), mk('span', 'qv-v', v)); return r; };
  const when = (iso) => new Date(iso).toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  if (ch) {
    const p = mk('div', 'quote-change-note');
    p.append(mk('p', 'qv-title', `お客様から修正のお願い（${when(ch.created_at)}）`));
    p.append(kv('直してほしいところ', (ch.reasons || []).join('・')));
    if (ch.comment) p.append(kv('ひとこと', ch.comment));
    if ((ch.images || []).length) p.append(kv('写真', `${ch.images.length}枚（下の「添付画像」）`));
    p.append(mk('p', 'qv-foot', o.pending ? '↓ 下の「変更後のお見積もりを作り直して送り直す」で直して、もう一度送ってください。（ご予約は前に確定した内容のままです）'
      : chatOn(o) ? '↓ 下の「見積もりを作り直す」で直して、もう一度送ってください。' : '↓ 下の「お見積もりを作り直して送る」で直して、もう一度送ってください。'));
    box.appendChild(p);
  }
  // 承諾済みの予約に出し直した見積もり（お客様の承諾待ち）。承諾されるまで、ご予約は下の「今のお見積もり」のまま（2026-12-01）
  const pend = o.review_state === 'accepted' ? o.pending : null;
  const showQuote = (q, ch, isPending) => {
    const v = mk('div', isPending ? 'quote-view quote-view-pending' : 'quote-view');
    const head = mk('div', 'qv-head');
    head.append(mk('p', 'qv-title', isPending ? `変更後のお見積もり（${q.revision}回目）` : `今のお見積もり（${q.revision}回目）`));
    head.append(mk('span', q.accepted_at ? 'qv-state qv-ok' : 'qv-state qv-wait', q.accepted_at ? `承諾済み ${when(q.accepted_at)}`
      : isPending ? (new Date(q.expires_at) <= new Date() ? '回答期限切れ・ご予約は前の内容のまま' : 'お客様の承諾待ち・ご予約は前の内容のまま') : '未承諾・製造に進めないでください'));
    v.append(head);
    if (Array.isArray(q.items)) {
      const t = mk('div', 'qv-lines');
      for (const it of q.items) { const r = mk('div', 'qv-line'); r.append(mk('span', null, it.label), mk('span', null, it.amount == null ? '' : yen(it.amount))); t.append(r); }
      for (const a of (q.answers || []).filter(a => a.amount)) { const r = mk('div', 'qv-line'); r.append(mk('span', null, `${a.answer}（ご回答）`), mk('span', null, yen(a.amount))); t.append(r); }
      const r = mk('div', 'qv-line qv-total'); r.append(mk('span', null, '税込総額'), mk('span', null, yen(q.amount))); t.append(r);
      v.append(t);
      if ((q.shop_message || '').trim()) v.append(kv('お客様へのひとこと', q.shop_message));
      if ((q.note || '').trim()) v.append(kv('仕上がりの条件', q.note));
      if ((q.customer_comment || '').trim()) v.append(kv('お客様からのひとこと', q.customer_comment));
    } else {
      v.append(mk('p', 'qv-desc', `${yen(q.amount)}（税込総額）\n${q.description}`));
    }
    // 質問ごとに「回答」を並べる。承諾後は確定した回答、承諾前は修正のお願いと一緒に届いた回答
    const qs = Array.isArray(q.questions) ? q.questions : [];
    const ans = q.accepted_at ? (q.answers || []) : (ch?.answers || []);
    if (qs.length) {
      v.append(mk('p', 'qv-sub', 'お客様への質問と回答'));
      const ol = mk('ol', 'qv-qs');
      qs.forEach((x, i) => {
        const li = mk('li');
        const opts = ['choice', 'multi'].includes(x.type) ? x.choices.map(c => c.label + (c.amount ? `（${c.amount > 0 ? '＋' : '−'}${yen(Math.abs(c.amount))}）` : '')).join('／') : x.type === 'image' ? '写真で回答' : '自由に書く';
        li.append(mk('span', 'qv-q', x.text), mk('span', 'qv-opts', `選択肢：${opts}${x.type === 'multi' ? '（いくつでも）' : ''}${x.image_url ? '・見本画像あり' : ''}`));
        const a = ans[i];
        li.append(a && a.answer != null ? mk('span', 'qv-a', `回答：${a.answer}`) : mk('span', 'qv-a qv-none', q.accepted_at ? '回答：なし' : '回答：まだありません（お客様が確定するときに答えます）'));
        ol.append(li);
      });
      v.append(ol);
    }
    if (!q.accepted_at) v.append(kv('回答期限', new Date(q.expires_at).toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', weekday: 'short', hour: '2-digit', minute: '2-digit' })));
    box.appendChild(v);
    return v;
  };
  if (pend) {
    const v = showQuote(pend, ch, true);
    const wd = mk('button', 'btn-secondary requote-withdraw', 'この変更を取り下げる');
    wd.type = 'button';
    wd.onclick = async () => {
      if (!confirm('変更後のお見積もりを取り下げますか？\nご予約は、前に確定した内容と金額のままです。（お客様へのメールは送りません）')) return;
      wd.disabled = true;
      try {
        const r = await api('POST', '/rest/v1/rpc/fn_withdraw_requote', { p_order: o.id, p_quote: pend.id });
        if (!r.ok) throw new Error(r.message);
        toast('変更後のお見積もりを取り下げました');
        await loadOrders();
      } catch (e) { toast(e.message); wd.disabled = false; }
    };
    v.append(wd);
  }
  if (q) showQuote(q, pend ? null : ch, false);
  // SELECTTYPEから移した承認待ち（見積もりの話ではない）。旧側で承認したら、ここで確定にするだけ（2026-09-30）
  if (!q && o.review_state === 'requested' && o.status === 'new' && String(o.internal_memo || '').startsWith('SELECTTYPE')) {
    const p = document.createElement('p');
    p.textContent = '旧予約フォーム（SELECTTYPE）から移した、承認待ちのご予約です。SELECTTYPEで承認したら「確定にする」を押してください（お客様へのメールは送りません）。キャンセルした場合は、下のキャンセルを使ってください。';
    const btn = document.createElement('button');
    btn.type = 'button'; btn.className = 'btn-primary'; btn.textContent = '確定にする';
    btn.onclick = async () => {
      if (!confirm(`No.${o.order_number} ${o.customer_name}様のご予約を確定にしますか？`)) return;
      btn.disabled = true;
      try {
        const r = await api('POST', '/rest/v1/rpc/fn_confirm_migrated_order', { p_order: o.id });
        if (!r.ok) throw new Error(r.message);
        toast('確定にしました');
        await loadOrders();
      } catch (e) { toast(e.message); btn.disabled = false; }
    };
    box.append(p, btn);
    el.appendChild(box);
    return;
  }
  // 払ったあとの配送は金額を変えられない（差額を受け取る場所が無い）。キャンセル＝返金して入れ直す
  const shipPaid = o.fulfillment === 'delivery' && o.payment_status === 'paid';
  if (shipPaid && o.review_state === 'accepted' && o.status !== 'canceled') box.append(mk('p', 'small', 'お支払い済みの配送のご予約は、内容・金額を変えられません。変えるときは、キャンセル（返金）して入れ直してください。'));
  const requote = o.review_state === 'accepted' && !!q && !shipPaid && ['new', 'confirmed', 'in_production'].includes(o.status);
  if ((reviewPending(o) && o.status !== 'canceled') || requote) {
    // 承諾済みの作り直し：確定した内訳（回答で足された金額も1行ずつ）をもとに直す。質問は入れ直す
    const seed = !requote ? q : pend || {
      items: Array.isArray(q.items)
        ? [...q.items,
            ...(q.answers || []).map(a => a.amount ? { label: `${a.answer}（ご回答）`.slice(0, 100), amount: a.amount } : { label: `${a.question} → ${a.answer}`.slice(0, 100), amount: null }),
            ...((q.customer_comment || '').trim() ? [{ label: `お客様のひとこと：${q.customer_comment.trim()}`.slice(0, 100), amount: null }] : [])]
        : [{ label: '確定した内容', amount: q.amount }],
      note: q.note ?? (Array.isArray(q.items) ? '' : q.description), questions: [], shop_message: '',
    };
    // 見積もりは内訳（1行ずつ）＋仕上がりの条件＋お客様への質問（選ぶ／自由に書く・選択肢に金額）（2026-10-20 まりほ要望）
    const form = document.createElement('form'); form.className = 'quote-form';
    const first = (o.order_items || [])[0];
    const base = first ? `${first.product_name_snapshot || 'ケーキ'} ${first.variant_label_snapshot || ''}（予約時の選択分）`.replace(/\s+（/, '（') : '予約時の選択分';
    const ship = o.fulfillment === 'delivery';   // 配送の見積もりは送料込み。「送料」の行は消せない（サーバーも確かめる・2026-12-30）
    const items = Array.isArray(seed?.items) && seed.items.length ? seed.items
      : ship ? [{ label: base, amount: o.total_amount - (o.shipping_fee || 0) }, { label: '送料', amount: o.shipping_fee || 0 }]
      : [{ label: base, amount: o.total_amount }];
    const questions = Array.isArray(seed?.questions) ? seed.questions : [];
    form.innerHTML = `<p class="qv-title">${requote ? '内容・金額を変更して、お見積もりを送り直す' : q ? 'お見積もりを作り直して送る' : 'お見積もりを作って送る'}</p><p>${requote
        ? 'お客様がもう一度承諾するまで、ご予約は前に確定した内容と金額のままです（製造数もそのまま）。承諾されると、新しい内容と金額に置き換わります。'
        : '追加希望を確認し、内訳と税込総額をお客様へ提示します。承諾前も枠は仮押さえ中です。回答期限が過ぎても自動キャンセルされません。'}</p>
      <p class="field-label">お見積もりの内訳（1行ずつ・税込）</p>
      <div class="qi-rows"></div>
      ${ship ? '<p class="small">送料は「送料」の行で変えられます（大きいケーキは高くする・送料無料は 0 にするなど）。</p>' : ''}
      <button type="button" class="btn-secondary qi-add">＋ 行を足す</button>
      <p class="qi-total"></p>
      <label class="field">お客様へのひとこと（任意）<textarea class="quote-shopmsg" rows="2" maxlength="1000" placeholder="例：ハイビスカスを1輪にして調整しました">${esc(seed?.shop_message || '')}</textarea></label>
      <label class="field">仕上がりの条件・補足（任意）<textarea class="quote-description" rows="3" maxlength="2000" placeholder="例：手作りのため、色味や形はイメージと多少異なる場合がございます">${esc(seed?.note ?? (Array.isArray(seed?.items) ? '' : (seed?.description || '')))}</textarea></label>
      <p class="field-label">お客様への質問（任意）<small>お客様は答えないと確定できません。「選ぶ」の選択肢に金額を入れると、選んだ分が合計に足されます。</small></p>
      <div class="qq-list"></div>
      <button type="button" class="btn-secondary qq-add">＋ 質問を足す</button>
      <label class="field">回答期限（この端末の時刻）<input class="quote-expiry" type="datetime-local" required></label>
      <button class="btn-primary" type="submit">${requote ? '変更後の見積もりをメールで案内' : q ? '見積もりを更新してメールで案内' : '見積もりをメールで案内'}</button><p class="quote-error error" role="status"></p>`;
    const rows = form.querySelector('.qi-rows'), qlist = form.querySelector('.qq-list');
    const total = () => [...rows.querySelectorAll('.qi-row')].reduce((n, r) => n + (Number(r.querySelector('.qi-amount').value) || 0), 0);
    const showTotal = () => { form.querySelector('.qi-total').textContent = `${ship ? '税込総額（送料込み）' : 'ケーキ全体の税込総額'}：${yen(total())}`; };
    const addRow = (it = { label: '', amount: '' }) => {
      const r = document.createElement('div'); r.className = 'qi-row';
      r.innerHTML = `<input class="qi-label" maxlength="100" placeholder="品名（例：うさぎのマジパン2体）" value="${esc(it.label)}"><input class="qi-amount" type="number" step="1" inputmode="numeric" placeholder="金額（なしも可）" value="${esc(it.amount ?? '')}"><button type="button" class="qi-del" aria-label="この行を消す">×</button>`;
      r.querySelector('.qi-amount').oninput = showTotal;
      if (ship && String(it.label).trim() === '送料' && !rows.querySelector('.qi-ship')) {
        r.classList.add('qi-ship');
        r.querySelector('.qi-label').readOnly = true; r.querySelector('.qi-amount').placeholder = '送料（無料は 0）';
        r.querySelector('.qi-del').style.visibility = 'hidden';
      }
      r.querySelector('.qi-del').onclick = () => { r.remove(); showTotal(); };
      rows.append(r);
    };
    // 選択肢の金額は必要なときだけ（「選択肢に金額を付ける」で出す）（2026-10-22 まりほ「金額の選択肢しか作れないのちょい困る」）
    const addChoice = (box, c = { label: '', amount: '' }) => {
      const r = document.createElement('div'); r.className = 'qc-row';
      r.innerHTML = `<input class="qc-label" maxlength="60" placeholder="選択肢（例：いちご）" value="${esc(c.label)}"><input class="qc-amount" type="number" step="1" inputmode="numeric" placeholder="＋円" value="${esc(c.amount || '')}"><button type="button" class="qi-del" aria-label="この選択肢を消す">×</button>`;
      r.querySelector('.qi-del').onclick = () => r.remove();
      box.append(r);
    };
    const QTYPES = [['choice', '1つ選んでもらう'], ['multi', 'いくつでも選んでもらう'], ['text', '自由に書いてもらう'], ['image', '写真を送ってもらう']];
    const addQuestion = (x = { text: '', type: 'choice', choices: [] }) => {
      const d = document.createElement('div'); d.className = 'qq';
      const priced = (x.choices || []).some(c => c.amount);
      d.innerHTML = `<div class="qq-head"><input class="qq-text" maxlength="200" placeholder="質問（例：中のフルーツはどれにしますか？）" value="${esc(x.text)}"><button type="button" class="qi-del" aria-label="この質問を消す">×</button></div>
        <div class="qq-type"><select class="qq-kind">${QTYPES.map(([v, l]) => `<option value="${v}"${(x.type || 'choice') === v ? ' selected' : ''}>${l}</option>`).join('')}</select>
          <button type="button" class="btn-secondary qq-img-add">🖼 見本の画像を付ける</button></div>
        <div class="qq-img"></div>
        <div class="qq-choices"><div class="qq-tools"><button type="button" class="btn-secondary qq-yesno">はい／いいえを入れる</button>
          <label class="qq-price"><input type="checkbox" class="qq-price-on"${priced ? ' checked' : ''}> 選択肢に金額を付ける</label></div>
          <div class="qc-list"></div><button type="button" class="btn-secondary qc-add">＋ 選択肢を足す</button></div>
        <input type="file" accept="image/*" class="qq-img-file" hidden>`;
      const kind = d.querySelector('.qq-kind'), cl = d.querySelector('.qc-list'), chBox = d.querySelector('.qq-choices');
      const priceOn = d.querySelector('.qq-price-on');
      const sync = () => { chBox.hidden = !['choice', 'multi'].includes(kind.value); d.classList.toggle('no-price', !priceOn.checked); };
      kind.onchange = sync; priceOn.onchange = sync;
      (x.choices && x.choices.length ? x.choices : [{ label: '' }, { label: '' }]).forEach(c => addChoice(cl, c));
      d.querySelector('.qc-add').onclick = () => addChoice(cl);
      d.querySelector('.qq-yesno').onclick = () => { cl.replaceChildren(); addChoice(cl, { label: 'はい' }); addChoice(cl, { label: 'いいえ' }); };
      // 見本の画像：公開バケット shop-images の <店>/quote/ に置き、URLを質問に持たせる
      const imgBox = d.querySelector('.qq-img'), file = d.querySelector('.qq-img-file');
      const showImg = (url) => {
        d.dataset.imageUrl = url || '';
        imgBox.innerHTML = url ? `<img src="${esc(url)}" alt="見本の画像"><button type="button" class="qi-del" aria-label="画像を外す">×</button>` : '';
        if (url) imgBox.querySelector('.qi-del').onclick = () => showImg('');
      };
      showImg(x.image_url || '');
      d.querySelector('.qq-img-add').onclick = () => file.click();
      file.onchange = async () => {
        const picked = file.files[0]; file.value = '';
        if (!picked) return;
        try {
          const f = window.ImageCrop ? await ImageCrop.open(picked, { allowOriginal: true, maxSide: 1600, title: '見本の画像の使う範囲を決める' }) : picked;
          if (!f) return;
          const ext = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' }[f.type];
          if (!ext) throw new Error('PNG・JPEG・WebP の画像を選んでください');
          if (f.size > 5 * 1024 * 1024) throw new Error('画像が大きすぎます（5MBまで）');
          const name = `${state.tenantId}/quote/${crypto.randomUUID()}.${ext}`;
          const res = await fetch(`${CONFIG.url}/storage/v1/object/shop-images/${name}`, {
            method: 'POST',
            headers: { apikey: CONFIG.anonKey, Authorization: `Bearer ${state.session.access_token}`, 'Content-Type': f.type, 'cache-control': 'max-age=31536000' },
            body: f,
          });
          if (!res.ok) throw new Error(`画像を送れませんでした (${res.status})`);
          showImg(`${CONFIG.url}/storage/v1/object/public/shop-images/${name}`);
        } catch (e) { toast(e.message); }
      };
      d.querySelector('.qq-head .qi-del').onclick = () => d.remove();
      sync(); qlist.append(d);
    };
    items.forEach(addRow); questions.forEach(addQuestion); showTotal();
    form.querySelector('.qi-add').onclick = () => addRow();
    form.querySelector('.qq-add').onclick = () => addQuestion();
    form.onsubmit = async e => {
      e.preventDefault(); if (!form.reportValidity()) return;
      const err = form.querySelector('.quote-error'); err.textContent = '';
      // 内訳は金額のない行も可（例「仕上がり：ナチュラル」）。合計は金額のある行だけ（2026-10-22）
      const its = [...rows.querySelectorAll('.qi-row')].map(r => ({ label: r.querySelector('.qi-label').value.trim(), amount: r.querySelector('.qi-amount').value.trim() }))
        .filter(it => it.label || it.amount);
      if (!its.length) { err.textContent = '内訳を1行以上入れてください'; return; }
      if (its.some(it => !it.label || (it.amount && !/^-?\d+$/.test(it.amount)))) { err.textContent = '内訳の品名と金額（整数・なしでも可）を入れてください'; return; }
      const qs = [];
      for (const d of qlist.querySelectorAll('.qq')) {
        const text = d.querySelector('.qq-text').value.trim(), type = d.querySelector('.qq-kind').value;
        const usePrice = d.querySelector('.qq-price-on').checked;
        const choices = ['choice', 'multi'].includes(type) ? [...d.querySelectorAll('.qc-row')].map(r => ({ label: r.querySelector('.qc-label').value.trim(), amount: usePrice ? r.querySelector('.qc-amount').value.trim() : '' })).filter(c => c.label || c.amount) : null;
        if (!text && !(choices || []).length && !d.dataset.imageUrl) continue;
        if (!text) { err.textContent = '質問の文を入れてください'; return; }
        if (choices && (choices.length < 2 || choices.some(c => !c.label || (c.amount && !/^-?\d+$/.test(c.amount))))) { err.textContent = '選んでもらう質問は選択肢を2つ以上・金額は整数で入れてください'; return; }
        qs.push({ text, type, image_url: d.dataset.imageUrl || null, choices: choices && choices.map(c => ({ label: c.label, amount: Number(c.amount || 0) })) });
      }
      if (ship && !its.some(it => it.label === '送料' && it.amount !== '')) { err.textContent = '送料を入れてください（送料無料は 0）'; return; }
      const itemsOut = its.map(it => ({ label: it.label, amount: it.amount === '' ? null : Number(it.amount) }));
      const amount = itemsOut.reduce((n, it) => n + (it.amount || 0), 0);
      const description = form.querySelector('.quote-description').value.trim();
      const expiry = new Date(form.querySelector('.quote-expiry').value);
      const preview = itemsOut.map(it => `・${it.label}${it.amount == null ? '' : '　' + yen(it.amount)}`).join('\n') + (qs.length ? `\n\n質問：\n${qs.map((x, i) => `${i + 1}. ${x.text}`).join('\n')}` : '');
      if (!confirm(`税込総額 ${yen(amount)}${qs.some(x => (x.choices || []).some(c => c.amount)) ? '（お客様の回答で変わります）' : ''}\n回答期限 ${expiry.toLocaleString('ja-JP')}\n\n${preview}\n\n${requote ? 'この変更をお客様へメールで案内しますか？\n（承諾されるまで、ご予約は前の内容のままです）' : form.dataset.chat ? 'この見積もりをお客様へ送りますか？\n（やり取りの欄に出ます。お客様にはメールでもお知らせします）' : 'この内容をお客様へメールで案内しますか？'}`)) return;
      const unsent = form.dataset.chat ? (chatDrafts.get(o.id + ':msg') || '').trim() : '';
      if (unsent && !confirm(`メッセージの欄に、まだ送っていない文があります。\n「${unsent.slice(0, 80)}${unsent.length > 80 ? '…' : ''}」\n\nこの文は送らずに、見積もりだけ送りますか？（文は欄に残ります）`)) return;
      const button = form.querySelector('button[type=submit]'); button.disabled = true;
      try {
        const r = await api('POST','/rest/v1/rpc/fn_issue_order_quote',{p_order:o.id,p_amount:amount,p_description:description,p_expires_at:expiry.toISOString(),p_expected_quote:(requote ? pend?.id : o.current_quote_id) || null,p_items:itemsOut,p_questions:qs.length ? qs : null,p_shop_message:form.querySelector('.quote-shopmsg').value.trim() || null});
        if (!r.ok) throw new Error(r.message);
        toast(form.dataset.chat ? '見積もりを送りました（お客様にはメールでもお知らせします）' : '見積もりを保存し、メール送信を受け付けました');
        await loadOrders();
      } catch (error) {err.textContent=error.message;button.disabled=false;}
    };
    // チャット型：ひとことはメッセージで送るので欄を出さない。入力欄は「見積もりを送る」を選んだときだけ出す
    if (chatOn(o) && !requote) {
      const sm = form.querySelector('.quote-shopmsg'); sm.value = ''; sm.closest('label').hidden = true;
      form.querySelector('.qv-title').hidden = true;
      // 送る先はやり取りの欄。メールは「届きました」のお知らせなので、ボタンは「メールで案内」と書かない（2026-12-09 まりほ指摘）
      form.dataset.chat = '1';
      form.querySelector('button[type=submit]').textContent = q ? 'この内容で見積もりを送り直す' : 'この内容で見積もりを送る';
      form.querySelector('.quote-error').insertAdjacentHTML('beforebegin', '<p class="small">やり取りの欄に出ます。お客様にはメールでもお知らせします。</p>');
      // 質問は「質問を送る」で聞くので、見積もりの中の質問欄は出さない（2026-12-04 まりほ「2つあるとわけわからん」）。
      // 前の見積もりに質問が入っているときだけは出す（見えないまま送り直さないように）
      if (!questions.length) {
        const ql = form.querySelector('.qq-list'); ql.hidden = true;
        ql.previousElementSibling.hidden = true; form.querySelector('.qq-add').hidden = true;
      }
      box.appendChild(renderOrderChat(o, form));
      el.appendChild(box);
      return;
    }
    if (requote) {
      const open = mk('button', 'btn-secondary requote-open', pend ? '変更後のお見積もりを作り直して送り直す' : '内容・金額を変更する（お見積もりを送り直す）');
      open.type = 'button';
      form.hidden = true;
      open.onclick = () => { form.hidden = false; open.hidden = true; form.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); };
      box.appendChild(open);
    }
    box.appendChild(form);
  }
  if (state.quoteChat && !chatOn(o)) box.appendChild(renderOrderChat(o, null, true));
  el.appendChild(box);
}
/** 現在の登録宛先へ確認メール1通を積む。配達完了とは表示しない。 */
const resendingOrders = new Set();
async function resendMail(o, button) {
  if (resendingOrders.has(o.id)) return;
  if (!confirm(`No.${o.order_number} の確認メールを ${o.customer_email} 宛に再送しますか？\n送信済みの場合も再送します。受信側で再度ブロックされる場合があります。`)) return;
  resendingOrders.add(o.id);
  if (button) button.disabled = true;
  try {
    const r = await api("POST", "/rest/v1/rpc/fn_staff_resend_confirmation", { p_order: o.id });
    if (!r?.ok) throw new Error(r?.message || "再送を受け付けられませんでした");
    // 定期実行でも回収される。起動失敗時も、積んだ依頼を再登録しない。
    try {
      const response = await fetch(`${CONFIG.url}/functions/v1/send-order-emails`, {
        method: "POST",
        headers: { apikey: CONFIG.anonKey, Authorization: `Bearer ${state.session.access_token}` },
      });
      if (!response.ok) throw new Error("worker unavailable");
      toast(`No.${o.order_number} の確認メールの再送を受け付けました。送信状況をご確認ください`);
    } catch {
      toast(`No.${o.order_number} の確認メールを送信待ちにしました。自動送信をお待ちください`);
    }
    loadOrders();
  } catch (e) {
    toast("再送できませんでした：" + e.message);
  } finally {
    resendingOrders.delete(o.id);
    if (button) button.disabled = false;
  }
}

async function updateStatus(o, status) {
  await api("PATCH", `/rest/v1/orders?id=eq.${o.id}`, { status });
  toast(`No.${o.order_number} を「${STATUS[status]}」にしました`);
  loadOrders();
}

let kitchenRange = null, kitchenGeneration = 0;
function kitchenOrders() { return $("kitchen-range-mode").checked ? (kitchenRange?.orders || []) : state.orders; }
async function loadKitchenRange() {
  const generation = ++kitchenGeneration, tenant = state.tenantId;
  const from = $("kitchen-from").value, to = $("kitchen-to").value;
  kitchenRange = null;
  renderPickup();
  $("btn-print").disabled = true;
  $("kitchen-summary").replaceChildren(); $("kitchen-detail").replaceChildren();
  $("kitchen-heading").textContent = "期間の製造数";
  if (!from || !to || from > to) { $("kitchen-scope").textContent = "開始日と終了日を確認してください（終了日は開始日以降）。"; return; }
  $("kitchen-scope").textContent = "製造数を読み込み中…";
  try {
    const orders = [];
    for (;;) {
      const page = await api("GET", `/rest/v1/orders?tenant_id=eq.${tenant}&pickup_date=gte.${from}&pickup_date=lte.${to}&order=pickup_date.asc,pickup_slot_label.asc,id.asc&select=*,quote:order_quotes!orders_current_quote_id_fkey(*),change_requests:order_quote_change_requests!order_quote_change_requests_order_id_fkey(id,quote_id,reasons,comment,images,answers,created_at),order_items!order_items_order_id_fkey(*,order_item_options!order_item_options_order_item_id_fkey(*)),order_answers!order_answers_order_id_fkey(*),order_images!order_images_order_id_fkey(id,path,question_id,note,created_at),order_previews!order_previews_order_id_fkey(id,path,created_at),order_refunds!order_refunds_order_id_fkey(amount,status,error,created_at),order_payments!order_payments_order_id_fkey(provider,status,method,awaiting_since,later_pay_by)&limit=500&offset=${orders.length}`);
      if (generation !== kitchenGeneration || tenant !== state.tenantId || !$("kitchen-range-mode").checked) return;
      orders.push(...page.map(normalizeOrder)); if (page.length < 500) break;
    }
    await attachPendingQuotes(orders);
    if (generation !== kitchenGeneration || tenant !== state.tenantId || !$("kitchen-range-mode").checked) return;
    kitchenRange = {from, to, orders}; renderKitchen(); renderPickup();
    $("btn-print").disabled = false;
  } catch {
    if (generation === kitchenGeneration) $("kitchen-scope").textContent = "読み込めませんでした。「この期間の製造数を見る」で再度お試しください。";
  }
}
$("kitchen-range-mode").onchange = () => {
  const on = $("kitchen-range-mode").checked;
  $("kitchen-range-fields").classList.toggle("hidden", !on);
  if (on) {
    $("kitchen-from").value ||= state.date;
    $("kitchen-to").value ||= state.date;
    loadKitchenRange();
  } else { ++kitchenGeneration; kitchenRange = null; $("btn-print").disabled = false; renderKitchen(); renderPickup(); }
};
$("kitchen-range-load").onclick = loadKitchenRange;
// 製造数の表（商品・サイズ別と飾り・選択肢の数）をたたんで、下の予約一覧へすぐ届くようにする（2026-10-15 まりほ要望）。
// 開くたびの既定は「開いている」。印刷には影響しない（CSSは画面表示のときだけ隠す）。
$("kitchen-fold").onclick = () => {
  const folded = $("tab-kitchen").classList.toggle("kitchen-folded");
  $("kitchen-fold").setAttribute("aria-expanded", String(!folded));
  $("kitchen-fold").textContent = folded ? "▼ 製造数を開く" : "▲ 製造数をたたむ";
};
for (const id of ["kitchen-from", "kitchen-to"]) $(id).onchange = loadKitchenRange;

/* ---------- 厨房ビュー ---------- */
// 選択肢にぶら下がる質問（ナンバークッキーの数字など）を見分けるため、質問→選択肢の対応を店ごとに1回読む。
let questionOptions = {tenant: null, map: new Map()};
// 新しく読めたときだけ true（呼び出し側が描き直す）。
async function ensureQuestionOptions() {
  const tenant = state.tenantId;
  if (questionOptions.tenant === tenant) return false;
  try {
    const rows = [];
    for (;;) {
      const page = await api("GET", `/rest/v1/common_questions?tenant_id=eq.${tenant}&option_id=not.is.null&select=id,option_id,input_type&order=id&limit=1000&offset=${rows.length}`);
      rows.push(...page); if (page.length < 1000) break;
    }
    if (tenant !== state.tenantId) return false;
    questionOptions = {tenant, map: new Map(rows.map((q) => [q.id, {option_id: q.option_id, input_type: q.input_type}]))};
    return true;
  } catch { return false; /* 読めなくても台数・選択肢の数は出す（数字の内訳は質問文に選択肢名がある分だけ） */ }
}
function optionCountsHtml(active) {
  const rows = OptionCounts.build(active, questionOptions.map);
  if (!rows.length) return "";
  let html = `<h3 class="kitchen-sub">飾り・選択肢の数</h3><table class="kitchen-table option-count-table"><tr><th>グループ</th><th>選択肢</th><th style="width:70px">数</th></tr>`;
  let lastGroup = null;
  for (const row of rows) {
    html += `<tr><td>${row.group === lastGroup ? "" : esc(row.group)}</td><td>${esc(row.name)}</td><td class="qty-cell">${esc(row.count)}</td></tr>`;
    lastGroup = row.group;
    for (const [digit, n] of row.digits) html += `<tr class="digit-row"><td></td><td>└ 数字「${esc(digit)}」</td><td class="qty-cell">${esc(n)}</td></tr>`;
    if (row.mismatches.length) html += `<tr class="digit-row"><td></td><td colspan="2" class="digit-warn">⚠️ 枚数と数字の数が合わない予約：${
      row.mismatches.map((m) => `No.${esc(m.order_number)}（${esc(m.quantity)}枚・「${esc(m.answer)}」）`).join("、")}</td></tr>`;
  }
  return html + `</table>`;
}
function renderKitchen() {
  const [y, m, d] = state.date.split("-");
  $("kitchen-title").textContent = `${y}年${+m}月${+d}日 製造一覧（${state.tenantName}）`;
  const rangeMode = $("kitchen-range-mode").checked;
  $("kitchen-heading").textContent = rangeMode ? "期間の製造数" : "この日の製造数";
  $("kitchen-scope").textContent = rangeMode && kitchenRange ? `受取日 ${kitchenRange.from} 〜 ${kitchenRange.to} の合計` : "";
  if (rangeMode && kitchenRange) $("kitchen-title").textContent = `${kitchenRange.from} 〜 ${kitchenRange.to} 製造一覧（${state.tenantName}）`;
  if (receivedFirst()) $("kitchen-title").textContent += "　予約が入った順";
  const active = kitchenOrders().filter((o) => o.status !== "canceled" && !reviewPending(o));
  // 集計: 商品×サイズ
  const agg = new Map();
  for (const o of active) for (const it of o.order_items) {
    const key = `${it.product_name_snapshot}｜${it.variant_label_snapshot || ""}`;
    agg.set(key, (agg.get(key) || 0) + it.quantity);
  }
  const breakdown = KitchenBreakdown.build(active, state.kitchenBreakdown);
  let sum = `<table class="kitchen-table"><tr><th>商品</th><th>サイズ${breakdown.size ? "・内訳" : ""}</th><th style="width:70px">台数</th></tr>`;
  let total = 0;
  for (const [key, qty] of agg) {
    const [name, size] = key.split("｜");
    sum += `<tr><td>${esc(name)}</td><td>${esc(size)}</td><td class="qty-cell">${esc(qty)}</td></tr>`;
    for (const row of breakdown.get(key) || []) {
      sum += `<tr class="breakdown-row"><td></td><td>└ ${esc(row.label)}</td><td class="qty-cell">${esc(row.count)}</td></tr>`;
    }
    total += qty;
  }
  sum += `<tr><td colspan="2"><strong>合計</strong></td><td class="qty-cell">${total}</td></tr></table>`;
  $("kitchen-summary").innerHTML = active.length ? sum + optionCountsHtml(active) : `<p class="empty-note">${rangeMode ? "この期間" : "この日"}の製造はありません</p>`;

  // 製造カード（1台ごとの作る内容）
  const wrap = $("kitchen-detail");
  wrap.innerHTML = "";
  for (const o of sortForView(active)) {
    const it = o.order_items[0] || {};
    const opts = (it.order_item_options || [])
      .map((op) => `<li>${esc(op.group_name_snapshot)}: ${esc(op.option_name_snapshot)}` +
        `${op.quantity > 1 ? ` ×${esc(op.quantity)}` : ""}${op.option_text ? `「${esc(op.option_text)}」` : ""}</li>`)
      .join("");
    const plate = o.order_answers.find((a) => a.label_snapshot.includes("メッセージ"));
    const notes = o.order_answers
      .filter((a) => a !== plate && (a.answer_text || a.choice_label_snapshot))
      .map((a) => `<li>${esc(a.label_snapshot)}: ${esc(a.answer_text || a.choice_label_snapshot)}</li>`)
      .join("");
    const card = document.createElement("div");
    card.className = "kcard";
    card.innerHTML = `
      <div class="khead"><span>${rangeMode ? esc(o.pickup_date) + " " : ""}${esc(o.pickup_slot_label)}</span>
        <span>No.${esc(o.order_number)} ${esc(o.customer_name)}様${(o.order_images || []).length ? ` 📷${esc(o.order_images.length)}` : ""}${(o.order_previews || []).length ? " 🎨" : ""}${
          receivedFirst() && BookingReport.receivedLabel(o) ? `（受付 ${esc(BookingReport.receivedLabel(o))}）` : ""}</span>
        <span>${esc(it.product_name_snapshot)} ${esc(it.variant_label_snapshot)}</span></div>
      <p class="kpay">${kitchenPayLine(o)}</p>
      ${o._preview_url || (o._images_signed || []).length ? `<div class="kpreview">` +
        (o._preview_url ? `<figure><img class="design-img" src="${esc(o._preview_url)}" alt="予約時のデザインイメージ"><figcaption>デザインイメージ</figcaption></figure>` : "") +
        (o._images_signed || []).map((x) => `<figure class="kimage"><img src="${esc(x.url)}" alt="お客様の添付画像"><figcaption>${esc(x.note || "添付画像")}</figcaption></figure>`).join("") +
        `</div>` : ""}
      ${detachedNoteHtml(o)}
      <ul>${opts}${notes}</ul>
      ${o.review_state === 'accepted' && o.quote ? `<p style="white-space:pre-wrap"><strong>合意した追加希望：</strong>${esc(o.quote.description)}</p>` : ""}
      ${plate?.answer_text ? `<span class="plate">プレート：「${esc(plate.answer_text)}」</span>` : ""}
      ${(o.staff_note || "").trim() ? `<p class="knote"><strong>お店のメモ：</strong>${esc(o.staff_note.trim())}</p>` : ""}`;
    wrap.appendChild(card);
  }
  layoutKitchenCards();
}

/* 製造数の内訳の設定（2026-10-10 まりほ要望「12cmで果物ごとに何台か」「店によって知りたいことが違うので設定できるように」）。
 * 計算は kitchen-breakdown.js。設定は tenants.kitchen_breakdown に店ごとに1つ（スタッフ全員・どの端末でも同じ）。
 * この欄だけで保存する（まとめて保存バーは使わない）。列がまだ無い・読めないときは内訳なしで動く。 */
state.kitchenBreakdown = {};
async function loadKitchenBreakdown() {
  const tenant = state.tenantId;
  try {
    const rows = await api("GET", `/rest/v1/tenants?id=eq.${tenant}&select=kitchen_breakdown`);
    if (tenant !== state.tenantId) return;
    state.kitchenBreakdown = rows[0]?.kitchen_breakdown || {};
  } catch { state.kitchenBreakdown = {}; }
  showBreakdownCurrent();
  if (!$("kitchen-range-mode").checked || kitchenRange) renderKitchen();
}
function showBreakdownCurrent() {
  const {groups, combine} = KitchenBreakdown.normalizeSetting(state.kitchenBreakdown);
  $("kb-current").textContent = groups.length
    ? `内訳：${groups.join(combine ? " × " : "／")}`
    : "内訳：なし（商品・サイズごとの台数だけ）";
}
async function openBreakdownPanel() {
  const panel = $("kb-panel"), open = panel.classList.contains("hidden");
  panel.classList.toggle("hidden", !open);
  $("kb-toggle").setAttribute("aria-expanded", String(open));
  if (!open) return;
  const {groups, combine} = KitchenBreakdown.normalizeSetting(state.kitchenBreakdown);
  $("kb-combine").checked = combine;
  $("kb-state").textContent = "";
  $("kb-groups").textContent = "読み込み中…";
  // 選択グループと質問（2026-10-10：旧フォームからの予約・ジェンダーリビールは果物が質問の回答にある）
  const clean = (v) => String(v || "").normalize("NFKC").trim();
  let groupNames = [], questionNames = [];
  const [g, q] = await Promise.allSettled([
    api("GET", `/rest/v1/option_groups?tenant_id=eq.${state.tenantId}&select=name&order=display_order.asc,created_at.asc`),
    api("GET", `/rest/v1/common_questions?tenant_id=eq.${state.tenantId}&select=label,input_type&order=created_at.asc`),
  ]); // 読めなくても、いま出ている予約の名前で選べる
  if (g.status === "fulfilled") groupNames = g.value.map((r) => clean(r.name));
  if (q.status === "fulfilled") questionNames = q.value.filter((r) => r.input_type !== "image").map((r) => clean(r.label));
  for (const o of kitchenOrders()) {
    for (const it of o.order_items || []) for (const op of it.order_item_options || []) groupNames.push(clean(op.group_name_snapshot));
    for (const a of o.order_answers || []) if (clean(a.choice_label_snapshot || a.answer_text)) questionNames.push(clean(a.label_snapshot));
  }
  groupNames = [...new Set(groupNames.filter(Boolean))];
  questionNames = [...new Set(questionNames.filter((n) => n && !groupNames.includes(n)))];
  // いまは無い名前でも、選んであれば残す（選択グループの欄に出す）
  for (const name of groups) if (!groupNames.includes(name) && !questionNames.includes(name)) groupNames.unshift(name);
  // 並び＝組み合わせの順。選んである順を先に
  const ordered = (list) => [...groups.filter((n) => list.includes(n)), ...list.filter((n) => !groups.includes(n))];
  const boxes = (list) => ordered(list).map((name) => {
    const label = document.createElement("label");
    const box = document.createElement("input");
    box.type = "checkbox"; box.value = name; box.checked = groups.includes(name);
    label.append(box, " ", name);
    return label;
  });
  const section = (title, list) => {
    if (!list.length) return [];
    const head = Object.assign(document.createElement("p"), {className: "kb-head", textContent: title});
    const wrap = Object.assign(document.createElement("div"), {className: "kb-list"});
    wrap.replaceChildren(...boxes(list));
    return [head, wrap];
  };
  const parts = [...section("選択グループ", groupNames), ...section("質問の回答", questionNames)];
  $("kb-groups").replaceChildren(...(parts.length ? parts
    : [Object.assign(document.createElement("p"), {className: "small", textContent: "選択グループ・質問がまだありません（商品設定で作ると選べます）"})]));
}
$("kb-toggle").onclick = openBreakdownPanel;
$("kb-save").onclick = async () => {
  const value = {groups: [...$("kb-groups").querySelectorAll("input:checked")].map((b) => b.value), combine: $("kb-combine").checked};
  const btn = $("kb-save");
  btn.disabled = true; $("kb-state").textContent = "保存中…";
  try {
    await api("PATCH", `/rest/v1/tenants?id=eq.${state.tenantId}`, {kitchen_breakdown: value});
    state.kitchenBreakdown = value;
    showBreakdownCurrent();
    renderKitchen();
    $("kb-state").textContent = "保存しました";
    $("kb-panel").classList.add("hidden"); $("kb-toggle").setAttribute("aria-expanded", "false");
    toast(value.groups.length ? "製造数の内訳を変えました" : "製造数の内訳をなしにしました");
  } catch (e) {
    $("kb-state").textContent = "保存できませんでした：" + e.message;
  } finally { btn.disabled = false; }
};

/* 製造カードの合計金額と支払い（2026-10-10 まりほ指摘「印刷では合計も支払い済みかも分からない」）。
 * 予約カードの詳細と同じ判定：Squareの事前払い（差額・返金の要否）／当日店頭払い（店頭で受け取ったかは記録がないので「未払い」とは書かない・まりほ決定）／旧フォームは未照合。 */
function kitchenPayLine(o) {
  const total = o.quote?.amount ?? o.total_amount ?? 0;
  const paid = o.paid_amount || 0;
  const store = storePaidAmount(o);
  let pay;
  if (paid > 0) {
    const due = Math.max(total - paid - store, 0), over = Math.max(paid - total, 0);
    pay = `<strong>事前払い済 ${yen(paid)}</strong>・` + (store > 0 ? `<strong>店頭で支払い済 ${yen(store)}</strong>・` : "") +
      (over > 0 ? `<strong>返金 ${yen(over)} が必要</strong>` : due > 0 ? `<strong>当日 ${yen(due)}</strong>（差額）` : "当日のお支払いなし");
  } else if (o.store_paid_at) {
    const due = Math.max(total - store, 0);
    pay = `<strong>店頭で支払い済 ${yen(store)}</strong>（${storePaidDate(o)}）・` + (due > 0 ? `<strong>当日 ${yen(due)}</strong>（残り）` : "当日のお支払いなし");
  } else if (laterPay(o)) {
    pay = `<strong>${esc(laterPayText(laterPay(o)))} ${yen(total)}</strong>`;
  } else if ((o.card_required || o.fulfillment === "delivery") && o.payment_status !== "paid") {
    pay = `<strong>カード未払い ${yen(total)}</strong>（お客様のカード払い待ち）`;   // 店頭では受け取らない
  } else if (legacyOrder(o)) {
    pay = `旧フォーム（お支払い済みかは未照合）`;
  } else {
    pay = `<strong>当日${o.payment_method === "store" || !o.payment_method ? "店頭" : ""}払い ${yen(total)}</strong>`;
  }
  return `合計 ${yen(total)}　${pay}`;
}

/* 製造カードの印刷の大きさ（2026-10-10 まりほ要望「1予約が大きすぎる・A4を6分割に」「紙をまたいで切れるのが嫌」）。
 * 「A4に6件」＝1ページを2列×3段のマスに分け、1件を1マスに収める（切り取り線つき）。
 * 入りきらない予約は字を少し小さくし、それでも入らなければ縦2マス→縦3マス→1ページ全部を使う＝どの大きさでも紙をまたがない。
 * 「1件ずつ大きく」＝従来の横いっぱいのカード（こちらもカードの途中で改ページしない）。選んだ大きさはこの端末に覚える。 */
const CARD_SIZE_KEY = "cakebook_kitchen_card_size";
function kitchenCardSize() {
  try { return localStorage.getItem(CARD_SIZE_KEY) === "wide" ? "wide" : "six"; } catch { return "six"; }
}
$("kitchen-card-size").value = kitchenCardSize();
$("kitchen-card-size").onchange = () => {
  try { localStorage.setItem(CARD_SIZE_KEY, $("kitchen-card-size").value); } catch { /* 覚えられなくても今回の印刷には効く */ }
  renderKitchen();
};
// マスの大きさ（@page の余白10mm＝A4の内側190×277mm。端数で次の紙へはみ出さないよう高さは1mm余らせる）
const KCELL = {w: 95, h: 92}, KSCALES = [1, 0.9, 0.8];
function layoutKitchenCards() {
  const wrap = $("kitchen-detail");
  const cards = [...wrap.querySelectorAll(".kcard")];
  const six = $("kitchen-card-size").value !== "wide";
  wrap.classList.toggle("kcards-six", six);
  if (!six || !cards.length) return;
  // 画面では製造カードを出していないので、見えない場所に同じ大きさで置いて、入りきるかを測る
  const probe = document.createElement("div");
  probe.className = "kcard-probe kcards-six";
  document.body.appendChild(probe);
  const fits = (card, rows, cols, scale) => {
    card.style.width = `${KCELL.w * cols}mm`; card.style.height = `${KCELL.h * rows}mm`;
    card.style.setProperty("--ks", scale);
    return card.scrollHeight <= card.clientHeight + 1;
  };
  const sizes = cards.map((card) => {
    probe.appendChild(card);
    for (const [rows, cols] of [[1, 1], [2, 1], [3, 1], [3, 2]]) {
      for (const scale of KSCALES) if (fits(card, rows, cols, scale)) return {rows, cols, scale};
    }
    return {rows: 3, cols: 2, scale: KSCALES[KSCALES.length - 1]}; // 1ページでも入らない予約は字を最小にして1ページに
  });
  probe.remove();
  // 受取順を崩さずに、2列×3段のマスへ前から詰める（空いた前のマスへ後ろの予約を戻さない）
  const pages = [];
  let page = null, cursor = 6;
  const free = (used, r, c, rows, cols) => {
    if (r + rows > 3 || c + cols > 2) return false;
    for (let i = r; i < r + rows; i++) for (let j = c; j < c + cols; j++) if (used[i * 2 + j]) return false;
    return true;
  };
  cards.forEach((card, n) => {
    const {rows, cols, scale} = sizes[n];
    let at = -1;
    if (page) for (let k = cursor; k < 6 && at < 0; k++) if (free(page.used, Math.floor(k / 2), k % 2, rows, cols)) at = k;
    if (at < 0) {
      page = {el: document.createElement("div"), used: Array(6).fill(false)};
      page.el.className = "kpage"; pages.push(page.el); at = 0;
    }
    const r = Math.floor(at / 2), c = at % 2;
    for (let i = r; i < r + rows; i++) for (let j = c; j < c + cols; j++) page.used[i * 2 + j] = true;
    cursor = at + 1;
    card.style.width = card.style.height = "";
    card.style.setProperty("--ks", scale);
    card.style.gridRow = `${r + 1} / span ${rows}`; card.style.gridColumn = `${c + 1} / span ${cols}`;
    page.el.appendChild(card);
  });
  wrap.replaceChildren(...pages);
}
$("btn-print").onclick = async () => {
  await Promise.all(kitchenOrders().filter((o) => o.status !== "canceled")
    .flatMap((o) => [ensureOrderPreviewUrl(o), ensureOrderImageUrls(o)]));
  renderKitchen();
  await Promise.all([...document.querySelectorAll("#kitchen-detail img")].map((img) =>
    img.complete ? Promise.resolve() : new Promise((resolve) => { img.onload = img.onerror = resolve; })));
  window.print();
};

/* ---------- 設定の保存（画面下の保存バー1つにまとめる） ---------- */
state.fields = [];
const drafts = createEditDrafts();
function regField(table, id, column, el, opts = {}) {
  const get = opts.get || (() => {
    if (el.type === "checkbox") return el.checked;
    const v = el.value.trim();
    if (opts.number) return v === "" ? null : parseInt(v, 10);
    return v === "" ? null : v;
  });
  state.fields.push(drafts.register({ table, id, column, el, get, original: get() }));
  const evt = el.type === "checkbox" || el.tagName === "SELECT" ? "change" : "input";
  el.addEventListener(evt, markDirty);
}
function collectChanges() {
  return drafts.changes(state.fields);
}

function markDirty() {
  const n = collectChanges().length;
  state.dirty = n > 0;
  $("save-bar").classList.toggle("dirty", state.dirty);
  $("save-status").textContent = state.dirty ? "保存していない変更があります" : "変更はありません";
  $("btn-save-all").disabled = !!state.saving || !state.dirty;
}
async function saveChange(c) {
  await api("PATCH", `/rest/v1/${c.table}?id=eq.${c.id}`, c.patch);
}
async function saveAll() {
  if (state.saving) return;
  const windowInput = $("t-booking-window");
  if (windowInput && !windowInput.checkValidity()) { windowInput.reportValidity(); return; }
  for (const id of ["t-name", "t-registrant-email", "t-email"]) {
    const input = $(id);
    if ((id === "t-name" && !input.value.trim()) || !input.checkValidity()) {
      document.querySelector(`.tab[data-tab="${id === "t-email" ? "settings" : "account"}"]`).click();
      input.focus(); input.reportValidity(); toast("店名・メールアドレスの入力を確認してください"); return;
    }
  }
  const dl = window.deliverySettingsProblem?.();   // 配送する地域の送料の入れ忘れ（2026-11-09）
  if (dl) {
    document.querySelector('.tab[data-tab="settings"]').click();
    dl.input.focus(); dl.input.scrollIntoView({ block: "center" }); toast(dl.message); return;
  }
  const changes = collectChanges();
  if (!changes.length) { toast("変更はありません"); return; }
  const btn = $("btn-save-all");
  state.saving = true;
  btn.disabled = true;
  btn.textContent = "保存中…";
  try {
    for (const c of changes) {
      await saveChange(c);
      drafts.acknowledge(c, state.fields);
    }
    toast(`保存しました（${changes.length}件）`);
    state.dirty = false;
    if (state.tenantName !== $("t-name").value.trim()) {
      state.tenantName = $("t-name").value.trim();
      $("admin-shop-name").textContent = `${state.tenantName}｜管理`;
    }
    await loadSettings();
  } catch (e) {
    toast("保存できませんでした：" + e.message);
  } finally {
    state.saving = false;
    btn.textContent = "保存する";
    markDirty();
  }
}
$("btn-save-all").onclick = saveAll;
window.addEventListener("beforeunload", (e) => {
  if (state.dirty) { e.preventDefault(); e.returnValue = ""; }
});

/* ---------- お客様へのメール／LINEの文面（設定タブ） ----------
 * 店主が書けるのは3つだけ：はじめの文・おわりに足す文・お支払いの1行。
 * 予約番号・受取日時・ご注文内容・合計金額は注文から自動で作る部分なので編集させない
 * （消せてしまうと、受取日時の書いていない確認メールが送れてしまう）。
 * 「※このメールは送信専用です。」などの締めの文も固定にしてある。置き換え式にすると
 * 消せてしまうし、メール用の文言がそのままLINEに出てしまう。
 *
 * 文面の正本はDBの fn_render_order_email / fn_render_line_message。
 * ここの見本は、どこに何が入るかを見せるためにJSで同じ形を組み立てている。
 * 既定文がSQLとズレていないかは scripts/test_mail_texts_defaults.mjs が見張る。
 */
const MAIL_KINDS = [
  { k: "customer", label: "ご予約確認",
    subject: "ご予約を承りました",
    intro: "このたびはご予約いただきありがとうございます。\n以下の内容で承りました。",
    closing: "※このメールは送信専用です。",
    manage: true, policy: true,
    line: { when: "お客様がLINE連携をされたとき", noNote: true,
            greeting: "LINE通知の設定が完了しました。ご予約は以下の内容で承っています。" } },
  { k: "customer_change", label: "内容の変更",
    subject: "ご予約内容の変更を承りました",
    intro: "ご予約内容の変更を承りました。\n変更後の内容は以下のとおりです。",
    closing: "※このメールは送信専用です。",
    manage: true, policy: true,
    line: { when: "ご予約内容が変更されたとき",
            greeting: "ご予約内容の変更を承りました。変更後の内容：" } },
  { k: "customer_cancel", label: "キャンセル",
    subject: "ご予約のキャンセルを承りました",
    intro: "以下のご予約のキャンセルを承りました。",
    pre: "またのご利用を心よりお待ちしております。",
    closing: "※このメールは送信専用です。",
    manage: false, policy: false, shortBlock: true,
    line: { when: "キャンセルされたとき",
            greeting: "以下のご予約のキャンセルを承りました。",
            pre: "またのご利用を心よりお待ちしております。" } },
  { k: "customer_reminder", label: "受取前日のお知らせ",
    subject: "明日はお受け取り日です",
    intro: "ご予約いただいた商品は、明日お受け取りいただけます。\nお気をつけてお越しください。",
    closing: "※このメールは送信専用です。\nお受け取り日時のご相談は、お店までご連絡ください。",
    manage: true, policy: false,
    line: { when: "お受け取りの前日",
            greeting: "明日はお受け取り日です。お気をつけてお越しください。", pay: true } },
];
const MAIL_PAY_DEFAULT = "店頭でのお支払いをお願いします";
const LINE_PAY_DEFAULT = "お支払いは店頭でお願いします。";
const mailKind = () => MAIL_KINDS.find((m) => m.k === state.mailKind) || MAIL_KINDS[0];

/* いま画面に出ている2枠を、種類ごとの下書きへしまう（種類を切り替えても消えないように） */
function mailStash() {
  const cur = state.mailTexts[state.mailKind] || (state.mailTexts[state.mailKind] = {});
  cur.intro = $("t-mail-intro").value;
  cur.outro = $("t-mail-outro").value;
}

/* 保存する値。書いていない種類はキーごと持たない＝既定文のまま送られる */
function mailTextsValue() {
  mailStash();
  const out = {};
  const pay = $("t-mail-payment").value.trim();
  if (pay) out.payment = pay;
  for (const m of MAIL_KINDS) {
    const v = state.mailTexts[m.k] || {};
    const one = {};
    if ((v.intro || "").trim()) one.intro = v.intro.trim();
    if ((v.outro || "").trim()) one.outro = v.outro.trim();
    if (Object.keys(one).length) out[m.k] = one;
  }
  return Object.keys(out).length ? out : null;
}

function mailPaint() {
  const m = mailKind();
  const cur = state.mailTexts[m.k] || {};
  $("t-mail-intro").value = cur.intro || "";
  $("t-mail-outro").value = cur.outro || "";
  // 空欄のときは既定文をうすく見せる＝「空欄にすると何が送られるか」が分かる
  $("t-mail-intro").placeholder = m.intro;
  $("t-mail-outro").placeholder = "例：駐車場は店舗裏に3台ございます。";
  for (const [id, val] of [["mail-kinds", m.k], ["mail-ch", state.mailCh]]) {
    [...$(id).querySelectorAll("button")].forEach((b) => b.classList.toggle("on", b.dataset.v === val));
  }
  mailPreview();
}

/* 送られる文の見本。色の付いた行が店主の書いた文、それ以外は自動で作られる部分 */
function mailPreview() {
  const m = mailKind();
  const cur = state.mailTexts[m.k] || {};
  const shop = $("t-name").value.trim() || "お店の名前";
  const payRaw = $("t-mail-payment").value.trim();
  const policy = $("t-cancel").value.trim();
  const selfOn = $("t-self-enabled").checked;
  const outro = (cur.outro || "").trim();
  const mine = (text, key) =>
    `<span class="mail-mine${state.mailLight === key ? " lit" : ""}">${esc(text)}</span>`;
  const out = [];

  if (state.mailCh === "line") {
    const L = m.line;
    out.push(`LINE：${esc(L.when)}に届きます`
             + (L.noNote ? "" : "（LINE連携をされたお客様にだけ）"));
    out.push("──────────");
    out.push("山田 花子 様");
    out.push(esc(L.greeting));
    out.push("");
    out.push("予約番号：No.1024");
    out.push("受取日時：2026年12月24日（木） 15:00〜16:00");
    out.push("ご注文：ショートケーキ（5号）");
    if (!m.shortBlock) out.push("合計：4,800円（税込）");
    if (L.pay) out.push(mine(payRaw || LINE_PAY_DEFAULT, "pay"));
    if (m.manage && selfOn && state.formUrl) {
      out.push("");
      out.push("▼ご予約の確認・変更・キャンセル");
      out.push(esc(state.formUrl) + "manage.html?t=…");
    }
    if (L.pre) { out.push(""); out.push(esc(L.pre)); }
    if (outro) { out.push(""); out.push(mine(outro, "outro")); }
    out.push("");
    out.push(esc(shop));
    $("mail-preview").innerHTML = out.join("\n");
    return;
  }

  out.push(`件名：【${esc(shop)}】${esc(m.subject)}（No.1024）`);
  out.push("──────────");
  out.push("山田 花子 様");
  out.push("");
  out.push(mine(cur.intro?.trim() || m.intro, "intro"));
  out.push("");
  out.push("■ 予約番号：No.1024");
  out.push("■ 受取日時：2026年12月24日（木） 15:00〜16:00");
  out.push("■ ご注文：ショートケーキ（5号）");
  if (!m.shortBlock) {
    out.push("　・フルーツ：いちご");
    out.push("■ ご記入内容");
    out.push("　・プレートの文字：Happy Birthday");
    out.push("■ 合計金額：4,800円（税込）");
    out.push("■ お支払い：" + mine(payRaw || MAIL_PAY_DEFAULT, "pay"));
  }
  // 描画の条件はDB側と同じ（self_manage_enabled かつ public_form_url が空でない）。
  // URLが無い店では見本からもこの節が消えるので、沈黙する機能に目で気づける
  if (m.manage && selfOn && state.formUrl) {
    out.push("");
    out.push("■ ご予約の確認・変更・キャンセル");
    out.push("以下のページからご自身でお手続きいただけます。");
    out.push(esc(state.formUrl) + "manage.html?t=…");
  }
  if (m.policy && policy) {
    out.push("");
    out.push("■ キャンセルについて");
    out.push(esc(policy));
  }
  if (m.pre) { out.push(""); out.push(esc(m.pre)); }
  if (outro) { out.push(""); out.push(mine(outro, "outro")); }
  out.push("");
  out.push(esc(m.closing));
  out.push("");
  out.push(esc(shop));
  out.push(esc($("t-email").value.trim() || "notify@example.com"));
  $("mail-preview").innerHTML = out.join("\n");
}

function mailInit(t) {
  const src = t.email_texts || {};
  state.mailTexts = {};
  for (const m of MAIL_KINDS) {
    state.mailTexts[m.k] = { intro: src[m.k]?.intro || "", outro: src[m.k]?.outro || "" };
  }
  $("t-mail-payment").value = src.payment || "";
  state.mailKind = MAIL_KINDS[0].k;
  state.mailCh = "mail";

  const chips = (id, items, onPick) => {
    const wrap = $(id);
    wrap.innerHTML = "";
    for (const it of items) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "pill mail-chip";
      b.dataset.v = it.v;
      b.textContent = it.label;
      b.onclick = () => { mailStash(); onPick(it.v); mailPaint(); };
      wrap.appendChild(b);
    }
  };
  chips("mail-kinds", MAIL_KINDS.map((m) => ({ v: m.k, label: m.label })), (v) => { state.mailKind = v; });
  chips("mail-ch", [{ v: "mail", label: "メール" }, { v: "line", label: "LINE" }],
        (v) => { state.mailCh = v; });

  // 設定タブは読み直すたびに loadTenantForm が走るので、登録は1度だけにする
  if (!state.mailBound) {
    state.mailBound = true;
    const keys = { "t-mail-intro": "intro", "t-mail-outro": "outro", "t-mail-payment": "pay" };
    for (const [id, key] of Object.entries(keys)) {
      $(id).addEventListener("input", () => { mailStash(); mailPreview(); markDirty(); });
      // 触っている欄が見本のどこに出るかを光らせる（説明文の代わり・商品ページと同じ）
      $(id).addEventListener("focus", () => { state.mailLight = key; mailPreview(); });
      $(id).addEventListener("blur", () => { state.mailLight = null; mailPreview(); });
    }
    // 見本には店名・通知メール・キャンセルポリシー・セルフ操作の有無も映る
    for (const id of ["t-name", "t-email", "t-cancel"]) $(id).addEventListener("input", mailPreview);
    $("t-self-enabled").addEventListener("change", mailPreview);
  }
  mailPaint();
}

/* ---------- 設定 ---------- */
const WEEKDAYS = ["日", "月", "火", "水", "木", "金", "土"];
const TOKUSHO_FIELDS = {
  seller: "t-toku-seller", manager: "t-toku-manager", address: "t-toku-address",
  phone: "t-toku-phone",
  email: "t-toku-email", extraFees: "t-toku-extra-fees", paymentMethod: "t-toku-payment-method",
  paymentTiming: "t-toku-payment-timing", delivery: "t-toku-delivery",
  returns: "t-toku-returns", cancellation: "t-toku-cancellation",
};
function parseLegacyTokushoho(text = "") {
  const labels = { "販売業者": "seller", "運営責任者": "manager", "所在地": "address", "電話番号": "phone",
    "メールアドレス": "email", "商品代金以外の必要料金": "extraFees", "お支払い方法": "paymentMethod",
    "お支払い時期": "paymentTiming", "お引き渡し時期": "delivery",
    "返品・交換について": "returns", "キャンセルについて": "cancellation" };
  const values = {}; let current = "";
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim(); if (!line) continue;
    const match = line.match(/^([^：:]+)[：:]\s*(.*)$/), key = match ? labels[match[1].trim()] : "";
    if (key) { current = key; const value = match[2].trim(); values[key] = key === "phone" && /^ご請求があった場合/.test(value) ? "" : value; }
    else if (current && !/^(電話番号|販売価格)[：:]/.test(line)) values[current] = `${values[current] ? values[current] + "\n" : ""}${line}`;
  }
  return values;
}
function tokushohoValue() {
  const fields = Object.fromEntries(Object.entries(TOKUSHO_FIELDS).map(([key, id]) => [key, $(id).value.trim()]));
  if (!Object.values(fields).some(Boolean)) return null;
  const first = [fields.seller && `販売業者：${fields.seller}`, fields.manager && `運営責任者：${fields.manager}`,
    fields.address && `所在地：${fields.address}`,
    fields.phone ? `電話番号：${fields.phone}` : `電話番号：ご請求があった場合、遅滞なく開示いたします。お問い合わせはメールアドレス${fields.email ? `（${fields.email}）` : ""}までお願いいたします`,
    fields.email && `メールアドレス：${fields.email}`].filter(Boolean);
  const terms = ["販売価格：各商品ページに表示された金額（消費税込み）",
    fields.extraFees && `商品代金以外の必要料金：${fields.extraFees}`,
    fields.paymentMethod && `お支払い方法：${fields.paymentMethod}`,
    fields.paymentTiming && `お支払い時期：${fields.paymentTiming}`,
    fields.delivery && `お引き渡し時期：${fields.delivery}`].filter(Boolean);
  const after = [fields.returns && `返品・交換について：\n${fields.returns}`,
    fields.cancellation && `キャンセルについて：\n${fields.cancellation}`].filter(Boolean);
  return { version: 2, ...fields, text: [first.join("\n"), terms.join("\n"), after.join("\n\n")].filter(Boolean).join("\n\n") };
}
function tokushohoComplete() { return Object.entries(TOKUSHO_FIELDS).filter(([key]) => key !== "phone").every(([, id]) => $(id).value.trim()); }
function syncRegistrationPhone() {
  const same = $("t-registrant-same").checked;
  $("t-registrant-phone").disabled = same;
  $("t-registrant-phone").hidden = same;
}
for (const id of ["t-registrant-email", "t-registrant-phone", "t-registrant-same"]) {
  $(id).addEventListener(id === "t-registrant-same" ? "change" : "input", () => { syncRegistrationPhone(); markDirty(); });
}
async function loadTenantForm() {
  const t = (await api("GET", `/rest/v1/tenants?id=eq.${state.tenantId}&select=*`))[0];
  $('rules-list').closest('.confirm-box').classList.toggle('hidden',t.reservation_plan==='lite');
  // 特定の日だけ時間帯の上限を変える＝日ごとの上限と同じくStandard（2026-10-10）
  $('slot-date-limits').classList.toggle('hidden',t.reservation_plan==='lite');
  initLineSettings(t);
  window.initDeliverySettings?.(t);
  $("t-name").value = t.name || "";
  $("t-email").value = t.contact_email || "";
  $("t-shop-phone").value = t.phone || "";
  $("t-shop-address").value = t.address || "";
  const contact = t.registration_contact || {};
  $("t-registrant-name").value = contact.name || "";
  $("t-registrant-email").value = contact.email || "";
  $("t-registrant-same").checked = !!contact.same_as_shop;
  $("t-registrant-phone").value = contact.phone || "";
  syncRegistrationPhone();
  $("t-cutoff").value = (t.order_cutoff_time || "21:00").slice(0, 5);
  $("t-deadline").value = t.default_deadline_days ?? 3;
  const windowMax = t.reservation_plan === "lite" ? 30 : 90;
  $("t-booking-window").max = windowMax;
  $("t-booking-window").value = t.booking_window_days ?? windowMax;
  $("t-booking-window-help").textContent = `1〜${windowMax}日で設定できます。${windowMax === 90 ? "90日は約3か月です。" : "Liteは最大30日です。"}`;
  const mode = t.deadline_skip_closed_days ? "business" : "calendar";
  [...document.querySelectorAll('input[name="deadline-mode"]')].forEach((r) => { r.checked = r.value === mode; });
  $("t-page-notice").value = t.page_notice || "";
  $("t-preview-note").value = t.preview_note || "";
  $("t-pickup-note").value = t.pickup_note || "";
  $("t-cancel").value = t.cancel_policy || "";
  const cf = t.customer_form?.address ?? { enabled: false, required: false };
  $("t-addr-enabled").checked = !!cf.enabled;
  $("t-addr-required").checked = !!cf.required;
  $("t-addr-required").disabled = !cf.enabled;
  $("t-addr-enabled").onchange = () => {
    $("t-addr-required").disabled = !$("t-addr-enabled").checked;
    if (!$("t-addr-enabled").checked) $("t-addr-required").checked = false;
    markDirty();
  };
  $("t-addr-required").onchange = markDirty;
  const toku = t.tokushoho || {}, legacyToku = parseLegacyTokushoho(toku.text || "");
  for (const [key, id] of Object.entries(TOKUSHO_FIELDS)) {
    $(id).value = toku[key] || legacyToku[key] ||
      (key === "seller" ? t.name || "" : key === "email" ? t.contact_email || "" : "");
  }
  // 未入力の項目があれば注意書きを出す。保存時に表示用文章も自動生成する。
  const tokuWarn = () => $("tokushoho-warn").classList.toggle("hidden", tokushohoComplete());
  Object.values(TOKUSHO_FIELDS).forEach((id) => $(id).addEventListener("input", tokuWarn));
  tokuWarn();
  // お客様セルフ操作（変更・キャンセル）の期限設定
  $("t-self-enabled").checked = t.self_manage_enabled !== false;
  $("t-self-slot-days").value = t.self_slot_days ?? 1;
  $("t-self-slot-time").value = (t.self_slot_time || "12:00").slice(0, 5);
  $("t-self-content-days").value = t.self_content_days ?? 2;
  $("t-self-content-time").value = (t.self_content_time || "12:00").slice(0, 5);
  $("t-self-cancel-days").value = t.self_cancel_days ?? 1;
  $("t-self-cancel-time").value = (t.self_cancel_time || "09:00").slice(0, 5);
  // 受取前日のリマインド
  $("t-reminder-enabled").checked = t.reminder_enabled === true;
  $("t-reminder-time").value = (t.reminder_send_at || "18:00").slice(0, 5);
  // 予約フォームの公開URL。ここが空だと、セルフ操作もLINEもリンクが出ない
  // （管理画面では有効に見えるのに機能だけ沈黙する形だったので、気づけるようにする）
  state.formUrl = (t.public_form_url || "").trim();
  $("self-url-warn").classList.toggle("hidden", !!state.formUrl);
  // お客様へのメール／LINEの文面（はじめの文・おわりに足す文・お支払いの1行）
  mailInit(t);
  const w = $("t-weekdays");
  w.innerHTML = "";
  WEEKDAYS.forEach((name, i) => {
    const on = (t.closed_weekdays || []).includes(i);
    const lb = document.createElement("label");
    lb.className = on ? "on" : "";
    lb.innerHTML = `<input type="checkbox" ${on ? "checked" : ""}>${name}`;
    lb.querySelector("input").onchange = (e) => { lb.classList.toggle("on", e.target.checked); markDirty(); };
    w.appendChild(lb);
  });

  // 保存バーで一括保存する項目を登録
  const T = state.tenantId;
  regField("tenants", T, "name", $("t-name"));
  regField("tenants", T, "phone", $("t-shop-phone"));
  regField("tenants", T, "address", $("t-shop-address"));
  regField("tenants", T, "registration_contact", $("t-registrant-name"), { get: () => ({
    name: $("t-registrant-name").value.trim(), email: $("t-registrant-email").value.trim(),
    same_as_shop: $("t-registrant-same").checked,
    phone: $("t-registrant-same").checked ? null : $("t-registrant-phone").value.trim()
  }) });
  regField("tenants", T, "contact_email", $("t-email"));
  regField("tenants", T, "order_cutoff_time", $("t-cutoff"));
  regField("tenants", T, "default_deadline_days", $("t-deadline"), { number: true });
  regField("tenants", T, "booking_window_days", $("t-booking-window"), { number: true });
  regField("tenants", T, "page_notice", $("t-page-notice"),
    { get: () => $("t-page-notice").value.trim() || null });   // 空欄=何も出さない
  regField("tenants", T, "preview_note", $("t-preview-note"),
    { get: () => $("t-preview-note").value.trim() });   // 空欄=注意書きを出さない
  regField("tenants", T, "pickup_note", $("t-pickup-note"),
    { get: () => $("t-pickup-note").value.trim() || null });   // 空欄=何も出さない
  regField("tenants", T, "cancel_policy", $("t-cancel"));
  regField("tenants", T, "customer_form", $("t-addr-enabled"), {
    get: () => ({ address: { enabled: $("t-addr-enabled").checked,
                             required: $("t-addr-enabled").checked && $("t-addr-required").checked } }),
  });
  regField("tenants", T, "tokushoho", $("t-toku-seller"), { get: tokushohoValue });
  Object.values(TOKUSHO_FIELDS).filter((id) => id !== "t-toku-seller")
    .forEach((id) => $(id).addEventListener("input", markDirty));
  regField("tenants", T, "self_manage_enabled", $("t-self-enabled"));
  regField("tenants", T, "self_slot_days", $("t-self-slot-days"), { number: true });
  regField("tenants", T, "self_slot_time", $("t-self-slot-time"));
  regField("tenants", T, "self_content_days", $("t-self-content-days"), { number: true });
  regField("tenants", T, "self_content_time", $("t-self-content-time"));
  regField("tenants", T, "self_cancel_days", $("t-self-cancel-days"), { number: true });
  regField("tenants", T, "self_cancel_time", $("t-self-cancel-time"));
  // 見た目（theme は1列のJSON。入力欄は複数なので get でまとめる）
  initTheme(t.theme || {});
  regField("tenants", T, "theme", $("th-accent"), { get: buildTheme });
  const themeEvt = () => { markDirty(); pushThemePreview(); };
  document.querySelectorAll("#theme-box input").forEach((el) => {
    if (el.type === "file") return;
    el.addEventListener(el.type === "checkbox" || el.type === "radio" ? "change" : "input", themeEvt);
  });
  const frame = $("th-frame");
  const src = `../?shop=${encodeURIComponent(state.subdomain)}&preview=theme${state.billingStatus === "setup_trial" ? "&trial=1" : ""}`;
  if (frame.getAttribute("src") !== src) frame.src = src;
  frame.onload = pushThemePreview;
  regField("tenants", T, "reminder_enabled", $("t-reminder-enabled"));
  // 配送の設定（delivery-settings.js が1つのjsonbにまとめる）
  regField("tenants", T, "delivery_settings", $("dl-enabled"), { get: () => window.deliverySettingsValue?.() ?? null });
  // 店頭受取のお支払い（3択・delivery-settings.js）：お客様が選ぶ＝事前カード払い（任意・2026-10-05）／カード払いのみ（2026-11-09）
  regField("tenants", T, "stripe_prepay_enabled", $("dl-paymode"), { get: () => window.payModeValue() !== "store" });
  regField("tenants", T, "card_required", $("dl-paymode"), { get: () => window.payModeValue() === "required" });
  // お客様の払い方（カード・PayPay・コンビニ・銀行振込。2026-12-08）
  if (Array.isArray(t.stripe_payment_methods))
    regField("tenants", T, "stripe_payment_methods", $("dl-methods"), { get: () => window.paymentMethodsValue() });
  // メール文面は4種ぶんを1つのjsonbにまとめて持つ（tokushoho・customer_form と同じ形）。
  // 代表の欄として「はじめの文」を登録し、値は mailTextsValue が4種ぶん組み立てる
  regField("tenants", T, "email_texts", $("t-mail-intro"), { get: mailTextsValue });
  // 時刻はNOT NULL。空にされたら既定の18:00に戻す（空欄保存でエラーにしない）
  regField("tenants", T, "reminder_send_at", $("t-reminder-time"),
    { get: () => $("t-reminder-time").value.trim() || "18:00" });
  regField("tenants", T, "closed_weekdays", w, {
    get: () => [...w.querySelectorAll("input")].map((c, i) => (c.checked ? i : -1)).filter((i) => i >= 0),
  });
  const modeEls = [...document.querySelectorAll('input[name="deadline-mode"]')];
  modeEls.forEach((r) => r.addEventListener("change", markDirty));
  regField("tenants", T, "deadline_skip_closed_days", modeEls[0], {
    get: () => document.querySelector('input[name="deadline-mode"]:checked')?.value === "business",
  });
}
async function unusedTenantSave() {
  const closed = [...$("t-weekdays").querySelectorAll("input")]
    .map((c, i) => (c.checked ? i : -1)).filter((i) => i >= 0);
  const name = $("t-name").value.trim();
  const email = $("t-email").value.trim();
  if (!name || !email) { toast("店名と通知メールは必須です"); return; }
  await api("PATCH", `/rest/v1/tenants?id=eq.${state.tenantId}`, {
    name, contact_email: email,
    closed_weekdays: closed,
    order_cutoff_time: $("t-cutoff").value || "21:00",
    default_deadline_days: Math.max(0, parseInt($("t-deadline").value || "3", 10) || 3),
    deadline_skip_closed_days:
      document.querySelector('input[name="deadline-mode"]:checked')?.value === "business",
    cancel_policy: $("t-cancel").value.trim() || null,
    tokushoho: tokushohoValue(),
  });
  state.tenantName = name;
  $("admin-shop-name").textContent = `${name}｜管理`;
  toast("店舗情報を保存しました");
};

// 「商品ごとの上限」は商品エディタ（products.html）の各商品ページへ移設（まりほ指摘 2026-08-25：分類が変）

function initLineSettings(t) {
  // LINE通知はStandardの機能（2026-10-03 まりほ決定）。Liteでは接続の手順を出さず、切り替えの案内だけ出す
  const lite = t.reservation_plan === 'lite';
  const card = $('settings-line');
  // 先頭の3つ（見出し・説明・状態）だけ残し、手順・ボタンは隠す
  if (card) Array.from(card.children).forEach((el, i) => { el.hidden = lite && i >= 3; });
  if (lite) {
    const st = $('line-config-status');
    if (st) st.textContent = 'LINE通知はStandardプランの機能です。「ご契約・お支払い」からStandardへ切り替えると使えます。';
    return;
  }
  if (window.loadLineConnectionSettings) window.loadLineConnectionSettings(t);
}

async function loadSettings() {
  drafts.capture(state.fields);
  state.fields = []; // 入力欄の登録をやり直す
  await loadTenantForm();
  // 全体の上限ルール（商品指定でないもの）
  const rules = await api("GET",
    `/rest/v1/capacity_rules?tenant_id=eq.${state.tenantId}&scope=neq.products&order=name`);
  const rw = $("rules-list");
  rw.innerHTML = "";
  for (const r of rules) {
    const row = document.createElement("div");
    row.className = "rule-row";
    row.innerHTML = `<span class="rule-name">${esc(r.name)}</span>
      <input type="number" min="0" placeholder="なし" value="${r.daily_limit ?? ""}"> 台/日
      <button type="button" class="pill danger">やめる</button>`;
    regField("capacity_rules", r.id, "daily_limit", row.querySelector("input"), { number: true });
    row.querySelector("button").onclick = async () => {
      if (!confirm(`「${r.name}」をやめますか？\n（この上限がなくなり、1日に受ける台数は無制限になります。特定の日だけの上限も消えます）`)) return;
      // 日ごとの上限が rule を参照しているので先に消す（外部キーに cascade が無い）
      try {
        await api("DELETE", `/rest/v1/capacity_rule_date_overrides?tenant_id=eq.${state.tenantId}&rule_id=eq.${r.id}`);
        await api("DELETE", `/rest/v1/capacity_rules?id=eq.${r.id}`);
        toast("上限をやめました");
      } catch (e) {
        toast("やめられませんでした：" + e.message);
      }
      loadSettings();  // 途中で失敗しても、DBの今の状態を出し直す
    };
    rw.appendChild(row);
  }
  // 上限のルールが1本も無い店では、ここから追加できるようにする（2026-09-04）
  // 以前は pokke 側がSQLで入れるしかなく、導入手順の工程4が店の手で完結しなかった
  const hasAll = rules.some((r) => r.scope === "all");
  if (!hasAll) {
    rw.insertAdjacentHTML("beforeend",
      `<p class="small">現在は1日の上限がありません。</p>`);
  }
  $("rule-add").classList.toggle("hidden", hasAll);
  state._allRule = rules.find((r) => r.scope === "all") || null;
  await loadDateLimits();

  // 商品ごとの設定（締切・公開・上限）は商品エディタ（products.html）に集約（まりほ指摘 2026-08-25）

  // 受取時間枠
  await loadSlots();

  markDirty();

  // 臨時休業
  const ovs = await api("GET",
    `/rest/v1/date_overrides?tenant_id=eq.${state.tenantId}&order=date&date=gte.${fmt(new Date())}`);
  const ow = $("overrides-list");
  ow.innerHTML = ovs.length ? "" : `<p class="small">登録なし</p>`;
  for (const ov of ovs) {
    const row = document.createElement("div");
    row.className = "ov-row";
    row.innerHTML = `<span style="flex:1">${esc(ov.date)}　${ov.kind === "closed" ? "臨時休業" : "臨時営業"}</span>
      <button type="button" class="pill danger">削除</button>`;
    row.querySelector("button").onclick = async () => {
      await api("DELETE", `/rest/v1/date_overrides?id=eq.${ov.id}`);
      loadSettings();
    };
    ow.appendChild(row);
  }

}
/* ---------- 受取時間枠の設定 ---------- */
const hm = (t) => t.slice(0, 5); // "11:00:00" -> "11:00"
async function loadSlots() {
  drafts.capture(state.fields);
  const slots = await api("GET",
    `/rest/v1/pickup_time_slots?tenant_id=eq.${state.tenantId}&is_delivery=is.false&order=start_time`);
  const wrap = $("slots-list");
  wrap.innerHTML = slots.length ? "" : `<p class="small">枠がありません。上の「まとめて追加」で作成してください。</p>`;
  for (const s of slots) {
    const row = document.createElement("div");
    row.className = "rule-row";
    row.innerHTML = `
      <span class="rule-name">${hm(s.start_time)}</span>
      上限 <input type="number" min="0" placeholder="なし" value="${s.daily_capacity ?? ""}"> 台
      <span class="state-badge ${s.is_active ? "on" : ""}">${s.is_active ? "使用中" : "停止中"}</span>
      <button type="button" class="pill toggle-btn">${s.is_active ? "停止する" : "再開する"}</button>
      <button type="button" class="pill danger del-btn">削除</button>`;
    regField("pickup_time_slots", s.id, "daily_capacity", row.querySelector("input"), { number: true });
    row.querySelector(".toggle-btn").onclick = async () => {
      await api("PATCH", `/rest/v1/pickup_time_slots?id=eq.${s.id}`, { is_active: !s.is_active });
      loadSlots();
    };
    row.querySelector(".del-btn").onclick = async () => {
      try {
        await api("DELETE", `/rest/v1/pickup_time_slots?id=eq.${s.id}`);
        toast(`${hm(s.start_time)} を削除しました`);
      } catch {
        toast("この枠には予約があるため削除できません（無効化を使ってください）");
      }
      loadSlots();
    };
    wrap.appendChild(row);
  }
  state._slots = slots;
  slotDateLimits.reload();
  markDirty();
}
async function addSlots(times) {
  const existing = new Set((state._slots || []).map((s) => hm(s.start_time)));
  const rows = times
    .filter((t) => !existing.has(t))
    .map((t) => ({
      tenant_id: state.tenantId, label: t.replace(/^0/, ""), start_time: t,
      display_order: parseInt(t.slice(0, 2), 10) * 60 + parseInt(t.slice(3, 5), 10),
    }));
  if (!rows.length) { toast("追加する枠はありません（すべて登録済み）"); return; }
  await api("POST", "/rest/v1/pickup_time_slots", rows);
  toast(`${rows.length}枠を追加しました`);
  loadSlots();
}
$("btn-rule-add").onclick = async () => {
  const n = parseInt($("rule-daily").value, 10);
  if (!(n >= 0)) { toast("1日に受ける台数を入れてください"); return; }
  await api("POST", "/rest/v1/capacity_rules", {
    tenant_id: state.tenantId, name: "全体上限", scope: "all", daily_limit: n,
  });
  $("rule-daily").value = "";
  toast(`1日${n}台までにしました`);
  loadSettings();
};

/* ---------- 特定の日だけの上限（部品は date-limits.js・2026-10-10） ---------- */
const dateLimits = window.DateLimits.mount($("date-limits"), {
  api, toast, esc, label: "特定の日だけ1日の上限（全商品の合計）を変える",
  note: '商品ごとに変えたいとき（例：クリスマスケーキだけ12/24は100台）は、<a href="./products.html">商品の設定</a>の各商品ページで決めます。',
  table: "capacity_rule_date_overrides", key: "rule_id", value: "daily_limit",
  tenantId: () => state.tenantId,
  targets: () => state._allRule ? [{ id: state._allRule.id, label: "" }] : [],
  warn: async () => {
    const d = new Date(), to = new Date(); to.setFullYear(to.getFullYear() + 1);
    return window.LimitCheck.html(await window.LimitCheck.load(api, state.tenantId, fmt(d), fmt(to)), esc);
  },
  ensureTargets: async () => {
    if (state._allRule) return [state._allRule.id];
    // 普段の上限が無い店でも使えるように、上限なし（空欄）の全体ルールを作ってそこに付ける
    const [rule] = await api("POST", "/rest/v1/capacity_rules", {
      tenant_id: state.tenantId, name: "全体上限", scope: "all", daily_limit: null,
    });
    state._allRule = rule;
    loadSettings();
    return [rule.id];
  },
});
// 受取時間の枠を、特定の日だけ変える（slot_capacity_date_overrides・20261010120000）
const slotDateLimits = window.DateLimits.mount($("slot-date-limits"), {
  api, toast, esc, label: "特定の日だけ時間帯の上限（全商品の合計）を変える", pick: true,
  note: "その時間にお渡しできる台数（全商品の合計）です。商品ごとの台数は、商品ページで決めます。",
  table: "slot_capacity_date_overrides", key: "slot_id", value: "capacity",
  tenantId: () => state.tenantId,
  targets: () => (state._slots || []).filter((s) => s.is_active).map((s) => ({ id: s.id, label: hm(s.start_time) })),
  ensureTargets: async (id) => id ? [id] : (state._slots || []).filter((s) => s.is_active).map((s) => s.id),
});
async function loadDateLimits() { await dateLimits.reload(); }

$("btn-slot-bulk").onclick = () => {
  const start = $("slot-start").value, end = $("slot-end").value;
  const step = parseInt($("slot-interval").value, 10);
  if (!start || !end || start > end) { toast("開始と終了の時刻を確認してください"); return; }
  const times = [];
  let [h, m] = start.split(":").map(Number);
  const [eh, em] = end.split(":").map(Number);
  while (h * 60 + m <= eh * 60 + em) {
    times.push(`${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`);
    m += step;
    h += Math.floor(m / 60);
    m %= 60;
  }
  addSlots(times);
};
$("btn-slot-add").onclick = () => {
  const t = $("slot-one").value;
  if (!t) { toast("時刻を選んでください"); return; }
  addSlots([t]);
};

$("btn-ov-add").onclick = async () => {
  const date = $("ov-date").value;
  if (!date) { toast("日付を選んでください"); return; }
  await api("POST", "/rest/v1/date_overrides",
    [{ tenant_id: state.tenantId, date, kind: $("ov-kind").value }]);
  $("ov-date").value = "";
  toast("登録しました");
  loadSettings();
};

/* ---------- タブ・ログインUI ---------- */
// 狭い画面のメニュー開閉（☰）。広い画面ではボタン自体が非表示なので何も起きない
$("menu-btn").onclick = (e) => {
  e.stopPropagation();
  const open = $("admin-body").classList.toggle("menu-open");
  $("menu-btn").setAttribute("aria-expanded", open ? "true" : "false");
};
$("menu-close").onclick = () => {
  $("admin-body").classList.remove("menu-open");
  $("menu-btn").setAttribute("aria-expanded", "false");
};
// メニューの外を触ったら閉じる
document.addEventListener("click", (e) => {
  if (!$("admin-body").classList.contains("menu-open")) return;
  if (e.target.closest("#admin-tabs")) return;
  $("admin-body").classList.remove("menu-open");
  $("menu-btn").setAttribute("aria-expanded", "false");
});
document.querySelectorAll(".tab[data-tab]").forEach((b) => {
  b.onclick = () => {
    document.querySelectorAll(".tab").forEach((x) => x.classList.remove("selected"));
    b.classList.add("selected");
    state.tab = b.dataset.tab;
    // 選んだらメニューを閉じる
    $("admin-body").classList.remove("menu-open");
    $("menu-btn").setAttribute("aria-expanded", "false");
    $("tab-calendar").classList.toggle("hidden", state.tab !== "calendar");
    $("tab-pickup").classList.toggle("hidden", state.tab !== "pickup");
    $("tab-settings").classList.toggle("hidden", state.tab !== "settings");
    $("tab-design").classList.toggle("hidden", state.tab !== "design");
    $("tab-reports").classList.toggle("hidden", state.tab !== "reports");
    $("tab-support").classList.toggle("hidden", state.tab !== "support");
    $("tab-account").classList.toggle("hidden", state.tab !== "account");
    $("tab-billing").classList.toggle("hidden", state.tab !== "billing");
    if (state.tab === "account") openAccount();
    const editing = ["settings", "design", "account"].includes(state.tab);
    $("date-nav").classList.toggle("hidden", editing || ["calendar", "reports", "support", "account", "billing"].includes(state.tab));
    // 設定とデザインの下書きは画面を切り替えても保持し、一緒に保存する。
    $("save-bar").classList.toggle("hidden", !editing);
    if (state.tab === "design") pushThemePreview();
    if (state.tab === "calendar") window.OrderCalendar?.open();
    if (state.tab === "reports") openReports();
    if (state.tab === "support") openSupport();
    window.Onboarding?.onTab(state.tab);
    window.scrollTo(0, 0);
  };
});
$("btn-login").onclick = async () => {
  $("login-error").classList.add("hidden");
  try {
    await login($("login-email").value.trim(), $("login-password").value);
    await showApp();
  } catch (e) {
    $("login-error").textContent = e.message;
    $("login-error").classList.remove("hidden");
  }
};
$("login-password").addEventListener("keydown", (e) => { if (e.key === "Enter") $("btn-login").click(); });
$("btn-logout").onclick = logout;
async function sendPasswordRecovery(email) {
  const redirect = new URL("./reset.html", location.href).href;
  const res = await fetch(`${CONFIG.url}/auth/v1/recover?redirect_to=${encodeURIComponent(redirect)}`, {
    method: "POST",
    headers: { apikey: CONFIG.anonKey, "Content-Type": "application/json" },
    body: JSON.stringify({ email }),
  });
  if (!res.ok) throw new Error("送信できませんでした。時間をおいてもう一度お試しください。");
}
let recoverySending = false;
$("link-forgot").onclick = async (e) => {
  e.preventDefault();
  if (recoverySending) return;
  $("forgot-sent").classList.add("hidden");
  $("login-error").classList.add("hidden");
  const input = $("login-email");
  const email = input.value.trim();
  if (!email || !input.checkValidity()) { toast("メールアドレスを正しく入力してから押してください"); return; }
  recoverySending = true;
  try {
    await sendPasswordRecovery(email);
    // 未登録アドレスでも同じ表示。登録の有無を漏らさない。
    $("forgot-sent").classList.remove("hidden");
  } catch (e) {
    $("login-error").textContent = e.message;
    $("login-error").classList.remove("hidden");
  } finally { recoverySending = false; }
};

/* ---------- アカウント・契約の専用画面 ---------- */
async function openAccount() {
  $("account-email").textContent = "読み込み中…";
  $("account-message").textContent = "";
  $("btn-account-reset").disabled = true;
  state.accountEmail = null;
  try {
    const user = await api("GET", "/auth/v1/user");
    state.accountEmail = user.email || null;
    $("account-email").textContent = user.email || "メールアドレスが登録されていません";
    $("btn-account-reset").disabled = !user.email;
  } catch {
    $("account-email").textContent = "ログイン情報を取得できませんでした。もう一度ログインしてください。";
  }
}
$("btn-account-reset").onclick = async () => {
  if (!state.accountEmail) return;
  const button = $("btn-account-reset");
  button.disabled = true;
  $("account-message").textContent = "送信中…";
  try {
    await sendPasswordRecovery(state.accountEmail);
    $("account-message").textContent = "再設定メールを送りました。メール内のリンクからパスワードを変更してください。";
  } catch (e) {
    $("account-message").textContent = e.message;
    button.disabled = false;
  }
};
for (const [id, name] of [["btn-billing-page-checkout", "create-checkout-session"], ["btn-billing-page-portal", "create-portal-session"]]) {
  $(id).onclick = async () => {
    $(id).disabled = true;
    try { await (name === "create-checkout-session" ? startCheckout() : callBillingFn(name)); }
    catch (e) { toast(e.message); }
    finally { $(id).disabled = false; }
  };
}

/* ---------- 起動 ---------- */
(async () => {
  loadSession();
  if (state.session) {
    try { await showApp(); return; } catch { /* 失効 → ログインへ */ }
  }
  showLogin();
})();

/* ---------- 設定 › 見た目 ----------
 * tenants.theme = { accent, type, logo_url, sub, adv:{bg,ink,boxbg,box,line,on,sel,selbox,selink} }
 * adv は「自動」を外した色だけ持つ（無い色はフォーム側が基調色から計算）。 */
const THEME_KEYS = ["bg", "ink", "boxbg", "box", "line", "on", "sel", "selbox", "selink"];
const THEME_DEFAULT_ACCENT = "#4a4a4a";
function mixHex(a, b, t) {
  const A = parseInt(a.slice(1), 16), B = parseInt(b.slice(1), 16);
  const ch = (i) => Math.round(((A >> i) & 255) * t + ((B >> i) & 255) * (1 - t));
  return "#" + [16, 8, 0].map((i) => ch(i).toString(16).padStart(2, "0")).join("");
}
function lum(h) {
  const n = parseInt(h.slice(1), 16);
  const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
  return 0.2126 * f(n >> 16) + 0.7152 * f((n >> 8) & 255) + 0.0722 * f(n & 255);
}
function contrast(a, b) { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); }
// 「自動」の色（styles.css の計算と同じ結果になるように）
function themeAutoColors(accent, adv) {
  const bg = adv.bg || "#ffffff", ink = adv.ink || "#2a2a2a";
  return { bg, ink, boxbg: bg, box: "#e3e3e3", line: "#e3e3e3", on: "#ffffff",
           sel: mixHex(accent, bg, 0.16), selbox: mixHex(accent, "#000000", 0.75), selink: ink };
}
function themeSetAccent(c) {
  $("th-accent").value = c;
  $("th-accent-hex").textContent = c;
  document.querySelectorAll(".th-swatch").forEach((b) => b.setAttribute("aria-pressed", b.dataset.c === c ? "true" : "false"));
}
function themeRefreshAuto() {
  const accent = $("th-accent").value;
  const adv = {};
  for (const k of THEME_KEYS) if (!$(`th-${k}-auto`).checked) adv[k] = $(`th-${k}`).value;
  const auto = themeAutoColors(accent, adv);
  for (const k of THEME_KEYS) {
    const isAuto = $(`th-${k}-auto`).checked;
    $(`th-${k}`).disabled = isAuto;
    if (isAuto) $(`th-${k}`).value = auto[k];
  }
  const eff = Object.assign({}, auto, adv);
  $("th-warn").classList.toggle("hidden", contrast(eff.ink, eff.bg) >= 4.5 && contrast(eff.on, accent) >= 3);
}
function initTheme(th) {
  themeSetAccent(th.accent || th.primary || THEME_DEFAULT_ACCENT);
  const adv = th.adv || {};
  for (const k of THEME_KEYS) {
    $(`th-${k}-auto`).checked = !adv[k];
    if (adv[k]) $(`th-${k}`).value = adv[k];
  }
  $("th-adv").open = Object.keys(adv).length > 0;
  const type = ["maru", "kaku", "min"].includes(th.type) ? th.type : "kaku";
  document.querySelector(`input[name="th-type"][value="${type}"]`).checked = true;
  $("th-logo-url").value = th.logo_url || "";
  themeShowLogo(th.logo_url || "");
  $("th-sub").value = th.sub || "";
  themeRefreshAuto();
}
function buildTheme() {
  const th = { accent: $("th-accent").value, type: document.querySelector('input[name="th-type"]:checked').value };
  const adv = {};
  for (const k of THEME_KEYS) if (!$(`th-${k}-auto`).checked) adv[k] = $(`th-${k}`).value;
  if (Object.keys(adv).length) th.adv = adv;
  if ($("th-logo-url").value) th.logo_url = $("th-logo-url").value;
  const sub = $("th-sub").value.trim();
  if (sub) th.sub = sub;
  return th;
}
function pushThemePreview() {
  const frame = $("th-frame");
  if (frame?.contentWindow) frame.contentWindow.postMessage({ type: "pokke-theme", theme: buildTheme() }, location.origin);
}
function themeShowLogo(url) {
  const img = $("th-logo-img");
  if (url) { img.src = url; img.classList.remove("hidden"); $("th-logo-clear").classList.remove("hidden"); }
  else { img.removeAttribute("src"); img.classList.add("hidden"); $("th-logo-clear").classList.add("hidden"); }
}
document.querySelectorAll(".th-swatch").forEach((b) => b.addEventListener("click", () => {
  themeSetAccent(b.dataset.c); themeRefreshAuto(); markDirty(); pushThemePreview();
}));
$("th-accent").addEventListener("input", () => { themeSetAccent($("th-accent").value); themeRefreshAuto(); });
document.querySelectorAll('#th-adv input[type="checkbox"], #th-adv input[type="color"]').forEach((el) =>
  el.addEventListener(el.type === "checkbox" ? "change" : "input", themeRefreshAuto));
$("th-reset").onclick = () => {
  initTheme({});
  markDirty(); pushThemePreview();
};
$("th-logo-clear").onclick = () => { $("th-logo-url").value = ""; themeShowLogo(""); markDirty(); pushThemePreview(); };
$("th-logo-file").addEventListener("change", async () => {
  const picked = $("th-logo-file").files[0];
  if (!picked) return;
  // ロゴは形のまま表示されるので自由な形で切る。透過PNGは透過のまま残す
  const file = window.ImageCrop ? await ImageCrop.open(picked, { keepPng: true, allowOriginal: true, maxSide: 1000, title: "ロゴの使う範囲を決める" }) : picked;
  if (!file) { $("th-logo-file").value = ""; return; }
  if (!file.type.startsWith("image/")) { toast("画像ファイルを選んでください"); return; }
  if (file.size > 2 * 1024 * 1024) { toast("画像が大きすぎます（2MBまで）"); return; }
  try {
    // バケットが受けるのは jpeg/png/webp（20260725100000_images.sql）
    const ext = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" }[file.type];
    if (!ext) throw new Error("PNG・JPEG・WebP の画像を選んでください");
    const name = `${state.tenantId}/logo/${crypto.randomUUID()}.${ext}`;
    const res = await fetch(`${CONFIG.url}/storage/v1/object/shop-images/${name}`, {
      method: "POST",
      headers: { apikey: CONFIG.anonKey, Authorization: `Bearer ${state.session.access_token}`, "Content-Type": file.type, "x-upsert": "true",
        // ファイル名は毎回新しい（UUID）ので1年キャッシュしてよい（2026-10-09）
        "cache-control": "max-age=31536000" },
      body: file,
    });
    if (!res.ok) throw new Error(`アップロードに失敗しました (${res.status})`);
    const url = `${CONFIG.url}/storage/v1/object/public/shop-images/${name}`;
    $("th-logo-url").value = url;
    themeShowLogo(url);
    markDirty(); pushThemePreview();
  } catch (e) {
    toast(e.message);
  } finally {
    $("th-logo-file").value = "";
  }
});

async function renderLiteUsage(t) {
  let box=document.getElementById('lite-usage');
  if(!box){box=document.createElement('div');box.id='lite-usage';box.className='confirm-box';$('billing-banner').after(box);}
  box.hidden=t.reservation_plan!=='lite';if(box.hidden)return;
  box.textContent='Lite：受取月ごとにネット予約30台まで・最大30日先まで';
  try{
    const rows=await api('POST','/rest/v1/rpc/fn_reservation_usage',{p_tenant:t.id});
    box.replaceChildren();
    for(const row of rows){const line=document.createElement('p');const month=Number(row.month.slice(5,7));
      const limit=row.limit??30;line.textContent=`${month}月受取分：残り${Math.max(0,limit-row.used_units)}台（${row.used_units}／${limit}台）${row.used_units>=limit?'・この月の新規ネット予約は停止中です':''}`;box.appendChild(line);}
    const link=document.createElement('a');link.href='?tab=billing';link.textContent='Standardプランを見る（月額4,980円）';box.appendChild(link);
    const help=document.createElement('p');help.className='small';help.textContent='Standardは月間台数の上限なし・最大90日先まで。「ご契約・お支払い」から変更料金を確認できます。';box.appendChild(help);
  }catch{box.textContent+='（利用台数を取得できません。再読み込みしてください）';}
}

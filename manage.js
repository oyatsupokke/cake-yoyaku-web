/* =====================================================================
 * ご予約の確認・変更・キャンセル（お客様セルフ操作ページ）
 * - 入口: 確認メールに載る専用URL manage.html?t=<manage_token>
 * - できること（それぞれ店側設定の期限内のみ）:
 *     受取日時の変更 / ご注文内容の変更（フォームを開き直す） / キャンセル
 * - 期限・キャパ・整合性の最終判定はすべてサーバー側RPC
 * ===================================================================== */

const CONFIG = {
  url: "https://teqqbcsxiknwttiftzel.supabase.co",
  anonKey: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InRlcXFiY3N4aWtud3R0aWZ0emVsIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODQ5MDU0ODEsImV4cCI6MjEwMDQ4MTQ4MX0.KpNEUy0s4k8XGJAImdDSVpEVFVfYBdyLWcaZQMYAxDw",
};

/* Squareの支払い画面からの戻り（?r=<戻り用の印>）を、元の ?t=<トークン>&paid=1 のURLに戻す（2026-10-03 監査対応）。
 * 戻りURLに予約の操作トークンを載せると、Squareの管理画面やログに「キャンセル・変更ができるURL」が残る。
 * そこで払う前に、使い捨ての印（nonce）→トークンの対応をこのタブの sessionStorage に置き、
 * 戻り先は印だけにする。戻ってきたら印からトークンを引いて（1回で消す）、以降は従来どおり動かす。
 * 別のブラウザで戻ってきた等で印が引けないときは、予約の中身は出さず「確認メールのリンクから」と案内する。 */
const PREPAY_RETURN_KEY = (nonce) => `prepay_return_${nonce}`;
let PREPAY_RETURN_LOST = false;   // 印はあったが、このタブに対応するトークンが無かった
(function resolvePrepayReturn() {
  const q = new URLSearchParams(location.search);
  const nonce = q.get("r");
  if (q.get("t") || !nonce) return;
  let token = null;
  try {
    token = sessionStorage.getItem(PREPAY_RETURN_KEY(nonce));
    if (token) sessionStorage.removeItem(PREPAY_RETURN_KEY(nonce));
  } catch { /* ストレージが使えない環境＝下の案内へ */ }
  q.delete("r");
  if (!/^[0-9a-f-]{36}$/i.test(token || "")) {
    PREPAY_RETURN_LOST = true;
    q.delete("paid");
    history.replaceState(null, "", location.pathname + (q.size ? `?${q}` : ""));
    return;
  }
  q.set("t", token);
  // 支払い画面で「戻る」を押した（Stripeの cancel_url＝?pay=cancel）ときは、払っていないので確認しない
  if (q.get("pay") === "cancel") q.delete("pay");
  else q.set("paid", "1");   // Edge側も付けるが、古い戻りURLでも支払いの確認（syncAfterPayment）が走るように
  history.replaceState(null, "", `${location.pathname}?${q}`);
})();
const TOKEN = new URLSearchParams(location.search).get("t");

/** 戻り用の使い捨ての印。crypto.randomUUID が無い環境（古いブラウザ）では乱数から作る */
function makeNonce() {
  if (crypto.randomUUID) return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

const $ = (id) => document.getElementById(id);
const yen = (n) => "¥" + n.toLocaleString("ja-JP");
const DOW = ["日", "月", "火", "水", "木", "金", "土"];

const state = {
  data: null,       // fn_manage_get_order の結果
  sel: { date: null, slot: null },
  calMonth: null,
  avail: {},
  slots: [],
  slotFull: {},
};

/* 内容変更はお店の予約ページを変更モードで開く（2026-09-30）。
 * cakebook.jp ではトップ（index.html）がサービス紹介ページで、予約ページは /<店舗ID>/。
 * 以前の index.html?edit= だと紹介ページに飛んでしまっていた。
 * 旧URL（github.io）はトップが予約ページのままなので ?shop= で店を渡す */
async function openEditForm() {
  const token = encodeURIComponent(TOKEN);
  let shop = "";
  try {
    const [t] = await api(`/rest/v1/v_public_tenant?select=subdomain&id=eq.${encodeURIComponent(state.data.tenant.id)}`);
    shop = t?.subdomain || "";
  } catch { /* 取れなければ下で旧来の飛び先へ */ }
  if (!/^[a-z0-9][a-z0-9-]{0,48}$/.test(shop)) { location.href = `index.html?edit=${token}`; return; }
  location.href = location.hostname.endsWith("github.io")
    ? `index.html?shop=${shop}&edit=${token}`
    : `/${shop === "pokke" ? "oyatsupokke" : shop}/?edit=${token}`;
}

async function api(path) {
  const res = await fetch(CONFIG.url + path, {
    headers: { apikey: CONFIG.anonKey, Authorization: `Bearer ${CONFIG.anonKey}` },
  });
  if (!res.ok) throw new Error(`API ${res.status}`);
  return res.json();
}
async function rpc(name, args) {
  const res = await fetch(`${CONFIG.url}/rest/v1/rpc/${name}`, {
    method: "POST",
    headers: {
      apikey: CONFIG.anonKey, Authorization: `Bearer ${CONFIG.anonKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(args),
  });
  if (!res.ok) throw new Error(`RPC ${name} ${res.status}`);
  return res.json();
}
function kickMailWorker() {
  fetch(`${CONFIG.url}/functions/v1/send-order-emails`, {
    method: "POST",
    headers: { apikey: CONFIG.anonKey, Authorization: `Bearer ${CONFIG.anonKey}` },
  }).catch(() => {});
}
function toast(msg) {
  const t = $("toast");
  t.textContent = msg;
  t.classList.remove("hidden");
  clearTimeout(t._timer);
  t._timer = setTimeout(() => t.classList.add("hidden"), 4000);
}
function show(viewId) {
  for (const v of ["view-error", "view-order", "view-slot", "view-cancel", "view-done"])
    $(v).classList.toggle("hidden", v !== viewId);
  window.scrollTo({ top: 0 });
}
function fmtPickup(dateStr, slotLabel) {
  const [y, m, d] = dateStr.split("-").map(Number);
  const dow = DOW[new Date(y, m - 1, d).getDay()];
  return `${y}年${m}月${d}日（${dow}） ${slotLabel}`;
}

/* ---------- 添付いただいた画像（2026-09-04） ----------
 * 実体は非公開バケットにあり、Edge Function が manage_token を確かめて
 * 1時間だけ有効な署名付きURLを返す（メールには画像を添付しない方針）。 */
async function fetchOrderImages() {
  const res = await fetch(`${CONFIG.url}/functions/v1/order-images`, {
    method: "POST",
    headers: {
      apikey: CONFIG.anonKey, Authorization: `Bearer ${CONFIG.anonKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ action: "view", manage_token: TOKEN }),
  });
  const j = await res.json();
  const list = j?.ok && Array.isArray(j.images) ? j.images : [];
  // やり取りの中に画像を小さく出すための対応表（画像の番号 → URL）
  state.imageUrls = new Map(list.map((x) => [x.id, safeImageUrl(x.url)]));
  if (state.repaintChat) state.repaintChat();
  return list;
}
async function loadOrderImages() {
  try {
    const all = await fetchOrderImages();
    // お店がやり取りで送った画像は「添付画像」（お客様が添付したもの）には並べない。やり取りの中に出る
    const fromShop = new Set(((state.chat && state.chat.messages) || []).filter((m) => m.sender === 'shop').flatMap((m) => m.images || []));
    const j = { images: all.filter((x) => !fromShop.has(x.id)) };
    if (!j.images.length) return;
    const thumbs = (list) => `<span class="manage-thumbs">` + list.map((x) =>
      `<span class="manage-thumb"><a href="${esc(safeImageUrl(x.url))}" target="_blank" rel="noopener">` +
      `<img src="${esc(safeImageUrl(x.url))}" alt="添付画像"></a>` +
      (x.note ? `<span class="cap">${esc(x.note)}</span>` : "") + `</span>`).join("") + `</span>`;
    // 質問ごとにまとめて、その質問の行（「2枚」と出ている行）を画像そのものに置き換える
    const rest = [];
    const byQ = new Map();
    for (const x of j.images) {
      if (!x.question_id) { rest.push(x); continue; }
      byQ.set(x.question_id, [...(byQ.get(x.question_id) || []), x]);
    }
    for (const [qid, list] of byQ) {
      const cell = $("order-detail").querySelector(`[data-q="${CSS.escape(String(qid))}"] .v`);
      if (cell) cell.outerHTML = thumbs(list);
      else rest.push(...list);
    }
    if (rest.length) {
      const box = document.createElement("div");
      box.className = "confirm-row";
      box.innerHTML = `<span class="k">添付画像</span>` + thumbs(rest);
      $("order-detail").appendChild(box);
    }
  } catch { /* 画像が出せなくても、予約内容の確認・変更は使える */ }
}

/* ---------- Squareでの事前払い（任意・2026-10-02） ----------
 * 予約は先に成立している。払いたい人だけ Square の支払い画面へ移り、終わるとここへ戻る。
 * あとで金額が上がった分は当日払い、下がった分・キャンセル分はお店が返金する。 */
function paymentRows(pay, label = "事前のお支払い") {
  if (!pay?.enabled || !(pay.paid_amount > 0)) return [];
  const out = [`<div class="confirm-row"><span class="k">${label}</span><span>${yen(pay.paid_amount)}（お支払い済み）</span></div>`];
  if (pay.due_amount > 0)
    out.push(`<div class="confirm-row"><span class="k">当日のお支払い</span><span>${yen(pay.due_amount)}（差額）</span></div>`);
  else if (pay.over_amount > 0)
    out.push(`<div class="confirm-row"><span class="k">当日のお支払い</span><span>なし（${yen(pay.over_amount)} はお店から返金いたします）</span></div>`);
  else
    out.push(`<div class="confirm-row"><span class="k">当日のお支払い</span><span>なし</span></div>`);
  return out;
}
async function squarePayments(body) {
  const res = await fetch(`${CONFIG.url}/functions/v1/square-payments`, {
    method: "POST",
    headers: { apikey: CONFIG.anonKey, Authorization: `Bearer ${CONFIG.anonKey}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return res.json().catch(() => ({ ok: false }));
}
async function startPrepay(e, opts = {}) {
  const b = e?.currentTarget;
  if (b) { b.disabled = true; b.textContent = "お支払い画面を準備しています…"; }
  // 戻り先にはトークンを載せない（印だけ）。印→トークンはこのタブにだけ置く
  const nonce = makeNonce();
  try { sessionStorage.setItem(PREPAY_RETURN_KEY(nonce), TOKEN); }
  catch { /* 置けない環境では、戻ったあと「確認メールのリンクから」の案内になる */ }
  const back = `${location.origin}${location.pathname}?r=${encodeURIComponent(nonce)}`;
  // 事前払いの決済会社は店ごと（pokke＝Square／Stripe をつないだ店＝Stripe・2026-10-05）
  const r = state.data?.order?.payment?.provider === "stripe"
    ? await deliveryPayments({ action: "checkout", manage_token: TOKEN, return_url: back, switch: !!opts.switch })
    : await squarePayments({ action: "create", manage_token: TOKEN, return_url: back });
  if (r.ok && r.url) { location.href = r.url; return; }
  toast(r.message || "お支払い画面を開けませんでした。時間をおいてもう一度お試しください");
  if (r.paid || r.awaiting) await load();
  else if (b) { b.disabled = false; b.textContent = "事前にお支払いする"; }
}
/* ---------- 配送のカード払い（Stripe・2026-10-05） ----------
 * 配送の予約は注文時にカード必須。お支払いが済むまで「支払い待ち」で、30分を過ぎると取り消される。
 * 支払い画面は店のStripe口座で作る（delivery-payments）。戻り先には印だけを載せる（Squareと同じ決まり）。 */
async function deliveryPayments(body) {
  // 通信が切れたときも「開けませんでした」を出してボタンを戻す（投げたままだと「準備しています…」で止まる）
  const res = await fetch(`${CONFIG.url}/functions/v1/delivery-payments`, {
    method: "POST",
    headers: { apikey: CONFIG.anonKey, Authorization: `Bearer ${CONFIG.anonKey}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }).catch(() => null);
  return res ? res.json().catch(() => ({ ok: false })) : { ok: false };
}
// 注文直後の支払い待ち：配送と、店頭受取の「カード払いのみ」の店（支払い期限あり・2026-11-09）。
// カード払いのみの店でも、見積もりの承諾後の支払い（期限なし）は事前払い（o.payment）の流れで払う
const cardUnpaid = (o) => o?.status !== "canceled" &&
  !["requested", "quoted"].includes(o?.review_state) &&   // 見積もりの承諾前は払えない（配送のフルオーダー・2026-12-30）
  (o?.delivery ? o.delivery.payment_status !== "paid"
    : !!o?.card_required && o.card_required.payment_status !== "paid" && !!o.card_required.payment_due_at);
async function startCardPay(e, opts = {}) {
  const b = e?.currentTarget;
  if (b) { b.disabled = true; b.textContent = "お支払い画面を準備しています…"; }
  const nonce = makeNonce();
  try { sessionStorage.setItem(PREPAY_RETURN_KEY(nonce), TOKEN); } catch { /* 戻ったあと「確認メールのリンクから」の案内になる */ }
  const back = `${location.origin}${location.pathname}?r=${encodeURIComponent(nonce)}`;
  const r = await deliveryPayments({ action: "checkout", manage_token: TOKEN, return_url: back, switch: !!opts.switch });
  if (r.ok && r.url) { location.href = r.url; return; }
  toast(r.message || "お支払い画面を開けませんでした。時間をおいてもう一度お試しください");
  if (r.paid || r.expired || r.awaiting) await load();
  else if (b) { b.disabled = false; b.textContent = "お支払いへ進む"; }
}
const hhmm = (iso) => { const d = new Date(iso); return `${d.getHours()}:${String(d.getMinutes()).padStart(2, "0")}`; };
/* ---------- コンビニ払い・銀行振込の入金待ち（2026-12-08） ----------
 * 支払い画面でコンビニ・振込を選ぶと、お店（コンビニ・銀行）で払うまで「入金待ち」。
 * 案内（払込票・振込先）はStripeのページ。別の方法に変えるときは、今の払込票・振込先を無効にしてから新しい支払い画面へ */
const LATER_WHAT = { konbini: "コンビニでのお支払い", bank_transfer: "お振込み" };
const fmtDue = (iso) => {
  const d = new Date(iso);
  if (isNaN(d)) return "";
  return `${d.getMonth() + 1}月${d.getDate()}日（${"日月火水木金土"[d.getDay()]}）${hhmm(iso)}`;
};
function laterPayActions(o, btn, list) {
  const lp = state.later;
  const a = document.createElement("a");
  a.className = "btn-primary"; a.textContent = "お支払いのしかたを見る";
  if (lp.instructions_url) { a.href = lp.instructions_url; a.target = "_blank"; a.rel = "noopener"; list.appendChild(a); }
  const p = document.createElement("p");
  p.className = "action-hint";
  p.textContent = lp.method === "bank_transfer"
    ? `振込先はお客様ごとの専用の口座です。${fmtDue(lp.pay_by)}までに、${yen(lp.amount)}をお振り込みください。入金を確認すると${cardUnpaid(o) && o.review_state !== "accepted" ? "ご予約が確定し、確認メールが届きます" : "お支払い済みになります"}。`
    : `お支払い番号を控えて、${fmtDue(lp.pay_by)}までにコンビニでお支払いください。お支払いを確認すると${cardUnpaid(o) && o.review_state !== "accepted" ? "ご予約が確定し、確認メールが届きます" : "お支払い済みになります"}。`;
  list.appendChild(p);
  btn("別の方法で払う", "btn-secondary", `カードなど別の方法に変えられます。今の${lp.method === "bank_transfer" ? "振込先" : "お支払い番号"}は使えなくなります。`, async (e) => {
    if (!confirm(`今の${lp.method === "bank_transfer" ? "振込先" : "コンビニのお支払い番号"}を使えなくして、別の方法で払いますか？\n（もうお支払いになった場合は、押さずにお待ちください）`)) return;
    if (cardUnpaid(o)) await startCardPay(e, { switch: true }); else await startPrepay(e, { switch: true });
  });
}
function fmtDelivery(dl) {
  return `${fmtPickup(dl.delivery_date, dl.delivery_time || "指定なし")}`;
}

/** Squareの画面から戻ってきた時（?paid=1）。通知より先に戻ることがあるので、こちらからも確かめる */
async function syncAfterPayment() {
  const q = new URLSearchParams(location.search);
  if (q.get("paid") !== "1") return false;
  // Square と Stripe（配送・事前払い）のどちらから戻ったかはここでは分からないので両方確かめる
  await Promise.allSettled([
    squarePayments({ action: "sync", manage_token: TOKEN }),
    deliveryPayments({ action: "sync", manage_token: TOKEN }),
  ]);
  q.delete("paid");
  history.replaceState(null, "", `${location.pathname}?${q}`);
  return true;
}

/* ---------- 予約内容の表示 ---------- */

const STATUS_LABEL = {
  new: "受付済み", confirmed: "受付済み", in_production: "ご用意中",
  completed: "お渡し済み", canceled: "キャンセル済み",
};

function renderOrder() {
  const { order: o, tenant: t, allowed, deadlines } = state.data;
  $("shop-name").textContent = t.name;
  document.title = `ご予約の確認・変更・キャンセル | ${t.name}`;

  // 前に描いたときにたたみの中へ移した「ご予約内容」を元の場所に戻す（action-list を空にすると一緒に消えるため）
  const detail = $("order-detail"), fold = $("order-fold");
  if (fold) { $("action-area").before(detail); fold.remove(); }
  $("order-title").textContent = "ご予約内容";
  const chip = $("status-chip");
  chip.textContent = o.status === 'canceled' ? STATUS_LABEL[o.status] : ({requested:'追加希望の確認待ち・予約未確定',quoted:'見積もりへの承諾待ち・予約未確定',accepted:'追加希望・予約確定'}[o.review_state] || STATUS_LABEL[o.status] || o.status);
  if (state.later) chip.textContent = `${LATER_WHAT[state.later.method] || "お支払い"}待ち`;
  else if (cardUnpaid(o)) chip.textContent = "お支払い待ち";
  else if (state.pendingQuote && o.status !== 'canceled') chip.textContent = '予約確定・変更のご確認待ち';
  chip.classList.toggle("canceled", o.status === "canceled");

  const rows = [];
  const row = (k, v) => rows.push(`<div class="confirm-row"><span class="k">${esc(k)}</span><span>${esc(v)}</span></div>`);
  row("予約番号", `No.${o.order_number}`);
  row("ケーキ", `${o.product_name}（${o.variant_label}）`);
  for (const op of o.options) {
    const text = op.text ? `「${op.text}」` : "";
    row(op.group_name, `${op.option_name}${op.quantity > 1 ? ` ×${op.quantity}` : ""}${text}`);
  }
  for (const a of o.answers) {
    const v = a.choice_label || a.answer_text;
    // 画像の回答は、あとで loadOrderImages がこの行にサムネイルを入れる
    if (v) rows.push(`<div class="confirm-row" data-q="${esc(a.question_id || "")}">` +
      `<span class="k">${esc(a.label)}</span><span class="v">${answerValueHtml(v)}</span></div>`);
  }
  const dl = o.delivery;
  if (dl) {
    row("お届け日", fmtDelivery(dl));
    row("お届け先", `〒${dl.postal_code || ""} ${dl.prefecture || ""}${dl.address || ""}　${dl.name || ""} 様`);
    // 見積もりが出たあとは、送料は見積もりの内訳に出ている（金額が2つ並んで迷わないように）
    if (!(o.review_state === "quoted" && o.quote)) row("送料", yen(dl.shipping_fee || 0));
  } else {
    row("受取日時", fmtPickup(o.pickup_date, o.pickup_slot_label));
  }
  row("お名前", `${o.customer.name} 様`);
  // 見積もりを出したあとは「選択分（仮）」ではなく見積もりの総額を出す（金額が2つ並んで迷わないように・2026-10-19）
  const quoted = o.review_state === 'quoted' && o.quote;
  rows.push(`<div class="confirm-row total"><span class="k">${quoted ? (dl ? 'お見積もりの総額（税込・送料込み）' : 'お見積もりの総額（税込）') : o.review_state === 'requested' ? (dl ? '選択分と送料（税込・仮）' : '選択分（税込・仮）') : dl ? '合計（税込・送料込み）' : '合計（税込）'}</span><span>${yen(quoted ? o.quote.amount : o.total_amount)}</span></div>`);
  if (state.later) row("お支払い", `${LATER_WHAT[state.later.method] || "お支払い"}をお待ちしています（${fmtDue(state.later.pay_by)}まで）`);
  else if (dl) row("お支払い", dl.payment_status === "paid" ? "お支払い済み"
    : ["requested", "quoted"].includes(o.review_state) ? (o.status === "canceled" ? "なし" : "事前のお支払い（お見積もりの承諾後にお支払いいただきます）")
    : o.status === "canceled" ? (dl.payment_due_at ? "お支払いがなかったため、ご注文は取り消されました" : "なし")
    : o.review_state === "accepted" ? "事前のお支払い（まだお支払いいただいていません）"
    : `まだお支払いいただいていません（${dl.payment_due_at ? hhmm(dl.payment_due_at) + "まで" : "ご注文から30分以内"}にお支払いください）`);
  else if (o.card_required && o.card_required.payment_status !== "paid") row("お支払い",
    o.status === "canceled" ? (o.card_required.payment_due_at ? "お支払いがなかったため、ご予約は取り消されました" : "なし")
    : o.card_required.payment_due_at ? `まだお支払いいただいていません（${hhmm(o.card_required.payment_due_at)}までにお支払いください）`
    : o.review_state === "accepted" ? "事前のお支払い（まだお支払いいただいていません）"
    : "事前のお支払い（お見積もりの承諾後にお支払いいただきます）");
  else rows.push(...paymentRows(o.payment, o.card_required ? "お支払い" : undefined));
  $("order-detail").innerHTML = rows.join("");
  loadOrderImages();

  // 操作ボタン
  const list = $("action-list");
  list.innerHTML = "";
  const btn = (label, cls, hint, onclick) => {
    const b = document.createElement("button");
    b.type = "button"; b.className = cls; b.textContent = label; b.onclick = onclick;
    list.appendChild(b);
    if (hint) {
      const p = document.createElement("p");
      p.className = "action-hint"; p.textContent = hint;
      list.appendChild(p);
    }
    return b;
  };
  if (state.later) laterPayActions(o, btn, list);
  else if (dl && cardUnpaid(o) && state.pendingQuote && new Date(state.pendingQuote.expires_at) > new Date()) {
    // 変更の見積もりに答えるまでは払えない（サーバーも止める）。答えたあとの金額で払ってもらう
    const p = document.createElement("p");
    p.className = "action-hint"; p.textContent = "お店から変更後のお見積もりが届いています。下のお見積もりにご回答いただくと、お支払いに進めます。";
    list.appendChild(p);
  }
  else if (cardUnpaid(o))
    btn(`お支払いへ進む（${yen(o.total_amount)}）`, "btn-primary",
      dl && o.review_state === "accepted" ? `ご注文は確定しています。${fmtPickup(o.pickup_date, "").trim()}（発送日）までにお支払いください。お支払い画面に移ります。`
        : dl ? "お支払いが済むと、ご注文が確定し確認メールが届きます。" : "お支払いが済むと、ご予約が確定し確認メールが届きます。", startCardPay);
  else if (o.payment?.can_prepay && o.card_required)
    btn(`お支払いへ進む（${yen(o.payment.due_amount)}）`, "btn-primary",
      "このお店は事前のお支払いです。お支払い画面に移ります。", startPrepay);
  else if (o.payment?.can_prepay)
    btn(`事前にお支払いする（${yen(o.payment.due_amount)}）`, "btn-primary",
      "ご希望の方だけ。受取日の前日までお支払いいただけます。お支払い画面に移ります。お支払いがなければ、これまでどおり店頭でのお支払いです。", startPrepay);
  else if (o.payment?.enabled && o.payment.reason === "too_small") {
    // Stripeは50円未満の決済を受け付けない（20261127100000）。ボタンを出さず、店頭払いの案内だけ
    const p = document.createElement("p");
    p.className = "action-hint"; p.textContent = "ご予約の金額が50円未満のため、事前のお支払いはできません。受取時に店頭でお支払いください。";
    list.appendChild(p);
  }
  else if (o.payment?.enabled && o.payment.reason === "past" && !(o.payment.paid_amount > 0)) {
    // 事前払いは受取日の前日まで（2026-10-22）。当日はボタンを出さず、店頭払いの案内だけ
    const p = document.createElement("p");
    p.className = "action-hint"; p.textContent = "事前のお支払いは受取日の前日までです。受取時に店頭でお支払いください。";
    list.appendChild(p);
  }
  // 承諾済みの予約にお店が出し直した見積もり：確定する・修正をお願いする・いまのままにする（2026-12-01）。
  // いまのご予約（上の箱）は、承諾するまで前に確定した内容のまま
  if (state.pendingQuote && o.status !== 'canceled') {
    const po = { ...o, quote: state.pendingQuote, review_state: 'quoted', _requote: true };
    renderQuote(po, list, btn);
    renderChangeRequest(po, list);
    btn('いまの内容のままにする', 'btn-secondary', '変更しません。ご予約は、前に確定した内容と金額のままです。', async () => {
      if (confirm('変更後のお見積もりを見送って、いまのご予約内容のままにしますか？')) await quoteAction('fn_decline_requote', { p_token: TOKEN, p_quote: state.pendingQuote.id });
    });
  }
  if (allowed.slot)
    btn("受取日時を変更する", "btn-secondary", `${deadlines.slot}受け付けています`, openSlotView);
  if (allowed.content)
    btn("ご注文内容を変更する", "btn-secondary", `${deadlines.content}受け付けています`, openEditForm);
  if (allowed.cancel)
    btn("このご予約をキャンセルする", "btn-danger", `${deadlines.cancel}受け付けています`, openCancelView);
  if (o.quote) renderQuote(o, list, btn);
  if (['requested','quoted'].includes(o.review_state) && o.status!=='canceled') {
    // 自由なメッセージ欄は作らず、決まった選択肢でやり取りする（2026-10-20 まりほ「ある程度機械的な感じは残したい」）：
    // 確定する（上）／修正をお願いする（直してほしいところを選ぶ＋ひとこと）／取り下げる
    // チャット型の店（2026-12-03）：修正のお願いの代わりに、メッセージでやり取りする
    if (state.chat) {
      // 切り替え前に「修正をお願いする」を送っていたお客様には、待っている理由を出す（確定ボタンが出ないため）
      if (o.quote && o.quote.change_requested) { const p = document.createElement('p'); p.className = 'quote-talk'; p.textContent = '修正をお願いしました。お店からの新しいお見積もりをお待ちください（届いたらメールでお知らせします）。'; list.appendChild(p); }
      renderChat(o, list);
    }
    else if (o.review_state==='quoted' && o.quote) renderChangeRequest(o, list);
    btn('依頼を取り下げる（ご予約をキャンセル）','btn-danger','このご予約そのものがキャンセルになります。',async()=>{
      if(confirm(state.chat ? 'このご依頼を取り下げて、ご予約をキャンセルしますか？\n（内容を直したいだけなら「お店とのやり取り」からメッセージで）'
        : 'このご依頼を取り下げて、ご予約をキャンセルしますか？\n（内容を直したいだけなら「修正をお願いする」から）')) await quoteAction('fn_decline_custom_order',{p_token:TOKEN});
    });
  } else if (state.chat && (state.chat.messages || []).length) renderChat(o, list);   // 確定後・キャンセル後は読むだけ
  // チャット型の店で確定前のあいだは、上から 状態 → お店とのやり取り → ご予約内容（たたむ）（2026-12-06 まりほ「チャットなのか内容なのかごっちゃ」）
  const chatBox = list.querySelector('.chat');
  if (chatBox && ['requested', 'quoted'].includes(o.review_state) && o.status !== 'canceled') {
    const d = document.createElement('details'); d.id = 'order-fold'; d.className = 'order-fold';
    const sm = document.createElement('summary'); sm.textContent = 'ご予約内容を見る';
    d.append(sm, detail);
    chatBox.after(d);
    $("order-title").textContent = `No.${o.order_number}`;
  }
  // やり取りの箱を出したときは、履歴もその中に並ぶ
  if (!list.querySelector('.chat') && o.quote && Array.isArray(o.quote.history) && o.quote.history.length) renderQuoteHistory(o.quote.history, list);

  // 選択肢ごとの期限（例：写真付きのデザインは7日前まで）を過ぎた時の案内
  const oc = o.option_cutoff;
  const cutoffMsg = oc?.passed && ["new", "confirmed"].includes(o.status) && !["requested", "quoted"].includes(o.review_state)
    ? `「${oc.option_names.join("」「")}」をお選びのご予約は、受取日の${oc.days}日前（${oc.label}）を過ぎると、この画面からキャンセル・内容変更できません。ご希望の場合は、お手数ですがお店まで直接ご連絡ください。`
    : "";

  // 操作できない場合の案内
  const note = $("locked-note");
  if (cutoffMsg && (allowed.slot || allowed.content || allowed.cancel)) {
    const p = document.createElement("p");
    p.className = "action-hint"; p.textContent = cutoffMsg;
    list.appendChild(p);
  }
  if (!allowed.slot && !allowed.content && !allowed.cancel) {
    let msg;
    if (o.status === "canceled") {
      msg = "このご予約はキャンセル済みです。";
    } else if (o.status === "completed") {
      msg = "このご予約はお渡し済みです。ご利用ありがとうございました。";
    } else if (o.status === "in_production") {
      msg = "ご予約のケーキのご用意を進めております。ご変更・キャンセルをご希望の場合は、お手数ですがお店まで直接ご連絡ください。";
    } else if (cutoffMsg) {
      msg = cutoffMsg;
    } else if (o.review_state && o.review_state !== 'none') {
      // 相談したい人が「取り下げ（＝キャンセル）」しか選べないと困るので、メールへの返信で相談できると案内する（2026-10-19 まりほ指摘）
      msg = o.review_state === 'requested' ? (state.chat && state.chat.open ? 'お店で内容と金額を確認し、お見積もりをお送りします（届いたらメールでお知らせします）。ご予約はまだ確定していません。ご質問は、上の「お店とのやり取り」から送れます。'
          : 'お店で内容と金額を確認し、お見積もりをメールでお送りします。ご予約はまだ確定していません。ご質問は、受付のメールにそのままご返信ください。')
        : o.review_state === 'quoted' ? ''   // 見積もり中の相談の案内は、ボタンの間（quote-talk）に出す
        : '追加希望のあるご注文の内容・日時の変更は、お店へご連絡ください。';
    } else {
      msg = "この画面からのお手続きの受付期限を過ぎています。ご変更・キャンセルをご希望の場合は、お手数ですがお店まで直接ご連絡ください。";
    }
    note.textContent = msg;
    note.classList.toggle("hidden", !msg);
  } else {
    note.classList.add("hidden");
  }

  renderLineArea();

  // 見積もりの段階（確認待ち・承諾待ち）は予約が確定していないので、キャンセル規定は出さない（2026-10-19 まりほ指摘）。承諾後は出す
  const reviewing = ["requested", "quoted"].includes(o.review_state) && o.status !== "canceled";
  $("policy-box").classList.toggle("hidden", !t.cancel_policy || reviewing);
  $("cancel-policy").textContent = t.cancel_policy || "";
  show("view-order");
}
/* お見積もり（2026-10-20）：内訳（1行ずつ）・仕上がりの条件・お店からの質問（選ぶ／自由に書く）・ひとこと・了承のチェック。
 * 金額の付いた選択肢を選ぶと、その場で内訳と合計が変わる。確定はサーバーで回答から計算し直す（画面の数字は使わない）。
 * 内訳の無い古い見積もりは、これまでどおり対応内容の文を出す。 */
function fmtShortDate(iso) {
  const d = new Date(iso);
  const p = Object.fromEntries(new Intl.DateTimeFormat('ja-JP', { timeZone: 'Asia/Tokyo', month: 'numeric', day: 'numeric', weekday: 'short' }).formatToParts(d).map((x) => [x.type, x.value]));
  return `${p.month}/${p.day}（${p.weekday}）`;
}
function renderQuote(o, list, btn) {
  const q = o.quote, el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  const box = el('div', 'confirm-box quote-box');
  const asking = o.review_state === 'quoted';
  // チャット型の店：やり取りの吹き出しに入れる見積もりは、内訳・合計・了承のチェック・確定ボタンだけにする（見出し・説明文・ひとこと欄は出さない・2026-12-06 まりほ）
  const inChat = !!(state.chat && asking && !o._requote && q.can_accept);
  if (inChat) {
    const top = el('div', 'quote-chat-top');
    top.append(el('span', 'chat-tag est', `お見積もり${q.revision > 1 ? `（${q.revision}回目）` : ''}`), el('span', 'quote-chat-exp', `${fmtShortDate(q.expires_at)}までにご回答ください`));
    box.append(top);
  } else box.append(el('h3', null, o._requote ? 'ご予約内容の変更のお見積もり' : q.revision > 1 ? 'お見積もり（更新）' : 'お見積もり'));
  if (o._requote) box.classList.add('quote-box-requote');
  let acceptBtn = null;
  if (inChat) { /* 説明文は出さない */ }
  else if (o._requote) box.append(el('p', 'quote-lead', `お店から、ご予約内容の変更のお見積もりが届いています。いまのご予約は、前に確定した内容と金額（${yen(q.current_amount)}）のまま有効です。`));
  else if (asking) box.append(el('p', 'quote-lead', q.revision > 1 ? 'お見積もりを作り直してお送りしました。内容と金額をご確認ください。' : 'ご希望のデザインについて、お見積もりをお送りしました。内容と金額をご確認ください。'));
  if ((q.shop_message || '').trim()) { box.append(el('p', 'quote-sub', 'お店からのひとこと')); box.append(el('p', 'quote-desc quote-shopmsg', q.shop_message)); }
  const items = Array.isArray(q.items) ? q.items : null;
  const questions = Array.isArray(q.questions) ? q.questions : [];
  // 選ぶ質問（choice）：選んだ番号／いくつでも（multi）：選んだ番号の Set／写真（image）：送った写真
  const picked = questions.map((qq) => qq.type === 'multi' ? new Set() : null);
  const photos = questions.map(() => []);
  const extra = el('div');                    // 金額の付いた回答の行
  const sum = el('p', 'quote-sum');
  const topTotal = document.querySelector('#order-detail .confirm-row.total span:last-child');
  const chosen = (qq, i) => qq.type === 'choice' ? (picked[i] != null ? [qq.choices[picked[i]]] : []) : qq.type === 'multi' ? [...picked[i]].map((k) => qq.choices[k]) : [];
  const delta = () => questions.reduce((n, qq, i) => n + chosen(qq, i).reduce((m, c) => m + (c.amount || 0), 0), 0);
  const total = () => q.amount + (asking ? delta() : 0);
  const signed = n => (n < 0 ? '−' : '') + yen(Math.abs(n));
  const refresh = () => {
    // 金額の付いた回答の行：見積もり中は選んだもの、承諾後は確定した回答
    const priced = asking
      ? questions.flatMap((qq, i) => chosen(qq, i).map((c) => ({ answer: c.label, amount: c.amount })))
      : (Array.isArray(q.answers) ? q.answers : []);
    extra.replaceChildren(...priced.filter(a => a && a.amount).map(a => {
      const r = el('div', 'quote-line quote-line-answer'); r.append(el('span', null, `${a.answer}（ご回答）`), el('span', null, signed(a.amount))); return r;
    }));
    sum.textContent = `${o.delivery ? '税込総額（送料込み）' : 'ケーキ全体の税込総額'}：${yen(total())}`;
    if (topTotal && !o._requote) topTotal.textContent = yen(total());
    if (acceptBtn) acceptBtn.textContent = `${questions.length ? '回答して、' : ''}${yen(total())}${o._requote ? 'の内容に変更する' : 'で予約を確定する'}`;
  };
  if (items) {
    const lines = el('div', 'quote-lines');
    // 金額のない行（例「仕上がり：ナチュラル」）は金額を出さない（2026-10-22）
    for (const it of items) { const r = el('div', 'quote-line'); r.append(el('span', null, it.label), el('span', null, it.amount == null ? '' : signed(it.amount))); lines.append(r); }
    lines.append(extra);
    box.append(lines);
    if ((q.note || '').trim()) { box.append(el('p', 'quote-sub', '仕上がりの条件')); box.append(el('p', 'quote-desc', q.note)); }
  } else {
    box.append(el('p', 'quote-desc', q.description));
  }
  box.append(sum);
  if (asking && !inChat) box.append(el('p', 'quote-exp', `ご回答期限：${fmtQuoteDeadline(q.expires_at)}まで`));
  // 承諾後：回答・ひとことを表示（内訳の無い古い見積もりは description に入っている）
  if (!asking && items && Array.isArray(q.answers) && q.answers.length) {
    box.append(el('p', 'quote-sub', 'ご質問へのご回答'));
    box.append(el('p', 'quote-desc', q.answers.map(a => `${a.question} → ${a.answer}`).join('\n')));
  }
  if (!asking && items && (q.customer_comment || '').trim()) { box.append(el('p', 'quote-sub', 'お店へのひとこと')); box.append(el('p', 'quote-desc', q.customer_comment)); }
  if (o._requote) list.appendChild(box); else list.prepend(box);   // 変更のお見積もりは、確定済みの内容・お支払いの下に出す

  if (q.can_accept) {   // 修正をお願い中の見積もりは can_accept=false（サーバーで判定）
    const form = el('div', 'quote-form');
    const texts = [];
    if (questions.length) form.append(el('p', 'quote-sub', 'お店からのご質問にお答えください'));
    questions.forEach((qq, i) => {
      const f = el('fieldset', 'quote-q'); f.append(el('legend', null, `${i + 1}. ${qq.text}${qq.type === 'multi' ? '（いくつでも）' : ''}`));
      // お店が付けた見本の画像（押すと大きく）
      if (qq.image_url) { const a = el('a', 'quote-q-img'); a.href = qq.image_url; a.target = '_blank'; a.rel = 'noopener'; const im = document.createElement('img'); im.src = qq.image_url; im.alt = '見本の画像'; a.append(im); f.append(a); }
      const priceText = (c) => c.amount ? `（${c.amount > 0 ? '＋' : ''}${signed(c.amount)}）` : '';
      if (qq.type === 'multi') {
        qq.choices.forEach((c, k) => {
          const lab = el('label', 'quote-choice'); const r = document.createElement('input');
          r.type = 'checkbox'; r.value = k;
          r.onchange = () => { if (r.checked) picked[i].add(k); else picked[i].delete(k); f.classList.remove('missing'); refresh(); };
          lab.append(r, el('span', null, c.label + priceText(c)));
          f.append(lab);
        });
      } else if (qq.type === 'image') {
        f.append(photoPicker(3, (list) => { photos[i] = list; f.classList.remove('missing'); }));
      } else if (qq.type === 'choice') {
        qq.choices.forEach((c, k) => {
          const lab = el('label', 'quote-choice'); const r = document.createElement('input');
          r.type = 'radio'; r.name = `qq${i}`; r.value = k;
          r.onchange = () => { picked[i] = k; f.classList.remove('missing'); refresh(); };
          lab.append(r, el('span', null, c.label + (c.amount ? `（${c.amount > 0 ? '＋' : ''}${signed(c.amount)}）` : '')));
          f.append(lab);
        });
      } else {
        const t = document.createElement('textarea'); t.rows = 2; t.maxLength = 500; t.className = 'quote-text';
        t.oninput = () => f.classList.remove('missing'); texts[i] = t; f.append(t);
      }
      form.append(f);
    });
    // ひとこと欄：チャット型ではメッセージで送れるので出さない
    const comment = document.createElement('textarea'); comment.rows = 2; comment.maxLength = 1000;
    if (!inChat) { const cm = el('label', 'quote-comment'); cm.append(el('span', null, 'お店へのひとこと（任意）'), comment); form.append(cm); }
    const ag = el('label', 'quote-agree'); const agree = document.createElement('input'); agree.type = 'checkbox';
    ag.append(agree, el('span', null, '上記の内容と金額を了承しました')); form.append(ag);
    const err = el('p', 'quote-error'); form.append(err);
    agree.onchange = () => { if (agree.checked) err.textContent = ''; };
    box.append(form);
    // 修正のお願いでも同じ回答を送る（2026-11-06）。並びは質問と同じ・未回答は null
    o._quoteForm = {
      answers: () => questions.map((qq, i) => qq.type === 'choice' ? picked[i] : qq.type === 'multi' ? [...picked[i]].sort((a, b) => a - b)
        : qq.type === 'image' ? (photos[i].length ? photos[i].map((p) => p.id) : null) : (texts[i].value.trim() || null)),
      missing: (i) => { const f = form.querySelectorAll('.quote-q')[i]; f.classList.add('missing'); f.scrollIntoView({ behavior: 'smooth', block: 'center' }); },
      questions,
    };
    acceptBtn = btn('', 'btn-primary', o._requote ? '押した時点で、ご予約が上の内容と金額に変更されます。' : '押した時点で、上の内容と金額でご予約が確定します。', async () => {
      err.textContent = '';
      // いくつでも（multi）は0個も可。写真（image）は1枚以上
      const answers = questions.map((qq, i) => qq.type === 'choice' ? picked[i] : qq.type === 'multi' ? [...picked[i]].sort((a, b) => a - b)
        : qq.type === 'image' ? (photos[i].length ? photos[i].map((p) => p.id) : null) : (texts[i].value.trim() || null));
      const miss = answers.findIndex(a => a == null);
      if (miss >= 0) {
        const f = form.querySelectorAll('.quote-q')[miss]; f.classList.add('missing');
        err.textContent = 'すべてのご質問にお答えください。'; f.scrollIntoView({ behavior: 'smooth', block: 'center' }); return;
      }
      if (!agree.checked) { err.textContent = '「上記の内容と金額を了承しました」にチェックしてください。'; ag.scrollIntoView({ behavior: 'smooth', block: 'center' }); return; }
      if (!confirm(`ケーキ全体の税込総額 ${yen(total())}\n${o._requote ? 'ご予約をこの内容と金額に変更しますか？' : 'この内容と金額で予約を確定しますか？'}`)) return;
      await quoteAction('fn_accept_order_quote', { p_token: TOKEN, p_quote: q.id, p_answers: questions.length ? answers : null, p_comment: comment.value.trim() || null, p_agreed: true });
    });
  } else if (asking && o.status !== 'canceled' && !q.change_requested) {
    list.appendChild(el('p', null, o._requote ? '変更のお見積もりは、ご回答期限を過ぎています。ご予約は前に確定した内容のままです。変更をご希望の場合は、お店へご連絡ください。' : '回答期限を過ぎています。お店へご連絡ください。'));
  }
  // チャット型の店：見積もり欄（内訳・回答・了承・確定ボタン）をまるごと、やり取りの中のお見積もりの吹き出しに入れる
  // （2026-12-06 まりほ「全部このチャットの中で完結して欲しい」）。動かすのは同じ部品なので、確定の処理・確かめは今までどおり
  if (inChat && acceptBtn) {
    const hint = acceptBtn.nextElementSibling;
    box.append(acceptBtn);
    if (hint && hint.classList.contains('action-hint')) { hint.textContent = '押した時点で、この内容と金額でご予約が確定します。'; box.append(hint); }
    box.classList.add('quote-in-chat');
    o._chatQuoteBox = box;
  }
  refresh();
}

/* お見積もりの確認ページからお客様が写真を送る（質問の答え・修正のお願い・2026-10-22）。
 * 長辺1600pxのJPEGに縮めてから、Edge Function order-images（upload_quote）が出す署名URLへ置く。
 * 置いた写真は確定／修正のお願いを押すまで仮置き（押さなければ24時間で消える）。 */
function shrinkQuotePhoto(file, maxSide = 1600) {
  return new Promise((resolve, reject) => {
    const img = new Image(), url = URL.createObjectURL(file);
    img.onload = () => {
      URL.revokeObjectURL(url);
      const k = Math.min(1, maxSide / Math.max(img.width, img.height)), w = Math.round(img.width * k), h = Math.round(img.height * k);
      const c = document.createElement('canvas'); c.width = w; c.height = h;
      const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, w, h); g.drawImage(img, 0, 0, w, h);
      c.toBlob((blob) => blob ? resolve({ blob, w, h }) : reject(new Error('画像を変換できませんでした')), 'image/jpeg', 0.85);
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('画像を読み込めませんでした')); };
    img.src = url;
  });
}
async function uploadQuotePhoto(file) {
  const { blob, w, h } = await shrinkQuotePhoto(file);
  const res = await fetch(`${CONFIG.url}/functions/v1/order-images`, {
    method: 'POST',
    headers: { apikey: CONFIG.anonKey, Authorization: `Bearer ${CONFIG.anonKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'upload_quote', manage_token: TOKEN, content_type: 'image/jpeg', bytes: blob.size, width: w, height: h }),
  });
  const j = await res.json().catch(() => null);
  if (!j?.ok) throw new Error(j?.message || '写真を受け付けられませんでした');
  const put = await fetch(j.upload_url, { method: 'PUT', headers: { 'Content-Type': 'image/jpeg' }, body: blob });
  if (!put.ok) throw new Error('写真を送れませんでした。電波の良いところでもう一度お試しください');
  return { id: j.id, url: URL.createObjectURL(blob) };
}
function photoPicker(max, onChange) {
  const wrap = document.createElement('div'); wrap.className = 'quote-photos';
  const list = [], thumbs = document.createElement('div'); thumbs.className = 'quote-photo-list';
  const input = document.createElement('input'); input.type = 'file'; input.accept = 'image/*'; input.multiple = true; input.hidden = true;
  const add = document.createElement('button'); add.type = 'button'; add.className = 'btn-secondary quote-photo-add'; add.textContent = '📷 写真を選ぶ';
  const msg = document.createElement('p'); msg.className = 'quote-photo-msg';
  const draw = () => {
    thumbs.replaceChildren(...list.map((p, n) => {
      const f = document.createElement('figure'); const im = document.createElement('img'); im.src = p.url; im.alt = '送る写真';
      const x = document.createElement('button'); x.type = 'button'; x.textContent = '×'; x.setAttribute('aria-label', 'この写真を外す');
      x.onclick = () => { list.splice(n, 1); draw(); onChange([...list]); };
      f.append(im, x); return f;
    }));
    add.hidden = list.length >= max;
  };
  add.onclick = () => input.click();
  input.onchange = async () => {
    const files = [...input.files].slice(0, max - list.length); input.value = '';
    for (const file of files) {
      msg.textContent = '送信中…';
      try { list.push(await uploadQuotePhoto(file)); draw(); onChange([...list]); msg.textContent = ''; }
      catch (e) { msg.textContent = e.message; break; }
    }
  };
  wrap.append(thumbs, add, input, msg);
  return wrap;
}

/* お店とのやり取り（チャット型の店・2026-12-03 まりほ「DMみたいにチャットみたいになってるのが一番使いやすい」）。
 * 確定前のあいだ、メッセージ（写真3枚まで・見積もりが出る前でも）を送り、お店からの質問カードに答えられる。
 * 見積もりの確定は「お見積もり」の欄のボタンだけ（ここで「OKです」と書いても確定にはならない）。確定前の見積もりは、その欄ごとこの中に置く（2026-12-06）。 */
function renderChat(o, list) {
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  const wrap = el('div', 'chat');
  const head = el('div', 'chat-head'); const turn = el('span', 'chat-turn');
  head.append(el('h3', null, 'お店とのやり取り'), turn);
  const thread = el('div', 'chat-thread');
  wrap.append(head, thread);
  const hist = (o.quote && Array.isArray(o.quote.history)) ? o.quote.history : [];
  const curRev = o.quote ? o.quote.revision : null;
  let chat = state.chat;

  const paint = () => {
    const ev = [];
    for (const h of hist) {
      if (h.kind === 'quote') ev.push({ at: h.at, who: 'shop', type: 'quote', h });
      else if (h.kind === 'change') ev.push({ at: h.at, who: 'cust', type: 'msg', text: `修正のお願い：${(h.reasons || []).join('・')}${h.comment ? '\n' + h.comment : ''}`, photos: h.images || 0 });
      else ev.push({ at: h.at, type: 'sys', text: h.kind === 'accept' ? `ご予約が確定しました（${yen(h.amount)}）` : h.kind === 'keep' ? '変更を見送りました（いまの内容のまま）'
        : h.kind === 'withdraw' ? 'お店が変更のお見積もりを取り下げました' : 'ご依頼を取り下げました' });
    }
    for (const m of chat.messages || []) {
      ev.push(m.kind === 'question' ? { at: m.at, who: 'shop', type: 'question', m } : { at: m.at, who: m.sender === 'shop' ? 'shop' : 'cust', type: 'msg', text: m.body, ids: m.images || [], photos: m.photos || 0 });
      if (m.answered_at) ev.push({ at: m.answered_at, who: 'cust', type: 'mark' });
    }
    ev.sort((a, b) => new Date(a.at) - new Date(b.at));
    thread.replaceChildren(el('p', 'chat-sys', 'ご依頼を受け付けました（ご予約は未確定）'));
    let last = 'cust';
    for (const e of ev) {
      if (e.who) last = e.who;
      if (e.type === 'mark') continue;
      if (e.type === 'sys') { thread.append(el('p', 'chat-sys', e.text)); continue; }
      const mine = e.who === 'cust';
      const row = el('div', 'chat-row ' + (mine ? 'mine' : 'them'));
      row.append(el('span', 'chat-meta', `${mine ? '' : ((state.data.tenant && state.data.tenant.name) || 'お店') + '　'}${e.at ? fmtQuoteDeadline(e.at) : ''}`));   // 「お店」でなく店名（2026-12-06 まりほ）
      if (e.type === 'msg') {
        const b = el('div', 'chat-bubble', e.text);
        const pics = (e.ids || []).map((id) => (state.imageUrls || new Map()).get(id)).filter(Boolean);
        if (pics.length) { const g = el('span', 'chat-pics'); for (const u of pics) { const a = el('a'); a.href = u; a.target = '_blank'; a.rel = 'noopener'; const im = el('img'); im.src = u; im.alt = '画像'; a.append(im); g.append(a); } b.append(g); }
        else if (e.photos) b.append(el('span', 'chat-photo', `📷 ${e.who === 'shop' ? '画像' : '写真'}${e.photos}枚`));
        row.append(b);
      } else if (e.type === 'quote' && e.h.revision === curRev && o._chatQuoteBox) {
        row.classList.add('chat-row-quote'); row.append(o._chatQuoteBox);   // 同じ部品を置き直すので、描き直しても入力は消えない
      } else if (e.type === 'quote') {
        const cur = e.h.revision === curRev, c = el('div', 'chat-card' + (cur ? '' : ' old'));
        c.append(el('span', 'chat-tag est', `お見積もり${e.h.revision > 1 ? `（${e.h.revision}回目）` : ''}`),
          el('span', cur ? 'chat-st' : 'chat-st gray', cur ? (o.review_state === 'quoted' ? '上の「お見積もり」でご確認ください' : '') : '古い見積もり'));
        if (e.h.message) c.append(el('p', 'chat-opts', e.h.message));
        // 古い見積もりにも「仕上がりの条件・補足」を出す（今の見積もりは上の見積もり欄に出ている・2026-12-15）
        if (!cur && e.h.note) c.append(el('p', 'chat-opts', `仕上がりの条件・補足：\n${e.h.note}`));
        if (e.h.amount != null) { const l = el('div', 'chat-line chat-sum'); l.append(el('span', null, '税込総額'), el('span', null, yen(e.h.amount))); c.append(l); }
        row.append(c);
      } else {
        const m = e.m, x = m.question || {}, c = el('div', 'chat-card');
        const done = m.answer != null;
        c.append(el('span', 'chat-tag q', 'ご質問'), el('span', done ? 'chat-st ok' : 'chat-st', done ? '回答済み' : chat.open ? 'お答えください' : ''), el('p', 'chat-q', x.text));
        if (done) c.append(el('p', 'chat-a', `→ ${m.answer}`));
        else if (chat.open && x.type === 'choice') (x.choices || []).forEach((label, i) => {
          const b = el('button', 'chat-opt', label); b.type = 'button';
          b.onclick = () => { if (confirm(`「${label}」で答えますか？`)) act(c, 'fn_manage_answer_question', { p_token: TOKEN, p_message: m.id, p_choice: i }); };
          c.append(b);
        });
        else if (chat.open) {
          const t = document.createElement('textarea'); t.rows = 2; t.maxLength = 500;
          const b = el('button', 'btn-primary', '答える'); b.type = 'button'; b.style.marginTop = '6px';
          b.onclick = () => { const v = t.value.trim(); if (!v) return; act(c, 'fn_manage_answer_question', { p_token: TOKEN, p_message: m.id, p_text: v }); };
          c.append(t, b);
        }
        row.append(c);
      }
      thread.append(row);
    }
    if (chat.open) {
      turn.hidden = false;
      turn.className = 'chat-turn ' + (last === 'shop' ? 'me' : 'wait');
      turn.textContent = last === 'shop' ? 'お店から届いています' : 'お店からの返事をお待ちください';
    } else turn.hidden = true;
    thread.scrollTop = thread.scrollHeight;
  };
  const err = el('p', 'quote-error');
  // 送る・答える：この箱だけ読み直す（上のお見積もりで選びかけた回答を消さない）
  const act = async (scope, name, args, done) => {
    const buttons = [...scope.querySelectorAll('button')]; buttons.forEach((b) => { b.disabled = true; });
    err.textContent = '';
    try {
      const r = await rpc(name, args);
      if (!r.ok) throw new Error(r.message);
      kickMailWorker();
      if (done) done();
      const cr = await rpc('fn_manage_order_messages', { p_token: TOKEN });
      if (cr && cr.ok) { chat = cr; state.chat = cr; }
      paint();
      if ((chat.messages || []).some((m) => (m.images || []).some((id) => !(state.imageUrls || new Map()).has(id)))) fetchOrderImages().catch(() => {});
    } catch (e) { err.textContent = e.message; }
    buttons.forEach((b) => { b.disabled = false; });
  };
  state.repaintChat = paint;
  paint();

  if (chat.open) {
    const comp = el('div', 'chat-comp');
    const row = el('div', 'chat-sendrow');
    const ta = document.createElement('textarea'); ta.rows = 2; ta.maxLength = 1000; ta.placeholder = 'お店へのメッセージ・ご質問';
    const send = el('button', 'btn-primary', '送る'); send.type = 'button';
    let shots = [], picker = null;
    const mountPicker = () => {
      if (picker) picker.remove();
      shots = []; picker = null;
      if (!chat.can_photo) return;
      picker = el('div', 'quote-comment'); picker.append(el('span', null, '写真（任意・3枚まで）'), photoPicker(3, (l) => { shots = l; }));
      comp.insertBefore(picker, err);
    };
    send.onclick = () => {
      const v = ta.value.trim();
      if (!v && !shots.length) return;
      act(comp, 'fn_manage_send_message', { p_token: TOKEN, p_body: v, p_images: shots.length ? shots.map((p) => p.id) : null }, () => { ta.value = ''; mountPicker(); });
    };
    row.append(ta, send);
    comp.append(row, err, el('p', 'action-hint', o.review_state === 'quoted'
      ? '直してほしいところ・ご質問は、ここから送れます。メッセージを送っただけでは、ご予約は確定しません（確定は、お見積もりの中の「予約を確定する」ボタンから）。'
      : 'ご質問・補足は、ここから送れます。お店からの返事は、メールでもお知らせします。'));
    mountPicker();
    wrap.append(comp);
  } else {
    wrap.append(el('p', 'chat-closed', o.status === 'canceled' ? 'このご予約はキャンセル済みです。' : 'ご予約が確定したため、やり取りは閉じています。変更のご希望は、お店へご連絡ください。'));
  }
  list.appendChild(wrap);
}

const CHANGE_REASONS = ['デザインの内容', '金額', '受取日時', 'その他'];
/* 「修正をお願いする」：押すと、直してほしいところ（複数選択）とひとことの欄が開く。送るとお店にメールが届き、
 * お店が見積もりを作り直すまで、この見積もりは確定できない（2026-10-20）。 */
function renderChangeRequest(o, list) {
  const q = o.quote, el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  if (q.change_requested) {
    list.appendChild(el('p', 'quote-talk', '修正をお願いしました。お店からの新しいお見積もりをお待ちください（届いたらメールでお知らせします）。'));
    return;
  }
  const open = el('button', 'btn-secondary quote-change-open', '修正をお願いする');
  open.type = 'button';
  const box = el('div', 'quote-change hidden');
  box.append(el('p', 'quote-sub', '直してほしいところ（いくつでも）'));
  // 配送はお店でもお届け日を変えられないので、直してほしいところに日時を出さない
  const checks = CHANGE_REASONS.filter(r => !(o.delivery && r === '受取日時')).map(r => {
    const lab = el('label', 'quote-choice'); const c = document.createElement('input'); c.type = 'checkbox'; c.value = r;
    lab.append(c, el('span', null, r)); box.append(lab); return c;
  });
  const cm = el('label', 'quote-comment'); cm.append(el('span', null, 'ひとこと（任意）'));
  const comment = document.createElement('textarea'); comment.rows = 3; comment.maxLength = 1000;
  comment.placeholder = '例：ハイビスカスは1輪にしてほしい／予算を1万円くらいにしたい';
  cm.append(comment); box.append(cm);
  let shots = [];
  const pl = el('div', 'quote-comment'); pl.append(el('span', null, '写真（任意・3枚まで）'), photoPicker(3, (list) => { shots = list; })); box.append(pl);
  const err = el('p', 'quote-error'); box.append(err);
  const send = el('button', 'btn-primary', 'お店に修正をお願いする'); send.type = 'button'; box.append(send);
  box.append(el('p', 'action-hint', `${o._quoteForm?.questions.some((qq) => qq.type === 'choice') ? '上の「お店からのご質問」への回答も一緒に送ります。' : ''}お店がお見積もりを作り直してお送りします。${o._requote ? 'ご予約は、前に確定した内容のままです。' : 'ご予約は確定前のままです。'}`));
  open.onclick = () => { box.classList.remove('hidden'); open.classList.add('hidden'); };
  send.onclick = async () => {
    const reasons = checks.filter(c => c.checked).map(c => c.value);
    if (!reasons.length) { err.textContent = '直してほしいところを選んでください。'; return; }
    err.textContent = '';
    // お店は質問の答えも見て作り直すので、「選ぶ」質問は修正のお願いでも答えてもらう（2026-11-06 まりほ指摘）
    const qf = o._quoteForm, answers = qf && qf.questions.length ? qf.answers() : null;
    const miss = answers ? qf.questions.findIndex((qq, i) => qq.type === 'choice' && answers[i] == null) : -1;
    if (miss >= 0) { err.textContent = `上の「お店からのご質問」の ${miss + 1} にお答えください。`; qf.missing(miss); return; }
    await quoteAction('fn_request_quote_change', { p_token: TOKEN, p_quote: q.id, p_reasons: reasons, p_comment: comment.value.trim() || null, p_images: shots.length ? shots.map((p) => p.id) : null, ...(answers ? { p_answers: answers } : {}) });
  };
  list.append(open, box);
}

/* やり取りの履歴（見積もり・修正のお願い・確定・取り下げを時間順に） */
function renderQuoteHistory(history, list) {
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  const box = el('div', 'confirm-box quote-history');
  box.append(el('h3', null, 'やり取りの履歴'));
  const ol = el('ol');
  for (const h of history) {
    const li = el('li', 'qh-' + h.kind);
    const when = h.at ? fmtQuoteDeadline(h.at) : '';
    const title = h.kind === 'quote' ? `お店からお見積もり（${h.revision}回目）${h.amount != null ? yen(h.amount) : ''}`
      : h.kind === 'change' ? `修正のお願い：${(h.reasons || []).join('・')}${h.images ? `（写真${h.images}枚）` : ''}`
      : h.kind === 'accept' ? `確定（${yen(h.amount)}）`
      : h.kind === 'keep' ? `変更を見送り（${h.revision}回目・いまの内容のまま）`
      : h.kind === 'withdraw' ? `お店が変更のお見積もりを取り下げ（${h.revision}回目）` : '取り下げ';
    li.append(el('span', 'qh-when', when), el('span', 'qh-title', title));
    const note = h.kind === 'quote' ? h.message : h.kind === 'change' ? h.comment : null;
    if (note) li.append(el('span', 'qh-note', `「${note}」`));
    if (h.kind === 'quote' && h.note) li.append(el('span', 'qh-note', `仕上がりの条件・補足：${h.note}`));
    ol.append(li);
  }
  box.append(ol);
  list.appendChild(box);
}

// 回答期限：「10月21日（水）22:30」（秒は出さない）
function fmtQuoteDeadline(iso) {
  const d = new Date(iso);
  return `${d.getMonth() + 1}月${d.getDate()}日（${'日月火水木金土'[d.getDay()]}）${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

async function quoteAction(name,args) {
  const buttons=[...$("action-list").querySelectorAll('button')];buttons.forEach(b=>b.disabled=true);
  try {const r=await rpc(name,args);if(!r.ok)throw new Error(r.message);kickMailWorker();await load();}
  catch(e){toast(e.message);buttons.forEach(b=>b.disabled=false);}
}

/* ---------- LINE通知（店側でONのときだけ表示。メールは変わらず届く） ---------- */

function renderLineArea() {
  const { order: o, tenant: t } = state.data;
  const area = $("line-area");
  const result = new URLSearchParams(location.search).get("line"); // linked / error（連携画面からの戻り）
  if (!t.line_notify_enabled) { area.classList.add("hidden"); return; }

  if (o.line_linked) {
    area.innerHTML =
      `<p class="line-linked">✓ LINE通知を設定済みです</p>` +
      (result === "linked"
        ? `<p class="small">設定が完了しました。ご予約の控えがLINEに届きます。</p>`
        : `<p class="small">ご予約に関するお知らせがLINEにも届きます。</p>`);
  } else if (o.status === "canceled" || o.status === "completed") {
    area.classList.add("hidden");
    return;
  } else {
    area.innerHTML =
      (result === "error"
        ? `<p class="error">LINE連携がうまくいきませんでした。お手数ですがもう一度お試しください。</p>`
        : "") +
      `<a class="line-btn" href="${CONFIG.url}/functions/v1/line-link?t=${encodeURIComponent(TOKEN)}">LINEで通知を受け取る</a>` +
      `<p class="small">ご予約の控えやお知らせがLINEにも届きます（メールも変わらず届きます）</p>`;
  }
  area.classList.remove("hidden");
}

/* ---------- 受取日時の変更 ---------- */

const fmtDate = (d) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

async function openSlotView() {
  const { order: o, tenant: t } = state.data;
  state.sel = { date: null, slot: null };
  $("slot-current").textContent = `現在のご予約：${fmtPickup(o.pickup_date, o.pickup_slot_label)}`;
  $("btn-slot-save").disabled = true;
  $("slot-error").classList.add("hidden");
  $("slot-area").classList.add("hidden");
  if (!state.slots.length) {
    try {
      state.slots = await api(`/rest/v1/pickup_time_slots?tenant_id=eq.${t.id}&is_active=eq.true&is_delivery=is.false&select=id,label,start_time&order=start_time.asc`);
    } catch { state.slots = []; }
  }
  const [y, m] = o.pickup_date.split("-").map(Number);
  const bounds = BookingWindow.bounds(t);
  const now = new Date(bounds.today + "T00:00:00");
  // 今月より前は出さない（受取日の月か今月の遅いほうから）
  state.calMonth = new Date(Math.max(new Date(y, m - 1, 1), new Date(now.getFullYear(), now.getMonth(), 1)));
  show("view-slot");
  loadCalendar();
}

async function loadCalendar() {
  const { order: o, tenant: t } = state.data;
  const m = state.calMonth;
  const first = new Date(m.getFullYear(), m.getMonth(), 1);
  const last = new Date(m.getFullYear(), m.getMonth() + 1, 0);
  $("cal-title").textContent = `${m.getFullYear()}年${m.getMonth() + 1}月`;
  $("cal-grid").innerHTML = '<div class="dow">読み込み中…</div>';
  try {
    const optIds = o.options.map((x) => x.option_id).filter(Boolean);
    const rows = await rpc("fn_get_availability", {
      p_tenant: t.id,
      p_product: o.product_id,
      p_variant: o.variant_id,
      p_from: fmtDate(first),
      p_to: fmtDate(last),
      p_options: optIds.length ? optIds : null,
    });
    state.avail = Object.fromEntries(rows.map((r) => [r.d, r.status]));
    // いまの受取日は「戻す」選択肢として選べるようにする（満枠表示でも自分の枠があるため）
    if (o.pickup_date.startsWith(`${m.getFullYear()}-${String(m.getMonth() + 1).padStart(2, "0")}`)) {
      if (state.avail[o.pickup_date] === "full" || o.pickup_date > BookingWindow.bounds(t).end) state.avail[o.pickup_date] = "few";
    }
    renderCalendar();
  } catch {
    $("cal-grid").innerHTML = '<div class="dow">読み込みに失敗しました</div>';
  }
}

function renderCalendar() {
  const grid = $("cal-grid");
  grid.innerHTML = "";
  for (const d of DOW) {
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
  for (let day = 1; day <= days; day++) {
    const key = fmtDate(new Date(m.getFullYear(), m.getMonth(), day));
    const st = state.avail[key] || "closed";
    const el = document.createElement("div");
    el.className = `cal-day ${st}` +
      ((st === "open" || st === "few") ? " clickable" : "") +
      (state.sel.date === key ? " selected" : "");
    el.innerHTML = `<span>${day}</span><span class="mark">${MARK[st]}</span>`;
    if (st === "open" || st === "few") el.onclick = () => selectDate(key);
    grid.appendChild(el);
  }
  BookingWindow.update(state.data.tenant, m);
}

async function selectDate(key) {
  const { order: o, tenant: t } = state.data;
  state.sel.date = key;
  state.sel.slot = null;
  $("btn-slot-save").disabled = true;
  renderCalendar();
  try {
    const rows = await rpc("fn_get_slot_availability", {
      p_tenant: t.id, p_date: key,
      p_product: o.product_id, p_variant: o.variant_id,
    });
    state.slotFull = Object.fromEntries(rows.map((r) => [r.slot_id, r.is_full]));
    // 同じ日なら、いまの自分の枠は選べる扱いにする（自分の分を除けば空くため）
    if (key === o.pickup_date) state.slotFull[o.pickup_slot_id] = false;
  } catch { state.slotFull = {}; }
  renderSlots();
  $("slot-area").classList.remove("hidden");
  $("slot-area").scrollIntoView({ behavior: "smooth", block: "center" });
}

function renderSlots() {
  const { order: o } = state.data;
  const wrap = $("slot-pills");
  wrap.innerHTML = "";
  for (const s of state.slots) {
    const isCurrent = state.sel.date === o.pickup_date && s.id === o.pickup_slot_id;
    const full = state.slotFull?.[s.id] && !isCurrent;
    const el = document.createElement("button");
    el.type = "button";
    el.className = "pill" + (state.sel.slot?.id === s.id ? " selected" : "") + (full ? " full" : "");
    el.textContent = s.label + (isCurrent ? "（現在）" : full ? "（満員）" : "");
    if (full) el.disabled = true;
    else el.onclick = () => {
      state.sel.slot = s;
      renderSlots();
      const same = state.sel.date === o.pickup_date && s.id === o.pickup_slot_id;
      $("btn-slot-save").disabled = same;
      if (same) toast("現在と同じ受取日時です");
    };
    wrap.appendChild(el);
  }
}

$("cal-prev").onclick = () => { state.calMonth = new Date(state.calMonth.getFullYear(), state.calMonth.getMonth() - 1, 1); loadCalendar(); };
$("cal-next").onclick = () => { state.calMonth = new Date(state.calMonth.getFullYear(), state.calMonth.getMonth() + 1, 1); loadCalendar(); };
$("btn-slot-back").onclick = () => show("view-order");

$("btn-slot-save").onclick = async () => {
  const btn = $("btn-slot-save");
  btn.disabled = true;
  btn.textContent = "変更中…";
  $("slot-error").classList.add("hidden");
  try {
    const r = await rpc("fn_manage_change_slot", {
      p_token: TOKEN, p_date: state.sel.date, p_slot: state.sel.slot.id,
    });
    if (!r.ok) throw new Error(r.message || "変更できませんでした");
    kickMailWorker();
    $("done-emoji").textContent = "✅";
    $("done-emoji").classList.remove("hidden");
    $("done-title").textContent = "受取日時を変更しました";
    $("done-text").textContent =
      `新しい受取日時：${fmtPickup(state.sel.date, state.sel.slot.label)}\n確認メールをお送りしますのでご確認ください。`;
    show("view-done");
  } catch (e) {
    $("slot-error").textContent = e.message;
    $("slot-error").classList.remove("hidden");
  } finally {
    btn.disabled = false;
    btn.textContent = "この日時に変更する";
  }
};

/* ---------- キャンセル ---------- */

function openCancelView() {
  const { order: o } = state.data;
  const rows = [];
  const row = (k, v) => rows.push(`<div class="confirm-row"><span class="k">${esc(k)}</span><span>${esc(v)}</span></div>`);
  row("予約番号", `No.${o.order_number}`);
  row("ケーキ", `${o.product_name}（${o.variant_label}）`);
  if (o.delivery) row("お届け日", fmtDelivery(o.delivery));
  else row("受取日時", fmtPickup(o.pickup_date, o.pickup_slot_label));
  rows.push(`<div class="confirm-row total"><span class="k">合計（税込）</span><span>${yen(o.total_amount)}</span></div>`);
  if (o.payment?.paid_amount > 0)
    rows.push(`<p class="small">キャンセルすると、事前にお支払いいただいた ${yen(o.payment.paid_amount)} は、お支払いいただいた方法へ自動で全額返金されます（反映まで日数がかかる場合があります）。</p>`);
  $("cancel-detail").innerHTML = rows.join("");
  $("cancel-error").classList.add("hidden");
  show("view-cancel");
}

$("btn-cancel-back").onclick = () => show("view-order");

$("btn-cancel-confirm").onclick = async () => {
  const btn = $("btn-cancel-confirm");
  btn.disabled = true;
  btn.textContent = "処理中…";
  $("cancel-error").classList.add("hidden");
  try {
    const r = await rpc("fn_manage_cancel", { p_token: TOKEN });
    if (!r.ok) throw new Error(r.message || "キャンセルできませんでした");
    kickMailWorker();
    $("done-emoji").classList.add("hidden"); // 絵文字（しおれたバラ）は出さない（2026-10-02 まりほ）
    $("done-title").textContent = "ご予約をキャンセルしました";
    $("done-text").textContent = (r.refund_amount > 0
      ? `事前にお支払いいただいた ${yen(r.refund_amount)} は、お支払いいただいた方法へ返金いたします（反映まで日数がかかる場合があります）。`
      : "") + "確認メールをお送りしますのでご確認ください。またのご利用をお待ちしております。";
    show("view-done");
  } catch (e) {
    $("cancel-error").textContent = e.message;
    $("cancel-error").classList.remove("hidden");
  } finally {
    btn.disabled = false;
    btn.textContent = "キャンセルを確定する";
  }
};

/* ---------- 初期ロード ---------- */

async function load() {
  if (!TOKEN && PREPAY_RETURN_LOST) {
    // 支払いは済んでいる（はず）が、このタブでは予約を特定できない。エラーではなく案内として出す
    $("shop-name").textContent = "お支払いありがとうございます";
    $("error-message").textContent = "ご予約の内容は、確認メールのリンクからご確認ください。";
    show("view-error");
    return;
  }
  if (!TOKEN) {
    $("shop-name").textContent = "ご予約の管理";
    $("error-message").textContent = "URLが正しくありません。ご予約時の確認メールに記載のリンクからお開きください。";
    show("view-error");
    return;
  }
  try {
    const returned = await syncAfterPayment();
    const r = await rpc("fn_manage_get_order", { p_token: TOKEN });
    if (!r.ok) throw new Error(r.message || "ご予約が見つかりません");
    state.data = r;
    state.pendingQuote = null;
    // コンビニ払い・銀行振込の入金待ち（2026-12-08）。読めなくても予約の確認・変更は使える
    const lp = await rpc("fn_manage_later_payment", { p_token: TOKEN }).catch(() => null);
    state.later = lp?.ok && lp.awaiting ? lp : null;
    state.chat = null;
    if (r.order.review_state && r.order.review_state !== 'none') {
      const cr = await rpc("fn_manage_order_messages", { p_token: TOKEN }).catch(() => null);
      if (cr && cr.ok && cr.enabled) state.chat = cr;
    }
    if (r.order.review_state === 'accepted' && r.order.status !== 'canceled') {
      const pr = await rpc("fn_manage_pending_quote", { p_token: TOKEN }).catch(() => null);
      if (pr && pr.ok && pr.quote) state.pendingQuote = pr.quote;
    }
    renderOrder();
    const q = new URLSearchParams(location.search);
    if (q.get("pay") === "1") {
      q.delete("pay");
      history.replaceState(null, "", `${location.pathname}?${q}`);
      if (!state.later) {   // 入金待ち（コンビニ・振込）のときは案内を出したまま
        if (cardUnpaid(r.order)) { startCardPay(); return; }
        if (r.order.payment?.can_prepay) { startPrepay(); return; }
      }
    }
    const paidNow = r.order.delivery ? r.order.delivery.payment_status === "paid"
      : r.order.card_required ? r.order.card_required.payment_status === "paid" : r.order.payment?.paid_amount > 0;
    if (returned && !paidNow && state.later) toast(`${LATER_WHAT[state.later.method] || "お支払い"}を受け付けました。${fmtDue(state.later.pay_by)}までにお支払いください`);
    else if (returned) toast(paidNow ? (r.order.review_state === "accepted" ? "お支払いを確認しました。ありがとうございます" : r.order.delivery ? "お支払いを確認しました。ご注文が確定しました。確認メールをお送りします"
        : r.order.card_required ? "お支払いを確認しました。ご予約が確定しました。確認メールをお送りします" : "お支払いを確認しました。ありがとうございます")
      : "お支払いの確認に少し時間がかかっています。しばらくしてから開き直してください");
    if (returned && paidNow) kickMailWorker();
  } catch (e) {
    $("shop-name").textContent = "ご予約の管理";
    $("error-message").textContent =
      e.message.includes("見つかりません") ? e.message
      : "読み込みに失敗しました。時間をおいて再度お試しください。";
    show("view-error");
  }
}
load();
// Squareの画面からブラウザの「戻る」で戻ってきたとき、前の表示のまま復元されることがある（iPhoneのSafari等）。
// 「お支払い画面を準備しています…」のまま止まらないよう、また支払いの状態を最新にするため読み直す。
window.addEventListener("pageshow", (e) => { if (e.persisted) load(); });

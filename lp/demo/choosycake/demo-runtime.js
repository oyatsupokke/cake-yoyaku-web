/* CHOOSY CAKE さま向けの見本（2026-12-07）。画面は本物の予約ページのまま、通信だけをこの中で返す。
 * 外へは何も送らない（注文・画像・決済・メールはすべてこの画面の中だけ）。手で書いてよいのはこのファイルと demo-banner.css。
 * データは catalog.js（scripts/build_choosycake_demo.mjs が作る）。 */
(()=>{
const C=window.DEMO_CATALOG,KEY='choosycake_demo_orders_v1',clone=x=>JSON.parse(JSON.stringify(x));
const today=()=>new Date(Date.now()+9*3600000).toISOString().slice(0,10);
const addDays=(iso,n)=>{const d=new Date(iso+'T00:00:00Z');d.setUTCDate(d.getUTCDate()+n);return d.toISOString().slice(0,10);};
const REGIONS={hokkaido:['北海道'],kita_tohoku:['青森県','岩手県','秋田県'],minami_tohoku:['宮城県','山形県','福島県'],kanto:['茨城県','栃木県','群馬県','埼玉県','千葉県','東京都','神奈川県','山梨県'],shinetsu:['新潟県','長野県'],hokuriku:['富山県','石川県','福井県'],chubu:['岐阜県','静岡県','愛知県','三重県'],kansai:['滋賀県','京都府','大阪府','兵庫県','奈良県','和歌山県'],chugoku:['鳥取県','島根県','岡山県','広島県','山口県'],shikoku:['徳島県','香川県','愛媛県','高知県'],kyushu:['福岡県','佐賀県','長崎県','熊本県','大分県','宮崎県','鹿児島県'],okinawa:['沖縄県']};
const regionOf=pref=>Object.keys(REGIONS).find(k=>REGIONS[k].includes(pref));
const rule=pref=>C.tenant.delivery_settings.regions[regionOf(pref)];
let orders;try{orders=JSON.parse(sessionStorage.getItem(KEY));}catch{}if(!Array.isArray(orders))orders=[];
const save=()=>{try{sessionStorage.setItem(KEY,JSON.stringify(orders));}catch{}};
const tables={v_public_tenant:[C.tenant],tenants:[C.tenant],products:C.products,common_questions:C.questions,pickup_time_slots:[],option_groups:C.option_groups||[],option_availability_overrides:[]};
const findOpt=id=>{for(const p of C.products)for(const g of p.option_groups||[])for(const o of g.options||[])if(o.id===id)return o;return null;};
// お届けできる日：発送日＝お届け日−地域の日数。発送日が「今日＋商品の準備日数」以降、かつ予約できる範囲（発送日で数える）の中
function deliveryRows(b){
 const p=C.products.find(x=>x.id===b.p_product),r=rule(b.p_pref);if(!p||!r)return [];
 const lead=p._lead_days??10,win=p.booking_window_days??C.tenant.booking_window_days,rows=[];
 for(let d=b.p_from;d<=b.p_to;d=addDays(d,1)){
  const ship=addDays(d,-r.days);
  let st=ship<addDays(today(),lead)||ship>addDays(today(),win)?'closed':'open';
  if(p.pickup_end_date&&d>p.pickup_end_date)st='closed';
  if(st==='open'&&orders.filter(o=>o.ship_date===ship).length>=6)st='few';
  rows.push({d,ship_date:ship,status:st});
 }
 return rows;
}
const response=(x,status=200)=>new Response(JSON.stringify(x),{status,headers:{'Content-Type':'application/json'}});
window.fetch=async(input,init={})=>{try{
 const u=new URL(typeof input==='string'?input:input.url,location.href),method=init.method||'GET';
 let body={};try{body=typeof init.body==='string'?JSON.parse(init.body):{};}catch{}
 if(!u.pathname.includes('/demo-api/'))return response({message:'見本では外部と通信しません'},400);
 if(u.pathname.endsWith('/functions/v1/order-images')){if(body.action==='view')return response({ok:true,images:[]});return response({ok:true,id:'demo-img-'+Date.now()+Math.random().toString(36).slice(2,6),upload_url:new URL('demo-api/discard',location.href).href});}
 if(u.pathname.endsWith('/demo-api/discard'))return new Response(null,{status:200});
 if(u.pathname.includes('/functions/'))return response({message:'通知・決済は見本では行いません'},400);
 if(u.pathname.includes('/rpc/')){
  const name=u.pathname.split('/').pop();
  if(name==='fn_log_form_event')return response({ok:true});
  if(name==='fn_get_delivery_availability')return response(deliveryRows(body));
  if(name==='fn_options_unavailable_on')return response([]);
  if(name==='fn_get_availability'||name==='fn_get_slot_availability')return response([]);
  if(name==='fn_place_order'){
   const p=body.p||{},product=C.products.find(x=>x.id===p.product_id),variant=product?.product_variants.find(v=>v.id===p.variant_id);
   if(!variant)return response({ok:false,message:'ケーキとサイズを選んでください'});
   if(!p.delivery_date)return response({ok:false,message:'お届け日を選んでください'});
   const r=rule(p.ship?.prefecture);if(!r)return response({ok:false,message:'お届け先の都道府県を選んでください'});
   const opts=(p.options||[]).map(v=>findOpt(v.option_id)).filter(Boolean);
   const review=opts.some(o=>o.requires_review);
   const sub=variant.price+opts.reduce((a,o)=>a+(o.price_delta||0),0),fee=r.fee;
   const n=101+orders.length;
   orders.push({n,ship_date:addDays(p.delivery_date,-r.days),review});save();
   return response({ok:true,order_number:n,total_amount:review?sub:sub+fee,shipping_fee:fee,fulfillment:'delivery',ship_date:addDays(p.delivery_date,-r.days),
    review_state:review?'requested':'none',payment_required:!review,manage_token:null});
  }
  return response({message:'この操作は見本の対象外です'},400);
 }
 const table=u.pathname.split('/').pop();let rows=tables[table]||[];
 for(const [k,v] of u.searchParams)if(v.startsWith('eq.'))rows=rows.filter(r=>String(r[k])===v.slice(3));
 if(method==='GET')return response(clone(rows));
 return response({message:'見本ではデータを変更できません'},400);
}catch(e){return response({message:e.message},400);}};

window.addEventListener('DOMContentLoaded',()=>{
 const banner=document.createElement('div');banner.className='actual-demo-banner';
 banner.innerHTML='<strong>見本</strong><span>CakeBook で作った CHOOSY CAKE さま向けの予約ページです。注文・お支払い・メールは実際には行われません。</span><nav><a href="admin/">お店の管理画面（見本）</a><button type="button" id="demo-reset">最初から</button></nav>';
 document.body.prepend(banner);
 document.getElementById('demo-reset').onclick=()=>{try{sessionStorage.removeItem(KEY);for(const k of Object.keys(localStorage))if(k.startsWith('cake_form_'))localStorage.removeItem(k);}catch{}location.reload();};
 // 見る人が入力を省けるように、お客様情報は見本の値を入れておく
 const samples={'cust-sei':'見本','cust-mei':'花子','cust-sei-kana':'ミホン','cust-mei-kana':'ハナコ','cust-phone':'09000000000','cust-email':'sample@example.invalid','ship-postal':'100-0001','ship-address':'千代田区千代田1-1（見本）'};
 for(const [id,v] of Object.entries(samples)){const el=document.getElementById(id);if(el)el.value=v;}
 document.addEventListener('click',e=>{const a=e.target.closest('a');if(a&&a.getAttribute('href')&&!a.getAttribute('href').startsWith('#')&&a.origin===location.origin&&!/index\.html|^\?|^admin\//.test(a.getAttribute('href'))){e.preventDefault();alert('見本では、この先のページ（予約の確認ページ・お支払い画面）は開きません。');}},true);
 // 完了画面：見本と分かる文に差し替える。フルオーダーは「追加希望」でなく「ご相談」と呼ぶ
 const view=document.getElementById('view-done');
 if(view)new MutationObserver(()=>{
  if(view.classList.contains('hidden'))return;
  const h=view.querySelector('h2'),pick=document.getElementById('done-pickup');
  if(h&&h.textContent.startsWith('追加希望を受け付けました')){h.textContent='ご相談を受け付けました（まだ予約は確定していません）';
   if(pick&&!pick.dataset.demo){pick.dataset.demo=1;pick.textContent='内容を拝見して、お見積もりをメールでお送りします。専用ページでお見積もりを承諾し、お支払いいただくとご注文が確定します（見本のため、実際には送信されていません）。';}}
  if(h&&h.textContent==='お支払いに進んでください'&&pick&&!pick.dataset.demo){pick.dataset.demo=1;pick.textContent+='（見本のため、お支払い画面には進みません）';}
 }).observe(view,{attributes:true,subtree:true,childList:true,characterData:true});
});
})();

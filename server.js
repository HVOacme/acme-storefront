'use strict';
// ACME Coffee storefront. CommonJS on purpose: HVO's Node auto-instrumentation
// hooks require(); ES module imports bypass it, so an ESM server produces no
// traces. No dependencies: Node's http and fetch.
//
// The browser talks only to this server; this server talks to the ACME API
// (API_URL). So one checkout is one trace: browser → storefront → API →
// PostgreSQL, Redis, the bucket and the payment provider.
const http = require('node:http');

const port = Number(process.env.PORT || 8080);
// The release's commit, which HVO passes as service.version; APP_VERSION wins.
const version = process.env.APP_VERSION || (/(?:^|,)service\.version=([^,]+)/.exec(process.env.OTEL_RESOURCE_ATTRIBUTES || '') || [])[1] || 'dev';
const apiURL = (process.env.API_URL || '').replace(/\/$/, '');
let ready = true;

// HVO's browser snippet (telemetry + session replay), from the public config
// HVO injects as env. Empty outside HVO. The JSON is made safe for <script>
// (no "<"), and the script URL must be https.
function hvoRUM() {
  const token = process.env.HVO_RUM_TOKEN;
  const endpoint = process.env.HVO_RUM_COLLECT_URL;
  const script = process.env.HVO_RUM_SCRIPT_URL || '';
  if (!token || !endpoint || !script.startsWith('https://')) return '';
  const cfg = { token, endpoint };
  if (process.env.OPENREPLAY_PROJECT_KEY) cfg.sessions = { projectKey: process.env.OPENREPLAY_PROJECT_KEY, ingestPoint: '/ingest' };
  const json = JSON.stringify(cfg).replace(/</g, '\\u003c');
  const src = script.replace(/[&"<>]/g, (c) => ({ '&': '&amp;', '"': '&quot;', '<': '&lt;', '>': '&gt;' })[c]);
  return `<script>window.HVO_RUM = ${json}; if (window.HVO_RUM.sessions) window.HVO_RUM.sessions.ingestPoint = location.origin + '/ingest';</script><script src="${src}" defer></script>`;
}

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

function page(res) {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
  res.end(PAGE.replace('<!--RUM-->', hvoRUM()).replace('<!--VERSION-->', esc(version)));
}

function json(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

function readBody(req, limit = 32 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

// api calls the ACME API and answers with its status and JSON, or 502.
async function api(path, opts = {}) {
  if (!apiURL) return { status: 503, body: { error: 'API_URL not set' } };
  try {
    const r = await fetch(apiURL + path, {
      method: opts.method || 'GET',
      headers: opts.body ? { 'content-type': 'application/json' } : undefined,
      body: opts.body,
      signal: AbortSignal.timeout(opts.timeout || 8000),
    });
    const text = await r.text();
    let body;
    try { body = JSON.parse(text); } catch { body = { error: text.trim() || r.statusText }; }
    return { status: r.status, body };
  } catch (e) {
    console.error('error: ACME API unreachable on ' + path + ': ' + e.message);
    return { status: 502, body: { error: 'the shop is briefly unavailable, please try again' } };
  }
}

const relay = async (res, path, opts) => { const r = await api(path, opts); json(res, r.status, r.body); };

// recommendations: what's popular this week, among what's in stock. Two API
// calls in parallel, composed here.
async function recommendations(res) {
  const [s, p] = await Promise.all([api('/stats'), api('/products')]);
  if (p.status !== 200) return json(res, p.status, p.body);
  const top = (s.status === 200 ? s.body.topProducts7d || [] : []).map((t) => t.name);
  const inStock = (p.body.products || []).filter((x) => x.stock > 0 && x.category !== 'subscription');
  const ranked = [...inStock].sort((a, b) => {
    const ra = top.indexOf(a.name), rb = top.indexOf(b.name);
    return (ra < 0 ? 99 : ra) - (rb < 0 ? 99 : rb);
  });
  json(res, 200, { products: ranked.slice(0, 3) });
}

// checkout validates the cart against the catalog before the API charges.
async function checkout(req, res) {
  let cart;
  try { cart = JSON.parse(await readBody(req)); } catch { return json(res, 400, { error: 'a cart, please' }); }
  const items = Array.isArray(cart.items) ? cart.items : [];
  if (!items.length) return json(res, 400, { error: 'your cart is empty' });
  const catalog = await api('/products');
  if (catalog.status !== 200) return json(res, catalog.status, catalog.body);
  const known = new Map((catalog.body.products || []).map((p) => [p.id, p]));
  for (const it of items) {
    const p = known.get(Number(it.productId));
    if (!p) return json(res, 400, { error: 'something in your cart is no longer sold' });
    if (p.stock < it.qty) return json(res, 409, { error: `only ${p.stock} × ${p.name} left` });
  }
  return relay(res, '/checkout', {
    method: 'POST', timeout: 12000,
    body: JSON.stringify({ email: cart.email, discountCode: cart.discountCode || '', customer: cart.customer || 'person',
      items: items.map((it) => ({ productId: Number(it.productId), qty: Number(it.qty) })) }),
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', 'http://x');
  const path = url.pathname;
  if (path === '/healthz') return json(res, 200, { status: 'ok' });
  if (path === '/readyz') return json(res, ready ? 200 : 503, { status: ready ? 'ready' : 'draining' });
  if (path === '/version') return json(res, 200, { version });
  if (path === '/') {
    // Browsers get the shop (with HVO's snippet); API clients keep the JSON.
    if ((req.headers.accept || '').includes('text/html')) return page(res);
    return json(res, 200, { name: 'acme-poc', version });
  }
  try {
    if (path === '/api/products' && req.method === 'GET') return await relay(res, '/products');
    if (path === '/api/recommendations') return await recommendations(res);
    if (path === '/api/checkout' && req.method === 'POST') return await checkout(req, res);
    if (path === '/api/my-orders') return await relay(res, '/customers/orders?email=' + encodeURIComponent(url.searchParams.get('email') || ''));
    if (path === '/api/stats') return await relay(res, '/stats');
    let m = path.match(/^\/api\/orders\/(\d+)$/);
    if (m) return await relay(res, '/orders/' + m[1]);
    m = path.match(/^\/api\/orders\/(\d+)\/receipt$/);
    if (m) return await relay(res, '/orders/' + m[1] + '/receipt');
    // The first demo's endpoints, kept.
    if (path === '/api/orders') return await relay(res, '/orders', { method: req.method === 'POST' ? 'POST' : 'GET' });
    if (path === '/api/ping') return json(res, 200, { pong: true, version });
    if (path === '/api/slow') {
      const ms = 900 + Math.floor(Math.random() * 600);
      return void setTimeout(() => json(res, 200, { slow: true, ms }), ms);
    }
    if (path === '/api/fail') {
      console.error('error: payment provider timed out (demo /api/fail)');
      return json(res, 502, { error: 'payment provider timed out' });
    }
  } catch (e) {
    console.error('error: ' + path + ': ' + e.message);
    return json(res, 500, { error: 'something went wrong on our side' });
  }
  return json(res, 404, { error: 'not found' });
});

server.keepAliveTimeout = 5000;
server.headersTimeout = 6000;

function shutdown(signal) {
  if (!ready) return;
  ready = false;
  console.log(signal + ' received; draining');
  server.closeIdleConnections?.();
  server.close(() => { console.log('drained'); process.exit(0); });
  setTimeout(() => { console.error('drain timeout'); process.exit(1); }, 10000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

if (require.main === module) {
  server.listen(port, '0.0.0.0', () => console.log('acme-storefront ' + version + ' listening on ' + port));
  if (process.env.DEMO_TRAFFIC === '1') shoppers();
}

// DEMO_TRAFFIC: simulated shoppers, so HVO always has real journeys to show.
// Every 20 s one browses (catalog, recommendations), most add 1-3 items and
// check out (some with a discount code), then look at their order. Now and
// then: the order history, the stats page, a slow page, a failing call.
function shoppers() {
  const self = 'http://127.0.0.1:' + port;
  const call = (p, opts = {}) => fetch(self + p, { ...opts, signal: AbortSignal.timeout(15000) })
    .then((r) => r.json().catch(() => ({}))).catch(() => ({}));
  const names = ['ann', 'bo', 'chen', 'dara', 'eli', 'fatima', 'goran', 'hana', 'ivan', 'jo'];
  let tick = 0;
  setInterval(async () => {
    tick++;
    const who = names[tick % names.length] + '@example.com';
    const catalog = await call('/api/products');
    await call('/api/recommendations');
    const list = (catalog.products || []).filter((p) => p.stock > 0);
    if (list.length && Math.random() < 0.8) {
      const items = [];
      for (let n = 1 + Math.floor(Math.random() * 3); n > 0; n--) {
        const p = list[Math.floor(Math.random() * list.length)];
        if (!items.some((i) => i.productId === p.id)) items.push({ productId: p.id, qty: 1 + Math.floor(Math.random() * 2) });
      }
      const code = Math.random() < 0.3 ? (Math.random() < 0.8 ? 'WELCOME10' : 'NOTACODE') : '';
      const order = await call('/api/checkout', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: who, items, discountCode: code, customer: 'shopper' }) });
      if (order.id) await call('/api/orders/' + order.id);
    }
    if (tick % 3 === 0) await call('/api/my-orders?email=' + encodeURIComponent(who));
    if (tick % 6 === 0) await call('/api/stats');
    if (tick % 9 === 0) await call('/api/slow');
    if (tick % 30 === 0) await call('/api/fail');
  }, 20000).unref();
}

module.exports = { server };

// --- the page ----------------------------------------------------------------

const PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>ACME Coffee</title>
<style>
  :root { --bg:#f7f3ee; --panel:#fff; --ink:#2b2118; --muted:#7a6a5c; --line:#e8dfd5; --brand:#7b4b2a; --brand2:#a8673a; --ok:#2f8f5b; --bad:#c0392b; --warn:#b7791f; }
  * { box-sizing: border-box; }
  body { margin:0; font-family: Inter, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; background: var(--bg); color: var(--ink); }
  header { position: sticky; top:0; z-index: 5; background: var(--ink); color: #fff; }
  .bar { max-width: 1100px; margin: 0 auto; padding: 14px 20px; display:flex; align-items:center; gap: 22px; }
  .logo { font-weight: 800; font-size: 20px; letter-spacing: .02em; }
  nav a { color: #e9dccf; text-decoration: none; margin-right: 16px; font-size: 15px; }
  nav a.on { color: #fff; border-bottom: 2px solid var(--brand2); padding-bottom: 3px; }
  .grow { flex: 1; }
  .cartbtn { background: var(--brand2); color: #fff; border: 0; border-radius: 999px; padding: 8px 14px; font: inherit; cursor: pointer; }
  main { max-width: 1100px; margin: 0 auto; padding: 28px 20px 60px; }
  h1 { margin: 0 0 6px; font-size: 28px; } .sub { color: var(--muted); margin: 0 0 22px; }
  .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(230px, 1fr)); gap: 16px; }
  .card { background: var(--panel); border: 1px solid var(--line); border-radius: 14px; padding: 18px; }
  .p .emoji { font-size: 34px; } .p h3 { margin: 8px 0 4px; font-size: 17px; } .p p { color: var(--muted); font-size: 14px; min-height: 38px; margin: 0 0 12px; }
  .row { display:flex; align-items:center; gap: 10px; flex-wrap: wrap; }
  .price { font-weight: 700; } .stock { font-size: 12px; color: var(--muted); }
  .stock.low { color: var(--warn); } .stock.out { color: var(--bad); }
  button { font: inherit; border: 0; border-radius: 10px; padding: 9px 14px; cursor: pointer; background: var(--brand); color: #fff; }
  button.ghost { background: transparent; color: var(--brand); border: 1px solid var(--line); }
  button:disabled { opacity: .45; cursor: default; }
  .chips button { background: #efe6dc; color: var(--ink); border-radius: 999px; padding: 6px 12px; }
  .chips button.on { background: var(--brand); color: #fff; }
  input { font: inherit; padding: 9px 12px; border: 1px solid var(--line); border-radius: 10px; width: 100%; }
  label { font-size: 13px; color: var(--muted); display:block; margin: 10px 0 4px; }
  table { width: 100%; border-collapse: collapse; } td, th { text-align: left; padding: 8px 6px; border-bottom: 1px solid var(--line); font-size: 14px; }
  th { color: var(--muted); font-weight: 600; } td.num, th.num { text-align: right; }
  .two { display:grid; grid-template-columns: 1.4fr 1fr; gap: 18px; } @media (max-width: 800px) { .two { grid-template-columns: 1fr; } }
  .msg { padding: 10px 12px; border-radius: 10px; margin: 10px 0; font-size: 14px; }
  .msg.bad { background: #fbeaea; color: var(--bad); } .msg.ok { background: #e8f5ee; color: var(--ok); }
  .steps { display:flex; gap: 0; margin: 16px 0 6px; } .step { flex:1; text-align:center; font-size: 13px; color: var(--muted); position: relative; padding-top: 22px; }
  .step::before { content:''; position:absolute; top: 6px; left: 50%; width: 12px; height: 12px; margin-left: -6px; border-radius: 50%; background: var(--line); }
  .step.done { color: var(--ink); } .step.done::before { background: var(--ok); }
  .kpis { display:grid; grid-template-columns: repeat(auto-fit, minmax(170px,1fr)); gap: 14px; margin-bottom: 16px; }
  .kpi .v { font-size: 26px; font-weight: 800; } .kpi .k { color: var(--muted); font-size: 13px; }
  .log { font-family: ui-monospace, monospace; font-size: 13px; color: var(--muted); white-space: pre-wrap; min-height: 60px; }
  .muted { color: var(--muted); font-size: 13px; } footer { color: var(--muted); font-size: 12px; text-align:center; padding: 20px; }
  .badge { display:inline-block; font-size: 12px; padding: 2px 8px; border-radius: 999px; background: #efe6dc; }
</style>
<!--RUM-->
</head>
<body>
<header><div class="bar">
  <div class="logo">☕ ACME Coffee</div>
  <nav id="nav"><a href="#/">Shop</a><a href="#/orders">My orders</a><a href="#/admin">Shop admin</a><a href="#/ops">Ops</a></nav>
  <div class="grow"></div>
  <button class="cartbtn" onclick="go('#/cart')">Cart · <span id="count">0</span></button>
</div></header>
<main id="view"></main>
<footer>ACME Coffee · version <!--VERSION--> · a demo app running on HVO</footer>
<script>
const $ = (s) => document.querySelector(s);
const money = (c) => '$' + (c / 100).toFixed(2);
const h = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const store = { get cart() { try { return JSON.parse(localStorage.cart || '[]'); } catch { return []; } }, set cart(v) { localStorage.cart = JSON.stringify(v); badge(); },
  get email() { return localStorage.email || ''; }, set email(v) { localStorage.email = v; } };
let catalog = [], filter = 'all', timer = null;
function badge() { $('#count').textContent = store.cart.reduce((n, i) => n + i.qty, 0); }
function go(hash) { location.hash = hash; }
async function get(p, opts) { const r = await fetch(p, opts); let b = {}; try { b = await r.json(); } catch {} return { ok: r.ok, status: r.status, body: b }; }

async function shop() {
  $('#view').innerHTML = '<h1>Fresh coffee, roasted to order</h1><p class="sub">Single origins, brewing gear and a monthly subscription.</p><div id="recs"></div><div class="row chips" id="chips"></div><div class="grid" id="grid" style="margin-top:14px">Loading…</div>';
  const [p, r] = await Promise.all([get('/api/products'), get('/api/recommendations')]);
  if (!p.ok) { $('#grid').innerHTML = '<div class="msg bad">' + h(p.body.error || 'The shop is unavailable') + '</div>'; return; }
  catalog = p.body.products;
  if (r.ok && r.body.products.length) $('#recs').innerHTML = '<div class="card" style="margin-bottom:16px"><b>Popular this week:</b> ' + r.body.products.map((x) => h(x.emoji + ' ' + x.name)).join(' · ') + '</div>';
  $('#chips').innerHTML = ['all', 'coffee', 'gear', 'subscription'].map((c) => '<button class="' + (c === filter ? 'on' : '') + '" onclick="filter=\\'' + c + '\\';render()">' + c + '</button>').join('');
  render();
}
function render() {
  document.querySelectorAll('#chips button').forEach((b) => b.classList.toggle('on', b.textContent === filter));
  $('#grid').innerHTML = catalog.filter((p) => filter === 'all' || p.category === filter).map((p) => {
    const s = p.stock <= 0 ? '<span class="stock out">sold out</span>' : p.stock < 10 ? '<span class="stock low">only ' + p.stock + ' left</span>' : '<span class="stock">in stock</span>';
    return '<div class="card p"><div class="emoji">' + h(p.emoji) + '</div><h3>' + h(p.name) + '</h3><p>' + h(p.description) + '</p><div class="row"><span class="price">' + money(p.priceCents) + '</span>' + s + '<div class="grow"></div><button ' + (p.stock <= 0 ? 'disabled' : '') + ' onclick="add(' + p.id + ')">Add</button></div></div>';
  }).join('');
}
function add(id) {
  const p = catalog.find((x) => x.id === id); const cart = store.cart; const it = cart.find((i) => i.productId === id);
  if (it) it.qty = Math.min(10, it.qty + 1); else cart.push({ productId: id, qty: 1, name: p.name, priceCents: p.priceCents, emoji: p.emoji });
  store.cart = cart;
}
function setQty(id, d) { store.cart = store.cart.map((i) => i.productId === id ? { ...i, qty: i.qty + d } : i).filter((i) => i.qty > 0); cart(); }

function cart() {
  const items = store.cart;
  const sub = items.reduce((n, i) => n + i.priceCents * i.qty, 0);
  $('#view').innerHTML = '<h1>Your cart</h1><p class="sub">Discount codes: try WELCOME10.</p>' + (items.length ? '<div class="two"><div class="card"><table><tr><th>Item</th><th class="num">Qty</th><th class="num">Price</th></tr>' +
    items.map((i) => '<tr><td>' + h(i.emoji + ' ' + i.name) + '</td><td class="num"><button class="ghost" onclick="setQty(' + i.productId + ',-1)">−</button> ' + i.qty + ' <button class="ghost" onclick="setQty(' + i.productId + ',1)">+</button></td><td class="num">' + money(i.priceCents * i.qty) + '</td></tr>').join('') +
    '<tr><td><b>Subtotal</b></td><td></td><td class="num"><b>' + money(sub) + '</b></td></tr></table><p class="muted">Tax (9 %) and any discount are added at checkout.</p></div>' +
    '<div class="card"><b>Checkout</b><label>Email for your receipt</label><input id="email" type="email" value="' + h(store.email) + '" placeholder="you@example.com"><label>Discount code</label><input id="code" placeholder="optional">' +
    '<div id="err"></div><button id="pay" style="margin-top:14px;width:100%" onclick="pay()">Pay ' + money(sub) + ' + tax</button><p class="muted">Payments are simulated: about 1 in 25 is declined, so you can see what happens.</p></div></div>'
    : '<div class="card">Your cart is empty. <a href="#/">Browse the shop</a>.</div>');
}
async function pay() {
  const email = $('#email').value.trim(); store.email = email;
  $('#pay').disabled = true; $('#err').innerHTML = '';
  const r = await get('/api/checkout', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, discountCode: $('#code').value, items: store.cart }) });
  if (!r.ok) { $('#err').innerHTML = '<div class="msg bad">' + h(r.body.error || 'Checkout failed') + '</div>'; $('#pay').disabled = false; return; }
  store.cart = []; go('#/order/' + r.body.id);
}

const STEPS = ['paid', 'packed', 'shipped', 'delivered'];
async function order(id) {
  const r = await get('/api/orders/' + id);
  if (!r.ok) { $('#view').innerHTML = '<div class="msg bad">' + h(r.body.error || 'No such order') + '</div>'; return; }
  const o = r.body; const at = STEPS.indexOf(o.status);
  $('#view').innerHTML = '<h1>Order #' + o.id + '</h1><p class="sub">Thank you! Status updates live as the roastery works on it.</p><div class="card"><div class="steps">' +
    STEPS.map((s, i) => '<div class="step ' + (i <= at ? 'done' : '') + '">' + s + '</div>').join('') + '</div></div>' +
    '<div class="two" style="margin-top:16px"><div class="card"><table><tr><th>Item</th><th class="num">Qty</th><th class="num">Price</th></tr>' +
    (o.items || []).map((i) => '<tr><td>' + h(i.name) + '</td><td class="num">' + i.qty + '</td><td class="num">' + money(i.priceCents * i.qty) + '</td></tr>').join('') +
    '<tr><td>Subtotal</td><td></td><td class="num">' + money(o.subtotalCents) + '</td></tr>' + (o.discountCents ? '<tr><td>Discount ' + h(o.discountCode) + '</td><td></td><td class="num">−' + money(o.discountCents) + '</td></tr>' : '') +
    '<tr><td>Tax</td><td></td><td class="num">' + money(o.taxCents) + '</td></tr><tr><td><b>Total</b></td><td></td><td class="num"><b>' + money(o.totalCents) + '</b></td></tr></table></div>' +
    '<div class="card"><b>Timeline</b><table>' + (o.events || []).map((e) => '<tr><td><span class="badge">' + h(e.status) + '</span></td><td>' + h(e.note) + '</td><td class="muted">' + new Date(e.at).toLocaleTimeString() + '</td></tr>').join('') + '</table>' +
    '<p class="muted">Payment ' + h(o.paymentRef) + ' · <a href="/api/orders/' + o.id + '/receipt" target="_blank">receipt</a></p></div></div>';
  if (o.status !== 'delivered') timer = setTimeout(() => order(id), 5000);
}

async function orders() {
  $('#view').innerHTML = '<h1>My orders</h1><div class="card"><div class="row"><input id="who" type="email" placeholder="you@example.com" value="' + h(store.email) + '" style="max-width:320px"><button onclick="store.email=$(\\'#who\\').value.trim();orders()">Show</button></div><div id="list" style="margin-top:12px"></div></div>';
  if (!store.email) return;
  const r = await get('/api/my-orders?email=' + encodeURIComponent(store.email));
  $('#list').innerHTML = !r.ok ? '<div class="msg bad">' + h(r.body.error || 'Could not load orders') + '</div>' : !r.body.orders.length ? '<p class="muted">No orders yet for that email.</p>' :
    '<table><tr><th>Order</th><th>Items</th><th>Status</th><th class="num">Total</th></tr>' + r.body.orders.map((o) => '<tr><td><a href="#/order/' + o.id + '">#' + o.id + '</a></td><td>' + h((o.items || []).map((i) => i.qty + ' × ' + i.name).join(', ')) + '</td><td><span class="badge">' + h(o.status) + '</span></td><td class="num">' + money(o.totalCents) + '</td></tr>').join('') + '</table>';
}

async function admin() {
  const r = await get('/api/stats');
  if (!r.ok) { $('#view').innerHTML = '<div class="msg bad">' + h(r.body.error || 'Stats unavailable') + '</div>'; return; }
  const s = r.body; const st = s.byStatus || {};
  $('#view').innerHTML = '<h1>Shop admin</h1><p class="sub">Refreshes every 10 seconds.</p><div class="kpis">' +
    [['Revenue, 24 h', money(s.revenue24hCents)], ['Orders, 24 h', s.orders24h], ['Being prepared', (st.paid || 0) + (st.packed || 0)], ['On the way', st.shipped || 0], ['Delivered', st.delivered || 0]]
      .map(([k, v]) => '<div class="card kpi"><div class="v">' + h(v) + '</div><div class="k">' + h(k) + '</div></div>').join('') + '</div>' +
    '<div class="two"><div class="card"><b>Top products, 7 days</b><table>' + (s.topProducts7d || []).map((t) => '<tr><td>' + h(t.name) + '</td><td class="num">' + t.qty + ' sold</td></tr>').join('') + '</table></div>' +
    '<div class="card"><b>Low stock</b>' + ((s.lowStock || []).length ? '<table>' + s.lowStock.map((t) => '<tr><td>' + h(t.name) + '</td><td class="num">' + t.stock + ' left</td></tr>').join('') + '</table>' : '<p class="muted">Everything is well stocked; the roastery restocks anything under 5.</p>') + '</div></div>';
  timer = setTimeout(admin, 10000);
}

function ops() {
  $('#view').innerHTML = '<h1>Ops</h1><p class="sub">Requests for trying HVO: each shows up as a trace; slow and failing ones become insights with their logs, trace and this session\\'s replay.</p><div class="card"><div class="row">' +
    '<button onclick="probe(\\'/api/ping\\')">Ping</button><button onclick="probe(\\'/api/slow\\')" style="background:#6b5bd6">Slow request</button><button onclick="probe(\\'/api/fail\\')" style="background:var(--bad)">Failing request</button>' +
    '</div></div><div class="card" style="margin-top:14px"><div class="log" id="log">Nothing yet.</div></div>';
}
async function probe(p) {
  const t0 = performance.now(); const r = await get(p); const ms = Math.round(performance.now() - t0);
  const log = $('#log'); const line = (r.ok ? '✓ ' : '✗ ') + r.status + ' ' + p + ' · ' + ms + ' ms';
  log.textContent = (log.textContent === 'Nothing yet.' ? '' : log.textContent + '\\n') + line;
}

function route() {
  clearTimeout(timer);
  const hsh = location.hash || '#/';
  document.querySelectorAll('#nav a').forEach((a) => a.classList.toggle('on', a.getAttribute('href') === hsh));
  const m = hsh.match(/^#\\/order\\/(\\d+)$/);
  if (m) return order(m[1]);
  ({ '#/cart': cart, '#/orders': orders, '#/admin': admin, '#/ops': ops }[hsh] || shop)();
}
window.addEventListener('hashchange', route); badge(); route();
</script>
</body>
</html>`;

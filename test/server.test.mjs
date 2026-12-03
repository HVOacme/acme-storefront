import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function start(env = {}) {
  const port = 19000 + Math.floor(Math.random() * 1000);
  const child = spawn(process.execPath, ['server.js'], {
    cwd: new URL('..', import.meta.url),
    env: { ...process.env, PORT: String(port), APP_VERSION: 'test-version', ...env },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let output = '';
  child.stdout.on('data', (d) => { output += d; });
  child.stderr.on('data', (d) => { output += d; });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 50; i++) {
    if (child.exitCode !== null) throw new Error(`server exited early: ${output}`);
    try {
      const res = await fetch(`${base}/healthz`);
      if (res.ok) return { child, base };
    } catch { /* not listening yet */ }
    await wait(50);
  }
  child.kill('SIGKILL');
  throw new Error(`server did not become ready: ${output}`);
}

const stop = async (child) => { child.kill('SIGTERM'); await new Promise((resolve) => child.once('exit', resolve)); };

test('health, readiness, version and 404 endpoints', async () => {
  const { child, base } = await start();
  try {
    assert.deepEqual(await (await fetch(`${base}/healthz`)).json(), { status: 'ok' });
    assert.deepEqual(await (await fetch(`${base}/readyz`)).json(), { status: 'ready' });
    assert.deepEqual(await (await fetch(`${base}/version`)).json(), { version: 'test-version' });
    assert.deepEqual(await (await fetch(`${base}/`)).json(), { name: 'acme-poc', version: 'test-version' });
    assert.equal((await fetch(`${base}/missing`)).status, 404);
  } finally { await stop(child); }
});

test('SIGTERM drains and exits cleanly', async () => {
  const { child, base } = await start();
  assert.equal((await fetch(`${base}/readyz`)).status, 200);
  child.kill('SIGTERM');
  const [code] = await new Promise((resolve) => child.once('exit', (...args) => resolve(args)));
  assert.equal(code, 0);
});

test('browsers get the shop, with HVO\'s snippet only when HVO configured it', async () => {
  const { child, base } = await start();
  try {
    const html = await (await fetch(`${base}/`, { headers: { accept: 'text/html' } })).text();
    assert.match(html, /<title>ACME Coffee<\/title>/);
    assert.doesNotMatch(html, /HVO_RUM =/);
    assert.equal((await fetch(`${base}/api/ping`)).status, 200);
    assert.equal((await fetch(`${base}/api/fail`)).status, 502);
  } finally { await stop(child); }
});

test('the snippet escapes HVO config safely', async () => {
  const { child, base } = await start({ HVO_RUM_TOKEN: 'tok</script><script>alert(1)</script>',
    HVO_RUM_COLLECT_URL: 'https://api.nalyx.dev/api/tenant/v1/rum/collect', HVO_RUM_SCRIPT_URL: 'https://portal.nalyx.dev/hvo-rum.js' });
  try {
    const html = await (await fetch(`${base}/`, { headers: { accept: 'text/html' } })).text();
    assert.match(html, /window\.HVO_RUM = /);
    assert.match(html, /src="https:\/\/portal\.nalyx\.dev\/hvo-rum\.js"/);
    assert.doesNotMatch(html, /<\/script><script>alert/);
  } finally { await stop(child); }
});

test('the page\'s own script is valid JavaScript', async () => {
  const { child, base } = await start();
  try {
    const html = await (await fetch(`${base}/`, { headers: { accept: 'text/html' } })).text();
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
    assert.ok(scripts.length > 0);
    const vm = await import('node:vm');
    for (const code of scripts) new vm.Script(code); // throws on a syntax error
  } finally { await stop(child); }
});

test('checkout checks the cart against the catalog, then hands it to the API', async () => {
  const seen = [];
  const api = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      seen.push(req.method + ' ' + req.url);
      res.setHeader('content-type', 'application/json');
      if (req.url === '/products') return res.end(JSON.stringify({ products: [{ id: 1, name: 'Beans', stock: 2, priceCents: 1000 }] }));
      if (req.url === '/checkout') { res.statusCode = 201; return res.end(JSON.stringify({ id: 7, sent: JSON.parse(body) })); }
      res.statusCode = 404; res.end('{}');
    });
  });
  await new Promise((r) => api.listen(0, '127.0.0.1', r));
  const { child, base } = await start({ API_URL: `http://127.0.0.1:${api.address().port}` });
  const post = (cart) => fetch(`${base}/api/checkout`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(cart) });
  try {
    assert.equal((await post({ email: 'a@example.com', items: [] })).status, 400);
    assert.equal((await post({ email: 'a@example.com', items: [{ productId: 9, qty: 1 }] })).status, 400);
    assert.equal((await post({ email: 'a@example.com', items: [{ productId: 1, qty: 3 }] })).status, 409);
    const ok = await post({ email: 'a@example.com', items: [{ productId: 1, qty: 2 }], discountCode: 'WELCOME10' });
    assert.equal(ok.status, 201);
    const body = await ok.json();
    assert.deepEqual(body.sent.items, [{ productId: 1, qty: 2 }]);
    assert.equal(body.sent.discountCode, 'WELCOME10');
    assert.equal(seen.filter((s) => s === 'POST /checkout').length, 1, 'only the valid cart reached the API');
  } finally { await stop(child); api.close(); }
});

test('an unreachable API is a polite 502, not a crash', async () => {
  const { child, base } = await start({ API_URL: 'http://127.0.0.1:1' });
  try {
    const r = await fetch(`${base}/api/products`);
    assert.equal(r.status, 502);
    assert.match((await r.json()).error, /briefly unavailable/);
    assert.equal((await fetch(`${base}/healthz`)).status, 200);
  } finally { await stop(child); }
});

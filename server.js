'use strict';
// CommonJS on purpose: HVO's Node auto-instrumentation hooks require(); ES
// module imports bypass it, so an ESM server produces no traces.
const http = require('node:http');

const port = Number(process.env.PORT || 8080);
const version = process.env.APP_VERSION || 'dev';
let ready = true;

// HVO's browser snippet (telemetry + session replay), from the public config
// HVO injects as env. Empty outside HVO. The JSON is made safe for <script>
// (no "<"), and the script URL must be https.
function hvoRUM() {
  const token = process.env.HVO_RUM_TOKEN;
  const endpoint = process.env.HVO_RUM_COLLECT_URL;
  const script = process.env.HVO_RUM_SCRIPT_URL || '';
  if (!token || !endpoint || !script.startsWith('https://')) return '';
  const cfg = JSON.stringify({ token, endpoint }).replace(/</g, '\\u003c');
  const src = script.replace(/[&"<>]/g, (c) => ({ '&': '&amp;', '"': '&quot;', '<': '&lt;', '>': '&gt;' })[c]);
  return `<script>window.HVO_RUM = ${cfg};</script><script src="${src}" defer></script>`;
}

function page(res) {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
  res.end(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>ACME PoC</title>
  <style>
    :root { --bg:#0e1117; --panel:#161b26; --line:#262d3d; --text:#e8ecf4; --muted:#93a0b8; --a:#4f9cff; --ok:#3ccf8e; --bad:#ff6b6b; --warn:#ffb547; }
    body { margin:0; font-family: Inter, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; background: linear-gradient(160deg, #111a2e, var(--bg) 60%); color: var(--text); min-height:100vh; }
    main { max-width: 760px; margin: 0 auto; padding: 56px 24px; }
    h1 { margin: 0 0 6px; font-size: 30px; } p.sub { color: var(--muted); margin: 0 0 32px; }
    .card { background: var(--panel); border: 1px solid var(--line); border-radius: 14px; padding: 22px; margin-bottom: 18px; }
    .row { display:flex; gap: 12px; flex-wrap: wrap; }
    button { font: inherit; border: 0; border-radius: 10px; padding: 10px 16px; cursor: pointer; color: #fff; background: var(--a); }
    button.slow { background: #8a6cff; } button.fail { background: #c4485a; }
    #log { font-family: ui-monospace, monospace; font-size: 13px; color: var(--muted); min-height: 96px; white-space: pre-wrap; }
    .ok { color: var(--ok); } .bad { color: var(--bad); } .warn { color: var(--warn); }
    .k { color: var(--muted); font-size: 12px; text-transform: uppercase; letter-spacing: .08em; }
  </style>
  ${hvoRUM()}
</head>
<body>
<main>
  <h1>ACME PoC</h1>
  <p class="sub">Version ${String(version).replace(/[&<>"]/g, '')} · running on HVO</p>
  <div class="card">
    <div class="k">Try it</div>
    <p>Each button calls the API. Requests show up in HVO as traces; slow and failing ones become insights you can open with their logs, trace and this session's replay.</p>
    <div class="row">
      <button onclick="call('/api/ping')">Ping API</button>
      <button class="slow" onclick="call('/api/slow')">Slow request</button>
      <button class="fail" onclick="call('/api/fail')">Failing request</button>
    </div>
  </div>
  <div class="card"><div class="k">Responses</div><div id="log">Nothing yet.</div></div>
</main>
<script>
  async function call(path) {
    const log = document.getElementById('log');
    const t0 = performance.now();
    let line;
    try {
      const res = await fetch(path);
      const ms = Math.round(performance.now() - t0);
      const cls = res.ok ? (ms > 800 ? 'warn' : 'ok') : 'bad';
      line = '<span class="' + cls + '">' + res.status + '</span> ' + path + ' · ' + ms + ' ms';
    } catch (e) {
      line = '<span class="bad">network error</span> ' + path;
    }
    log.innerHTML = (log.textContent === 'Nothing yet.' ? '' : log.innerHTML + '\\n') + line;
  }
</script>
</body>
</html>`);
}

function json(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

const server = http.createServer((req, res) => {
  const path = (req.url || '/').split('?')[0];
  if (path === '/healthz') return json(res, 200, { status: 'ok' });
  if (path === '/readyz') return json(res, ready ? 200 : 503, { status: ready ? 'ready' : 'draining' });
  if (path === '/version') return json(res, 200, { version });
  if (path === '/') {
    // Browsers get the page (with HVO's snippet); API clients keep the JSON.
    if ((req.headers.accept || '').includes('text/html')) return page(res);
    return json(res, 200, { name: 'acme-poc', version });
  }
  // Demo endpoints that give HVO's insights something real to show.
  if (path === '/api/ping') return json(res, 200, { pong: true, version });
  if (path === '/api/slow') {
    const ms = 900 + Math.floor(Math.random() * 600);
    return void setTimeout(() => json(res, 200, { slow: true, ms }), ms);
  }
  if (path === '/api/fail') {
    console.error('error: payment provider timed out (demo /api/fail)');
    return json(res, 502, { error: 'payment provider timed out' });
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
server.listen(port, '0.0.0.0', () => console.log('acme-poc ' + version + ' listening on ' + port));

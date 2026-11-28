import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function start() {
  const port = 19000 + Math.floor(Math.random() * 1000);
  const child = spawn(process.execPath, ['server.js'], {
    cwd: new URL('..', import.meta.url),
    env: { ...process.env, PORT: String(port), APP_VERSION: 'test-version' },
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

test('health, readiness, version and 404 endpoints', async () => {
  const { child, base } = await start();
  try {
    assert.deepEqual(await (await fetch(`${base}/healthz`)).json(), { status: 'ok' });
    assert.deepEqual(await (await fetch(`${base}/readyz`)).json(), { status: 'ready' });
    assert.deepEqual(await (await fetch(`${base}/version`)).json(), { version: 'test-version' });
    assert.deepEqual(await (await fetch(`${base}/`)).json(), { name: 'acme-poc', version: 'test-version' });
    assert.equal((await fetch(`${base}/missing`)).status, 404);
  } finally {
    child.kill('SIGTERM');
    await new Promise((resolve) => child.once('exit', resolve));
  }
});

test('SIGTERM drains and exits cleanly', async () => {
  const { child, base } = await start();
  assert.equal((await fetch(`${base}/readyz`)).status, 200);
  child.kill('SIGTERM');
  const [code] = await new Promise((resolve) => child.once('exit', (...args) => resolve(args)));
  assert.equal(code, 0);
});

test('browsers get a page with HVO\'s snippet only when HVO configured it', async () => {
  const { child, base } = await start();
  try {
    const html = await (await fetch(`${base}/`, { headers: { accept: 'text/html' } })).text();
    assert.match(html, /<title>ACME PoC<\/title>/);
    assert.doesNotMatch(html, /HVO_RUM/);
    assert.equal((await fetch(`${base}/api/ping`)).status, 200);
    assert.equal((await fetch(`${base}/api/fail`)).status, 502);
  } finally {
    child.kill('SIGTERM');
    await new Promise((resolve) => child.once('exit', resolve));
  }
});

test('the snippet escapes HVO config safely', async () => {
  const port = 19000 + Math.floor(Math.random() * 1000);
  const child = spawn(process.execPath, ['server.js'], {
    cwd: new URL('..', import.meta.url),
    env: { ...process.env, PORT: String(port), HVO_RUM_TOKEN: 'tok</script><script>alert(1)</script>',
      HVO_RUM_COLLECT_URL: 'https://api.nalyx.dev/api/tenant/v1/rum/collect', HVO_RUM_SCRIPT_URL: 'https://portal.nalyx.dev/hvo-rum.js' },
    stdio: 'ignore'
  });
  try {
    let html = '';
    for (let i = 0; i < 50 && !html; i++) {
      try { html = await (await fetch(`http://127.0.0.1:${port}/`, { headers: { accept: 'text/html' } })).text(); } catch { await wait(50); }
    }
    assert.match(html, /window\.HVO_RUM = /);
    assert.match(html, /src="https:\/\/portal\.nalyx\.dev\/hvo-rum\.js"/);
    assert.doesNotMatch(html, /<\/script><script>alert/);
  } finally {
    child.kill('SIGTERM');
    await new Promise((resolve) => child.once('exit', resolve));
  }
});

test('the page\'s own script is valid JavaScript', async () => {
  const { child, base } = await start();
  try {
    const html = await (await fetch(`${base}/`, { headers: { accept: 'text/html' } })).text();
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
    assert.ok(scripts.length > 0);
    const vm = await import('node:vm');
    for (const code of scripts) new vm.Script(code); // throws on a syntax error
  } finally {
    child.kill('SIGTERM');
    await new Promise((resolve) => child.once('exit', resolve));
  }
});

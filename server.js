import http from 'node:http';

const port = Number(process.env.PORT || 8080);
const version = process.env.APP_VERSION || 'dev';
let ready = true;

function json(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

const server = http.createServer((req, res) => {
  const path = (req.url || '/').split('?')[0];
  if (path === '/healthz') return json(res, 200, { status: 'ok' });
  if (path === '/readyz') return json(res, ready ? 200 : 503, { status: ready ? 'ready' : 'draining' });
  if (path === '/version') return json(res, 200, { version });
  if (path === '/') return json(res, 200, { name: 'acme-poc', version });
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

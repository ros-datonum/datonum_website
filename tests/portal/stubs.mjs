// Stub servers for the portal e2e (P35): stand-ins for the outside APIs, reached through the test-only `*_API_URL`
// variables (honoured only with TEST_HOOKS=1). scripts/e2e-api.mjs starts it. One HTTP server, a prefix per service:
//   /vies/check-vat-number   EU VIES REST API (this task). The answer depends on the number:
//                              ends in 000 -> valid: false; ends in 999 -> 503 (VIES unavailable); otherwise valid: true.
//   /stripe/..., /holded/... added by Tasks 6 and 7; until then they answer 404 like any other path.
import http from 'node:http';
import { pathToFileURL } from 'node:url';

async function readJson(req) {
  let body = '';
  for await (const chunk of req) body += chunk;
  try {
    return JSON.parse(body || '{}');
  } catch {
    return null;
  }
}

function send(res, status, data) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(data));
}

async function vies(req, res) {
  const b = await readJson(req);
  if (!b || typeof b.countryCode !== 'string' || typeof b.vatNumber !== 'string') return send(res, 400, { errorWrappers: [{ error: 'INVALID_INPUT' }] });
  if (b.vatNumber.endsWith('999')) return send(res, 503, { errorWrappers: [{ error: 'MS_UNAVAILABLE' }] });
  const valid = !b.vatNumber.endsWith('000');
  send(res, 200, {
    countryCode: b.countryCode,
    vatNumber: b.vatNumber,
    requestDate: new Date().toISOString(),
    valid,
    name: valid ? 'Example Company' : '---',
    address: valid ? 'Example Street 1' : '---',
  });
}

/** Starts the stubs on `port` (0 = any free port). Resolves to the base URL and a close function. */
export function startStubs({ port = 0, host = '127.0.0.1' } = {}) {
  const server = http.createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://stub').pathname;
    if (req.method === 'POST' && path === '/vies/check-vat-number') return void vies(req, res);
    send(res, 404, { error: 'not_found' });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      const addr = server.address();
      resolve({
        url: `http://${host}:${typeof addr === 'object' && addr ? addr.port : port}`,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const s = await startStubs({ port: Number(process.env.STUB_PORT) || 8789 });
  console.log(`stubs listening on ${s.url}`);
}

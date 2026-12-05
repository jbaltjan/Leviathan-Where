// Testet die Server-Aufrufe der App (web/js/api.js) gegen einen lokalen Testserver.
// Start: node tests/api.test.mjs
import assert from 'node:assert/strict';
import http from 'node:http';
import { call } from '../web/js/api.js';

let mode = 'ok';
const srv = http.createServer((req, res) => {
  if (mode === 'ok') { res.writeHead(200); res.end('{"ok":true,"version":4}'); return; }
  if (mode === 'html') { res.writeHead(200); res.end('<html>Anmelden</html>'); return; }
  if (mode === 'error') { res.writeHead(200); res.end('{"ok":false,"error":"unauthorized"}'); return; }
  if (mode === 'http500') { res.writeHead(500); res.end(); return; }
  res.writeHead(200);
  res.write('{"ok":tr');
  if (mode === 'cut') res.socket.destroy();      // Verbindung bricht mitten in der Antwort ab
  // mode === 'stall': Antwort bleibt hängen
});
await new Promise((r) => srv.listen(0, '127.0.0.1', r));
const opts = { apiUrl: `http://127.0.0.1:${srv.address().port}/`, key: 'x' };

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`✓ ${name}`);
}
async function code(m, timeout = 1000) {
  mode = m;
  try {
    await call('ping', {}, timeout, opts);
    return 'ok';
  } catch (e) {
    return e.code;
  }
}

await test('normale Antwort', async () => assert.equal(await code('ok'), 'ok'));
await test('Antwort bleibt mittendrin hängen -> Zeitüberschreitung statt ewigem Warten', async () => {
  const t0 = Date.now();
  assert.equal(await code('stall', 800), 'timeout');
  const ms = Date.now() - t0;
  assert.ok(ms >= 700 && ms < 3000, `${ms} ms`);
});
await test('Verbindung bricht mitten in der Antwort ab -> gilt als offline', async () => assert.equal(await code('cut'), 'network'));
await test('HTML statt JSON -> ungültige Antwort', async () => assert.equal(await code('html'), 'invalid_response'));
await test('Fehlermeldung des Backends wird weitergegeben', async () => assert.equal(await code('error'), 'unauthorized'));
await test('HTTP-Fehler', async () => assert.equal(await code('http500'), 'http_500'));

srv.closeAllConnections();
srv.close();
console.log(`\n${passed} API-Tests bestanden.`);

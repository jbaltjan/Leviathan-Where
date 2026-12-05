// End-to-End-Test: zwei Geräte, Offline-Anlage, Sync, Suche, Bearbeiten, Löschen, Offline-Karte.
// Start: node tests/e2e.test.mjs   (SCREENSHOTS=Ordner speichert Bildschirmfotos)
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { start, makePng } from '../tools/mock-server.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');
const srv = await start({ webPort: 18080, apiPort: 18081, tilePort: 18082 });
const invite = Buffer.from(JSON.stringify({ u: srv.apiUrl, k: srv.key })).toString('base64url');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lw-e2e-'));
const photoPath = path.join(tmp, 'versteck.png');
fs.writeFileSync(photoPath, makePng(800, [120, 90, 60], 600));
const shots = process.env.SCREENSHOTS;
if (shots) fs.mkdirSync(shots, { recursive: true });

const browser = await chromium.launch();
const users = [];
let passed = 0;

async function step(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`✓ ${name}`);
  } catch (e) {
    console.error(`✗ ${name}\n`, e);
    for (const u of users) if (u.errors.length) console.error(`Konsolenfehler ${u.name}:`, u.errors);
    await cleanup();
    process.exit(1);
  }
}

async function cleanup() {
  await browser.close();
  srv.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}

async function newUser(name, lat, lng) {
  const ctx = await browser.newContext({
    geolocation: { latitude: lat, longitude: lng, accuracy: 8 },
    permissions: ['geolocation'],
    viewport: { width: 390, height: 780 },
    deviceScaleFactor: 1
  });
  await ctx.addInitScript((tileUrl) => {
    if (!localStorage.getItem('lw-settings')) {
      localStorage.setItem('lw-settings', JSON.stringify({ tileUrl, tileAttribution: 'Test', tileMaxNativeZoom: 18, tileMaxDownloadZoom: 16 }));
    }
  }, srv.tileUrl);
  const page = await ctx.newPage();
  const u = { name, ctx, page, errors: [] };
  page.on('pageerror', (e) => u.errors.push(e.message));
  page.on('console', (m) => {
    if (m.type() === 'error' && !/Failed to load resource|net::ERR|Failed to fetch/.test(m.text())) u.errors.push(m.text());
  });
  page.on('dialog', (d) => d.accept());
  users.push(u);
  await page.goto(`${srv.webUrl}#join=${invite}`);
  await page.fill('#w-name', name);
  await page.click('.dialog [data-a="ok"]');
  await waitSynced(page);
  await page.evaluate(() => navigator.serviceWorker.ready);
  return u;
}

const pill = (page) => page.textContent('#sync-pill');
async function waitPill(page, re, timeout = 15000) {
  await page.waitForFunction((src) => new RegExp(src).test(document.querySelector('#sync-pill').textContent), re.source, { timeout });
}
async function waitSynced(page) {
  await waitPill(page, /^✓/);
}
async function offline(u) {
  srv.setDown(true);
  await u.ctx.setOffline(true);
}
async function online(u) {
  srv.setDown(false);
  await u.ctx.setOffline(false);
}
async function syncViaPill(page) {
  await page.click('#sync-pill');
  await page.waitForFunction(() => document.querySelector('#sync-pill').textContent !== 'Sync…');
  await waitSynced(page);
}
async function cardTitles(page) {
  await page.click('.tabbar button[data-view="list"]');
  return page.$$eval('.card h3', (els) => els.map((e) => e.textContent.replace('●', '').trim()));
}
async function closeAllOverlays(page) {
  while (await page.$('.overlay')) {
    await page.goBack();
    await page.waitForTimeout(50);
  }
}

let A, B;

await step('Gerät A tritt per Einladungslink bei', async () => {
  A = await newUser('Anna', 50.0, 8.0);
  const s = await A.page.evaluate(() => JSON.parse(localStorage.getItem('lw-settings')));
  assert.equal(s.name, 'Anna');
  assert.equal(s.apiUrl, srv.apiUrl);
  assert.equal(s.key, srv.key);
});

await step('A legt offline einen Pin mit Foto und Tags an', async () => {
  await offline(A);
  const p = A.page;
  await p.click('#fab-add');
  await p.fill('#f-title', 'Truhe am Bach');
  await p.fill('#f-desc', 'Unter der Wurzel,\nlinks vom großen Stein');
  await p.fill('#f-tag-input', 'Truhe, Wald');
  await p.setInputFiles('#f-gallery', photoPath);
  await p.waitForSelector('#f-photos img');
  await p.waitForFunction(() => document.querySelector('#f-pos').textContent.includes('50.000000'));
  if (shots) await p.screenshot({ path: path.join(shots, '1-editor.png') });
  await p.click('[data-a="save"]');
  await waitPill(p, /^Offline · 2 offen$/);
  assert.deepEqual(await cardTitles(p), ['Truhe am Bach']);
  const pin = await p.evaluate(() => new Promise((res) => {
    const r = indexedDB.open('leviathan-where');
    r.onsuccess = () => { const q = r.result.transaction('pins').objectStore('pins').getAll(); q.onsuccess = () => res(q.result); };
  }));
  assert.equal(pin.length, 1);
  assert.deepEqual(pin[0].tags, ['truhe', 'wald']);
  assert.equal(pin[0].dirty, true);
  assert.equal(pin[0].accuracy, 8);
});

await step('App startet offline neu (Service Worker) und behält den Pin', async () => {
  await A.page.reload();
  await A.page.waitForSelector('#sync-pill');
  await waitPill(A.page, /^Offline · 2 offen$/);
  assert.deepEqual(await cardTitles(A.page), ['Truhe am Bach']);
});

await step('Wieder online: automatischer Sync lädt Pin und Foto hoch', async () => {
  await online(A);
  await waitSynced(A.page);
  const rows = srv.rows();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].title, 'Truhe am Bach');
  assert.equal(rows[0].tags, 'truhe, wald');
  assert.equal(rows[0].createdBy, 'Anna');
  assert.equal(rows[0].lat, '50');
  const files = srv.driveFiles();
  assert.equal(files.length, 1);
  assert.ok(files[0].bytes > 1000, 'Foto zu klein');
  assert.equal(rows[0].photos, files[0].name.replace('.jpg', ''));
});

await step('Gerät B tritt bei und erhält Pin samt Foto', async () => {
  B = await newUser('Ben', 50.0009, 8.0012);
  assert.deepEqual(await cardTitles(B.page), ['Truhe am Bach']);
  await B.page.click('.card');
  await B.page.waitForSelector('.gallery img[data-full]', { timeout: 15000 });
  const nav = await B.page.textContent('#nav-dist');
  assert.match(nav, /^1\d\d m$/); // ca. 100–200 m entfernt
  if (shots) await B.page.screenshot({ path: path.join(shots, '2-detail.png') });
  await closeAllOverlays(B.page);
});

await step('Suche und Tag-Filter', async () => {
  const p = B.page;
  await p.click('.tabbar button[data-view="list"]');
  await p.fill('#search', 'wurzel stein');
  await p.waitForTimeout(400);
  assert.equal((await p.$$('.card')).length, 1);
  await p.fill('#search', 'gibtsnicht');
  await p.waitForTimeout(400);
  assert.equal((await p.$$('.card')).length, 0);
  assert.match(await p.textContent('#pin-list'), /Keine Treffer/);
  await p.fill('#search', '');
  await p.waitForTimeout(400);
  await p.click('#tag-filter [data-tag="wald"]');
  assert.equal((await p.$$('.card')).length, 1);
  await p.click('#tag-filter [data-tag="wald"]');
  if (shots) await p.screenshot({ path: path.join(shots, '3-liste.png') });
});

await step('B bearbeitet, A erhält die Änderung', async () => {
  const p = B.page;
  await p.click('.card');
  await p.click('[data-a="edit"]');
  await p.fill('#f-title', 'Truhe am Bach (leer)');
  await p.click('[data-a="save"]');
  await waitFor(() => srv.rows()[0].title === 'Truhe am Bach (leer)');
  await waitSynced(p);
  assert.equal(srv.rows()[0].updatedBy, 'Ben');
  await closeAllOverlays(p);
  await syncViaPill(A.page);
  assert.deepEqual(await cardTitles(A.page), ['Truhe am Bach (leer)']);
});

await step('Änderung direkt in der Tabelle kommt in der App an', async () => {
  srv.editCell(0, 'description', 'Von der Spielleitung geändert');
  await syncViaPill(A.page);
  await A.page.click('.card');
  await A.page.waitForSelector('.desc');
  assert.equal(await A.page.textContent('.desc'), 'Von der Spielleitung geändert');
  await closeAllOverlays(A.page);
});

await step('Konflikt: beide offline, spätere Änderung gewinnt', async () => {
  await offline(A);
  await B.ctx.setOffline(true);
  for (const [u, title] of [[B, 'Version Ben'], [A, 'Version Anna']]) {
    await u.page.click('.tabbar button[data-view="list"]');
    await u.page.click('.card');
    await u.page.click('[data-a="edit"]');
    await u.page.fill('#f-title', title);
    await u.page.click('[data-a="save"]');
    await waitPill(u.page, /Offline/);
    await closeAllOverlays(u.page);
    await page_wait(20);
  }
  await online(A);
  await B.ctx.setOffline(false);
  await waitFor(() => srv.rows()[0].title === 'Version Anna');
  await waitSynced(A.page);
  await syncViaPill(B.page);
  await syncViaPill(A.page);
  assert.equal(srv.rows()[0].title, 'Version Anna');
  assert.deepEqual(await cardTitles(A.page), ['Version Anna']);
  assert.deepEqual(await cardTitles(B.page), ['Version Anna']);
});

await step('Kartenausschnitt offline speichern und offline anzeigen', async () => {
  const p = A.page;
  await p.click('.tabbar button[data-view="map"]');
  await p.click('#btn-offline');
  await p.click('.dialog [data-a="start"]');
  await p.waitForFunction(() => /Fertig/.test(document.querySelector('#dl-status').textContent), null, { timeout: 30000 });
  const status = await p.textContent('#dl-status');
  assert.doesNotMatch(status, /fehlgeschlagen/);
  const cached = await p.evaluate(async () => (await (await caches.open('lw-tiles-v1')).keys()).length);
  assert.ok(cached > 0, 'keine Kacheln im Cache');
  await closeAllOverlays(p);
  await offline(A);
  await p.reload();
  await p.waitForSelector('.leaflet-tile-loaded', { timeout: 10000 });
  await page_wait(1000);
  // echte Kacheln sind 256 px breit, Fehlerkacheln (transparentes GIF) 1 px
  const tiles = await p.$$eval('img.leaflet-tile', (els) => els.map((e) => (e.complete ? e.naturalWidth : -1)));
  const real = tiles.filter((w) => w === 256).length;
  assert.ok(real > 0, `keine Kachel aus dem Cache geladen: ${JSON.stringify(tiles)}`);
  assert.equal(tiles.filter((w) => w !== 256).length, 0, `fehlende Kacheln im Ausschnitt: ${JSON.stringify(tiles)}`);
  if (shots) await p.screenshot({ path: path.join(shots, '4-karte-offline.png') });
  // Offline stärker hineinzoomen: untere Ebene zeigt Stufe 16 vergrößert, obere Ebene bleibt transparent
  const zoomBefore = await p.$$eval('.leaflet-layer', (ls) => ls.length);
  await p.click('.leaflet-control-zoom-in');
  await page_wait(600);
  await p.click('.leaflet-control-zoom-in');
  await page_wait(1200);
  const layers = await p.$$eval('.leaflet-layer', (ls) => ls.map((l) =>
    [...l.querySelectorAll('img.leaflet-tile')].map((e) => [e.src.split('/').slice(-3, -2)[0], e.complete ? e.naturalWidth : -1])));
  assert.equal(layers.length, 2, `erwartet 2 Kachelebenen, gefunden ${layers.length} (vorher ${zoomBefore})`);
  const base = layers[0].filter(([z]) => z === '16');
  assert.ok(base.length > 0 && base.every(([, w]) => w === 256), `untere Ebene unvollständig: ${JSON.stringify(layers[0])}`);
  if (shots) await p.screenshot({ path: path.join(shots, '5-karte-offline-zoom.png') });
  await online(A);
  await waitSynced(p);
});

await step('A löscht, B sieht den Pin nicht mehr', async () => {
  const p = A.page;
  await p.click('.tabbar button[data-view="list"]');
  await p.click('.card');
  await p.click('[data-a="delete"]');
  await p.click('.dialog [data-a="yes"]');
  await waitFor(() => srv.rows()[0].deleted === '1');
  await waitSynced(p);
  await syncViaPill(B.page);
  assert.deepEqual(await cardTitles(B.page), []);
  assert.match(await B.page.textContent('#pin-list'), /Noch keine Pins/);
});

await step('keine JavaScript-Fehler in der Konsole', async () => {
  for (const u of users) assert.deepEqual(u.errors, [], `${u.name}: ${u.errors.join('\n')}`);
});

async function waitFor(fn, timeout = 15000) {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > timeout) throw new Error(`Zeitüberschreitung: ${fn}`);
    await page_wait(100);
  }
}

function page_wait(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

await cleanup();
console.log(`\n${passed} E2E-Schritte bestanden.`);

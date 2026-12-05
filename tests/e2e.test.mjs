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

async function createPin(page, { title, tags = '' }) {
  await page.click('#fab-add');
  await page.fill('#f-title', title);
  if (tags) await page.fill('#f-tag-input', tags);
  await page.waitForFunction(() => /\d+\.\d{6}/.test(document.querySelector('#f-pos').textContent));
  await page.click('[data-a="save"]');
  await page.waitForSelector('#f-title', { state: 'detached' });
}
async function chooseEvent(page, label) {
  await page.click('#event-btn');
  await page.click(`.event-row:has-text("${label}")`);
  await page.waitForFunction((l) => document.querySelector('#event-name').textContent === l, label);
}
const rowByTitle = (t) => srv.rows().find((r) => r.title === t);

await step('Veranstaltung anlegen: neue Pins landen darin, Farbe nach erstem Label', async () => {
  const p = A.page;
  await p.click('.tabbar button[data-view="map"]');
  await p.click('#event-btn');
  await p.fill('#ev-new', 'Leviathan 2026');
  await p.click('.dialog [data-a="create"]');
  assert.equal(await p.textContent('#event-name'), 'Leviathan 2026');
  await createPin(p, { title: 'Kiste Nord', tags: 'Truhe, Wald' });
  await createPin(p, { title: 'Brief Süd', tags: 'Brief' });
  await createPin(p, { title: 'Ohne Label' });
  await waitFor(() => ['Kiste Nord', 'Brief Süd', 'Ohne Label'].every((t) => rowByTitle(t)?.events === 'Leviathan 2026'));
  const colors = await p.evaluate(async () => {
    const c = await import('./js/colors.js');
    const rgb = (hex) => `rgb(${[1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(', ')})`;
    const got = (t) => document.querySelector(`.leaflet-marker-icon[title="${t}"] .pin-dot`).style.background;
    return {
      kiste: [got('Kiste Nord'), rgb(c.tagColor('truhe'))],
      brief: [got('Brief Süd'), rgb(c.tagColor('brief'))],
      ohne: [got('Ohne Label'), rgb(c.NO_TAG_COLOR)]
    };
  });
  for (const [k, [got, want]] of Object.entries(colors)) assert.equal(got, want, `Farbe ${k}`);
  if (shots) await p.screenshot({ path: path.join(shots, '6-karte-farben.png') });
});

await step('Legende blendet Labels auf Karte und Liste aus', async () => {
  const p = A.page;
  const markers = () => p.$$eval('.leaflet-marker-icon', (m) => m.length);
  assert.equal(await markers(), 3);
  await p.click('#map-legend [data-legend="truhe"]');
  assert.equal(await markers(), 2);
  await p.click('#map-legend [data-legend=""]');
  assert.equal(await markers(), 1);
  assert.match(await p.textContent('#map-filter-note'), /1 von 3/);
  if (shots) await p.screenshot({ path: path.join(shots, '7-legende.png') });
  assert.equal((await cardTitles(p)).length, 1);
  assert.match(await p.textContent('#hidden-note'), /truhe/);
  await p.click('#hidden-note');
  assert.equal((await cardTitles(p)).length, 3);
  await p.click('.tabbar button[data-view="map"]');
  assert.equal(await markers(), 3);
});

await step('Mehrfachauswahl: Veranstaltung zuordnen, entfernen, löschen', async () => {
  const p = B.page;
  await syncViaPill(p);
  assert.equal((await cardTitles(p)).length, 3); // B sieht "Alle"
  await p.click('#btn-select');
  await p.click('#select-bar [data-sel="all"]');
  assert.equal(await p.textContent('#sel-count'), '3 ausgewählt');
  await p.click('[data-bulk="event-add"]');
  await p.fill('#choose-input', 'Leviathan 2027');
  await p.click('.dialog [data-a="ok"]');
  await waitFor(() => ['Kiste Nord', 'Brief Süd', 'Ohne Label'].every((t) => rowByTitle(t)?.events === 'Leviathan 2026, Leviathan 2027'));
  await p.click('#select-bar [data-sel="done"]');

  await chooseEvent(p, 'Leviathan 2027');
  assert.equal((await cardTitles(p)).length, 3);
  await p.click('#btn-select');
  await p.click('.card:has-text("Brief Süd")');
  if (shots) await p.screenshot({ path: path.join(shots, '8-auswahl.png') });
  await p.click('[data-bulk="event-remove"]');
  await p.click('.dialog [data-a="yes"]');
  await waitFor(() => rowByTitle('Brief Süd').events === 'Leviathan 2026');
  assert.deepEqual((await cardTitles(p)).sort(), ['Kiste Nord', 'Ohne Label']);

  await p.click('#select-bar [data-sel="all"]');
  await p.click('[data-bulk="delete"]');
  await p.click('.dialog [data-a="yes"]');
  await waitFor(() => rowByTitle('Kiste Nord').deleted === '1' && rowByTitle('Ohne Label').deleted === '1');
  assert.equal(rowByTitle('Brief Süd').deleted, '');
  await p.click('#select-bar [data-sel="done"]');
  assert.match(await p.textContent('#pin-list'), /Keine Pins in „Leviathan 2027“/);

  await syncViaPill(A.page);
  assert.deepEqual(await cardTitles(A.page), ['Brief Süd']);
});

await step('Editor: Label nach vorne holen ändert die Farbe, Schreibweise der Veranstaltung wird vereinheitlicht', async () => {
  const p = A.page;
  await createPin(p, { title: 'Reihenfolge', tags: 'wald, truhe' });
  await waitFor(() => rowByTitle('Reihenfolge')?.events === 'Leviathan 2026');
  await p.click('.card:has-text("Reihenfolge")');
  await p.click('[data-a="edit"]');
  await p.click('#f-tags [data-first-tag="truhe"]');
  await p.click('#f-events [data-remove-event="Leviathan 2026"]');
  await p.fill('#f-event-input', 'LEVIATHAN  2026');
  await p.click('[data-a="add-event"]');
  assert.equal(await p.textContent('#f-events .chip-main'), 'Leviathan 2026');
  if (shots) await p.screenshot({ path: path.join(shots, '9-editor-labels.png') });
  await p.click('[data-a="save"]');
  await waitFor(() => rowByTitle('Reihenfolge').tags === 'truhe, wald');
  assert.equal(rowByTitle('Reihenfolge').events, 'Leviathan 2026');
  await closeAllOverlays(p);
  await p.click('.tabbar button[data-view="map"]');
  const bg = await p.$eval('.leaflet-marker-icon[title="Reihenfolge"] .pin-dot', (e) => e.style.background);
  const want = await p.evaluate(async () => {
    const hex = (await import('./js/colors.js')).tagColor('truhe');
    return `rgb(${[1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(', ')})`;
  });
  assert.equal(bg, want);
  assert.deepEqual((await cardTitles(p)).sort(), ['Brief Süd', 'Reihenfolge']);
});

await step('Label-Farben sind fest: Änderung im Blatt „Labels“ kommt auf allen Geräten an und bleibt offline', async () => {
  const p = A.page;
  const sh = srv.gas.sheets.get('Labels');
  const rows = sh.getRange(2, 1, sh.getLastRow() - 1, 2).getValues().filter((r) => r[0]);
  const before = Object.fromEntries(rows);
  assert.ok(before.truhe && before.wald && before.brief, JSON.stringify(before));
  assert.equal(new Set(Object.values(before)).size, rows.length, 'doppelte Farben');
  const i = rows.findIndex((r) => r[0] === 'truhe');
  sh.getRange(2 + i, 2, 1, 1).setValues([['#123456']]);
  const dot = (pg) => pg.$eval('.leaflet-marker-icon[title="Reihenfolge"] .pin-dot', (e) => e.style.background);
  const colorOf = (pg, t) => pg.evaluate(async (tag) => (await import('./js/colors.js')).tagColor(tag), t);

  await syncViaPill(p);
  await p.click('.tabbar button[data-view="map"]');
  await p.waitForFunction(() => document.querySelector('.leaflet-marker-icon[title="Reihenfolge"] .pin-dot')?.style.background === 'rgb(18, 52, 86)');
  for (const t of ['wald', 'brief']) assert.equal(await colorOf(p, t), before[t], t);

  await syncViaPill(B.page);
  for (const t of ['wald', 'brief']) assert.equal(await colorOf(B.page, t), before[t], `B ${t}`);
  assert.equal(await colorOf(B.page, 'truhe'), '#123456');

  await offline(A);
  await p.reload();
  await p.waitForSelector('.leaflet-marker-icon[title="Reihenfolge"] .pin-dot');
  assert.equal(await dot(p), 'rgb(18, 52, 86)');
  await online(A);
  await syncViaPill(p);
});

await step('Speichern bei vollem Speicher: Hinweis, nichts halb gespeichert, Eingaben bleiben', async () => {
  const p = A.page;
  await p.click('.tabbar button[data-view="map"]');
  await p.click('#fab-add');
  await p.fill('#f-title', 'Speicher voll');
  await p.setInputFiles('#f-gallery', photoPath);
  await p.waitForSelector('#f-photos img');
  await p.waitForFunction(() => /\d+\.\d{6}/.test(document.querySelector('#f-pos').textContent));
  const count = () => p.evaluate(async () => {
    const db = await import('./js/db.js');
    return { pins: (await db.getAll('pins')).length, photos: (await db.getAll('photos')).length, thumbs: (await db.getAll('thumbs')).length };
  });
  const before = await count();
  // Pins-Speicher wirft wie ein volles Handy; Fotos stehen in derselben Transaktion davor
  await p.evaluate(() => {
    const orig = IDBObjectStore.prototype.put;
    window.__restorePut = () => { IDBObjectStore.prototype.put = orig; };
    IDBObjectStore.prototype.put = function (...a) {
      if (this.name === 'pins') throw new DOMException('voll', 'QuotaExceededError');
      return orig.apply(this, a);
    };
  });
  await p.click('[data-a="save"]');
  await p.waitForFunction(() => /Speichern fehlgeschlagen: Der Speicher des Handys ist voll/.test(document.querySelector('#toast').textContent));
  assert.equal(await p.inputValue('#f-title'), 'Speicher voll');
  assert.deepEqual(await count(), before, 'nichts halb gespeichert');
  await p.evaluate(() => window.__restorePut());
  await p.click('[data-a="save"]');
  await p.waitForSelector('#f-title', { state: 'detached' });
  const after = await count();
  assert.deepEqual(after, { pins: before.pins + 1, photos: before.photos + 1, thumbs: before.thumbs + 1 });
  await waitFor(() => !!rowByTitle('Speicher voll'));
});

await step('Veraltetes Backend: App synchronisiert nicht und zeigt Hinweis', async () => {
  srv.gas.context.API_VERSION = 1;
  const before = srv.rows().length;
  const C = await browser.newContext({ geolocation: { latitude: 50, longitude: 8, accuracy: 8 }, permissions: ['geolocation'] });
  const page = await C.newPage();
  await page.goto(`${srv.webUrl}#join=${invite}`);
  await page.fill('#w-name', 'Cleo');
  await page.click('.dialog [data-a="ok"]');
  await waitPill(page, /^Sync-Fehler$/);
  assert.match(await page.getAttribute('#sync-pill', 'title'), /veraltet/);
  await createPin(page, { title: 'Darf nicht hoch' });
  await page.waitForTimeout(1500);
  assert.equal(srv.rows().length, before);
  srv.gas.context.API_VERSION = 4;
  await syncViaPill(page);
  await waitFor(() => !!rowByTitle('Darf nicht hoch'));
  await C.close();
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

// Testet apps-script/Code.gs mit nachgebauten Google-Diensten.
// Start: node tests/backend.test.mjs
import assert from 'node:assert/strict';
import { loadAppsScript } from '../tools/mock-server.mjs';

const gas = loadAppsScript({ maxRows: 3 });
gas.context.setup();
const key = gas.props.get('GROUP_KEY');
assert.match(key, /^[0-9a-f]{32}$/);

const post = (body) => JSON.parse(gas.context.doPost({ postData: { contents: JSON.stringify(body) } }).getContent());
const pin = (id, extra = {}) => ({
  id, title: `Pin ${id}`, description: 'Beschreibung', tags: ['wald', 'truhe'], lat: 50.1234567, lng: 8.7654321,
  accuracy: 7.3, photos: [], createdBy: 'Anna', createdAt: 1000, updatedBy: 'Anna', updatedAt: 1000, deleted: false, ...extra
});

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`✓ ${name}`);
}

test('Foto-Ordner liegt neben der Tabelle (gemeinsamer Bereich)', () => {
  const folder = gas.globals.DriveApp.getFolderById(gas.props.get('FOLDER_ID'));
  assert.equal(folder.getName(), 'Leviathan Where – Fotos');
  assert.equal(folder.parent.getName(), 'Gemeinsame Ablage');
  assert.ok(gas.log.some((l) => l.startsWith('Foto-Ordner: Leviathan Where – Fotos – https://')));
});

test('falscher Schlüssel wird abgelehnt', () => {
  assert.deepEqual(post({ action: 'ping', key: 'falsch' }), { ok: false, error: 'unauthorized' });
  assert.equal(post({ action: 'ping', key }).ok, true);
  assert.equal(JSON.parse(gas.context.doPost({ postData: { contents: 'kein json' } }).getContent()).error, 'bad_request');
});

let cursor = 0;
test('neue Pins werden angelegt (inkl. Erweitern des Blatts über maxRows)', () => {
  const ids = ['aaaaaaaa-1', 'bbbbbbbb-2', 'cccccccc-3', 'dddddddd-4'];
  const res = post({ action: 'sync', key, since: 0, changes: ids.map((id) => pin(id)) });
  assert.equal(res.ok, true);
  assert.equal(res.pins.length, 4);
  const sheet = gas.sheets.get('Pins');
  assert.equal(sheet.getLastRow(), 5);
  assert.ok(sheet.getMaxRows() >= 5);
  const p = res.pins.find((x) => x.id === 'aaaaaaaa-1');
  assert.deepEqual(p.tags, ['wald', 'truhe']);
  assert.equal(p.lat, 50.1234567);
  assert.equal(p.lng, 8.7654321);
  assert.equal(p.accuracy, 7.3);
  assert.equal(p.deleted, false);
  cursor = res.serverNow;
});

test('Werte werden als Klartext gespeichert (keine Zahl-/Formel-Umwandlung)', () => {
  const res = post({ action: 'sync', key, since: cursor, changes: [pin('eeeeeeee-5', { title: '=SUMME(1;2)', description: '12.3', updatedAt: 2000 })] });
  const p = res.pins.find((x) => x.id === 'eeeeeeee-5');
  assert.equal(p.title, '=SUMME(1;2)');
  assert.equal(p.description, '12.3');
  const sheet = gas.sheets.get('Pins');
  assert.equal(typeof sheet.cell(6, 5), 'string'); // lat-Spalte als Text
});

test('since liefert nur neuere Änderungen', () => {
  const t0 = post({ action: 'sync', key, since: 0, changes: [] }).serverNow;
  const res = post({ action: 'sync', key, since: t0 + 1e9, changes: [] });
  assert.equal(res.pins.length, 0);
});

test('Konflikt: höherer updatedAt gewinnt', () => {
  let res = post({ action: 'sync', key, since: 0, changes: [pin('aaaaaaaa-1', { title: 'neu', updatedAt: 5000, updatedBy: 'Ben' })] });
  assert.equal(res.pins.find((x) => x.id === 'aaaaaaaa-1').title, 'neu');
  // ältere Änderung wird ignoriert, Antwort enthält den aktuellen Serverstand
  res = post({ action: 'sync', key, since: 9e15, changes: [pin('aaaaaaaa-1', { title: 'alt', updatedAt: 4000 })] });
  assert.equal(res.pins.length, 1);
  assert.equal(res.pins[0].title, 'neu');
  assert.equal(res.pins[0].updatedBy, 'Ben');
});

test('Löschen als Tombstone', () => {
  const res = post({ action: 'sync', key, since: 0, changes: [pin('bbbbbbbb-2', { deleted: true, updatedAt: 6000 })] });
  assert.equal(res.pins.find((x) => x.id === 'bbbbbbbb-2').deleted, true);
});

test('ungültige Pins werden verworfen', () => {
  const before = gas.sheets.get('Pins').getLastRow();
  post({ action: 'sync', key, since: 0, changes: [pin('x'), pin('ffffffff-6', { lat: 999 }), pin('gggggggg/7')] });
  assert.equal(gas.sheets.get('Pins').getLastRow(), before);
});

test('doppelte ID in einer Anfrage', () => {
  const before = gas.sheets.get('Pins').getLastRow();
  const res = post({ action: 'sync', key, since: 0, changes: [pin('hhhhhhhh-8', { updatedAt: 1 }), pin('hhhhhhhh-8', { title: 'zweite', updatedAt: 2 })] });
  assert.equal(gas.sheets.get('Pins').getLastRow(), before + 1);
  assert.equal(res.pins.find((x) => x.id === 'hhhhhhhh-8').title, 'zweite');
});

test('Foto hochladen und herunterladen (Bytes identisch)', () => {
  const bytes = Buffer.from(Array.from({ length: 3000 }, (_, i) => (i * 37) % 256));
  const data = bytes.toString('base64');
  assert.equal(post({ action: 'uploadPhoto', key, id: 'photo-0001', pinId: 'aaaaaaaa-1', mime: 'image/jpeg', data }).ok, true);
  assert.equal(post({ action: 'uploadPhoto', key, id: 'photo-0001', pinId: 'aaaaaaaa-1', mime: 'image/jpeg', data }).existed, true);
  const got = post({ action: 'getPhoto', key, id: 'photo-0001' });
  assert.equal(got.ok, true);
  assert.equal(got.data, data);
  assert.equal(post({ action: 'getPhoto', key, id: 'photo-9999' }).error, 'not_found');
  assert.equal(post({ action: 'uploadPhoto', key, id: '../boese', mime: 'image/jpeg', data }).error, 'bad_id');
  assert.equal(post({ action: 'uploadPhoto', key, id: 'photo-0002', mime: 'text/html', data }).error, 'bad_mime');
});

test('manuelle Bearbeitung in der Tabelle wird an Apps verteilt (onEdit)', () => {
  const t = post({ action: 'sync', key, since: 0, changes: [] }).serverNow;
  const sheet = gas.sheets.get('Pins');
  const head = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
  const range = sheet.getRange(3, head.indexOf('title') + 1, 1, 1); // Zeile 3 = bbbbbbbb-2
  range.setValues([['Von Hand geändert']]);
  gas.context.onEdit({ range });
  const res = post({ action: 'sync', key, since: t, changes: [] });
  const p = res.pins.find((x) => x.title === 'Von Hand geändert');
  assert.ok(p, 'geänderter Pin fehlt in der Antwort');
  assert.equal(p.updatedBy, 'Tabelle');
  assert.ok(p.updatedAt >= t);
});

test('eigene Zusatzspalten bleiben erhalten', () => {
  const sheet = gas.sheets.get('Pins');
  const extraCol = sheet.getLastColumn() + 1;
  if (extraCol > sheet.getMaxColumns()) sheet.insertColumnsAfter(sheet.getMaxColumns(), 1);
  sheet.getRange(1, extraCol, 1, 1).setValues([['Notiz SL']]);
  sheet.getRange(2, extraCol, 1, 1).setValues([['nur für Spielleitung']]);
  post({ action: 'sync', key, since: 0, changes: [pin('aaaaaaaa-1', { title: 'noch neuer', updatedAt: 99999 })] });
  assert.equal(sheet.cell(2, extraCol), 'nur für Spielleitung');
  assert.equal(post({ action: 'sync', key, since: 0, changes: [] }).pins.find((x) => x.id === 'aaaaaaaa-1').title, 'noch neuer');
});

test('Veranstaltungen werden gespeichert, alte Apps überschreiben sie nicht', () => {
  let res = post({ action: 'sync', key, since: 0, changes: [pin('iiiiiiii-9', { events: ['Leviathan 2026', 'Test, mit Komma'], updatedAt: 10 })] });
  assert.equal(res.version, 2);
  assert.deepEqual(res.pins.find((x) => x.id === 'iiiiiiii-9').events, ['Leviathan 2026', 'Test mit Komma']);
  // ältere App-Version schickt kein "events"-Feld -> Zuordnung bleibt erhalten
  const old = pin('iiiiiiii-9', { title: 'von alter App', updatedAt: 11 });
  delete old.events;
  res = post({ action: 'sync', key, since: 0, changes: [old] });
  const p = res.pins.find((x) => x.id === 'iiiiiiii-9');
  assert.equal(p.title, 'von alter App');
  assert.deepEqual(p.events, ['Leviathan 2026', 'Test mit Komma']);
  // leere Liste entfernt die Zuordnung bewusst
  res = post({ action: 'sync', key, since: 0, changes: [pin('iiiiiiii-9', { events: [], updatedAt: 12 })] });
  assert.deepEqual(res.pins.find((x) => x.id === 'iiiiiiii-9').events, []);
  assert.equal(post({ action: 'ping', key }).version, 2);
});

test('fehlende Spalte "events" wird in bestehender Tabelle ergänzt', () => {
  const g = loadAppsScript({ maxRows: 3 });
  g.context.setup();
  const sh = g.sheets.get('Pins');
  // Tabelle wie von Version 1 angelegt: ohne Spalte "events"
  const head = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0];
  const col = head.indexOf('events') + 1;
  sh.getRange(1, col, 1, 1).setValues([['']]);
  const k = g.props.get('GROUP_KEY');
  const r = JSON.parse(g.context.doPost({ postData: { contents: JSON.stringify({ action: 'sync', key: k, since: 0, changes: [pin('jjjjjjjj-10', { events: ['A'] })] }) } }).getContent());
  assert.deepEqual(r.pins[0].events, ['A']);
  const head2 = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0];
  assert.ok(head2.includes('events'));
});

console.log(`\n${passed} Backend-Tests bestanden.`);

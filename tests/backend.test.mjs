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
  assert.equal(res.version, 4);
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
  assert.equal(post({ action: 'ping', key }).version, 4);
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

/* ---------------- Label-Farben ---------------- */
const colorsMod = await import('../web/js/colors.js');

function freshGas() {
  const g = loadAppsScript({ maxRows: 3 });
  g.context.setup();
  const k = g.props.get('GROUP_KEY');
  const sync = (changes = []) => JSON.parse(g.context.doPost({ postData: { contents: JSON.stringify({ action: 'sync', key: k, since: 0, changes }) } }).getContent());
  const labelRows = () => {
    const sh = g.sheets.get('Labels');
    return sh.getRange(2, 1, Math.max(sh.getLastRow() - 1, 1), 3).getValues().filter((r) => r[0]);
  };
  return { g, sync, labelRows };
}

test('Palette in Code.gs und App identisch', () => {
  assert.deepEqual([...gas.context.PALETTE], colorsMod.PALETTE);
});

test('Umstieg: gespeicherte Farben = bisher in der App berechnete Farben (kein Springen)', () => {
  // Datenlage wie bei euch: "dinge" steht auf einem älteren Pin an erster Stelle
  const { sync } = freshGas();
  const pins = [
    pin('pppppppp-01', { tags: ['dinge'], createdAt: 100 }),
    pin('pppppppp-02', { tags: [], createdAt: 200 }),
    pin('pppppppp-03', { tags: ['home'], createdAt: 150 }),
    pin('pppppppp-04', { tags: ['home'], createdAt: 120 }),
    pin('pppppppp-05', { tags: ['fotostammtgarnichtvondadulügner', 'dinge'], createdAt: 300 })
  ];
  const res = sync(pins);
  colorsMod.setServerColors(null);
  colorsMod.assignTagColors(pins);
  for (const t of ['dinge', 'home', 'fotostammtgarnichtvondadulügner']) {
    assert.equal(res.labelColors[t], colorsMod.tagColor(t), t);
  }
  assert.equal(new Set(Object.values(res.labelColors)).size, 3);
});

test('Farben bleiben, wenn ein Label nach vorne rückt oder auf älteren Pins auftaucht', () => {
  const { sync } = freshGas();
  const a = sync([pin('qqqqqqqq-01', { tags: ['alpha'], createdAt: 500 }), pin('qqqqqqqq-02', { tags: ['beta', 'gamma'], createdAt: 600 })]).labelColors;
  // "gamma" wird erstes Label auf einem sehr alten Pin, neue Labels kommen dazu
  const b = sync([pin('qqqqqqqq-03', { tags: ['gamma', 'delta'], createdAt: 1 }), pin('qqqqqqqq-01', { tags: ['epsilon', 'alpha'], createdAt: 500, updatedAt: 5000 })]).labelColors;
  for (const t of ['alpha', 'beta', 'gamma']) assert.equal(b[t], a[t], t);
  assert.equal(new Set(Object.values(b)).size, 5);
});

test('Farbe wird erst frei, wenn das Label in keinem Pin mehr vorkommt', () => {
  const { sync, labelRows } = freshGas();
  sync([pin('rrrrrrrr-01', { tags: ['weg', 'bleibt'], createdAt: 1 }), pin('rrrrrrrr-02', { tags: ['weg'], createdAt: 2 })]);
  let res = sync([pin('rrrrrrrr-01', { tags: ['bleibt'], createdAt: 1, updatedAt: 5000 })]);
  assert.ok('weg' in res.labelColors, 'noch auf Pin 2');
  res = sync([pin('rrrrrrrr-02', { deleted: true, tags: ['weg'], createdAt: 2, updatedAt: 5000 })]);
  assert.ok(!('weg' in res.labelColors));
  assert.deepEqual(labelRows().map((r) => r[0]), ['bleibt']);
});

test('Farbe im Blatt "Labels" von Hand änderbar, ungültige Werte werden ersetzt', () => {
  const { g, sync } = freshGas();
  sync([pin('ssssssss-01', { tags: ['rot', 'blau'], createdAt: 1 })]);
  const sh = g.sheets.get('Labels');
  const rows = sh.getRange(2, 1, 2, 3).getValues();
  const iRot = rows.findIndex((r) => r[0] === 'rot'), iBlau = 1 - iRot;
  sh.getRange(2 + iRot, 2, 1, 1).setValues([['#123456']]);
  sh.getRange(2 + iBlau, 2, 1, 1).setValues([['"><script>']]);
  const res = sync();
  assert.equal(res.labelColors.rot, '#123456');
  assert.match(res.labelColors.blau, /^#[0-9a-f]{6}$/);
});

test('Labels wie "constructor" oder "__proto__" bekommen ganz normal eine Farbe', () => {
  const { sync } = freshGas();
  const res = sync([pin('tttttttt-01', { tags: ['constructor', '__proto__', 'toString'], createdAt: 1 })]);
  const lc = JSON.parse(JSON.stringify(res.labelColors));
  assert.deepEqual(Object.keys(lc).sort(), ['__proto__', 'constructor', 'toString']);
  for (const c of Object.values(lc)) assert.match(c, /^#[0-9a-f]{6}$/);
});

test('Zufallsdaten: Erstvergabe im Backend = bisherige Berechnung in der App (200 Durchläufe)', () => {
  let seed = 12345;
  const rnd = (n) => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return seed % n; };
  const names = ['home', 'dinge', 'fotostammtgarnichtvondadulügner', 'truhe', 'wald', 'brief', 'schlüssel', 'kiste', 'nord', 'süd', 'Ärger', '🗝️ geheim', 'a', 'b'];
  for (let run = 0; run < 200; run++) {
    const { sync } = freshGas();
    const pins = [];
    const count = 1 + rnd(12);
    for (let k = 0; k < count; k++) {
      const tags = [...new Set(Array.from({ length: rnd(4) }, () => names[rnd(names.length)]))];
      pins.push(pin(`uuuuuu${String(run).padStart(3, '0')}-${String(k).padStart(2, '0')}`, { tags, createdAt: 1 + rnd(50), deleted: rnd(8) === 0 }));
    }
    const res = sync(pins);
    colorsMod.setServerColors(null);
    colorsMod.assignTagColors(pins);
    const tagsInUse = new Set(pins.filter((p) => !p.deleted).flatMap((p) => p.tags));
    assert.deepEqual(Object.keys(res.labelColors).sort(), [...tagsInUse].sort(), `Lauf ${run}`);
    for (const t of tagsInUse) assert.equal(res.labelColors[t], colorsMod.tagColor(t), `Lauf ${run}: ${t}`);
  }
});

test('Sync-Cursor liegt 2 Minuten zurück: zeitgleiche Änderungen gehen nicht verloren', () => {
  const { g } = freshGas();
  const k = g.props.get('GROUP_KEY');
  const post2 = (body) => JSON.parse(g.context.doPost({ postData: { contents: JSON.stringify({ key: k, ...body }) } }).getContent());
  const r1 = post2({ action: 'sync', since: 0, changes: [pin('vvvvvvvv-01', { createdAt: 1 })] });
  const written = r1.pins[0].serverTime;
  assert.equal(written - r1.serverNow, g.context.SYNC_OVERLAP_MS);
  assert.equal(g.context.SYNC_OVERLAP_MS, 120000);
  // Fall "Bearbeitung in der Tabelle, während ein Sync lief": Zeitstempel kurz vor dem Sync-Zeitpunkt
  const sh = g.sheets.get('Pins');
  const head = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0];
  sh.getRange(2, head.indexOf('title') + 1, 1, 1).setValues([['von Hand']]);
  sh.getRange(2, head.indexOf('serverTime') + 1, 1, 1).setValues([[String(written - 5000)]]);
  const r2 = post2({ action: 'sync', since: r1.serverNow, changes: [] });
  assert.equal(r2.pins.length, 1);
  assert.equal(r2.pins[0].title, 'von Hand');
});

test('Fehler im Blatt "Labels" verhindert den Sync der Pins nicht', () => {
  const { g, sync } = freshGas();
  sync([pin('wwwwwwww-01', { tags: ['a'] })]);
  g.sheets.get('Labels').getRange = () => { throw new Error('kaputt'); };
  const res = sync([pin('wwwwwwww-02', { tags: ['b'] })]);
  assert.equal(res.ok, true);
  assert.ok(res.pins.some((p) => p.id === 'wwwwwwww-02'));
  assert.equal(res.labelColors, undefined);
  assert.ok(g.log.some((l) => /Label-Farben nicht aktualisiert/.test(l)), 'Fehler wird protokolliert');
});

test('eigene Spalten im Blatt "Labels" bleiben beim richtigen Label', () => {
  const { g, sync, labelRows } = freshGas();
  sync([pin('xxxxxxxx-01', { tags: ['eins', 'zwei', 'drei'], createdAt: 1 })]);
  const sh = g.sheets.get('Labels');
  const notes = { eins: 'Notiz 1', zwei: 'Notiz 2', drei: 'Notiz 3' };
  sh.getRange(2, 1, 3, 1).getValues().forEach(([l], i) => sh.getRange(2 + i, 4, 1, 1).setValues([[notes[l]]]));
  const before = Object.fromEntries(labelRows().map((r) => [r[0], r[1]]));
  sync([pin('xxxxxxxx-01', { tags: ['drei', 'vier'], createdAt: 1, updatedAt: 5000 })]);
  const rows = sh.getRange(2, 1, sh.getLastRow() - 1, 4).getValues().filter((r) => r[0]);
  assert.deepEqual(rows.map((r) => r[0]).sort(), ['drei', 'vier']);
  const drei = rows.find((r) => r[0] === 'drei');
  assert.equal(drei[3], 'Notiz 3');
  assert.equal(drei[1], before.drei);
  assert.equal(rows.find((r) => r[0] === 'vier')[3], '');
});

test('alle Labels entfernt (Blatt ohne freie Zeilen): Blatt bleibt gültig', () => {
  const { g, sync, labelRows } = freshGas(); // Blätter haben hier nur 3 Zeilen
  sync([pin('yyyyyyyy-01', { tags: ['p', 'q'], createdAt: 1 })]);
  assert.equal(g.sheets.get('Labels').getMaxRows(), 3);
  let res = sync([pin('yyyyyyyy-01', { tags: [], createdAt: 1, updatedAt: 5000 })]);
  assert.deepEqual(res.labelColors, {});
  assert.deepEqual(labelRows(), []);
  res = sync([pin('yyyyyyyy-01', { tags: ['r'], createdAt: 1, updatedAt: 6000 })]);
  assert.deepEqual(Object.keys(res.labelColors), ['r']);
  assert.equal(g.sheets.get('Labels').getRange(1, 1, 1, 1).getValues()[0][0], 'label');
});

console.log(`\n${passed} Backend-Tests bestanden.`);

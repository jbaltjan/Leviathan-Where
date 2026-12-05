// Testet die Farbvergabe der Labels (web/js/colors.js).
// Start: node tests/colors.test.mjs
import assert from 'node:assert/strict';
import { assignTagColors, tagColor, pinColor, NO_TAG_COLOR, setServerColors, PALETTE } from '../web/js/colors.js';

let n = 0;
const pin = (tags, createdAt, extra = {}) => ({ id: `p${n++}`, tags, createdAt, ...extra });
const colors = (tags) => tags.map(tagColor);
let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`✓ ${name}`);
}

test('Fall aus der Praxis: "fotostamm…" und "dinge" bekommen verschiedene Farben', () => {
  const pins = [
    pin(['home'], 1), pin(['home', 'dinge'], 2), pin(['fotostammtgarnichtvondadulügner'], 3)
  ];
  assignTagColors(pins);
  const c = colors(['home', 'fotostammtgarnichtvondadulügner', 'dinge']);
  assert.equal(new Set(c).size, 3, c.join(' '));
});

test('12 Labels -> 12 verschiedene Farben', () => {
  const tags = Array.from({ length: 12 }, (_, i) => `label${i}`);
  assignTagColors(tags.map((t, i) => pin([t], i)));
  assert.equal(new Set(colors(tags)).size, 12);
});

test('ab 13 Labels wiederholt sich eine Farbe, aber alle haben eine', () => {
  const tags = Array.from({ length: 13 }, (_, i) => `x${i}`);
  assignTagColors(tags.map((t, i) => pin([t], i)));
  assert.equal(new Set(colors(tags)).size, 12);
  assert.ok(colors(tags).every((c) => /^#[0-9a-f]{6}$/.test(c)));
});

test('neues Label ändert die Farben vorhandener Labels nicht', () => {
  const tags = ['truhe', 'brief', 'wald', 'falle', 'schlüssel'];
  const pins = tags.map((t, i) => pin([t], i));
  assignTagColors(pins);
  const before = colors(tags);
  assignTagColors([...pins, pin(['neu'], 100)]);
  assert.deepEqual(colors(tags), before);
  assert.ok(!before.includes(tagColor('neu')));
});

test('Vorschau: unbekanntes Label bekommt die Farbe, die es nach dem Speichern hat', () => {
  const pins = ['a', 'b', 'c'].map((t, i) => pin([t], i));
  assignTagColors(pins);
  const preview = tagColor('ganz neu');
  assignTagColors([...pins, pin(['ganz neu'], 10)]);
  assert.equal(tagColor('ganz neu'), preview);
});

test('gleiches Ergebnis unabhängig von der Reihenfolge der Pins (alle Geräte gleich)', () => {
  const pins = ['eins', 'zwei', 'drei', 'vier', 'fünf', 'sechs', 'sieben'].map((t, i) => pin([t, 'extra'], i * 10));
  assignTagColors(pins);
  const a = colors(['eins', 'zwei', 'drei', 'vier', 'fünf', 'sechs', 'sieben', 'extra']);
  assignTagColors([...pins].reverse());
  assert.deepEqual(colors(['eins', 'zwei', 'drei', 'vier', 'fünf', 'sechs', 'sieben', 'extra']), a);
});

test('Labels an erster Stelle haben Vorrang (Kartenfarben bleiben eindeutig)', () => {
  // 12 Labels nur an zweiter Stelle (älter) + 3 Labels an erster Stelle (jünger)
  const pins = Array.from({ length: 12 }, (_, i) => pin(['haupt0', `neben${i}`], i));
  pins.push(pin(['haupt1'], 50), pin(['haupt2'], 51));
  assignTagColors(pins);
  assert.equal(new Set(colors(['haupt0', 'haupt1', 'haupt2'])).size, 3);
});

test('gelöschte Pins zählen nicht, Pin ohne Label ist grau', () => {
  assignTagColors([pin(['weg'], 1, { deleted: true }), pin(['da'], 2)]);
  assert.equal(pinColor(pin([], 3)), NO_TAG_COLOR);
  assert.equal(pinColor(pin(['da'], 4)), tagColor('da'));
});

test('Farben vom Backend haben Vorrang, unabhängig von der Reihenfolge der Labels', () => {
  setServerColors({ dinge: '#4363d8', home: '#911EB4' });
  const pins = [pin(['dinge'], 1), pin(['home', 'dinge'], 2)];
  assignTagColors(pins);
  assert.equal(tagColor('dinge'), '#4363d8');
  assert.equal(tagColor('home'), '#911eb4');
  setServerColors(null);
});

test('offline neues Label: Vorschau-Farbe kollidiert nicht mit Backend-Farben', () => {
  // Wunschfarbe von "neu" belegen wir absichtlich im Backend
  assignTagColors([]);
  const wish = tagColor('neu');
  setServerColors({ alt: wish });
  assignTagColors([pin(['alt'], 1), pin(['neu'], 2)]);
  assert.equal(tagColor('alt'), wish);
  assert.notEqual(tagColor('neu'), wish);
  assert.ok(PALETTE.includes(tagColor('neu')));
  setServerColors(null);
});

test('ungültige Farbwerte vom Backend werden ignoriert (landen sonst in style-Attributen)', () => {
  setServerColors({ a: 'red', b: '#12345', c: '#123456"><img src=x>', d: 42, e: '#abcdef' });
  assignTagColors([pin(['a', 'b', 'c', 'd', 'e'], 1)]);
  for (const t of ['a', 'b', 'c', 'd']) assert.ok(PALETTE.includes(tagColor(t)), t);
  assert.equal(tagColor('e'), '#abcdef');
  setServerColors('kaputt');
  assignTagColors([pin(['a'], 1)]);
  assert.ok(PALETTE.includes(tagColor('a')));
  setServerColors(null);
});

console.log(`\n${passed} Farb-Tests bestanden.`);

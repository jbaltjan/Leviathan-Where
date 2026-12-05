// Pin-Farben: abgeleitet aus dem ersten Label, auf allen Geräten gleich.
// Muss mit PALETTE in apps-script/Code.gs übereinstimmen (Test prüft das).
export const PALETTE = [
  '#e6194b', '#3cb44b', '#4363d8', '#f58231', '#911eb4', '#42d4f4',
  '#f032e6', '#bfef45', '#fabed4', '#469990', '#9a6324', '#dcbeff'
];
export const NO_TAG_COLOR = '#8a9a96';

function hashIndex(tag) {
  let h = 2166136261; // FNV-1a
  for (const ch of String(tag)) {
    h ^= ch.codePointAt(0);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) % PALETTE.length;
}

// Farben kommen vom Backend (Blatt „Labels“) und bleiben dort fest, bis ein Label aus allen Pins
// verschwindet. Labels, die das Backend noch nicht kennt (offline neu angelegt), bekommen lokal eine
// Vorschau-Farbe nach derselben Regel wie im Backend: Wunschfarbe (Hash), sonst die nächste freie.
// Reihenfolge der Vorschau: zuerst Labels an erster Stelle, dann die übrigen; jeweils ältestes zuerst.
// Ohne Farben vom Backend (alte Backend-Version) wird alles so lokal berechnet.
const COLOR_RE = /^#[0-9a-fA-F]{6}$/;
let server = new Map();
let assigned = new Map();
let used = new Set();

function freeColor(tag) {
  const start = hashIndex(tag);
  for (let i = 0; i < PALETTE.length; i++) {
    const c = PALETTE[(start + i) % PALETTE.length];
    if (!used.has(c)) return c;
  }
  return PALETTE[start]; // mehr als 12 Labels: Wiederholung unvermeidbar
}

/** Farbtabelle vom Backend übernehmen. Nur gültige Hex-Farben (Werte landen in style-Attributen). */
export function setServerColors(map) {
  server = new Map();
  if (!map || typeof map !== 'object') return;
  for (const [t, c] of Object.entries(map)) {
    if (typeof c === 'string' && COLOR_RE.test(c)) server.set(t, c.toLowerCase());
  }
}

export function assignTagColors(pins) {
  const firstSeen = new Map();
  const primary = new Set();
  for (const p of pins) {
    if (p.deleted) continue;
    (p.tags || []).forEach((t, i) => {
      const c = p.createdAt || 0;
      if (!firstSeen.has(t) || c < firstSeen.get(t)) firstSeen.set(t, c);
      if (i === 0) primary.add(t);
    });
  }
  const byAge = (a, b) => firstSeen.get(a) - firstSeen.get(b) || (a < b ? -1 : a > b ? 1 : 0);
  const order = [
    ...[...primary].sort(byAge),
    ...[...firstSeen.keys()].filter((t) => !primary.has(t)).sort(byAge)
  ];
  assigned = new Map();
  used = new Set();
  for (const t of order) {
    if (!server.has(t)) continue;
    assigned.set(t, server.get(t));
    used.add(server.get(t));
  }
  for (const t of order) {
    if (assigned.has(t)) continue;
    const c = freeColor(t);
    assigned.set(t, c);
    used.add(c);
  }
}

/** Farbe eines Labels; ein noch unbekanntes Label bekommt die Farbe, die es beim Speichern erhielte. */
export function tagColor(tag) {
  return assigned.get(tag) || freeColor(tag);
}

export function firstTag(pin) {
  return (pin.tags || [])[0] || '';
}

export function pinColor(pin) {
  const t = firstTag(pin);
  return t ? tagColor(t) : NO_TAG_COLOR;
}

/** Schwarz oder Weiß als Textfarbe, je nach Helligkeit des Hintergrunds (WCAG-Luminanz). */
export function textOn(hex) {
  const c = hex.replace('#', '');
  const lin = (i) => {
    const v = parseInt(c.slice(i, i + 2), 16) / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  const L = 0.2126 * lin(0) + 0.7152 * lin(2) + 0.0722 * lin(4);
  return (L + 0.05) / 0.05 > 1.05 / (L + 0.05) ? '#000' : '#fff';
}

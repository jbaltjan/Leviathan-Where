// Pin-Farben: abgeleitet aus dem ersten Label, auf allen Geräten gleich (Hash -> Palette).
const PALETTE = [
  '#e6194b', '#3cb44b', '#4363d8', '#f58231', '#911eb4', '#42d4f4',
  '#f032e6', '#bfef45', '#fabed4', '#469990', '#9a6324', '#dcbeff'
];
export const NO_TAG_COLOR = '#8a9a96';

export function tagColor(tag) {
  let h = 2166136261; // FNV-1a
  for (const ch of String(tag)) {
    h ^= ch.codePointAt(0);
    h = Math.imul(h, 16777619);
  }
  return PALETTE[(h >>> 0) % PALETTE.length];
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

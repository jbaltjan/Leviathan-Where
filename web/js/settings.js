import { base64UrlEncode, base64UrlDecode } from './util.js';

const KEY = 'lw-settings';

export const TILE_PRESETS = {
  osm: {
    label: 'OpenStreetMap',
    url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
    maxNativeZoom: 19,
    // OSM-Nutzungsrichtlinie: Offline-Download ab Zoom 17 nur mit Erlaubnis.
    maxDownloadZoom: 16
  }
};

const DEFAULTS = {
  name: '',
  apiUrl: '',
  key: '',
  tilePreset: 'osm',
  tileUrl: TILE_PRESETS.osm.url,
  tileAttribution: TILE_PRESETS.osm.attribution,
  tileMaxNativeZoom: TILE_PRESETS.osm.maxNativeZoom,
  tileMaxDownloadZoom: TILE_PRESETS.osm.maxDownloadZoom,
  welcomed: false,
  activeEvent: '',      // '' = alle, NO_EVENT = ohne Veranstaltung, sonst Name
  knownEvents: [],      // lokal angelegte Veranstaltungen (auch ohne Pins)
  hiddenLabels: []      // ausgeblendete erste Labels ('' = ohne Label)
};

export const NO_EVENT = '__ohne_veranstaltung__';

let cache = null;
const listeners = new Set();

export function getSettings() {
  if (!cache) {
    try {
      cache = { ...DEFAULTS, ...JSON.parse(localStorage.getItem(KEY) || '{}') };
    } catch {
      cache = { ...DEFAULTS };
    }
  }
  return cache;
}

export function saveSettings(patch) {
  cache = { ...getSettings(), ...patch };
  localStorage.setItem(KEY, JSON.stringify(cache));
  for (const fn of listeners) fn(cache);
  return cache;
}

export function onSettings(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function isConfigured() {
  const s = getSettings();
  return !!(s.apiUrl && s.key);
}

export function makeInviteLink() {
  const s = getSettings();
  const payload = base64UrlEncode(JSON.stringify({ u: s.apiUrl, k: s.key }));
  const base = location.href.split('#')[0].split('?')[0];
  return `${base}#join=${payload}`;
}

/** Akzeptiert einen vollständigen Einladungslink oder nur den Teil nach "#join=". */
export function parseInvite(text) {
  const t = String(text || '').trim();
  const m = t.match(/join=([A-Za-z0-9_-]+)/);
  const code = m ? m[1] : t;
  try {
    const obj = JSON.parse(base64UrlDecode(code));
    if (typeof obj.u === 'string' && /^https:\/\/|^http:\/\/localhost|^http:\/\/127\.0\.0\.1/.test(obj.u) && typeof obj.k === 'string' && obj.k) {
      return { apiUrl: obj.u, key: obj.k };
    }
  } catch { /* ungültig */ }
  return null;
}

// Kachel-Mathematik und Offline-Download von Kartenkacheln in den Cache Storage.
// Der Service Worker liefert gecachte Kacheln aus demselben Cache aus.

export const TILE_CACHE = 'lw-tiles-v1';
export const MAX_TILES_PER_DOWNLOAD = 5000;
const MAX_LAT = 85.05112878;

export function lon2x(lon, z) {
  return Math.floor(((lon + 180) / 360) * 2 ** z);
}

export function lat2y(lat, z) {
  const l = Math.max(-MAX_LAT, Math.min(MAX_LAT, lat));
  const r = (l * Math.PI) / 180;
  return Math.floor(((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * 2 ** z);
}

/** bounds: { north, south, east, west } */
export function tilesForBounds(bounds, zMin, zMax) {
  const list = [];
  for (let z = zMin; z <= zMax; z++) {
    const n = 2 ** z;
    const x0 = Math.max(0, lon2x(bounds.west, z));
    const x1 = Math.min(n - 1, lon2x(bounds.east, z));
    const y0 = Math.max(0, lat2y(bounds.north, z));
    const y1 = Math.min(n - 1, lat2y(bounds.south, z));
    for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) list.push({ z, x, y });
  }
  return list;
}

export function countTiles(bounds, zMin, zMax) {
  let count = 0;
  for (let z = zMin; z <= zMax; z++) {
    const n = 2 ** z;
    const x0 = Math.max(0, lon2x(bounds.west, z));
    const x1 = Math.min(n - 1, lon2x(bounds.east, z));
    const y0 = Math.max(0, lat2y(bounds.north, z));
    const y1 = Math.min(n - 1, lat2y(bounds.south, z));
    count += (x1 - x0 + 1) * (y1 - y0 + 1);
  }
  return count;
}

/** Muss exakt die URL erzeugen, die Leaflet für dieselbe Kachel anfragt. */
export function tileUrl(template, { z, x, y }, subdomains = 'abc') {
  const s = subdomains[Math.abs(x + y) % subdomains.length];
  const r = window.devicePixelRatio > 1 ? '@2x' : '';
  return template
    .replace('{s}', s)
    .replace('{z}', z)
    .replace('{x}', x)
    .replace('{y}', y)
    .replace('{r}', r);
}

/**
 * Lädt Kacheln herunter. onProgress({ done, total, failed, bytes })
 * Bereits gecachte Kacheln werden übersprungen.
 */
export async function downloadTiles(tiles, template, onProgress, signal, concurrency = 4) {
  const cache = await caches.open(TILE_CACHE);
  const state = { done: 0, total: tiles.length, failed: 0, bytes: 0, skipped: 0 };
  let next = 0;

  async function worker() {
    while (next < tiles.length) {
      if (signal?.aborted) return;
      const t = tiles[next++];
      const url = tileUrl(template, t);
      try {
        if (await cache.match(url)) {
          state.skipped++;
        } else {
          const res = await fetch(url, { mode: 'cors', signal });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const blob = await res.clone().blob();
          state.bytes += blob.size;
          await cache.put(url, res);
        }
      } catch (e) {
        if (signal?.aborted) return;
        state.failed++;
      }
      state.done++;
      onProgress?.({ ...state });
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, tiles.length) }, worker));
  return state;
}

export async function tileCacheStats() {
  if (!('caches' in window)) return { count: 0 };
  const cache = await caches.open(TILE_CACHE);
  const keys = await cache.keys();
  return { count: keys.length };
}

export async function clearTileCache() {
  await caches.delete(TILE_CACHE);
}

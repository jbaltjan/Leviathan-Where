// Offline-first-Sync: lokale Änderungen werden als "dirty" markiert und beim nächsten
// erfolgreichen Kontakt zum Server übertragen. Konfliktregel: höherer updatedAt gewinnt.

import * as db from './db.js';
import { call, ApiError, errorMessage } from './api.js';
import { isConfigured } from './settings.js';
import { blobToBase64, base64ToBytes } from './util.js';
import { makeThumb, dropCachedUrl } from './photos.js';
import { setServerColors } from './colors.js';

const LOCAL_FIELDS = ['dirty'];
const REQUIRED_API = 2; // Backend muss das Feld "events" kennen
const listeners = new Set();
let running = null;

export const status = {
  syncing: false,
  lastSuccess: 0,
  lastAttempt: 0,
  error: null,        // Text
  offline: false,     // letzter Versuch scheiterte am Netz
  pending: 0          // ungesyncte Pins + Fotos
};

export function onStatus(fn) {
  listeners.add(fn);
  fn(status);
  return () => listeners.delete(fn);
}

const dataListeners = new Set();
export function onDataChanged(fn) {
  dataListeners.add(fn);
  return () => dataListeners.delete(fn);
}
export function notifyDataChanged() {
  for (const fn of dataListeners) fn();
}

function emit() {
  for (const fn of listeners) fn(status);
}

export async function refreshPending() {
  const pins = await db.getAll('pins');
  const dirtyPins = pins.filter((p) => p.dirty).length;
  const pendingPhotos = await db.countByIndex('photos', 'state', 'pending');
  status.pending = dirtyPins + pendingPhotos;
  status.lastSuccess = await db.getMeta('lastSuccess', 0);
  emit();
  return status.pending;
}

function toServer(pin) {
  const out = { ...pin };
  for (const f of LOCAL_FIELDS) delete out[f];
  return out;
}

export async function deletePhoto(id) {
  await db.del('photos', id);
  await db.del('thumbs', id);
  dropCachedUrl(`t:${id}`);
  dropCachedUrl(`f:${id}`);
}

/** Fotos eines Pins an dessen (neue) Fotoliste anpassen. */
async function reconcilePhotos(pin) {
  const local = await db.getAllByIndex('photos', 'pinId', pin.id);
  const wanted = pin.deleted ? [] : pin.photos || [];
  for (const ph of local) {
    if (!wanted.includes(ph.id)) await deletePhoto(ph.id);
  }
  for (const id of wanted) {
    if (!local.some((ph) => ph.id === id)) {
      const existing = await db.get('photos', id);
      if (!existing) await db.put('photos', { id, pinId: pin.id, state: 'missing' });
    }
  }
}

async function uploadPendingPhotos() {
  const pending = await db.getAllByIndex('photos', 'state', 'pending');
  for (const ph of pending) {
    const data = await blobToBase64(new Blob([ph.data], { type: ph.type }));
    try {
      await call('uploadPhoto', { id: ph.id, pinId: ph.pinId, mime: ph.type, data }, 90000);
    } catch (e) {
      if (e instanceof ApiError && e.isNetwork) throw e;
      console.warn('Foto-Upload fehlgeschlagen', ph.id, e);
      continue; // bleibt "pending", nächster Versuch beim nächsten Sync
    }
    const cur = await db.get('photos', ph.id);
    if (cur) {
      cur.state = 'synced';
      await db.put('photos', cur);
    }
  }
}

async function downloadMissingPhotos() {
  const missing = await db.getAllByIndex('photos', 'state', 'missing');
  let changed = false;
  let idx = 0;
  async function worker() {
    while (idx < missing.length) {
      const ph = missing[idx++];
      try {
        const res = await call('getPhoto', { id: ph.id }, 90000);
        const data = base64ToBytes(res.data).buffer;
        const thumb = await makeThumb(data, res.mime || 'image/jpeg');
        const cur = await db.get('photos', ph.id);
        if (cur && cur.state === 'missing') {
          await db.put('thumbs', { id: ph.id, thumb });
          await db.put('photos', { ...cur, state: 'synced', data, type: res.mime || 'image/jpeg' });
          changed = true;
        }
      } catch (e) {
        // not_found: Foto ist (noch) nicht hochgeladen -> beim nächsten Sync erneut versuchen.
        if (e instanceof ApiError && e.isNetwork) throw e;
      }
    }
  }
  await Promise.all([worker(), worker(), worker()]);
  return changed;
}

async function ensureBackendVersion() {
  if ((await db.getMeta('apiVersion', 0)) >= REQUIRED_API) return;
  const res = await call('ping', {}, 20000);
  if ((res.version || 0) < REQUIRED_API) throw new ApiError('outdated_backend');
  await db.setMeta('apiVersion', res.version);
}

async function doSync() {
  // 0. Mit einem veralteten Backend nicht synchronisieren (es würde Felder verwerfen).
  await ensureBackendVersion();

  // 1. Fotos zuerst hochladen, damit andere sie direkt laden können.
  await uploadPendingPhotos();

  // 2. Pins austauschen.
  const all = await db.getAll('pins');
  const dirty = all.filter((p) => p.dirty);
  const since = await db.getMeta('lastSync', 0);
  const res = await call('sync', { since, changes: dirty.map(toServer) }, 60000);
  if ((res.version || 0) < REQUIRED_API) await db.setMeta('apiVersion', 0);

  for (const d of dirty) {
    const cur = await db.get('pins', d.id);
    if (cur && cur.updatedAt === d.updatedAt) {
      cur.dirty = false;
      await db.put('pins', cur);
    }
  }

  let changed = false;
  for (const remote of res.pins) {
    const { serverTime, ...pin } = remote;
    const cur = await db.get('pins', pin.id);
    // Lokal ungesyncte, neuere Änderung behalten; sonst gilt der Serverstand.
    if (cur && cur.dirty && cur.updatedAt > pin.updatedAt) continue;
    if (cur && !cur.dirty && cur.updatedAt === pin.updatedAt && sameJson(toServer(cur), pin)) continue;
    await db.put('pins', { ...pin, dirty: false });
    await reconcilePhotos(pin);
    changed = true;
  }
  // Feste Label-Farben (ab Backend v3). Fehlt das Feld, bleiben die zuletzt bekannten.
  if (res.labelColors && typeof res.labelColors === 'object') {
    const prev = await db.getMeta('labelColors', null);
    if (JSON.stringify(prev) !== JSON.stringify(res.labelColors)) {
      await db.setMeta('labelColors', res.labelColors);
      setServerColors(res.labelColors);
      changed = true;
    }
  }
  await db.setMeta('lastSync', res.serverNow);
  if (changed) notifyDataChanged();

  // 3. Fehlende Fotos anderer laden.
  if (await downloadMissingPhotos()) notifyDataChanged();
}

function sameJson(a, b) {
  const norm = (p) => JSON.stringify({
    title: p.title, description: p.description, tags: p.tags, events: p.events || [], lat: p.lat, lng: p.lng,
    accuracy: p.accuracy ?? null, photos: p.photos, deleted: !!p.deleted, updatedBy: p.updatedBy
  });
  return norm(a) === norm(b);
}

export function syncNow() {
  if (!isConfigured()) {
    status.error = null;
    emit();
    return Promise.resolve(false);
  }
  if (running) return running;
  running = (async () => {
    status.syncing = true;
    status.lastAttempt = Date.now();
    emit();
    try {
      await doSync();
      status.error = null;
      status.offline = false;
      status.lastSuccess = Date.now();
      await db.setMeta('lastSuccess', status.lastSuccess);
      return true;
    } catch (e) {
      status.offline = e instanceof ApiError && e.isNetwork;
      status.error = status.offline ? null : errorMessage(e);
      return false;
    } finally {
      status.syncing = false;
      running = null;
      await refreshPending();
    }
  })();
  return running;
}

/** Vollständig neu vom Server laden (lokale ungesyncte Änderungen bleiben erhalten). */
export async function resetSyncCursor({ newGroup = false } = {}) {
  await db.setMeta('lastSync', 0);
  await db.setMeta('apiVersion', 0);
  if (newGroup) {
    await db.setMeta('labelColors', null);
    setServerColors(null);
  }
}

/** Beim Start die zuletzt vom Backend erhaltenen Label-Farben laden. */
export async function loadServerColors() {
  setServerColors(await db.getMeta('labelColors', null));
}

let timer = null;
export function startAutoSync() {
  const tick = () => {
    if (document.visibilityState !== 'visible') return;
    const stale = Date.now() - status.lastSuccess > 3 * 60 * 1000;
    if (status.pending > 0 || stale) syncNow();
  };
  window.addEventListener('online', () => syncNow());
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') syncNow();
  });
  clearInterval(timer);
  timer = setInterval(tick, 60 * 1000);
}

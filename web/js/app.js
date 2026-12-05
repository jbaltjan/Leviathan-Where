import * as db from './db.js';
import * as geo from './geo.js';
import { call, errorMessage } from './api.js';
import { MainMap, PickerMap } from './map.js';
import { processImageFile, cachedUrl, dropCachedUrl } from './photos.js';
import {
  getSettings, saveSettings, isConfigured, makeInviteLink, parseInvite, TILE_PRESETS
} from './settings.js';
import {
  syncNow, startAutoSync, onStatus, status as syncStatus, refreshPending, onDataChanged,
  notifyDataChanged, resetSyncCursor, deletePhoto
} from './sync.js';
import {
  countTiles, tilesForBounds, downloadTiles, tileCacheStats, clearTileCache, MAX_TILES_PER_DOWNLOAD
} from './tiles.js';
import {
  uuid, esc, normalizeTag, normalizeTags, formatDateTime, formatTime, formatDistance, formatBytes,
  formatCoord, debounce
} from './util.js';
import { BUILD } from './version.js';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const state = {
  pins: [],                 // nicht gelöschte Pins
  view: 'map',
  filter: { q: '', tags: new Set(), sort: 'distance' }
};

let mainMap = null;

/* ================================================================== */
/* Hilfen: Toast, Overlays                                            */
/* ================================================================== */

let toastTimer;
function toast(msg, ms = 2800) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), ms);
}

const overlays = [];
function openOverlay(html, { onClose, className = '' } = {}) {
  const el = document.createElement('div');
  el.className = `overlay ${className}`;
  el.innerHTML = html;
  $('#overlay-root').append(el);
  overlays.push({ el, onClose });
  history.pushState({ overlay: overlays.length }, '');
  return el;
}
function closeOverlay() {
  if (overlays.length) history.back();
}
window.addEventListener('popstate', () => {
  const top = overlays.pop();
  if (top) {
    top.el.remove();
    top.onClose?.();
  }
});

function confirmDialog(text, okLabel = 'OK', danger = false) {
  return new Promise((resolve) => {
    let result = false;
    const el = openOverlay(`
      <div class="dialog">
        <p>${esc(text)}</p>
        <div class="row end">
          <button class="btn" data-a="no">Abbrechen</button>
          <button class="btn ${danger ? 'danger' : 'primary'}" data-a="yes">${esc(okLabel)}</button>
        </div>
      </div>`, { className: 'center', onClose: () => resolve(result) });
    el.addEventListener('click', (e) => {
      const a = e.target.closest('[data-a]')?.dataset.a;
      if (a) { result = a === 'yes'; closeOverlay(); }
    });
  });
}

/* ================================================================== */
/* Daten                                                              */
/* ================================================================== */

async function loadPins() {
  const all = await db.getAll('pins');
  state.pins = all.filter((p) => !p.deleted);
  renderAll();
}

function pinMatches(p) {
  const { q, tags } = state.filter;
  for (const t of tags) if (!(p.tags || []).includes(t)) return false;
  if (!q) return true;
  const hay = [p.title, p.description, (p.tags || []).join(' '), p.createdBy, p.updatedBy]
    .join(' ').toLowerCase();
  return q.toLowerCase().split(/\s+/).filter(Boolean).every((w) => hay.includes(w));
}

function filteredPins() {
  const list = state.pins.filter(pinMatches);
  const fix = geo.lastFix();
  if (state.filter.sort === 'distance' && fix) {
    const d = (p) => geo.distance(fix.lat, fix.lng, p.lat, p.lng);
    list.sort((a, b) => d(a) - d(b));
  } else if (state.filter.sort === 'title') {
    list.sort((a, b) => (a.title || '').localeCompare(b.title || '', 'de'));
  } else {
    list.sort((a, b) => b.updatedAt - a.updatedAt);
  }
  return list;
}

function allTags() {
  const count = new Map();
  for (const p of state.pins) for (const t of p.tags || []) count.set(t, (count.get(t) || 0) + 1);
  return [...count.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'de')).map((e) => e[0]);
}

async function thumbUrl(photoId) {
  if (!photoId) return null;
  const t = await db.get('thumbs', photoId);
  return t ? cachedUrl(`t:${photoId}`, t.thumb) : null;
}

function filterActive() {
  return !!state.filter.q || state.filter.tags.size > 0;
}

/* ================================================================== */
/* Rendering: Karte & Liste                                           */
/* ================================================================== */

function renderAll() {
  renderMap();
  renderList();
  renderTagFilter();
}

function renderMap() {
  if (!mainMap) return;
  const list = state.pins.filter(pinMatches);
  mainMap.setPins(list);
  const note = $('#map-filter-note');
  if (filterActive()) {
    note.textContent = `Filter aktiv: ${list.length} von ${state.pins.length} Pins`;
    note.classList.remove('hidden');
  } else {
    note.classList.add('hidden');
  }
}

let listRenderSeq = 0;
async function renderList() {
  const seq = ++listRenderSeq;
  const list = filteredPins();
  const fix = geo.lastFix();
  const el = $('#pin-list');
  if (!state.pins.length) {
    el.innerHTML = `<p class="empty">Noch keine Pins. Tippe auf <b>+</b>, um ein Versteck zu markieren.</p>`;
    return;
  }
  if (!list.length) {
    el.innerHTML = `<p class="empty">Keine Treffer.</p>`;
    return;
  }
  const items = await Promise.all(list.map(async (p) => {
    const url = await thumbUrl((p.photos || [])[0]);
    const dist = fix ? formatDistance(geo.distance(fix.lat, fix.lng, p.lat, p.lng)) : '';
    return `
      <article class="card" data-id="${esc(p.id)}">
        ${url ? `<img class="thumb" src="${url}" alt="">` : `<div class="thumb placeholder">📍</div>`}
        <div class="card-body">
          <h3>${esc(p.title || 'Ohne Titel')}${p.dirty ? ' <span class="badge" title="Noch nicht synchronisiert">●</span>' : ''}</h3>
          <p class="meta">${[dist, esc(p.createdBy || ''), formatDateTime(p.updatedAt)].filter(Boolean).join(' · ')}</p>
          ${(p.tags || []).length ? `<div class="chips small">${p.tags.map((t) => `<span class="chip">${esc(t)}</span>`).join('')}</div>` : ''}
        </div>
      </article>`;
  }));
  if (seq !== listRenderSeq) return; // veraltetes Rendering verwerfen
  el.innerHTML = `<p class="count">${list.length} ${list.length === 1 ? 'Pin' : 'Pins'}</p>${items.join('')}`;
}

function renderTagFilter() {
  const tags = allTags();
  for (const t of [...state.filter.tags]) if (!tags.includes(t)) state.filter.tags.delete(t);
  $('#tag-filter').innerHTML = tags.map((t) =>
    `<button class="chip ${state.filter.tags.has(t) ? 'on' : ''}" data-tag="${esc(t)}">${esc(t)}</button>`).join('');
}

/* ================================================================== */
/* Ansichten wechseln                                                 */
/* ================================================================== */

function showView(name) {
  state.view = name;
  $$('.view').forEach((v) => v.classList.toggle('active', v.id === `view-${name}`));
  $$('.tabbar button').forEach((b) => b.classList.toggle('active', b.dataset.view === name));
  $('#fab-add').classList.toggle('hidden', name === 'settings');
  if (name === 'map') setTimeout(() => mainMap?.invalidate(), 0);
  if (name === 'list') renderList();
  if (name === 'settings') renderSettings();
}

/* ================================================================== */
/* Pin-Detail                                                         */
/* ================================================================== */

function openDetail(id) {
  let unsubs = [];
  const el = openOverlay('<div class="sheet"></div>', {
    className: 'full',
    onClose: () => {
      unsubs.forEach((u) => u());
      $$('img[data-full]', el).forEach((img) => dropCachedUrl(`f:${img.dataset.full}`));
    }
  });
  const sheet = $('.sheet', el);

  async function render() {
    const p = await db.get('pins', id);
    if (!p || p.deleted) {
      sheet.innerHTML = `<header class="sheet-head"><button class="icon-btn" data-a="close">←</button><h2>Pin gelöscht</h2></header>`;
      return;
    }
    const photos = await Promise.all((p.photos || []).map(async (pid) => {
      const ph = await db.get('photos', pid);
      if (ph && ph.data) return `<img data-full="${esc(pid)}" src="${cachedUrl(`f:${pid}`, ph.data, ph.type)}" alt="Foto">`;
      return `<div class="photo-missing">Foto wird geladen, sobald Netz da ist</div>`;
    }));
    sheet.innerHTML = `
      <header class="sheet-head">
        <button class="icon-btn" data-a="close" aria-label="Zurück">←</button>
        <h2>${esc(p.title || 'Ohne Titel')}</h2>
        <button class="btn small" data-a="edit">Bearbeiten</button>
      </header>
      <div class="sheet-body">
        ${photos.length ? `<div class="gallery">${photos.join('')}</div>` : ''}
        ${p.description ? `<p class="desc">${esc(p.description)}</p>` : ''}
        ${(p.tags || []).length ? `<div class="chips">${p.tags.map((t) => `<span class="chip">${esc(t)}</span>`).join('')}</div>` : ''}
        <div class="nav-box">
          <div class="arrow-wrap"><div class="arrow" id="nav-arrow">➤</div></div>
          <div>
            <div class="nav-dist" id="nav-dist">Warte auf GPS…</div>
            <div class="nav-sub" id="nav-sub"></div>
            <button class="btn small" data-a="compass" id="btn-compass">Kompass aktivieren</button>
          </div>
        </div>
        <dl class="facts">
          <dt>Koordinaten</dt><dd><button class="link" data-a="copy">${formatCoord(p.lat)}, ${formatCoord(p.lng)}</button></dd>
          <dt>GPS-Genauigkeit</dt><dd>${p.accuracy ? `± ${Math.round(p.accuracy)} m` : 'unbekannt / manuell gesetzt'}</dd>
          <dt>Erstellt</dt><dd>${esc(p.createdBy || '–')}, ${formatDateTime(p.createdAt)}</dd>
          <dt>Geändert</dt><dd>${esc(p.updatedBy || '–')}, ${formatDateTime(p.updatedAt)}</dd>
          <dt>Status</dt><dd>${p.dirty ? 'Noch nicht synchronisiert' : 'Synchronisiert'}</dd>
        </dl>
        <div class="actions">
          <button class="btn" data-a="map">Auf Karte zeigen</button>
          <a class="btn" target="_blank" rel="noopener" href="https://www.google.com/maps/search/?api=1&query=${p.lat},${p.lng}">In Karten-App öffnen</a>
          <button class="btn danger" data-a="delete">Löschen</button>
        </div>
      </div>`;
    updateNav(p);
  }

  let current = null;
  function updateNav(p) {
    if (p) current = p;
    if (!current) return;
    const fix = geo.lastFix();
    const dist = $('#nav-dist', sheet), sub = $('#nav-sub', sheet), arrow = $('#nav-arrow', sheet);
    if (!dist) return;
    if (!fix) {
      const err = geo.lastGeoError();
      dist.textContent = err ? 'Kein GPS verfügbar' : 'Warte auf GPS…';
      return;
    }
    const d = geo.distance(fix.lat, fix.lng, current.lat, current.lng);
    const b = geo.bearing(fix.lat, fix.lng, current.lat, current.lng);
    dist.textContent = formatDistance(d);
    sub.textContent = `Richtung ${Math.round(b)}° (${geo.cardinal(b)}) · dein GPS ± ${Math.round(fix.accuracy)} m`;
    const h = geo.currentHeading();
    // Pfeil zeigt nach rechts (➤) -> -90° als Basis. Ohne Kompass: relativ zu Norden = oben.
    arrow.style.transform = `rotate(${b - (h ?? 0) - 90}deg)`;
    arrow.classList.toggle('no-compass', h === null);
  }

  unsubs.push(geo.onPosition(() => updateNav()));
  unsubs.push(geo.onHeading(() => updateNav()));
  unsubs.push(onDataChanged(() => render()));

  sheet.addEventListener('click', async (e) => {
    const img = e.target.closest('img[data-full]');
    if (img) return openPhotoViewer(img.src);
    const a = e.target.closest('[data-a]')?.dataset.a;
    if (!a) return;
    const p = await db.get('pins', id);
    if (a === 'close') closeOverlay();
    if (a === 'edit') openEditor(p);
    if (a === 'map') {
      closeOverlay();
      showView('map');
      setTimeout(() => mainMap.focus(p.lat, p.lng), 50);
    }
    if (a === 'copy') {
      const text = `${formatCoord(p.lat)}, ${formatCoord(p.lng)}`;
      try { await navigator.clipboard.writeText(text); toast('Koordinaten kopiert'); } catch { toast(text, 6000); }
    }
    if (a === 'compass') {
      try {
        const ok = await geo.startCompass();
        toast(ok ? 'Kompass aktiv – Handy flach halten' : 'Kompass nicht verfügbar');
        if (ok) $('#btn-compass', sheet)?.remove();
      } catch { toast('Kompass nicht verfügbar'); }
    }
    if (a === 'delete') {
      if (await confirmDialog(`„${p.title || 'Ohne Titel'}“ für alle löschen?`, 'Löschen', true)) {
        await deletePin(p);
        closeOverlay();
        toast('Pin gelöscht');
      }
    }
  });

  render();
}

function openPhotoViewer(src) {
  const el = openOverlay(`<div class="viewer"><img src="${src}" alt="Foto"></div>`, { className: 'full dark' });
  el.addEventListener('click', () => closeOverlay());
}

async function deletePin(p) {
  const updated = {
    ...p,
    deleted: true,
    updatedAt: Math.max(Date.now(), (p.updatedAt || 0) + 1),
    updatedBy: getSettings().name || '',
    dirty: true
  };
  await db.put('pins', updated);
  for (const pid of p.photos || []) await deletePhoto(pid);
  afterLocalChange();
}

function afterLocalChange() {
  notifyDataChanged();
  refreshPending();
  setTimeout(() => syncNow(), 500);
}

/* ================================================================== */
/* Pin anlegen / bearbeiten                                           */
/* ================================================================== */

async function openEditor(existing = null) {
  const isNew = !existing;
  const s = getSettings();
  const draft = existing
    ? { ...existing, tags: [...(existing.tags || [])] }
    : { id: uuid(), title: '', description: '', tags: [], lat: null, lng: null, accuracy: null, photos: [] };

  // Fotos: vorhandene + neue (noch nicht gespeicherte)
  const photoItems = [];
  for (const pid of draft.photos) photoItems.push({ id: pid, isNew: false, url: await thumbUrl(pid) });
  const removedPhotoIds = [];

  const averager = new geo.PositionAverager();
  let positionMode = isNew ? 'gps' : 'fixed'; // 'gps' = laufend mitteln, 'fixed' = fest
  let unsubPos = null;
  let saving = false;

  const el = openOverlay(`
    <div class="sheet">
      <header class="sheet-head">
        <button class="btn small" data-a="cancel">Abbrechen</button>
        <h2>${isNew ? 'Neuer Pin' : 'Pin bearbeiten'}</h2>
        <button class="btn small primary" data-a="save">Speichern</button>
      </header>
      <div class="sheet-body form">
        <label>Titel<input id="f-title" maxlength="200" value="${esc(draft.title)}" placeholder="z. B. Truhe hinter der Mühle"></label>
        <label>Beschreibung<textarea id="f-desc" rows="4" maxlength="5000" placeholder="Wie findet man das Versteck?">${esc(draft.description)}</textarea></label>

        <div class="field">
          <span class="label">Tags</span>
          <div class="chips" id="f-tags"></div>
          <div class="row">
            <input id="f-tag-input" placeholder="Neuer Tag, Enter oder Komma" autocapitalize="off">
            <button class="btn small" data-a="add-tag">+</button>
          </div>
          <div class="chips small suggestions" id="f-tag-suggest"></div>
        </div>

        <div class="field">
          <span class="label">Position</span>
          <div id="f-pos" class="pos-box"></div>
          <div class="row wrap">
            <button class="btn small" data-a="gps">GPS neu messen</button>
            <button class="btn small" data-a="pick">Auf Karte wählen</button>
          </div>
        </div>

        <div class="field">
          <span class="label">Fotos</span>
          <div class="photo-grid" id="f-photos"></div>
          <div class="row wrap">
            <label class="btn small file-btn">📷 Kamera<input type="file" accept="image/*" capture="environment" id="f-cam" hidden></label>
            <label class="btn small file-btn">🖼 Galerie<input type="file" accept="image/*" multiple id="f-gallery" hidden></label>
          </div>
          <p class="hint" id="f-photo-status"></p>
        </div>
      </div>
    </div>`, {
    className: 'full',
    onClose: () => { unsubPos?.(); }
  });

  const tagBox = $('#f-tags', el), tagInput = $('#f-tag-input', el), suggestBox = $('#f-tag-suggest', el);

  function renderTags() {
    tagBox.innerHTML = draft.tags.length
      ? draft.tags.map((t) => `<button class="chip on" data-remove-tag="${esc(t)}">${esc(t)} ✕</button>`).join('')
      : '<span class="hint">Keine Tags</span>';
    const sugg = allTags().filter((t) => !draft.tags.includes(t));
    suggestBox.innerHTML = sugg.slice(0, 30).map((t) => `<button class="chip" data-add-tag="${esc(t)}">+ ${esc(t)}</button>`).join('');
  }

  function addTagsFromInput() {
    const parts = tagInput.value.split(',');
    draft.tags = normalizeTags([...draft.tags, ...parts]);
    tagInput.value = '';
    renderTags();
  }

  function renderPos() {
    const box = $('#f-pos', el);
    if (draft.lat == null) {
      box.innerHTML = geo.lastGeoError()
        ? `<span class="warn">Kein GPS: ${esc(geo.lastGeoError().message || 'Zugriff verweigert')}. Position auf der Karte wählen.</span>`
        : 'Warte auf GPS…';
      return;
    }
    const acc = draft.accuracy != null ? `± ${Math.round(draft.accuracy)} m` : 'manuell gesetzt';
    const n = averager.result()?.count || 0;
    const live = positionMode === 'gps' ? ` · ${n} ${n === 1 ? 'Messung' : 'Messungen'}, wird verfeinert` : '';
    box.innerHTML = `${formatCoord(draft.lat)}, ${formatCoord(draft.lng)} <span class="hint">(${acc}${live})</span>`;
  }

  function startGps() {
    positionMode = 'gps';
    averager.reset();
    unsubPos?.();
    unsubPos = geo.onPosition((fix) => {
      if (positionMode !== 'gps') return;
      if (fix) {
        averager.add(fix);
        const r = averager.result();
        draft.lat = r.lat; draft.lng = r.lng; draft.accuracy = r.accuracy;
      }
      renderPos();
    });
    renderPos();
  }

  function renderPhotos() {
    $('#f-photos', el).innerHTML = photoItems.map((ph, i) => `
      <div class="photo-item">
        ${ph.url ? `<img src="${ph.url}" alt="">` : '<div class="photo-missing small">offline</div>'}
        <button class="photo-del" data-del-photo="${i}" aria-label="Foto entfernen">✕</button>
      </div>`).join('');
  }

  async function addFiles(files) {
    const st = $('#f-photo-status', el);
    for (const file of files) {
      st.textContent = 'Foto wird verarbeitet…';
      try {
        const res = await processImageFile(file);
        const id = uuid();
        photoItems.push({ id, isNew: true, ...res, url: cachedUrl(`t:${id}`, res.thumb) });
        renderPhotos();
        st.textContent = '';
      } catch (e) {
        st.textContent = `Fehler: ${e.message}`;
      }
    }
  }

  async function save() {
    if (saving) return;
    if (draft.lat == null || draft.lng == null) {
      toast('Keine Position – bitte auf der Karte wählen.');
      return;
    }
    saving = true;
    addTagsFromInput();
    const now = Date.now();
    const name = getSettings().name || '';
    const pin = {
      id: draft.id,
      title: $('#f-title', el).value.trim(),
      description: $('#f-desc', el).value.trim(),
      tags: normalizeTags(draft.tags),
      lat: Number(draft.lat.toFixed(7)),
      lng: Number(draft.lng.toFixed(7)),
      accuracy: draft.accuracy != null ? Math.round(draft.accuracy * 10) / 10 : null,
      photos: photoItems.map((p) => p.id),
      createdBy: isNew ? name : existing.createdBy,
      createdAt: isNew ? now : existing.createdAt,
      updatedBy: name,
      updatedAt: isNew ? now : Math.max(now, (existing.updatedAt || 0) + 1),
      deleted: false,
      dirty: true
    };
    for (const ph of photoItems.filter((p) => p.isNew)) {
      await db.put('thumbs', { id: ph.id, thumb: ph.thumb });
      await db.put('photos', { id: ph.id, pinId: pin.id, state: 'pending', data: ph.data, type: ph.type });
    }
    for (const pid of removedPhotoIds) await deletePhoto(pid);
    await db.put('pins', pin);
    requestPersistentStorage();
    closeOverlay();
    toast(isNew ? 'Pin gespeichert' : 'Änderungen gespeichert');
    afterLocalChange();
  }

  el.addEventListener('click', (e) => {
    const t = e.target;
    const a = t.closest('[data-a]')?.dataset.a;
    if (a === 'cancel') closeOverlay();
    if (a === 'save') save();
    if (a === 'add-tag') addTagsFromInput();
    if (a === 'gps') startGps();
    if (a === 'pick') {
      const fix = geo.lastFix();
      const start = draft.lat != null ? draft : fix || mainMap.map.getCenter();
      openPicker(start.lat, start.lng, (pos) => {
        positionMode = 'fixed';
        draft.lat = pos.lat; draft.lng = pos.lng; draft.accuracy = null;
        renderPos();
      });
    }
    const rm = t.closest('[data-remove-tag]')?.dataset.removeTag;
    if (rm) { draft.tags = draft.tags.filter((x) => x !== rm); renderTags(); }
    const add = t.closest('[data-add-tag]')?.dataset.addTag;
    if (add) { draft.tags = normalizeTags([...draft.tags, add]); renderTags(); }
    const del = t.closest('[data-del-photo]')?.dataset.delPhoto;
    if (del !== undefined) {
      const [ph] = photoItems.splice(Number(del), 1);
      if (!ph.isNew) removedPhotoIds.push(ph.id);
      renderPhotos();
    }
  });
  tagInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); addTagsFromInput(); }
  });
  tagInput.addEventListener('input', () => {
    if (tagInput.value.includes(',')) addTagsFromInput();
  });
  $('#f-cam', el).addEventListener('change', (e) => { addFiles([...e.target.files]); e.target.value = ''; });
  $('#f-gallery', el).addEventListener('change', (e) => { addFiles([...e.target.files]); e.target.value = ''; });

  renderTags();
  renderPhotos();
  if (isNew) startGps(); else renderPos();
}

function openPicker(lat, lng, onPick) {
  let picker = null;
  const el = openOverlay(`
    <div class="sheet">
      <header class="sheet-head">
        <button class="btn small" data-a="cancel">Abbrechen</button>
        <h2>Position wählen</h2>
        <button class="btn small primary" data-a="ok">Übernehmen</button>
      </header>
      <div class="picker-wrap"><div id="picker-map"></div><div class="crosshair"></div></div>
    </div>`, { className: 'full', onClose: () => picker?.destroy() });
  picker = new PickerMap($('#picker-map', el), lat, lng);
  el.addEventListener('click', (e) => {
    const a = e.target.closest('[data-a]')?.dataset.a;
    if (a === 'cancel') closeOverlay();
    if (a === 'ok') { onPick(picker.center()); closeOverlay(); }
  });
}

/* ================================================================== */
/* Offline-Karte                                                      */
/* ================================================================== */

function openTileDownload() {
  const s = getSettings();
  const bounds = mainMap.bounds();
  const zMax = Math.min(s.tileMaxDownloadZoom, s.tileMaxNativeZoom);
  const zMin = Math.min(Math.max(Math.floor(mainMap.zoom()) - 3, 1), zMax);
  const count = countTiles(bounds, zMin, zMax);
  const tooMany = count > MAX_TILES_PER_DOWNLOAD;
  let ctrl = null;
  const el = openOverlay(`
    <div class="dialog">
      <h3>Kartenausschnitt offline speichern</h3>
      <p>Der aktuell sichtbare Ausschnitt wird in den Zoomstufen ${zMin}–${zMax} gespeichert:
         <b>${count.toLocaleString('de-DE')} Kacheln</b>.</p>
      ${tooMany ? `<p class="warn">Zu groß (max. ${MAX_TILES_PER_DOWNLOAD.toLocaleString('de-DE')}). Bitte näher heranzoomen.</p>` : ''}
      <p class="hint">Stärker herangezoomt wird offline die Stufe ${zMax} vergrößert angezeigt.
        Bei OpenStreetMap ist der Offline-Download ab Stufe 17 laut Nutzungsrichtlinie nicht erlaubt.</p>
      <progress id="dl-progress" max="${count}" value="0" class="hidden"></progress>
      <p id="dl-status" class="hint"></p>
      <div class="row end">
        <button class="btn" data-a="close">Schließen</button>
        <button class="btn primary" data-a="start" ${tooMany ? 'disabled' : ''}>Herunterladen</button>
      </div>
    </div>`, { className: 'center', onClose: () => ctrl?.abort() });

  el.addEventListener('click', async (e) => {
    const a = e.target.closest('[data-a]')?.dataset.a;
    if (a === 'close') closeOverlay();
    if (a === 'start') {
      e.target.disabled = true;
      ctrl = new AbortController();
      const prog = $('#dl-progress', el), st = $('#dl-status', el);
      prog.classList.remove('hidden');
      const tiles = tilesForBounds(bounds, zMin, zMax);
      const res = await downloadTiles(tiles, s.tileUrl, (p) => {
        prog.value = p.done;
        st.textContent = `${p.done} / ${p.total} · ${formatBytes(p.bytes)} geladen${p.failed ? ` · ${p.failed} Fehler` : ''}`;
      }, ctrl.signal);
      if (!ctrl.signal.aborted) {
        st.textContent = `Fertig: ${res.done - res.failed} von ${res.total} Kacheln verfügbar (${res.skipped} waren schon gespeichert, ${formatBytes(res.bytes)} neu geladen)${res.failed ? `, ${res.failed} fehlgeschlagen – bei Netz erneut versuchen` : ''}.`;
      }
    }
  });
}

/* ================================================================== */
/* Einstellungen                                                      */
/* ================================================================== */

async function renderSettings() {
  const s = getSettings();
  $('#set-name').value = s.name;
  $('#set-api').value = s.apiUrl;
  $('#set-key').value = s.key;
  $('#set-tile-url').value = s.tileUrl;
  $('#set-tile-attr').value = s.tileAttribution;
  $('#set-tile-native').value = s.tileMaxNativeZoom;
  $('#set-tile-dl').value = s.tileMaxDownloadZoom;
  $('#group-status').innerHTML = isConfigured()
    ? 'Mit Gruppe verbunden.'
    : '<span class="warn">Noch nicht verbunden.</span> Füge den Einladungslink ein, den du aus der Gruppe bekommen hast.';
  $('#btn-share-invite').disabled = !isConfigured();
  renderSyncInfo();
  const tiles = await tileCacheStats();
  $('#tile-info').textContent = `${tiles.count.toLocaleString('de-DE')} Kartenkacheln gespeichert.`;
  if (navigator.storage?.estimate) {
    const est = await navigator.storage.estimate();
    const persisted = navigator.storage.persisted ? await navigator.storage.persisted() : false;
    $('#storage-info').textContent = `Belegt: ${formatBytes(est.usage)} von ${formatBytes(est.quota)} verfügbar. ` +
      (persisted ? 'Speicher ist dauerhaft (wird nicht automatisch gelöscht).' : 'Speicher ist nicht als dauerhaft markiert.');
  }
  $('#app-version').textContent = BUILD === '__BUILD__' ? 'Entwicklungsversion' : `Version ${BUILD.slice(0, 7)}`;
}

function renderSyncInfo() {
  const el = $('#sync-info');
  if (!el) return;
  const st = syncStatus;
  el.textContent = [
    `Letzte erfolgreiche Synchronisierung: ${st.lastSuccess ? formatDateTime(st.lastSuccess) : 'noch nie'}.`,
    `${st.pending} ${st.pending === 1 ? 'Änderung wartet' : 'Änderungen warten'} auf Upload.`,
    st.error ? `Fehler: ${st.error}` : ''
  ].filter(Boolean).join(' ');
}

async function requestPersistentStorage() {
  try {
    if (navigator.storage?.persist && !(await navigator.storage.persisted())) await navigator.storage.persist();
  } catch { /* egal */ }
}

async function joinGroup(apiUrl, key) {
  try {
    await call('ping', {}, 20000, { apiUrl, key });
  } catch (e) {
    if (!(await confirmDialog(`Server nicht erreichbar (${errorMessage(e)}). Trotzdem speichern?`, 'Speichern'))) return false;
  }
  const changed = apiUrl !== getSettings().apiUrl;
  saveSettings({ apiUrl, key });
  if (changed) await resetSyncCursor();
  toast('Gruppe gespeichert');
  syncNow();
  return true;
}

function bindSettings() {
  $('#set-name').addEventListener('change', (e) => { saveSettings({ name: e.target.value.trim() }); toast('Name gespeichert'); });
  $('#btn-join').addEventListener('click', async () => {
    const inv = parseInvite($('#set-invite').value);
    if (!inv) return toast('Einladungslink ist ungültig.');
    if (await joinGroup(inv.apiUrl, inv.key)) { $('#set-invite').value = ''; renderSettings(); }
  });
  $('#btn-save-manual').addEventListener('click', async () => {
    const apiUrl = $('#set-api').value.trim(), key = $('#set-key').value.trim();
    if (!/^https?:\/\//.test(apiUrl) || !key) return toast('URL und Schlüssel angeben.');
    if (await joinGroup(apiUrl, key)) renderSettings();
  });
  $('#btn-test').addEventListener('click', async () => {
    try { await call('ping', {}, 20000); toast('Verbindung ok ✓'); } catch (e) { toast(errorMessage(e), 5000); }
  });
  $('#btn-share-invite').addEventListener('click', async () => {
    const link = makeInviteLink();
    if (navigator.share) {
      try { await navigator.share({ title: 'Leviathan Where – Einladung', text: 'Einladung zur Gruppe (geheim halten!):', url: link }); return; } catch { /* abgebrochen */ }
    }
    try { await navigator.clipboard.writeText(link); toast('Einladungslink kopiert'); } catch { prompt('Einladungslink:', link); }
  });
  $('#btn-sync').addEventListener('click', async () => {
    const ok = await syncNow();
    toast(ok ? 'Synchronisiert ✓' : (syncStatus.error || 'Offline – später erneut'));
  });
  $('#btn-full-sync').addEventListener('click', async () => {
    await resetSyncCursor();
    const ok = await syncNow();
    toast(ok ? 'Alles neu geladen ✓' : (syncStatus.error || 'Offline – später erneut'));
  });
  $('#btn-dl-area').addEventListener('click', () => { showView('map'); setTimeout(openTileDownload, 100); });
  $('#btn-clear-tiles').addEventListener('click', async () => {
    if (await confirmDialog('Alle gespeicherten Kartenkacheln löschen?', 'Löschen', true)) {
      await clearTileCache();
      renderSettings();
    }
  });
  $('#btn-tile-preset').addEventListener('click', () => {
    const p = TILE_PRESETS.osm;
    saveSettings({ tilePreset: 'osm', tileUrl: p.url, tileAttribution: p.attribution, tileMaxNativeZoom: p.maxNativeZoom, tileMaxDownloadZoom: p.maxDownloadZoom });
    mainMap.reloadTiles();
    renderSettings();
    toast('OpenStreetMap eingestellt');
  });
  $('#btn-tile-save').addEventListener('click', () => {
    const url = $('#set-tile-url').value.trim();
    const nat = Number($('#set-tile-native').value), dl = Number($('#set-tile-dl').value);
    if (!/^https:\/\/.+\{z\}.+\{x\}.+\{y\}/.test(url) && !/^https:\/\/.+\{z\}.+\{y\}.+\{x\}/.test(url)) return toast('URL braucht {z}, {x} und {y}.');
    if (!(nat >= 1 && nat <= 22 && dl >= 1 && dl <= 22)) return toast('Zoomstufen zwischen 1 und 22.');
    saveSettings({ tilePreset: 'custom', tileUrl: url, tileAttribution: $('#set-tile-attr').value.trim(), tileMaxNativeZoom: nat, tileMaxDownloadZoom: dl });
    mainMap.reloadTiles();
    toast('Kartenquelle gespeichert');
  });
  $('#btn-persist').addEventListener('click', async () => {
    if (!navigator.storage?.persist) return toast('Nicht unterstützt');
    const ok = await navigator.storage.persist();
    toast(ok ? 'Speicher ist jetzt dauerhaft' : 'Browser hat abgelehnt (auf iOS: App zum Home-Bildschirm hinzufügen)');
    renderSettings();
  });
  $('#btn-update').addEventListener('click', async () => {
    const reg = await navigator.serviceWorker?.getRegistration();
    if (!reg) return toast('Kein Service Worker aktiv');
    await reg.update();
    toast(reg.installing || reg.waiting ? 'Update wird geladen…' : 'App ist aktuell');
  });
  $('#btn-reset').addEventListener('click', async () => {
    const pending = await refreshPending();
    const warn = pending ? ` ${pending} Änderungen sind noch NICHT hochgeladen und gehen verloren!` : '';
    if (!(await confirmDialog(`Alle lokalen Pins und Fotos auf diesem Gerät löschen?${warn}`, 'Löschen', true))) return;
    await db.clearAll();
    await loadPins();
    await refreshPending();
    toast('Lokale Daten gelöscht');
  });
}

/* ================================================================== */
/* Sync-Anzeige                                                       */
/* ================================================================== */

function renderSyncPill(st) {
  const pill = $('#sync-pill');
  let text, cls;
  if (!isConfigured()) { text = 'Nicht verbunden'; cls = 'warn'; }
  else if (st.syncing) { text = 'Sync…'; cls = 'busy'; }
  else if (st.error) { text = 'Sync-Fehler'; cls = 'err'; }
  else if (st.offline) { text = st.pending ? `Offline · ${st.pending} offen` : 'Offline'; cls = 'warn'; }
  else if (st.pending) { text = `${st.pending} offen`; cls = 'warn'; }
  else if (st.lastSuccess) { text = `✓ ${formatTime(st.lastSuccess)}`; cls = 'ok'; }
  else { text = 'Bereit'; cls = ''; }
  pill.textContent = text;
  pill.className = `pill ${cls}`;
  pill.title = st.error || '';
  renderSyncInfo();
}

/* ================================================================== */
/* Start                                                              */
/* ================================================================== */

function handleInviteInUrl() {
  const m = location.hash.match(/join=([A-Za-z0-9_-]+)/);
  if (!m) return false;
  history.replaceState(null, '', location.pathname + location.search);
  const inv = parseInvite(m[1]);
  if (!inv) { toast('Einladungslink ist ungültig.'); return false; }
  openWelcome(inv);
  return true;
}

function openWelcome(invite = null) {
  const s = getSettings();
  const el = openOverlay(`
    <div class="dialog">
      <h3>Willkommen bei Leviathan Where</h3>
      <label>Dein Name<input id="w-name" value="${esc(s.name)}" placeholder="wird bei deinen Pins angezeigt"></label>
      ${invite ? '<p>Du wurdest in eine Gruppe eingeladen.</p>' : `
        <label>Einladungslink<input id="w-invite" placeholder="https://…#join=…"></label>
        <p class="hint">Den Link bekommst du von jemandem aus der Gruppe. Ohne Link speichert die App nur auf diesem Gerät.</p>`}
      <p class="hint">Tipp: Über „Teilen → Zum Home-Bildschirm“ (iOS) bzw. „App installieren“ (Android) wird die App offline-fähig installiert.</p>
      <div class="row end">
        <button class="btn" data-a="later">Später</button>
        <button class="btn primary" data-a="ok">${invite ? 'Beitreten' : 'Speichern'}</button>
      </div>
    </div>`, { className: 'center' });
  el.addEventListener('click', async (e) => {
    const a = e.target.closest('[data-a]')?.dataset.a;
    if (!a) return;
    saveSettings({ welcomed: true, name: $('#w-name', el).value.trim() });
    if (a === 'ok') {
      const inv = invite || ($('#w-invite', el)?.value.trim() ? parseInvite($('#w-invite', el).value) : null);
      if (!invite && $('#w-invite', el)?.value.trim() && !inv) return toast('Einladungslink ist ungültig.');
      if (inv && !(await joinGroup(inv.apiUrl, inv.key))) return;
    }
    closeOverlay();
    renderSyncPill(syncStatus);
  });
}

function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  navigator.serviceWorker.register('./sw.js').then((reg) => {
    const promptUpdate = (worker) => {
      const bar = $('#update-bar');
      bar.classList.remove('hidden');
      bar.onclick = () => worker.postMessage('SKIP_WAITING');
    };
    if (reg.waiting && navigator.serviceWorker.controller) promptUpdate(reg.waiting);
    reg.addEventListener('updatefound', () => {
      const w = reg.installing;
      w?.addEventListener('statechange', () => {
        if (w.state === 'installed' && navigator.serviceWorker.controller) promptUpdate(w);
      });
    });
  }).catch((e) => console.warn('SW-Registrierung fehlgeschlagen', e));
  // Nur nach einem Update neu laden, nicht bei der allerersten Installation.
  const hadController = !!navigator.serviceWorker.controller;
  let reloading = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (reloading || !hadController) return;
    reloading = true;
    location.reload();
  });
}

async function init() {
  registerServiceWorker();

  mainMap = new MainMap($('#map'), { onPinClick: (id) => openDetail(id) });

  // Tabs
  $$('.tabbar button').forEach((b) => b.addEventListener('click', () => showView(b.dataset.view)));
  $('#fab-add').addEventListener('click', () => openEditor());
  $('#btn-locate').addEventListener('click', () => {
    const fix = geo.lastFix();
    if (fix) mainMap.focus(fix.lat, fix.lng, 17);
    else toast(geo.lastGeoError() ? 'Kein GPS-Zugriff' : 'Warte auf GPS…');
  });
  $('#btn-offline').addEventListener('click', openTileDownload);
  $('#sync-pill').addEventListener('click', async () => {
    if (!isConfigured()) return showView('settings');
    const ok = await syncNow();
    toast(ok ? 'Synchronisiert ✓' : (syncStatus.error || 'Offline – wird später synchronisiert'));
  });

  // Liste: Suche, Sortierung, Tag-Filter
  $('#search').addEventListener('input', debounce((e) => { state.filter.q = e.target.value.trim(); renderList(); renderMap(); }, 200));
  $('#sort').addEventListener('change', (e) => { state.filter.sort = e.target.value; renderList(); });
  $('#tag-filter').addEventListener('click', (e) => {
    const t = e.target.closest('[data-tag]')?.dataset.tag;
    if (!t) return;
    if (state.filter.tags.has(t)) state.filter.tags.delete(t); else state.filter.tags.add(t);
    renderTagFilter(); renderList(); renderMap();
  });
  $('#pin-list').addEventListener('click', (e) => {
    const id = e.target.closest('.card')?.dataset.id;
    if (id) openDetail(id);
  });
  $('#map-filter-note').addEventListener('click', () => showView('list'));

  bindSettings();

  // GPS
  let centeredOnGps = mainMap.hadSavedView;
  let lastListRender = 0;
  geo.onPosition((fix) => {
    if (!fix) return;
    mainMap.setMyPosition(fix);
    if (!centeredOnGps && !state.pins.length) { centeredOnGps = true; mainMap.focus(fix.lat, fix.lng, 16); }
    if (state.view === 'list' && Date.now() - lastListRender > 5000) { lastListRender = Date.now(); renderList(); }
  });
  geo.startWatch();
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') geo.startWatch(); else geo.stopWatch();
  });

  onStatus(renderSyncPill);
  onDataChanged(() => loadPins());

  await loadPins();
  if (!mainMap.hadSavedView && state.pins.length) { mainMap.fitPins(state.pins); centeredOnGps = true; }
  await refreshPending();

  if (!handleInviteInUrl() && !getSettings().welcomed) openWelcome();

  startAutoSync();
  syncNow();
}

init();

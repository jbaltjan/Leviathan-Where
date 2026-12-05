import * as db from './db.js';
import * as geo from './geo.js';
import { call, errorMessage } from './api.js';
import { MainMap, PickerMap } from './map.js';
import { processImageFile, cachedUrl, dropCachedUrl } from './photos.js';
import {
  getSettings, saveSettings, isConfigured, makeInviteLink, parseInvite, TILE_PRESETS, NO_EVENT
} from './settings.js';
import { tagColor, firstTag, textOn, NO_TAG_COLOR, assignTagColors } from './colors.js';
import {
  syncNow, startAutoSync, onStatus, status as syncStatus, refreshPending, onDataChanged,
  notifyDataChanged, resetSyncCursor, deletePhoto, loadServerColors
} from './sync.js';
import {
  countTiles, tilesForBounds, downloadTiles, tileCacheStats, clearTileCache, MAX_TILES_PER_DOWNLOAD
} from './tiles.js';
import {
  uuid, esc, normalizeTag, normalizeTags, normalizeEvent, normalizeEvents, sameEvent, formatDateTime,
  formatTime, formatDistance, formatBytes, formatCoord, debounce
} from './util.js';
import { BUILD } from './version.js';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const state = {
  pins: [],                 // nicht gelöschte Pins
  view: 'map',
  filter: { q: '', tags: new Set(), sort: 'distance' },
  selected: null            // Set mit Pin-IDs im Auswahlmodus, sonst null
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
  assignTagColors(state.pins);
  renderAll();
}

function activeEvent() {
  return getSettings().activeEvent || '';
}

function eventLabel(ev) {
  if (!ev) return 'Alle';
  return ev === NO_EVENT ? 'Ohne Veranstaltung' : ev;
}

/** Pin gehört zur oben gewählten Veranstaltung. */
function inActiveEvent(p) {
  const ev = activeEvent();
  if (!ev) return true;
  const list = p.events || [];
  if (ev === NO_EVENT) return list.length === 0;
  return list.some((e) => sameEvent(e, ev));
}

function scopePins() {
  return state.pins.filter(inActiveEvent);
}

function labelVisible(p) {
  return !getSettings().hiddenLabels.includes(firstTag(p));
}

/** Was auf Karte und Liste angezeigt wird: Veranstaltung + Suche/Label-Filter + Legende. */
function visiblePins() {
  return scopePins().filter((p) => pinMatches(p) && labelVisible(p));
}

/** Alle Veranstaltungen (aus Pins + lokal angelegte), neueste zuerst. */
function allEvents() {
  const map = new Map();
  const add = (name, pin) => {
    const k = name.toLowerCase();
    let e = map.get(k);
    if (!e) { e = { name, count: 0, latest: 0 }; map.set(k, e); }
    if (pin) { e.count++; e.latest = Math.max(e.latest, pin.createdAt || 0); }
  };
  for (const n of getSettings().knownEvents) add(n, null);
  for (const p of state.pins) for (const n of p.events || []) add(n, p);
  // frisch angelegte (noch leere) zuerst, dann nach neuestem Pin
  return [...map.values()].sort((a, b) =>
    (b.count === 0) - (a.count === 0) || b.latest - a.latest || a.name.localeCompare(b.name, 'de'));
}

function tagChips(tags, small = false) {
  if (!tags || !tags.length) return '';
  return `<div class="chips${small ? ' small' : ''}">${tags.map((t, i) => {
    if (i > 0) return `<span class="chip">${esc(t)}</span>`;
    const c = tagColor(t);
    return `<span class="chip" style="background:${c};border-color:${c};color:${textOn(c)}">${esc(t)}</span>`;
  }).join('')}</div>`;
}

function pinMatches(p) {
  const { q, tags } = state.filter;
  for (const t of tags) if (!(p.tags || []).includes(t)) return false;
  if (!q) return true;
  const hay = [p.title, p.description, (p.tags || []).join(' '), (p.events || []).join(' '), p.createdBy, p.updatedBy]
    .join(' ').toLowerCase();
  return q.toLowerCase().split(/\s+/).filter(Boolean).every((w) => hay.includes(w));
}

function filteredPins() {
  const list = visiblePins();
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

function allTags(pins = state.pins) {
  const count = new Map();
  for (const p of pins) for (const t of p.tags || []) count.set(t, (count.get(t) || 0) + 1);
  return [...count.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'de')).map((e) => e[0]);
}

async function thumbUrl(photoId) {
  if (!photoId) return null;
  const t = await db.get('thumbs', photoId);
  return t ? cachedUrl(`t:${photoId}`, t.thumb) : null;
}

function filterActive() {
  return !!state.filter.q || state.filter.tags.size > 0 || getSettings().hiddenLabels.length > 0;
}

/* ================================================================== */
/* Rendering: Karte & Liste                                           */
/* ================================================================== */

function renderAll() {
  $('#event-name').textContent = eventLabel(activeEvent());
  renderMap();
  renderLegend();
  renderList();
  renderTagFilter();
  renderHiddenNote();
}

function renderMap() {
  if (!mainMap) return;
  const list = visiblePins();
  mainMap.setPins(list);
  const note = $('#map-filter-note');
  if (filterActive()) {
    note.textContent = `Filter: ${list.length} von ${scopePins().length} Pins`;
    note.classList.remove('hidden');
  } else {
    note.classList.add('hidden');
  }
}

/** Legende auf der Karte: erstes Label = Farbe; antippen blendet diese Pins aus/ein. */
function renderLegend() {
  const el = $('#map-legend');
  const base = scopePins().filter(pinMatches);
  const counts = new Map();
  for (const p of base) counts.set(firstTag(p), (counts.get(firstTag(p)) || 0) + 1);
  if (!counts.size) { el.classList.add('hidden'); return; }
  const hidden = getSettings().hiddenLabels;
  const open = localStorage.getItem('lw-legend-open') !== '0';
  const off = [...counts.keys()].filter((t) => hidden.includes(t)).length;
  const entries = [...counts.entries()].sort((a, b) =>
    (a[0] === '') - (b[0] === '') || b[1] - a[1] || a[0].localeCompare(b[0], 'de'));
  el.classList.remove('hidden');
  el.innerHTML = `<button class="legend-head" data-legend-toggle>Labels${off ? ` · ${off} aus` : ''} ${open ? '▴' : '▾'}</button>` +
    (open ? `<div class="legend-items">${entries.map(([t, n]) => `
      <button class="legend-item${hidden.includes(t) ? ' off' : ''}" data-legend="${esc(t)}">
        <span class="dot" style="background:${t ? tagColor(t) : NO_TAG_COLOR}"></span>
        <span class="legend-name">${t ? esc(t) : '<i>ohne Label</i>'}</span><span class="n">${n}</span>
      </button>`).join('')}
      ${off ? '<button class="legend-item all" data-legend-all>Alle zeigen</button>' : ''}</div>` : '');
}

function renderHiddenNote() {
  const hidden = getSettings().hiddenLabels;
  const el = $('#hidden-note');
  el.classList.toggle('hidden', !hidden.length);
  el.textContent = hidden.length
    ? `Ausgeblendet: ${hidden.map((h) => h || 'ohne Label').join(', ')} · alle zeigen`
    : '';
}

function toggleLabel(t) {
  const hidden = [...getSettings().hiddenLabels];
  const i = hidden.indexOf(t);
  if (i >= 0) hidden.splice(i, 1); else hidden.push(t);
  saveSettings({ hiddenLabels: hidden });
  renderAll();
}

let listRenderSeq = 0;
async function renderList() {
  const seq = ++listRenderSeq;
  const list = filteredPins();
  const fix = geo.lastFix();
  const el = $('#pin-list');
  const sel = state.selected;
  if (sel) {
    const ids = new Set(list.map((p) => p.id));
    for (const id of [...sel]) if (!ids.has(id)) sel.delete(id);
    renderSelection();
  }
  if (!state.pins.length) {
    el.innerHTML = `<p class="empty">Noch keine Pins. Tippe auf <b>+</b>, um ein Versteck zu markieren.</p>`;
    return;
  }
  if (!scopePins().length) {
    el.innerHTML = `<p class="empty">Keine Pins in „${esc(eventLabel(activeEvent()))}“.<br>
      Neue Pins landen automatisch hier. Vorhandene Pins: oben auf „Alle“ wechseln, <b>Auswählen</b> und „＋ Veranstaltung“.</p>`;
    return;
  }
  if (!list.length) {
    el.innerHTML = `<p class="empty">Keine Treffer.</p>`;
    return;
  }
  const items = await Promise.all(list.map(async (p) => {
    const url = await thumbUrl((p.photos || [])[0]);
    const dist = fix ? formatDistance(geo.distance(fix.lat, fix.lng, p.lat, p.lng)) : '';
    const isSel = sel && sel.has(p.id);
    return `
      <article class="card${sel ? ' selectable' : ''}${isSel ? ' selected' : ''}" data-id="${esc(p.id)}">
        ${sel ? `<div class="check" aria-hidden="true">${isSel ? '✓' : ''}</div>` : ''}
        ${url ? `<img class="thumb" src="${url}" alt="">` : `<div class="thumb placeholder" style="color:${p.tags?.length ? tagColor(p.tags[0]) : NO_TAG_COLOR}">●</div>`}
        <div class="card-body">
          <h3>${esc(p.title || 'Ohne Titel')}${p.dirty ? ' <span class="badge" title="Noch nicht synchronisiert">●</span>' : ''}</h3>
          <p class="meta">${[dist, esc(p.createdBy || ''), formatDateTime(p.updatedAt)].filter(Boolean).join(' · ')}</p>
          ${tagChips(p.tags, true)}
        </div>
      </article>`;
  }));
  if (seq !== listRenderSeq) return; // veraltetes Rendering verwerfen
  el.innerHTML = `<p class="count">${list.length} ${list.length === 1 ? 'Pin' : 'Pins'}</p>${items.join('')}`;
}

function renderTagFilter() {
  const tags = allTags(scopePins());
  for (const t of [...state.filter.tags]) if (!tags.includes(t)) state.filter.tags.delete(t);
  $('#tag-filter').innerHTML = tags.map((t) =>
    `<button class="chip ${state.filter.tags.has(t) ? 'on' : ''}" data-tag="${esc(t)}"><span class="dot" style="background:${tagColor(t)}"></span>${esc(t)}</button>`).join('');
}

/* ================================================================== */
/* Veranstaltungen                                                    */
/* ================================================================== */

function openEventPicker() {
  const el = openOverlay(`
    <div class="dialog">
      <h3>Veranstaltung</h3>
      <p class="hint">Neue Pins werden der gewählten Veranstaltung zugeordnet, Pins anderer Veranstaltungen sind ausgeblendet.</p>
      <div class="event-list" id="ev-list"></div>
      <div class="row">
        <input id="ev-new" placeholder="Neue Veranstaltung" maxlength="80">
        <button class="btn primary" data-a="create">Anlegen</button>
      </div>
      <div class="row end"><button class="btn" data-a="close">Schließen</button></div>
    </div>`, { className: 'center' });

  function render() {
    const cur = activeEvent();
    const known = getSettings().knownEvents;
    const row = (value, label, count, forget = false) => `
      <div class="event-row-wrap">
        <button class="event-row${(cur === value || (value && value !== NO_EVENT && cur && sameEvent(cur, value))) ? ' on' : ''}" data-ev="${esc(value)}">
          <span class="event-row-name">${label}</span><span class="n">${count}</span>
        </button>
        ${forget ? `<button class="icon-btn" data-forget="${esc(value)}" aria-label="Veranstaltung entfernen">✕</button>` : ''}
      </div>`;
    $('#ev-list', el).innerHTML = [
      row('', '<b>Alle Pins</b>', state.pins.length),
      ...allEvents().map((e) => row(e.name, esc(e.name), e.count, e.count === 0 && known.some((k) => sameEvent(k, e.name)))),
      row(NO_EVENT, '<i>Ohne Veranstaltung</i>', state.pins.filter((p) => !(p.events || []).length).length)
    ].join('');
  }

  function choose(value) {
    saveSettings({ activeEvent: value });
    state.filter.tags.clear();
    closeOverlay();
    renderAll();
    toast(value ? `Veranstaltung: ${eventLabel(value)}` : 'Alle Pins');
  }

  el.addEventListener('click', (e) => {
    const forget = e.target.closest('[data-forget]')?.dataset.forget;
    if (forget !== undefined) {
      saveSettings({ knownEvents: getSettings().knownEvents.filter((k) => !sameEvent(k, forget)) });
      if (sameEvent(activeEvent(), forget)) saveSettings({ activeEvent: '' });
      render();
      renderAll();
      return;
    }
    const ev = e.target.closest('[data-ev]')?.dataset.ev;
    if (ev !== undefined) return choose(ev);
    const a = e.target.closest('[data-a]')?.dataset.a;
    if (a === 'close') closeOverlay();
    if (a === 'create') {
      const name = normalizeEvent($('#ev-new', el).value);
      if (!name) return toast('Namen eingeben');
      const existing = allEvents().find((x) => sameEvent(x.name, name));
      if (!existing) saveSettings({ knownEvents: [...getSettings().knownEvents, name] });
      choose(existing ? existing.name : name);
    }
  });
  $('#ev-new', el).addEventListener('keydown', (e) => {
    if (e.key === 'Enter') $('[data-a="create"]', el).click();
  });
  render();
}

/* ================================================================== */
/* Mehrfachauswahl                                                    */
/* ================================================================== */

function setSelectMode(on) {
  state.selected = on ? new Set() : null;
  renderSelection();
  renderList();
}

function renderSelection() {
  const on = !!state.selected;
  $('#select-bar').classList.toggle('hidden', !on);
  $('#sel-actions').classList.toggle('hidden', !on || state.view !== 'list');
  $('#btn-select').classList.toggle('hidden', on);
  $('#fab-add').classList.toggle('hidden', on || state.view === 'settings');
  if (!on) return;
  const n = state.selected.size;
  $('#sel-count').textContent = `${n} ausgewählt`;
  const ev = activeEvent();
  const rm = $('#bulk-event-remove');
  rm.classList.toggle('hidden', !ev || ev === NO_EVENT);
  rm.textContent = `－ aus „${ev}“`;
  $$('#sel-actions [data-bulk]').forEach((b) => { b.disabled = n === 0; });
}

/** Ändert mehrere Pins; mutate() gibt den geänderten Pin oder null (keine Änderung) zurück. */
async function bulkUpdate(ids, mutate) {
  const name = getSettings().name || '';
  const now = Date.now();
  let changed = 0;
  for (const id of ids) {
    const p = await db.get('pins', id);
    if (!p || p.deleted) continue;
    const next = mutate({ ...p, tags: [...(p.tags || [])], events: [...(p.events || [])] });
    if (!next) continue;
    next.updatedAt = Math.max(now, (p.updatedAt || 0) + 1);
    next.updatedBy = name;
    next.dirty = true;
    await db.put('pins', next);
    changed++;
  }
  if (changed) afterLocalChange();
  return changed;
}

/** Auswahl aus vorhandenen Werten oder neuer Eingabe. Liefert den Text oder null. */
function chooseDialog({ title, hint = '', options, placeholder, okLabel }) {
  return new Promise((resolve) => {
    let result = null;
    const el = openOverlay(`
      <div class="dialog">
        <h3>${esc(title)}</h3>
        ${hint ? `<p class="hint">${esc(hint)}</p>` : ''}
        <div class="chips">${options.map((o) => `<button class="chip" data-opt="${esc(o)}">${esc(o)}</button>`).join('')}</div>
        <div class="row">
          <input id="choose-input" placeholder="${esc(placeholder)}" maxlength="80">
          <button class="btn primary" data-a="ok">${esc(okLabel)}</button>
        </div>
        <div class="row end"><button class="btn" data-a="cancel">Abbrechen</button></div>
      </div>`, { className: 'center', onClose: () => resolve(result) });
    el.addEventListener('click', (e) => {
      const opt = e.target.closest('[data-opt]')?.dataset.opt;
      const a = e.target.closest('[data-a]')?.dataset.a;
      if (opt !== undefined) { result = opt; closeOverlay(); }
      else if (a === 'ok') { result = $('#choose-input', el).value.trim() || null; closeOverlay(); }
      else if (a === 'cancel') closeOverlay();
    });
  });
}

async function runBulk(action) {
  const ids = [...(state.selected || [])];
  if (!ids.length) return;
  if (action === 'event-add') {
    const raw = await chooseDialog({
      title: `${ids.length} Pins einer Veranstaltung zuordnen`,
      hint: 'Die Pins bleiben zusätzlich in ihren bisherigen Veranstaltungen.',
      options: allEvents().map((e) => e.name), placeholder: 'Neue Veranstaltung', okLabel: 'Zuordnen'
    });
    const name = raw && normalizeEvent(raw);
    if (!name) return;
    const known = allEvents().map((e) => e.name);
    const n = await bulkUpdate(ids, (p) => {
      if (p.events.some((e) => sameEvent(e, name))) return null;
      p.events = normalizeEvents([...p.events, name], known);
      return p;
    });
    toast(`${n} Pins „${name}“ zugeordnet`);
  }
  if (action === 'event-remove') {
    const ev = activeEvent();
    if (!(await confirmDialog(`${ids.length} Pins aus „${ev}“ entfernen? Sie bleiben in anderen Veranstaltungen erhalten.`, 'Entfernen'))) return;
    const n = await bulkUpdate(ids, (p) => {
      const rest = p.events.filter((e) => !sameEvent(e, ev));
      if (rest.length === p.events.length) return null;
      p.events = rest;
      return p;
    });
    toast(`${n} Pins aus „${ev}“ entfernt`);
  }
  if (action === 'label-add') {
    const raw = await chooseDialog({
      title: `Label zu ${ids.length} Pins hinzufügen`,
      hint: 'Pins ohne Label bekommen damit auch ihre Farbe.',
      options: allTags(), placeholder: 'Neues Label', okLabel: 'Hinzufügen'
    });
    const tag = raw && normalizeTag(raw);
    if (!tag) return;
    const n = await bulkUpdate(ids, (p) => {
      if (p.tags.includes(tag)) return null;
      p.tags = [...p.tags, tag];
      return p;
    });
    toast(`Label „${tag}“ bei ${n} Pins ergänzt`);
  }
  if (action === 'delete') {
    const ev = activeEvent();
    const tip = ev && ev !== NO_EVENT ? ` Tipp: „－ aus „${ev}““ behält sie in anderen Veranstaltungen.` : '';
    if (!(await confirmDialog(`${ids.length} Pins für alle und aus allen Veranstaltungen löschen?${tip}`, 'Löschen', true))) return;
    for (const id of ids) {
      const p = await db.get('pins', id);
      if (p && !p.deleted) await deletePin(p, true);
    }
    afterLocalChange();
    toast(`${ids.length} Pins gelöscht`);
  }
  state.selected?.clear();
  renderSelection();
}

/* ================================================================== */
/* Ansichten wechseln                                                 */
/* ================================================================== */

function showView(name) {
  state.view = name;
  $$('.view').forEach((v) => v.classList.toggle('active', v.id === `view-${name}`));
  $$('.tabbar button').forEach((b) => b.classList.toggle('active', b.dataset.view === name));
  if (name !== 'list' && state.selected) state.selected = null;
  renderSelection();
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
        ${tagChips(p.tags)}
        <div class="nav-box">
          <div class="arrow-wrap"><div class="arrow" id="nav-arrow">➤</div></div>
          <div>
            <div class="nav-dist" id="nav-dist">Warte auf GPS…</div>
            <div class="nav-sub" id="nav-sub"></div>
            <button class="btn small" data-a="compass" id="btn-compass">Kompass aktivieren</button>
          </div>
        </div>
        <dl class="facts">
          <dt>Veranstaltungen</dt><dd>${(p.events || []).length ? p.events.map(esc).join(', ') : 'keine'}</dd>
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

async function deletePin(p, silent = false) {
  const updated = {
    ...p,
    deleted: true,
    updatedAt: Math.max(Date.now(), (p.updatedAt || 0) + 1),
    updatedBy: getSettings().name || '',
    dirty: true
  };
  await db.put('pins', updated);
  for (const pid of p.photos || []) await deletePhoto(pid);
  if (!silent) afterLocalChange();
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
  const ev = activeEvent();
  const draft = existing
    ? { ...existing, tags: [...(existing.tags || [])], events: [...(existing.events || [])] }
    : {
      id: uuid(), title: '', description: '', tags: [], lat: null, lng: null, accuracy: null, photos: [],
      events: ev && ev !== NO_EVENT ? [ev] : []
    };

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
          <span class="label">Labels</span>
          <div class="chips" id="f-tags"></div>
          <p class="hint">Das erste Label bestimmt die Pin-Farbe. Ein Label antippen, um es nach vorne zu holen.</p>
          <div class="row">
            <input id="f-tag-input" placeholder="Neues Label, Enter oder Komma" autocapitalize="off">
            <button class="btn small" data-a="add-tag">+</button>
          </div>
          <div class="chips small suggestions" id="f-tag-suggest"></div>
        </div>

        <div class="field">
          <span class="label">Veranstaltungen</span>
          <div class="chips" id="f-events"></div>
          <div class="row">
            <input id="f-event-input" placeholder="Weitere Veranstaltung" maxlength="80">
            <button class="btn small" data-a="add-event">+</button>
          </div>
          <div class="chips small suggestions" id="f-event-suggest"></div>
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
      ? draft.tags.map((t, i) => {
        const c = tagColor(t);
        const style = i === 0 ? ` style="background:${c};border-color:${c};color:${textOn(c)}"` : '';
        return `<span class="chip tag-edit"${style}>
          <button class="chip-main" data-first-tag="${esc(t)}">${i === 0 ? '● ' : ''}${esc(t)}</button>
          <button class="chip-x" data-remove-tag="${esc(t)}" aria-label="Label ${esc(t)} entfernen">✕</button>
        </span>`;
      }).join('')
      : '<span class="hint">Keine Labels (Pin wird grau)</span>';
    const sugg = allTags().filter((t) => !draft.tags.includes(t));
    suggestBox.innerHTML = sugg.slice(0, 30).map((t) => `<button class="chip" data-add-tag="${esc(t)}">+ ${esc(t)}</button>`).join('');
  }

  const evBox = $('#f-events', el), evInput = $('#f-event-input', el), evSuggest = $('#f-event-suggest', el);
  function renderEvents() {
    evBox.innerHTML = draft.events.length
      ? draft.events.map((e) => `<span class="chip tag-edit"><span class="chip-main">${esc(e)}</span>
          <button class="chip-x" data-remove-event="${esc(e)}" aria-label="Veranstaltung entfernen">✕</button></span>`).join('')
      : '<span class="hint">Keiner Veranstaltung zugeordnet</span>';
    const sugg = allEvents().map((x) => x.name).filter((n) => !draft.events.some((e) => sameEvent(e, n)));
    evSuggest.innerHTML = sugg.slice(0, 20).map((n) => `<button class="chip" data-add-event="${esc(n)}">+ ${esc(n)}</button>`).join('');
  }
  function addEvent(name) {
    draft.events = normalizeEvents([...draft.events, name], allEvents().map((x) => x.name));
    renderEvents();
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
      events: normalizeEvents([...draft.events, evInput.value], allEvents().map((x) => x.name)),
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
    // Pin und neue Fotos gemeinsam speichern: Scheitert etwas (z. B. Speicher voll), wird nichts
    // gespeichert und der Editor bleibt mit allen Eingaben offen.
    const ops = [];
    for (const ph of photoItems.filter((p) => p.isNew)) {
      ops.push({ store: 'thumbs', value: { id: ph.id, thumb: ph.thumb } });
      ops.push({ store: 'photos', value: { id: ph.id, pinId: pin.id, state: 'pending', data: ph.data, type: ph.type } });
    }
    ops.push({ store: 'pins', value: pin });
    try {
      await db.putAll(ops);
    } catch (e) {
      saving = false;
      const reason = e?.name === 'QuotaExceededError' ? 'Der Speicher des Handys ist voll' : (e?.message || String(e));
      toast(`Speichern fehlgeschlagen: ${reason}. Deine Eingaben sind noch da.`, 8000);
      return;
    }
    for (const pid of removedPhotoIds) {
      try { await deletePhoto(pid); } catch { /* nur Aufräumen */ }
    }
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
    if (a === 'add-event') { addEvent(evInput.value); evInput.value = ''; }
    const rmEv = t.closest('[data-remove-event]')?.dataset.removeEvent;
    if (rmEv !== undefined) { draft.events = draft.events.filter((x) => x !== rmEv); renderEvents(); }
    const addEv = t.closest('[data-add-event]')?.dataset.addEvent;
    if (addEv !== undefined) addEvent(addEv);
    const first = t.closest('[data-first-tag]')?.dataset.firstTag;
    if (first !== undefined) { draft.tags = [first, ...draft.tags.filter((x) => x !== first)]; renderTags(); }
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
  $('#f-cam', el).addEventListener('change', (e) => { camPicked = true; addFiles([...e.target.files]); e.target.value = ''; });
  // Öffnet sich die Kamera-App, wird die Seite kurz unsichtbar. Passiert das nicht, fehlt meist die
  // Kamera-Berechtigung des Browsers (Android: tippen bewirkt dann gar nichts).
  let camPicked = false;
  $('#f-cam', el).addEventListener('click', () => {
    camPicked = false;
    let left = false;
    const onVis = () => { if (document.visibilityState === 'hidden') left = true; };
    document.addEventListener('visibilitychange', onVis);
    setTimeout(() => {
      document.removeEventListener('visibilitychange', onVis);
      if (!left && !camPicked && document.body.contains(el)) {
        $('#f-photo-status', el).textContent = 'Kamera öffnet sich nicht? Dem Browser die Kamera erlauben ' +
          '(Android: Einstellungen → Apps → Chrome → Berechtigungen → Kamera). Bis dahin: Foto mit der ' +
          'Kamera-App machen und über „Galerie“ hinzufügen.';
      }
    }, 2000);
  });
  $('#f-gallery', el).addEventListener('change', (e) => { addFiles([...e.target.files]); e.target.value = ''; });

  evInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); addEvent(evInput.value); evInput.value = ''; }
  });

  renderTags();
  renderEvents();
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
  if (changed) await resetSyncCursor({ newGroup: true });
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
    await loadServerColors(); // gespeicherte Label-Farben sind mit gelöscht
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
    if (!id) return;
    if (state.selected) {
      if (state.selected.has(id)) state.selected.delete(id); else state.selected.add(id);
      renderSelection();
      renderList();
    } else {
      openDetail(id);
    }
  });
  $('#map-filter-note').addEventListener('click', () => showView('list'));
  $('#event-btn').addEventListener('click', openEventPicker);
  $('#map-legend').addEventListener('click', (e) => {
    if (e.target.closest('[data-legend-toggle]')) {
      localStorage.setItem('lw-legend-open', localStorage.getItem('lw-legend-open') === '0' ? '1' : '0');
      return renderLegend();
    }
    if (e.target.closest('[data-legend-all]')) {
      saveSettings({ hiddenLabels: [] });
      return renderAll();
    }
    const t = e.target.closest('[data-legend]')?.dataset.legend;
    if (t !== undefined) toggleLabel(t);
  });
  $('#hidden-note').addEventListener('click', () => { saveSettings({ hiddenLabels: [] }); renderAll(); });
  $('#btn-select').addEventListener('click', () => setSelectMode(true));
  $('#select-bar').addEventListener('click', (e) => {
    const a = e.target.closest('[data-sel]')?.dataset.sel;
    if (a === 'done') setSelectMode(false);
    if (a === 'none') { state.selected.clear(); renderSelection(); renderList(); }
    if (a === 'all') { for (const p of visiblePins()) state.selected.add(p.id); renderSelection(); renderList(); }
  });
  $('#sel-actions').addEventListener('click', (e) => {
    const a = e.target.closest('[data-bulk]')?.dataset.bulk;
    if (a) runBulk(a);
  });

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

  await loadServerColors();
  await loadPins();
  if (!mainMap.hadSavedView && state.pins.length) { mainMap.fitPins(state.pins); centeredOnGps = true; }
  await refreshPending();

  if (!handleInviteInUrl() && !getSettings().welcomed) openWelcome();

  startAutoSync();
  syncNow();
}

init();

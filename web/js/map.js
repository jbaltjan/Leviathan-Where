/* global L */
// Leaflet-Karten: Hauptkarte mit Pins und eine Auswahlkarte zum Setzen einer Position.
import { getSettings } from './settings.js';
import { esc } from './util.js';
import { pinColor } from './colors.js';

const VIEW_KEY = 'lw-map-view';
const TRANSPARENT = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

/**
 * Zwei Ebenen: (A) bis zum Offline-Download-Zoom, darüber hochskaliert – funktioniert offline.
 * (B) ab Zoom (Download-Zoom + 1) in voller Auflösung, wenn online. Fehlt eine Kachel von B
 * (offline), bleibt sie transparent und A scheint durch.
 */
function addBaseLayers(map) {
  const s = getSettings();
  const dl = Math.min(s.tileMaxDownloadZoom, s.tileMaxNativeZoom);
  const common = { crossOrigin: 'anonymous', errorTileUrl: TRANSPARENT, maxZoom: 20 };
  const layers = [L.tileLayer(s.tileUrl, { ...common, maxNativeZoom: dl, attribution: s.tileAttribution })];
  if (s.tileMaxNativeZoom > dl) {
    layers.push(L.tileLayer(s.tileUrl, { ...common, minZoom: dl + 1, maxNativeZoom: s.tileMaxNativeZoom }));
  }
  layers.forEach((l) => l.addTo(map));
  return layers;
}

function loadView() {
  try {
    const v = JSON.parse(localStorage.getItem(VIEW_KEY) || 'null');
    if (v && isFinite(v.lat) && isFinite(v.lng) && isFinite(v.zoom)) return v;
  } catch { /* egal */ }
  return null;
}

export class MainMap {
  constructor(el, { onPinClick }) {
    const saved = loadView();
    this.map = L.map(el, { zoomControl: false, attributionControl: true })
      .setView(saved ? [saved.lat, saved.lng] : [51.1657, 10.4515], saved ? saved.zoom : 6);
    this.hadSavedView = !!saved;
    // Alles unten links stapeln (von oben: Zoom, Maßstab, Quellenangabe); rechts unten liegt der +-Knopf.
    this.map.attributionControl.setPosition('bottomleft');
    L.control.scale({ imperial: false, position: 'bottomleft' }).addTo(this.map);
    L.control.zoom({ position: 'bottomleft' }).addTo(this.map);
    this.baseLayers = addBaseLayers(this.map);
    this.pinLayer = L.layerGroup().addTo(this.map);
    this.markers = new Map();
    this.onPinClick = onPinClick;
    this.me = null;
    this.meAcc = null;
    this.map.on('moveend', () => {
      const c = this.map.getCenter();
      localStorage.setItem(VIEW_KEY, JSON.stringify({ lat: c.lat, lng: c.lng, zoom: this.map.getZoom() }));
    });
  }

  reloadTiles() {
    this.baseLayers.forEach((l) => this.map.removeLayer(l));
    this.baseLayers = addBaseLayers(this.map);
  }

  invalidate() {
    this.map.invalidateSize();
  }

  setPins(pins) {
    this.pinLayer.clearLayers();
    this.markers.clear();
    for (const p of pins) {
      const icon = L.divIcon({
        className: 'pin-icon',
        html: `<div class="pin-dot${p.dirty ? ' pin-dirty' : ''}" style="background:${pinColor(p)}"></div>`,
        iconSize: [26, 26],
        iconAnchor: [13, 26]
      });
      const m = L.marker([p.lat, p.lng], { icon, title: p.title || 'Ohne Titel' });
      m.bindTooltip(esc(p.title || 'Ohne Titel'), { direction: 'top', offset: [0, -24] });
      m.on('click', () => this.onPinClick(p.id));
      m.addTo(this.pinLayer);
      this.markers.set(p.id, m);
    }
  }

  fitPins(pins) {
    if (!pins.length) return false;
    const b = L.latLngBounds(pins.map((p) => [p.lat, p.lng]));
    this.map.fitBounds(b.pad(0.2), { maxZoom: 17 });
    return true;
  }

  focus(lat, lng, zoom = 18) {
    this.map.setView([lat, lng], Math.max(zoom, this.map.getZoom()));
  }

  setMyPosition(fix) {
    if (!fix) return;
    const ll = [fix.lat, fix.lng];
    if (!this.me) {
      this.meAcc = L.circle(ll, { radius: fix.accuracy, className: 'me-acc', interactive: false }).addTo(this.map);
      this.me = L.circleMarker(ll, { radius: 7, className: 'me-dot', interactive: false }).addTo(this.map);
    } else {
      this.me.setLatLng(ll);
      this.meAcc.setLatLng(ll).setRadius(fix.accuracy);
    }
  }

  bounds() {
    const b = this.map.getBounds();
    return { north: b.getNorth(), south: b.getSouth(), east: b.getEast(), west: b.getWest() };
  }

  zoom() {
    return this.map.getZoom();
  }
}

/** Karte mit Fadenkreuz in der Mitte zur Auswahl einer Position. */
export class PickerMap {
  constructor(el, lat, lng) {
    this.map = L.map(el, { zoomControl: true, attributionControl: true }).setView([lat, lng], 18);
    addBaseLayers(this.map);
  }
  center() {
    const c = this.map.getCenter();
    return { lat: c.lat, lng: c.lng };
  }
  destroy() {
    this.map.remove();
  }
}

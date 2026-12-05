// GPS-Position, Entfernung/Richtung und Kompass.

const R = 6371008.8; // mittlerer Erdradius in m
const toRad = (d) => (d * Math.PI) / 180;
const toDeg = (r) => (r * 180) / Math.PI;

export function distance(lat1, lng1, lat2, lng2) {
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

/** Anfangskurs von Punkt 1 nach Punkt 2 in Grad (0 = Nord, 90 = Ost). */
export function bearing(lat1, lng1, lat2, lng2) {
  const φ1 = toRad(lat1), φ2 = toRad(lat2), Δλ = toRad(lng2 - lng1);
  const y = Math.sin(Δλ) * Math.cos(φ2);
  const x = Math.cos(φ1) * Math.sin(φ2) - Math.sin(φ1) * Math.cos(φ2) * Math.cos(Δλ);
  return (toDeg(Math.atan2(y, x)) + 360) % 360;
}

const DIRS = ['N', 'NO', 'O', 'SO', 'S', 'SW', 'W', 'NW'];
export function cardinal(deg) {
  return DIRS[Math.round(deg / 45) % 8];
}

/* ---------------- GPS ---------------- */

let watchId = null;
let last = null;
let lastError = null;
const subs = new Set();

export function lastFix() {
  return last;
}

export function lastGeoError() {
  return lastError;
}

export function onPosition(fn) {
  subs.add(fn);
  if (last) fn(last);
  return () => subs.delete(fn);
}

export function startWatch() {
  if (watchId !== null || !('geolocation' in navigator)) return;
  watchId = navigator.geolocation.watchPosition(
    (pos) => {
      lastError = null;
      last = {
        lat: pos.coords.latitude,
        lng: pos.coords.longitude,
        accuracy: pos.coords.accuracy,
        time: pos.timestamp || Date.now()
      };
      for (const fn of subs) fn(last);
    },
    (err) => {
      lastError = err;
      for (const fn of subs) fn(last, err);
    },
    { enableHighAccuracy: true, maximumAge: 5000, timeout: 30000 }
  );
}

export function stopWatch() {
  if (watchId !== null) {
    navigator.geolocation.clearWatch(watchId);
    watchId = null;
  }
}

/**
 * Sammelt Messungen und bildet einen nach Genauigkeit gewichteten Mittelwert
 * (Gewicht 1/accuracy²). Messungen, die deutlich schlechter als die beste sind, fallen raus.
 */
export class PositionAverager {
  constructor(maxSamples = 30) {
    this.samples = [];
    this.maxSamples = maxSamples;
  }
  add(fix) {
    if (!fix || !isFinite(fix.accuracy)) return;
    const prev = this.samples[this.samples.length - 1];
    if (prev && prev.time === fix.time) return;
    this.samples.push(fix);
    if (this.samples.length > this.maxSamples) this.samples.shift();
  }
  reset() {
    this.samples = [];
  }
  result() {
    if (!this.samples.length) return null;
    const best = Math.min(...this.samples.map((s) => s.accuracy));
    const used = this.samples.filter((s) => s.accuracy <= best * 2);
    let sw = 0, lat = 0, lng = 0;
    for (const s of used) {
      const w = 1 / Math.max(s.accuracy, 1) ** 2;
      sw += w;
      lat += s.lat * w;
      lng += s.lng * w;
    }
    return { lat: lat / sw, lng: lng / sw, accuracy: best, count: used.length };
  }
}

/* ---------------- Kompass ---------------- */

let heading = null;
let compassOn = false;
const headingSubs = new Set();

function onOrientation(e) {
  let h = null;
  if (typeof e.webkitCompassHeading === 'number') h = e.webkitCompassHeading;           // iOS
  else if (e.absolute && typeof e.alpha === 'number') h = (360 - e.alpha) % 360;       // Android
  if (h === null) return;
  const screenAngle = (screen.orientation && screen.orientation.angle) || 0;
  heading = (h + screenAngle + 360) % 360;
  for (const fn of headingSubs) fn(heading);
}

/** Muss auf iOS aus einem Klick heraus aufgerufen werden (Berechtigungsabfrage). */
export async function startCompass() {
  if (compassOn) return true;
  if (typeof DeviceOrientationEvent === 'undefined') return false;
  if (typeof DeviceOrientationEvent.requestPermission === 'function') {
    const res = await DeviceOrientationEvent.requestPermission();
    if (res !== 'granted') return false;
  }
  window.addEventListener('deviceorientationabsolute', onOrientation);
  window.addEventListener('deviceorientation', onOrientation);
  compassOn = true;
  return true;
}

export function onHeading(fn) {
  headingSubs.add(fn);
  if (heading !== null) fn(heading);
  return () => headingSubs.delete(fn);
}

export function currentHeading() {
  return heading;
}

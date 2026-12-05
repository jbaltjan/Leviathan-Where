// Fotos werden vor dem Speichern verkleinert (lange Seite max. 1600 px, JPEG).
const MAX_SIDE = 1600;
const QUALITY = 0.72;
const THUMB_SIDE = 320;
const THUMB_QUALITY = 0.6;

function loadImage(blob) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Bild konnte nicht gelesen werden.')); };
    img.src = url;
  });
}

function render(img, maxSide, quality) {
  const w0 = img.naturalWidth, h0 = img.naturalHeight;
  const scale = Math.min(1, maxSide / Math.max(w0, h0));
  const w = Math.max(1, Math.round(w0 * scale));
  const h = Math.max(1, Math.round(h0 * scale));
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  ctx.drawImage(img, 0, 0, w, h);
  return new Promise((resolve, reject) => {
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('JPEG-Erzeugung fehlgeschlagen.'))), 'image/jpeg', quality);
  });
}

/** Datei aus Kamera/Galerie -> { data, thumb, type } (ArrayBuffers). */
export async function processImageFile(file) {
  const img = await loadImage(file);
  const full = await render(img, MAX_SIDE, QUALITY);
  const thumb = await render(img, THUMB_SIDE, THUMB_QUALITY);
  return { data: await full.arrayBuffer(), thumb: await thumb.arrayBuffer(), type: 'image/jpeg' };
}

/** Vom Server geladenes JPEG -> Vorschaubild erzeugen. */
export async function makeThumb(arrayBuffer, type = 'image/jpeg') {
  const img = await loadImage(new Blob([arrayBuffer], { type }));
  const thumb = await render(img, THUMB_SIDE, THUMB_QUALITY);
  return thumb.arrayBuffer();
}

// Cache für Object-URLs, damit Vorschaubilder nicht ständig neu erzeugt werden.
const urlCache = new Map();

export function cachedUrl(key, arrayBuffer, type = 'image/jpeg') {
  if (!arrayBuffer) return null;
  let url = urlCache.get(key);
  if (!url) {
    url = URL.createObjectURL(new Blob([arrayBuffer], { type }));
    urlCache.set(key, url);
  }
  return url;
}

export function dropCachedUrl(key) {
  const url = urlCache.get(key);
  if (url) {
    URL.revokeObjectURL(url);
    urlCache.delete(key);
  }
}

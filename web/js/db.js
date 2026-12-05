// Minimaler Promise-Wrapper um IndexedDB.
// Stores:
//   pins   { id, title, description, tags[], lat, lng, accuracy, photos[], createdBy, createdAt,
//            updatedBy, updatedAt, deleted, dirty }
//   photos { id, pinId, state: 'pending'|'synced'|'missing', data: ArrayBuffer, type }
//   thumbs { id, thumb: ArrayBuffer }   (getrennt, damit Listen nicht alle Vollbilder laden)
//   meta   key -> value

const DB_NAME = 'leviathan-where';
const DB_VERSION = 1;
let dbPromise = null;

function openDb() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('pins')) db.createObjectStore('pins', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('photos')) {
          const ps = db.createObjectStore('photos', { keyPath: 'id' });
          ps.createIndex('pinId', 'pinId');
          ps.createIndex('state', 'state');
        }
        if (!db.objectStoreNames.contains('thumbs')) db.createObjectStore('thumbs', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta');
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbPromise;
}

function reqP(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function store(name, mode = 'readonly') {
  const db = await openDb();
  return db.transaction(name, mode).objectStore(name);
}

export async function get(name, key) {
  return reqP((await store(name)).get(key));
}

export async function getAll(name) {
  return reqP((await store(name)).getAll());
}

export async function getAllByIndex(name, index, value) {
  return reqP((await store(name)).index(index).getAll(value));
}

export async function countByIndex(name, index, value) {
  return reqP((await store(name)).index(index).count(value));
}

export async function put(name, value) {
  return reqP((await store(name, 'readwrite')).put(value));
}

/** Mehrere Datensätze in einer Transaktion schreiben: alles oder nichts. ops: [{ store, value }] */
export async function putAll(ops) {
  const db = await openDb();
  const names = [...new Set(ops.map((o) => o.store))];
  return new Promise((resolve, reject) => {
    let tx = null;
    try {
      tx = db.transaction(names, 'readwrite');
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error || new DOMException('Transaktion abgebrochen', 'AbortError'));
      for (const o of ops) tx.objectStore(o.store).put(o.value);
    } catch (e) {
      try { tx?.abort(); } catch { /* schon beendet */ }
      reject(e);
    }
  });
}

export async function del(name, key) {
  return reqP((await store(name, 'readwrite')).delete(key));
}

export async function getMeta(key, fallback = null) {
  const v = await reqP((await store('meta')).get(key));
  return v === undefined ? fallback : v;
}

export async function setMeta(key, value) {
  return reqP((await store('meta', 'readwrite')).put(value, key));
}

export async function clearAll() {
  const db = await openDb();
  await Promise.all(['pins', 'photos', 'thumbs', 'meta'].map((n) =>
    reqP(db.transaction(n, 'readwrite').objectStore(n).clear())));
}

// Lokale Testumgebung:
//  - führt apps-script/Code.gs mit nachgebauten Google-Diensten (Sheets, Drive, …) aus
//  - simuliert die Apps-Script-Weiterleitung (POST -> 302 -> GET), wie sie Google macht
//  - liefert die Web-App aus web/ aus
//  - liefert Test-Kartenkacheln (CORS) aus
//
// Start:  node tools/mock-server.mjs   (Ports über WEB_PORT, API_PORT, TILE_PORT)

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/* ------------------------------------------------------------------ */
/* Nachbau der benötigten Apps-Script-Dienste                          */
/* ------------------------------------------------------------------ */

function createGoogleMocks({ maxRows = 5, maxCols = 20 } = {}) {
  const props = new Map();
  const log = [];

  class Range {
    constructor(sheet, row, col, nr, nc) {
      if (row < 1 || col < 1 || nr < 1 || nc < 1) throw new Error('Ungültiger Bereich');
      if (row + nr - 1 > sheet.maxRows || col + nc - 1 > sheet.maxCols) {
        throw new Error('The coordinates of the range are outside the dimensions of the sheet.');
      }
      Object.assign(this, { sheet, row, col, nr, nc });
    }
    getSheet() { return this.sheet; }
    getRow() { return this.row; }
    getNumRows() { return this.nr; }
    getValues() {
      const out = [];
      for (let r = 0; r < this.nr; r++) {
        const line = [];
        for (let c = 0; c < this.nc; c++) line.push(this.sheet.cell(this.row + r, this.col + c));
        out.push(line);
      }
      return out;
    }
    setValues(values) {
      if (values.length !== this.nr || values.some((l) => l.length !== this.nc)) {
        throw new Error(`Dimensionen passen nicht: ${values.length}x${values[0]?.length} vs ${this.nr}x${this.nc}`);
      }
      for (let r = 0; r < this.nr; r++) {
        for (let c = 0; c < this.nc; c++) this.sheet.setCell(this.row + r, this.col + c, values[r][c]);
      }
      return this;
    }
    setNumberFormat(fmt) {
      for (let r = 0; r < this.nr; r++) {
        for (let c = 0; c < this.nc; c++) this.sheet.formats.set(`${this.row + r}:${this.col + c}`, fmt);
      }
      return this;
    }
    setFontWeight() { return this; }
  }

  class Sheet {
    constructor(name) {
      this.name = name;
      this.cells = new Map();
      this.formats = new Map();
      this.maxRows = maxRows;
      this.maxCols = maxCols;
    }
    getName() { return this.name; }
    cell(r, c) { return this.cells.has(`${r}:${c}`) ? this.cells.get(`${r}:${c}`) : ''; }
    setCell(r, c, v) {
      // Ohne Klartext-Format wandelt Sheets zahlenartige Texte um – das simulieren wir grob.
      let value = v;
      if (this.formats.get(`${r}:${c}`) === '@') value = v === null || v === undefined ? '' : String(v);
      else if (typeof v === 'string' && /^-?\d+([.,]\d+)?$/.test(v)) value = Number(v.replace(',', '.'));
      if (value === '' || value === null || value === undefined) this.cells.delete(`${r}:${c}`);
      else this.cells.set(`${r}:${c}`, value);
    }
    getLastRow() { let m = 0; for (const k of this.cells.keys()) m = Math.max(m, Number(k.split(':')[0])); return m; }
    getLastColumn() { let m = 0; for (const k of this.cells.keys()) m = Math.max(m, Number(k.split(':')[1])); return m; }
    getMaxRows() { return this.maxRows; }
    getMaxColumns() { return this.maxCols; }
    insertRowsAfter(after, n) {
      if (after !== this.maxRows) throw new Error('Mock unterstützt nur Einfügen am Ende');
      this.maxRows += n;
    }
    insertColumnsAfter(after, n) {
      if (after !== this.maxCols) throw new Error('Mock unterstützt nur Einfügen am Ende');
      this.maxCols += n;
    }
    getRange(row, col, nr = 1, nc = 1) { return new Range(this, row, col, nr, nc); }
    setFrozenRows(n) { this.frozen = n; return this; }
    deleteRow(r) { return this.deleteRows(r, 1); }
    deleteRows(r, n) {
      if (r < 1 || n < 1 || r + n - 1 > this.maxRows) throw new Error('Ungültige Zeile');
      if (this.maxRows - n <= (this.frozen || 0)) throw new Error('Sorry, it is not possible to delete all non-frozen rows.');
      for (const m of [this.cells, this.formats]) {
        const moved = new Map();
        for (const [k, v] of m) {
          const [row, col] = k.split(':').map(Number);
          if (row < r) moved.set(k, v);
          else if (row >= r + n) moved.set(`${row - n}:${col}`, v);
        }
        m.clear();
        for (const [k, v] of moved) m.set(k, v);
      }
      this.maxRows -= n;
      return this;
    }
  }

  const sheets = new Map();
  const spreadsheet = {
    getId: () => 'mock-spreadsheet',
    getSheetByName: (n) => sheets.get(n) || null,
    insertSheet: (n) => { const s = new Sheet(n); sheets.set(n, s); return s; }
  };

  class MockBlob {
    constructor(bytes, type, name) { Object.assign(this, { bytes, type, name }); }
    getBytes() { return this.bytes; }
    getContentType() { return this.type; }
    getName() { return this.name; }
  }

  const folders = new Map();
  function makeFolder(name, parent = null) {
    const id = `folder-${folders.size + 1}`;
    const files = [];
    const folder = {
      name, files, parent,
      getId: () => id,
      getName: () => name,
      getUrl: () => `https://drive.google.com/drive/folders/${id}`,
      createFolder: (n) => makeFolder(n, folder),
      createFile: (blob) => {
        const file = {
          name: blob.getName(), blob, description: '',
          getId: () => `file-${files.length}`,
          getBlob: () => blob,
          setDescription(d) { this.description = d; return this; }
        };
        files.push(file);
        return file;
      },
      getFilesByName: (n) => {
        const list = files.filter((f) => f.name === n);
        let i = 0;
        return { hasNext: () => i < list.length, next: () => list[i++] };
      }
    };
    folders.set(id, folder);
    return folder;
  }

  // Die Tabelle liegt in einem (gemeinsamen) Ordner, nicht direkt in "Meine Ablage".
  const rootFolder = makeFolder('Meine Ablage');
  const sharedFolder = makeFolder('Gemeinsame Ablage');
  const iter = (list) => { let i = 0; return { hasNext: () => i < list.length, next: () => list[i++] }; };

  const toSigned = (buf) => Array.from(new Int8Array(buf.buffer, buf.byteOffset, buf.byteLength));
  const fromSigned = (arr) => Buffer.from(Int8Array.from(arr).buffer);

  const globals = {
    SpreadsheetApp: {
      getActiveSpreadsheet: () => spreadsheet,
      openById: (id) => { if (id !== 'mock-spreadsheet') throw new Error('unbekannte Tabelle'); return spreadsheet; }
    },
    PropertiesService: {
      getScriptProperties: () => ({
        getProperty: (k) => (props.has(k) ? props.get(k) : null),
        setProperty: (k, v) => { props.set(k, String(v)); }
      })
    },
    DriveApp: {
      createFolder: (n) => makeFolder(n, rootFolder),
      getRootFolder: () => rootFolder,
      getFileById: (id) => {
        if (id !== 'mock-spreadsheet') throw new Error('Datei fehlt');
        return { getParents: () => iter([sharedFolder]) };
      },
      getFolderById: (id) => { const f = folders.get(id); if (!f) throw new Error('Ordner fehlt'); return f; }
    },
    LockService: { getScriptLock: () => ({ waitLock() {}, releaseLock() {} }) },
    ContentService: {
      MimeType: { JSON: 'application/json' },
      createTextOutput: (s) => ({ getContent: () => s, setMimeType() { return this; } })
    },
    Utilities: {
      getUuid: () => crypto.randomUUID(),
      base64Decode: (s) => toSigned(Buffer.from(s, 'base64')),
      base64Encode: (bytes) => fromSigned(bytes).toString('base64'),
      newBlob: (bytes, type, name) => new MockBlob(bytes, type, name)
    },
    Logger: { log: (m) => log.push(String(m)) }
  };

  return { globals, sheets, folders, props, log };
}

export function loadAppsScript(opts) {
  const mocks = createGoogleMocks(opts);
  const code = fs.readFileSync(path.join(ROOT, 'apps-script/Code.gs'), 'utf8');
  const context = vm.createContext({ ...mocks.globals, console, Date, JSON, Math, Number, String });
  vm.runInContext(code, context, { filename: 'Code.gs' });
  return { context, ...mocks };
}

/* ------------------------------------------------------------------ */
/* PNG-Testkachel                                                      */
/* ------------------------------------------------------------------ */

export function makePng(size, rgb, height = size) {
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32(td));
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(size * 3).map((_, i) => rgb[i % 3])]);
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))
  ]);
}

/* ------------------------------------------------------------------ */
/* Server                                                              */
/* ------------------------------------------------------------------ */

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.png': 'image/png', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml'
};

export async function start({ webPort = 8080, apiPort = 8081, tilePort = 8082, maxRows = 5 } = {}) {
  const gas = loadAppsScript({ maxRows });
  gas.context.setup();
  const key = gas.props.get('GROUP_KEY');
  const echo = new Map();
  const stats = { posts: 0, tiles: 0 };
  const down = { web: false, api: false, tiles: false };
  // Simuliert Funkloch: Verbindung wird hart getrennt (wie ohne Netz).
  const guard = (name, handler) => (req, res) => {
    if (down[name]) { req.socket.destroy(); return; }
    handler(req, res);
  };

  const api = http.createServer(guard('api', (req, res) => {
    const cors = { 'Access-Control-Allow-Origin': '*' };
    const url = new URL(req.url, `http://localhost:${apiPort}`);
    if (req.method === 'POST' && url.pathname === '/exec') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        stats.posts++;
        const out = gas.context.doPost({ postData: { contents: body, type: req.headers['content-type'] } });
        const id = crypto.randomUUID();
        echo.set(id, out.getContent());
        // wie Google: Antwort liegt hinter einer Weiterleitung
        res.writeHead(302, { ...cors, Location: `http://localhost:${apiPort}/echo?id=${id}` });
        res.end();
      });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/echo') {
      const content = echo.get(url.searchParams.get('id'));
      echo.delete(url.searchParams.get('id'));
      res.writeHead(content ? 200 : 404, { ...cors, 'Content-Type': 'application/json' });
      res.end(content || '');
      return;
    }
    if (req.method === 'GET' && url.pathname === '/exec') {
      res.writeHead(200, { ...cors, 'Content-Type': 'application/json' });
      res.end(gas.context.doGet().getContent());
      return;
    }
    res.writeHead(404, cors);
    res.end();
  }));

  const web = http.createServer(guard('web', (req, res) => {
    const url = new URL(req.url, `http://localhost:${webPort}`);
    let file = path.join(ROOT, 'web', decodeURIComponent(url.pathname));
    if (!file.startsWith(path.join(ROOT, 'web'))) { res.writeHead(403); res.end(); return; }
    if (fs.existsSync(file) && fs.statSync(file).isDirectory()) file = path.join(file, 'index.html');
    if (!fs.existsSync(file)) { res.writeHead(404); res.end('not found'); return; }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    fs.createReadStream(file).pipe(res);
  }));

  const tilePng = makePng(256, [200, 220, 190]);
  const tiles = http.createServer(guard('tiles', (req, res) => {
    if (/^\/\d+\/\d+\/\d+\.png$/.test(req.url)) {
      stats.tiles++;
      res.writeHead(200, { 'Content-Type': 'image/png', 'Access-Control-Allow-Origin': '*' });
      res.end(tilePng);
    } else {
      res.writeHead(404); res.end();
    }
  }));

  await Promise.all([
    new Promise((r) => api.listen(apiPort, r)),
    new Promise((r) => web.listen(webPort, r)),
    new Promise((r) => tiles.listen(tilePort, r))
  ]);

  return {
    key,
    apiUrl: `http://localhost:${apiPort}/exec`,
    webUrl: `http://localhost:${webPort}/`,
    tileUrl: `http://localhost:${tilePort}/{z}/{x}/{y}.png`,
    gas,
    stats,
    /** Datenzeilen des Blatts "Pins" als Objekte */
    rows() {
      const sh = gas.sheets.get('Pins');
      const values = sh.getRange(1, 1, Math.max(sh.getLastRow(), 1), sh.getLastColumn()).getValues();
      const [head, ...data] = values;
      return data.map((r) => Object.fromEntries(head.map((h, i) => [h, r[i]])));
    },
    driveFiles() {
      return [...gas.folders.values()].flatMap((f) => f.files.map((x) => ({ name: x.name, bytes: x.blob.bytes.length })));
    },
    /** Zelle so ändern, als hätte jemand in der Tabelle getippt (inkl. onEdit-Trigger). */
    editCell(rowIndex, header, value) {
      const sh = gas.sheets.get('Pins');
      const head = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0];
      const col = head.indexOf(header) + 1;
      const range = sh.getRange(rowIndex + 2, col, 1, 1);
      range.setValues([[value]]);
      gas.context.onEdit({ range });
    },
    setDown(flag) { down.web = down.api = down.tiles = flag; },
    close() {
      for (const s of [api, web, tiles]) { s.closeAllConnections?.(); s.close(); }
    }
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const env = process.env;
  const srv = await start({
    webPort: Number(env.WEB_PORT || 8080), apiPort: Number(env.API_PORT || 8081), tilePort: Number(env.TILE_PORT || 8082)
  });
  console.log(`Web-App:     ${srv.webUrl}`);
  console.log(`API (Mock):  ${srv.apiUrl}`);
  console.log(`Schlüssel:   ${srv.key}`);
  console.log(`Kacheln:     ${srv.tileUrl}`);
}

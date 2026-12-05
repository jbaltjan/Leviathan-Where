/**
 * Leviathan Where – Backend als Google Apps Script.
 *
 * Speichert Pins in der Tabelle (Blatt "Pins") und Fotos in einem Drive-Ordner.
 * Einrichtung: siehe README.md im Repository.
 *
 * Alle Werte im Blatt "Pins" werden als Klartext gespeichert (Zahlenformat "@"),
 * damit Google Sheets nichts in Datumsangaben, Zahlen oder Formeln umwandelt.
 */

var SHEET_NAME = 'Pins';
var HEADERS = [
  'id', 'title', 'description', 'tags', 'lat', 'lng', 'accuracy', 'photos',
  'createdBy', 'createdAt', 'updatedBy', 'updatedAt', 'deleted', 'serverTime', 'maps', 'events'
];
var API_VERSION = 4; // 2: Veranstaltungen, 3: Label-Farben, 4: Sync-Überlappung
// Der Sync-Cursor (serverNow) wird so weit zurückgesetzt, damit Änderungen, die zeitgleich mit einem
// Sync entstehen (Bearbeitung in der Tabelle, minimal abweichende Server-Uhren), nicht verloren gehen.
// Folge: Änderungen der letzten 2 Minuten werden erneut geschickt; die App erkennt sie als bekannt.
var SYNC_OVERLAP_MS = 2 * 60 * 1000;
var LABEL_SHEET = 'Labels';
var LABEL_HEADERS = ['label', 'color', 'since'];
// Muss mit web/js/colors.js übereinstimmen (wird getestet).
var PALETTE = [
  '#e6194b', '#3cb44b', '#4363d8', '#f58231', '#911eb4', '#42d4f4',
  '#f032e6', '#bfef45', '#fabed4', '#469990', '#9a6324', '#dcbeff'
];
var COLOR_PATTERN = /^#[0-9a-fA-F]{6}$/;
var MAX_PHOTO_BYTES = 8 * 1024 * 1024;
var ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;

/* ------------------------------------------------------------------ */
/* Einmalige Einrichtung – im Apps-Script-Editor ausführen.            */
/* ------------------------------------------------------------------ */

function setup() {
  var props = PropertiesService.getScriptProperties();
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  props.setProperty('SPREADSHEET_ID', ss.getId());

  var sheet = ss.getSheetByName(SHEET_NAME) || ss.insertSheet(SHEET_NAME);
  ensureHeaders_(sheet);
  sheet.setFrozenRows(1);

  if (!props.getProperty('FOLDER_ID')) {
    // Neben der Tabelle anlegen, damit Fotos im selben (z. B. gemeinsamen) Bereich liegen.
    var folder = parentFolderOf_(ss.getId()).createFolder('Leviathan Where – Fotos');
    props.setProperty('FOLDER_ID', folder.getId());
  }
  if (!props.getProperty('GROUP_KEY')) {
    props.setProperty('GROUP_KEY', Utilities.getUuid().replace(/-/g, ''));
  }
  Logger.log('Einrichtung fertig.');
  Logger.log('Gruppenschlüssel: ' + props.getProperty('GROUP_KEY'));
  var photoFolder = DriveApp.getFolderById(props.getProperty('FOLDER_ID'));
  Logger.log('Foto-Ordner: ' + photoFolder.getName() + ' – ' + photoFolder.getUrl());
}

/** Ordner, in dem die Datei liegt; ersatzweise "Meine Ablage". */
function parentFolderOf_(fileId) {
  try {
    var parents = DriveApp.getFileById(fileId).getParents();
    if (parents.hasNext()) return parents.next();
  } catch (e) {
    Logger.log('Übergeordneter Ordner nicht ermittelbar: ' + e);
  }
  return DriveApp.getRootFolder();
}

/** Erzeugt einen neuen Gruppenschlüssel (alte Einladungslinks werden ungültig). */
function rotateKey() {
  var props = PropertiesService.getScriptProperties();
  props.setProperty('GROUP_KEY', Utilities.getUuid().replace(/-/g, ''));
  Logger.log('Neuer Gruppenschlüssel: ' + props.getProperty('GROUP_KEY'));
}

/* ------------------------------------------------------------------ */
/* Web-App-Endpunkte                                                   */
/* ------------------------------------------------------------------ */

function doGet() {
  return json_({ ok: true, service: 'leviathan-where', version: API_VERSION });
}

function doPost(e) {
  var req;
  try {
    req = JSON.parse(e.postData.contents);
  } catch (err) {
    return json_({ ok: false, error: 'bad_request' });
  }
  var props = PropertiesService.getScriptProperties();
  var groupKey = props.getProperty('GROUP_KEY');
  if (!groupKey || !req || req.key !== groupKey) {
    return json_({ ok: false, error: 'unauthorized' });
  }
  try {
    switch (req.action) {
      case 'ping': return json_({ ok: true, version: API_VERSION });
      case 'sync': return json_(handleSync_(req));
      case 'uploadPhoto': return json_(handleUploadPhoto_(req));
      case 'getPhoto': return json_(handleGetPhoto_(req));
      default: return json_({ ok: false, error: 'unknown_action' });
    }
  } catch (err) {
    return json_({ ok: false, error: String((err && err.message) || err) });
  }
}

/**
 * Manuelle Änderungen in der Tabelle sollen auch in den Apps ankommen:
 * Bei Bearbeitung einer Datenzeile werden updatedAt und serverTime gesetzt.
 */
function onEdit(e) {
  if (!e || !e.range) return;
  var sheet = e.range.getSheet();
  if (sheet.getName() !== SHEET_NAME) return;
  var firstRow = e.range.getRow();
  var lastRow = firstRow + e.range.getNumRows() - 1;
  if (lastRow < 2) return;
  var cols = headerMap_(sheet);
  if (cols.updatedAt === undefined || cols.serverTime === undefined) return;
  var now = String(Date.now());
  for (var r = Math.max(firstRow, 2); r <= lastRow; r++) {
    sheet.getRange(r, cols.updatedAt + 1, 1, 1).setValues([[now]]);
    sheet.getRange(r, cols.serverTime + 1, 1, 1).setValues([[now]]);
    if (cols.updatedBy !== undefined) {
      sheet.getRange(r, cols.updatedBy + 1, 1, 1).setValues([['Tabelle']]);
    }
  }
}

/* ------------------------------------------------------------------ */
/* Sync                                                                */
/* ------------------------------------------------------------------ */

/**
 * Anfrage:  { since: Zahl (serverTime der letzten Sync), changes: [Pin, ...] }
 * Antwort:  { ok, version, serverNow (= Cursor für die nächste Anfrage), pins: [Pin, ...], labelColors }
 * Konfliktregel: pro Pin gewinnt der höhere updatedAt-Wert.
 * Die Antwort enthält alle Pins mit serverTime >= since sowie den aktuellen
 * Serverstand jedes gesendeten Pins.
 */
function handleSync_(req) {
  var since = Number(req.since) || 0;
  var changes = Array.isArray(req.changes) ? req.changes : [];

  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    var ss = getSpreadsheet_();
    var sheet = getSheet_(ss);
    var cols = headerMap_(sheet);
    var width = sheet.getLastColumn();
    var lastRow = sheet.getLastRow();
    var values = lastRow > 1 ? sheet.getRange(2, 1, lastRow - 1, width).getValues() : [];

    var rowById = {};
    for (var i = 0; i < values.length; i++) {
      var id = String(values[i][cols.id] || '');
      if (id) rowById[id] = i;
    }

    var now = Date.now();
    var touched = {};
    var firstNew = values.length;   // ab diesem Index: neue, noch nicht geschriebene Zeilen
    var changedExisting = {};

    for (var c = 0; c < changes.length; c++) {
      var pin = sanitizePin_(changes[c]);
      if (!pin) continue;
      touched[pin.id] = true;
      var idx = rowById[pin.id];
      if (idx === undefined) {
        var row = emptyRow_(width);
        writePinToRow_(row, cols, pin, now);
        values.push(row);
        rowById[pin.id] = values.length - 1;
      } else if (pin.updatedAt > rowToPin_(values[idx], cols).updatedAt) {
        writePinToRow_(values[idx], cols, pin, now);
        if (idx < firstNew) changedExisting[idx] = true;
      }
    }

    for (var k in changedExisting) {
      var rowIdx = Number(k);
      writeRows_(sheet, rowIdx + 2, [values[rowIdx]]);
    }
    if (values.length > firstNew) {
      writeRows_(sheet, firstNew + 2, values.slice(firstNew));
    }

    var out = [];
    var all = [];
    for (var j = 0; j < values.length; j++) {
      var p = rowToPin_(values[j], cols);
      if (!p.id) continue;
      all.push(p);
      if (p.serverTime >= since || touched[p.id]) out.push(p);
    }
    var result = { ok: true, version: API_VERSION, serverNow: now - SYNC_OVERLAP_MS, pins: out };
    // Ein Problem mit den Label-Farben darf den Sync der Pins nicht verhindern.
    // Ohne labelColors behält die App die zuletzt bekannten Farben.
    try {
      result.labelColors = updateLabelColors_(ss, all, now);
    } catch (err) {
      Logger.log('Label-Farben nicht aktualisiert: ' + err);
    }
    return result;
  } finally {
    lock.releaseLock();
  }
}

function sanitizePin_(p) {
  if (!p || typeof p !== 'object') return null;
  var id = String(p.id || '');
  if (!ID_PATTERN.test(id)) return null;
  var lat = Number(p.lat), lng = Number(p.lng);
  if (!isFinite(lat) || !isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
  var tags = Array.isArray(p.tags) ? p.tags : [];
  var photos = Array.isArray(p.photos) ? p.photos : [];
  var cleanList = function (list, max, count) {
    return list.map(function (t) { return str_(t, max).replace(/,/g, ' ').replace(/\s+/g, ' ').trim(); })
      .filter(function (t) { return t; }).slice(0, count);
  };
  return {
    id: id,
    title: str_(p.title, 200),
    description: str_(p.description, 5000),
    tags: cleanList(tags, 50, 30),
    // null = Feld fehlt (ältere App-Version) -> vorhandene Zuordnung nicht überschreiben
    events: Array.isArray(p.events) ? cleanList(p.events, 80, 30) : null,
    lat: lat,
    lng: lng,
    accuracy: isFinite(Number(p.accuracy)) ? Math.round(Number(p.accuracy) * 10) / 10 : '',
    photos: photos.map(String).filter(function (x) { return ID_PATTERN.test(x); }).slice(0, 20),
    createdBy: str_(p.createdBy, 60),
    createdAt: Number(p.createdAt) || 0,
    updatedBy: str_(p.updatedBy, 60),
    updatedAt: Number(p.updatedAt) || 0,
    deleted: !!p.deleted
  };
}

function writePinToRow_(row, cols, pin, serverTime) {
  set_(row, cols.id, pin.id);
  set_(row, cols.title, pin.title);
  set_(row, cols.description, pin.description);
  set_(row, cols.tags, pin.tags.join(', '));
  set_(row, cols.lat, String(pin.lat));
  set_(row, cols.lng, String(pin.lng));
  set_(row, cols.accuracy, String(pin.accuracy));
  set_(row, cols.photos, pin.photos.join(','));
  set_(row, cols.createdBy, pin.createdBy);
  set_(row, cols.createdAt, String(pin.createdAt));
  set_(row, cols.updatedBy, pin.updatedBy);
  set_(row, cols.updatedAt, String(pin.updatedAt));
  set_(row, cols.deleted, pin.deleted ? '1' : '');
  set_(row, cols.serverTime, String(serverTime));
  set_(row, cols.maps, 'https://www.google.com/maps?q=' + pin.lat + ',' + pin.lng);
  if (pin.events !== null) set_(row, cols.events, pin.events.join(', '));
}

function rowToPin_(row, cols) {
  var get = function (name) {
    var i = cols[name];
    if (i === undefined) return '';
    var v = row[i];
    if (v === null || v === undefined) return '';
    if (v instanceof Date) return String(v.getTime());
    return String(v);
  };
  var num = function (name) {
    var s = get(name).replace(',', '.');
    var n = Number(s);
    return s === '' || !isFinite(n) ? 0 : n;
  };
  var acc = get('accuracy');
  var deleted = get('deleted').toLowerCase();
  return {
    id: get('id'),
    title: get('title'),
    description: get('description'),
    tags: splitList_(get('tags')),
    events: splitList_(get('events')),
    lat: num('lat'),
    lng: num('lng'),
    accuracy: acc === '' ? null : num('accuracy'),
    photos: splitList_(get('photos')),
    createdBy: get('createdBy'),
    createdAt: num('createdAt'),
    updatedBy: get('updatedBy'),
    updatedAt: num('updatedAt'),
    deleted: deleted === '1' || deleted === 'true' || deleted === 'ja' || deleted === 'x',
    serverTime: num('serverTime')
  };
}

/* ------------------------------------------------------------------ */
/* Label-Farben                                                        */
/* ------------------------------------------------------------------ */

/**
 * Jedes Label bekommt beim ersten Auftauchen einmal eine Farbe, die im Blatt "Labels" gespeichert
 * wird und sich danach nicht mehr ändert. Nur wenn ein Label in keinem Pin mehr vorkommt, wird es
 * entfernt und seine Farbe frei. Farben können im Blatt von Hand geändert werden (#rrggbb).
 * Neue Labels: Wunschfarbe aus dem Namen (Hash), ist sie belegt, die nächste freie.
 * Reihenfolge neuer Labels: zuerst solche an erster Stelle eines Pins, dann ältere zuerst
 * (entspricht der bisherigen Berechnung in der App, damit beim Umstieg nichts springt).
 */
function updateLabelColors_(ss, pins, now) {
  // Object.create(null): Labels wie "constructor" oder "__proto__" sind sonst schon "vorhanden".
  var firstSeen = Object.create(null), primary = Object.create(null);
  pins.forEach(function (p) {
    if (p.deleted) return;
    p.tags.forEach(function (t, i) {
      if (!(t in firstSeen) || p.createdAt < firstSeen[t]) firstSeen[t] = p.createdAt;
      if (i === 0) primary[t] = true;
    });
  });

  var sheet = ss.getSheetByName(LABEL_SHEET);
  if (!sheet) {
    sheet = ss.insertSheet(LABEL_SHEET);
    sheet.getRange(1, 1, sheet.getMaxRows(), LABEL_HEADERS.length).setNumberFormat('@');
    sheet.getRange(1, 1, 1, LABEL_HEADERS.length).setValues([LABEL_HEADERS]).setFontWeight('bold');
    sheet.setFrozenRows(1);
  }
  var lastRow = sheet.getLastRow();
  var rows = lastRow > 1 ? sheet.getRange(2, 1, lastRow - 1, LABEL_HEADERS.length).getValues() : [];

  // Zeilen werden nur einzeln geändert, gelöscht oder angehängt, damit eigene Spalten
  // (z. B. Notizen in Spalte D) bei ihrem Label bleiben.
  var map = Object.create(null), used = Object.create(null), seen = Object.create(null);
  var toDelete = [], toFix = Object.create(null);
  rows.forEach(function (r, i) {
    var rowNo = i + 2;
    var label = String(r[0]).trim();
    if (!label) return;                                                       // leere Zeile
    if (label in seen || !(label in firstSeen)) { toDelete.push(rowNo); return; } // doppelt / nicht mehr benutzt
    seen[label] = true;
    var color = String(r[1]).trim();
    if (!COLOR_PATTERN.test(color)) { toFix[label] = rowNo; return; }          // ungültig -> neu vergeben
    map[label] = color;
    used[color.toLowerCase()] = true;
  });

  var byAge = function (a, b) { return firstSeen[a] - firstSeen[b] || (a < b ? -1 : a > b ? 1 : 0); };
  var fresh = Object.keys(firstSeen).filter(function (t) { return !(t in map); });
  var order = fresh.filter(function (t) { return primary[t]; }).sort(byAge)
    .concat(fresh.filter(function (t) { return !primary[t]; }).sort(byAge));
  var append = [];
  order.forEach(function (t) {
    var color = freeColor_(t, used);
    used[color] = true;
    map[t] = color;
    if (t in toFix) sheet.getRange(toFix[t], 2, 1, 1).setNumberFormat('@').setValues([[color]]);
    else append.push([t, color, String(now)]);
  });

  if (toDelete.length) {
    // Sheets erlaubt nicht, alle nicht fixierten Zeilen zu löschen.
    if (sheet.getMaxRows() - 1 <= toDelete.length) sheet.insertRowsAfter(sheet.getMaxRows(), 1);
    for (var d = toDelete.length - 1; d >= 0; d--) sheet.deleteRow(toDelete[d]);
  }
  if (append.length) writeRows_(sheet, sheet.getLastRow() + 1, append);
  return map;
}

function hashIndex_(tag) {
  var h = 2166136261; // FNV-1a über Unicode-Codepunkte, wie in der App
  for (var i = 0; i < tag.length; i++) {
    var cp = tag.codePointAt(i);
    if (cp > 0xffff) i++;
    h ^= cp;
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) % PALETTE.length;
}

function freeColor_(tag, used) {
  var start = hashIndex_(tag);
  for (var i = 0; i < PALETTE.length; i++) {
    var c = PALETTE[(start + i) % PALETTE.length];
    if (!used[c]) return c;
  }
  return PALETTE[start]; // mehr als 12 Labels: Wiederholung unvermeidbar
}

/* ------------------------------------------------------------------ */
/* Fotos                                                               */
/* ------------------------------------------------------------------ */

function handleUploadPhoto_(req) {
  var id = String(req.id || '');
  if (!ID_PATTERN.test(id)) return { ok: false, error: 'bad_id' };
  if (req.mime !== 'image/jpeg') return { ok: false, error: 'bad_mime' };
  var folder = getFolder_();
  var name = id + '.jpg';
  if (folder.getFilesByName(name).hasNext()) return { ok: true, existed: true };
  var bytes = Utilities.base64Decode(String(req.data || ''));
  if (!bytes.length || bytes.length > MAX_PHOTO_BYTES) return { ok: false, error: 'bad_size' };
  var file = folder.createFile(Utilities.newBlob(bytes, 'image/jpeg', name));
  if (req.pinId) file.setDescription('Pin ' + String(req.pinId).slice(0, 64));
  return { ok: true };
}

function handleGetPhoto_(req) {
  var id = String(req.id || '');
  if (!ID_PATTERN.test(id)) return { ok: false, error: 'bad_id' };
  var files = getFolder_().getFilesByName(id + '.jpg');
  if (!files.hasNext()) return { ok: false, error: 'not_found' };
  var blob = files.next().getBlob();
  return { ok: true, id: id, mime: blob.getContentType(), data: Utilities.base64Encode(blob.getBytes()) };
}

/* ------------------------------------------------------------------ */
/* Hilfsfunktionen                                                     */
/* ------------------------------------------------------------------ */

function getSpreadsheet_() {
  var ssId = PropertiesService.getScriptProperties().getProperty('SPREADSHEET_ID');
  return ssId ? SpreadsheetApp.openById(ssId) : SpreadsheetApp.getActiveSpreadsheet();
}

function getSheet_(ss) {
  var sheet = (ss || getSpreadsheet_()).getSheetByName(SHEET_NAME);
  if (!sheet) throw new Error('not_set_up');
  ensureHeaders_(sheet);
  return sheet;
}

function getFolder_() {
  var id = PropertiesService.getScriptProperties().getProperty('FOLDER_ID');
  if (!id) throw new Error('not_set_up');
  return DriveApp.getFolderById(id);
}

/** Legt fehlende Spalten am Ende an. Eigene Zusatzspalten bleiben erhalten. */
function ensureHeaders_(sheet) {
  var width = Math.max(sheet.getLastColumn(), 1);
  var current = sheet.getLastRow() >= 1 ? sheet.getRange(1, 1, 1, width).getValues()[0] : [];
  var names = current.map(function (h) { return String(h).trim(); });
  var missing = HEADERS.filter(function (h) { return names.indexOf(h) === -1; });
  if (!missing.length) return;
  var start = names.filter(function (n) { return n; }).length === 0 ? 1 : sheet.getLastColumn() + 1;
  var needed = start + missing.length - 1;
  if (needed > sheet.getMaxColumns()) {
    sheet.insertColumnsAfter(sheet.getMaxColumns(), needed - sheet.getMaxColumns());
  }
  sheet.getRange(1, start, 1, missing.length).setValues([missing]);
  sheet.getRange(1, 1, 1, needed).setFontWeight('bold');
  sheet.getRange(1, 1, sheet.getMaxRows(), needed).setNumberFormat('@');
}

function headerMap_(sheet) {
  var width = sheet.getLastColumn();
  var head = sheet.getRange(1, 1, 1, width).getValues()[0];
  var map = {};
  for (var i = 0; i < head.length; i++) {
    var name = String(head[i]).trim();
    if (name && map[name] === undefined) map[name] = i;
  }
  return map;
}

function writeRows_(sheet, startRow, rows) {
  if (!rows.length) return;
  var endRow = startRow + rows.length - 1;
  if (endRow > sheet.getMaxRows()) {
    sheet.insertRowsAfter(sheet.getMaxRows(), endRow - sheet.getMaxRows());
  }
  var range = sheet.getRange(startRow, 1, rows.length, rows[0].length);
  range.setNumberFormat('@');
  range.setValues(rows);
}

function emptyRow_(width) {
  var row = [];
  for (var i = 0; i < width; i++) row.push('');
  return row;
}

function set_(row, idx, value) {
  if (idx !== undefined) row[idx] = value;
}

function str_(v, max) {
  return v === null || v === undefined ? '' : String(v).slice(0, max);
}

function splitList_(s) {
  return s.split(',').map(function (x) { return x.trim(); }).filter(function (x) { return x; });
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

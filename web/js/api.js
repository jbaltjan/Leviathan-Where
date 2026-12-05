import { getSettings } from './settings.js';

export class ApiError extends Error {
  constructor(code, message) {
    super(message || code);
    this.code = code;
  }
  get isNetwork() {
    return this.code === 'network' || this.code === 'timeout';
  }
}

const MESSAGES = {
  unauthorized: 'Gruppenschlüssel ist falsch.',
  not_set_up: 'Server ist nicht eingerichtet (setup() im Apps Script ausführen).',
  network: 'Keine Verbindung zum Server.',
  timeout: 'Server antwortet nicht (Zeitüberschreitung).',
  invalid_response: 'Ungültige Server-Antwort. Ist die Web-App für „Jeder“ freigegeben?',
  not_configured: 'Keine Gruppe eingerichtet.',
  outdated_backend: 'Backend-Skript ist veraltet: Code.gs im Apps Script aktualisieren und als neue Version bereitstellen (siehe README).'
};

export function errorMessage(err) {
  if (err instanceof ApiError) return MESSAGES[err.code] || `Serverfehler: ${err.message}`;
  return String(err?.message || err);
}

export async function call(action, payload = {}, timeoutMs = 30000, override = null) {
  const s = override || getSettings();
  if (!s.apiUrl || !s.key) throw new ApiError('not_configured');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  let res;
  try {
    // text/plain vermeidet einen CORS-Preflight, den Apps Script nicht beantwortet.
    res = await fetch(s.apiUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ ...payload, action, key: s.key }),
      redirect: 'follow',
      cache: 'no-store',
      signal: ctrl.signal
    });
  } catch (e) {
    throw new ApiError(e.name === 'AbortError' ? 'timeout' : 'network');
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok) throw new ApiError(`http_${res.status}`, `HTTP ${res.status}`);
  let data;
  try {
    data = JSON.parse(await res.text());
  } catch {
    throw new ApiError('invalid_response');
  }
  if (!data.ok) throw new ApiError(data.error || 'unknown', data.error);
  return data;
}

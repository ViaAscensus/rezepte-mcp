// Eigenes PocketBase-Konto fuer diesen Dienst (api_clients), getrennt von
// leitstand-mcp und von dem Konto, das ascensus-homepage/tools/*.py per
// PB_TOKEN verwenden. Instanz-Eigenheit: der Token geht PUR in den
// Authorization-Header, ohne "Bearer"-Praefix.
const PB_URL = process.env.PB_URL || 'https://pb.ascensus.fit';
const PB_EMAIL = process.env.PB_API_CLIENTS_EMAIL;
const PB_PASSWORD = process.env.PB_API_CLIENTS_PASSWORD;

if (!PB_EMAIL || !PB_PASSWORD) {
  throw new Error('PB_API_CLIENTS_EMAIL / PB_API_CLIENTS_PASSWORD müssen als Umgebungsvariablen gesetzt sein.');
}

let cachedToken = null;
let cachedTokenAt = 0;
const TOKEN_MAX_AGE_MS = 60 * 60 * 1000;

async function authenticate() {
  const res = await fetch(`${PB_URL}/api/collections/api_clients/auth-with-password`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ identity: PB_EMAIL, password: PB_PASSWORD }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`PocketBase-Login fehlgeschlagen (${res.status}): ${body}`);
  }
  const data = await res.json();
  cachedToken = data.token;
  cachedTokenAt = Date.now();
  return cachedToken;
}

async function getToken() {
  if (!cachedToken || Date.now() - cachedTokenAt > TOKEN_MAX_AGE_MS) {
    await authenticate();
  }
  return cachedToken;
}

async function pbFetch(path, options = {}, retrying = false) {
  const token = await getToken();
  const res = await fetch(`${PB_URL}${path}`, {
    ...options,
    headers: {
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      Authorization: token,
      ...(options.headers || {}),
    },
  });

  if (res.status === 401 && !retrying) {
    cachedToken = null;
    return pbFetch(path, options, true);
  }

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`PocketBase ${options.method || 'GET'} ${path} -> ${res.status}: ${body}`);
  }

  if (res.status === 204) return null;
  return res.json();
}

async function pbFetchBinary(path) {
  const token = await getToken();
  const res = await fetch(`${PB_URL}${path}`, { headers: { Authorization: token } });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`PocketBase GET ${path} -> ${res.status}: ${body}`);
  }
  const contentType = res.headers.get('content-type') || 'application/octet-stream';
  const buffer = Buffer.from(await res.arrayBuffer());
  return { buffer, contentType };
}

async function pbAll(collection, filter) {
  const out = [];
  let page = 1;
  for (;;) {
    const q = new URLSearchParams({ perPage: '500', page: String(page) });
    if (filter) q.set('filter', filter);
    const data = await pbFetch(`/api/collections/${collection}/records?${q}`);
    out.push(...data.items);
    if (page >= data.totalPages) break;
    page += 1;
  }
  return out;
}

// Der Token, den tools/*.py (im Klon) als PB_TOKEN erwarten - dieselbe
// Anmeldung, dieselbe "pur, ohne Bearer"-Regel.
async function getPbTokenForScripts() {
  return getToken();
}

function nowIso() {
  return new Date().toISOString();
}

export { PB_URL, pbFetch, pbFetchBinary, pbAll, getPbTokenForScripts, nowIso };

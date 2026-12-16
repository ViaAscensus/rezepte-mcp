// Lokaler Probelauf ohne Netzwerk: Mock-PocketBase auf localhost, Server als
// Kindprozess. Deckt die BAUAUFTRAG-Tests 1, 3 und 4 (Teil 1) ab: healthz,
// falscher Pfad -> 404, Secret nicht im Log, echter MCP-Handshake, alle
// Werkzeuge sichtbar, trocken=true schreibt nichts, falscher Alt-Wert wird
// abgelehnt. Tests mit echten Sperren/Merge/Dateigrenze brauchen die echte
// Umgebung (Repo-Push, GitHub-API) und sind hier bewusst nicht enthalten.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const MCP_SECRET = 'test-secret-nicht-geheim';
const PORT = 3977;
const PB_PORT = 3978;

let pbServer;
let serverProc;
let serverLog = '';
const patchCalls = [];
const postCalls = [];

const TEST_REZEPT = {
  id: 'rez1',
  name: 'Testrezept',
  kategorie: 'Test',
  portionen: 2,
  zeit_zubereitung: 5,
  zeit_gesamt: 10,
  kcal: 500,
  eiweiss: 30,
  kohlenhydrate: 40,
  fett: 15,
  ballaststoffe: 0,
  allergene: '',
  tags: [],
  status: 'neu',
};

function json(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(data);
}

before(async () => {
  pbServer = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const url = req.url;
      if (url === '/api/collections/api_clients/auth-with-password' && req.method === 'POST') {
        return json(res, 200, { token: 'TESTTOKEN', record: { id: 'acc1' } });
      }
      if (url === '/api/collections/rezepte/records/rez1' && req.method === 'GET') {
        return json(res, 200, TEST_REZEPT);
      }
      if (url === '/api/collections/rezepte/records/rez1' && req.method === 'PATCH') {
        patchCalls.push({ url, body: body ? JSON.parse(body) : null });
        return json(res, 200, { ...TEST_REZEPT, ...(body ? JSON.parse(body) : {}) });
      }
      if (url.startsWith('/api/collections/') && req.method === 'POST') {
        postCalls.push({ url, body: body ? JSON.parse(body) : null });
        return json(res, 200, { id: 'neu1' });
      }
      if (url.match(/^\/api\/collections\/zutaten\/records\?/) && req.method === 'GET') {
        return json(res, 200, { items: [], totalPages: 1 });
      }
      if (url.match(/^\/api\/collections\/tags\/records\?/) && req.method === 'GET') {
        return json(res, 200, { items: [], totalPages: 1 });
      }
      json(res, 404, { message: 'nicht gefunden (mock)' });
    });
  });
  await new Promise((resolve) => pbServer.listen(PB_PORT, resolve));

  serverProc = spawn('node', ['server.js'], {
    cwd: new URL('..', import.meta.url).pathname,
    env: {
      ...process.env,
      PORT: String(PORT),
      MCP_SECRET,
      PB_URL: `http://127.0.0.1:${PB_PORT}`,
      PB_API_CLIENTS_EMAIL: 'test@example.com',
      PB_API_CLIENTS_PASSWORD: 'test',
      GITHUB_TOKEN: 'dummy-token-fuer-test',
      GITHUB_REPO: 'ViaAscensus/ascensus-homepage',
    },
  });
  serverProc.stdout.on('data', (d) => (serverLog += d.toString()));
  serverProc.stderr.on('data', (d) => (serverLog += d.toString()));

  await new Promise((resolve, reject) => {
    const start = Date.now();
    const versuch = () => {
      http
        .get(`http://127.0.0.1:${PORT}/healthz`, (res) => {
          res.resume();
          resolve();
        })
        .on('error', () => {
          if (Date.now() - start > 10000) reject(new Error('Server kam nicht hoch'));
          else setTimeout(versuch, 200);
        });
    };
    versuch();
  });
});

after(async () => {
  serverProc?.kill();
  await new Promise((resolve) => pbServer.close(resolve));
});

test('1. healthz liefert ok, falscher Pfad liefert 404, Secret nicht im Log', async () => {
  const ok = await fetchText(`http://127.0.0.1:${PORT}/healthz`);
  assert.equal(ok, 'ok');

  const falsch = await fetchStatus(`http://127.0.0.1:${PORT}/mcp/falsches-secret`);
  assert.equal(falsch, 404);

  assert.ok(!serverLog.includes(MCP_SECRET), 'Secret darf nicht im Server-Log auftauchen');
});

test('MCP-Handshake: Verbindung, alle 16 Werkzeuge sichtbar', async () => {
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${PORT}/mcp/${MCP_SECRET}`));
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  await client.connect(transport);

  const { tools } = await client.listTools();
  const namen = tools.map((t) => t.name).sort();
  const erwartet = [
    'bilder_erzeugen',
    'pr_anlegen',
    'pr_mergen',
    'pr_vorschau',
    'rezept_aendern',
    'rezept_veroeffentlichen_eintragen',
    'rezepte_en_setzen',
    'rezepte_lesen',
    'rezepte_liste',
    'rezepte_pruefen',
    'schritt_aendern',
    'schritt_loeschen',
    'seiten_bauen',
    'slug_vorschlagen',
    'tags_aendern',
    'zutat_aendern',
  ].sort();
  assert.deepEqual(namen, erwartet);
  assert.equal(tools.length, 16);

  // 4. Falscher Alt-Wert wird abgelehnt, nichts geschrieben.
  const falscherAlt = await client.callTool({
    name: 'rezept_aendern',
    arguments: { rezept_id: 'rez1', feld: 'kategorie', alt: 'Falsch', neu: 'Hauptgericht', grund: 'Test' },
  });
  assert.equal(falscherAlt.isError, true);
  assert.match(falscherAlt.content[0].text, /Alt-Wert stimmt nicht/);
  assert.equal(patchCalls.length, 0, 'bei falschem Alt-Wert darf kein PATCH ausgeloest werden');

  // 3. Probelauf (trocken=true) schreibt nichts.
  const probelauf = await client.callTool({
    name: 'rezept_aendern',
    arguments: { rezept_id: 'rez1', feld: 'kategorie', alt: 'Test', neu: 'Hauptgericht', grund: 'Test', trocken: true },
  });
  assert.equal(probelauf.isError, undefined);
  assert.match(probelauf.content[0].text, /"probelauf": true/);
  assert.equal(patchCalls.length, 0, 'trocken=true darf kein PATCH ausloesen (PocketBase bekam keinen PATCH)');

  // richtiger Alt-Wert ohne trocken schreibt wirklich.
  const echtesSchreiben = await client.callTool({
    name: 'rezept_aendern',
    arguments: { rezept_id: 'rez1', feld: 'kategorie', alt: 'Test', neu: 'Hauptgericht', grund: 'Test' },
  });
  assert.equal(echtesSchreiben.isError, undefined, echtesSchreiben.content?.[0]?.text);
  assert.equal(patchCalls.length, 1);
  assert.deepEqual(patchCalls[0].body, { kategorie: 'Hauptgericht' });

  await client.close();
});

function fetchText(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => resolve(data));
    }).on('error', reject);
  });
}

function fetchStatus(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      res.resume();
      resolve(res.statusCode);
    }).on('error', reject);
  });
}

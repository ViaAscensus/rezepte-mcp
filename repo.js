// Haelt einen eigenen Klon von ascensus-homepage auf dem Server, aktualisiert
// ihn vor jedem Auftrag (fetch + reset auf origin/main) und verwaltet den
// Auftrags-Branch. Kein Force-Push, nie auf andere Branches oder Repos.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync } from 'node:fs';
import path from 'node:path';

const execFileP = promisify(execFile);

const GITHUB_REPO = process.env.GITHUB_REPO || 'ViaAscensus/ascensus-homepage';
const GITHUB_TOKEN = process.env.GITHUB_TOKEN;
const CLONE_DIR = process.env.REZEPTE_MCP_CLONE_DIR || path.join(process.cwd(), 'repo-clone');
const COMMIT_NAME = 'rezepte-mcp';
const COMMIT_EMAIL = 'rezepte-mcp@ascensus.fit';

if (!GITHUB_TOKEN) {
  throw new Error('GITHUB_TOKEN muss gesetzt sein (fine-grained Token, nur für dieses Repo, Contents + Pull requests).');
}

function remoteUrl() {
  // Nur fuer lokale Tests (siehe test/): ein lokales Git-"origin" statt
  // github.com, kein Netzwerk noetig. In Produktion nie gesetzt.
  if (process.env.REZEPTE_MCP_GIT_REMOTE_URL) return process.env.REZEPTE_MCP_GIT_REMOTE_URL;
  return `https://x-access-token:${GITHUB_TOKEN}@github.com/${GITHUB_REPO}.git`;
}

async function git(args, opts = {}) {
  try {
    return await execFileP('git', args, { cwd: CLONE_DIR, ...opts });
  } catch (err) {
    throw new Error(`git ${args.join(' ')} fehlgeschlagen: ${err.stderr || err.message}`);
  }
}

// Klon anlegen (einmalig) oder aktualisieren (fetch + reset auf origin/main).
// Wird zu Beginn jedes Auftrags aufgerufen, bevor ein Branch erzeugt wird.
async function sicherstellenUndAktualisieren() {
  if (!existsSync(CLONE_DIR)) {
    await execFileP('git', ['clone', remoteUrl(), CLONE_DIR]);
    await git(['config', 'user.name', COMMIT_NAME]);
    await git(['config', 'user.email', COMMIT_EMAIL]);
  }
  await git(['remote', 'set-url', 'origin', remoteUrl()]);
  await git(['fetch', 'origin', 'main']);
  await git(['checkout', 'main']);
  await git(['reset', '--hard', 'origin/main']);
  await git(['clean', '-fd']);
}

function heuteDatum() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

// Legt einen neuen Auftrags-Branch an (rezepte-JJJJ-MM-TT, bei Wiederholung
// mit Zähler) und checkt ihn aus. Setzt voraus, dass sicherstellenUndAktualisieren
// zuvor gelaufen ist.
async function neuenBranchAnlegen() {
  const basis = `rezepte-${heuteDatum()}`;
  let name = basis;
  let n = 2;
  for (;;) {
    const existiertRemote = await existiertRemoteBranch(name);
    if (!existiertRemote) break;
    name = `${basis}-${n}`;
    n += 1;
  }
  await git(['checkout', '-b', name]);
  return name;
}

async function existiertRemoteBranch(name) {
  try {
    const { stdout } = await git(['ls-remote', '--heads', 'origin', name]);
    return stdout.trim().length > 0;
  } catch {
    return false;
  }
}

async function branchAuschecken(name) {
  await git(['fetch', 'origin', name]);
  await git(['checkout', name]);
  await git(['reset', '--hard', `origin/${name}`]);
  await git(['clean', '-fd']);
}

// Dateigrenze, hart geprueft vor jedem Commit und jedem Merge.
const ERLAUBTE_DATEIMUSTER = [
  /^rezepte\.html$/,
  /^rezepte-en\.html$/,
  /^rezept-[^/]+\.html$/,
  /^rezept-[^/]+-en\.html$/,
  /^rezept-[^/]+\.jpg$/,
  /^rezept-[^/]+\.png$/,
  /^rezept-[^/]+-og\.png$/,
  /^sitemap\.xml$/,
  /^tools\/slug-map\.json$/,
  /^tools\/reihenfolge\.json$/,
  /^tools\/rezepte-en\.json$/,
];

function istErlaubteDatei(relPfad) {
  return ERLAUBTE_DATEIMUSTER.some((re) => re.test(relPfad));
}

async function geaenderteDateien() {
  const { stdout } = await git(['status', '--porcelain']);
  return stdout
    .split('\n')
    .map((z) => z.trim())
    .filter(Boolean)
    .map((z) => z.replace(/^[^ ]+\s+/, '').trim());
}

// Prueft alle aktuell geaenderten/neuen Dateien gegen die Dateigrenze. Bei
// Verstoss wird NICHT committet - Aufrufer muss verwerfenAufBranch() aufrufen.
async function dateigrenzePruefen() {
  const dateien = await geaenderteDateien();
  const verstoesse = dateien.filter((d) => !istErlaubteDatei(d));
  return { dateien, verstoesse };
}

async function verwerfenAufBranch() {
  await git(['reset', '--hard', 'HEAD']);
  await git(['clean', '-fd']);
}

// Committet die genannten Dateien (bereits gegen die Dateigrenze geprueft)
// und pusht den aktuellen Branch.
async function committenUndPushen(branch, dateien, nachricht) {
  if (dateien.length === 0) return null;
  await git(['add', ...dateien]);
  const { stdout: staged } = await git(['diff', '--cached', '--name-only']);
  if (!staged.trim()) return null; // nichts zu committen (z.B. idempotenter build-Lauf)
  await git(['commit', '-m', nachricht]);
  await git(['push', 'origin', branch]);
  const { stdout: sha } = await git(['rev-parse', 'HEAD']);
  return sha.trim();
}

function absolutePfad(relPfad) {
  return path.join(CLONE_DIR, relPfad);
}

export {
  CLONE_DIR,
  GITHUB_REPO,
  sicherstellenUndAktualisieren,
  neuenBranchAnlegen,
  branchAuschecken,
  istErlaubteDatei,
  geaenderteDateien,
  dateigrenzePruefen,
  verwerfenAufBranch,
  committenUndPushen,
  absolutePfad,
  git,
};

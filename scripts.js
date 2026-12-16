// Ruft die vorhandenen Skripte aus ascensus-homepage/tools unveraendert auf,
// statt deren Allergen-/Diaet-/Tag-Logik nachzubauen. PB_TOKEN kommt aus der
// Anmeldung dieses Dienstes bei api_clients (siehe pocketbase.js).
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { CLONE_DIR } from './repo.js';
import { getPbTokenForScripts } from './pocketbase.js';

const execFileP = promisify(execFile);

async function pythonEnv() {
  const token = await getPbTokenForScripts();
  return { ...process.env, PB_TOKEN: token };
}

async function laufPython(args, { timeout = 120000 } = {}) {
  const env = await pythonEnv();
  try {
    const { stdout, stderr } = await execFileP('python3', args, { cwd: CLONE_DIR, env, timeout, maxBuffer: 32 * 1024 * 1024 });
    return { code: 0, stdout, stderr };
  } catch (err) {
    return { code: err.code ?? 1, stdout: err.stdout || '', stderr: err.stderr || err.message };
  }
}

async function liesSlugMap() {
  const roh = await readFile(path.join(CLONE_DIR, 'tools', 'slug-map.json'), 'utf-8');
  return JSON.parse(roh);
}

async function liesReihenfolge() {
  const roh = await readFile(path.join(CLONE_DIR, 'tools', 'reihenfolge.json'), 'utf-8');
  return JSON.parse(roh);
}

async function liesRezepteEn() {
  const roh = await readFile(path.join(CLONE_DIR, 'tools', 'rezepte-en.json'), 'utf-8');
  return JSON.parse(roh);
}

// pruefe-rezepte.py --json aufrufen. veroeffentlicht steuert den Modus;
// die Prüfmenge (welche IDs ueberhaupt gecheckt wurden) wird selbst anhand
// von slug-map.json bestimmt (nicht aus dem Skript-Output geraten).
async function pruefeRezepte({ veroeffentlicht = false } = {}) {
  const args = ['tools/pruefe-rezepte.py', '--json'];
  if (veroeffentlicht) args.splice(1, 0, '--veroeffentlicht');
  const { code, stdout, stderr } = await laufPython(args);
  if (code !== 0) {
    throw new Error(`tools/pruefe-rezepte.py fehlgeschlagen: ${stderr || stdout}`);
  }
  let befund;
  try {
    befund = JSON.parse(stdout);
  } catch (e) {
    throw new Error(`tools/pruefe-rezepte.py --json lieferte kein gültiges JSON: ${e.message}`);
  }
  const slugMap = await liesSlugMap();
  const veroeffentlichteIds = new Set(Object.keys(slugMap));
  return { ...befund, veroeffentlicht, veroeffentlichteIds };
}

// Liefert die Befunde (name, rid, ...) fuer genau die angegebenen Rezept-IDs,
// aus dem jeweils richtigen Modus (veroeffentlicht/unveroeffentlicht je ID).
// Wirft einen Fehler, wenn eine ID in keiner der beiden Pruefmengen auftaucht
// (passiert z.B. bei einer unbekannten ID) - ein leerer Befund ist dagegen kein
// Freispruch und wird normal zurueckgegeben.
async function pruefeRezepteFuerIds(rezeptIds) {
  const slugMap = await liesSlugMap();
  const veroeffentlichteIds = new Set(Object.keys(slugMap));
  const nurVeroeffentlicht = rezeptIds.filter((id) => veroeffentlichteIds.has(id));
  const nurUnveroeffentlicht = rezeptIds.filter((id) => !veroeffentlichteIds.has(id));

  const ergebnisse = {};
  if (nurVeroeffentlicht.length) {
    ergebnisse.veroeffentlicht = await pruefeRezepte({ veroeffentlicht: true });
  }
  if (nurUnveroeffentlicht.length) {
    ergebnisse.unveroeffentlicht = await pruefeRezepte({ veroeffentlicht: false });
  }

  const alleBefunde = {};
  for (const [modus, data] of Object.entries(ergebnisse)) {
    for (const [kategorie, eintraege] of Object.entries(data.befund || {})) {
      const treffer = eintraege.filter((e) => rezeptIds.includes(e[1]));
      if (treffer.length) {
        alleBefunde[kategorie] = [...(alleBefunde[kategorie] || []), ...treffer];
      }
    }
  }

  return {
    geprueft_ids: rezeptIds,
    modus_je_id: Object.fromEntries(rezeptIds.map((id) => [id, veroeffentlichteIds.has(id) ? 'veroeffentlicht' : 'unveroeffentlicht'])),
    befund: alleBefunde,
    anzahl_befunde: Object.values(alleBefunde).reduce((n, l) => n + l.length, 0),
  };
}

async function buildRezepte({ check = false } = {}) {
  const args = ['tools/build-rezepte.py'];
  if (check) args.push('--check');
  const { code, stdout, stderr } = await laufPython(args, { timeout: 180000 });
  const ohneEnglisch = /OHNE ENGLISCHE FASSUNG/.test(stdout) || /OHNE ENGLISCHE FASSUNG/.test(stderr);
  return { code, stdout, stderr, ohneEnglisch, ok: code === 0 && !ohneEnglisch };
}

// Liest GRENZE aus tools/berechne-tags.py zur Laufzeit (nie aus dem Skript
// kopieren/hardcoden - siehe BAUAUFTRAG Teil 2, Sperren).
async function leseBerechneteTagsGrenzen() {
  const code = [
    'import importlib.util, json',
    'spec = importlib.util.spec_from_file_location("berechne_tags", "tools/berechne-tags.py")',
    'm = importlib.util.module_from_spec(spec)',
    'import sys',
    'sys.argv = ["berechne-tags.py"]', // main() nicht ausfuehren, nur Modul laden
    'spec.loader.exec_module(m)',
    'print(json.dumps(m.GRENZE))',
  ].join('\n');
  const env = { ...process.env };
  const { stdout, stderr } = await execFileP('python3', ['-c', code], { cwd: CLONE_DIR, env, timeout: 30000 }).catch((err) => {
    throw new Error(`GRENZE aus tools/berechne-tags.py konnte nicht gelesen werden: ${err.stderr || err.message}`);
  });
  if (stderr && !stdout.trim()) {
    throw new Error(`GRENZE aus tools/berechne-tags.py konnte nicht gelesen werden: ${stderr}`);
  }
  return JSON.parse(stdout.trim().split('\n').pop());
}

export {
  laufPython,
  liesSlugMap,
  liesReihenfolge,
  liesRezepteEn,
  pruefeRezepte,
  pruefeRezepteFuerIds,
  buildRezepte,
  leseBerechneteTagsGrenzen,
};

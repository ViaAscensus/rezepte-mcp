import express from 'express';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';

import { pbFetch, pbAll, nowIso } from './pocketbase.js';
import * as repo from './repo.js';
import * as scripts from './scripts.js';
import { bilderErzeugen as bilderErzeugenIntern } from './images.js';
import * as github from './github.js';
import { schreibaktionProtokollieren, leitstandZusammenfassungSchreiben } from './protokoll.js';
import { summeAusZutaten, jePortion, innerhalbToleranz, NAEHRWERT_FELDER } from './nutrition.js';
import {
  SperreAktivError,
  RatenlimitError,
  pruefeRatenlimit,
  zaehleSchreibaktion,
  auftragStarten,
  auftragBeenden,
  aktuellerAuftrag,
  holeOderStarteImplizitenAuftrag,
} from './state.js';

const PORT = process.env.PORT || 3000;
const MCP_SECRET = process.env.MCP_SECRET;
const LIVE_BASE_URL = process.env.LIVE_BASE_URL || 'https://ascensus.fit';
const GITHUB_REPO = process.env.GITHUB_REPO || 'ViaAscensus/ascensus-homepage';

if (!MCP_SECRET) {
  throw new Error('MCP_SECRET muss gesetzt sein (zufälliger Pfad-Teil, schützt den Endpunkt).');
}

function fehlerAntwort(text) {
  return { content: [{ type: 'text', text }], isError: true };
}
function textAntwort(obj) {
  return { content: [{ type: 'text', text: typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2) }] };
}

// Vergleicht "alt" typtolerant mit dem aktuell gespeicherten Wert (PocketBase
// liefert Zahlen als number, das Modell schickt sie evtl. als String).
function werteGleich(a, b) {
  if (a === b) return true;
  if (a === null || a === undefined || b === null || b === undefined) return a == b;
  const na = Number(a);
  const nb = Number(b);
  if (!Number.isNaN(na) && !Number.isNaN(nb) && String(a).trim() !== '' && String(b).trim() !== '') {
    return na === nb;
  }
  return String(a) === String(b);
}

async function slugMapAusGithub() {
  const res = await fetch(`https://api.github.com/repos/${GITHUB_REPO}/contents/tools/slug-map.json`, {
    headers: { Authorization: `Bearer ${process.env.GITHUB_TOKEN}`, Accept: 'application/vnd.github.raw+json' },
  });
  if (!res.ok) throw new Error(`slug-map.json konnte nicht gelesen werden (${res.status})`);
  return res.json();
}

// ---------------------------------------------------------------------
// Sperren-Hilfsfunktionen
// ---------------------------------------------------------------------

function mitSperreUndRatenlimit(label, fn) {
  return async (args) => {
    let eigenerAuftrag = false;
    try {
      pruefeRatenlimit();
      if (!aktuellerAuftrag()) {
        holeOderStarteImplizitenAuftrag(label);
        eigenerAuftrag = true;
      }
      const ergebnis = await fn(args);
      zaehleSchreibaktion();
      return ergebnis;
    } catch (err) {
      if (err instanceof SperreAktivError || err instanceof RatenlimitError) {
        return fehlerAntwort(err.message);
      }
      return fehlerAntwort(`Fehler: ${err.message}`);
    } finally {
      if (eigenerAuftrag) auftragBeenden();
    }
  };
}

// Fuer Werkzeuge, die auf dem Repo-Klon arbeiten (Branch, Dateien, PR). Diese
// halten die Auftragssperre ueber mehrere Aufrufe hinweg (Branch bleibt
// bestehen), deshalb KEIN auto-beenden hier - start/Beendigung regelt der
// Aufrufer ueber den Auftragszustand selbst (job.branch gesetzt = laeuft).
async function sicherstelleAktivenBranch() {
  const job = aktuellerAuftrag() || auftragStarten('rezepte-mcp');
  await repo.sicherstellenUndAktualisieren();
  if (!job.branch) {
    job.branch = await repo.neuenBranchAnlegen();
  } else {
    await repo.branchAuschecken(job.branch);
  }
  return job;
}

function markiereBetroffen(job, ids) {
  for (const id of ids || []) job.betroffeneRezepte.add(id);
}

// ---------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------

function buildServer() {
  const server = new McpServer({ name: 'rezepte-mcp', version: '1.0.0' });

  // --- LESEN ------------------------------------------------------------

  server.registerTool(
    'rezepte_liste',
    {
      title: 'Rezepte auflisten',
      description:
        'Listet Rezepte aus PocketBase, wie der Export (Filter eiweiss_min, kategorie, tag, name, sort, limit), ' +
        'zusätzlich ob das Rezept veröffentlicht ist (Eintrag in tools/slug-map.json im Repo).',
      inputSchema: {
        eiweiss_min: z.number().optional(),
        kategorie: z.string().optional(),
        tag: z.string().optional().describe('Tag-Name, z.B. "High-Protein"'),
        name: z.string().optional().describe('Teilstring-Suche im Namen'),
        sort: z.enum(['eiweiss', 'kcal', 'kohlenhydrate', 'fett', 'zeit_gesamt', 'name']).optional(),
        limit: z.number().int().positive().max(500).optional(),
      },
    },
    async ({ eiweiss_min, kategorie, tag, name, sort, limit }) => {
      try {
        const filterTeile = [];
        if (kategorie) filterTeile.push(`kategorie="${kategorie.replace(/"/g, '\\"')}"`);
        if (name) filterTeile.push(`name~"${name.replace(/"/g, '\\"')}"`);
        if (eiweiss_min !== undefined) filterTeile.push(`eiweiss>=${eiweiss_min}`);
        let tagId;
        if (tag) {
          const tags = await pbAll('tags', `name="${tag.replace(/"/g, '\\"')}"`);
          if (!tags.length) return fehlerAntwort(`Tag "${tag}" existiert nicht.`);
          tagId = tags[0].id;
          filterTeile.push(`tags~"${tagId}"`);
        }
        const q = new URLSearchParams({ perPage: '500' });
        if (filterTeile.length) q.set('filter', filterTeile.join(' && '));
        if (sort) q.set('sort', `-${sort}`);
        const data = await pbFetch(`/api/collections/rezepte/records?${q}`);
        let slugMap = {};
        try {
          slugMap = await slugMapAusGithub();
        } catch {
          /* ohne Repo-Zugriff bleibt veroeffentlicht unbekannt (null) statt zu raten */
        }
        const items = data.items.map((r) => ({ ...r, veroeffentlicht: Object.keys(slugMap).length ? r.id in slugMap : null }));
        const begrenzt = limit ? items.slice(0, limit) : items;
        return textAntwort(begrenzt);
      } catch (err) {
        return fehlerAntwort(`Fehler: ${err.message}`);
      }
    },
  );

  server.registerTool(
    'rezepte_lesen',
    {
      title: 'Volle Rezepte lesen',
      description: 'Liest volle Rezepte mit Zutaten und Schritten (alle IDs) für die angegebenen Rezept-IDs.',
      inputSchema: { ids: z.array(z.string()).min(1) },
    },
    async ({ ids }) => {
      try {
        const rezepte = await pbAll('rezepte', ids.map((id) => `id="${id}"`).join(' || '));
        const tags = await pbAll('tags');
        const tagname = Object.fromEntries(tags.map((t) => [t.id, t.name]));
        const ergebnis = [];
        for (const r of rezepte) {
          const zutaten = (await pbAll('zutaten', `rezept="${r.id}"`)).sort((a, b) => (a.created || '').localeCompare(b.created || ''));
          const schritte = (await pbAll('schritte', `rezept="${r.id}"`)).sort((a, b) => a.nummer - b.nummer);
          ergebnis.push({ ...r, tag_namen: r.tags.map((t) => tagname[t]).filter(Boolean), zutaten, schritte });
        }
        const fehlendeIds = ids.filter((id) => !rezepte.some((r) => r.id === id));
        if (fehlendeIds.length) {
          return textAntwort({ rezepte: ergebnis, warnung: `Nicht gefunden: ${fehlendeIds.join(', ')}` });
        }
        return textAntwort(ergebnis);
      } catch (err) {
        return fehlerAntwort(`Fehler: ${err.message}`);
      }
    },
  );

  // --- SCHREIBEN: Rezept/Zutat/Schritt/Tags -----------------------------

  const REZEPT_FELDER = [
    'name',
    'kategorie',
    'portionen',
    'zeit_zubereitung',
    'zeit_gesamt',
    'kcal',
    'eiweiss',
    'kohlenhydrate',
    'fett',
    'ballaststoffe',
    'allergene',
    'status',
  ];

  server.registerTool(
    'rezept_aendern',
    {
      title: 'Rezept-Feld ändern',
      description:
        'Ändert ein Feld eines rezepte-Datensatzes (erlaubt: name, kategorie, portionen, zeit_zubereitung, zeit_gesamt, kcal, eiweiss, ' +
        'kohlenhydrate, fett, ballaststoffe, allergene, status). Liest zuerst den aktuellen Wert und bricht ab, wenn er nicht genau "alt" ' +
        'entspricht. grund ist Pflicht. Mit trocken=true nur ein Probelauf, der zeigt, was sich ändern würde, ohne zu schreiben.',
      inputSchema: {
        rezept_id: z.string(),
        feld: z.enum(REZEPT_FELDER),
        alt: z.union([z.string(), z.number()]),
        neu: z.union([z.string(), z.number()]),
        grund: z.string().min(1),
        trocken: z.boolean().optional(),
      },
    },
    mitSperreUndRatenlimit('rezept_aendern', async ({ rezept_id, feld, alt, neu, grund, trocken }) => {
      if (!REZEPT_FELDER.includes(feld)) return fehlerAntwort(`Feld "${feld}" ist nicht änderbar.`);
      const rezept = await pbFetch(`/api/collections/rezepte/records/${rezept_id}`).catch(() => null);
      if (!rezept) return fehlerAntwort(`Rezept ${rezept_id} nicht gefunden.`);
      if (!werteGleich(rezept[feld], alt)) {
        return fehlerAntwort(`Alt-Wert stimmt nicht: gespeichert ist "${rezept[feld]}", angegeben wurde "${alt}". Nichts geändert.`);
      }

      // zeit_gesamt > 0 und >= zeit_zubereitung
      if (feld === 'zeit_gesamt') {
        const neuZeitGesamt = Number(neu);
        const zubereitung = Number(rezept.zeit_zubereitung ?? 0);
        if (!(neuZeitGesamt > 0)) return fehlerAntwort('zeit_gesamt muss größer als 0 sein.');
        if (neuZeitGesamt < zubereitung) return fehlerAntwort(`zeit_gesamt (${neuZeitGesamt}) darf nicht kleiner als zeit_zubereitung (${zubereitung}) sein.`);
      }
      if (feld === 'zeit_zubereitung') {
        const neuZubereitung = Number(neu);
        const gesamt = Number(rezept.zeit_gesamt ?? 0);
        if (neuZubereitung > gesamt) return fehlerAntwort(`zeit_zubereitung (${neuZubereitung}) darf nicht größer als zeit_gesamt (${gesamt}) sein.`);
      }

      // Naehrwerte: Aenderung an einem Makro-Feld oder an portionen gegen die
      // Zutatenzeilen gegenrechnen.
      if (NAEHRWERT_FELDER.includes(feld) || feld === 'portionen') {
        const zutaten = await pbAll('zutaten', `rezept="${rezept_id}"`);
        const { summe, fehlend } = summeAusZutaten(zutaten);
        if (fehlend === 0 || fehlend < zutaten.length) {
          const neuePortionen = feld === 'portionen' ? Number(neu) : Number(rezept.portionen);
          const proPortion = jePortion(summe, neuePortionen);
          if (proPortion && fehlend === 0) {
            for (const nf of NAEHRWERT_FELDER) {
              const gespeichertNachAenderung = feld === nf ? Number(neu) : Number(rezept[nf]);
              if (!innerhalbToleranz(gespeichertNachAenderung, proPortion[nf], nf)) {
                return fehlerAntwort(
                  `Nährwert-Sperre: ${nf} wäre ${gespeichertNachAenderung} g/kcal je Portion, aus den Zutaten ergeben sich aber ${proPortion[nf].toFixed(1)} ` +
                    `(Abweichung über 10 %${nf !== 'kcal' ? ' bzw. über 0,5 g bei Werten unter 2 g' : ''}). Änderung abgelehnt.`,
                );
              }
            }
          }
        }
      }

      // status -> geprueft nur nach 0 Befunden aus einem echten Lauf, der
      // dieses Rezept tatsaechlich geprueft hat.
      if (feld === 'status' && neu === 'geprueft') {
        await sicherstelleRepoVorhanden();
        const befund = await scripts.pruefeRezepteFuerIds([rezept_id]);
        if (befund.anzahl_befunde > 0) {
          return fehlerAntwort(`status kann nicht auf "geprueft" gesetzt werden - pruefe-rezepte.py meldet Befunde: ${JSON.stringify(befund.befund)}`);
        }
      }

      if (trocken) {
        return textAntwort({ rezept_id, feld, alt: rezept[feld], neu, probelauf: true, hinweis: 'Nichts geschrieben.' });
      }

      await pbFetch(`/api/collections/rezepte/records/${rezept_id}`, { method: 'PATCH', body: JSON.stringify({ [feld]: parseWertFuerFeld(feld, neu) }) });

      // Allergene: nach der Aenderung pruefen, bei Befund zurueckrollen.
      if (feld === 'allergene') {
        await sicherstelleRepoVorhanden();
        const befund = await scripts.pruefeRezepteFuerIds([rezept_id]);
        const allergenBefund = befund.befund.allergen_fehlt;
        if (allergenBefund && allergenBefund.length) {
          await pbFetch(`/api/collections/rezepte/records/${rezept_id}`, { method: 'PATCH', body: JSON.stringify({ allergene: rezept.allergene }) });
          return fehlerAntwort(`Allergen-Sperre: pruefe-rezepte.py meldet fehlende Allergene (${JSON.stringify(allergenBefund)}). Änderung zurückgerollt.`);
        }
      }

      await schreibaktionProtokollieren({ aktion: 'rezept_aendern', collection: 'rezepte', datensatzId: rezept_id, feld, alt, neu, grund });
      return textAntwort({ rezept: rezept.name, rezept_id, feld, alt, neu });
    }),
  );

  const ZUTAT_FELDER = ['zutat', 'menge', 'einheit', 'gruppe', 'anmerkung', 'naehrwerte_pro_100g'];

  server.registerTool(
    'zutat_aendern',
    {
      title: 'Zutat-Feld ändern',
      description:
        'Ändert ein Feld einer zutaten-Datensatzes (erlaubt: zutat, menge, einheit, gruppe, anmerkung, naehrwerte_pro_100g). ' +
        'Alt-Wert-Prüfung wie bei rezept_aendern. Ändert menge/naehrwerte_pro_100g/zutat, wird gegen die gespeicherten Rezept-Nährwerte ' +
        '(Toleranz) und gegen Allergene/Diät-Tags (pruefe-rezepte.py, bei Befund Rückrollung) geprüft.',
      inputSchema: {
        zutat_id: z.string(),
        feld: z.enum(ZUTAT_FELDER),
        alt: z.union([z.string(), z.number()]),
        neu: z.union([z.string(), z.number()]),
        grund: z.string().min(1),
        trocken: z.boolean().optional(),
      },
    },
    mitSperreUndRatenlimit('zutat_aendern', async ({ zutat_id, feld, alt, neu, grund, trocken }) => {
      if (!ZUTAT_FELDER.includes(feld)) return fehlerAntwort(`Feld "${feld}" ist nicht änderbar.`);
      const zutat = await pbFetch(`/api/collections/zutaten/records/${zutat_id}`).catch(() => null);
      if (!zutat) return fehlerAntwort(`Zutat ${zutat_id} nicht gefunden.`);
      if (!werteGleich(zutat[feld], alt)) {
        return fehlerAntwort(`Alt-Wert stimmt nicht: gespeichert ist "${zutat[feld]}", angegeben wurde "${alt}". Nichts geändert.`);
      }

      const rezept = await pbFetch(`/api/collections/rezepte/records/${zutat.rezept}`);
      if (feld === 'menge' || feld === 'naehrwerte_pro_100g') {
        const alleZutaten = await pbAll('zutaten', `rezept="${zutat.rezept}"`);
        const simuliert = alleZutaten.map((z) => (z.id === zutat_id ? { ...z, [feld]: feld === 'menge' ? Number(neu) : neu } : z));
        const { summe, fehlend } = summeAusZutaten(simuliert);
        if (fehlend === 0) {
          const proPortion = jePortion(summe, rezept.portionen);
          if (proPortion) {
            for (const nf of NAEHRWERT_FELDER) {
              if (!innerhalbToleranz(Number(rezept[nf]), proPortion[nf], nf)) {
                return fehlerAntwort(
                  `Nährwert-Sperre: Mit dieser Änderung ergäbe die Zutatensumme ${nf}=${proPortion[nf].toFixed(1)} je Portion, gespeichert ist aber ${rezept[nf]} ` +
                    `(Abweichung über Toleranz). Änderung abgelehnt.`,
                );
              }
            }
          }
        }
      }

      if (trocken) {
        return textAntwort({ zutat_id, rezept: rezept.name, feld, alt: zutat[feld], neu, probelauf: true, hinweis: 'Nichts geschrieben.' });
      }

      await pbFetch(`/api/collections/zutaten/records/${zutat_id}`, { method: 'PATCH', body: JSON.stringify({ [feld]: parseWertFuerFeld(feld, neu) }) });

      if (feld === 'zutat' || feld === 'menge' || feld === 'naehrwerte_pro_100g') {
        await sicherstelleRepoVorhanden();
        const befund = await scripts.pruefeRezepteFuerIds([zutat.rezept]);
        const relevanteKategorien = ['allergen_fehlt', 'vegan_falsch', 'vegetarisch_falsch', 'glutenfrei_falsch', 'laktosefrei_falsch', 'eggfree_falsch', 'naehrwert_abweichung'];
        const treffer = relevanteKategorien.filter((k) => befund.befund[k]?.length);
        if (treffer.length) {
          await pbFetch(`/api/collections/zutaten/records/${zutat_id}`, { method: 'PATCH', body: JSON.stringify({ [feld]: zutat[feld] }) });
          return fehlerAntwort(`Sperre: pruefe-rezepte.py meldet Befunde nach dieser Änderung (${treffer.join(', ')}). Änderung zurückgerollt.`);
        }
      }

      await schreibaktionProtokollieren({ aktion: 'zutat_aendern', collection: 'zutaten', datensatzId: zutat_id, feld, alt, neu, grund });
      return textAntwort({ zutat: zutat.zutat, zutat_id, rezept: rezept.name, feld, alt, neu });
    }),
  );

  const SCHRITT_FELDER = ['anweisung', 'nummer'];

  server.registerTool(
    'schritt_aendern',
    {
      title: 'Zubereitungsschritt ändern',
      description: 'Ändert ein Feld eines schritte-Datensatzes (erlaubt: anweisung, nummer). Alt-Wert-Prüfung wie bei den anderen Werkzeugen.',
      inputSchema: {
        schritt_id: z.string(),
        feld: z.enum(SCHRITT_FELDER),
        alt: z.union([z.string(), z.number()]),
        neu: z.union([z.string(), z.number()]),
        grund: z.string().min(1),
        trocken: z.boolean().optional(),
      },
    },
    mitSperreUndRatenlimit('schritt_aendern', async ({ schritt_id, feld, alt, neu, grund, trocken }) => {
      if (!SCHRITT_FELDER.includes(feld)) return fehlerAntwort(`Feld "${feld}" ist nicht änderbar.`);
      const schritt = await pbFetch(`/api/collections/schritte/records/${schritt_id}`).catch(() => null);
      if (!schritt) return fehlerAntwort(`Schritt ${schritt_id} nicht gefunden.`);
      if (!werteGleich(schritt[feld], alt)) {
        return fehlerAntwort(`Alt-Wert stimmt nicht: gespeichert ist "${schritt[feld]}", angegeben wurde "${alt}". Nichts geändert.`);
      }
      if (trocken) {
        return textAntwort({ schritt_id, feld, alt: schritt[feld], neu, probelauf: true, hinweis: 'Nichts geschrieben.' });
      }
      await pbFetch(`/api/collections/schritte/records/${schritt_id}`, { method: 'PATCH', body: JSON.stringify({ [feld]: parseWertFuerFeld(feld, neu) }) });
      await schreibaktionProtokollieren({ aktion: 'schritt_aendern', collection: 'schritte', datensatzId: schritt_id, feld, alt, neu, grund });
      return textAntwort({ schritt_id, rezept: schritt.rezept, feld, alt, neu });
    }),
  );

  server.registerTool(
    'tags_aendern',
    {
      title: 'Tags eines Rezepts ändern',
      description:
        'Ändert die Tags eines Rezepts über ihre Namen (intern auf IDs abgebildet). alt_tags muss genau der aktuell gesetzten Tag-Menge ' +
        'entsprechen (Alt-Wert-Prüfung). Neu hinzugefügte berechnete Tags (High-Protein, High-Carb, Low-Carb, Kalorienarm, Schnell und einfach) ' +
        'werden gegen die Schwellen aus tools/berechne-tags.py geprüft (zur Laufzeit gelesen). Ballaststoffreich nur mit naehrwerte_bls-Beleg. ' +
        'Neu hinzugefügte Diät-Tags (Vegan, Vegetarisch, Glutenfrei, Laktosefrei) werden mit pruefe-rezepte.py geprüft, bei Befund zurückgerollt.',
      inputSchema: {
        rezept_id: z.string(),
        alt_tags: z.array(z.string()),
        neu_tags: z.array(z.string()),
        grund: z.string().min(1),
        trocken: z.boolean().optional(),
      },
    },
    mitSperreUndRatenlimit('tags_aendern', async ({ rezept_id, alt_tags, neu_tags, grund, trocken }) => {
      const rezept = await pbFetch(`/api/collections/rezepte/records/${rezept_id}`).catch(() => null);
      if (!rezept) return fehlerAntwort(`Rezept ${rezept_id} nicht gefunden.`);
      const alleTags = await pbAll('tags');
      const idVonName = Object.fromEntries(alleTags.map((t) => [t.name, t.id]));
      const nameVonId = Object.fromEntries(alleTags.map((t) => [t.id, t.name]));
      const unbekannt = [...alt_tags, ...neu_tags].filter((n) => !(n in idVonName));
      if (unbekannt.length) return fehlerAntwort(`Unbekannte Tag-Namen: ${unbekannt.join(', ')}`);

      const aktuelleNamen = new Set((rezept.tags || []).map((id) => nameVonId[id]).filter(Boolean));
      const altAngegeben = new Set(alt_tags);
      const gleich = aktuelleNamen.size === altAngegeben.size && [...aktuelleNamen].every((n) => altAngegeben.has(n));
      if (!gleich) {
        return fehlerAntwort(`Alt-Wert stimmt nicht: aktuelle Tags sind [${[...aktuelleNamen].join(', ')}], angegeben wurde [${alt_tags.join(', ')}]. Nichts geändert.`);
      }

      const neuHinzugefuegt = neu_tags.filter((n) => !aktuelleNamen.has(n));

      const BERECHNET = ['High-Protein', 'High-Carb', 'Low-Carb', 'Kalorienarm', 'Schnell und einfach'];
      const berechneteNeue = neuHinzugefuegt.filter((n) => BERECHNET.includes(n));
      if (berechneteNeue.length) {
        await sicherstelleRepoVorhanden();
        const grenzen = await scripts.leseBerechneteTagsGrenzen();
        for (const n of berechneteNeue) {
          const ok = pruefeBerechnetesTag(n, rezept, grenzen);
          if (!ok.erlaubt) {
            return fehlerAntwort(`Sperre: Tag "${n}" nicht setzbar - ${ok.grund}`);
          }
        }
      }

      if (neuHinzugefuegt.includes('Ballaststoffreich')) {
        const ballaststoffe = Number(rezept.ballaststoffe || 0);
        const belegt = Boolean(rezept.naehrwerte_bls || rezept.naehrwerte_quelle === 'bls');
        if (!(ballaststoffe >= 5) || !belegt) {
          return fehlerAntwort(
            'Sperre: "Ballaststoffreich" nicht setzbar - braucht mindestens 5 g Ballaststoffe je Portion UND einen Beleg über naehrwerte_bls. ' +
              '(naehrwerte_bls ist nicht in der dokumentierten Feldliste - im Zweifel wird abgelehnt statt geraten, siehe README "Offene Punkte".)',
          );
        }
      }

      const DIAET = ['Vegan', 'Vegetarisch', 'Glutenfrei', 'Laktosefrei'];
      const diaetNeue = neuHinzugefuegt.filter((n) => DIAET.includes(n));

      if (trocken) {
        return textAntwort({ rezept_id, alt_tags: [...aktuelleNamen], neu_tags, probelauf: true, hinweis: 'Nichts geschrieben.' });
      }

      const neueIds = neu_tags.map((n) => idVonName[n]);
      await pbFetch(`/api/collections/rezepte/records/${rezept_id}`, { method: 'PATCH', body: JSON.stringify({ tags: neueIds }) });

      if (diaetNeue.length) {
        await sicherstelleRepoVorhanden();
        const befund = await scripts.pruefeRezepteFuerIds([rezept_id]);
        const zuordnung = { Vegan: 'vegan_falsch', Vegetarisch: 'vegetarisch_falsch', Glutenfrei: 'glutenfrei_falsch', Laktosefrei: 'laktosefrei_falsch' };
        const verletzt = diaetNeue.filter((n) => befund.befund[zuordnung[n]]?.length);
        if (verletzt.length) {
          const alteIds = alt_tags.map((n) => idVonName[n]);
          await pbFetch(`/api/collections/rezepte/records/${rezept_id}`, { method: 'PATCH', body: JSON.stringify({ tags: alteIds }) });
          return fehlerAntwort(`Diät-Tag-Sperre: pruefe-rezepte.py widerspricht [${verletzt.join(', ')}]. Änderung zurückgerollt.`);
        }
      }

      await schreibaktionProtokollieren({
        aktion: 'tags_aendern',
        collection: 'rezepte',
        datensatzId: rezept_id,
        feld: 'tags',
        alt: alt_tags.join(', '),
        neu: neu_tags.join(', '),
        grund,
      });
      return textAntwort({ rezept: rezept.name, rezept_id, alt_tags, neu_tags });
    }),
  );

  server.registerTool(
    'schritt_loeschen',
    {
      title: 'Einzelnen Zubereitungsschritt löschen',
      description:
        'Löscht EINEN Datensatz der Collection "schritte" (nie Rezepte, Zutaten, Tags oder Verknüpfungen). alt_text muss genau dem ' +
        'gespeicherten Text (anweisung) entsprechen, sonst wird abgelehnt.',
      inputSchema: { schritt_id: z.string(), alt_text: z.string(), grund: z.string().min(1), trocken: z.boolean().optional() },
    },
    mitSperreUndRatenlimit('schritt_loeschen', async ({ schritt_id, alt_text, grund, trocken }) => {
      const schritt = await pbFetch(`/api/collections/schritte/records/${schritt_id}`).catch(() => null);
      if (!schritt) return fehlerAntwort(`Schritt ${schritt_id} nicht gefunden.`);
      if (schritt.anweisung !== alt_text) {
        return fehlerAntwort(`Alt-Text stimmt nicht: gespeichert ist "${schritt.anweisung}". Nichts gelöscht.`);
      }
      if (trocken) return textAntwort({ schritt_id, alt_text, probelauf: true, hinweis: 'Nichts gelöscht.' });
      await pbFetch(`/api/collections/schritte/records/${schritt_id}`, { method: 'DELETE' });
      await schreibaktionProtokollieren({ aktion: 'schritt_loeschen', collection: 'schritte', datensatzId: schritt_id, alt: alt_text, neu: '', grund });
      return textAntwort({ geloescht: schritt_id, rezept: schritt.rezept, alt_text });
    }),
  );

  // --- PRÜFEN -------------------------------------------------------------

  server.registerTool(
    'rezepte_pruefen',
    {
      title: 'Rezepte prüfen (pruefe-rezepte.py)',
      description:
        'Ruft tools/pruefe-rezepte.py --json auf und liefert die Befunde nur für die genannten Rezepte. Ein Lauf mit 0 geprüften Rezepten ' +
        'ist kein Freispruch: meldet Fehler, wenn eine der genannten IDs nicht in der Prüfmenge war (veroeffentlicht steuert, welche Menge ' +
        'geprüft wird: true = die bereits veröffentlichten Seiten, false/weggelassen = die unveröffentlichten).',
      inputSchema: { rezept_ids: z.array(z.string()).min(1), veroeffentlicht: z.boolean().optional() },
    },
    async ({ rezept_ids, veroeffentlicht }) => {
      try {
        await sicherstelleRepoVorhanden();
        const befund = await scripts.pruefeRezepte({ veroeffentlicht: Boolean(veroeffentlicht) });
        const inPruefmenge = veroeffentlicht ? (id) => befund.veroeffentlichteIds.has(id) : (id) => !befund.veroeffentlichteIds.has(id);
        const fehlend = rezept_ids.filter((id) => !inPruefmenge(id));
        if (fehlend.length) {
          return fehlerAntwort(
            `Diese IDs waren NICHT in der Prüfmenge (veroeffentlicht=${Boolean(veroeffentlicht)}): ${fehlend.join(', ')}. ` +
              '0 geprüft ist kein Freispruch - nichts davon ist bestätigt geprüft.',
          );
        }
        const befunde = {};
        for (const [kategorie, eintraege] of Object.entries(befund.befund || {})) {
          const treffer = eintraege.filter((e) => rezept_ids.includes(e[1]));
          if (treffer.length) befunde[kategorie] = treffer;
        }
        return textAntwort({ geprueft: rezept_ids, veroeffentlicht: Boolean(veroeffentlicht), anzahl_befunde: Object.values(befunde).reduce((n, l) => n + l.length, 0), befund: befunde });
      } catch (err) {
        return fehlerAntwort(`Fehler: ${err.message}`);
      }
    },
  );

  // --- SEITEN UND DATEN IM REPO -------------------------------------------

  server.registerTool(
    'slug_vorschlagen',
    {
      title: 'Slug für einen Rezeptnamen vorschlagen',
      description: 'Bildet einen Slug nach der Regel aus tools/slug-map.json ("rezept-" + Titel klein, Bindestriche, Umlaute auf Grundbuchstaben, kein ß) und prüft, ob er frei ist.',
      inputSchema: { name: z.string().min(1) },
    },
    async ({ name }) => {
      try {
        await sicherstelleRepoVorhanden();
        const slug = baueSlug(name);
        const slugMap = await scripts.liesSlugMap();
        const frei = !Object.values(slugMap).includes(slug);
        return textAntwort({ name, slug, frei });
      } catch (err) {
        return fehlerAntwort(`Fehler: ${err.message}`);
      }
    },
  );

  server.registerTool(
    'rezept_veroeffentlichen_eintragen',
    {
      title: 'Rezept in slug-map.json und reihenfolge.json eintragen',
      description:
        'Ergänzt tools/slug-map.json (Rezept-ID -> Slug) und hängt den Slug ans Ende von tools/reihenfolge.json an. Bestehende Einträge ' +
        'werden nie geändert. Arbeitet auf dem aktiven Auftrags-Branch (wird bei Bedarf angelegt).',
      inputSchema: { rezept_id: z.string(), slug: z.string().min(1) },
    },
    mitSperreUndRatenlimit('rezept_veroeffentlichen_eintragen', async ({ rezept_id, slug }) => {
      const job = await sicherstelleAktivenBranch();
      const slugMap = await scripts.liesSlugMap();
      if (Object.values(slugMap).includes(slug)) return fehlerAntwort(`Slug "${slug}" ist bereits vergeben.`);
      if (rezept_id in slugMap) return fehlerAntwort(`Rezept ${rezept_id} ist bereits unter dem Slug "${slugMap[rezept_id]}" veröffentlicht.`);
      slugMap[rezept_id] = slug;
      await schreibeJson('tools/slug-map.json', slugMap);
      const reihenfolge = await scripts.liesReihenfolge();
      reihenfolge.push(slug);
      await schreibeJson('tools/reihenfolge.json', reihenfolge);
      markiereBetroffen(job, [rezept_id]);
      const sha = await repo.committenUndPushen(job.branch, ['tools/slug-map.json', 'tools/reihenfolge.json'], `Rezepte: ${slug} eintragen (slug-map, reihenfolge)`);
      await schreibaktionProtokollieren({ aktion: 'rezept_veroeffentlichen_eintragen', collection: 'tools/slug-map.json', datensatzId: rezept_id, neu: slug, auftragOderPr: job.branch });
      return textAntwort({ rezept_id, slug, branch: job.branch, commit: sha });
    }),
  );

  server.registerTool(
    'rezepte_en_setzen',
    {
      title: 'Englische Texte in tools/rezepte-en.json setzen',
      description:
        'Schreibt Name und Schritte eines Rezepts (per Slug) sowie fehlende Zutaten-/Allergen-Übersetzungen in tools/rezepte-en.json. Prüft ' +
        'gültiges JSON und dass die Anzahl der Schritte der Datenbank entspricht.',
      inputSchema: {
        slug: z.string(),
        name: z.string(),
        schritte: z.array(z.string()).min(1),
        zutaten: z.record(z.string(), z.string()).optional().describe('deutscher Zutatenname -> englisch, nur fehlende Einträge'),
        allergene: z.record(z.string(), z.string()).optional().describe('deutsches Allergen -> englisch, nur fehlende Einträge'),
      },
    },
    mitSperreUndRatenlimit('rezepte_en_setzen', async ({ slug, name, schritte, zutaten, allergene }) => {
      const job = await sicherstelleAktivenBranch();
      const slugMap = await scripts.liesSlugMap();
      const rezeptId = Object.keys(slugMap).find((id) => slugMap[id] === slug);
      if (!rezeptId) return fehlerAntwort(`Slug "${slug}" ist nicht in tools/slug-map.json eingetragen - erst rezept_veroeffentlichen_eintragen aufrufen.`);
      const dbSchritte = await pbAll('schritte', `rezept="${rezeptId}"`);
      if (dbSchritte.length !== schritte.length) {
        return fehlerAntwort(`Schrittzahl stimmt nicht: Datenbank hat ${dbSchritte.length}, übergeben wurden ${schritte.length}.`);
      }
      const en = await scripts.liesRezepteEn();
      en.rezepte = en.rezepte || {};
      en.rezepte[slug] = { name, schritte };
      if (zutaten) {
        en.zutaten = en.zutaten || {};
        Object.assign(en.zutaten, zutaten);
      }
      if (allergene) {
        en.allergene = en.allergene || {};
        Object.assign(en.allergene, allergene);
      }
      await schreibeJson('tools/rezepte-en.json', en);
      markiereBetroffen(job, [rezeptId]);
      const sha = await repo.committenUndPushen(job.branch, ['tools/rezepte-en.json'], `Rezepte: englische Fassung für ${slug}`);
      await schreibaktionProtokollieren({ aktion: 'rezepte_en_setzen', collection: 'tools/rezepte-en.json', datensatzId: rezeptId, neu: slug, auftragOderPr: job.branch });
      return textAntwort({ slug, rezept_id: rezeptId, branch: job.branch, commit: sha });
    }),
  );

  server.registerTool(
    'seiten_bauen',
    {
      title: 'Prüfen und Seiten bauen',
      description:
        'Ruft tools/pruefe-rezepte.py (gegen die betroffenen Rezepte dieses Auftrags) und danach tools/build-rezepte.py auf. Exit-Code 2 ' +
        'oder Prüfbefunde heißt: abbrechen, nichts committen. Prüft danach die Dateigrenze und committet/pusht nur erlaubte Dateien.',
      inputSchema: { rezept_ids: z.array(z.string()).optional().describe('Default: die in diesem Auftrag betroffenen Rezepte') },
    },
    mitSperreUndRatenlimit('seiten_bauen', async ({ rezept_ids }) => {
      const job = await sicherstelleAktivenBranch();
      const ids = rezept_ids && rezept_ids.length ? rezept_ids : [...job.betroffeneRezepte];
      if (!ids.length) return fehlerAntwort('Keine Rezept-IDs angegeben und keine betroffenen Rezepte im Auftrag bekannt.');

      const befund = await scripts.pruefeRezepteFuerIds(ids);
      if (befund.anzahl_befunde > 0) {
        return fehlerAntwort(`Abgebrochen, nichts committet - pruefe-rezepte.py meldet Befunde: ${JSON.stringify(befund.befund)}`);
      }

      const checkLauf = await scripts.buildRezepte({ check: true });
      const bauLauf = await scripts.buildRezepte({ check: false });
      if (!bauLauf.ok) {
        await repo.verwerfenAufBranch();
        return fehlerAntwort(
          `Abgebrochen, nichts committet - build-rezepte.py ${bauLauf.ohneEnglisch ? 'meldet fehlende englische Fassung' : `Exit-Code ${bauLauf.code}`}:\n${bauLauf.stdout}\n${bauLauf.stderr}`,
        );
      }

      const { dateien, verstoesse } = await repo.dateigrenzePruefen();
      if (verstoesse.length) {
        await repo.verwerfenAufBranch();
        return fehlerAntwort(`Abgebrochen, nichts committet - Dateien außerhalb der Dateigrenze: ${verstoesse.join(', ')}`);
      }
      if (!dateien.length) {
        return textAntwort({ hinweis: 'build-rezepte.py war idempotent, keine Dateien geändert.', befund: {} });
      }

      const sha = await repo.committenUndPushen(job.branch, dateien, `Rezepte: Seiten für ${ids.join(', ')} bauen`);
      await schreibaktionProtokollieren({ aktion: 'seiten_bauen', collection: 'repo', datensatzId: ids.join(','), auftragOderPr: job.branch });
      return textAntwort({ branch: job.branch, commit: sha, geaenderte_dateien: dateien, build_stdout: bauLauf.stdout.split('\n').slice(-30).join('\n') });
    }),
  );

  server.registerTool(
    'bilder_erzeugen',
    {
      title: 'Teaserbilder erzeugen',
      description:
        'Erzeugt Teaserbilder über tools/rezept-bilder.py (Webhook rezept-bild). Ohne slugs nur für Rezepte ohne Bild; ein vorhandenes Bild ' +
        'wird nur überschrieben, wenn der Slug ausdrücklich genannt ist. trocken=true zeigt nur den Prompt, ohne den Webhook aufzurufen.',
      inputSchema: { slugs: z.array(z.string()).optional(), trocken: z.boolean().optional() },
    },
    mitSperreUndRatenlimit('bilder_erzeugen', async ({ slugs, trocken }) => {
      const job = await sicherstelleAktivenBranch();
      const ergebnis = await bilderErzeugenIntern({ slugs: slugs || [], trocken: Boolean(trocken) });
      if (trocken) {
        return textAntwort({ probelauf: true, prompt_ausgabe: ergebnis.stdout });
      }
      if (!ergebnis.ok) {
        await repo.verwerfenAufBranch();
        return fehlerAntwort(`tools/rezept-bilder.py fehlgeschlagen:\n${ergebnis.stdout}\n${ergebnis.stderr}`);
      }
      const { dateien, verstoesse } = await repo.dateigrenzePruefen();
      if (verstoesse.length) {
        await repo.verwerfenAufBranch();
        return fehlerAntwort(`Abgebrochen - Dateien außerhalb der Dateigrenze: ${verstoesse.join(', ')}`);
      }
      const sha = await repo.committenUndPushen(job.branch, dateien, `Rezepte: Teaserbilder (${(slugs || []).join(', ') || 'ohne Bild'})`);
      const links = dateien.map((d) => `https://raw.githubusercontent.com/${repo.GITHUB_REPO}/${job.branch}/${d}`);
      await schreibaktionProtokollieren({ aktion: 'bilder_erzeugen', collection: 'repo', datensatzId: (slugs || []).join(','), auftragOderPr: job.branch });
      return textAntwort({ branch: job.branch, commit: sha, dateien, vorschau_links: links, stdout: ergebnis.stdout });
    }),
  );

  // --- PULL REQUEST UND MERGE --------------------------------------------

  server.registerTool(
    'pr_anlegen',
    {
      title: 'Pull Request anlegen',
      description: 'Legt den Pull Request des aktiven Auftrags-Branches gegen main an. Der Text nennt Rezepte, Änderungen und Prüfstand.',
      inputSchema: { titel: z.string().min(1), branch: z.string().optional().describe('Default: der aktive Auftrags-Branch') },
    },
    mitSperreUndRatenlimit('pr_anlegen', async ({ titel, branch }) => {
      const job = aktuellerAuftrag();
      const branchName = branch || job?.branch;
      if (!branchName) return fehlerAntwort('Kein aktiver Branch - erst einen Schreib-Schritt (z.B. seiten_bauen) ausführen.');
      const body =
        `Betroffene Rezepte: ${[...(job?.betroffeneRezepte || [])].join(', ') || '(unbekannt)'}\n\n` +
        'Erzeugt von rezepte-mcp. Prüfstand: siehe pr_vorschau.';
      const pr = await github.prAnlegen({ titel, branch: branchName, body });
      if (job) job.letzterGeprueftHeadShaProPr.set(pr.nummer, null);
      await schreibaktionProtokollieren({ aktion: 'pr_anlegen', collection: 'github', datensatzId: String(pr.nummer), neu: pr.url, auftragOderPr: branchName });
      await leitstandZusammenfassungSchreiben({ text: `REZEPTE-MCP PR #${pr.nummer}: ${titel}\n\nBranch ${branchName}, ${pr.url}\nBetroffene Rezepte: ${[...(job?.betroffeneRezepte || [])].join(', ') || '(unbekannt)'}` });
      return textAntwort(pr);
    }),
  );

  server.registerTool(
    'pr_vorschau',
    {
      title: 'Pull Request vorschauen',
      description:
        'Liefert Dateiliste, Prüfergebnis (pruefe-rezepte.py und build-rezepte.py --check auf dem Stand des PR), Bild-Links, nennt die ' +
        'betroffenen -en-Seiten und die aktuelle head_sha. Merkt sich die head_sha, auf der geprüft wurde - nur diese darf gemergt werden.',
      inputSchema: { pr: z.number().int() },
    },
    async ({ pr }) => {
      try {
        const info = await github.prLesen(pr);
        await repo.sicherstellenUndAktualisieren();
        await repo.branchAuschecken(info.branch);
        const dateien = await github.prDateien(pr);
        const verstoesse = dateien.filter((d) => !repo.istErlaubteDatei(d.datei));
        const betroffeneIds = aktuellerAuftrag()?.betroffeneRezepte ? [...aktuellerAuftrag().betroffeneRezepte] : [];
        const befund = betroffeneIds.length ? await scripts.pruefeRezepteFuerIds(betroffeneIds) : { anzahl_befunde: 0, befund: {} };
        const buildCheck = await scripts.buildRezepte({ check: true });
        const enSeiten = dateien.filter((d) => d.datei.endsWith('-en.html')).map((d) => d.datei);
        const bilder = dateien.filter((d) => /\.(jpg|png)$/.test(d.datei)).map((d) => `https://raw.githubusercontent.com/${repo.GITHUB_REPO}/${info.branch}/${d.datei}`);

        const job = aktuellerAuftrag();
        if (job) job.letzterGeprueftHeadShaProPr.set(pr, info.head_sha);

        return textAntwort({
          pr,
          head_sha: info.head_sha,
          dateien: dateien.map((d) => d.datei),
          dateigrenze_verstoesse: verstoesse.map((d) => d.datei),
          pruefung_befunde: befund.befund,
          build_check_sauber: buildCheck.ok,
          build_check_ausgabe: buildCheck.stdout,
          betroffene_en_seiten: enSeiten,
          bild_vorschau_links: bilder,
          hinweis_englische_fassung: enSeiten.length ? `Englische Seiten betroffen: ${enSeiten.join(', ')}` : 'Keine englischen Seiten in diesem PR geändert.',
        });
      } catch (err) {
        return fehlerAntwort(`Fehler: ${err.message}`);
      }
    },
  );

  server.registerTool(
    'pr_mergen',
    {
      title: 'Pull Request mergen',
      description:
        'Mergt nur, wenn: okay_wortlaut nicht leer ist (wird protokolliert), head_sha die zuletzt mit pr_vorschau geprüfte ist und der ' +
        'aktuellen PR-head_sha entspricht, alle Dateien in der Dateigrenze liegen, pruefe-rezepte.py 0 Befunde meldet und build-rezepte.py ' +
        '--check keine weitere Änderung ergibt. Merge mit Merge-Commit, danach Live-Prüfung jeder neuen/geänderten Seite und jedes Bildes.',
      inputSchema: { pr: z.number().int(), head_sha: z.string(), okay_wortlaut: z.string().min(1, 'okay_wortlaut darf nicht leer sein') },
    },
    mitSperreUndRatenlimit('pr_mergen', async ({ pr, head_sha, okay_wortlaut }) => {
      const job = aktuellerAuftrag();
      const geprueftSha = job?.letzterGeprueftHeadShaProPr.get(pr);
      if (!geprueftSha) return fehlerAntwort('Kein pr_vorschau-Lauf für diesen PR bekannt - erst pr_vorschau aufrufen.');
      if (geprueftSha !== head_sha) return fehlerAntwort(`head_sha stimmt nicht mit der zuletzt geprüften (${geprueftSha}) überein. pr_vorschau erneut aufrufen.`);

      const aktuell = await github.prLesen(pr);
      if (aktuell.head_sha !== head_sha) {
        return fehlerAntwort(`Der PR hat inzwischen neue Commits (aktuelle head_sha ${aktuell.head_sha}) - pr_vorschau erneut aufrufen und neu prüfen.`);
      }

      await repo.branchAuschecken(aktuell.branch);
      const dateien = await github.prDateien(pr);
      const verstoesse = dateien.filter((d) => !repo.istErlaubteDatei(d.datei));
      if (verstoesse.length) return fehlerAntwort(`Merge-Sperre: Dateien außerhalb der Dateigrenze: ${verstoesse.map((d) => d.datei).join(', ')}`);

      const betroffeneIds = job?.betroffeneRezepte ? [...job.betroffeneRezepte] : [];
      const befund = betroffeneIds.length ? await scripts.pruefeRezepteFuerIds(betroffeneIds) : { anzahl_befunde: 0, befund: {} };
      if (befund.anzahl_befunde > 0) return fehlerAntwort(`Merge-Sperre: pruefe-rezepte.py meldet Befunde: ${JSON.stringify(befund.befund)}`);

      const buildCheck = await scripts.buildRezepte({ check: true });
      if (!buildCheck.ok) return fehlerAntwort(`Merge-Sperre: build-rezepte.py --check ergibt noch eine Änderung oder einen Fehler:\n${buildCheck.stdout}\n${buildCheck.stderr}`);

      const ergebnis = await github.prMergen({ nummer: pr, headSha: head_sha, nachricht: `Rezepte: PR #${pr} mergen (okay: "${okay_wortlaut}")` });
      await schreibaktionProtokollieren({ aktion: 'pr_mergen', collection: 'github', datensatzId: String(pr), neu: ergebnis.sha, auftragOderPr: String(pr), okayWortlaut: okay_wortlaut });

      const live = await liveAbrufen(dateien.map((d) => d.datei).filter((d) => d.endsWith('.html') || /\.(jpg|png)$/.test(d)));

      await leitstandZusammenfassungSchreiben({
        text: `REZEPTE-MCP MERGE PR #${pr}: Commit ${ergebnis.sha}\n\nSeiten: ${live.map((l) => `${l.pfad} (${l.status})`).join('\n')}\n\nokay_wortlaut: "${okay_wortlaut}"`,
      });

      if (job) {
        job.branch = null;
        job.betroffeneRezepte = new Set();
      }

      return textAntwort({ commit: ergebnis.sha, gemergt: ergebnis.gemergt, live_pruefung: live });
    }),
  );

  return server;
}

// ---------------------------------------------------------------------
// Hilfsfunktionen
// ---------------------------------------------------------------------

async function sicherstelleRepoVorhanden() {
  await repo.sicherstellenUndAktualisieren();
}

function parseWertFuerFeld(feld, neu) {
  const NUMERISCH = ['portionen', 'zeit_zubereitung', 'zeit_gesamt', 'kcal', 'eiweiss', 'kohlenhydrate', 'fett', 'ballaststoffe', 'menge', 'nummer'];
  if (NUMERISCH.includes(feld) && typeof neu !== 'number') {
    const n = Number(neu);
    return Number.isNaN(n) ? neu : n;
  }
  return neu;
}

function baueSlug(name) {
  const basis = name
    .toLowerCase()
    .replace(/ä/g, 'a')
    .replace(/ö/g, 'o')
    .replace(/ü/g, 'u')
    .replace(/ß/g, '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return `rezept-${basis}`;
}

function pruefeBerechnetesTag(name, rezept, grenzen) {
  const kcal = Number(rezept.kcal || 0);
  const anteil = (feld) => (kcal ? (4 * Number(rezept[feld] || 0)) / kcal * 100 : null);
  switch (name) {
    case 'High-Protein': {
      const a = anteil('eiweiss');
      return a !== null && a >= grenzen['High-Protein'] ? { erlaubt: true } : { erlaubt: false, grund: `Eiweiß-Anteil ${a?.toFixed(1)} % unter Grenze ${grenzen['High-Protein']} %` };
    }
    case 'High-Carb': {
      const a = anteil('kohlenhydrate');
      return a !== null && a >= grenzen['High-Carb'] ? { erlaubt: true } : { erlaubt: false, grund: `Kohlenhydrat-Anteil ${a?.toFixed(1)} % unter Grenze ${grenzen['High-Carb']} %` };
    }
    case 'Low-Carb': {
      const a = anteil('kohlenhydrate');
      return a !== null && a <= grenzen['Low-Carb'] ? { erlaubt: true } : { erlaubt: false, grund: `Kohlenhydrat-Anteil ${a?.toFixed(1)} % über Grenze ${grenzen['Low-Carb']} %` };
    }
    case 'Kalorienarm':
      return kcal && kcal <= grenzen.Kalorienarm ? { erlaubt: true } : { erlaubt: false, grund: `${kcal} kcal über Grenze ${grenzen.Kalorienarm} kcal` };
    case 'Schnell und einfach': {
      const z = Number(rezept.zeit_gesamt || 0);
      return z > 0 && z <= grenzen['Schnell und einfach'] ? { erlaubt: true } : { erlaubt: false, grund: `${z} Min. über Grenze ${grenzen['Schnell und einfach']} Min.` };
    }
    default:
      return { erlaubt: false, grund: 'unbekanntes berechnetes Tag' };
  }
}

async function schreibeJson(relPfad, daten) {
  const { writeFile } = await import('node:fs/promises');
  await writeFile(repo.absolutePfad(relPfad), `${JSON.stringify(daten, null, 2)}\n`, 'utf-8');
}

async function liveAbrufen(pfade) {
  const ergebnisse = [];
  const deadline = Date.now() + 5 * 60 * 1000;
  for (const pfad of pfade) {
    let status = null;
    let versucheMit504 = 0;
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`${LIVE_BASE_URL}/${pfad}`, { method: 'HEAD' });
        status = res.status;
        if (status === 200) break;
        if (status === 504 && versucheMit504 === 0) {
          versucheMit504 += 1;
        }
      } catch {
        status = 'fehler';
      }
      await new Promise((r) => setTimeout(r, 10000));
    }
    ergebnisse.push({ pfad, status });
  }
  return ergebnisse;
}

// ---------------------------------------------------------------------
// Express / MCP Streamable HTTP Transport
// ---------------------------------------------------------------------

const app = express();
app.use(express.json());

const sessions = new Map();

async function mcpHandler(req, res) {
  const sessionId = req.headers['mcp-session-id'];
  try {
    let transport;
    const session = sessionId ? sessions.get(sessionId) : undefined;

    if (session) {
      transport = session.transport;
    } else if (!sessionId && isInitializeRequest(req.body)) {
      const server = buildServer();
      transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (sid) => {
          sessions.set(sid, { transport, server });
        },
      });
      transport.onclose = () => {
        const sid = transport.sessionId;
        if (sid) sessions.delete(sid);
      };
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
      return;
    } else if (sessionId) {
      res.status(404).json({ jsonrpc: '2.0', error: { code: -32001, message: 'Session not found' }, id: null });
      return;
    } else {
      res.status(400).json({ jsonrpc: '2.0', error: { code: -32000, message: 'Bad Request: No valid session ID provided' }, id: null });
      return;
    }

    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    console.error('MCP request failed:', err);
    if (!res.headersSent) {
      res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal server error' }, id: null });
    }
  }
}

app.post(`/mcp/${MCP_SECRET}`, mcpHandler);
app.get(`/mcp/${MCP_SECRET}`, mcpHandler);
app.delete(`/mcp/${MCP_SECRET}`, mcpHandler);

app.get('/healthz', (req, res) => res.send('ok'));

app.listen(PORT, () => {
  console.log(`rezepte-mcp läuft auf Port ${PORT}`);
});

// Jede Schreibaktion in eine PocketBase-Collection rezepte_protokoll
// schreiben (Zeit, Aktion, Collection, Datensatz-ID, Feld, Alt, Neu, Grund,
// PR/Auftrag, okay_wortlaut) und je PR/Merge eine kurze Zusammenfassung als
// Schritt im Leitstand-Projekt "Rezepte" anlegen - unter Beachtung der
// Schritt-28-Regel (Anweisung 3.3, Abschnitt 11): zaehlt das Projekt schon 28
// Schritte, erst "FORTSETZUNG in <Name> N" anlegen und dort weiterschreiben.
import { pbFetch, pbAll, nowIso } from './pocketbase.js';

const BASIS_PROJEKT_NAME = process.env.LEITSTAND_PROJEKT_NAME || 'Rezepte';
const MAX_SCHRITTE_PRO_PROJEKT = 28;
const MAX_ZEICHEN_JE_TEIL = 4500;

async function schreibaktionProtokollieren({ aktion, collection, datensatzId, feld, alt, neu, grund, auftragOderPr, okayWortlaut }) {
  try {
    await pbFetch('/api/collections/rezepte_protokoll/records', {
      method: 'POST',
      body: JSON.stringify({
        zeit: nowIso(),
        aktion,
        collection: collection ?? '',
        datensatz_id: datensatzId ?? '',
        feld: feld ?? '',
        alt: alt === undefined ? '' : String(alt),
        neu: neu === undefined ? '' : String(neu),
        grund: grund ?? '',
        auftrag_oder_pr: auftragOderPr ?? '',
        okay_wortlaut: okayWortlaut ?? '',
      }),
    });
  } catch (err) {
    // Das Protokoll darf den eigentlichen Schreibvorgang nicht verhindern,
    // aber der Fehler muss sichtbar bleiben (siehe BAU-MELDUNG, offener Punkt
    // zu fehlenden Leitstand-Rechten des Kontos).
    return { protokolliert: false, fehler: err.message };
  }
  return { protokolliert: true };
}

function escapeRegexLiteral(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function findeAktuellesProjekt(baseName) {
  const kandidaten = await pbAll('projekte', `name~"${baseName.replace(/"/g, '\\"')}"`);
  const passendesMuster = new RegExp(`^${escapeRegexLiteral(baseName)}( \\d+)?$`);
  const passend = kandidaten
    .filter((p) => passendesMuster.test(p.name))
    .map((p) => {
      const m = p.name.match(/ (\d+)$/);
      return { ...p, nummer: m ? parseInt(m[1], 10) : 1 };
    });
  passend.sort((a, b) => b.nummer - a.nummer);
  return passend[0];
}

async function zaehleSchritte(projektId) {
  const schritte = await pbAll('projekt_schritte', `projekt="${projektId}"`);
  return schritte.length;
}

function teileText(text, maxZeichen) {
  if (text.length <= 5000) return [text];
  const teile = [];
  let rest = text;
  while (rest.length > maxZeichen) {
    let schnitt = rest.lastIndexOf('\n\n', maxZeichen);
    if (schnitt < maxZeichen * 0.5) schnitt = maxZeichen;
    teile.push(rest.slice(0, schnitt).trimEnd());
    rest = rest.slice(schnitt).trimStart();
  }
  if (rest) teile.push(rest);
  return teile.map((t, i) => `${t}\n\n(Teil ${i + 1}/${teile.length})`);
}

// Legt die Zusammenfassung als neuen Schritt an. antwortAuf wird nur
// verwendet, wenn kein Projektwechsel (Fortsetzung) stattfand - sonst gehoert
// der neue Schritt ins neue Projekt, wo der referenzierte Schritt nicht liegt.
async function leitstandZusammenfassungSchreiben({ text, antwortAuf, erledigt = false }) {
  let projekt = await findeAktuellesProjekt(BASIS_PROJEKT_NAME);
  if (!projekt) {
    return { geschrieben: false, fehler: `Leitstand-Projekt "${BASIS_PROJEKT_NAME}" nicht gefunden - Zusammenfassung nicht geschrieben.` };
  }

  try {
    const anzahl = await zaehleSchritte(projekt.id);
    if (anzahl >= MAX_SCHRITTE_PRO_PROJEKT) {
      const naechsteNummer = projekt.nummer + 1;
      const neuerName = `${BASIS_PROJEKT_NAME} ${naechsteNummer}`;
      let neuesProjekt = (await pbAll('projekte', `name="${neuerName}"`))[0];
      if (!neuesProjekt) {
        neuesProjekt = await pbFetch('/api/collections/projekte/records', {
          method: 'POST',
          body: JSON.stringify({ name: neuerName, status: 'in_arbeit', quelle: 'leitstand', erstellt: nowIso(), aktualisiert: nowIso() }),
        });
      }
      await pbFetch('/api/collections/projekt_schritte/records', {
        method: 'POST',
        body: JSON.stringify({
          projekt: projekt.id,
          text: `FORTSETZUNG in ${neuerName}`,
          autor: 'claude',
          erledigt: false,
          position: Date.now(),
          erstellt: nowIso(),
          aktualisiert: nowIso(),
        }),
      });
      projekt = { ...neuesProjekt, nummer: naechsteNummer };
      antwortAuf = undefined;
    }

    const teile = teileText(text, MAX_ZEICHEN_JE_TEIL);
    let letzteId = antwortAuf;
    const angelegteIds = [];
    for (const [i, teil] of teile.entries()) {
      const now = nowIso();
      const body = { projekt: projekt.id, text: teil, autor: 'claude', erledigt: i === teile.length - 1 ? erledigt : false, erstellt: now, aktualisiert: now };
      if (letzteId) body.antwort_auf = letzteId;
      else body.position = Date.now() + i;
      const data = await pbFetch('/api/collections/projekt_schritte/records', { method: 'POST', body: JSON.stringify(body) });
      angelegteIds.push(data.id);
      letzteId = data.id;
    }
    return { geschrieben: true, projektId: projekt.id, projektName: projekt.name, schrittIds: angelegteIds };
  } catch (err) {
    return { geschrieben: false, fehler: err.message };
  }
}

export { schreibaktionProtokollieren, leitstandZusammenfassungSchreiben };

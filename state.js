// Prozessweiter Zustand: Ratenlimit (60 Schreibaktionen/Stunde) und
// Auftragssperre (immer nur ein Lauf gleichzeitig). Lebt nur im
// Prozessspeicher - ein Neustart des Containers verliert ihn, siehe
// README "Offene Punkte".

const WRITE_LIMIT_PRO_STUNDE = 60;
const writeTimestamps = [];

class SperreAktivError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SperreAktivError';
  }
}

class RatenlimitError extends Error {
  constructor(message) {
    super(message);
    this.name = 'RatenlimitError';
  }
}

function pruefeRatenlimit() {
  const jetzt = Date.now();
  const vorEinerStunde = jetzt - 60 * 60 * 1000;
  while (writeTimestamps.length && writeTimestamps[0] < vorEinerStunde) {
    writeTimestamps.shift();
  }
  if (writeTimestamps.length >= WRITE_LIMIT_PRO_STUNDE) {
    const wartenBisMs = writeTimestamps[0] + 60 * 60 * 1000 - jetzt;
    const wartenMin = Math.ceil(wartenBisMs / 60000);
    throw new RatenlimitError(
      `Obergrenze erreicht: ${WRITE_LIMIT_PRO_STUNDE} Schreibaktionen pro Stunde. Bitte in etwa ${wartenMin} Minute(n) erneut versuchen.`,
    );
  }
}

function zaehleSchreibaktion() {
  writeTimestamps.push(Date.now());
}

// Auftragssperre: ein einzelner Platzhalter fuer den laufenden Auftrag.
// Enthaelt zusaetzlich den Job-Zustand (aktiver Branch, geprueften
// head_sha, betroffene Rezept-IDs) - siehe repo.js/github.js.
let aktiverAuftrag = null;

function auftragStarten(label) {
  if (aktiverAuftrag) {
    throw new SperreAktivError(
      `Es läuft bereits ein anderer Auftrag ("${aktiverAuftrag.label}", gestartet ${new Date(aktiverAuftrag.seit).toISOString()}). Bitte warten, bis er fertig ist.`,
    );
  }
  aktiverAuftrag = {
    label,
    seit: Date.now(),
    branch: null,
    betroffeneRezepte: new Set(),
    letzterGeprueftHeadShaProPr: new Map(),
  };
  return aktiverAuftrag;
}

function auftragBeenden() {
  aktiverAuftrag = null;
}

function aktuellerAuftrag() {
  return aktiverAuftrag;
}

// Ausserhalb eines expliziten "Auftrags" (z.B. ein einzelner rezept_aendern-Aufruf
// ohne vorherigen Branch-Schritt) soll trotzdem nur ein Schreibvorgang gleichzeitig
// laufen. holeOderStarteAuftrag liefert den bestehenden Auftrag oder legt einen
// impliziten an, damit Werkzeuge, die unabhaengig voneinander aufgerufen werden
// (z.B. rezept_aendern direkt), nicht an der Sperre scheitern, solange nichts
// anderes laeuft.
function holeOderStarteImplizitenAuftrag(label) {
  if (aktiverAuftrag) return aktiverAuftrag;
  return auftragStarten(label);
}

export {
  SperreAktivError,
  RatenlimitError,
  pruefeRatenlimit,
  zaehleSchreibaktion,
  auftragStarten,
  auftragBeenden,
  aktuellerAuftrag,
  holeOderStarteImplizitenAuftrag,
};

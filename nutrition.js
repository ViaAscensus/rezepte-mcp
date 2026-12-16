// Nachrechnen aus den Zutatenzeilen. Falle aus CLAUDE.md:
// zutaten.naehrwerte_pro_100g traegt trotz seines Namens die absoluten Werte
// fuer die eingetragene Menge, nicht Werte je 100 g - Gegenrechnung ist daher
// Summe der Zeilen geteilt durch portionen. Format der Zeile:
// "90g K / 16g E / 2g F / 454 kcal". Ballaststoffe kommen in diesem Format
// nicht vor (siehe CLAUDE.md) und werden hier nicht geprueft.
const ZEILE_RE = /([\d.,]+)\s*g\s*K\s*\/\s*([\d.,]+)\s*g\s*E\s*\/\s*([\d.,]+)\s*g\s*F\s*\/\s*([\d.,]+)\s*kcal/i;

function parseNaehrwerteZeile(s) {
  const m = ZEILE_RE.exec(s || '');
  if (!m) return null;
  const num = (x) => parseFloat(x.replace(',', '.'));
  return { kohlenhydrate: num(m[1]), eiweiss: num(m[2]), fett: num(m[3]), kcal: num(m[4]) };
}

function summeAusZutaten(zutatenZeilen) {
  const summe = { kcal: 0, eiweiss: 0, kohlenhydrate: 0, fett: 0 };
  let fehlend = 0;
  for (const z of zutatenZeilen) {
    const w = parseNaehrwerteZeile(z.naehrwerte_pro_100g);
    if (!w) {
      fehlend += 1;
      continue;
    }
    summe.kcal += w.kcal;
    summe.eiweiss += w.eiweiss;
    summe.kohlenhydrate += w.kohlenhydrate;
    summe.fett += w.fett;
  }
  return { summe, fehlend };
}

function jePortion(summe, portionen) {
  if (!portionen) return null;
  return {
    kcal: summe.kcal / portionen,
    eiweiss: summe.eiweiss / portionen,
    kohlenhydrate: summe.kohlenhydrate / portionen,
    fett: summe.fett / portionen,
  };
}

// 10 % Toleranz, bei erwarteten Gramm-Werten unter 2 g stattdessen 0,5 g
// absolut (kcal hat keine Gramm-Grenze, nur die 10 %).
function innerhalbToleranz(gespeichert, erwartet, feld) {
  const abweichung = Math.abs(gespeichert - erwartet);
  if (feld === 'kcal') {
    return erwartet === 0 ? gespeichert === 0 : abweichung <= erwartet * 0.1;
  }
  if (erwartet < 2) {
    return abweichung <= 0.5;
  }
  return abweichung <= erwartet * 0.1;
}

const NAEHRWERT_FELDER = ['kcal', 'eiweiss', 'kohlenhydrate', 'fett'];

export { parseNaehrwerteZeile, summeAusZutaten, jePortion, innerhalbToleranz, NAEHRWERT_FELDER };

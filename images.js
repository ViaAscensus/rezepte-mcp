// Teaserbilder: ruft die vorhandene Logik aus tools/rezept-bilder.py
// unveraendert auf (Webhook rezept-bild, .png/.jpg/-og.png). "Ohne Angabe nur
// fuer Rezepte ohne Bild" und "vorhandenes Bild nur bei ausdruecklich genanntem
// Slug ueberschreiben" sind bereits das Standardverhalten des Skripts selbst.
import { laufPython } from './scripts.js';

async function bilderErzeugen({ slugs = [], trocken = false } = {}) {
  const args = ['tools/rezept-bilder.py', ...slugs];
  if (trocken) args.push('--prompt');
  const { code, stdout, stderr } = await laufPython(args, { timeout: 10 * 60 * 1000 });
  return { code, stdout, stderr, ok: code === 0 };
}

export { bilderErzeugen };

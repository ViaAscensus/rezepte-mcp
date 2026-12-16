import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseNaehrwerteZeile, summeAusZutaten, jePortion, innerhalbToleranz } from '../nutrition.js';

test('parseNaehrwerteZeile liest das Format "90g K / 16g E / 2g F / 454 kcal"', () => {
  const w = parseNaehrwerteZeile('90g K / 16g E / 2g F / 454 kcal');
  assert.deepEqual(w, { kohlenhydrate: 90, eiweiss: 16, fett: 2, kcal: 454 });
});

test('summeAusZutaten summiert mehrere Zeilen und zaehlt fehlende', () => {
  const { summe, fehlend } = summeAusZutaten([
    { naehrwerte_pro_100g: '10g K / 5g E / 1g F / 100 kcal' },
    { naehrwerte_pro_100g: '20g K / 10g E / 2g F / 200 kcal' },
    { naehrwerte_pro_100g: '' },
  ]);
  assert.deepEqual(summe, { kcal: 300, eiweiss: 15, kohlenhydrate: 30, fett: 3 });
  assert.equal(fehlend, 1);
});

test('jePortion teilt korrekt (Falle: naehrwerte_pro_100g ist absolut, nicht je 100g)', () => {
  const p = jePortion({ kcal: 1000, eiweiss: 60, kohlenhydrate: 100, fett: 40 }, 2);
  assert.deepEqual(p, { kcal: 500, eiweiss: 30, kohlenhydrate: 50, fett: 20 });
});

test('innerhalbToleranz: 10 % bei groesseren Werten, 0,5g absolut unter 2g, kcal ohne g-Grenze', () => {
  assert.equal(innerhalbToleranz(110, 100, 'kcal'), true); // 10% genau an der Grenze
  assert.equal(innerhalbToleranz(111, 100, 'kcal'), false);
  assert.equal(innerhalbToleranz(1.4, 1.0, 'eiweiss'), true); // erwartet<2g -> 0.5g absolut
  assert.equal(innerhalbToleranz(1.6, 1.0, 'eiweiss'), false);
  assert.equal(innerhalbToleranz(11, 10, 'fett'), true); // 10% von 10 = 1
  assert.equal(innerhalbToleranz(11.1, 10, 'fett'), false);
});

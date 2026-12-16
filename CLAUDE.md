# rezepte-mcp

Remote-MCP-Server für den Rezeptagenten. Details: `README.md`.

## Grundregel

Dieser Dienst ruft die vorhandenen Skripte aus `ascensus-homepage/tools`
unverändert auf (`pruefe-rezepte.py`, `build-rezepte.py`, `rezept-bilder.py`,
`berechne-tags.py`) statt deren Allergen-/Diät-/Tag-/Nährwert-Logik
nachzubauen. Wird dort eine Regel geändert (z. B. eine neue Schwelle in
`berechne-tags.py`), gilt sie hier automatisch mit, ohne diesen Dienst
anzufassen - **solange** sich die Kommandozeilen-Schnittstelle der Skripte
(Argumente, `--json`-Format, Exit-Codes) nicht ändert. Ändert sich die, hier
`scripts.js` anpassen.

## Sperren nicht aufweichen

Die in `README.md` ("Sperren") dokumentierten Schreibregeln sind Patricks
ausdrückliche Vorgabe aus dem BAUAUFTRAG (Leitstand-Projekt "Rezepte",
11.12.2026). Nicht von sich aus lockern, auch nicht für einen scheinbar
plausiblen Einzelfall - bei einem Konflikt zwischen einer Anfrage und einer
Sperre: Patrick fragen, nicht die Sperre umgehen.

## Auftrags-Branch

`repo.js` haelt genau einen Klon von `ascensus-homepage` und genau einen
aktiven Branch pro Auftrag (`state.js`, Auftragssperre). Tools, die den
Branch brauchen (`rezept_veroeffentlichen_eintragen`, `rezepte_en_setzen`,
`seiten_bauen`, `bilder_erzeugen`, `pr_anlegen`), rufen
`sicherstelleAktivenBranch()` auf und legen bei Bedarf selbst einen Branch
an - nie von Hand einen zweiten Branch-Mechanismus daneben bauen.

## Tests

`npm test` läuft ohne Netzwerk gegen eine Mock-PocketBase (siehe `test/`).
Ein neues Werkzeug mit Schreibzugriff braucht mindestens: einen Test für den
richtigen Alt-Wert, einen für den falschen, einen für `trocken=true`.

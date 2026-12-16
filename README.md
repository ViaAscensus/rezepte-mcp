# rezepte-mcp

Remote-MCP-Server für den Rezeptagenten (claude.ai Chat/Cowork-Projekt
"Rezeptagent"): PocketBase-Korrekturen, Prüfen, Seiten bauen, Teaserbilder
erzeugen, Pull Request anlegen und mergen für
[`ascensus-homepage`](https://github.com/ViaAscensus/ascensus-homepage).
Gebaut nach dem BAUAUFTRAG aus dem Leitstand-Projekt "Rezepte"
(11.12.2026, Teil 1–4).

Eigener Dienst, eigenes PocketBase-Konto, eigenes GitHub-Token - teilt sich
nichts mit `leitstand-mcp` oder dem `claude-rezepte@ascensus.fit`-Konto, das
`ascensus-homepage/tools/*.py` manuell benutzt. Die Skripte dort ruft dieser
Dienst **unverändert** auf, statt ihre Allergen-/Diät-/Tag-Logik nachzubauen.

## Werkzeuge

**Lesen**

| Tool | Zweck |
|---|---|
| `rezepte_liste` | Rezepte filtern (eiweiss_min, kategorie, tag, name, sort, limit), inkl. `veroeffentlicht` |
| `rezepte_lesen` | Volle Rezepte (Zutaten, Schritte) für gegebene IDs |

**Schreiben** (alle mit `grund` als Pflichtfeld, `trocken=true` als Probelauf)

| Tool | Zweck |
|---|---|
| `rezept_aendern` | Ein Feld eines Rezepts ändern (name, kategorie, portionen, Zeiten, Nährwerte, allergene, status) |
| `zutat_aendern` | Ein Feld einer Zutat ändern (zutat, menge, einheit, gruppe, anmerkung, naehrwerte_pro_100g) |
| `schritt_aendern` | Ein Feld eines Zubereitungsschritts ändern (anweisung, nummer) |
| `tags_aendern` | Tags eines Rezepts setzen (über Namen) |
| `schritt_loeschen` | Einen einzelnen `schritte`-Datensatz löschen (einzige löschbare Collection) |

**Prüfen**

| Tool | Zweck |
|---|---|
| `rezepte_pruefen` | `tools/pruefe-rezepte.py --json`, gefiltert auf die genannten IDs |

**Seiten, Bilder, Repo**

| Tool | Zweck |
|---|---|
| `slug_vorschlagen` | Slug-Vorschlag + Freiheitsprüfung |
| `rezept_veroeffentlichen_eintragen` | Eintrag in `slug-map.json` + `reihenfolge.json` |
| `rezepte_en_setzen` | Englische Texte in `rezepte-en.json` |
| `seiten_bauen` | `pruefe-rezepte.py` + `build-rezepte.py`, dann committen/pushen |
| `bilder_erzeugen` | Teaserbilder über `rezept-bilder.py` |

**Pull Request / Merge**

| Tool | Zweck |
|---|---|
| `pr_anlegen` | PR gegen `main` anlegen |
| `pr_vorschau` | Dateiliste, Prüfstand, Bild-Links, head_sha merken |
| `pr_mergen` | Nur mit `okay_wortlaut`, passender head_sha, 0 Befunden, sauberem `build --check` |

## Sperren

- **Nie löschbar:** Rezepte, Zutaten, Tags, Verknüpfungen. **Nie anlegbar:** neue Rezepte.
  Nur die oben genannten Felder sind je Tool schreibbar.
- **Alt-Wert-Prüfung:** jede Schreibaktion liest zuerst den aktuellen Wert und
  bricht ab, wenn er nicht genau `alt` entspricht.
- **Nährwerte:** Abweichung zur Zutatensumme (siehe CLAUDE.md, "Falle" bei
  `naehrwerte_pro_100g`) über 10 % (bzw. 0,5 g bei Werten unter 2 g) wird
  abgelehnt.
- **Berechnete Tags** (High-Protein, High-Carb, Low-Carb, Kalorienarm,
  Schnell und einfach): nur setzbar, wenn die Schwelle aus
  `tools/berechne-tags.py` (`GRENZE`) erfüllt ist - die Zahlen werden zur
  Laufzeit aus dem Skript gelesen, nie kopiert.
- **Ballaststoffreich:** nur mit `ballaststoffe ≥ 5 g` je Portion **und**
  einem Beleg über `naehrwerte_bls`. Dieses Feld steht nicht in der von
  CLAUDE.md dokumentierten `zutaten`-Feldliste - die Prüfung lehnt im
  Zweifel ab, siehe "Offene Punkte".
- **Diät-Tags / Allergene:** nach jeder betroffenen Änderung prüft
  `tools/pruefe-rezepte.py` live; bei Befund wird die Änderung
  zurückgerollt.
- **zeit_gesamt** muss größer als 0 und mindestens `zeit_zubereitung` sein.
- **Dateigrenze** (Commit und Merge): `rezepte.html`, `rezepte-en.html`,
  `rezept-*.html`, `rezept-*-en.html`, `rezept-*.jpg`, `rezept-*.png`,
  `rezept-*-og.png`, `sitemap.xml`, `tools/slug-map.json`,
  `tools/reihenfolge.json`, `tools/rezepte-en.json`. Jede andere Datei
  bricht den Commit/Merge ab.
- **Obergrenze:** höchstens 60 Schreibaktionen pro Stunde, danach Fehler mit
  Wartezeit.
- **Auftragssperre:** nur ein Auftrag (Branch/Job) gleichzeitig.
- **Merge** nur mit nicht-leerem `okay_wortlaut` (wird protokolliert), exakt
  der zuletzt mit `pr_vorschau` geprüften `head_sha`, 0 Befunden und
  unverändertem `build --check`. Merge-Commit, danach Live-Abruf jeder
  neuen/geänderten Seite und jedes Bildes (bis ~5 Minuten).

## Protokoll

Jede Schreibaktion landet in der PocketBase-Collection `rezepte_protokoll`
(Zeit, Aktion, Collection, Datensatz-ID, Feld, Alt, Neu, Grund,
Auftrag/PR, `okay_wortlaut`). Zusätzlich legt der Dienst je PR und je Merge
eine kurze Zusammenfassung als Schritt im Leitstand-Projekt "Rezepte" an -
zählt dessen jeweils aktuellstes Projekt schon 28 Schritte, wird zuerst
automatisch "FORTSETZUNG in Rezepte N" angelegt (Anweisung 3.3, Abschnitt 11).

## Umgebungsvariablen

Siehe `.env.example`. Pflicht: `PB_API_CLIENTS_EMAIL`,
`PB_API_CLIENTS_PASSWORD`, `GITHUB_TOKEN`, `MCP_SECRET`.

## Einrichtung

1. **PocketBase:** neues Konto in `api_clients`, nur für diesen Dienst
   (nicht das von `leitstand-mcp` oder `ascensus-homepage/tools` mitbenutzen).
   Rechte: `rezepte`, `zutaten`, `schritte` (lesen, ändern, `schritte`
   zusätzlich löschen), `tags` + Tag-Verknüpfungen (lesen), neue Collection
   `rezepte_protokoll` (anlegen, lesen - nie ändern/löschen). **Zusätzlich
   nötig** (im BAUAUFTRAG Teil 1 nicht vorgesehen, siehe "Offene Punkte"):
   Lese-/Schreibrecht auf `projekte`/`projekt_schritte` für die
   Leitstand-Zusammenfassung.
2. **GitHub:** Fine-grained Token, nur für `ViaAscensus/ascensus-homepage`,
   `Contents` und `Pull requests`, beide "Read and write".
3. **Coolify:** neue Anwendung aus diesem Repo, Build Pack **Dockerfile**,
   Port 3000. Umgebungsvariablen aus `.env.example` setzen,
   `PB_API_CLIENTS_PASSWORD`, `GITHUB_TOKEN` und `MCP_SECRET` als "Secret".
   Domain z. B. `rezepte-mcp.ascensus.fit`.
4. Deployen, `https://<domain>/healthz` sollte `ok` liefern.
5. In claude.ai unter **Settings → Connectors → Add custom connector**:
   URL `https://<domain>/mcp/<MCP_SECRET>`.

## Lokal testen

```bash
npm install
npm test     # Mock-PocketBase, Kindprozess, kein Netzwerk nötig
MCP_SECRET=test PB_API_CLIENTS_EMAIL=... PB_API_CLIENTS_PASSWORD=... GITHUB_TOKEN=... node server.js
curl http://localhost:3000/healthz
```

`npm test` deckt: `/healthz`, falscher Pfad → 404, Secret nicht im Log,
echter MCP-Handshake (alle 16 Werkzeuge sichtbar), `trocken=true` schreibt
nachweislich nichts, falscher Alt-Wert wird abgelehnt. Tests mit echten
Sperren, echtem Merge, Obergrenze und Dateigrenze-Schmuggel brauchen die
echte Umgebung (Repo-Push, GitHub-API, Coolify) und sind **nicht**
Teil von `npm test` - das ist die Abnahme laut BAUAUFTRAG Teil 4, die über
den eingerichteten Connector läuft, nicht über diesen Testlauf.

## Offene Punkte

- **`naehrwerte_bls`** für die Ballaststoffreich-Sperre steht nicht in der
  von `ascensus-homepage/CLAUDE.md` dokumentierten `zutaten`-Feldliste - die
  Prüfung sucht es best-effort (`rezept.naehrwerte_bls` oder
  `naehrwerte_quelle === 'bls'`) und lehnt im Zweifel ab, statt zu raten.
  Muss geklärt werden, bevor erstmals "Ballaststoffreich" vergeben wird.
- Die Leitstand-Zusammenfassung nach PR/Merge braucht zusätzliches
  Lese-/Schreibrecht des `api_clients`-Kontos auf `projekte`/
  `projekt_schritte` - ohne das meldet `schreibaktionProtokollieren`/
  `leitstandZusammenfassungSchreiben` den Fehler in der Antwort, blockiert
  aber den Merge selbst nicht.
- `N8N_BILD_URL` ist nicht verdrahtet: `tools/rezept-bilder.py` läuft
  unverändert und hat den Webhook fest im Code - eine Änderung daran
  widerspräche "Skripte nur ausführen, nie bearbeiten".
- Auftragszustand (aktiver Branch, geprüfte `head_sha` je PR, betroffene
  Rezept-IDs) lebt nur im Prozessspeicher, nicht in PocketBase - ein
  Neustart des Containers mitten in einem Auftrag verliert ihn. Für einen
  Single-Instance-Dienst mit einer Auftragssperre ist das tolerierbar,
  sollte aber vor einem Neustart während eines laufenden Auftrags beachtet
  werden.
- `rezepte_liste`s `veroeffentlicht`-Feld liest `tools/slug-map.json` per
  GitHub-API vom `main`-Branch (nicht aus dem lokalen Auftrags-Klon) - bei
  einem laufenden Auftrag, der `slug-map.json` schon auf dem Branch
  geändert hat, aber noch nicht gemergt ist, zeigt `rezepte_liste` den
  **gemergten** Stand, nicht den Branch-Stand.
- Die Abnahme laut BAUAUFTRAG Teil 4 (die drei Pakete REZEPT-ÜBERGABE
  Nachtrag/Nachtrag 2/Nachtrag 3 aus dem Leitstand-Projekt "Rezepte": drei
  bereits mehrfach korrigierte Rezepte) ist **nicht** Teil dieser
  Lieferung - sie läuft laut Auftrag über den Rezeptagenten mit
  eingetragenem Connector, nicht über den Bau selbst.

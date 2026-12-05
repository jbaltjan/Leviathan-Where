# Leviathan Where

Web-App zum Markieren von Verstecken (LARP): Standort-Pins mit Fotos, Beschreibung und Tags,
geteilt in einer Gruppe, mit Suche. **Funktioniert offline** und synchronisiert, sobald wieder Netz da ist.

- **Eine App für Android, iOS und Browser** (PWA, wird über GitHub Pages ausgeliefert und zum Home-Bildschirm hinzugefügt)
- **Kein eigener Server:** Pins liegen in einer Google-Tabelle, Fotos in einem Google-Drive-Ordner, dazwischen ein kleines Apps Script
- **Offline:** App, Pins, Fotos und vorher gespeicherte Kartenausschnitte sind auf dem Handy gespeichert

## Aufbau

```
web/            Die App (HTML/CSS/JS, ohne Build-Schritt), wird auf GitHub Pages veröffentlicht
apps-script/    Backend: Code.gs kommt in die Google-Tabelle
tools/          Lokaler Testserver (führt Code.gs mit simulierten Google-Diensten aus)
tests/          Backend-Tests und End-to-End-Test (zwei Geräte, offline/online)
```

---

## 1. Backend einrichten (einmalig)

Eine Person aus der Gruppe mit Google-Konto macht das. Tabelle und Fotos können in einem **gemeinsamen Drive-Ordner bzw. einer geteilten Ablage** liegen.
Das Skript läuft aber immer unter dem Konto dieser Person (siehe Hinweise unten).

1. Im gemeinsamen Drive-Bereich: **Neu → Google Tabellen**, z. B. „Leviathan Where“.
2. In der Tabelle **Erweiterungen → Apps Script** öffnen.
3. Den Inhalt von `Code.gs` im Editor komplett durch [`apps-script/Code.gs`](apps-script/Code.gs) ersetzen, speichern (Strg/Cmd + S).
4. Oben in der Funktionsauswahl **`setup`** wählen und **Ausführen** klicken.
   Google fragt nach Berechtigungen (Tabelle + Drive) → erlauben.
   (Bei „Google hat diese App nicht überprüft“: *Erweitert → Zu … wechseln (unsicher)*. Das ist euer eigenes Skript.)
5. Im **Ausführungsprotokoll** steht der **Gruppenschlüssel**, notieren.
   Es gibt jetzt ein Blatt „Pins“ und **neben der Tabelle** den Ordner „Leviathan Where – Fotos“ (Link steht im Protokoll).
6. **Bereitstellen → Neue Bereitstellung** → Zahnrad neben „Typ auswählen“ → **Web-App**
   - Ausführen als: **Ich**
   - Zugriff: **Jeder** (nicht „Jeder mit Google-Konto“, sonst blockiert der Browser die Anfragen)
   - **Bereitstellen** → die **Web-App-URL** (`https://script.google.com/macros/s/…/exec`) kopieren.

**Hinweise zum gemeinsamen Drive-Bereich**
- Alle mit Zugriff auf den Bereich sehen Tabelle und Fotos, also auch, wo die Verstecke sind. Haben Spielende dort Zugriff,
  besser einen Ordner nur für die Orga verwenden.
- Die Web-App läuft unter dem Konto der Person, die sie bereitgestellt hat. Verliert diese Person den Zugriff auf den Bereich
  oder wird ihr Konto gelöscht, funktioniert der Sync nicht mehr. Dann stellt jemand anderes die Web-App neu bereit:
  `setup` erneut ausführen, neue URL und neuen Schlüssel eintragen, neuen Einladungslink verteilen. Die Daten bleiben erhalten.
- Bietet Google bei „Zugriff“ nur „Jeder in <Organisation>“ an, hat die Google-Workspace-Verwaltung anonyme Web-Apps gesperrt.
  Dann muss ein privates Google-Konto (z. B. Gmail) die Tabelle anlegen und bereitstellen.

### Backend aktualisieren (wenn sich `Code.gs` ändert)

1. Im Apps-Script-Editor den Inhalt von `Code.gs` durch die neue Version ersetzen, speichern.
2. **Bereitstellen → Bereitstellungen verwalten → Bearbeiten (Stift) → Version: Neue Version → Bereitstellen**.
   So bleibt die URL gleich (eine „Neue Bereitstellung“ würde eine neue URL erzeugen).
3. `setup` muss nicht erneut ausgeführt werden. Neue Spalten und Blätter (z. B. „Labels“) legt das Skript selbst an.

Ist das Backend älter als die App, zeigt die App „Backend-Skript ist veraltet“ und synchronisiert nicht, bis es aktualisiert ist.
Lokale Änderungen bleiben so lange auf dem Handy. Am besten das Backend **vor** dem App-Update aktualisieren:
Ältere App-Versionen funktionieren mit dem neuen Backend weiter.

**Sicherheit:** Wer URL + Schlüssel (= Einladungslink) hat, kann alle Pins lesen und ändern. Link nur in der Gruppe teilen.
Falls er nach außen gelangt: Funktion `rotateKey` im Apps Script ausführen und anschließend in der App die neuen Daten unter
*Einstellungen → Manuell einrichten* eintragen und den neuen Einladungslink verteilen.

## 2. App veröffentlichen (GitHub Pages)

1. Im Repository: **Settings → Pages → Build and deployment → Source: GitHub Actions**.
2. Änderungen auf `main` bringen. Der Workflow `.github/workflows/pages.yml` testet und veröffentlicht `web/`.
3. Die App ist dann unter `https://<benutzer>.github.io/<repo>/` erreichbar.

> **Achtung:** GitHub Pages funktioniert bei **privaten** Repositories nur mit einem kostenpflichtigen GitHub-Plan.
> Alternativen: Repository öffentlich machen (im Code stehen keine Zugangsdaten, die Daten liegen getrennt in Google)
> oder `web/` bei einem anderen statischen Hoster veröffentlichen (z. B. Netlify, Cloudflare Pages).

## 3. Gruppe einrichten

**Erste Person:**
1. App öffnen → *Einstellungen → Manuell einrichten* → Web-App-URL und Gruppenschlüssel eintragen → Speichern.
2. *Einladungslink teilen* → Link in die Gruppe schicken.

**Alle anderen:**
- **Android (Chrome):** Einladungslink öffnen → Name eingeben → Beitreten. Danach im Chrome-Menü **„App installieren“** bzw. „Zum Startbildschirm hinzufügen“.
- **iPhone (Safari):** Erst die App-Adresse in Safari öffnen → **Teilen → „Zum Home-Bildschirm“**. Dann die App **vom Home-Bildschirm** starten
  und den Einladungslink im Begrüßungsfenster bzw. unter *Einstellungen → Einladungslink einfügen* einfügen.
  (Auf iOS hat die Home-Bildschirm-App einen eigenen Speicher, getrennt von Safari.)

## 4. Vor dem Spiel (mit Netz!)

- App **einmal online öffnen**, damit sie und die neuesten Pins auf dem Handy sind.
- Auf der Karte den Spielbereich einstellen → Knopf **⤓** → *Herunterladen*.
  OpenStreetMap erlaubt Offline-Downloads nur bis Zoomstufe 16. Stärker hineingezoomt wird diese Stufe offline vergrößert angezeigt.
- Bei iOS einmal *Einstellungen → Dauerhaften Speicher anfordern* (bzw. App über den Home-Bildschirm nutzen),
  damit iOS die Daten nicht nach längerer Nichtnutzung löscht.

## Bedienung

- **Veranstaltung** (oben links): wählen, in welcher Veranstaltung man gerade ist. Neue Pins werden ihr automatisch zugeordnet,
  Pins anderer Veranstaltungen sind ausgeblendet. „Alle Pins“ zeigt alles, „Ohne Veranstaltung“ die noch nicht zugeordneten.
  Ein Pin kann zu mehreren Veranstaltungen gehören (z. B. ein Versteck, das jedes Jahr genutzt wird).
- **Labels:** Das erste Label bestimmt die Pin-Farbe (Pins ohne Label sind grau).
  Jedes Label bekommt beim ersten Auftauchen eine Farbe, die im Blatt **„Labels“** der Tabelle gespeichert wird und danach
  fest bleibt, auch wenn das Label nach vorne rückt oder neue Labels dazukommen. Erst wenn ein Label aus allen Pins
  verschwunden ist, wird seine Farbe wieder frei. Bis 12 Labels bekommt jedes eine eigene Farbe, danach wiederholen sich Farben.
  Farben lassen sich im Blatt „Labels“ von Hand ändern (Format `#rrggbb`, z. B. `#ff8800`); ungültige Werte ersetzt das
  Backend beim nächsten Sync. Eigene Spalten rechts daneben (z. B. Notizen) bleiben beim jeweiligen Label. Ein offline neu angelegtes Label zeigt bis zum nächsten Sync eine vorläufige Farbe.
  Im Editor ein Label antippen, um es nach vorne zu holen.
- **Legende auf der Karte:** Label antippen blendet alle Pins mit dieser Farbe aus bzw. wieder ein. Gilt auch für die Liste.
- **Mehrfachauswahl** (Liste → *Auswählen*): markierte Pins einer Veranstaltung zuordnen, aus der aktuellen Veranstaltung entfernen,
  ein Label ergänzen oder löschen. *Alle* wählt alle gerade sichtbaren Pins (Suche/Filter beachten).
  Alte Pins in eine neue Veranstaltung übernehmen: oben „Alle Pins“ oder alte Veranstaltung wählen → *Auswählen* → *＋ Veranstaltung*.
- **+** legt einen Pin an der aktuellen GPS-Position an. Die Position wird gemittelt, solange das Formular offen ist (einige Sekunden stillhalten verbessert sie).
  Alternativ *Auf Karte wählen*.
- Fotos per Kamera oder aus der Galerie. Sie werden auf max. 1600 px verkleinert.
- **Liste:** Volltextsuche (Titel, Beschreibung, Tags, Name), Tag-Filter, Sortierung nach Entfernung, Datum oder Titel. Der Filter gilt auch für die Karte.
- **Pin-Detail:** Entfernung und Richtung zum Versteck, optional mit Kompass (Pfeil zeigt dann in Gehrichtung).
- Oben rechts: Sync-Status. Antippen = jetzt synchronisieren. Gelbe/gestrichelte Pins sind noch nicht hochgeladen.
- In der Tabelle kann direkt bearbeitet werden. Änderungen kommen beim nächsten Sync in den Apps an.
  Zum Löschen in der Tabelle die Spalte `deleted` auf `1` setzen (nicht die Zeile entfernen). Eigene Spalten rechts sind erlaubt, aber **keine Formeln im Blatt „Pins“**.
  Für Auswertungen ein zweites Blatt verwenden.

## Grenzen (bewusst einfach gehalten)

- **Sync nur bei geöffneter App.** Beim Öffnen, bei wiederkehrendem Netz und jede Minute, solange die App offen ist.
  iOS erlaubt Web-Apps keinen Hintergrund-Sync.
- **Konflikte:** Bearbeiten zwei Personen denselben Pin offline, gewinnt die zuletzt gespeicherte Änderung (pro Pin, nicht pro Feld).
- **GPS-Genauigkeit** im Wald typischerweise einige Meter bis über 10 m. Foto und Beschreibung sind beim Wiederfinden wichtiger als die Koordinate.
- Gelöschte Pins bleiben als Zeile mit `deleted = 1` in der Tabelle, ihre Fotos bleiben im Drive-Ordner (als Backup).
- Fotos werden nach jedem Sync auf alle Geräte geladen (damit sie offline da sind). Bei sehr vielen Fotos kostet das Speicher.

## Fehlersuche

| Anzeige | Ursache |
|---|---|
| „Gruppenschlüssel ist falsch“ | Schlüssel stimmt nicht mit dem im Apps Script überein |
| „Keine Verbindung zum Server“ trotz Netz | Web-App nicht für **Jeder** freigegeben oder URL falsch (muss auf `/exec` enden) |
| „Server ist nicht eingerichtet“ | `setup` wurde nicht ausgeführt |
| Neue App-Version kommt nicht | App schließen und neu öffnen, oben erscheint „Neue Version verfügbar“ |

## Entwicklung

Kein Build-Schritt. Lokal testen (Node 22):

```bash
node tools/mock-server.mjs        # Web-App auf :8080, simuliertes Backend auf :8081 (Schlüssel wird ausgegeben)
node tests/backend.test.mjs       # Tests für Code.gs
node tests/colors.test.mjs        # Tests für die Label-Farben
node tests/api.test.mjs           # Tests für Server-Aufrufe (Zeitbegrenzung, Abbruch)
node tests/e2e.test.mjs           # Browser-Test mit zwei Geräten (benötigt Playwright + Chromium)
```

Der Testserver führt die echte `Code.gs` mit nachgebauten Google-Diensten aus, inklusive der Weiterleitung, die Apps Script bei
POST-Anfragen macht. Gegen das echte Google-Backend kann das nur nach dem Einrichten getestet werden.

Leaflet 1.9.4 (BSD-2-Clause) liegt unter `web/vendor/leaflet/`, damit die App ohne CDN offline funktioniert.

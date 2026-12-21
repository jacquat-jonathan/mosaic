# Translating Mosaic

Mosaic's interface is written in English, and English stays the default. French, German and Italian
are added as **previews**: they are chosen in Settings › Workspace › Language and are labelled
"Français (aperçu)", "Deutsch (Vorschau)" and "Italiano (anteprima)" until a native speaker has
reviewed them. Mosaic does not follow the system language (`SYSTEM_LANGUAGE_ENABLED = false` in
`ui/src/i18n/languages.ts`).

This page is for anyone who adds interface text or translates it: what is translated, how to add a
string, how a language is added and checked, and the glossary and style every translation follows.
The glossary was signed off by the owner on 2026-12-20. Words marked **verify** are Apple's macOS
wording as far as we know it; each needs checking on a Mac set to that language before the language
loses "(preview)", and the glossary (and `glossary.json`) is corrected if the Mac says otherwise.

## What is translated

Translated: everything the interface shows, the native menu (its texts come from the UI), the
labels of built-in templates, workflows and diagrams in pickers, calendar-sync states and planner
history lines (shown by kind; see below), numbers, dates and lists (through `ui/src/i18n/format.ts`).

Not translated:

| Stays English | Why |
|---|---|
| Error text from the core and the host; `status_detail` and `last_error` of calendar sync; planner history `summary` | Shared with the CLI, MCP and agents; searchable and quotable. Where Mosaic knows the kind of message, it shows a translated sentence and keeps the English as a line of its own (`lang="en"`, `data-untranslated`) |
| Content Mosaic writes into the vault: "Untitled", "Diagram", "Drawing", "New section", "Untitled card", template, diagram and workflow content, `{{weekday}}` | It is, or becomes, the person's data |
| Key symbols (⌘ ⇧ ⌥ ⌃ ↵ ⌫ Esc Tab) | macOS shows symbols; the words around them are translated |
| MCP tool descriptions, `docs/AGENTS.md`, prompts sent to Claude, the CLI, docs, README, CHANGELOG, in-app release notes | Read by the model, or one source |
| The design-system gallery, the mock vault, the perf harness, smoke diagnostics, the feedback payload | Not shown to people using the app |
| Product names; native date and time inputs | Names; WebKit follows macOS |

**Core text shown by kind.** Two places turn English core sentences into translated ones without
changing the core:

- *Planner history* (the Activity list in the task, epic and event editors,
  `ui/src/views/planner/activityLines.ts`). The line is built from the entry's `action`, its
  `changes` (the status `from`/`to` ids, mapped through `PLANNER_STATUSES`; which fields changed)
  and its `after`/`before` record (the title). Where the line, in English, is the core's `summary`
  word for word, it is shown alone; otherwise the English `summary` follows it on a line of its
  own. An unknown action, or an entry without what its line needs, shows the English `summary`
  alone. Who made the change (`app`, `cli`, `agent`, `external`) is translated too. English shows
  the `summary` as it always did. Golden tests pin the core's side byte for byte:
  `crates/mosaic-core/src/planner/activity_golden.rs` writes one entry of every kind to
  `fixtures/planner-activity.json` (which `activityLines.test.tsx` reads), and the
  `activity_golden_*` tests in `crates/mosaic-cli/tests/cli.rs` and `mcp.rs` pin what
  `mosaic call list_planner_activity` / `planner_task_history` print and what MCP returns
  (`crates/mosaic-cli/tests/golden/`). After a deliberate change to an entry, run them with
  `MOSAIC_WRITE_GOLDEN=1` and review the diff.
- *Calendar accounts* (`ui/src/views/calendarAccounts/words.ts`). An account that needs its
  password or a sign-in, or that waits for setup, shows the translated sentence for that state;
  the core's `status_detail` follows in English. A failed sync (`last_error`, which has no kind)
  shows the translated retry sentence and the core's error in English; a calendar's failed sync
  says "The last sync failed." with the error under it. The password dialog gives the translated
  reason. In English the cards read exactly as before.

## Adding a string

Every interface string goes through one of the functions of `ui/src/i18n/index.ts`; English text is
the key.

```ts
t("Close tab")                                         // plain text
t("Couldn't copy {name}", { name })                    // values: interpolated only when given
tn(count, "{count} note", "{count} notes")             // plurals, by Intl.PluralRules
tc("menu", "New Note")                                 // the same English in another context
tnc("count in a replace message", n, "{count} note", "{count} notes")   // a plural in a context
tx("Press <key/> to <b>search</b>", { key: () => <kbd>⌘K</kbd>, b: (text) => <b>{text}</b> })
msg("New note"), msgc("menu", "New Note")              // module-level labels, shown later with t()
```

- **Whole sentences only.** Never join translated pieces; put values in placeholders and inline
  elements in tags. Quotation marks belong in the sentence (`“{name}”`).
- **One word, several meanings: give it a context.** A single word used for a verb and a noun, or
  for things of different genders in French or Italian ("None" for a note and for a folder), needs
  `tc("<what it is>", "Word")`. The translator's brief (below) lists every single-word key used in
  more than one area.
- **Notes for translators.** A `// Translator: …` or JSDoc comment just above the call is recorded
  with the key in `ui/i18n-locations.json`. It is the only way to explain a `tn`; a plural with a
  note may be used in one place only (the extractor refuses it elsewhere: use `tnc`).
- **Formatting.** Numbers, dates, times, lists, month and weekday names through `format.ts`.
  `tn` shows `{count}` as given: pass `number(n)` where grouping matters.
- **Content stays English.** Text written into the vault is not wrapped; picker labels for templates
  are separate keys from the content they create.
- Then run `pnpm --dir ui i18n:extract`. `t`/`tc`/`tn` only type-check with text that
  `ui/src/i18n/keys.ts` holds. `node ui/scripts/i18n-hardcoded.mjs` (also run by
  `ui/src/i18n/hardcoded.test.ts`) refuses interface text outside these functions.

## Adding or updating a language

A language is three files in `ui/src/i18n/` and two registrations.

1. **`<lang>.ts`**, the catalogue (`fr.ts`, `de.ts`, `it.ts`):

   ```ts
   import "./fr.css";
   import { type Catalogue, translator } from "./catalogue";

   const catalogue = {
     "Close tab": "Fermer l’onglet",
     "{count} note\u0005{count} notes": { one: "{count} note", other: "{count} notes" },
     // … every key of keys.ts
   } satisfies Catalogue;

   export default catalogue;
   export const translate = translator(catalogue);
   ```

   `satisfies Catalogue` makes a missing or stale key a `tsc` error. A key with a context is written
   `"menu\u0004New Note"`; a plural key is `"one\u0005other"` and its entry lists the language's
   plural forms (`one`, `other`; French may add `many`, which falls back to `other`).
2. **`<lang>.css`**, imported by the catalogue so it loads with it and costs the entry CSS nothing.
   It holds only layout fixes for that language, with `:lang(fr)` (etc.) selectors so English is
   untouched. Shorten the translation first; write a fix only where a fixed-width element still
   overflows.
3. **Register it**: add `fr: () => import("./fr")` to `LOADERS` in `ui/src/i18n/loader.ts`, and
   `{ id: "fr", name: "Français (aperçu)" }` to `LANGUAGES` in `ui/src/i18n/languages.ts` (the names
   are in `glossary.json` → `languages`). English stays first and the default.
4. **Test it**: add the language to `LANGUAGES` in `ui/e2e/i18n-languages.spec.ts` with the texts its
   catalogue gives (the Settings button, the "Calendar accounts" section, the month title for
   November 2026 as Intl writes it in that locale, the tags plural, the refused-sign-in sentence).
   The spec checks `<html lang>`, those texts and the English core line, and attaches an overflow
   report (`overflow-<lang>.json`, plus annotations) of fixed-width controls whose text no longer
   fits; the report never fails.

**Checking a catalogue.** `pnpm --dir ui exec vitest run src/i18n/catalogues.test.ts` finds every
catalogue file by name and fails with one line per problem (`"<key>": <what is wrong>`). It also
checks that the language is registered with its preview name. With
`MOSAIC_I18N_REPORT=/tmp/report.json` it writes the length report per language
(`/tmp/report.fr.json`): texts of 25 characters or fewer that are more than 1.6 times as long as the
English. The report is never a failure; it says which layouts to look at.

**The translator's brief.** `node ui/scripts/i18n-brief.mjs > brief.md` lists every single-word key
used in more than one area with each place and its note, then every key by area with the notes
written for translators. Where one word can't serve every place, ask for a `tc` context rather than
picking one meaning.

### What the catalogue check enforces

For every key of `keys.ts`, in every catalogue present:

- **Every key is there**, no key that no longer exists, and no empty text.
- **Translated, or identical by decision.** A text the same as the English fails unless the key is
  listed in `identical.<lang>` of `glossary.json`, the glossary fixes the key as that text (`fixed`:
  German "In QA", the Italian menu "File"), every word in it is in `unchanged` (product names,
  formats, key names, whole phrases such as "Time Machine"; single letters) or it has no letters
  ("{count} / {limit}").
- **Placeholders and tags preserved exactly**: the same `{name}` placeholders, the same tags in the
  same order, the same literal `{{…}}` text. In a plural, `{count}` may be left out of `one` only
  where `one` means exactly 1 (German, Italian), never in French, whose `one` also covers 0.
- **Plural forms** cover the language's `Intl.PluralRules` categories (`many` optional), with no
  category the language doesn't have; a plain key has a plain text.
- **Address form**: German uses *du* (no *Sie*, *Ihr*, *Ihre*, *Ihnen*… except at the start of a
  sentence, where they mean "they" and "their"); French uses *vous* (no *tu*, *te*, *toi*, *ton*,
  *ta*, *tes*, *t’*); Italian uses *tu* (no capitalised *Lei*, *Suo*, *Sua*… except at the start of a
  sentence, and never *La preghiamo*).
- **French spacing**: U+202F (narrow no-break space) before `; : ! ?` and inside `« »`. Skipped: the
  punctuation in a web address, a colon between digits (14:30) or directly before a placeholder
  (`{a}:{b}`), and the second of two marks (`?!`).
- **`…`, never `...`.**
- **The glossary, both ways**: when the English has a glossary term, the translation uses the chosen
  word, and never a forbidden alternative. Words are matched with Unicode word edges, so
  *événement* is a word of its own; German terms also match inside compounds (*Kalenderkonto*).
- **Fixed texts**: keys whose translation the glossary fixes word for word (menu titles, status
  words) must be that text.
- **Menu texts** (`menu` context) write "&&" for "&" or leave it out: the menu strips a single "&".

Exemptions are listed per key, never as a blanket rule: `identical.<lang>`, `exempt.address`,
`exempt.spacing`, `exempt.ellipsis`, and each term's own `exempt.<lang>`.

### `glossary.json`

`ui/src/i18n/glossary.json` is the glossary below as data. Its fields:

- `languages`: each language's name in the picker and its address form.
- `unchanged`: words and phrases that stay as they are in every language. An entry of several words
  ("Time Machine", "Claude Code") is a phrase and counts only whole: "Time" alone is still translated.
- `identical`: per language, keys whose translation is the English by decision.
- `fixed`: keys whose translation is fixed word for word, per language.
- `address`: the forms each language doesn't use; `midSentence` allows a match that starts a
  sentence, `evenAtStart` refuses one there too.
- `exempt`: per check and language, keys that check skips.
- `terms`: each glossary term, with `en` (where the English has it) and, per language, `word` (the
  chosen word, as messages name it), `use` (one of these must appear) and `forbid` (none may
  appear), `exempt` (keys the term isn't checked on) and `verify` (Apple wording to check on a Mac).

Patterns are regular expressions, case-insensitive unless written `{ "match": "…", "case": true }`,
and match whole words: a leading `*` lets a pattern start inside a word and a trailing `*` lets it
end inside one (`"restaur*"` matches *restaurer* and *restauré*; `"*notiz*"` matches *Tagesnotiz*).
A `*` anywhere else repeats the letter before it, as in any regular expression, so "any letters" in
the middle of a pattern is written `\p{L}*` (in the JSON file `"déplac\\p{L}* vers la corbeille"`).
Placeholders and tags are removed before matching, so `{vault}` is not the word "vault".
`catalogues.test.ts` also checks the data itself: every pattern compiles and has no `*` after a
letter in its middle, every exemption and fixed text names a key that exists, every fixed text
passes the glossary, address and spacing checks, and every forbidden word of the glossary tables
below is refused by a pattern. The macOS menu bar table has no "forbidden alternatives" column: a
word it forbids ("de *Datei* forbidden") belongs to an item the glossary fixes word for word (`fixed`),
and the test checks that every such item has a fixed text in that language that isn't the forbidden
word, so any other text, the forbidden one included, fails.

## Glossary

Source of the counts: `ui/i18n-locations.json` on `claude/calendar-outlook` at `6683293` (3,373 keys).
**Count** = the number of keys whose English contains the term, inflections included. Areas come
from the file paths: *calendar-sync* is `views/calendarAccounts`; *app-shell* is everything not
otherwise classed.

### Decisions


| # | Term (keys) | Options: fr / de / it | Decision | Reason |
|---|---|---|---|---|
| D1 | **vault** (127) | fr *coffre* / *Vault*; de *Vault* / *Tresor*; it *vault* / *archivio* | **coffre / Vault / vault** | People coming from Obsidian know these words. *Tresor* suggests encryption, which a vault doesn't have (only backups are encrypted). *archivio* clashes with Archive (23 keys). |
| D2 | **Board** (58) | fr *Tableau* / *Board* / *Kanban*; de *Board* / *Tafel*; it *Bacheca* / *Board* | **Tableau / Board / Bacheca**, always capitalised | These are Trello's and Jira's words. In French, the capital T keeps it apart from the editor's *tableau* (table, 21 keys). |
| D3 | **canvas** (32) | fr *canevas* / *canvas*; de *Canvas* / *Leinwand*; it *canvas* / *tela* | **canvas / Canvas / canvas** | It is also the `.canvas` file type and Obsidian's name. French *canevas* reads as "draft outline". |
| D4 | **tag**, German (33) | *Schlagwort* / *Stichwort* / *Tag* / *Label* | **Schlagwort** | In German, *Tag* also means "day", and the calendar uses it for Day 4 times (Finder does say *Tags*: verify). |
| D5 | **event**, German (74) | *Termin* / *Ereignis* | **Termin** for calendar events, **Ereignis** only for workflow trigger events (about 10 keys: "event folders", "Test event trigger…") | Google and Outlook say *Termin*, and so do people. Apple Kalender says *Ereignis* (verify). The workflow sense ("a note is created") is not an appointment. |
| D6 | **workflow** (94) / **run** (102) | workflow: fr *workflow* / *flux de travail*; it *workflow* / *flusso di lavoro*. run (noun): de *Ausführung* / *Lauf* | **workflow / Workflow / workflow**; run = **exécution / Ausführung / esecuzione** | It is the feature's name, and the native forms get long in compounds ("esecuzione del flusso di lavoro"). The plan proposed *flusso di lavoro*. |
| D7 | **review** of agent changes (48) | fr *relecture* / *vérification* / *validation*; de *Prüfung* / *Überprüfung* / *Freigabe*; it *revisione* / *verifica* | **vérification (vérifier) / Prüfung (prüfen) / revisione (rivedere)** | What is reviewed includes deletions, moves and binary files, not only text, so *relecture* (proofreading, the plan's proposal) is too narrow. |
| D8 | **sync** (46) | fr *synchroniser* / *synchro*; de *synchronisieren, Synchronisierung* / *Synchronisation* / *Abgleich*; it *sincronizzare* / *sync* | **synchroniser, synchronisation / synchronisieren, Synchronisierung / sincronizzare, sincronizzazione**; never the clipped *synchro*/*Sync* | These are Apple's words (de *Synchronisierung*: verify). The clipped forms read as slang. |
| D9 | **sign in** (13 verbs + 13 nouns; no "sign out" exists, the app says "Remove account") | fr *se connecter* / *s'identifier*; de *anmelden* / *einloggen*; it *accedere* / *effettuare il login* | **se connecter / anmelden / accedere**; noun "sign-in": **connexion / Anmeldung / accesso** | Google's and Microsoft's own buttons use these: "Se connecter avec Google", "Über Google anmelden", "Accedi con Google" (verify the exact button texts). |
| D10 | **German: Apple's word or the everyday word** | account *Konto* / *Account*; notifications *Benachrichtigungen* / *Mitteilungen*; Save *Speichern* / *Sichern* | **Konto**, **Mitteilungen**, **Sichern** | *Konto* is what Google and Microsoft show on their sign-in pages. *Mitteilungen* matches "Mitteilungszentrale" (Notification Center), which one string names. *Sichern* is what macOS's own Save panel shows (verify). With *Sichern* for Save, backups use *Backup*, as Time Machine does. |
| D11 | **Italian: tab vs. card** (tab 24, card 39) | tab *scheda* / *pannello* (Apple Safari: verify); card *scheda* (Trello) / *card* / *riquadro* | **tab = scheda, card = card (f.)** | Both want *scheda*. *pannello* is taken by panels ("pannello contestuale"), and *riquadro* by callouts. |
| D12 | **Quoted Google Cloud and Microsoft Entra labels** in the setup steps (13 keys, for example “APIs & Services”, “Audience”, “Desktop app”, App registrations) | (a) keep the English labels; (b) translate them to what those consoles show in that language; (c) translated label plus the English in brackets | **(a) keep English** | We can't check the consoles' localised labels; the steps already say they "may not match word for word". Everything around the quotes is translated. |

Gender in brackets where it drives agreement (m./f./n.). **D#** = the decision above. "Forbidden" lists words the catalogue test refuses **when the English source contains the term**. Some forbidden words are correct elsewhere (de *Tag* = day), so the test can't refuse them everywhere (see `glossary.json` above). Each forbidden word in these tables (in italics, after the language code) is refused by a pattern of `glossary.json`, and a unit test compares the two, except where it is marked: *(checked by the reviewer, not the test)* means it depends on where the text appears, which a pattern can't tell, so the reviewer of the catalogue looks for it; *(held by its fixed text)* means the key has a text in `fixed`, which the test holds it to.

### Core objects

| English | count | fr | de | it | forbidden alternatives | note |
|---|---|---|---|---|---|---|
| note | 273 | note (f.) | Notiz (f.) | nota (f.) | fr *mémo*; de *Anmerkung*; it *appunto* | de *Hinweis* is the callout kind "Note", not a note |
| vault | 127 | coffre (m.) | Vault (m., verify) | vault (m.) | fr *coffre-fort*, *archive*; de *Tresor*, *Archiv*; it *archivio*, *cassaforte* | D1 |
| Board | 58 | Tableau (m.) | Board (n.) | Bacheca (f.) | fr *board*, *planche*; de *Tafel*; it *board* | D2. Capitalised. "Canvas boards" (FeatureTour) means canvas files, not the Board. |
| canvas | 32 | canvas (m.) | Canvas (n.) | canvas (m.) | fr *canevas*, *toile*; de *Leinwand*; it *tela* | D3 |
| folder | 122 | dossier | Ordner | cartella | de *Verzeichnis* | Finder words |
| file | 182 | fichier | Datei | file (m.) | it *documento* when it means a file | de menu title "File" is *Ablage* (menu bar) |
| template | 51 | modèle | Vorlage | modello | fr *gabarit*, *template*; de *Template* | |
| trash (macOS) | 39 | Corbeille | Papierkorb | Cestino | fr *poubelle*; it *spazzatura* | Three trashes exist: the macOS Trash (*Corbeille*), "Mosaic's Trash" for calendar events (*Corbeille de Mosaic* / *Papierkorb von Mosaic* / *Cestino di Mosaic*), and the "Board's trash" (*corbeille du Tableau* / *Papierkorb des Boards* / *cestino della Bacheca*) |
| Move to Trash | — | Placer dans la Corbeille | In den Papierkorb legen | Sposta nel Cestino | fr *Déplacer vers la corbeille*; de *In den Papierkorb verschieben* | Finder wording, verify |
| app | 49 | app (f.) | App (f.) | app (f.) | fr *appli*; fr *application* in short labels (checked by the reviewer, not the test) | Apple's words |
| Mosaic, Claude, Claude Code, Claude Desktop, MCP, CLI, iCloud, Google, Microsoft, Outlook, CalDAV, Fastmail, Nextcloud, Confluence, GitHub, Obsidian, Opus, Sonnet, Haiku | — | unchanged | unchanged | unchanged | | Product names (plan §3) |

### Notes and files

| English | count | fr | de | it | forbidden alternatives | note |
|---|---|---|---|---|---|---|
| link | 55 | lien | Link (m.) | link (m.) | de *Verknüpfung* (that is a shortcut or alias); it *collegamento* (keeps one word with backlink) | |
| backlink | 4 | lien entrant | Rückverweis | link in entrata | fr *rétrolien*; de *Backlink* | it changed from the plan's *collegamento in entrata* to match link |
| wikilink | 1 | lien wiki | Wikilink | wikilink | | |
| daily note | 26 | note du jour | Tagesnotiz | nota del giorno | fr *note journalière*; it *nota giornaliera* | Obsidian fr says *note quotidienne* (verify); *note du jour* reads better in "Ouvrir la note du jour" |
| tag | 33 | tag (m.) | Schlagwort (n.) | tag (m.) | fr *étiquette*, *mot-clé*; de *Tag*, *Label*; it *etichetta* | D4 |
| attachment | 14 | pièce jointe | Anhang | allegato | | |
| history (file) | 28 | historique | Verlauf | cronologia | de *Historie*, *Geschichte*; it *storia*, *storico* | Apple's words |
| version | 59 | version | Version | versione | | |
| restore | 44 | restaurer | wiederherstellen | ripristinare | it *ristabilire* | it *Ripristina* must not be used for Redo (menu bar) |
| properties | 12 | propriétés | Eigenschaften | proprietà | de *Attribute* | |
| callout | 0 (7 kind names) | encadré | Hinweisbox | riquadro | | The word "callout" isn't shown; the kinds are: Note *Remarque / Hinweis / Nota*, Info, Warning *Avertissement / Warnung / Avviso*, Error, Success, Decision, Panel |
| heading | 14 | titre | Überschrift | intestazione | | fr also uses *titre* for "title"; that's acceptable, as in Apple Pages |
| bookmark | 14 | signet | Lesezeichen | segnalibro | fr *favori* | |
| search | 53 | rechercher, recherche | suchen, Suche | cercare, ricerca | | |
| find | 20 | rechercher | suchen | trovare | | Apple's Edit › Find is *Rechercher / Suchen / Trova* |
| replace | 26 | remplacer | ersetzen | sostituire | | |
| graph view | 3 (graph 16) | vue graphique | Graphansicht | vista grafo | | Obsidian's words, verify |
| quick capture | 2 | capture rapide | Schnellerfassung | acquisizione rapida | | |
| command palette | 4 | palette de commandes | Befehlspalette | palette dei comandi | | |
| Reveal in Finder | 3 | Afficher dans le Finder | Im Finder zeigen | Mostra nel Finder | | Apple's words, verify |
| Keychain | 12 | trousseau (Trousseaux d'accès) | Schlüsselbund | Portachiavi | fr *porte-clés*; it *Keychain* | Apple's words |
| Untitled, Diagram, Drawing, New section | — | not translated | not translated | not translated | | Written into the vault (plan §3) |

### Planner, Board, to-do list

| English | count | fr | de | it | forbidden alternatives | note |
|---|---|---|---|---|---|---|
| planner | 17 | planificateur | Planer | pianificatore | | |
| task | 140 | tâche (f.) | Aufgabe (f.) | attività (f.) | de *Task*; it *compito* | |
| subtask | 18 | sous-tâche | Unteraufgabe | sottoattività | | |
| epic | 37 | epic (f., verify) | Epic (n.) | epic (f., verify) | fr *épopée* | Jira's usage, verify the genders |
| to-do list | 27 | liste de tâches | To-do-Liste | elenco attività | de *Todo-Liste*, *ToDo* | A to-do item is *tâche / To-do (n.) / attività*. fr/it then also call a to-do a "task"; this is acceptable because Board tasks sit in the list as to-dos. The section "To do" is *À faire / Zu erledigen / Da fare* |
| card | 39 | carte | Karte | card (f.) | it *scheda* (D11), *carta* | Canvas cards (25) and Board cards |
| column | 33 | colonne | Spalte | colonna | | Board columns and table columns alike |
| lane | 5 | couloir | Bahn | corsia | de *Swimlane* (allowed in notes only) | Board rows by epic |
| limit (WIP) | 17 | limite (f.) | Limit (n.) | limite (m.) | | The English UI says "limit", never "WIP limit" |
| status | 18 | statut | Status | stato | | Status names under Status words |
| due, due date | 23 | échéance | fällig, Fälligkeitsdatum | scadenza | | |
| overdue | 9 | en retard | überfällig | in ritardo | it *scaduto* | |
| estimate | 3 | estimation | Schätzung | stima | | |
| unassigned | 3 (+10 uses of "Unassigned") | non attribuée | nicht zugewiesen | non assegnata | | Agrees with tâche/attività (f.) |
| blocks / blocked by | 6 | bloque / bloquée par | blockiert / blockiert durch | blocca / bloccata da | | 27 keys contain "block…" in other senses (HTML resources blocked) |
| archive | 23 | archiver | archivieren | archiviare | | |
| work session | 23 | session de travail | Arbeitsblock | sessione di lavoro | de *Arbeitssitzung* | |
| section | 41 | section | Abschnitt | sezione | | |
| filter | 11 | filtre | Filter | filtro | | |
| view (Board view, Month view) | 56 | vue | Ansicht | vista | | |
| timeline | 3 | chronologie | Zeitleiste | sequenza temporale | | verify; *Timeline* is acceptable in de |
| My week, Today, Overdue (tabs) | — | Ma semaine, Aujourd'hui, En retard | Meine Woche, Heute, Überfällig | La mia settimana, Oggi, In ritardo | | |

### Calendar and calendar sync

| English | count | fr | de | it | forbidden alternatives | note |
|---|---|---|---|---|---|---|
| calendar | 98 | calendrier | Kalender | calendario | fr *agenda* | Product name: Google's calendar is "Google Agenda" in French (not quoted in the catalogue) |
| event | 74 | événement | Termin / Ereignis | evento | de *Event*, *Veranstaltung* | D5 |
| account | 52 | compte | Konto (pl. Konten) | account (m.) | de *Account*; it *conto* | D10. "calendar account" = *compte de calendrier / Kalenderkonto / account di calendario* |
| sync | 46 | synchroniser, synchronisation | synchronisieren, Synchronisierung | sincronizzare, sincronizzazione | fr *synchro*; de *Sync*, *Abgleich*; it *sync* | D8. "Two-way sync" = *synchronisation bidirectionnelle / Zwei-Wege-Synchronisierung / sincronizzazione bidirezionale* |
| sign in / sign-in | 13 + 13 | se connecter / connexion | anmelden / Anmeldung | accedere / accesso | fr *s'identifier*, *login*; de *einloggen*, *Login*; it *loggarsi*, *login* | D9. "Sign in with Google" = *Se connecter avec Google / Über Google anmelden / Accedi con Google* (Google's own button texts, verify) |
| log in (Claude Code) | 1 | se connecter | anmelden | accedere | | Same words as sign in |
| connect / reconnect | 48 | connecter / reconnecter | verbinden / erneut verbinden | connettere / riconnettere | | fr *se connecter* is sign-in; *connecter un compte* is connecting one |
| Remove account | 2 | Supprimer le compte | Konto entfernen | Rimuovi account | | This is the app's "sign out" |
| app password | 4 | mot de passe pour app | App-spezifisches Passwort | password specifica per l'app | fr *mot de passe d'application* | Apple's iCloud words, verify |
| password | 11 | mot de passe | Passwort | password (f.) | de *Kennwort* | |
| client, client secret, registration | 22 / 12 / 17 | client, secret du client, inscription | Client, Clientschlüssel, Registrierung | client, segreto client, registrazione | | Google/Microsoft developer words; verify against the consoles |
| conflict | 4 | conflit | Konflikt | conflitto | | |
| occurrence | 6 | occurrence | Einzeltermin | occorrenza | de *Vorkommen* | Outlook's words, verify. "This occurrence" = *Cette occurrence / Nur dieser Termin / Questa occorrenza* |
| series | 3 | série | Serie (Terminserie) | serie | | "Entire series" = *Toute la série / Gesamte Serie / Intera serie* |
| repeat / recurring | 18 | répéter, périodique | wiederholen, wiederkehrend | ripetere, ricorrente | | it *Ripeti* also = Redo in Apple's Italian menu; context separates them |
| all-day | 6 | toute la journée | ganztägig | tutto il giorno | fr *journée entière* | Apple Calendar's words, verify |
| read-only | 15 | en lecture seule | schreibgeschützt | sola lettura | de *nur lesbar* | Also the agent folder mode "Read-only" |
| subscription / subscribe | 8 | abonnement / s'abonner | Abonnement / abonnieren | iscrizione / iscriversi | it *abbonamento* | Apple Calendar's words (it *iscrizione*: verify) |
| reminder | 16 | rappel | Erinnerung | promemoria | | |
| held back (deletions) | 3 | retenues | zurückgehalten | trattenute | | Sync's deletion guard |
| Notification Center | 1 | Centre de notifications | Mitteilungszentrale | Centro Notifiche | | Apple's name, verify |
| time zone | 1 | fuseau horaire | Zeitzone | fuso orario | | |
| participants | 1 | participants | Teilnehmende | partecipanti | de *Teilnehmer* (prefer the gender-neutral form) | |

### Workflows, agents and AI

| English | count | fr | de | it | forbidden alternatives | note |
|---|---|---|---|---|---|---|
| AI | 49 | IA | KI | IA | fr/de/it *AI* in running text | The rail and menu destination "AI" is translated too |
| AI activity | — | Activité IA | KI-Aktivität | Attività IA | | |
| workflow | 94 | workflow (m.) | Workflow (m.) | workflow (m.) | fr *flux de travail*; it *flusso di lavoro* | D6 |
| run (noun / verb) | 102 | exécution / exécuter | Ausführung / ausführen | esecuzione / eseguire | de *Lauf*, *Run* | D6 |
| agent | 54 | agent | Agent | agente | | |
| trigger | 14 | déclencheur | Auslöser | trigger (m.) | de *Trigger* | it verify; *attivatore* is the alternative |
| schedule (noun / verb) | 19 | planification / planifier | Zeitplan / einplanen | pianificazione / pianificare | | |
| review | 48 | vérification / vérifier | Prüfung / prüfen | revisione / rivedere | fr *relecture* | D7. de "In QA" stays *In QA*, not *In Prüfung* |
| proposed changes / proposal | 12 | modifications proposées / proposition | vorgeschlagene Änderungen / Vorschlag | modifiche proposte / proposta | | |
| accept / reject | 8 / 3 | accepter / refuser | annehmen / ablehnen | accettare / rifiutare | fr *rejeter*; de *akzeptieren* | |
| approve, approval | 2 | approuver, approbation | freigeben, Freigabe | approvare, approvazione | | |
| permission, grant | 9 / 1 | autorisation | Berechtigung | autorizzazione | fr *permission* | |
| change (noun) | 168 | modification | Änderung | modifica | fr *changement* | |
| chat | 27 | conversation (f.) | Chat (m.) | chat (f.) | fr *chat* (the cat); fr *tchat* | "Chat with Claude" = *Discuter avec Claude / Mit Claude chatten / Chatta con Claude* |
| tool (MCP) | 18 | outil | Tool (n.) | strumento | de *Werkzeug* (reads as hardware) | |
| skill (Claude Code) | 8 | skill (m.) | Skill (m.) | skill (f.) | fr *compétence* | Claude Code's feature name; verify how Anthropic localises it |
| model | 6 | modèle | Modell | modello | | fr *modèle* also = template; context separates them |
| hidden (folder mode) | 15 | masqué | ausgeblendet | nascosto | | |

### Settings and the app window

| English | count | fr | de | it | forbidden alternatives | note |
|---|---|---|---|---|---|---|
| Settings | 41 | Réglages | Einstellungen | Impostazioni | fr *Préférences*, *Paramètres*; de *Optionen*; it *Preferenze* | macOS 13+ |
| System Settings | — | Réglages Système | Systemeinstellungen | Impostazioni di Sistema | | |
| preferences (in sentences) | 15 | préférences | Einstellungen | preferenze | | Any section heading uses the Settings word |
| Settings groups: Personal · App · Vault | — | Personnel · App · Coffre | Persönlich · App · Vault | Personali · App · Vault | | |
| Appearance | 5 | Apparence | Erscheinungsbild | Aspetto | | Apple's words |
| Workspace | 19 | Espace de travail | Arbeitsbereich | Area di lavoro | | |
| Editor & files | — | Éditeur et fichiers | Editor und Dateien | Editor e file | fr/de/it "&" (checked by the reviewer, not the test, except in menu texts: see the menu trap) | |
| Shortcuts | 30 | Raccourcis clavier | Tastaturkurzbefehle | Abbreviazioni da tastiera | de *Shortcuts*, *Tastenkürzel*; it *scorciatoie* | Apple's words, verify |
| Calendar & note links | — | Calendrier et liens de notes | Kalender und Notizlinks | Calendario e link alle note | | |
| About & updates | — | À propos et mises à jour | Info und Updates | Info e aggiornamenti | | |
| Vault folders | — | Dossiers du coffre | Vault-Ordner | Cartelle del vault | | |
| Calendar accounts | — | Comptes de calendrier | Kalenderkonten | Account di calendario | | |
| Connections & safety | — | Connexions et sécurité | Verbindungen und Sicherheit | Connessioni e sicurezza | | |
| App-wide | 5 | Pour toute l'app | App-weit | Per tutta l'app | | |
| update | 49 | mise à jour | Update | aggiornamento | de *Aktualisierung* (refused wherever the English says “update”, but the verb aktualisieren is fine) | Apple's de words, verify |
| release notes | 14 | notes de version | Versionshinweise | note di rilascio | | |
| theme / color theme | 28 | thème | Farbschema | tema | de *Theme* | |
| accent color | 8 | couleur d'accentuation | Akzentfarbe | colore di accento | | Apple's words |
| light / dark mode | 9 | mode clair / sombre | heller / dunkler Modus | modalità chiara / scura | | |
| backup / back up | 16 | sauvegarde / sauvegarder | Backup / Backup erstellen | backup / eseguire il backup | de *sichern* (D10: that is Save) | Apple's (Time Machine) words |
| passphrase | 11 | phrase secrète | Passphrase | passphrase | fr *mot de passe* | |
| sidebar | 22 | barre latérale | Seitenleiste | barra laterale | de *Sidebar* | |
| left bar | 6 | barre de gauche | linke Leiste | barra a sinistra | | The rail |
| context panel | 8 | panneau contextuel | Kontextbereich | pannello contestuale | | |
| tab | 24 | onglet | Tab (m.) | scheda | it *pannello*, *tab* | D11 |
| pane / split | 7 / 7 | sous-fenêtre / diviser | Bereich / teilen | riquadro / dividere | | verify; it *riquadro* clashes with callout, so prefer *sezione* if the reviewer objects |
| pin / unpin | 8 | épingler / désépingler | anheften / lösen | fissare / sbloccare | | verify |
| window | 18 | fenêtre | Fenster | finestra | | |
| notification | 6 | notification | Mitteilung | notifica | de *Benachrichtigung* | D10 |
| feature tour | 5 | visite guidée | Rundgang | tour guidato | | |
| feedback | 4 | commentaires | Feedback | feedback | | fr verify |
| language / spelling language | 12 | langue / langue de vérification | Sprache / Rechtschreibsprache | lingua / lingua del controllo ortografico | | |
| (preview) language label | — | Français (aperçu) | Deutsch (Vorschau) | Italiano (anteprima) | | Decided |

### macOS menu bar

The 58 `tc("menu", …)` keys.

Apple's words wherever macOS has a standard item. **H** = I'm confident; **verify** = check on a Mac set to that language. The macOS-inserted Edit items (Dictation, Emoji & Symbols) follow macOS and aren't ours.

| English | fr | de | it | |
|---|---|---|---|---|
| About {name} | À propos de {name} | Über {name} | Informazioni su {name} | H |
| Settings… | Réglages… | Einstellungen … | Impostazioni… | H (de space before "…": verify) |
| Check for Updates… | Rechercher les mises à jour… | Nach Updates suchen … | Controlla aggiornamenti… | verify (not a system item) |
| Services | Services | Dienste | Servizi | H |
| Hide {name} / Hide Others / Show All | Masquer {name} / Masquer les autres / Tout afficher | {name} ausblenden / Andere ausblenden / Alle einblenden | Nascondi {name} / Nascondi altre / Mostra tutte | H |
| Quit Mosaic | Quitter Mosaic | Mosaic beenden | Esci da Mosaic | H |
| **File** | Fichier | **Ablage** | File | H (de *Datei* forbidden) |
| New Note / New Folder | Nouvelle note / Nouveau dossier | Neue Notiz / Neuer Ordner | Nuova nota / Nuova cartella | H |
| Open Today’s Daily Note | Ouvrir la note du jour | Heutige Tagesnotiz öffnen | Apri la nota del giorno | |
| Quick Capture… / Quick Open… | Capture rapide… / Ouverture rapide… | Schnellerfassung … / Schnell öffnen … | Acquisizione rapida… / Apertura rapida… | |
| Open Vault… / Create Vault… | Ouvrir un coffre… / Créer un coffre… | Vault öffnen … / Vault erstellen … | Apri vault… / Crea vault… | |
| Save | Enregistrer | Sichern (D10) | Salva | H (de verify) |
| Export as HTML… / as PDF… / for Confluence… | Exporter au format HTML… / au format PDF… / pour Confluence… | Als HTML exportieren … / Als PDF exportieren … / Für Confluence exportieren … | Esporta come HTML… / come PDF… / per Confluence… | PDF item H |
| Open in New Window | Ouvrir dans une nouvelle fenêtre | In neuem Fenster öffnen | Apri in una nuova finestra | H |
| Close Tab / Close Window | Fermer l'onglet / Fermer la fenêtre | Tab schließen / Fenster schließen | Chiudi scheda / Chiudi finestra | H (it tab: D11) |
| **Edit** | Édition | Bearbeiten | **Composizione** | it verify: the plan had *Modifica*; I believe Apple uses *Composizione* |
| Undo / Redo | Annuler / Rétablir | Widerrufen / Wiederholen | Annulla / **Ripeti** | it verify: the brief said *Ripristina*; I believe Apple uses *Ripeti*, and *Ripristina* is Restore |
| Cut / Copy / Paste | Couper / Copier / Coller | Ausschneiden / Kopieren / **Einsetzen** | Taglia / Copia / Incolla | H (de *Einfügen* forbidden in the menu) |
| Select All | Tout sélectionner | Alles auswählen | Seleziona tutto | H |
| Search in All Files… | Rechercher dans tous les fichiers… | In allen Dateien suchen … | Cerca in tutti i file… | |
| **View** | Présentation | Darstellung | Vista | H (de *Ansicht* forbidden as a menu title) |
| Files / Find / AI | Fichiers / Rechercher / IA | Dateien / Suchen / KI | File / Trova / IA | These are destinations, not the Edit › Find command |
| Board / To-do List / Calendar | Tableau / Liste de tâches / Calendrier | Board / To-do-Liste / Kalender | Bacheca / Elenco attività / Calendario | |
| Graph View / Chat with Claude / Command Palette… | Vue graphique / Discuter avec Claude / Palette de commandes… | Graphansicht / Mit Claude chatten / Befehlspalette … | Vista grafo / Chatta con Claude / Palette dei comandi… | |
| Toggle Sidebar / Toggle Context Panel | Afficher/masquer la barre latérale / le panneau contextuel | Seitenleiste ein-/ausblenden / Kontextbereich ein-/ausblenden | Mostra/nascondi barra laterale / pannello contestuale | Apple uses two items (Show/Hide); ours has one fixed text, hence this form |
| Split Right / Split Down | Diviser à droite / Diviser vers le bas | Rechts teilen / Unten teilen | Dividi a destra / Dividi in basso | |
| Zoom In / Zoom Out / Actual Size | Zoom avant / Zoom arrière / Taille réelle | Vergrößern / Verkleinern / Originalgröße | Ingrandisci / Riduci / Dimensioni reali | H (it *Dimensioni reali*: verify) |
| Turn Off Custom CSS | Désactiver le CSS personnalisé | Eigenes CSS deaktivieren | Disattiva CSS personalizzato | |
| Enter Full Screen | Passer en mode plein écran | Vollbildmodus aktivieren | Attiva modalità a tutto schermo | verify all three. macOS may retitle this item itself (Exit Full Screen) |
| **Window** | Fenêtre | Fenster | Finestra | H |
| Minimize | Placer dans le Dock | Im Dock ablegen | Contrai | H (it verify) |
| Zoom (window) | Réduire/agrandir | Zoomen | Ridimensiona | verify all three (fr may be just *Zoom*) |
| Bring All to Front | Tout ramener au premier plan | Alle nach vorne bringen | Porta tutto in primo piano | H |
| **Help** | Aide | Hilfe | Aiuto | H |
| Send Feedback… | Envoyer des commentaires… | Feedback senden … | Invia feedback… | fr verify |
| Keyboard Shortcuts | Raccourcis clavier | Tastaturkurzbefehle | Abbreviazioni da tastiera | verify de/it |
| Mosaic on GitHub | Mosaic sur GitHub | Mosaic auf GitHub | Mosaic su GitHub | |

Trap: the native menu (muda) may strip a single `&` from a menu text, so no translated menu text uses "&" (or writes "&&").

### Standard commands and buttons

fr and de buttons use the **infinitive**, it uses the **tu imperative** (address form, below).

| English | count | fr | de | it | forbidden alternatives |
|---|---|---|---|---|---|
| Save | 101 | Enregistrer | Sichern (D10) | Salva | fr *Sauvegarder* (that is back up); de *Speichern* if D10 = Sichern |
| Cancel | 27 | Annuler | Abbrechen | Annulla | de *Stornieren* |
| Undo | 19 | Annuler | Widerrufen | Annulla | de *Rückgängig machen* (rückgängig is refused wherever the English says “Undo” with a capital, but a lower-case “undo” in a sentence may be rückgängig machen) |
| Delete | 88 | Supprimer | Löschen | Elimina | it *Cancella* |
| Remove | 58 | Retirer | Entfernen | Rimuovi | fr *Supprimer* when the English says Remove and nothing is destroyed. Exception: removing a calendar account uses *Supprimer* ("Remove account", "Remove account…", "Remove {name}?" and the button's busy label "Removing…", translated Suppression…). All four keys are used only for removing a calendar account (the account menu's item and its confirmation dialog), so a new use of "Removing…" for anything else needs its own context |
| Discard | 8 | Abandonner | Verwerfen | Scarta | |
| Keep editing | 1 | Continuer à modifier | Weiter bearbeiten | Continua a modificare | |
| Close | 33 | Fermer | Schließen | Chiudi | |
| Open | 166 | Ouvrir | Öffnen | Apri | |
| New | — | Nouveau / Nouvelle | Neu | Nuovo / Nuova | |
| Add | — | Ajouter | Hinzufügen | Aggiungi | |
| Done (closes a dialog) | — | OK | Fertig | Fine | fr *Terminé* on a button (held by its fixed text) |
| Dismiss | 7 | Ignorer | Ausblenden | Ignora | |
| Retry | 29 | Réessayer | Erneut versuchen | Riprova | |
| Rename | 31 | Renommer | Umbenennen | Rinomina | |
| Duplicate | 1 | Dupliquer | Duplizieren | Duplica | |
| Move | 120 | Déplacer | Verschieben | Sposta | de *Bewegen* (only in Apple's File › Move To…) |
| Copy / Paste | 45 / 22 | Copier / Coller | Kopieren / Einsetzen | Copia / Incolla | de *Einfügen* for Paste (keep *Einfügen* for "insert") |
| Edit | — | Modifier | Bearbeiten | Modifica | |
| Show / Hide | 71 | Afficher / Masquer | Einblenden / Ausblenden | Mostra / Nascondi | fr *Cacher* |
| Export / Import | 22 / 18 | Exporter / Importer | Exportieren / Importieren | Esporta / Importa | |
| Back / Next | — | Retour / Suivant | Zurück / Weiter | Indietro / Avanti | |
| Loading… / Saving… / Checking… | — | Chargement… / Enregistrement… / Vérification… | Wird geladen… / Wird gesichert… / Wird geprüft… | Caricamento… / Salvataggio… / Verifica… | |

### Status words

fr and it agree with the feminine *tâche / exécution / conversation* and *attività / esecuzione / chat*.

| English | fr | de | it |
|---|---|---|---|
| Task statuses: New · In progress · In QA · Blocked · Done | Nouvelle · En cours · En QA · Bloquée · Terminée | Neu · In Arbeit · In QA · Blockiert · Erledigt | Nuova · In corso · In QA · Bloccata · Completata |
| the same, lower case (context "task status, lower case") | nouvelle · en cours · en QA · bloquée · terminée | neu · in Arbeit · in QA · blockiert · erledigt | nuova · in corso · in QA · bloccata · completata |
| Run/chat: Running · Waiting · Completed · Failed · Cancelled · Stopped · Skipped · Interrupted · Started · Paused · Needs review | En cours · En attente · Terminée · Échec · Annulée · Arrêtée · Ignorée · Interrompue · Démarrée · En pause · À vérifier | Läuft · Wartet · Abgeschlossen · Fehlgeschlagen · Abgebrochen · Gestoppt · Übersprungen · Unterbrochen · Gestartet · Pausiert · Prüfung nötig | In corso · In attesa · Completata · Non riuscita · Annullata · Fermata · Saltata · Interrotta · Avviata · In pausa · Da rivedere |
| Calendar account states: Paused · Not synced yet · Needs you to sign in again | En pause · Pas encore synchronisé · Vous devez vous reconnecter | Pausiert · Noch nicht synchronisiert · Du musst dich erneut anmelden | In pausa · Non ancora sincronizzato · Devi accedere di nuovo |

In Italian, *Fermata* (Stopped) and *Interrotta* (Interrupted) are kept apart on purpose.

## Style and typography

**All three**
- Sentence case for everything, menu items included. Apple's fr/de/it menus are sentence case ("Nouvelle note", "Fenster schließen"); English Title Case doesn't carry over. German capitalises nouns as grammar requires.
- Keep the English text's structure: `“{name}”` → the language's quotes around the placeholder; `·` separators with spaces; `›` in "Settings › AI" → "Réglages › IA".
- Ellipsis is the single character `…` (U+2026), never three dots. In-app text puts no space before it. In the de menu, follow Apple if Apple uses a space ("Einstellungen …"; verify on a German Mac), and do it consistently for every menu item.
- Write "&" out in Settings headings and labels: *et / und / e*. The menu never uses a single "&" (the native menu strips it).
- Numbers and dates only through `format.ts` / Intl. Write no separators by hand. `tn` shows `{count}` unformatted, so pass `number(n)` where grouping matters.
- Key symbols (⌘ ⇧ ⌥ ↵ Esc) stay as they are; the words around them are translated.

**French**
- U+202F (narrow no-break space) before `; : ! ?` and inside « »: `Supprimer « {name} » ?` (written `Supprimer«\u202F{name}\u202F»\u202F?`). One rule, U+202F everywhere, so the test can check it.
- Apostrophe ’ (U+2019): *l’IA*, *l’onglet*, never `'`.
- Quotes « … »; nested “ … ”.
- Days and months lower case; *IA* in capitals; *Mosaic* never takes an article ("dans Mosaic").
- No space before "…", and a no-break space U+00A0 between a number and its unit ("10 min").
- Em dash with spaces: "texte — suite".

**German**
- Quotes „…“ (U+201E, U+201C); nested ‚…‘. `Notiz „{name}“ löschen?`
- Hyphenate English and product parts in compounds: *Google-Konto*, *iCloud-Kalender*, *Board-Aufgabe*, *To-do-Liste*, *KI-Aktivität*, *Vault-Ordner*.
- No space before ? or !. U+00A0 in "z. B." and between number and unit.
- *du* in lower case. Prefer gender-neutral words for people (*Teilnehmende*), or rephrase.
- Expect +30–35 % length. Where a Settings row or Board header overflows, shorten the German first (*Kurzbefehle* for *Tastaturkurzbefehle* in tight places is acceptable) before writing a de.css fix.

**Italian**
- Quotes “ … ” (the same characters as the English; « » is not used, so there is one rule): `Eliminare “{name}”?`
- Apostrophe ’; accented capitals as real characters: *È*, never *E'*. Check *perché*, *più*, *può*.
- No space before ? or !.
- Days and months lower case.

---

## Address form in buttons and questions

| | fr (vous) | de (du) | it (tu) |
|---|---|---|---|
| Buttons and menu items | infinitive: *Enregistrer*, *Supprimer la note* | infinitive: *Sichern*, *Notiz löschen* | tu imperative: *Salva*, *Elimina nota* |
| Instructions in sentences | vous imperative: *Choisissez un dossier.* *Appuyez sur ↵.* | du imperative: *Wähle einen Ordner.* *Drücke ↵.* | tu imperative: *Scegli una cartella.* *Premi ↵.* |
| Confirmation titles ("Delete note?", "Delete “{name}”?") | infinitive question: *Supprimer la note ?* / *Supprimer « {name} » ?* | infinitive question: *Notiz löschen?* / *„{name}“ löschen?* | infinitive question: *Eliminare la nota?* / *Eliminare “{name}”?* (alternative *Vuoi eliminare…?*, which is longer) |
| Confirmation body | *Vous pourrez la restaurer depuis la Corbeille.* | *Du kannst sie im Papierkorb wiederherstellen.* | *Puoi ripristinarla dal Cestino.* |
| Discard question ("Discard unsaved changes to “{name}”?"; default button "Keep editing") | *Abandonner les modifications non enregistrées de « {name} » ?* · [Continuer à modifier] [Abandonner] | *Nicht gesicherte Änderungen an „{name}“ verwerfen?* · [Weiter bearbeiten] [Verwerfen] | *Scartare le modifiche non salvate a “{name}”?* · [Continua a modificare] [Scarta] |
| Possessive "your" ("your to-do list") | *votre liste de tâches* | *deine To-do-Liste* | *il tuo elenco attività* |
| "You" as an author (history, proposals) | Vous | Du | Tu |
| Forbidden (catalogue test) | *tu, te, ton, ta, tes, toi* | *Sie* mid-sentence, *Ihr/Ihre/Ihnen/Ihren* | *Lei, Suo/Sua* (formal), *La preghiamo* |

There are 42 question keys in the catalogue, nearly all of them "Verb object?". The infinitive pattern covers all of them.

---

## Single words with a context

Single-word keys used in more than one place with different meanings, or different genders in
French and Italian, have a `tc` context so each gets its own translation. Added before the first
catalogue (the English is unchanged):

| English | Contexts |
|---|---|
| None | no flow shown · no keyboard shortcut · no note chosen · no folders |
| Blank | blank note template · blank diagram template |
| Archive, Deleted | event archive view (the two views of the event archive) |
| Deleted, Archived | task state (Board and canvas cards, as the to-do list already had) · board filter: deleted tasks |
| Waiting, Running, Failed, Completed, Cancelled, Stopped, Skipped, Interrupted | workflow run status (every place a run's status is shown) |
| Edit | which occurrences of a repeating event to change (the event editor's legend; the button keeps the plain key) |
| Blocks | tasks that wait on this one (task editor) · slash menu group |
| Panels | slash menu group (Settings › Workspace keeps the plain key) |
| Note | query table column (the callout kind keeps the plain key, which is also the English written in exports) |
| Unread | an unread notification · an unread run result |
| Full, Medium | note width (Appearance) · a Board column at its limit · canvas card size |
| Page | theme color (the PDF page keeps the plain key) |
| Open tasks | command that opens the Tasks view (command palette) · heading of the tasks not done yet (the Calendar's tray). Split after the first catalogues, where one key had served both |

Single words whose remaining uses share one meaning keep the plain key: Archive (a verb on every
button), Daily, New, Review, Run, Schedule, Started. The translator's brief lists the rest.

## Native-speaker read

Before a language loses "(preview)", a native speaker reads it in the app, together with the
**verify** words above (on a Mac set to that language). The translators left these points for that
read; each is a choice they made and were unsure of, not a known error.

**French**
- *Avis de l’espace de travail* for the workspace notices region.
- *Tout récupérer à nouveau* for "List everything again".
- Short labels: *Par défaut / Comme l’epic* for "Use default / Use epic", and *Action requise* for
  the "Waiting for you" badge.
- *de {placeholder}* before names that may start with a vowel ("Historique de {title}"): acceptable
  in interface French, but worth a look.
- *Toutes les ouvertes* for "All open <span>{count}</span>".
- The docs path "Connect a calendar › Outlook › Before Mosaic changes…" is translated, although the
  docs are in English.
- The "Today" section name stays English inside the workflow descriptions (« Today »), because it is
  written into the vault.
- *Les zones de dialogue d’ouverture et d’enregistrement* for macOS's "open and save panels".

**German**
- The planning template's section names stay English („Today“, „Notes“, „End of day“), as vault
  content.
- Gallery names: *Wochenrückblick*, *Eingang sortieren*, *Liegengebliebene Aufgaben*. The gallery's
  group of shipped workflows is *Mitgeliefert*, while a "ready-made workflow" is a *fertiger
  Workflow* elsewhere: the workflows under *Deine* are ready-made too, so the group says where they
  come from.
- *Bezug* for "Subject" (the note a run was about).
- *beim Notizereignis „{event}“*, where `{event}` is the raw English value (created).
- *„{title}“ trägt bereits den Namen {slug}…* and *Vorhandene Version von {name} behalten*.
- *eingesetzte oder hinzugefügte* Anhänge: the Paste term refuses *eingefügt*.
- *Planer-Lebenszyklus* (shortened to fit the Board's filter row) and *Tastenbelegung der Befehle.*
  (the Shortcuts page subtitle).
- "Clear" is *Aufheben*, *Gruppe abwählen* and *Erledigte entfernen* by place.
- "…: ausgeführt wird <code>{list}</code>." (the run term needs *ausführ-*).
- Sentences with separable verbs were reworded so the glossary patterns match ("Du kannst …
  einsetzen", "Nach dem Entfernen … wiederhergestellt"). A reader may prefer the plain separable form,
  which the patterns would then have to allow.
- Google Cloud and Microsoft Entra console labels are quoted in English (D12).

**Italian**
- The Bold, Italic and Strikethrough letter icons are *G*, *C* and *B*.
- *Vista ciclo di vita* for "Planner lifecycle view" (shortened to fit the Board's filter row).
- *Ogni N ore* (Every few hours), *Testo tenue* (Faint text), *Comoda / Compatta* (density),
  *Ardesia / Brace / Prato* (theme names) and *Rosa* for Rosé.
- *notarizzato da Apple*, *Privacy e sicurezza*, *Centro Notifiche*, *Impostazioni di Sistema*:
  check on a Mac.
- *Problema* for "Feedback › Bug", and *Cambia comunque* for "Change anyway".
- The Board's *Completata* column title wraps its header's *Altro* menu under the title (the header
  wraps on purpose).
- *Attività* is both "Activity" (the planner's activity list, "Activity and review", "AI activity")
  and "task" (*attività*, the glossary's choice for task). Check that a screen showing both reads
  clearly.

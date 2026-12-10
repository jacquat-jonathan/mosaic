# Changelog

What changed in each version of Mosaic. Settings › About & updates shows the sections newer than the installed app, so write each line for someone using the app. New work goes under **Unreleased**; `scripts/release.sh <version>` turns that section into a release.

## Unreleased

- **Change stories respect your safety settings:** in a repository whose `.mosaic/change-story.json` sets a folder or lets the plugin create folders, the change-story skill asks you first, and your own `"prComment": "never"` or `"createMissing": false` can no longer be overridden by a repository file.
- **Change story plugin updates arrive:** `/plugin update` in Claude Code now picks up every change to the `mosaic-review` plugin; before, its fixed version number kept the first installed copy.
- **Safer updates:** a newer release that can't be verified no longer blocks updating to the newest one that can, and **Restart to finish** refuses a downloaded update that changed on disk after it was verified.
- **Smaller downloads and updates:** the app no longer carries the frontend's debugging source maps, which made up about a fifth of every download and update.
- **Typing stays smooth with large files waiting for review:** while an AI proposal for a large file waits in Review, Mosaic no longer reads and checksums that whole file again on every autosave; it does so only when the file changed.
- **Undo history no longer grows without end:** the text of AI proposals you decided more than 60 days ago and finished link fixes are cleared, a proposal can be at most 64 MB, new histories give freed space back to the disk, and the clean-up runs once a day instead of every time the CLI starts.
- **AI proposals stay consistent when several apps work at once:** two AI apps proposing a change to the same note at the same moment now make one proposal to review instead of two, an AI app can no longer withdraw or change a proposal you already accepted or rejected, and two Mosaic processes opening an older history right after an update no longer leave one of them without undo history.
- **Templates say when settings can't be read:** if Mosaic's settings file is damaged, creating a note from a template, the template list and an agent's template tools now report it, instead of quietly creating blank notes in folders that have a default template.
- **Settings survive a power cut:** Mosaic's settings, each vault's folder rules, bookmarks and workflow state, and the vault's identity file are now flushed to disk before they replace the old version, and the previous version is kept as a `.bak`. If a sudden power loss still leaves one of them empty, Mosaic reads the backup instead of refusing AI access and settings changes until you repair the file by hand.
- **Restored vaults keep their files' dates:** notes and attachments restored with `mosaic backup restore` keep their modification times, so "recently modified" ordering survives. Backup and restore read each file fewer times, and a backup that refuses a link or an unusual file name now says which file.
- **You can back up your notes even when Mosaic's settings are damaged:** `mosaic backup create` without `--include-private-state` no longer stops because settings.json can't be read; the bundle notes that calendar subscriptions couldn't be counted.
- **Restoring a lost vault to its old place works:** `mosaic backup restore … --apply --include-private-state` to the folder where the vault used to be no longer copies everything and then deletes the restored vault because Mosaic still had settings for that folder; the old settings are replaced by the backup's. A settings file Mosaic can't read is reported before the restore starts.
- **Clearer error when a file sits where a folder should be:** creating, saving, importing or moving something into `note.md/…` now says a folder on the path is a file, instead of claiming the new file already exists. Importing there no longer makes Mosaic try name after name without end.
- **AI apps can't slip a broken canvas in by renaming or copying:** the check that stops the CLI and AI apps from writing a canvas, drawing, chart or JSON file Mosaic can't open now also applies when they rename a file into one of those types, copy one or import one.
- **Renaming a folder keeps other folders' history apart:** on a case-sensitive disk, renaming `daily` no longer takes the version history of the notes in a separate `Daily` folder with it.
- **AI apps and the CLI no longer make changes that can't be undone:** when a vault's undo history can't be opened, changes from AI apps and the `mosaic` command are refused with the reason, instead of going through with no undo, no activity entry and proposals you would never see; they try the history again on their own. A damaged history is set aside as `history.db.corrupt-…` (Mosaic says where) and a new one started, instead of warning at every launch until you delete the file by hand.
- **Large videos and other media no longer slow Mosaic down:** copying a big video into your vault, deleting a folder of media or importing a large file no longer makes Mosaic read the whole file into memory just to keep history, which only covers text files.
- **Undo after replacing a note brings back the right text:** when you delete a note and move another one onto its name, undoing an earlier edit to the moved note now restores that note's own earlier text instead of the deleted note's, and the deleted note's old versions no longer count against the 50 versions the moved note keeps.
- **Long writing sessions keep their history:** a note you edit for hours without a long pause now gets a version in its history at least every 10 minutes, instead of one version that kept moving forward, so you can go back to how it was half an hour ago. Your edits also no longer erase the text an AI proposal was based on, so the review can still show what you changed since.
- **Simultaneous changes from Mosaic, the CLI and AI apps no longer overwrite each other:** an autosave, an AI edit and a quick-capture append landing on the same note at the same moment are now applied one after the other, so none is silently lost, and an append notices a change made in between by another program and adds to the new text. A move or rename never replaces a file that appeared at the destination at the last moment.
- **Saving keeps a file's Finder tags, creation date and permissions:** editing a note in Mosaic (by hand, autosave or an AI app) no longer drops its Finder tags, comments and other extended attributes, resets its Date Created or changes who may read it, and new files get the usual permissions instead of being readable only by you. A note that is a symbolic link now stays a link, and the file it points to is updated.
- **Saved searches with slashes can be removed:** a bookmarked search or query such as `search:https://example.com/x` or `query:path:Daily/` could not be removed from the bookmarks. It now can.
- **Moving a note keeps its links on the notes they meant:** a note linking `[[README]]` to the README in its own folder, moved to a folder with another README, silently pointed at the new one. The link is now rewritten (for example to `[[ProjA/README]]`) so it still opens the same note.
- **Fix links after an interrupted move fixes everything:** if Mosaic stopped in the middle of a rename or move, **Fix links** now also moves the file's version history, search entries, bookmarks and template and folder settings to the new name, not only the links. Moving a folder together with files inside it no longer stops half-way, and `mosaic undo` of a rename also updates links added since by another editor.
- **Importing into a note's name no longer hangs:** an AI app attaching a file to `Ideas.md/pic.png`, where `Ideas.md` is a note, made Mosaic's AI connection spin forever. It now gets an error saying a folder on the way is a file.
- **One unreadable folder no longer breaks the whole vault:** a folder or note Mosaic can't read (no permission, a protected location, a link that loops back on itself) used to leave the file list empty and stop search indexing for every file after it. It is now skipped, its previous search results are kept, and it is tried again on the next scan. A folder reached through a link is listed but not walked, so its notes no longer appear twice. When indexing fails, Mosaic keeps retrying every minute instead of waiting for **Rebuild search index**.
- **Links find notes named in Finder:** a link typed as `[[Café]]` now finds a `Café.md` created or renamed in Finder or another Mac app, which stores accented names differently; backlinks, the graph and link updates on rename include it too. Search is rebuilt once after updating.
- **Folders whose names start with a space open correctly:** a folder such as ` Inbox` (a way to sort it first) opened, saved or renamed the plain `Inbox` instead. New names that start or end with a space are now refused.
- **Fixing a name's capitals no longer duplicates it:** renaming `plan.md` to `Plan.md`, or a folder such as `daily` to `Daily`, left the old spelling in search, queries, tasks and backlinks until Mosaic restarted, and a renamed daily notes folder broke the calendar and **Today**. Each note is now listed once right away.
- **Accented tags ignore case like other tags:** `#Été` and `#été` now count as one tag in the tag pane, and `tag:Été` finds both, as `#Work` and `#work` already did.
- **Carried-over tasks keep their place:** tasks carried to a new day arrive under the same `## Work` or `## Home` heading and bring the notes written under them, and carrying over again after an interrupted carry-over no longer adds the tasks twice.
- **Search finds Chinese, Japanese and Korean words anywhere in a sentence:** searching `中文` now finds a note containing `这是中文句子`, not only text that starts with the word. In search results, only your search terms are highlighted; `**bold**` already in a note no longer looks like a match.
- **A damaged search index repairs itself:** if the index file is damaged (a full disk, a cleaner that removed part of it), Mosaic starts a new one when it opens, and **Rebuild search index** now replaces a damaged file instead of failing on it again. An older Mosaic or `mosaic` command no longer empties the index of a newer one sharing the same cache.
- **Files restored during startup stay searchable:** a note deleted and recreated while Mosaic was scanning the vault at launch (a `git checkout` or `git stash pop`, for example) no longer drops out of search and backlinks until it changes again.
- **Large notes and drawings keep their links:** a note or Excalidraw drawing over 2 MB, for example one with a pasted screenshot, now shows its backlinks, tags and tasks, and its links are updated when you rename the note they point to. Only search stops reading after its first 2 MB. Files over 32 MB are still not read; the AI `rebuild_index` tool reports how many.
- **Faster search, queries and calendar in large vaults:** search builds excerpts only for the results it shows, query blocks and the calendar read only what they need from the index, and saving a note no longer indexes it a second time when the file watcher reports the same save.
- **Fewer made-up links, tags and tasks:** an aliased link in a table (`[[Plan\|the plan]]`, as Mosaic's table editor writes it) now shows as a backlink on Plan and is updated when Plan is renamed; table-of-contents links like `[Install](#install)` no longer add tags; a code block indented inside a list item no longer adds tags, links or tasks from its code; and a note saved with a byte order mark keeps its properties, tags and title.
- **A second note named after a date no longer breaks the calendar:** with `Daily/2024-03-01.md` and `Meetings/2024-03-01.md` in the vault, the calendar, **Open today's note** and carry-over keep working. The note in your daily-notes folder is that day's note and the day lists the tasks of both; only carrying tasks out of or into that one day asks you to rename one.
- **Queries no longer crash on mixed values or far dates, and `today` can be a value:** `sort:` on a field holding both numbers and text (`9`, `10`, `2.1.0`) sorts numbers first instead of crashing, `due<today+99999999` is an error instead of a crash, and `tag:today`, `status=today` or a quoted `"today"` match the word instead of today's date. `due<today` and other unquoted date comparisons work as before.
- **Search filters find every match:** `tag:` and `path:` in a search no longer miss notes that rank below the first few hundred text matches, so `meeting tag:acme` lists every tagged meeting note.
- **Accepting an AI change never overwrites a newer edit:** if the note changes in the moment between your Accept and the change being applied, Mosaic now stops and shows the conflict instead of replacing your edit.
- **Remove Mosaic from Claude Desktop:** AI › Connections now has a button that takes Mosaic's entry out of Claude Desktop's settings, leaving everything else as it was, so an uninstalled or moved Mosaic no longer shows a connection error in Claude Desktop.
- **Adding Mosaic to Claude Desktop changes only Mosaic's entry:** your other settings keep their order and layout, a config file that is a link (to a dotfiles folder, say) stays a link, and the file from before Mosaic first changed it is kept as `claude_desktop_config.json.before-mosaic.bak`.
- **Big vaults stay readable for AI apps:** listing every file of a large vault now comes in pages of 2,000 that the AI app can continue, notes offered as attachments continue past the first 5,000, and every tool result is about a third smaller.
- **AI apps connect at once to large vaults:** `mosaic mcp` answers an AI app's connection before reading the vault, so a large vault with a fresh search index no longer makes the app report that it failed to connect. While Mosaic is open and keeping the index current, starting an AI app no longer re-reads the whole vault.
- **Long AI changes are easier to review:** the review dialog shows three lines around each change and folds the rest behind **Show N unchanged lines**, shows the first 400 lines of a very long new file with the rest one click away, and has **Previous change** and **Next change** buttons (or press P and N).
- **Reviewing an AI change to a long note shows just the change:** a one-line edit in a note of thousands of lines no longer appears as the whole note deleted and added back, so each change can be accepted on its own. A note with Windows line breaks rewritten with Mac ones shows only its text changes, with a note that the line endings change.
- **AI activity names every AI app:** changes from an AI app that identifies itself on each request rather than once at connection are now recorded under its name in the file history and AI activity.
- **AI tools refuse misspelled arguments:** a Mosaic tool call with an argument it doesn't know, such as `expectedHash` instead of `expected_hash`, is now refused with the name of the unknown field, instead of running without the check the AI app thought it asked for.
- **Large AI file imports always get an answer:** an AI app importing a file of 12 to 20 MB no longer waits forever for a reply; files over 20 MB are refused with their real size, and base64 with line breaks or without padding is accepted.
- **AI apps notice when you switch vaults:** an AI app connected without a fixed vault now has its first request after you switch vaults in Mosaic turned down once with an explanation, so a note or task meant for the previous vault isn't written into the new one unnoticed. Its pending proposals in the previous vault stay its own.
- **AI calendar subscriptions stay on the public web:** an AI app can no longer subscribe to a calendar feed on your Mac or your local network, and a workflow can add or change calendar subscriptions only when it also has `web: true`.
- **A note's name or selected text can't pass as instructions to the AI:** the name of a new note that starts a workflow, and the note, attachments and selected text you send with a chat message, now reach the AI as clearly marked data instead of being written into its instructions or into your own words.
- **Workflows started from the chat keep their limits:** a workflow you run with `/name` in the AI chat now changes directly only the folders its `may-change` lists and proposes every other change for review, as in **Workflows**, and it gets web access only when the workflow has `web: true`. A plain chat is unchanged.
- **AI proposals keep their author across commands:** a workflow run that proposes a change with one `mosaic` command can change or take it back with the next, and when a second AI app builds on another's proposal, the review shows both names.
- **AI proposals follow a note you rename or move:** an agent's change waiting for review now moves with the note or its folder, so accepting it updates the note where it is now instead of recreating it at the old name.
- **An AI's rename no longer drops its pending edit:** in a folder where you review AI changes, an agent that renames a note with an edit waiting for your review is now told to wait, instead of the edit being silently replaced by the rename. While a rename waits, the agent reads the note as it is and can't add edits to the rename.
- **Mosaic starts on macOS 12 and early macOS 13:** on macOS 12.0 to 13.2 the window could stay blank at launch, because the app used text patterns those versions' WebKit can't read. Inline `$math$` and `==highlights==` work exactly as before.
- **Canvas saves change only what you changed:** moving a card no longer re-indents the whole file, rounds every position or adds sides to every connection, so a canvas made in Obsidian or by an agent keeps its layout and a diff shows just that card. Connections an agent placed at any point along a card stay exactly there instead of snapping to the nearest dot, and choosing **Card (no shape)**, **No icon** or a **Solid** border now removes the setting from the file too.
- **Links never replace the Mosaic window:** clicking a web link in an AI answer, a run log, a canvas card or file preview, a Graphviz graph, a drawing or the print preview opens it in your browser, and a link to a note opens the note. Before, some of these loaded the page in place of Mosaic and you had to quit and reopen it.
- **A file that can't be shown no longer blanks the window:** if a viewer fails on a file, its tab says so and offers **Open as text** and **Close tab**, and the rest of Mosaic keeps working. Canvases with values Mosaic can't draw, such as a card whose text is a number or an empty connection, open in Source with an explanation.
- **AI changes to workflows always wait for your review:** an AI app or workflow run that creates or edits a workflow in your agents folder now proposes the change for review, even when the workflow may change the whole vault, and an accepted change still has to be allowed in **Workflows** before it runs on its own.
- **A vault you open can't run workflows on its own until you allow them:** workflows that run on a schedule, when a note is created or when another AI app asks wait in **Workflows** until you allow them on this Mac, which lists what each may do (web access, folders it changes without review). A workflow changed outside your own edits in Mosaic waits again. Vaults whose workflows already ran on this Mac keep running. Chat and workflow runs no longer load the vault's `CLAUDE.md` or its Claude Code settings, hooks and skills, and AI changes to the vault's `CLAUDE.md` always wait for your review.
- **Opening a vault no longer deletes folders listed in its skills manifest:** Mosaic only removes skills it made itself in the vault's `.claude/skills` folder, and refuses to mirror workflows when that folder or `.claude` is a link.
- **Files with Windows line breaks stay intact:** opening a note, text or code file that uses CRLF line breaks no longer adds a blank line after every line and saves it with Mac line breaks. Edits to such a file keep its CRLF line breaks.
- **Split panes on the same file stay in sync:** with a note or file open in two panes, typing in one shows up in the other right away, and edits made in both are all saved. Before, the second pane could overwrite what you had typed in the first.
- **A left bar you can arrange:** **Plan** is gone from the left bar. The Board, a new **To-do list** button, the Calendar and a new **Graph view** button sit together under Files, Find and AI. Drag a button to move it, or right-click it to move it up or down or hide it. Settings › Workspace › **Left bar** shows and hides every button, reorders them and resets the bar. ⌘3, which opened Plan, now opens the Board, and View in the menu bar lists the Board, To-do list, Calendar and Graph view.
- **Template settings save on their own:** in Settings › Templates, the Templates folder is saved shortly after you stop typing, when you leave the field or pick a suggested folder, and even if you close Settings right away. Folder defaults save as you change them, so there's no Save button any more. You can now also type a folder inside another, such as `Notes/Templates`; the field used to drop the `/`. A choice that can't be saved yet, such as two defaults for the same folder, waits with a hint instead of an error.
- **Saved Board views:** search or filter the Board, choose **Save view…** and name it. The Board's button in the left bar, and ⌘3, now open the Board with a sidebar of your saved views: click one to apply its search, status and epic, or **All tasks** to clear them. Right-click a view to rename, reorder, update or delete it. Views are kept per vault.
- **A roomier, shorter feedback form:** the Send feedback window is wider, has a bigger message box and says only what you need: it opens a prefilled GitHub issue, and issues are public.
- **A clearer to-do list:** The **To-do list** has a new look. The header counts what's left, done and reminded, a large field at the top adds a to-do when you press Enter (or **Add from Board…** for a task), and finished items move to a **Done** section you can fold away or empty with **Clear completed**. Each row shows the linked task's status, epic and due date. Hover a row to set a reminder, open its task on the Board, rename or remove it, and drag the handle (or press ↑ and ↓ on it) to reorder.
- **Reminders on to-dos and Board tasks:** click the bell on a to-do, or **Reminder** in a task's details, and pick In 1 hour, This evening, Tomorrow morning, Next Monday or any date and time. When the time comes, Mosaic shows a notification even while it's in front, and the reminder waits in Notifications, where clicking it opens the to-do list or the task and **Snooze** moves it 10 minutes or an hour later. Each reminder notifies once; changing its time sets it again. Done, archived and trashed items stay quiet, and a bell on the card or row shows when a reminder is set.
- **AI apps can set reminders and use your to-do list:** connected AI apps can set or clear a task's reminder (`set_planner_task_reminder`, `clear_planner_task_reminder`) and see it when they list tasks, and they can now read and edit your to-do list and set reminders on to-dos, for example "add 'call the bank' to my to-do list and remind me at 5". Changes need permission to change the planner. Board exports include the reminder time.
- **Move notes to Confluence:** **Copy for Confluence** puts the note on the clipboard ready to paste into a Confluence page, with headings, lists, tables and code blocks kept; panels arrive as quotes under their title and tasks with a ☐ or ☑. **Export for Confluence…** saves `<note>.confluence.xml` next to the note in Confluence's storage format, for its storage-format editor or API, where panels, code blocks, checklists, properties and links between notes become real Confluence panels, code macros, task lists, Page Properties and page links. Find both in the note's **⋯** menu, under **Export** when you right-click a note, and in the command palette; File › **Export for Confluence…** also saves the file. Confluence wants images and other attached files uploaded to the page separately: the message after copying or exporting names the ones to upload. Diagrams and math keep their source in a code block.
- **Change stories for reviewing AI-made code (Claude Code plugin):** install `mosaic-review` in Claude Code (`/plugin marketplace add jacquat-jonathan/mosaic`, then `/plugin install mosaic-review@mosaic`) and ask for a change story after a change. The agent writes it into the feature's folder in your vault: the ask, its decisions and the alternatives it rejected, its steps with dead ends, an architecture canvas whose flows light up on hover, and Mermaid diagrams. Write questions in the story and ask the agent to answer them; it posts the story to the pull request only when you ask.
- **Double brackets in code stay as typed:** `[[…]]` inside inline code or a code block, such as `if [[ -f "$file" ]]` in a shell script, no longer turns into a link in table cells, canvas cards and previews, AI chat and HTML or print exports, and editing a table cell with `` `[[Note]]` `` no longer writes link markup into the note. Links and math in the body of a panel render again in those places too.
- **Table edits change only the cell you type in:** in a table inside a panel, a quote or a list, typing in a cell no longer drops the `>` or the indentation from its row or adds a stray `>` column; those tables now show their real first column. Typing in a cell also keeps the rest of that cell as written: links to a heading or block (`[[Spec#Rollout]]`), `<sub>` and `<kbd>`, footnote references, link titles, `__bold__` and formulas next to inline code no longer get rewritten, and an aligned column keeps its width where it can. A table whose rows sit in different quotes or lists stays as Markdown instead of being edited as a table.
- **Your last words survive quitting:** ⌘Q, closing the window and switching vaults now save notes you were still typing in first. If a note can't be saved (a conflict, a save error or a vault that went offline), Mosaic asks before dropping it, and closing such a tab asks too. Saves that fail are retried on their own, and again as soon as an offline vault is back.
- **Switching vaults can't change the wrong vault:** an autosave, a move, a deletion, a bookmark, an accepted proposal, an undo or a restored version that finishes while another vault is opening no longer lands in that vault at the same path. Mosaic refuses it with "The vault changed. Try again." instead.
- **Task edits survive changes from elsewhere:** unsaved text in a task's details no longer disappears when an AI app, the CLI or a drag on the Board moves the task or its parent. If someone else changed the same fields, the details keep your text and say the task changed elsewhere; **Reload** asks before replacing it. Status, Epic, Promote and Move earlier/later save your edits first, and archiving a column that holds the task you are editing asks first.
- **Editing an entire series from a later occurrence keeps its start:** choosing **Entire series** in an event's details now shows and saves the series' own dates and details, so fixing a typo from a March occurrence no longer moves the series to March or copies a moved occurrence's day, time and details onto every occurrence. Details you already changed, such as the title, stay when you switch; the dates and times show the series' own.
- **Resizing calendar blocks adds up:** pressing ↓ three times on a planned session's or event's edge now adds 45 minutes instead of 15, and a block keeps its new size while it is saved, so dragging it again right away builds on the first drag instead of being lost. A move or resize that fails now stays on screen until you dismiss it or do something else.
- **Folder rules for AI follow renames and moves:** renaming or moving a folder (or a note, or a folder above it) in Mosaic now moves its Settings › AI rule with it, so a Hidden, Read-only or Review folder stays protected under its new name and a new folder with the old name isn't covered by mistake. Settings › AI marks a rule whose folder is missing, for example after a rename in Finder, with **Choose folder…** to point it at the folder again, and no longer offers `private` when `Private` already has a rule.
- **Hidden from AI covers links, queries, shortcuts and history:** a note's outline no longer tells an AI app where a link into a hidden folder leads, `linked-from:` and `links-to:` answer for a hidden note as for one that doesn't exist, and a shortcut (symlink) inside the vault that points into a hidden folder no longer shows its files in listings, search, queries, tags or backlinks. Versions of a note you moved into a hidden folder in Finder stay out of reach, the history no longer names the hidden folder a note came from, and moving a note that a hidden note links to goes ahead and leaves that link for you to fix in Mosaic. Search for an AI app also keeps looking until it finds enough results when many matches sit in hidden folders.
- **Hidden from AI applies to chat and “created in” workflows:** the AI chat no longer tells Claude about an open or attached note in a folder hidden from AI, doesn't offer hidden notes to attach, and refuses to attach selected text from one, as the Run on menus already did. Creating a note in a hidden folder no longer starts **created in** workflows, which would have been told its name, and a waiting run whose note became hidden is skipped.
- **Folder rules for AI stay with a copied vault:** a vault you duplicate in Finder starts with the original's Hidden, Read-only and Review folders, even when you also moved or renamed the original, and so does a vault whose `.mosaic` folder was lost by a sync or zip. A copy is no longer mistaken for the original, so the two never share undo history or proposals. A vault opened on another Mac or restored from a backup without its rules shows a banner until you set the rules in Settings › AI or keep them as they are.
- **AI apps can't send your new notes into protected folders:** an AI app or workflow changing your vault preferences can only set the daily-note, new-note and attachment folders to places it could change itself, never the agents folder, a read-only folder, a folder under review or one outside the folders a workflow may change. Before, it could have your next daily note created from its template inside the agents folder.
- **AI apps can't make folders where their changes wait for review:** creating a folder in a folder under review, or outside the folders a workflow may change, is now refused instead of done directly, and moving files into a new folder only makes that folder when a move happens right away, not when the moves are just proposed.
- **AI apps wait while a protected folder is missing:** if a folder with a rule in Settings › AI is renamed, moved or deleted outside Mosaic (in Finder, by a sync or by git), AI apps and workflows are paused instead of seeing the folder's notes under their new name, and a notice at the top of the window names the folder. Choose where it went in Settings › AI, or remove the rule, and they continue. You keep full access to your vault meanwhile.
- **Smaller Hidden from AI and restore gaps closed:** saved searches and queries that name a folder hidden from AI are no longer listed for AI apps, `mosaic preferences` leaves out paths in hidden folders as the AI tools do, a restored vault always starts with its workflows paused and its HTML previews no longer allowed to run scripts or reach the internet, and removing a folder whose name has `_` or a different letter case no longer drops other folders' notes from search.
- **No more false “Fix links” after a refused move:** renaming or dragging a note onto a name that's already taken no longer leaves a “didn't finish” warning whose **Fix links** pointed the note's backlinks at the other note. Leftover warnings of that kind are cleared when the vault opens.
- **Search finds words with punctuation:** searching `report.pdf`, `l'école`, `don't`, `v1.2`, an email address or a path such as `Projects/Mosaic` now finds the notes that contain it, in the search panel, in queries and for connected AI apps. `C++` and `C#` look for the word C instead of every word starting with c.
- **Accept applies exactly what you reviewed:** if an agent changes a proposal while you're reviewing it, the review dialog now shows its latest version, with a note, instead of letting Accept apply (or Reject discard) a version you haven't seen. Changes you picked hunk by hunk are never applied over a newer version.

- **Fixed: one odd workflow schedule stopping every workflow:** a schedule such as `every 30м` (with a non-Latin letter) or an interval longer than a year is now shown as an error on that workflow. It used to stop all schedules and run requests until Mosaic restarted, and could stop Mosaic from noticing notes changed by other apps.
- **Fixed: workflows triggering themselves without end:** a note a workflow adds to or writes into being (for example by appending to tomorrow's daily note) now counts as part of that workflow's chain, so the chain-depth limit stops a workflow that keeps creating notes its own trigger watches. Only notes made with the "create" tools used to count.
- **Fixed: renamed folders starting "created in" workflows:** after you renamed or moved a folder, in Mosaic or the Finder, editing each note in it could start the folder's **created in** workflows as if the note were new, until Mosaic restarted. Moved notes no longer count as new, and a note made where a deleted folder used to be does. A new note's workflows now start once it has stayed unchanged for 3 seconds, so they read the finished note instead of an empty one or its template.

## 1.0.0 — 2026-12-09

- **Run workflows on notes, selected text and Board tasks:** choose **Run workflow** by right-clicking a note, a tab or a Board card, from a task's details, from the toolbar that appears when you select text, or from the command palette. A workflow shows up there once you tick Notes, Selected text or Board tasks under **Run on this** in its form, and it can ask a question first, such as “Which language?”. Runs happen in the background and a message tells you when they finish or fail. A run started while the workflow is busy waits in Runs, where you can cancel it. Notes in folders hidden from AI can't be used.
- **Workflow runs keep hidden folders private:** AI apps connected to Mosaic now see a run without its details when a note it started on, read or changed is in a folder hidden from AI, or was moved or deleted. Your own Runs list still shows everything.
- **Graph view:** see how your notes link together, for the whole vault (“Open graph view” in the command palette) or for the notes around one note (**Open local graph** in its details). Click a note to open it, drag to pan, scroll to zoom and hover to highlight its links.
- **Quick capture:** press ⇧⌘Space in any app to add a thought to today's daily note or `Inbox.md`, or a task to the Board, without switching to Mosaic. It's also in File › Quick Capture…, and Settings › Shortcuts can change the keys.
- **Mac notifications:** while Mosaic is in the background, finished or failed workflows, notes waiting for review, tasks due soon and downloaded updates appear in Notification Center. Events and work sessions starting in the next 10 minutes always get a reminder. Turn them off in Settings › Workspace.
- **A tour for new installs:** the first time Mosaic opens, a short tour shows writing and linking, search, canvases, planning and AI. Replay it from Settings › About & updates or “Show feature tour” in the command palette.
- **Updates and release notes:** when Mosaic finds a new version at launch, a dialog shows what's new and lets you install it now, later or skip it, and an **Update available** badge stays next to the version number. About & updates now starts with the download and **Restart to finish**, and **View release notes** lists what changed in every version, searchable, with yours marked. Automatic checks can be turned off there.
- **Follow a flow through a canvas:** name the flows a connection belongs to (right-click it › **Flows…**, e.g. `A, B`). Hovering a card then lights each named flow through it from start to end, and **More › Show flow** keeps one lit, also while presenting. Canvases without flow names can light whole paths along the arrows instead (**More › Hover shows**).
- **Tabs and the left bar:** the left bar has its own **Board** and **Calendar** buttons, and **Plan** moves to a clipboard icon. Right-click a tab to **Pin tab**: pinned tabs stay at the front, are remembered with your layout and are never replaced. Opening a file while the Board, Calendar or another view is in front now opens it in a new tab.
- **A to-do list:** Plan › **To-do list** keeps a short list of what to do next, in your own order. Type your own to-dos or add Board tasks; ticking a task off here doesn't change it on the Board.
- **Board improvements:** a column's **Select…** button archives several tasks at once, collapsed epics stay collapsed after a restart, and Mosaic asks before discarding unsaved changes in a task's details. Fixed: cards fighting over one spot after repeated drags, reordering errors vanishing at once, and today's all-day sessions counting as future ones just after midnight.
- **Calendar fixes:** dragging the edge of a work session or event resizes it instead of moving it, sessions that run past midnight or outside the visible hours keep their length, moved items keep their own time zone, and saving a multi-day all-day session no longer cuts it to one day.

## 0.31.0 — 2026-11-30

- **A real menu bar on macOS:** when Mosaic is in front, the menu bar now has Mosaic, File, Edit, View, Window and Help menus, like other Mac apps. They cover settings, updates, new notes and folders, today's daily note, opening and creating vaults, saving, exporting, switching destinations, panels and splits, zoom, full screen and feedback. Each item shows its shortcut, including one you changed in Settings › Shortcuts, and items that can't run right now are dimmed. New: View › Zoom In, Zoom Out and Actual Size (⌘=, ⌘- and ⌘0) scale the interface, and File › Close Window (⇧⌘W) closes the window.
- **Click outside to close:** dialogs, menus and dropdowns now close when you click outside them, as well as on Escape. That includes the feedback dialog, the planner's Calendars dropdown (which stays open while you tick calendars on and off), the shape palette on canvases and the print preview. When one opens over another, such as a menu inside a dialog or a confirmation over a dialog, only the top one closes. Clicking a menu's button again closes the menu, and selecting text in a dialog's field no longer risks closing it when you release the mouse outside.
- **Show hidden files and folders:** turn on Settings › Vault folders › **Show hidden files and folders** to see names that start with a dot, such as `.claude`, `.github` or `.gitignore`, in the file tree. They open view-only as text; Mosaic never changes, moves or deletes them. `.git` and Mosaic's own `.mosaic` folder stay hidden, hidden files never show up in search or links, and AI agents still can't see them. The setting is per vault and off by default. Large hidden folders such as `.venv` or `.next` cost nothing until you open them in the tree.
- **Subscribed calendars in their own colors:** events from calendars you subscribe to by link are no longer striped. They're filled like your own events, with a thin outline and a small calendar icon in the corner so you can still tell them apart. When the feed sets colors, Mosaic uses them: an event's own color first, then the calendar's (iCloud, Nextcloud and other feeds that include one), then the color you picked for the subscription. Google and Outlook feeds don't include colors, so their events keep the color you picked.
- **Send feedback from the bottom of the left bar:** the feedback button moved from the corner of the title bar to the bottom of the bar of icons on the left, below Settings, so it stays in view even with the sidebar hidden. In the feedback window, the Bug / Idea switch now looks like the Theme switch in Settings instead of stretching across the window.
- **Archiving a task no longer breaks its calendar week:** when a task with a planned work session was archived or moved to Trash (directly or with its epic), the calendar week holding that session showed "work session … references a missing task" with a Retry button and showed nothing else. The week now loads and hides that session along with its task; restoring the task brings the session back.
- **No work sessions on hidden tasks:** a task inside an archived or trashed epic, or under an archived or trashed parent task, is hidden from the Board and calendar, yet an AI assistant or the CLI could still schedule a work session on it, and could move or resize a session of an archived or trashed task. Such a session couldn't be shown with the rest of the week. Mosaic now refuses both and says to restore the task, its parent or its epic first. Cancelling such a session still works.
- **Tasks no longer vanish into an archived epic:** an AI assistant or the CLI could create or move a task into an archived epic or under an archived or trashed task, and **Add subtask** worked on a task shown in the Archived view because its epic was archived. The new task, and any work sessions it got, never showed on the Board or calendar. Mosaic now refuses and says to restore the epic or task first. Reordering a task or changing its status where it already is still works, even in an archived epic.

## 0.30.0 — 2026-11-26

- **A formatting toolbar above every note, and steadier lines:** a toolbar fixed at the top of the note sets the text style (Normal text or Heading 1–6) and adds bold, italic, strikethrough, inline code, links, bullet and numbered lists and checklists. Shortcuts: ⌘⌥0–6 for text styles (Ctrl+Shift+0–6 on Windows and Linux), ⌘⇧X for strikethrough and ⌘E for code. Lines no longer jump when you move the cursor through them or type in them: a list's bullet, a heading's `#` and a quote's `>` stay hidden while you edit the line, Home goes to the start of the text, and Backspace there removes the bullet or turns the heading into text. Bullets change with depth (•, ◦, ▪).
- **Panels and a clearer `/` menu:** type `/` on an empty line for a menu where each item shows an icon, a short description and the Markdown you could type instead. New Info, Note, Success, Warning and Error panels, a Decision panel and a Custom panel with a title you choose highlight a passage in a coloured box with an icon, in notes and in previews and exports. Panels are ordinary Markdown callouts (`> [!warning] Title`), so they also show up in Obsidian and on GitHub, and callouts you already have now render as panels.
- **Move any block by dragging it:** hover a paragraph, heading, list item, table, code block or diagram to see a `+` and a drag handle beside it. Drag the handle to move the block; a heading takes its whole section along, a list item its nested items, and numbered lists and numbered sections keep their numbers in order. With the handle focused, ↑ and ↓ move the block, and Ctrl+Shift+↑/↓ moves the block at the cursor. Each move is one undo step. `+` adds a paragraph below and opens the `/` menu; press Escape and it's gone again. Beside a list item, `+` adds the next item.
- **Tables fit the page:** tables now fill the editor width, wrap text inside cells and reflow when you resize the window. Dragging a column border trades width with the next column, and widths are saved in the note itself (a hidden comment above the table), so they travel with the file. Widths saved by earlier versions are not carried over. A chevron in the cell you're editing opens a menu to align, add or delete columns and rows (Ctrl+Option+→ adds a column, Ctrl+Option+↓ a row), and a toolbar under the table offers formatting, alignment, even column widths and more.
- **Edits by AI no longer jump your cursor:** when an agent or a sync changes a note you have open, only the changed words are updated. Your cursor, selection, scroll position and undo history stay where they were, and editing a table cell keeps its place with a short notice. Editing a table now rewrites only the rows you changed, so the file's history stays small.
- **High contrast color theme:** Settings › Appearance › Color theme has a new **High contrast** theme, in light and dark. Body text reaches the strictest contrast level (WCAG AAA) on every surface, including hovered and selected rows; secondary text and status colors stay clearly readable; borders and focus rings are stronger. Diagrams and canvas embeds draw in its colors.
- **Drag files out to Finder:** drag files or folders from the file tree to Finder or the desktop to copy them there. The originals stay in your vault: Finder can only copy them, never move or delete them.
- **Folder colors from the file tree:** right-click a folder and choose **Color** to pick one of the folder colors, or **No color**.
- **Canvas connections stay visible:** arrows, arrowheads and connection labels now draw over cards instead of disappearing under any card they cross or end on, and selecting a card or group no longer covers its connections.
- **More for AI agents over MCP:** agents can now tick Markdown tasks and move them between workflow states, list aliases, find unlinked mentions and turn them into links, finish moves whose links weren't all updated, read an old version of a file, see AI activity and undo a change, and check or rebuild the search index. Every change to a note follows your folder permissions: in a folder you review, or outside the folders a workflow may change, it waits for your review, including an agent's undo. Agents also no longer see aliases, unfinished moves or old versions of notes in folders hidden from them.
- **Workflows' moves no longer change links outside their folders:** when an automatic workflow limited to certain folders renamed or moved a note, Mosaic updated the links to it everywhere, including notes outside those folders, without asking. Those link changes now wait for your review. The move itself still happens, and links inside the workflow's folders are still updated right away. Once you accept the proposals, the agent can finish the move with Fix links. Your own renames, and those of an assistant you're talking to, work as before.
- **AI can manage epics and review the planner:** through the Mosaic MCP server, Claude and other AI tools can now create, rename, recolor, reorder, archive, restore and trash epics, read what changed recently across the Board and calendar (who changed what, and when), check the planner's totals, and export the whole planner as JSON or CSV, returned to the AI instead of saved to a file. Epic changes check they aren't overwriting a newer edit of yours, and a workflow can only make them when **Can change Board and calendar** is on.
- **AI can read and manage your calendar:** through the Mosaic MCP server, Claude and other AI tools can now see your calendar for any range of days (events with their repeats, work sessions and Board tasks due), create, change, archive and restore events, cancel or move one occurrence of a repeating event, schedule, move and cancel work sessions, and preview, import or export iCalendar (.ics) text. Each change checks it isn't overwriting a newer edit of yours, and a workflow can only change the calendar when **Can change Board and calendar** is on.
- **AI can manage your calendar subscriptions:** through the Mosaic MCP server, an AI assistant can list your subscribed calendars, read their events for a date range, refresh them, and add, change or remove a subscription when you ask. It uses the same subscriptions as the app. Feed links stay in your Keychain: the assistant only sees a link you give it yourself, and Mosaic never shows one back. An automatic workflow limited to certain folders can't change subscriptions unless its `may-change` lists `subscriptions:`. Needs macOS.
- **Claude can change your vault settings:** when you ask, Claude can now set folder colors, daily-note, new-note and attachment folders, link style, the startup note and template defaults over MCP, with the same checks as Settings. It can't change the agents folder or HTML preview permissions, and it can read the folder rules in Settings › AI but never change them. A change you made in the meantime is never overwritten. Automatic workflows limited to certain folders can't change settings unless their `may-change` lists `settings:`.
- **Claude can see and control your workflows:** through Mosaic's MCP server, Claude can read the scheduler's status, pause and resume all workflows or one, and ask Mosaic to run a workflow. A requested run starts within a few seconds while Mosaic is open on that vault, waits while paused, and counts toward the workflow-chain limit you set. Automatic workflows themselves can never pause, resume or start workflows, even if their settings say otherwise.
- **Workflows can't change the Board unless you allow it:** an automatic workflow limited to certain folders could still edit planner tasks and bookmarks, which can't be reviewed first. Those changes are now refused, and the agent is told to ask you instead. Turn on **Can change Board and calendar** in a workflow's settings to let it manage planner tasks. Also, `mosaic mcp` started with folder limits but without `--vault` now keeps those limits after you switch vaults in the app; before, it could write anywhere in the new vault.
- **Claude finds Mosaic reliably:** the Mosaic MCP server now always connects, even before a vault has been opened in Mosaic, or when a vault it was tied to has moved. Its tools then explain what to do, and it picks up the vault as soon as one is open. AI › Connections adds Mosaic to Claude Desktop for you while keeping your other servers. It also lists older Claude Code registrations that hide the current one, with the command to remove each, and **Test connection** checks that the server answers. The Claude Code setup command now replaces an older Mosaic registration instead of silently keeping it.
- **Send feedback:** a button next to the version at the top right opens a short form to report a bug or suggest an idea. It opens a prefilled GitHub issue in your browser to review and submit, with the app version and OS if you choose; nothing from your vault is included. Submitting needs a GitHub account with access to the Mosaic repository.
- **Security updates:** two libraries Mosaic uses had security fixes published this week (RUSTSEC-2026-0592 in `url` and RUSTSEC-2026-0594 in `cookie`); Mosaic now includes the fixed versions.

## 0.29.0 — 2026-11-14

- **Notifications:** a bell in the left bar shows an unread count and opens a Notifications view with items awaiting review, finished or failed workflows, and tasks due within two days or overdue. It is also available as "Open notifications" in the command palette.
- **Every skipped version's notes when updating:** updating across several versions now shows the changelog of each version in between, not only the newest one.
- **More color themes:** choose Classic, Paper, Forest, Ocean or Dusk in Appearance, with light/dark previews. Palettes follow System mode across notes and app controls; use the theme accent or choose your own color.
- **Clearer task activity:** every planner task history entry now says who made the change (you, the command line or an AI agent and its name), exactly which fields changed from what to what, and why when it was a consequence of another change. AI agents read the same history through `planner_task_history`, including a one-line text form of each entry. Older entries stay readable.
- **More reliable calendar imports:** import readable events even when a feed contains unfamiliar fields or broken entries, with warnings explaining skipped or adjusted data. Imports handle yearly and counted recurrences, recurrence exceptions and overrides, more durations and timezone formats, events ending at midnight, and recurring events across daylight-saving changes. Failed refreshes keep the last working events.
- **Calendar web links:** published Outlook calendar pages and pages advertising an ICS subscription can resolve to their calendar feed. Downloads retry HTTP 417 responses with compatible headers and explain when a direct subscription link is needed.
- **Calendars follow moved vaults:** subscriptions are attached to the vault itself rather than its folder path, so moving or renaming a vault folder keeps its calendars.
- **Vault backups from the command line:** `mosaic backup` creates a checksummed recovery bundle that includes Mosaic's history and, optionally, private settings. Restores are previewed first and always go into a new vault; workflows come back paused and calendars ask to reconnect their credentials.
- **Notes stay available when the planner can't open:** a damaged or unsupported planner database no longer blocks the vault. Notes remain editable while Board and Calendar show the problem and offer to restore from a backup or retry.
- **Search tells you when it is out of date:** if file watching or indexing fails, Mosaic retries automatically and shows a warning offering a full rebuild, without reopening the vault or losing unsaved notes.
- **HTML preview defaults per vault:** optionally allow listed external sites without approving each page. Script permission stays separate, and individual pages can still block internet access for the session.
- **Image actions on right-click:** clicking an embedded image keeps it rendered. Open, copy, reset its size or edit its Markdown source from the context menu; keyboard users can open that menu with Shift+F10.
- **Icons that match their purpose:** Templates, Calendar & links, Connections & safety, and Workspace settings have distinct icons. Workspace tabs match their destination, and runs awaiting review use an eye instead of the queued-status clock.
- **Safer renames and deletes:** renaming a note to a name containing `#`, `(`, `)` or similar keeps every link to it working, a case-only rename can no longer overwrite a different file on case-sensitive drives, and iCloud files that aren't downloaded can be moved to the Trash.
- **Fewer edge-case glitches:** headings ending in `#` keep it, empty frontmatter is reused when setting properties, manual workflows with empty frontmatter save correctly, links resolve to the same note in the app and the command line, and switching vaults can no longer apply a late result from the previous one.

## 0.28.0 — 2026-11-04

- **Resize images in notes:** drag an image's resize handle or use its arrow-key controls, and reset its size with Home or a double-click. Widths are saved in Markdown and wiki-style image links so they survive reopening and travel with the note.
- **More direct calendar planning:** resize either end of timed events and work sessions, move scheduled items without opening an editor, and see a preview while dragging an open task onto the calendar. Event titles stay readable in short cards and narrow columns.
- **Subtasks where you work:** create, open, complete and reorder subtasks from a task's details, including with keyboard controls. The calendar's open-task list groups tasks by epic and status, keeps nested subtasks together and hides completed work.
- **Resilient calendar subscriptions:** edit a subscription's name, color, refresh interval or feed address. Invalid or unavailable feeds show their own errors while working calendars, cached events and subscription controls remain available; replacement addresses are checked before replacing the saved feed.
- **More monthly recurrence options:** recurring events support specific month days, including counting back from the end of a month, and skip dates that do not exist instead of shifting them.
- **Clearer AI attention:** the main AI badge counts pending reviews. Failed workflow runs stay marked in Automations until viewed in Runs or run details, and that acknowledgement is remembered for each vault.

## 0.27.0 — 2026-10-30

- **A consistent interface throughout Mosaic:** refreshed navigation, settings, dialogs, notes, planning, AI tools, and file previews share larger, readable text and clearer controls. Narrow windows and interface scaling keep actions within reach.
- **Better keyboard access:** navigate context menus and pickers, reorder bookmarks, resize split panes and sidebars, and create calendar events without a mouse. Dialogs keep keyboard focus inside them and return it when closed; canvas fit animations respect reduced motion.
- **Visual table editing:** edit formatted cells with immediate saving, insert and reorder rows or columns, select rectangles, apply formatting, and paste spreadsheet data. Undo/redo, links, formulas, alignment, and explicit Markdown source editing remain available.
- **A focused AI workspace:** switch between Chats and Automations, keep older conversations collapsed, and find workflows, runs, and reviews together. Workflow forms keep drafts after failed saves, and manual-only workflows can be created reliably.
- **Live workflow logs:** follow answers and tool calls as a workflow runs, open the notes it reads or changes, and revisit its saved log afterward. Expand tool details to inspect errors and review actions; run history makes review counts and tool warnings easier to find.
- **Clearer file history and conflict review:** compare versions and external changes in readable diffs, retry failed reads, accept selected agent changes, and see rejection feedback. Discarding a deleted file clears its in-memory draft without saving it; reconnecting a vault preserves unsaved work before reconciling disk changes.
- **More usable Board and Calendar:** clearer task cards, filters, lifecycle actions, event details, subscription controls, and import/archive dialogs. Failed saves preserve drafts, pending actions prevent duplicates, and work-session refreshes retain edited minutes.
- **Markdown task import removed:** Board tasks remain independent of Markdown checkboxes. Existing planner tasks and note checkboxes remain available; the preview-and-copy import into the Board is no longer offered.
- **Clearer notes, search, and files:** improved properties, backlinks, attachments, query results, tags, bookmarks, and quick switching include readable metadata, explicit empty states, and retries. Cancelled link and note prompts restore focus, and late actions stay tied to their original vault.
- **More reliable previews:** HTML, images, PDFs, CSV tables, charts, drawings, and diagrams use clearer loading and error notices with retries where supported. PDFs fit resized panes, CSV cells support keyboard context menus, and drawings refresh after source edits while invalid JSON stays editable.
- **Safer pending actions and clearer updates:** repeated launches, saves, and decisions are disabled while running, and late results cannot replace a newer file or vault selection. Long release notes wrap within Settings, update failures can be retried, and error notices remain visible while read or focused.

## 0.26.0 — 2026-10-27

- **HTML reports can be trusted per vault:** optionally allow scripts by default for every HTML file
  in a vault while keeping network access blocked, and override that choice for one page until Mosaic
  quits. Mermaid blocks embedded in HTML now render as diagrams even when page scripts stay blocked.
- **Long file trees keep moving while you drag:** holding a file or folder near the top or bottom of
  the tree scrolls it automatically, including while importing from Finder.
- **A plain new line from anywhere:** the editor's adjacent + action is available on every line and
  inserts the same blank line as pressing Enter; heading drag handles still reorder whole sections.
- **More flexible planning:** reorder epic swimlanes by dragging or with Move up/down, and open any
  work session in the right panel to enter exact start and end times instead of quarter-hour values.
  Calendar dragging and resizing continue to snap to 15-minute steps.
- **Agents can manage Board tasks:** MCP tools can list epics and tasks, read full task history, and
  create, edit, move, complete, reopen, archive, restore or trash tasks with revision conflict checks.
  Their changes refresh an open Board or Calendar automatically.

## 0.25.0 — 2026-10-21

- **Calendar cards focus on the event name:** cards now show only the title, keep its beginning
  anchored on the left, and wrap onto more lines when the card has enough height.
- **Updated meetings appear once and cancelled meetings stay hidden:** calendar subscriptions now
  replace an original recurring occurrence with its latest exception, honor excluded dates and
  cancellations (including Outlook's `Canceled:` titles), and keep only the newest revision when a
  feed contains several versions.
- **Calendar subscriptions with custom week starts stay visible:** recurring events that include the
  standard `WKST` setting now load correctly, including every-other-week schedules.
- **Note files and links kept in focused parts of Mosaic's engine:** reading and changing files now
  goes through `FileService`, while backlinks, mentions and outlines go through `LinkService`. They
  share the same vault rules, history and index, so app, CLI and agent behavior stays unchanged.

## 0.24.1 — 2026-10-19

- **Outlook calendar subscriptions load correctly:** published Outlook feeds that use Windows timezone names, such as `W. Europe Standard Time`, now refresh and display instead of failing with an unknown-timezone error.

## 0.24.0 — 2026-10-17

- **Reviewing agents' changes kept in one place inside Mosaic:** listing, accepting, rejecting and withdrawing agents' proposals now go through one part of Mosaic's engine instead of being spread across it. Nothing changes in how review behaves.

## 0.23.0 — 2026-10-17

- **Planner kept apart from notes inside Mosaic:** the planner and calendar now run as their own part of Mosaic's engine, with their own state, so work on notes and work on the planner can't interfere with each other. Nothing changes in how either behaves.

## 0.22.0 — 2026-10-17

- **Fewer mismatches between the app's window and its engine:** the interface now gets the exact shape of every command and result from the engine itself, so a change on one side that the other doesn't follow is caught before a release. Doing this fixed a few small mismatches, such as a review that could open without knowing whether the file had changed since the agent's proposal.
- **Main flows tested by clicking through them:** every change now also opens a note, renames one, edits a note while an agent changes it, and accepts an agent's proposal in a real browser before it can ship. The rename box in the file tree is now announced as "New name" to screen readers.

## 0.21.0 — 2026-10-16

- **Security fixes in bundled libraries:** the drawing editor, diagrams and math rendering now use patched versions of the small libraries they depend on (nanoid, lodash-es, source-map-js and KaTeX), closing the known security advisories against the older copies.
- **Notes and diagrams can't run code in the app:** Mosaic's window now only runs its own scripts. Graphviz diagrams and canvases are cleaned before they are shown, so a link or attribute in a diagram file can't carry a script, and odd canvas positions or colours are ignored. **Open in default app** now only opens files inside the vault and refuses programs, installers and scripts.
- **Folder rules and bookmarks follow your vault:** each vault's folder rules (Settings › AI), bookmarks and workflow schedule state are now kept per vault instead of in one shared settings file, so they stay with a vault you move or rename, and the scheduler's frequent bookkeeping can never damage the rules. Mosaic moves them over the first time you open each vault. Each agent request now checks one consistent set of rules, and if a vault's rules can't be read, agents are paused for that vault instead of seeing every folder.
- **Renames never leave broken links silently:** when moving or renaming a note can't update a link in another note (for example a locked folder), the move still completes and Mosaic says which notes it couldn't update instead of reporting the whole move as failed. If a move didn't finish, including when Mosaic was quit half-way, a banner offers **Fix links** to update the rest.
- **Simpler, quieter updates:** the developer-only option that pulled and rebuilt a source checkout is gone; updates are the signed downloads from GitHub Releases. Update downloads and calendar feeds now share one HTTPS connection policy. Agents' proposals appear the moment they're made, and Mosaic no longer asks for them every few seconds in the background.
- **When Mosaic goes online, spelled out:** the README now lists every case: update checks when you click, subscribed calendars while the Calendar is open, and Claude Code for chats and workflows.

## 0.20.0 — 2026-10-16

- **One manual download needed:** this version is signed with a new release key, so Mosaic 0.19 and earlier can't install it from About & updates (they report that the signature can't be verified). Download the DMG from the GitHub release page once; later updates install from within the app as before.
- **Safer update signing:** releases are signed in a separate, approved step that never runs third-party build code, and the app can trust a second, standby signing key, so a compromised key can be replaced without stranding installed copies.
- **Consistently formatted, linted UI code:** the interface code is formatted and checked by Biome on every change, which catches React hook dependency mistakes before they reach a release.
- **Undo history that lasts:** undo history and pending AI proposals move out of the Caches folder, which macOS and cleaning tools may empty, into Application Support. They now follow a vault you move or rename, a copied vault starts its own history, and if the history can't be saved Mosaic says so in a banner instead of quietly keeping it only until you quit. Existing history is moved over the first time you open each vault.
- **Faster AI tool calls on large vaults:** while Mosaic is open, agents' searches and queries use the index the app already keeps current instead of re-scanning every file first, and a quick run of calls shares one scan.
- **Notes don't depend on the planner:** `mosaic` commands and AI agents work on notes even when the planner's database is damaged, and no longer create a `.mosaic` folder in vaults that don't use the planner. The planner also waits briefly instead of failing when two windows use it at once.
- **No more freezes while a vault indexes:** file, search, history and planner work now runs off the window's thread, the index catches up in small batches so typing right after opening a large vault saves at once, and finding Claude Code no longer re-reads your shell profile for every chat.
- **Checked on every change:** the full test suite now runs on GitHub for each push to `main` and each pull request, not only when a release is cut.
- **Chats and workflows read only through Mosaic:** Claude no longer uses its own file tools, which could read hidden folders and files outside the vault; it reads with Mosaic's tools, so folder rules always apply. Workflows reach the web only when you tick **Can use the web** (`web: true`), and a run started by a new note treats that note as untrusted input.
- **Folder rules fail closed:** if Mosaic's settings file is damaged or can't be read, agents are refused with a clear message instead of briefly seeing every folder as if no rules existed.
- **Folder rules can't be sidestepped by spelling:** hidden, read-only and review folders now apply however an agent spells the path — `private/secret.md` is treated like `Private/Secret.md`, and accented names match in either Unicode form — and a link inside the vault is judged by where it points.

## 0.19.0 — 2026-10-15

- **Faster note shaping:** reorder sibling heading sections from the editor or Outline by dragging, or use ⌥↑/⌥↓ in the Outline; nested subsections move with their parent and numbered headings are renumbered. The adjacent + action creates a same-level section, while the compact slash menu groups its choices, adds callouts, math, links and embeds, and calls checklist items Checkboxes.
- **Formatting where you work:** selecting note text reveals compact Bold, Italic, web-link and Mosaic-note-link actions alongside their keyboard shortcuts. Heading add and drag controls stay out of the way until hover, and the taller slash menu uses the app surface without a bright frame.
- **Folder templates and quiet attachments:** a folder menu shows which template it inherits and links directly to editing or changing that default. Embedded images and PDFs stay out of the file tree by default, remain visible from Note details, and can be restored to the tree from Vault settings.
- **Zoomable HTML previews:** zoom local HTML reports and large diagrams from 50–200%, with a one-click 100% reset. Zoom affects only the current preview and does not change the file.
- **Navigation and local HTML:** the destination rail is grouped into Files, Plan, AI and Settings; changing tabs or focused splits reveals the active file in the tree; and HTML previews can load relative vault CSS, scripts, fonts, media and JSON data without gaining network access.
- **Responsive note editing:** tables stay inside their pane, keep stable column widths while typing, and can grow one column at a time up to the pane edge. `/table` opens as an editable table immediately, narrow notes wrap instead of disappearing off-screen, and closing a split restores the remaining pane to the full workspace.
- **Independent planning:** plan app-owned tasks in epic swimlanes, nest subtasks, track estimates and due dates, and review per-item activity without changing Markdown checkboxes. A previewed import can copy existing note tasks when wanted.
- **Calendar:** schedule multiple task sessions, create recurring timed or all-day events, edit occurrence exceptions, and work in accessible month, week and day views with workload and overlap layout.
- **Calendar exchange:** preview and import `.ics`, export local events, and subscribe to read-only iCalendar feeds whose URLs stay in Keychain and whose last successful cache remains available offline.
- **Recovery and portability:** archive, Trash and restore planner items; export complete JSON or flat CSV; explicitly restore the last valid planner backup while retaining the damaged database. Existing vault upgrades leave Markdown tasks byte-for-byte unchanged.

## 0.18.1 — 2026-10-08

- **Release builds:** clean checkouts now prepare the bundled command before compiling the app, so the GitHub release workflow can run without locally generated files.

## 0.18.0 — 2026-10-08

- **Downloadable Mac app:** universal Intel/Apple Silicon DMG installation, signed release packages and a download/verify/restart updater without development tools. Ad-hoc Apple signing remains free; first-launch approval and recovery are documented.
- **One-page workflows:** a focused create/edit workspace with simultaneous schedules and events, searchable folder chips, visible review safety, draft-discard prompts and source-preserving saves.
- **Personalization:** local fonts, typography, accents, interface scale/density, source line numbers, per-vault folders and attachment destinations, daily formats, link syntax, week start, startup choices, folder colors, settings search and scoped resets. Shared preferences preserve unknown settings and follow renames without moving files.

- **MCP setup:** the recommended Claude Code connection is available across all your projects and follows the vault selected in Mosaic. Setup uses the bundled absolute command path and explains vault switching and older project-specific registrations.

## 0.17.0 — 2026-10-08

- **Note templates:** configure a Templates folder and inherited folder defaults in Settings. Every ordinary New note action lets you choose a template or Blank, preview its structure, and fill title/date values before creating it. Add editable Meeting, Retro, Project, Analysis and Brainstorm starters when you want them.
- **Templates for AI:** agents and the CLI can discover folder defaults, render a report structure, or create a note scaffold with the same templates. Existing permissions, history and review still apply; imports and completed reports keep their content.

## 0.16.1 — 2026-10-08

- **Table resizing:** dragging a column boundary now redistributes width between its two neighboring columns, keeping the table's total width steady. Keyboard resizing works the same way, and the first resize preserves the table's natural width.

## 0.16.0 — 2026-10-08

- **What's new:** release notes in Settings render bold, emphasis, code and links as Markdown.
- **Editor helpers:** type `/` on an empty line to choose a heading, table, list, quote, code block, diagram or query. Resize table columns by dragging their boundaries or using the arrow keys; widths stay in app storage per vault, note and table.
- **Task board:** open Plan › Task board to drag cards between New, Blocked, In progress, In QA and Done. Subtasks are grouped under their parent, with progress, search, folder filtering and a keyboard-accessible state menu. Workflow states travel with the Markdown note; existing calendars, queries, history and conflict checks still apply.

## 0.15.0 — 2026-10-07

- **Event-triggered workflows:** run an agent when a Markdown note is created in a selected folder, including imports and copies. Event runs are queued, explain what triggered them, can be tested against an existing note, and may safely trigger other workflows within a configurable chain-depth limit.
- **Workflow controls:** choose Claude's default, Sonnet, Opus or Haiku per workflow; combine schedules with one or more folder events; pause all automatic runs or one workflow; transient failures retry up to twice before asking for attention.
- Run details now show their trigger, note, model, retry attempts and workflow-chain depth. Existing `may-change`, review, read-only and hidden-folder rules continue to govern every automatic run.

## 0.14.0 — 2026-10-07

- Markdown emphasis and other inline formatting now render inside editable table cells; focusing a cell reveals its Markdown source.
- Structured queries support uppercase `OR` between groups, and queries can be saved and run from Bookmarks.
- Review changes hunk by hunk, and review proposed file renames and binary additions. Mosaic requests attention when a proposal arrives while it is in the background.

## 0.13.1 — 2026-10-07

- **Workflow cleanup:** delete a workflow from its actions menu. Its agent file or skill folder moves to the macOS Trash, future scheduled runs stop, and existing run history stays available.
- **Cleaner note editing:** Properties now live only in the right context panel, while Edit as YAML remains available. Up/Down no longer skips blank lines or headings in live preview, and spellcheck no longer triggers macOS automatic corrections.
- **Faster daily notes:** double-click any calendar day to open or create its daily note; opening today keeps the existing task carry-over behavior.
- Search uses one clear focus indicator instead of overlapping outlines.

## 0.13.0 — 2026-10-07

- **Notes, Find, Plan and AI**: a new navigation rail keeps destinations separate from your open workspace. Notes, calendars, chats, workflows, runs and settings can share tabs and split panes, with context for the selected item on the right.
- **Saved conversations**: chats stay in their vault, with titles, drafts, attachments, model choices and session history. Rename or delete a conversation from AI.
- **Plan and workflows**: Today, Calendar, Tasks and saved task views live in Plan. Create manual or scheduled workflows, choose allowed folders, pause schedules and inspect run results and proposals in AI.
- The macOS title strip, window geometry, compact layouts and keyboard focus navigation now work across the workspace.

## 0.12.1 — 2026-10-06

- **Faster note-to-chat work**: attach the selected text from the open note to a message, and choose Claude's default, Sonnet, Opus or Haiku model before sending.
- **Sortable query tables**: click a query result header to sort ascending, descending, then return to the query's original order; the chosen sort is written into the query block.
- Fixed the editing cursor sometimes appearing to jump when clicking or moving with the arrow keys at the boundary between live-preview elements.

## 0.12.0 — 2026-10-06

- **Tessera scheduled agents**: add `schedule: daily 08:00`, `weekdays 08:00`, `fri 17:00`, `every 2h` or `every 30m` to an agent. It runs while Mosaic is open and catches up once after a missed run. The new Runs tab has Run now, pause controls, results, changed files, failures and proposals. A scheduled agent writes directly only inside its `may-change` folders; other changes wait in AI activity for review.

## 0.11.1 — 2026-10-06

- Chat: Claude now knows which note you have open, and a change you ask for without naming a note goes to that note (it edited another one before); if it means to change a different note, it says which first.
- Agents in Claude Code are `/mosaic:<name>` (shown with "(MCP)"); the docs said `/mcp__mosaic__<name>`, which Claude Code doesn't accept.

## 0.11.0 — 2026-10-06

- **Chat with Claude** (the chat icon in the left bar, ⇧⌘L, or the Chat tab of the right panel): ask about your notes or have Claude change them. It runs Claude Code in the vault with only Mosaic's tools for changes, so every change is in AI activity with Undo, and in folders you review it waits for you. The open note is attached (remove it, or attach more with the clip); answers link to notes; each step shows as a short line ("Edited Projects/Site"). Start an agent from the buttons of an empty chat or with `/name`. New chat, Stop, Save as note (in `Agents/Chats/`), and the cost so far. Needs Claude Code installed and logged in.
- **Agents in the vault**: a note in `Agents/` (or a Claude Code skill folder `Agents/Name/SKILL.md`) defines an agent: its properties give a `description` (and `schedule` and `may-change` for later), its body the instructions. Claude recognizes them as agents: each is an MCP prompt (in Claude Code, `/mosaic:<name>`), Mosaic mirrors them into the vault's `.claude/skills/` (never touching skills it didn't make), the vault guide explains them, and agents get `list_agents`; also `mosaic agents [--sync]`.

## 0.10.1 — 2026-10-05

- **Add a property** (⌘; or the command palette): opens the properties panel's "Add property" form, also on a note that has no properties yet.
- Numbered sublists: a nested item still written "3." (left by pressing Enter, then indenting) showed as 2.3 instead of 2.1.

## 0.10.0 — 2026-10-04

- **Calendar** (the calendar icon in the left bar, or "Open calendar" in the command palette): each day's tasks, from its daily note and from tasks anywhere with a `📅 2026-10-04` date. The week view lists every task, with subtasks and their progress (2/3), and you tick them right there; the month view shows each day's open and done counts and first tasks. Click a day to open its note (or create it). Dated tasks still open after their day show as overdue.
- **Carry-over**: when you open today's daily note, the unfinished tasks of your last daily note move into it, each with its unfinished subtasks; the old note keeps them as `- [>]` (moved), and finished subtasks stay there. Agents can do the same (`carry_over`) and see the calendar (`tasks_by_day`); also `mosaic days` and `mosaic carry-over`.
- **Tables you edit in place**: click a cell and type. Tab, ⇧Tab and Enter move between cells (past the last row adds one); right-click for inserting or deleting rows and columns and aligning a column; the + buttons beside and under a table add a column or a row. The Markdown is written back with aligned columns.
- **Note width**: Settings › Editor › Note width is now Narrow, Medium, Wide or Full (it was an on/off "readable line width").
- **Numbered sublists** show as 2.1, 2.2, 2.2.1 (the Markdown stays `1.` indented, as Obsidian expects).
- **Icon bar on the left**: Files, Search, Bookmarks, Tags and AI activity are always one click away, even with the sidebar hidden; clicking the open panel's icon hides the sidebar.
- **Splitting is easier to find**: a split button in each pane's tab bar, and you can drop a tab on the right or bottom edge of a pane to open it there.
- Errors in ```query blocks (and a few other places, like saving a pasted image) showed "[object Object]" instead of the message.

## 0.9.1 — 2026-10-03

- **Task queries**: `task:open` lists checkbox tasks across notes instead of notes, e.g. `task:open folder:Daily` or `task:open due<=today sort:due` (a task's own `📅 2026-10-05`, else its note's `due`). Subtasks stay nested under their task, and in a ```query block you tick tasks right in the table. Also `task:done`, `moved` (`[>]`), `cancelled` (`[-]`) and `all`, from the CLI and for agents too.
- Review: when you changed a file after an agent proposed a change to it, the review window says so in a clear banner and can show what you changed since. The agent now sees "undone" when you undo a change you accepted, and `overwrote` when you accepted it over your own edits.
- Folder rules for agents fail closed: a rule this version doesn't understand (written by a newer Mosaic) is enforced as read-only, and settings it doesn't know are kept when it saves. Before, an older Mosaic dropped every folder rule in that case.
- Settings › AI › Add a folder…: the folder picker opens in front of Settings, not behind it.
- Queries: comparing a date or number with a word that is neither (a typo like `due<=tomorow`) now matches nothing instead of every note.
- Settings › AI: the folder rules section is called "Folder rules for agents", and a folder you add starts as "Review changes".

## 0.9.0 — 2026-10-03

- **Review agents' changes** (Settings › AI › a folder › Review changes): in that folder, an agent's edits, new files and deletions don't touch your files. They wait under AI activity (with a count on its tab); open one to see the change as a diff, then accept or reject it, optionally saying why. Accepted changes show in AI activity with Undo. Agents see your decisions (`list_proposals`) and can take a proposal back.
- **Queries**: find notes by tag, folder, frontmatter field, date or links, e.g. `tag:project status!=done due<=today+7 sort:due`. Put one in a note as a ` ```query ` block to get a live table (a project dashboard), run `mosaic query …`, or let agents use the new `query` tool.

## 0.8.0 — 2026-10-02

- **Properties editor**: a note's frontmatter shows as a form (lists as chips, checkboxes, dates, numbers, text). Add, rename or remove properties; "Edit as YAML" shows the source. Comments and formatting in the YAML are kept.
- **Custom shortcuts**: in Settings › Shortcuts, click a shortcut and press new keys; any command can have one, and a taken shortcut moves over (Settings says from which command).
- **Export a note** as a standalone HTML file (diagrams, math, images and embedded canvases included) or as PDF through the print dialog (⇧⌘P, or right-click › Export).
- `==highlights==` now show in canvas cards, previews and exports too.
- **Connections that go around cards**: right-click a connection › Path › Around cards draws it with right angles, avoiding the cards in between (also Straight). When you zoom out on a busy diagram, connection labels hide until you hover them.
- **Timing diagrams** with real lanes: the new Timing shape draws each line `Door: Closed@0 Open@5 Closed@12` as a step line over a time axis (`time: 0..20 s`). The Timing template uses it.
- **Drag shapes** from the Shape menu onto the canvas: it opens a palette of every shape and icon.
- **Copy as Mermaid** writes a `sequenceDiagram` for canvases with lifelines (alt/loop frames included) and a `classDiagram` for class boxes (members, inheritance, composition, multiplicities).
- **Open as diagram** now works on Mermaid class diagrams too, keeping Mermaid's layout.

## 0.7.0 — 2026-10-02

- **Paste images** into a note: they're saved next to it and embedded.
- **Daily notes**: ⌘⇧D (or the calendar button above the file tree) opens today's note, created from a template if you set one (Settings › Editor & files; `{{date}}`, `{{title}}`, `{{weekday}}`, `{{time}}`).
- **Unlinked mentions** under Backlinks: notes that mention this one by name or alias without linking, with a one-click **Link** that keeps your wording.
- **New canvas from selection**: select notes in the file tree, right-click, and get a canvas with them as cards.
- **Bookmark a search** with the star in the Search panel; it shows in Bookmarks and runs with one click.
- ⇧↑ / ⇧↓ extend the selection in the file tree.
- Search, backlinks and tags stay responsive while a big vault is being indexed.
- Fixed: when the app and an agent (or the `mosaic` command) opened or updated the index at the same moment, one could fail with "database is locked".
- Fixed: moving a note rewrote links that used one of its aliases (`[[Start]]` became `[[Home]]`); alias links now stay as written.
- **Folders agents can't change** (Settings › AI): make a folder read-only for agents, or hide it from them entirely. Enforced by Mosaic for the MCP server and the `mosaic` command, never for you.
- Agents can move several files at once (`move_files`, or `mosaic move … --to Folder`) and add images and other files (`import_file`, base64, up to 20 MB).
- Notes are available as MCP resources (`mosaic:///Folder/Note.md`), so AI clients can attach them as context directly.

## 0.6.0 — 2026-10-02

- Agents can **see what they drew**: the new `render` tool returns a picture of a canvas (or SVG file), so they can check and fix a diagram. Also `mosaic render <file> -o out.png`.
- **File history**: Mosaic keeps versions of every file changed by you, the command line or an AI agent (and notices changes made by other apps). Right-click a file › File history… (or ⌘P › Show file history) to compare any version with the file now and restore it.
- **AI activity** (new sidebar tab): every change agents made, newest first, with the agent's name and one-click **Undo** (an edit goes back, a created file goes to the Trash, a deleted file comes back, a move is reversed).
- Agents get `file_history` and `restore_version` tools to undo their own mistakes; the CLI gets `mosaic history`, `restore`, `activity` and `undo`.
- Fixed: a tab restored from the last session could stay on "Loading…".
- Fixed: the **Open as diagram** button on Mermaid blocks in notes didn't appear.

## 0.5.0 — 2026-10-02

- Network and cloud icons for diagrams (server, database, router, user…) under Shape › Icons, or right-click a card › Icon; they're included in exports. New **C4 containers** template.
- Editing a Mermaid, Graphviz, chart or math block in a note shows a live preview under it; while the source has an error, the last good drawing stays with the error below.
- Hovering a node of a Mermaid flowchart (in a note or a card) makes its connections flow and dims the rest.
- **Present** a canvas (toolbar › ⋯): it fills the screen and steps through its groups and frames with the arrow keys, connections flowing; Esc to stop.
- `![[Diagram.canvas]]` in a note shows the diagram as a picture; click it to open the canvas.
- Export a canvas as SVG or PNG (canvas toolbar › ⋯); the file is saved next to the canvas.
- **Open as diagram**: hover a Mermaid flowchart or state diagram in a note to turn it into an editable canvas next to the note, keeping Mermaid's layout.
- **Copy as Mermaid** (canvas toolbar › ⋯) turns a diagram back into a Mermaid flowchart to paste into a note.
- UML stencils in the Shape menu (now grouped: Basic, Flowchart, UML structure, UML behaviour): class boxes with compartments (separate them with `---` lines), package, component, node, artifact, port, initial and final states, fork/join bar, lifeline, activation bar and frame.
- A template for each of the 14 UML diagram types under New diagram…, each noting the 4+1 view it serves.
- More connection points along each side (and all along a lifeline), thicker or thinner connections, and **Layout** to arrange cards top to bottom or left to right along their connections.
- AI agents now work on the vault open in Mosaic and follow when you switch vaults, so their files always land where you're looking. **If you connected Claude Code before, run `claude mcp remove mosaic`, then the command in Settings › AI** (it no longer pins a vault). An agent tied to a vault with `--vault` is warned when Mosaic shows another one.

## 0.4.0 — 2026-10-02

- Diagram shapes on canvases: rectangle, rounded, pill, ellipse, diamond, parallelogram, hexagon, cylinder, document, predefined process, cloud, note and actor, from the new **Shape** button. Right-click a card to change its shape, border or colour.
- Connection styles: dashed or dotted lines, UML arrowheads at either end (hollow triangle, open arrow, filled and hollow diamond, circle), labels near each end (like `1..*`) and Reverse direction, from a connection's right-click menu.
- Dragging a card snaps its edges and centre to other cards nearby, with a guide line.
- Hovering a card makes its connections flow in their direction and dims the rest (still, without motion, when macOS "Reduce motion" is on).
- **New diagram…** replaces New canvas: start blank or from a template (flowchart, 4+1 architecture views, C4 system context). Find it in the New menu, the file tree's right-click menu and the command palette.

## 0.3.0 — 2026-10-01

- Search finds the text in Excalidraw drawings without the JSON around it.
- Backlinks from a canvas show the card's text (or "File card"), and every link from a canvas is listed, not just the first.
- A chart's data file (e.g. `code-size.csv`) lists the chart as a backlink.
- Images in Markdown syntax (`![](image.png)`) look next to the note first, like the rest of Mosaic.
- Canvas cards render Mermaid, Graphviz and Vega-Lite blocks and math (`$…$`, `$$…$$`), like notes do. So do note previews in file cards.
- AI agents get a clear error when they write a broken canvas, drawing, chart or JSON file, and nothing is written.

## 0.2.0 — 2026-10-01

- The window can be moved again by dragging the sidebar header, the tab bar or the welcome screen.
- Mosaic now has real version numbers: About shows the version and its commit, and "Check for updates" lists the new versions with what changed in each.
- A running update can be cancelled; the installed app stays as it was.

## 0.1.0 — 2026-10-01

- Vault and file tree: open any folder of Markdown notes (Obsidian-compatible), create, rename, move and delete files, with link-aware renames.
- Markdown live preview with wikilinks, embeds, tags, tasks, math, Mermaid, Graphviz and Vega-Lite.
- Full-text search, backlinks and an outline panel, backed by a local index.
- Split panes, tabs, live refresh when files change on disk, and a layout that's remembered.
- Viewers for HTML, PDF, CSV, JSON, images and code; canvases, Excalidraw drawings, charts and graphs.
- The `mosaic` command and an MCP server so AI agents can read and write the vault.
- UI foundations: resizable sidebars, tree drag and drop and multi-selection, vault switcher, bookmarks, command palette (⌘P).
- Settings (⌘,) with appearance, editor, vault, AI, shortcuts, and in-app updates from the source checkout.
- Dropping files from Finder imports them into the vault; spellcheck in the editor.

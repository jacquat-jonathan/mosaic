// The mock's file, template, vault, bookmark and version commands.

import type { FileContent, TemplateConfig, TemplateRequest } from "../../types";
import type { commands } from "../../bindings";
import { isMediaKind, isTextKind, kindOf } from "../../kinds";
import { linkTextFor, parseWikiLink, resolveLink } from "../../../links";
import { defaultTemplateConfig, inFolder, templateDefault } from "../../../templates";
import { fillTemplate } from "../../../daily";
import { M } from "../state";
import { mockSession, emit } from "../events";
import {
  files,
  dirs,
  storedPath,
  isHiddenMockPath,
  showHiddenOn,
  normShown,
  listShown,
  addParents,
  err,
  norm,
  hash,
  list,
  exists,
  write,
  checkGeneration,
  fileEntries,
  notInMock,
} from "../files";
import { mockInvoke } from "../invoke";
import { track, keepBefore, shownVersion, undoVersion } from "../history";
import { mockDay } from "../days";
import { vaultName } from "../vault";
import { mockTrash } from "../trash";
import { noteWindowTrashed } from "../noteWindows";

/** Like core's `VaultPreferences::patched` and `validate`: the patch applied to what's stored (or
 *  the defaults) must still be valid preferences, or nothing is saved. */
function mockPatchedPreferences(
  stored: Record<string, unknown> | undefined,
  patch: unknown,
  defaults: Record<string, unknown>,
): Record<string, unknown> {
  if (stored && typeof stored.version === "number" && stored.version !== 1)
    throw err("invalid", "A newer Mosaic version wrote these preferences; upgrade before changing them");
  if (!patch || typeof patch !== "object" || Array.isArray(patch))
    throw err("invalid", "Expected a preferences object");
  const next: Record<string, unknown> = { ...defaults, ...stored, ...patch };
  for (const [key, value] of Object.entries(defaults)) {
    const wrong =
      key === "folder_colors"
        ? !value || typeof next[key] !== "object" || Array.isArray(next[key])
        : typeof next[key] !== typeof value;
    if (wrong) throw err("invalid", `invalid type for ${key}`);
  }
  if (next.version !== 1) throw err("invalid", "These vault preferences need a newer Mosaic version");
  const colors = next.folder_colors as Record<string, unknown>;
  for (const key of [
    "agents_folder",
    "daily_folder",
    "daily_template",
    "new_note_folder",
    "attachment_folder",
    "startup_note",
  ])
    for (const path of [next[key] as string])
      if (path && norm(path) !== path) throw err("invalid", `Use a vault-relative path: ${path}`);
  for (const path of Object.keys(colors))
    if (path && norm(path) !== path) throw err("invalid", `Use a vault-relative path: ${path}`);
  if (!next.agents_folder) throw err("invalid", "Agents need a dedicated folder");
  for (const [key, choices] of [
    ["daily_format", ["YYYY-MM-DD", "DD-MM-YYYY", "YYYYMMDD"]],
    ["new_note_location", ["current", "root", "folder"]],
    ["attachment_location", ["next-to-note", "folder"]],
    ["link_style", ["wiki", "markdown"]],
  ] as const)
    if (!(choices as readonly string[]).includes(next[key] as string))
      throw err("invalid", `Unsupported vault preference: ${next[key]}`);
  if (Object.values(colors).some((color) => !["red", "orange", "green", "blue", "purple"].includes(color as string)))
    throw err("invalid", "Choose one of the folder color presets");
  return next;
}

/** The shortest passphrase a new encrypted backup takes (`MIN_PASSPHRASE_CHARS` in the core). */
const MIN_PASSPHRASE_CHARS = 12;
const ENCRYPTED_EXTENSION = ".mosaic-backup.age";
let backupToken = 0;

/** `suggested` in the host's backup.rs: one file name whatever was sent. */
export function suggestedBackupName(name: string, encrypted: boolean): string {
  const bare = name.endsWith(ENCRYPTED_EXTENSION) ? name.slice(0, -ENCRYPTED_EXTENSION.length) : name;
  const stem =
    [...bare]
      .map((c) => (/[/\\:]/.test(c) ? "-" : /\p{Cc}/u.test(c) ? " " : c))
      .slice(0, 120)
      .join("")
      .trim()
      .replace(/^\.+/, "")
      .trim() || "Mosaic backup";
  return encrypted ? stem + ENCRYPTED_EXTENSION : stem;
}

export const filesCommands = {
  // The host's save dialog, answered at once: the mock has no disk, so the bundle "goes" to a fixed
  // folder under the name the host would open the dialog with. Like the host, it keeps the last
  // answer only and hands out a token for it.
  backupChooseDestination: async (name, encrypted) => {
    const path = `/Backups/${suggestedBackupName(name, encrypted)}`;
    backupToken += 1;
    // For the vault that is open as the dialog is shown, like the host's `BackupDestinations`.
    M.backupDestination = {
      token: `backup-destination-${backupToken}`,
      path,
      generation: String(M.mockGeneration),
    };
    return { token: M.backupDestination.token, path };
  },
  // Like `backup::create` and `create_encrypted`, without writing or encrypting anything. It applies
  // the host's and the core's refusals, in their order, and remembers the destination.
  backupCreate: async (token, includePrivateState, passphrase, generation) => {
    const chosen = M.backupDestination?.token === token ? M.backupDestination : null;
    if (chosen) M.backupDestination = null;
    if (!chosen) throw err("invalid", "choose where to save the backup with the save dialog");
    const destination = chosen.path;
    checkGeneration(generation);
    // The right token, spent already, for a place chosen while another vault was open (the dialog
    // was still up as the vault changed): no place for this one.
    if (chosen.generation !== String(M.mockGeneration))
      throw err("invalid", "choose where to save the backup with the save dialog");
    if (passphrase !== null) {
      if ([...passphrase].length < MIN_PASSPHRASE_CHARS)
        throw err("invalid", `The passphrase is too short: use at least ${MIN_PASSPHRASE_CHARS} characters.`);
      const name = destination.slice(destination.lastIndexOf("/") + 1);
      if (!name.endsWith(".age") || name === ".age")
        throw err("invalid", "an encrypted backup is one file: name it with the .mosaic-backup.age extension");
    }
    if (destination === M.mockRoot || destination.startsWith(`${M.mockRoot}/`))
      throw err("invalid", "backup destination must be outside the source vault");
    if (M.backups.has(destination)) throw err("invalid", "backup destination already exists");
    const encrypted = passphrase !== null;
    M.backups.set(destination, { encrypted });
    const pause = "Pause writers for a common recovery point across notes and databases.";
    return {
      path: destination,
      encrypted,
      files: files.size,
      private_state: includePrivateState,
      warnings: [encrypted ? pause : `Unencrypted: protect this bundle like the original notes. ${pause}`],
    };
  },
  createVault: async (parent, name) => {
    const a: Record<string, unknown> = { parent, name };
    M.opened = true;
    return { root: `${String(a.parent)}/${String(a.name)}`, name: String(a.name) };
  },
  recentVaults: async () => {
    return [
      { root: "/mock/vault", name: "Mock vault", exists: true },
      { root: "/mock/Work notes", name: "Work notes", exists: true },
      { root: "/Volumes/USB/Old vault", name: "Old vault", exists: false },
    ];
  },
  forgetVault: async (_path) => {
    return null;
  },
  getBookmarks: async () => {
    return M.bookmarks;
  },
  setBookmarks: async (paths, generation) => {
    checkGeneration(generation);
    const a: Record<string, unknown> = { paths };
    // Like core's update_bookmarks: stored without duplicates, the first of each kept.
    M.bookmarks = [...new Set(a.paths as string[])];
    return null;
  },
  reportOpenNotes: async (active, open, generation) => {
    checkGeneration(generation);
    // Like core's `open_notes::report`: each file once.
    M.openNotes = { active, open: [...new Set(open)] };
    return null;
  },
  toggleBookmarks: async (paths, generation) => {
    checkGeneration(generation);
    // Like core's `toggle_bookmarks`: one update of the stored list, entries kept as
    // `add_bookmark` keeps them, and only what is added must exist.
    const key = (p: string) =>
      p.startsWith("search:")
        ? `search:${p.slice(7).trim()}`
        : p.startsWith("query:")
          ? `query:${p.slice(6).trim()}`
          : storedPath(norm(p));
    const keys = paths.map(key);
    const all = keys.every((k) => M.bookmarks.includes(k));
    if (!all)
      for (const [i, k] of keys.entries()) {
        if (M.bookmarks.includes(k)) continue;
        if (!k || k === "search:" || k === "query:") throw err("invalid_path", `cannot bookmark "${paths[i]}"`);
        if (!k.startsWith("search:") && !k.startsWith("query:") && !exists(k))
          throw err("not_found", `not found: ${k}`);
      }
    M.bookmarks = all
      ? M.bookmarks.filter((b) => !keys.includes(b))
      : [...M.bookmarks, ...keys.filter((k) => !M.bookmarks.includes(k))];
    return [...M.bookmarks];
  },
  copyPath: async (from, to, generation) => {
    checkGeneration(generation);
    const a: Record<string, unknown> = { from, to };
    {
      const from = files.get(norm(a.from));
      // Like core: only files are copied.
      if (!from && dirs.has(norm(a.from))) throw err("invalid", `${norm(a.from)} is a folder`);
      if (!from) throw err("not_found", `not found: ${norm(a.from)}`);
      const to = norm(a.to);
      if (exists(to)) throw err("already_exists", `already exists: ${to}`);
      return write(to, from.content);
    }
  },
  currentVault: async () => {
    return M.opened ? { root: M.mockRoot, name: vaultName(), session: mockSession() } : null;
  },
  lastVault: async () => {
    return null;
  },
  listDir: async (dir, recursive, includeHidden, asTree) => {
    const a: Record<string, unknown> = { dir, recursive, includeHidden };
    // Like core's `list_tree`: the whole listing names a hidden folder without walking into it.
    if (asTree && isHiddenMockPath(normShown(a.dir))) return [];
    if (a.includeHidden && showHiddenOn()) return listShown(normShown(a.dir), Boolean(a.recursive));
    const d = norm(a.dir);
    // Like core: the folder asked for must exist.
    if (d && !dirs.has(d)) throw err("not_found", `not found: ${d}`);
    return list(d, Boolean(a.recursive));
  },
  readHiddenFile: async (path) => {
    if (!showHiddenOn()) throw err("denied", "Turn on Show hidden files and folders in Settings to view hidden files");
    const p = normShown(path);
    if (!isHiddenMockPath(p)) throw err("invalid_path", `${p} is not a hidden path`);
    const content = M.hiddenFiles.get(p);
    if (content === undefined) throw err("not_found", `not found: ${p}`);
    const kind = kindOf(p);
    const out: FileContent = {
      path: p,
      kind: kind === "other" ? "text" : kind,
      size: content.length,
      mtime: 0,
      hash: hash(content),
      content: ["image", "pdf"].includes(kind) || isMediaKind(kind) ? null : content,
    };
    return out;
  },
  readFile: async (path) => {
    const a: Record<string, unknown> = { path };
    {
      const p = norm(a.path);
      const f = files.get(p);
      if (!f) throw err("not_found", `not found: ${p}`);
      if (f.unreadable) throw err("io", "Indexed file became a directory");
      const kind = kindOf(p);
      const text = isTextKind(kind);
      const out: FileContent = {
        path: p,
        kind,
        size: f.content.length,
        mtime: f.mtime,
        hash: hash(f.content),
        content: text ? f.content : null,
      };
      return out;
    }
  },
  createFile: async (path, content, generation) => {
    const a: Record<string, unknown> = { path, content };
    checkGeneration(generation);
    {
      const p = norm(a.path);
      if (exists(p)) throw err("already_exists", `already exists: ${p}`);
      return write(p, String(a.content ?? ""));
    }
  },
  templateConfig: async () => {
    return M.templateConfigs.get(M.mockRoot) ?? defaultTemplateConfig();
  },
  vaultPreferences: async () => {
    {
      const { DEFAULT_VAULT_PREFS } = await import("../../../state/vaultPreferences");
      const stored = M.vaultPreferences.get(M.mockRoot);
      // Like core: stored preferences without legacy_migrated count as migrated.
      return { ...DEFAULT_VAULT_PREFS, ...(stored && { legacy_migrated: true }), ...stored };
    }
  },
  setVaultPreferences: async (patch, generation) => {
    const a: Record<string, unknown> = { patch };
    checkGeneration(generation);
    const { DEFAULT_VAULT_PREFS } = await import("../../../state/vaultPreferences");
    const stored = M.vaultPreferences.get(M.mockRoot);
    mockPatchedPreferences(stored, a.patch, DEFAULT_VAULT_PREFS);
    M.vaultPreferences.set(M.mockRoot, { ...stored, ...(a.patch as object) });
    emit("settings-changed", {});
    return null;
  },
  setTemplateConfig: async (config, generation) => {
    checkGeneration(generation);
    const a: Record<string, unknown> = { config };
    {
      const c = a.config as TemplateConfig;
      // Like core's TemplateConfig::validate, in its order: a path that isn't a vault path at all
      // is "invalid_path", one that isn't written the way it's stored is "invalid".
      if (c.version !== 1)
        throw err("invalid", "Unsupported template settings version; repair in Settings › Templates");
      if (!c.folder || norm(c.folder) !== c.folder) throw err("invalid_path", "Choose a non-root Templates folder");
      const seen = new Set<string>();
      for (const r of c.rules) {
        if (norm(r.folder) !== r.folder || seen.has(r.folder.toLowerCase()))
          throw err("invalid", "Each folder needs one valid template rule");
        seen.add(r.folder.toLowerCase());
        if (
          r.template &&
          (norm(r.template) !== r.template ||
            !inFolder(r.template, c.folder) ||
            !r.template.toLowerCase().endsWith(".md"))
        )
          throw err("invalid", "Defaults must reference Markdown files inside the Templates folder");
      }
      M.templateConfigs.set(M.mockRoot, structuredClone(c));
      emit("settings-changed", {});
      return null;
    }
  },
  listTemplates: async (path) => {
    const a: Record<string, unknown> = { path };
    {
      const c = M.templateConfigs.get(M.mockRoot) ?? defaultTemplateConfig();
      return {
        templates: [...files.keys()]
          .filter((p) => p.endsWith(".md") && inFolder(p, c.folder))
          .sort()
          .map((path) => ({ path, name: path.split("/").pop() ?? path })),
        default: a.path ? templateDefault(c, String(a.path)) : { template: null, rule_folder: null },
      };
    }
  },
  renderTemplate: async (request) => {
    const a: Record<string, unknown> = { request };
    {
      const r = a.request as TemplateRequest,
        c = M.templateConfigs.get(M.mockRoot) ?? defaultTemplateConfig();
      const path = norm(r.path);
      if (!path.toLowerCase().endsWith(".md")) throw err("invalid_path", "A note needs a .md extension");
      if (r.blank && r.template) throw err("invalid", "Choose a template or Blank");
      const resolved = r.blank
        ? { template: null, rule_folder: null }
        : r.template
          ? { template: r.template, rule_folder: null }
          : templateDefault(c, path);
      let source = "",
        sourceHash: string | null = null;
      if (resolved.template) {
        if (!inFolder(resolved.template, c.folder))
          throw err("invalid", "Choose a template inside the Templates folder");
        const f = files.get(resolved.template);
        if (!f) throw err("not_found", `Template missing: ${resolved.template}`);
        source = f.content;
        sourceHash = hash(source);
        if (r.expected_template_hash && sourceHash !== r.expected_template_hash)
          throw err("conflict", "Template changed; refresh the preview");
      }
      const d = new Date(r.timestamp ?? Date.now()),
        title = path.split("/").pop()!.slice(0, -3);
      const context = {
        title,
        date: mockDay(d),
        time: `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`,
        weekday: d.toLocaleDateString("en-US", { weekday: "long" }),
        timestamp: r.timestamp ?? d.toISOString(),
      };
      const content = fillTemplate(
        source.replace(/\{\{\s*title\s*\}\}/g, () => title),
        d,
      );
      return {
        path,
        content,
        template: resolved.template,
        template_hash: sourceHash,
        rule_folder: resolved.rule_folder,
        context,
      };
    }
  },
  createNote: async (request, generation) => {
    checkGeneration(generation);
    const a: Record<string, unknown> = { request };
    {
      const p = (await mockInvoke("render_template", a)) as import("../../types").TemplatePreview;
      if (exists(p.path)) throw err("already_exists", `already exists: ${p.path}`);
      const out = write(p.path, p.content);
      track(p.path, "created", p.content);
      return { ...out, template: p.template, rule_folder: p.rule_folder };
    }
  },
  templateStarters: async () => {
    // Core's templates::STARTERS, as the app's Settings › Templates offers them.
    return [
      [
        "Meeting.md",
        "# {{title}}\n\nDate: {{date}}\n\n## Participants\n\n## Purpose\n\n## Agenda\n\n## Notes\n\n## Decisions\n\n## Actions\n\n- [ ] \n",
      ],
      [
        "Retro.md",
        "# {{title}}\n\nDate: {{date}}\n\n## Context\n\n## What went well\n\n## What to improve\n\n## Themes\n\n## Agreed actions\n\n- [ ] \n",
      ],
      [
        "Project.md",
        "# {{title}}\n\n## Purpose\n\n## Outcomes\n\n## Scope\n\n## Stakeholders\n\n## Milestones\n\n## Decisions\n\n## Risks\n\n## Next actions\n\n- [ ] \n",
      ],
      [
        "Analysis.md",
        "# {{title}}\n\nDate: {{date}}\n\n## Question\n\n## Context\n\n## Evidence\n\n## Assumptions\n\n## Options\n\n## Recommendation\n\n## Open questions\n",
      ],
      [
        "Brainstorm.md",
        "# {{title}}\n\n## Prompt\n\n## Constraints\n\n## Ideas\n\n## Themes\n\n## Promising directions\n\n## Next experiments\n",
      ],
    ];
  },
  writeFile: async (path, content, expectedHash, generation) => {
    const a: Record<string, unknown> = { path, content, expectedHash };
    checkGeneration(generation);
    {
      const p = norm(a.path);
      const cur = files.get(p);
      // Like the core: a hash says which version the edit is based on, so a missing file is gone.
      if (a.expectedHash && !cur) throw err("not_found", `not found: ${p}`);
      if (a.expectedHash && cur && hash(cur.content) !== a.expectedHash) {
        throw { code: "conflict", message: `file changed: ${p}`, current_hash: hash(cur.content) };
      }
      keepBefore(p);
      const out = write(p, String(a.content ?? ""));
      track(p, cur ? "edited" : "created", String(a.content ?? ""));
      return out;
    }
  },
  appendFile: async (path, content, generation) => {
    checkGeneration(generation);
    const p = norm(path);
    const existed = files.has(p);
    const cur = files.get(p)?.content ?? "";
    const next = `${cur && !cur.endsWith("\n") ? `${cur}\n` : cur}${content}`;
    const out = write(p, next);
    track(p, existed ? "edited" : "created", next);
    return out;
  },
  makeDir: async (path, generation) => {
    checkGeneration(generation);
    const a: Record<string, unknown> = { path };
    {
      const p = norm(a.path);
      // Like core: a folder can't take a file's place.
      if (files.has(p)) throw err("already_exists", `already exists: ${p}`);
      dirs.add(p);
      addParents(p);
      return null;
    }
  },
  renamePath: async (from, to, generation) => {
    checkGeneration(generation);
    const a: Record<string, unknown> = { from, to };
    {
      const from = storedPath(norm(a.from));
      const to = norm(a.to);
      if (!exists(from)) throw err("not_found", `not found: ${from}`);
      if (exists(to) && from.toLowerCase() !== to.toLowerCase()) throw err("already_exists", `already exists: ${to}`);
      if (to.startsWith(`${from}/`)) throw err("invalid_path", `cannot move ${from} into itself`);
      const move = (p: string) => (p === from ? to : `${to}${p.slice(from.length)}`);
      const under = (p: string) => p === from || p.startsWith(`${from}/`);
      const c = M.templateConfigs.get(M.mockRoot);
      if (c) {
        if (under(c.folder)) c.folder = move(c.folder);
        for (const r of c.rules) {
          if (under(r.folder)) r.folder = move(r.folder);
          if (r.template && under(r.template)) r.template = move(r.template);
        }
      }
      const preferences = M.vaultPreferences.get(M.mockRoot);
      if (preferences) {
        for (const key of [
          "agents_folder",
          "daily_folder",
          "daily_template",
          "new_note_folder",
          "attachment_folder",
          "startup_note",
        ]) {
          const value = preferences[key];
          if (typeof value === "string" && under(value)) preferences[key] = move(value);
        }
        const colors = preferences.folder_colors as Record<string, string> | undefined;
        if (colors)
          preferences.folder_colors = Object.fromEntries(
            Object.entries(colors).map(([path, color]) => [under(path) ? move(path) : path, color]),
          );
      }
      const before = fileEntries();
      for (const [p, f] of [...files])
        if (under(p)) {
          files.delete(p);
          files.set(move(p), f);
        }
      for (const d of [...dirs])
        if (under(d)) {
          dirs.delete(d);
          dirs.add(move(d));
        }
      addParents(to);
      // Like core, a moved note's version keeps its text, so it can be read and restored.
      track(to, "renamed", files.get(to)?.content ?? null, { from_path: from });
      // Like the core: wiki links that pointed at a moved file follow it (shortest text that resolves),
      // and a link the move would turn to another note of the same name keeps its note.
      const after = fileEntries();
      const back = (p: string) => (p === to ? from : p.startsWith(`${to}/`) ? `${from}${p.slice(to.length)}` : p);
      const updated: string[] = [];
      const failed: { path: string; error: string }[] = [];
      for (const [path, f] of files) {
        if (!path.toLowerCase().endsWith(".md")) continue;
        const text = f.content.replace(/(!?\[\[)([^\]\n]+)(\]\])/g, (whole, open, inner, close) => {
          const target = parseWikiLink(inner).target;
          const old = resolveLink(target, before, back(path));
          const meant = old && under(old) ? move(old) : old;
          if (!meant || resolveLink(target, after, path) === meant) return whole;
          return `${open}${linkTextFor(meant, after, path)}${inner.slice(inner.indexOf(target) + target.length)}${close}`;
        });
        if (text !== f.content) {
          if (f.unreadable) {
            failed.push({ path, error: "io: indexed file became a directory" });
            continue;
          }
          write(path, text);
          track(path, "edited", text);
          updated.push(path);
        }
      }
      return {
        path: to,
        updated_links_in: updated,
        ...(failed.length ? { failed_links_in: failed } : {}),
        review: null,
      };
    }
  },
  deletePath: async (path, generation) => {
    checkGeneration(generation);
    const trashed = mockTrash([path]);
    // As the host's `delete_path`: a note window's deletion of its note is kept for the main window.
    noteWindowTrashed(trashed);
    return trashed;
  },
  deletePaths: async (paths, generation) => {
    checkGeneration(generation);
    return mockTrash(paths);
  },
  fileHistory: async (path) => {
    const a: Record<string, unknown> = { path };
    return M.versions
      .filter((v) => v.path === norm(a.path))
      .reverse()
      .map(shownVersion);
  },
  versionContent: async (id) => {
    const a: Record<string, unknown> = { id };
    const content = M.versions.find((v) => v.id === a.id)?.content;
    // Like core: a version that doesn't exist, or has no text, is "not found".
    if (content === undefined || content === null) throw err("not_found", `version ${a.id}`);
    return content;
  },
  restoreVersion: async (path, id, expectedHash, generation) => {
    checkGeneration(generation);
    const a: Record<string, unknown> = { path, id, expectedHash };
    {
      const p = norm(a.path);
      // Like core's restore: only one of this file's versions (also where it moved from), the same
      // "not found" for another file's or a missing one, and a hash checked when given.
      const version = M.versions.find((v) => v.id === a.id && (v.path === p || v.from_path === p));
      if (!version || version.content === null) throw err("not_found", `version ${a.id} of ${p}`);
      const current = files.get(p);
      if (current && a.expectedHash && hash(current.content) !== a.expectedHash)
        throw { code: "conflict", message: `file changed: ${p}`, current_hash: hash(current.content) };
      keepBefore(p);
      const out = write(p, version.content);
      track(p, "restored", version.content);
      return out;
    }
  },
  undoChange: async (id, generation) => {
    checkGeneration(generation);
    return undoVersion(id);
  },
  absolutePath: async (path) => {
    const a: Record<string, unknown> = { path };
    return `/mock/vault/${norm(a.path)}`;
    // The mock's renames always finish.
  },
  openInDefaultApp: async () => notInMock("open_in_default_app"),
  revealInFinder: async () => notInMock("reveal_in_finder"),
  // Nothing to drag out to outside the app.
  dragOutAttach: async () => null,
  dragOutDetach: async () => true,
  dragOutEnd: async () => {},
  unfinishedRenames: async () => {
    return [];
  },
  fixLinks: async (id, generation) => {
    checkGeneration(generation);
    const a: Record<string, unknown> = { id };
    throw err("invalid", `there is no unfinished move ${a.id}`);
  },
  assetPath: async () => notInMock("asset_path"),
  htmlPreviewDocument: async () => notInMock("html_preview_document"),
} satisfies Partial<typeof commands>;

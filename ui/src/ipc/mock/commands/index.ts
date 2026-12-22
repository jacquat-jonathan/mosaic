// The mock's index, open, tasks and days, search, backlinks, graph, tags, aliases and mentions.

import type { Backlink, SearchHit, SimilarNote, GraphEdge, GraphNode } from "../../types";
import type { commands } from "../../bindings";
import { kindOf } from "../../kinds";
import { markdownUrlFor, parseWikiLink, resolveLink, wikiSafe } from "../../../links";
import { annotatedTask, taskLabel, type WorkflowState, WORKFLOW_STATES } from "../../../views/taskBoardModel";
import { M, DEFAULT_ROOT } from "../state";
import { mockSession, emit } from "../events";
import { files, storedPath, err, norm, hash, write, checkGeneration, fileEntries, notInMock } from "../files";
import { track } from "../history";
import { mockWorkflow, mockCarryOver, mockDailyNote, mockDays } from "../days";
import { frontmatterStrings, mockFrontmatter, mockPropsAndTags, mockQuery } from "../query";
import { vaultName, switchVault } from "../vault";

/** The text layer of the mock vault's PDFs, page by page, which the core extracts while indexing. */
const MOCK_PDF_PAGES: Record<string, string[]> = { "Docs/sample.pdf": ["Mosaic sample PDF\nPage one", "Second page"] };

const byText = (x: string, y: string) => (x < y ? -1 : x > y ? 1 : 0);

export const indexCommands = {
  indexHealth: async (generation) => {
    checkGeneration(generation);
    return { status: "healthy", watching: true, diagnostic: null, unreadable: 0 };
  },
  rebuildIndex: async (generation) => {
    checkGeneration(generation);
    emit("index-health", {
      session: mockSession(),
      root: M.mockRoot,
      health: { status: "healthy", watching: true, diagnostic: null, unreadable: 0 },
    });
    return null;
  },
  openVault: async (path) => {
    const a: Record<string, unknown> = { path };
    M.opened = true;
    M.mockGeneration++;
    // A place chosen in the backup's save dialog was chosen for the vault that was open then.
    M.backupDestination = null;
    switchVault(String(a.path ?? DEFAULT_ROOT));
    return { root: M.mockRoot, name: vaultName(), session: mockSession() };
  },
  queryNotes: async (query) => {
    const a: Record<string, unknown> = { query };
    return mockQuery(String(a.query ?? ""));
  },
  setTask: async (path, line, text, done, generation) => {
    checkGeneration(generation);
    const a: Record<string, unknown> = { path, line, text, done };
    {
      const f = files.get(a.path as string);
      if (!f) throw err("not_found", String(a.path));
      const lines = f.content.split("\n");
      const i = (a.line as number) - 1;
      const m = /^(\s*(?:[-*+]|\d+[.)])\s+\[)(.)(\].*)$/.exec(lines[i] ?? "");
      if (!m || taskLabel(m[3].slice(1).trim()) !== a.text) throw err("conflict", String(a.path));
      lines[i] =
        `${m[1]}${a.done ? "x" : " "}${a.done ? m[3] : m[3].replace(/\s*<!--\s*mosaic:state=done\s*-->/g, "")}`;
      return write(storedPath(path), lines.join("\n"));
    }
  },
  setTaskWorkflow: async (path, line, text, expectedState, next, generation) => {
    checkGeneration(generation);
    const a: Record<string, unknown> = { path, line, text, expectedState, next };
    {
      const f = files.get(a.path as string);
      if (!f) throw err("not_found", String(a.path));
      if (!WORKFLOW_STATES.some((s) => s.id === a.next)) throw err("invalid", "Unknown workflow state");
      const lines = f.content.split("\n");
      const i = Number(a.line) - 1;
      const m = /^(\s*(?:[-*+]|\d+[.)])\s+\[)([ xX])(\]\s*)(.*)$/.exec(lines[i] ?? "");
      const state = m && mockWorkflow(m[4], m[2]);
      if (!m || taskLabel(m[4]) !== a.text || state !== a.expectedState) throw err("conflict", String(a.path));
      lines[i] = `${m[1]}${a.next === "done" ? "x" : " "}${m[3]}${annotatedTask(m[4], a.next as WorkflowState)}`;
      write(String(a.path), lines.join("\n"));
      track(String(a.path), "edited", lines.join("\n"));
      return { path, hash: hash(files.get(path)!.content) };
    }
  },
  dailyNote: async (day) => mockDailyNote(day),
  days: async (from, to, today) => {
    const a: Record<string, unknown> = { from, to, today };
    return mockDays(a.from as string, a.to as string, a.today as string);
  },
  carryOver: async (day, path, newNote, generation) => {
    checkGeneration(generation);
    return mockCarryOver(day, path, newNote);
  },
  unlinkedMentions: async (path) => {
    const a: Record<string, unknown> = { path };
    {
      // Simplified: whole-word, case-insensitive title matches outside [[links]].
      const target = norm(a.path);
      const title = target.split("/").pop()!.replace(/\.md$/, "");
      const word = new RegExp(
        `(^|[^\\p{L}\\p{N}])(${title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")})(?=$|[^\\p{L}\\p{N}])`,
        "iu",
      );
      const out: { source: string; line: number; context: string; text: string }[] = [];
      for (const [p, f] of files) {
        if (p === target || !p.endsWith(".md") || f.content.includes(`[[${title}`)) continue;
        f.content.split("\n").forEach((l, i) => {
          const m = word.exec(l.replace(/\[\[[^\]]*\]\]/g, (x) => " ".repeat(x.length)));
          if (m) out.push({ source: p, line: i + 1, context: l.trim(), text: m[2] });
        });
      }
      return out;
    }
  },
  linkMention: async (source, line, text, target, generation) => {
    checkGeneration(generation);
    const a: Record<string, unknown> = { source, line, text, target };
    {
      const p = norm(a.source);
      const f = files.get(p)!;
      const lines = f.content.split("\n");
      const text = String(a.text);
      const target = norm(a.target);
      const title = target.split("/").pop()!.replace(/\.md$/, "");
      // A wiki link only when the name can sit inside [[…]] and parse back, otherwise a Markdown
      // link to the percent-encoded relative path. This mirrors the editor branch's core
      // `link_mention`, which isn't in this core yet (here the core always writes [[…]]). Known
      // gaps: only the file name is checked, and the core's shortest-unique-path text isn't used.
      const link = !wikiSafe(title)
        ? `[${text}](${markdownUrlFor(target, p)})`
        : text === title
          ? `[[${title}]]`
          : `[[${title}|${text}]]`;
      lines[Number(a.line) - 1] = lines[Number(a.line) - 1].replace(text, link);
      return write(p, lines.join("\n"));
    }
  },
  search: async (query, limit, offset) => {
    const a: Record<string, unknown> = { query, limit };
    // Like the core's `search_page`: `limit` hits (50 when unsaid) after skipping `offset`, at most 10,000.
    const skip = offset ?? 0;
    if (skip > 10_000) throw err("invalid", "offset is limited to 10000: narrow the search instead");
    {
      const terms = String(a.query ?? "")
        .toLowerCase()
        .split(/\s+/)
        .filter(Boolean);
      if (!terms.length) return [];
      const hits: SearchHit[] = [];
      const entries = fileEntries();
      for (const [path, f] of files) {
        // Like the core: a PDF's text layer (pages separated by a form feed), never a binary's bytes.
        const pages = MOCK_PDF_PAGES[path];
        const text = pages ? pages.join("\f") : f.content.startsWith("data:") ? "" : f.content;
        const hay = `${path}\n${text}`.toLowerCase();
        if (!terms.every((t) => hay.includes(t))) continue;
        const i = text.toLowerCase().indexOf(terms[0]);
        const snippet =
          i < 0
            ? ""
            : `…${text.slice(Math.max(0, i - 40), i)}${text.slice(i, i + terms[0].length)}${text.slice(i + terms[0].length, i + 60)}…`;
        let page: number | null = null,
          pdf: string | null = null;
        if (i >= 0 && pages) page = text.slice(0, i).split("\f").length;
        else if (i >= 0 && kindOf(path) === "markdown") {
          // A match inside a quote followed by a link to a PDF page (a highlight): that PDF and page.
          const lines = text.split("\n");
          let at = text.slice(0, i).split("\n").length - 1;
          if (lines[at]?.trimStart().startsWith(">")) {
            while (at < lines.length && lines[at].trimStart().startsWith(">")) at += 1;
            const link = /\[\[([^\]]+)\]\]/.exec(lines[at] ?? "");
            const parsed = link ? parseWikiLink(link[1]) : null;
            const target = parsed && /\.pdf$/i.test(parsed.target) ? resolveLink(parsed.target, entries, path) : null;
            const n = /^page=(\d+)$/.exec(parsed?.heading ?? "");
            if (target && n) {
              pdf = target;
              page = Number(n[1]);
            }
          }
        }
        hits.push({
          path,
          title: path.split("/").pop()!.replace(/\.md$/, ""),
          snippet: snippet.replace(/[\n\f]/g, " "),
          score: 1,
          page,
          pdf,
        });
      }
      return hits.slice(skip, skip + (limit ?? 50));
    }
  },
  similarNotes: async (path, limit) => {
    const a: Record<string, unknown> = { path, limit };
    {
      // Simplified core ranking (crates/mosaic-core/src/index/similar.rs): wiki links either way, shared
      // tags, co-citation, shared targets, the same folder and rare shared words.
      const target = norm(a.path);
      if (!files.has(target)) throw err("not_found", `${target} not found`);
      const entries = fileEntries();
      const notes = [...files.keys()].filter((p) => kindOf(p) === "markdown");
      const outOf = new Map<string, Set<string>>();
      for (const p of notes) {
        const out = new Set<string>();
        for (const m of files.get(p)!.content.matchAll(/!?\[\[([^\]]+)\]\]/g)) {
          const to = resolveLink(parseWikiLink(m[1]).target, entries, p);
          if (to && to !== p) out.add(to);
        }
        outOf.set(p, out);
      }
      const title = (p: string) => p.split("/").pop()!.replace(/\.md$/, "");
      const tagsOf = (p: string) => new Set(mockPropsAndTags(files.get(p)!.content).tags.map((t) => t.toLowerCase()));
      const strip = (t: string) => t.replace(/!?\[\[[^\]]*\]\]|(^|\s)#[\w/-]+/g, " ");
      const wordsOf = (p: string) =>
        new Set(
          strip(files.get(p)!.content)
            .toLowerCase()
            .split(/[^\p{L}\p{N}]+/u)
            .filter((w) => w.length >= 3 && !/^\d+$/.test(w)),
        );
      const df = new Map<string, number>();
      for (const p of notes) for (const w of wordsOf(p)) df.set(w, (df.get(w) ?? 0) + 1);
      const mine = wordsOf(target),
        myTags = tagsOf(target),
        myOut = outOf.get(target) ?? new Set<string>();
      const folder = (p: string) => p.split("/").slice(0, -1).join("/");
      const out: SimilarNote[] = [];
      for (const p of notes) {
        if (p === target) continue;
        let score = 0;
        const reasons: string[] = [];
        const theirOut = outOf.get(p) ?? new Set<string>();
        const linksOut = myOut.has(p),
          linksIn = theirOut.has(target);
        if (linksOut || linksIn) {
          score += 2;
          reasons.push(
            linksOut && linksIn ? "linked both ways" : linksOut ? "linked from this note" : "links to this note",
          );
        }
        const tags = [...tagsOf(p)].filter((t) => myTags.has(t));
        if (tags.length) {
          score += 1.5 * tags.length;
          reasons.push(`tags: ${tags.map((t) => `#${t}`).join(", ")}`);
        }
        const citers = notes.filter(
          (s) => s !== p && s !== target && outOf.get(s)!.has(target) && outOf.get(s)!.has(p),
        );
        if (citers.length) {
          score += citers.length;
          reasons.push(`both linked from ${citers.map(title).join(", ")}`);
        }
        const shared = [...theirOut].filter((t) => myOut.has(t) && t !== p);
        if (shared.length) {
          score += shared.length;
          reasons.push(`both link to ${shared.map(title).join(", ")}`);
        }
        const words = [...wordsOf(p)].filter((w) => mine.has(w) && (df.get(w) ?? 0) <= Math.max(2, notes.length / 2));
        if (words.length) {
          score += Math.min(3, words.length * 0.5);
          reasons.push(`shared words: ${words.slice(0, 5).join(", ")}`);
        }
        if (folder(p) && folder(p) === folder(target)) {
          score += 0.5;
          reasons.push("same folder");
        }
        if (score <= 0) continue;
        const excerpt =
          files
            .get(p)!
            .content.replace(/^---\n[\s\S]*?\n---\n/, "")
            .split("\n")
            // A line of only tags says little; a heading is text.
            .filter((l) => !/^\s*(#[\p{L}\p{N}][^\s]*\s*)+$/u.test(l))
            .map((l) => l.trim().replace(/^[#>*+-]+\s*/, ""))
            .find((l) => l && l !== title(p) && l !== "---") ?? "";
        out.push({
          path: p,
          title: title(p),
          score,
          excerpt: excerpt.slice(0, 160),
          linked: linksIn || linksOut,
          reasons,
        });
      }
      out.sort((x, y) => (y.score ?? 0) - (x.score ?? 0) || x.path.localeCompare(y.path));
      return out.slice(0, Math.min(100, Math.max(1, Number(a.limit ?? 10))));
    }
  },
  backlinks: async (path) => {
    const a: Record<string, unknown> = { path };
    {
      const target = norm(a.path).split("/").pop()!.replace(/\.md$/, "").toLowerCase();
      const out: Backlink[] = [];
      for (const [path, f] of files) {
        f.content.split("\n").forEach((l, i) => {
          for (const m of l.matchAll(/(!?)\[\[([^\]|#^]+)/g)) {
            if (m[2].split("/").pop()!.toLowerCase() === target)
              out.push({ source: path, line: i + 1, context: l.trim(), embed: m[1] === "!" });
          }
        });
      }
      return out;
    }
  },
  linkGraph: async () => {
    // Wiki links only, like the mock's backlinks; the core also follows Markdown links and canvas cards.
    const isNote = (p: string) => ["markdown", "canvas", "excalidraw"].includes(kindOf(p));
    const entries = fileEntries();
    const paths = [...files.keys()].filter(isNote).sort();
    const notes = new Set(paths);
    const nodes: GraphNode[] = paths.map((path) => ({
      id: path,
      path,
      title: path
        .split("/")
        .pop()!
        .replace(/\.(md|canvas|excalidraw)$/, ""),
      missing: false,
      // Each tag once whatever its case, as first written, like the core.
      tags: kindOf(path) === "markdown" ? mockPropsAndTags(files.get(path)!.content).tags : [],
    }));
    const edges = new Map<string, GraphEdge>();
    const missing = new Map<string, string>();
    for (const source of paths)
      for (const m of files.get(source)!.content.matchAll(/!?\[\[([^\]]+)\]\]/g)) {
        const written = parseWikiLink(m[1]).target;
        if (!written) continue;
        const to = resolveLink(written, entries, source);
        let target: string;
        if (to) {
          if (!notes.has(to) || to === source) continue;
          target = to;
        } else {
          if (!["markdown", "other"].includes(kindOf(written))) continue;
          const key = written.toLowerCase().replace(/\.md$/, "");
          target = `missing:${key}`;
          if (!missing.has(target)) missing.set(target, written.split("/").pop()!.replace(/\.md$/i, ""));
        }
        edges.set(`${source}\n${target}`, { source, target });
      }
    for (const [id, title] of [...missing].sort()) nodes.push({ id, path: null, title, missing: true, tags: [] });
    return {
      nodes,
      // Like core: by source, then target, compared byte for byte (so `Notes/…` before `missing:…`).
      edges: [...edges.values()].sort((a, b) => byText(a.source, b.source) || byText(a.target, b.target)),
    };
  },
  tags: async () => {
    // Like core: a tag counts each note that carries it or a tag nested under it once (`area` counts
    // `#area/work`), front-matter tags included, as `tag:` search finds them. Only tags a note carries
    // are listed, spelled as most notes spell them (a tie goes to byte order). Most notes first, then
    // by name compared byte for byte. (Core also counts canvas text cards' tags.)
    const spellings = new Map<string, Map<string, number>>();
    const notes = new Map<string, Set<string>>();
    for (const [path, f] of files) {
      if (kindOf(path) !== "markdown") continue;
      for (const tag of mockPropsAndTags(f.content).tags) {
        const key = tag.toLowerCase();
        const spelled = spellings.get(key) ?? spellings.set(key, new Map()).get(key)!;
        spelled.set(tag, (spelled.get(tag) ?? 0) + 1);
        for (let i = key.indexOf("/"); ; i = key.indexOf("/", i + 1)) {
          const counted = i < 0 ? key : key.slice(0, i);
          (notes.get(counted) ?? notes.set(counted, new Set()).get(counted)!).add(path);
          if (i < 0) break;
        }
      }
    }
    return [...spellings]
      .map(([key, spelled]) => ({
        tag: [...spelled].sort((a, b) => b[1] - a[1] || byText(a[0], b[0]))[0][0],
        count: notes.get(key)!.size,
      }))
      .sort((a, b) => b.count - a.count || byText(a.tag, b.tag));
  },
  aliases: async () => {
    // Like core: each note's front-matter `aliases` and `alias` (a list or one comma-separated
    // string, `#` kept) with the note they name, by path, each note's aliases in order.
    const out: [string, string][] = [];
    for (const path of [...files.keys()].filter((p) => kindOf(p) === "markdown").sort(byText)) {
      const { props } = mockFrontmatter(files.get(path)!.content);
      for (const [key, value] of Object.entries(props))
        if (key === "aliases" || key === "alias")
          for (const alias of frontmatterStrings(value, false)) out.push([alias, path]);
    }
    return out;
  },
  outline: async () => notInMock("outline"),
} satisfies Partial<typeof commands>;

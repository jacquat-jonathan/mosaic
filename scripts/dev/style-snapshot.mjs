#!/usr/bin/env node
// Proves that a stylesheet change leaves every computed style the same: it opens two UI builds side by
// side in headless Chromium, walks both through the same app states, and compares the computed style
// of every element (and its ::before and ::after) in every built-in palette, light and dark, plus the
// system scheme both ways. Not run in CI: it needs a "before" build to compare with.
//
// Usage (from the repository root):
//   node scripts/dev/style-snapshot.mjs build <out-dir>
//       Builds the UI of the checked-out commit with the in-memory mock vault (a production build has
//       no mock): `vite build` in development mode with unminified scripts. Its CSS chunks are the
//       production build's byte for byte (check with `cmp` against `pnpm --dir ui build`'s dist).
//   node scripts/dev/style-snapshot.mjs compare <before-dir> <after-dir> [--states a,b] [--variants n]
//       Serves both builds, compares them, prints every difference (state, theme, element path,
//       property, before and after) and exits 1 if there is any. Run it with the same directory twice
//       first: a build must match itself before a comparison between builds can be trusted.
// Set PW_CHROMIUM to a Chromium executable if Playwright's own browser is not installed.
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { extname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const root = resolve(import.meta.dirname, '../..');
const ui = join(root, 'ui');
/** Elements per page beyond which the walk stops (the editor and tree are virtualised; pages stay well under). */
const MAX_ELEMENTS = 6000;
/** Fixed time for every page: the calendar, relative dates and "today" render the same in both builds. */
const NOW = '2026-11-04T12:00:00Z';

/** Palette ids in Settings order, read from the source so a new palette is covered without editing this file. */
export function paletteIds(source = readFileSync(join(ui, 'src/colorThemes.ts'), 'utf8')) {
  const list = source.slice(source.indexOf('export const COLOR_THEMES'), source.indexOf('export const COLOR_THEMES') + 40_000);
  return [...list.matchAll(/^ {4}id: "([a-z-]+)",$/gm)].map((m) => m[1]);
}

/** Every palette in light and dark (forced through Settings), and the system scheme both ways for two of them. */
export function variants(ids = paletteIds()) {
  return [
    ...ids.flatMap((id) => ['light', 'dark'].map((theme) => ({ colorTheme: id, theme, scheme: theme }))),
    ...['classic', 'high-contrast'].flatMap((id) => ['light', 'dark'].map((scheme) => ({ colorTheme: id, theme: 'system', scheme }))),
  ];
}

const TYPES = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.pdf': 'application/pdf',
};

/** A static server for a built `dist` (unknown paths get index.html, like the app's own routing). */
export function serve(dir) {
  const server = createServer((req, res) => {
    const path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    let file = join(dir, path);
    if (!file.startsWith(dir) || !existsSync(file) || statSync(file).isDirectory()) file = join(dir, 'index.html');
    res.setHeader('Content-Type', TYPES[extname(file)] ?? 'application/octet-stream');
    createReadStream(file).pipe(res);
  });
  return new Promise((done) => server.listen(0, '127.0.0.1', () => done({ server, url: `http://127.0.0.1:${server.address().port}` })));
}

/** Runs in the page: a hash per element path, or the full styles of the listed paths. */
function walk({ max, detail }) {
  const props = [];
  const sample = getComputedStyle(document.documentElement);
  for (let k = 0; k < sample.length; k++) if (!sample[k].startsWith('--')) props.push(sample[k]);
  props.sort();
  const text = (style) => props.map((p) => `${p}:${style.getPropertyValue(p)}`).join(';');
  const hash = (s) => {
    let h = 2166136261;
    for (let k = 0; k < s.length; k++) h = Math.imul(h ^ s.charCodeAt(k), 16777619);
    return (h >>> 0).toString(36);
  };
  const out = {};
  const paths = new Map();
  const all = [document.documentElement, ...document.documentElement.querySelectorAll('*')].slice(0, max);
  for (const el of all) {
    const parent = el.parentElement;
    const path = parent ? `${paths.get(parent)}>${el.localName}:${[...parent.children].indexOf(el) + 1}` : el.localName;
    paths.set(el, path);
    if (detail && !detail.includes(path)) continue;
    // Mermaid's own SVG: inline styles and sizes it measures while rendering, redrawn on each theme
    // change at a size that varies from run to run. App CSS does not reach inside it.
    if (el.closest('svg[aria-roledescription]')) continue;
    const parts = { self: text(getComputedStyle(el)) };
    for (const pseudo of ['::before', '::after']) {
      const style = getComputedStyle(el, pseudo);
      if (style.content !== 'none' && style.content !== 'normal') parts[pseudo] = text(style);
    }
    out[path] = detail ? parts : hash(Object.values(parts).join('|'));
  }
  return { count: all.length, out };
}

/** Lets theme listeners and transitions settle so both pages are compared at rest. */
async function settle(page) {
  await page.evaluate(async () => {
    await document.fonts.ready;
    for (let k = 0; k < 3; k++) await new Promise((r) => requestAnimationFrame(r));
    await new Promise((r) => setTimeout(r, 150));
    // Finite animations and transitions jump to their end; endless ones (the caret's blink) to their start.
    for (const a of document.getAnimations()) {
      if (a.effect?.getComputedTiming().iterations === Number.POSITIVE_INFINITY) {
        a.pause();
        a.currentTime = 0;
      } else a.finish();
    }
  });
}

/** Walks the page until two walks in a row agree: some views (canvas) redraw a moment after a theme change. */
async function steady(page) {
  let last = await page.evaluate(walk, { max: MAX_ELEMENTS, detail: null });
  for (let k = 0; k < 20; k++) {
    await page.waitForTimeout(250);
    const next = await page.evaluate(walk, { max: MAX_ELEMENTS, detail: null });
    if (JSON.stringify(next) === JSON.stringify(last)) return next;
    last = next;
  }
  throw new Error('the page kept changing for 5 seconds after a theme change');
}

async function setVariant(page, v) {
  await page.emulateMedia({ colorScheme: v.scheme, reducedMotion: 'reduce' });
  await page.evaluate((v) => {
    const saved = JSON.parse(localStorage.getItem('mosaic:settings') ?? '{}');
    localStorage.setItem('mosaic:settings', JSON.stringify({ ...saved, colorTheme: v.colorTheme, theme: v.theme }));
    window.dispatchEvent(new Event('focus'));
  }, v);
  await settle(page);
}

const NOTE = `---
title: Styles
tags: [style]
---
# Heading one
## Heading two
Text with **bold**, *italic*, \`code\`, ==marked==, a [[Ideas]] link, a [web link](https://example.com), #tag and a footnote.[^1]

> [!info] Info
> Body
> [!note] Note
> [!success] Success
> [!warning] Warning
> [!error] Error
> [!decision] Decision

> [!note] Note callout
> Body

> [!success] Done

> [!warning] Careful

> [!error] Broken

> [!decision] Chosen

> A quote

- [ ] open task
- [x] done task
1. one
2. two

| a | b |
|---|---|
| 1 | 2 |

\`\`\`js
const answer = { value: 42, name: "x" }; function f(a) { return a + 1; } // note
\`\`\`
\`\`\`python
def f(x: int) -> str:
    return "v" + str(x)  # note
\`\`\`
\`\`\`css
.a { color: red; margin: 0 }
\`\`\`
\`\`\`rust
fn main() { let s: String = String::from("x"); println!("{}", 1); }
\`\`\`
\`\`\`html
<div class="x" id="y">text</div>
\`\`\`
\`\`\`json
{ "key": [1, true, null] }
\`\`\`

$E = mc^2$

---

[^1]: The footnote.
`;

/** Stand-ins for rules the mock's screens don't draw: dead-looking rules, and hover-only ones. */
const PROBES = [
  '<div class="diff-add">added</div><div class="diff-del">removed</div>',
  '<span class="warn-text">warn</span><span class="ok-text">ok</span>',
  '<div class="calendar-day today"><span class="calendar-date">4</span></div>',
  '<button type="button" class="primary danger">Delete</button><button type="button" class="primary">Go</button>',
  '<div class="palette-tile">tile</div><button type="button" class="table-insert">+</button>',
  '<div class="canvas-ai-note">AI</div><div class="canvas-card selected">card</div><div class="canvas-group">group</div>',
  '<div class="canvas-shape selected css-shape">shape</div>',
  ...['blocked', 'in-progress', 'in-qa', 'done'].map((s) => `<span class="task-card-status" data-status="${s}">${s}</span>`),
  '<div class="canvas-find-bar">find</div><div class="canvas-stray-tasks">stray</div><div class="canvas-pdf"><canvas></canvas></div>',
  '<div class="canvas-color-swatch"></div><mark>marked</mark>',
  '<div class="toggle"><span></span></div><div class="segmented"><button type="button" class="active">a</button><button type="button" class="on">b</button></div>',
  // Syntax classes outside a code line (headings, links) and a code block rendered outside the editor.
  '<div class="cm-h cm-h2"><span class="tok-heading tok-meta">##</span> <span class="tok-keyword">kw</span></div>',
  '<span class="cm-link"><span class="tok-url">u</span><span class="tok-link">l</span><span class="tok-string">s</span></span><span class="tok-url">bare</span>',
  '<div class="md-render"><pre><code class="language-js"><span class="tok-keyword">const</span> <span class="tok-number">1</span> <span class="tok-comment">// c</span></code></pre><p><code>inline</code></p></div>',
  // Elements the app hides with the hidden attribute: the table cell chevron, a PDF card's canvas.
  '<button type="button" class="table-cell-menu" hidden></button><div class="canvas-pdf"><canvas hidden></canvas></div>',
].join('');

const tab = (page, name) => page.getByRole('tab', { name, exact: true });

/** The states, in order; each starts where the previous one left the page. */
export const STATES = [
  ['welcome', async (page) => {
    await page.getByRole('button', { name: 'Open folder…', exact: true }).waitFor();
  }],
  ['editor-live', async (page) => {
    await page.waitForFunction(() => '__mosaic' in window);
    await page.evaluate(async (note) => {
      const mock = window.__mosaic;
      await mock.useVault.getState().openVault('/mock/vault');
      await mock.mockInvoke('write_file', { path: 'Styles.md', content: note, expectedHash: null, root: null });
    }, NOTE);
    await page.getByRole('treeitem', { name: /^Welcome/ }).waitFor();
    // Folder colours, chosen from the tree's context menu as a person would.
    for (const [folder, color] of [['Projects', 'Purple'], ['Docs', 'Red'], ['Agents', 'Orange'], ['Charts', 'Green']]) {
      await page.locator(`.tree-row[data-path="${folder}"]`).click({ button: 'right' });
      await page.getByRole('menu').first().getByRole('menuitem', { name: /^Color/ }).hover();
      await page.getByRole('menuitemcheckbox', { name: color, exact: true }).click();
      await page.locator(`.tree-row[data-path="${folder}"][data-folder-color]`).waitFor();
    }
    await page.evaluate(() => window.__mosaic.useWorkspace.getState().open('Styles.md', { newTab: true }));
    await page.locator('.cm-editor .cm-content').filter({ hasText: 'Heading one' }).waitFor();
    await page.locator('.cm-editor .tok-keyword').first().waitFor();
    // `==marked==` draws .cm-highlight, whose colours high contrast overrides with tokens.
    await page.locator('.cm-editor .cm-highlight').first().waitFor();
  }],
  ['editor-selection', async (page) => {
    // Live preview shows a line's Markdown where the caret is; a selected word marks its other matches.
    await page.locator('.cm-content').getByText('Heading two').dblclick();
    await page.locator('.cm-selectionBackground').first().waitFor();
  }],
  ['search', async (page) => {
    await tab(page, 'Find').click();
    const panel = page.getByRole('group', { name: 'Note search', exact: true });
    await panel.getByRole('textbox', { name: 'Search notes', exact: true }).fill('Welcome');
    await panel.getByRole('listitem').first().waitFor();
  }],
  ['html', async (page) => {
    await page.evaluate(() => window.__mosaic.useWorkspace.getState().open('Docs/page.html', { newTab: true }));
    await page.locator('.html-frame, .html-frame-scroll').first().waitFor();
  }],
  ['pdf', async (page) => {
    await page.evaluate(() => window.__mosaic.useWorkspace.getState().open('Docs/sample.pdf', { newTab: true }));
    await page.locator('.pdf-page canvas').first().waitFor();
  }],
  ['canvas', async (page) => {
    await page.evaluate(() => window.__mosaic.useWorkspace.getState().open('Board.canvas', { newTab: true }));
    const card = page.locator('.canvas-card').first();
    await card.waitFor();
    await card.click();
  }],
  ['diagram', async (page) => {
    await page.evaluate(() => window.__mosaic.useWorkspace.getState().open('Diagram.canvas', { newTab: true }));
    const shape = page.locator('.canvas-shape, .canvas-card').first();
    await shape.waitFor();
    await shape.click();
  }],
  ['board', async (page) => {
    await page.evaluate(() => window.__mosaic.useWorkspace.getState().open('mosaic:board', { newTab: true }));
    await page.locator('.planner-board, .board-design').first().waitFor();
  }],
  ['column-limit', async (page) => {
    const board = page.getByRole('main', { name: 'Task board', exact: true });
    await page.evaluate(() =>
      window.__mosaic.mockInvoke('planner_create_task', {
        input: { epic_id: null, parent_id: null, title: 'Snapshot task', description: '', status: 'in-progress', due_date: null, estimate_minutes: 30 },
      }),
    );
    await board.getByRole('article', { name: 'Snapshot task', exact: true }).waitFor();
    await board.getByRole('button', { name: /^More for .*: In progress$/ }).first().click();
    await page.getByRole('menuitem', { name: 'Set limit…' }).click();
    await page.getByRole('dialog', { name: 'Limit for In progress' }).waitFor();
  }],
  ['schedule-task', async (page) => {
    await page.keyboard.press('Escape');
    await page.getByRole('dialog').waitFor({ state: 'detached' });
    await page.getByRole('main', { name: 'Task board', exact: true }).getByRole('article', { name: 'Snapshot task', exact: true }).focus();
    await page.keyboard.press('s');
    await page.getByRole('dialog', { name: 'Schedule “Snapshot task”', exact: true }).waitFor();
  }],
  ['week', async (page) => {
    await page.keyboard.press('Escape');
    await page.getByRole('dialog').waitFor({ state: 'detached' });
    await page.evaluate(async () => {
      const start = new Date();
      start.setHours(9, 0, 0, 0);
      const end = new Date(start);
      end.setHours(10);
      await window.__mosaic.mockInvoke('planner_create_event', {
        input: {
          title: 'Snapshot event',
          description: '',
          location: '',
          meeting_url: null,
          participants: [],
          epic_id: null,
          color: '#6477d4',
          all_day: false,
          start_value: start.toISOString(),
          end_value: end.toISOString(),
          timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          recurrence_rule: null,
        },
      });
      await window.__mosaic.useWorkspace.getState().open('mosaic:week', { newTab: true });
    });
    await page.getByRole('main', { name: 'Calendar', exact: true }).locator('.planner-time-day').first().waitFor();
  }],
  ['week-compact-tray', async (page) => {
    await page.setViewportSize({ width: 760, height: 900 });
    const tray = page.locator('.unscheduled-tray.compact');
    await tray.waitFor();
    const toggle = tray.getByRole('button').first();
    await toggle.click();
  }],
  ['month', async (page) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.getByRole('main', { name: 'Calendar', exact: true }).getByRole('radio', { name: 'Month', exact: true }).click();
    await page.locator('.planner-month').waitFor();
  }],
  ['settings-appearance', async (page) => {
    await page.evaluate(() => window.__mosaic.useWorkspace.getState().open('mosaic:settings', { newTab: true }));
    await page.getByRole('group', { name: 'Appearance preferences', exact: true }).waitFor();
  }],
  ['history', async (page) => {
    await tab(page, 'AI').click();
    await page.getByRole('radio', { name: 'Automations', exact: true }).click();
    await page.getByRole('button', { name: /Activity & review/ }).click();
    const row = page
      .getByRole('region', { name: 'Applied changes', exact: true })
      .getByRole('listitem')
      .filter({ has: page.getByRole('button', { name: 'Ideas', exact: true }) });
    await row.getByRole('button', { name: 'File history', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'History of Ideas', exact: true });
    await dialog.getByRole('option').nth(1).click();
    await dialog.locator('.mds-diff').first().waitFor();
  }],
  ['print', async (page) => {
    await page.keyboard.press('Escape');
    await page.getByRole('dialog', { name: 'History of Ideas', exact: true }).waitFor({ state: 'detached' });
    await tab(page, 'Files').click();
    await page.locator('.tree-row[data-path="Styles.md"]').click({ button: 'right' });
    await page.getByRole('menuitem', { name: /^Export/ }).hover();
    await page.getByRole('menuitem', { name: 'As PDF (print)…', exact: true }).click();
    await page.locator('.print-root .print-page').waitFor();
  }],
  // Rules no reachable screen of the mock draws (or only on hover), shown on stand-in elements.
  ['probes', async (page) => {
    await page.locator('.print-root [data-act="close"]').click();
    await page.evaluate((html) => {
      const box = document.createElement('div');
      box.className = 'snapshot-probes';
      box.innerHTML = html;
      document.body.append(box);
    }, PROBES);
  }],
  ['probe-hover-palette', async (page) => {
    await page.locator('.snapshot-probes .palette-tile').hover();
  }],
  ['probe-hover-table-insert', async (page) => {
    await page.locator('.snapshot-probes .table-insert').hover();
  }],
];

async function open(browser, url) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    deviceScaleFactor: 1,
    locale: 'en-US',
    timezoneId: 'UTC',
    reducedMotion: 'reduce',
  });
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  await page.clock.setFixedTime(new Date(NOW));
  await page.addInitScript(() => {
    if (!localStorage.getItem('mosaic:settings'))
      localStorage.setItem('mosaic:settings', JSON.stringify({ autoCheckUpdates: false, confirmTrash: false }));
  });
  await page.goto(url);
  return page;
}

async function compare(beforeDir, afterDir, { states, limit }) {
  const require = createRequire(join(ui, 'package.json'));
  const { chromium } = require('@playwright/test');
  const browser = await chromium.launch({ executablePath: process.env.PW_CHROMIUM || undefined });
  const servers = await Promise.all([serve(resolve(beforeDir)), serve(resolve(afterDir))]);
  const pages = await Promise.all(servers.map((s) => open(browser, s.url)));
  const all = variants().slice(0, limit);
  const differences = [];
  let snapshots = 0;
  let elements = 0;
  try {
    for (const [name, setup] of STATES) {
      try {
        await Promise.all(pages.map((page) => setup(page)));
      } catch (error) {
        throw new Error(`state ${name} could not be reached: ${error.message}`);
      }
      if (states && !states.includes(name)) continue;
      for (const v of all) {
        await Promise.all(pages.map((page) => setVariant(page, v)));
        const [a, b] = await Promise.all(pages.map((page) => steady(page)));
        snapshots++;
        elements += a.count;
        const label = `${name} ${v.colorTheme} ${v.theme}${v.theme === 'system' ? `/${v.scheme}` : ''}`;
        const paths = new Set([...Object.keys(a.out), ...Object.keys(b.out)]);
        const changed = [...paths].filter((p) => a.out[p] !== b.out[p]);
        if (a.count >= MAX_ELEMENTS) console.log(`${label}: reached the ${MAX_ELEMENTS}-element cap`);
        if (!changed.length) continue;
        const [da, db] = await Promise.all(pages.map((page) => page.evaluate(walk, { max: MAX_ELEMENTS, detail: changed.slice(0, 50) })));
        for (const path of changed.slice(0, 50)) {
          if (!da.out[path] || !db.out[path]) {
            differences.push(`${label} ${path}: element only in the ${da.out[path] ? 'before' : 'after'} build`);
            continue;
          }
          for (const part of new Set([...Object.keys(da.out[path]), ...Object.keys(db.out[path])])) {
            const x = new Map((da.out[path][part] ?? '').split(';').map((d) => [d.slice(0, d.indexOf(':')), d.slice(d.indexOf(':') + 1)]));
            const y = new Map((db.out[path][part] ?? '').split(';').map((d) => [d.slice(0, d.indexOf(':')), d.slice(d.indexOf(':') + 1)]));
            for (const p of new Set([...x.keys(), ...y.keys()]))
              if (x.get(p) !== y.get(p)) differences.push(`${label} ${path}${part === 'self' ? '' : part} ${p}: ${x.get(p)} → ${y.get(p)}`);
          }
        }
        if (changed.length > 50) differences.push(`${label}: ${changed.length - 50} more elements differ`);
      }
      console.log(`${name}: done (${differences.length} differences so far)`);
    }
  } finally {
    await browser.close();
    for (const s of servers) s.server.close();
  }
  for (const d of differences) console.log(d);
  console.log(
    `style-snapshot: ${snapshots} snapshots (${all.length} themes per state), ${elements} elements compared, ${differences.length} difference(s)`,
  );
  return differences.length ? 1 : 0;
}

async function main(argv) {
  if (argv[0] === 'build' && argv[1]) {
    // Development mode keeps the mock; unminified scripts let the mock read each binding's command
    // name (minified ones quote it with backticks). CSS is minified as in the production build.
    process.env.NODE_ENV = 'development';
    const vite = await import(pathToFileURL(createRequire(join(ui, 'package.json')).resolve('vite')).href);
    await vite.build({
      root: ui,
      configFile: join(ui, 'vite.config.ts'),
      mode: 'development',
      logLevel: 'warn',
      build: { outDir: resolve(argv[1]), emptyOutDir: true, minify: false, cssMinify: true },
    });
    return 0;
  }
  if (argv[0] === 'compare' && argv[1] && argv[2]) {
    const option = (name) => {
      const at = argv.indexOf(name);
      return at < 0 ? undefined : argv[at + 1];
    };
    return compare(argv[1], argv[2], {
      states: option('--states')?.split(','),
      limit: option('--variants') ? Number(option('--variants')) : undefined,
    });
  }
  console.error('Usage: style-snapshot.mjs build <out-dir> | compare <before-dir> <after-dir> [--states a,b] [--variants n]');
  return 2;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2));

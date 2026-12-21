// Guards for the UI's stylesheets. `ui/src/styles.css` is a barrel of `@import` lines, inlined by Vite
// in order, so its order is the cascade order of the global rules. A rule placed in the barrel would
// silently drop every import after it, and a file imported both from the barrel and from a module would
// be bundled twice and move in the cascade.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import test from 'node:test';
import { declarations, parseRules } from '../dev/css-rules.mjs';

const ui = resolve(import.meta.dirname, '../../ui');
const src = join(ui, 'src');
const rel = (file) => relative(ui, file).split('\\').join('/');

function files(dir, keep) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : files(path, keep);
    return keep(entry.name) ? [path] : [];
  });
}

/** Strips CSS comments, keeping line breaks so positions stay readable. */
const uncomment = (css) => css.replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, ' '));

const barrelPath = join(src, 'styles.css');
const barrelImports = () =>
  [...uncomment(readFileSync(barrelPath, 'utf8')).matchAll(/@import\s+"([^"]+)";/g)].map((m) => resolve(src, m[1]));

test('styles.css holds only @import lines and comments', () => {
  const lines = uncomment(readFileSync(barrelPath, 'utf8')).split('\n');
  const other = lines.map((line, k) => [k + 1, line.trim()]).filter(([, line]) => line && !/^@import\s+"\.\/[^"]+\.css";$/.test(line));
  assert.deepEqual(other, [], 'ui/src/styles.css may hold only @import "./….css"; lines and comments: put rules in the imported files');
});

/** The barrel's imports in cascade order. Reordering two of them changes which rule wins a tie. */
const BARREL_ORDER = [
  'styles/theme.css',
  'styles/base.css',
  'views/shell.css',
  'views/fileTreeRows.css',
  'views/panes.css',
  'viewers/fileView.css',
  'editor/codemirror.css',
  'editor/livePreview.css',
  'editor/callouts.css',
  'editor/aiNotes.css',
  'editor/blocks.css',
  'editor/tableWidget.css',
  'editor/syntax.css',
  'views/panels.css',
  'viewers/viewers.css',
  'viewers/rendered.css',
  'viewers/canvas/canvas.css',
  'markdownRender.css',
  'views/settingsBase.css',
  'diagrams/shapes.css',
  'diagrams/diagramViews.css',
  'export/print.css',
  'viewers/canvas/shapePalette.css',
  'editor/queryBlock.css',
  'views/planner/calendarBase.css',
  'views/workspaceLayout.css',
  'views/planner/board.css',
  'views/planner/plannerCards.css',
  'views/planner/calendarGrid.css',
  'views/planner/unscheduledTray.css',
  'views/planner/plannerDialogs.css',
  'views/fileTreeColors.css',
  'views/settingsReset.css',
  'editor/tableHandles.css',
  'styles/highContrast.css',
  'styles/crash.css',
  'viewers/canvas/aiNote.css',
];

test('styles.css imports its files in the recorded cascade order', () => {
  assert.deepEqual(
    barrelImports().map((file) => relative(src, file).split('\\').join('/')),
    BARREL_ORDER,
    'the barrel order is the cascade order: a reorder changes which rule wins; update BARREL_ORDER only with a proof that nothing visible changed (scripts/dev/css-rules.mjs, style-snapshot.mjs)',
  );
});

test('styles.css imports each file once, and each exists', () => {
  const imports = barrelImports();
  const seen = new Set();
  for (const file of imports) {
    assert.ok(!seen.has(file), `ui/src/styles.css imports ${rel(file)} twice`);
    seen.add(file);
    assert.ok(existsSync(file), `ui/src/styles.css imports ${rel(file)}, which does not exist`);
  }
  assert.ok(imports.length > 0);
});

test('files in the barrel hold no @import and no relative url()', () => {
  for (const file of barrelImports()) {
    const css = uncomment(readFileSync(file, 'utf8'));
    assert.ok(!/@import\b/.test(css), `${rel(file)} is imported by styles.css and must not @import (it would load out of order)`);
    const urls = [...css.matchAll(/url\(\s*(['"]?)([^'")]+)\1\s*\)/g)].map((m) => m[2]).filter((u) => !/^(data:|https?:|#|\/)/.test(u));
    assert.deepEqual(urls, [], `${rel(file)} is inlined into styles.css, where a relative url() would point elsewhere`);
  }
});

/**
 * Every place a stylesheet can be loaded from: static imports (with or without a `?suffix`), dynamic
 * `import()`, CSS `@import` and `<link href>`, in the UI's sources, its E2E tests, its HTML pages and
 * its Vite configs. Returns `Map<css file, importing files>`.
 */
function stylesheetImporters() {
  const importers = new Map();
  const scanned = [
    ...files(src, (n) => /\.(tsx?|css)$/.test(n)),
    ...files(join(ui, 'e2e'), (n) => /\.tsx?$/.test(n)),
    ...readdirSync(ui).filter((n) => /\.(ts|html)$/.test(n)).map((n) => join(ui, n)),
  ];
  const patterns = [
    /\bimport\s+(?:[\w*{}\s,]+\s+from\s+)?["']([^"']+\.css)(?:\?[\w&=]*)?["']/g,
    /\bimport\(\s*["']([^"']+\.css)(?:\?[\w&=]*)?["']\s*\)/g,
    /@import\s+(?:url\()?["']([^"']+\.css)["']/g,
    /<link[^>]+href=["']([^"']+\.css)["']/g,
  ];
  for (const file of scanned) {
    const text = readFileSync(file, 'utf8');
    for (const pattern of patterns)
      for (const m of text.matchAll(pattern)) {
        const target = m[1].startsWith('/') ? join(ui, m[1]) : resolve(dirname(file), m[1]);
        if (!importers.has(target)) importers.set(target, []);
        importers.get(target).push(file);
      }
  }
  return importers;
}

test('a file in the barrel is not imported from anywhere else', () => {
  const importers = stylesheetImporters();
  for (const file of barrelImports()) {
    const others = (importers.get(file) ?? []).filter((f) => f !== barrelPath).map(rel);
    assert.deepEqual(others, [], `${rel(file)} is in ui/src/styles.css and also imported by ${others.join(', ')}: it would load twice`);
  }
});

test('every stylesheet under ui/src is imported by something', () => {
  const importers = stylesheetImporters();
  const orphans = files(src, (n) => n.endsWith('.css'))
    .filter((file) => !importers.has(file))
    .map(rel);
  assert.deepEqual(orphans, [], 'stylesheets nothing imports (import each from its component, or from ui/src/styles.css)');
});

// Colours belong in tokens: `styles/theme.css` (and its dark blocks), the high-contrast block and the
// design system's own tokens. In those files only the token definitions (`--name: value`) may hold a
// colour; their other declarations are scanned like any file. Elsewhere a colour literal is allowed only as listed here, by file and
// value with an exact count, so the list can only shrink. These are single-use values (shadows, print
// colours, pdf.js's text-layer colours) and an SVG data URI a var() can't reach into.
const TOKEN_FILES = ['src/styles/theme.css', 'src/styles/highContrast.css', 'src/design-system/tokens.css'];
const ALLOWED_COLOURS = {
  'src/editor/codemirror.css': { 'rgba(0, 0, 0, 0.42)': 1 },
  'src/editor/tableWidget.css': { 'rgb(0 0 0 / 0.25)': 1 },
  'src/export/print.css': { 'rgba(0, 0, 0, 0.45)': 1, '#fff': 1, '#1f2328': 1 },
  'src/viewers/canvas/canvas.css': { 'rgba(0, 0, 0, 0.08)': 1, 'rgba(128, 128, 128, 0.05)': 1 },
  'src/viewers/canvas/canvasControls.css': { 'rgba(0, 0, 0, 0.18)': 1 },
  'src/viewers/pdfViewer.css': { 'rgba(0, 0, 255, 0.25)': 1, 'rgba(255, 196, 0, 0.42)': 1, 'rgba(0, 0, 0, 0.25)': 1 },
  'src/viewers/viewers.css': { 'rgba(0, 0, 0, 0.25)': 1 },
  'src/views/planner/todoView.css': { white: 1 },
  'src/views/planner/unscheduledTray.css': { 'rgba(0, 0, 0, 0.18)': 1 },
};
// CSS named colours, except the keywords that are not literal colours (transparent, currentColor).
const NAMED = 'aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue blueviolet brown burlywood cadetblue chartreuse chocolate coral cornflowerblue cornsilk crimson cyan darkblue darkcyan darkgoldenrod darkgray darkgreen darkgrey darkkhaki darkmagenta darkolivegreen darkorange darkorchid darkred darksalmon darkseagreen darkslateblue darkslategray darkslategrey darkturquoise darkviolet deeppink deepskyblue dimgray dimgrey dodgerblue firebrick floralwhite forestgreen fuchsia gainsboro ghostwhite gold goldenrod gray green greenyellow grey honeydew hotpink indianred indigo ivory khaki lavender lavenderblush lawngreen lemonchiffon lightblue lightcoral lightcyan lightgoldenrodyellow lightgray lightgreen lightgrey lightpink lightsalmon lightseagreen lightskyblue lightslategray lightslategrey lightsteelblue lightyellow lime limegreen linen magenta maroon mediumaquamarine mediumblue mediumorchid mediumpurple mediumseagreen mediumslateblue mediumspringgreen mediumturquoise mediumvioletred midnightblue mintcream mistyrose moccasin navajowhite navy oldlace olive olivedrab orange orangered orchid palegoldenrod palegreen paleturquoise palevioletred papayawhip peru pink plum powderblue purple rebeccapurple red rosybrown royalblue saddlebrown salmon sandybrown seagreen seashell sienna silver skyblue slateblue slategray slategrey snow springgreen steelblue tan teal thistle tomato turquoise violet wheat white whitesmoke yellow yellowgreen';
const COLOUR = new RegExp(`#[0-9a-fA-F]{3,8}\\b|\\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\\([^)]*\\)|(?<![-\\w])(?:${NAMED.split(' ').join('|')})(?![-\\w])`, 'gi');

/**
 * Colour literals in the declaration values of a stylesheet, as `{ value: count }`. With `tokens`,
 * custom-property definitions are skipped: they are where a token file keeps its colours.
 */
export function colourLiterals(css, { tokens = false } = {}) {
  const found = {};
  for (const rule of parseRules(css))
    for (const [property, value] of declarations(rule.body)) {
      if (!value || (tokens && property.startsWith('--'))) continue;
      for (const m of value.matchAll(COLOUR)) found[m[0]] = (found[m[0]] ?? 0) + 1;
    }
  return found;
}

test('colour literals outside the token files are only the listed ones', () => {
  const actual = {};
  for (const file of files(src, (n) => n.endsWith('.css'))) {
    const key = rel(file);
    const found = colourLiterals(readFileSync(file, 'utf8'), { tokens: TOKEN_FILES.includes(key) });
    if (Object.keys(found).length) actual[key] = found;
  }
  for (const [file, values] of Object.entries(actual))
    for (const [value, count] of Object.entries(values)) {
      const allowed = ALLOWED_COLOURS[file]?.[value] ?? 0;
      assert.ok(count <= allowed, `${file}: colour ${value} appears ${count}× (allowed ${allowed}): use a token from styles/theme.css`);
    }
  assert.deepEqual(actual, ALLOWED_COLOURS, 'a listed colour literal is gone: remove it from ALLOWED_COLOURS in this test');
});

test('the colour scan sees literals in values, not in names or selectors', () => {
  assert.deepEqual(colourLiterals('.red, [data-color="blue"] { --folder-red: var(--x); color: currentColor; background: transparent; border: 1px solid #abc } /* white */ .a { box-shadow: 0 0 0 1px rgb(0 0 0 / 0.1); fill: red }'), {
    '#abc': 1,
    'rgb(0 0 0 / 0.1)': 1,
    red: 1,
  });
  assert.deepEqual(colourLiterals('.a { color: color(display-p3 1 0 0); background: color-mix(in srgb, var(--a) 50%, var(--b)) }'), {
    'color(display-p3 1 0 0)': 1,
  });
  const tokenFile = ':root { --paper: #fff; --x: rgb(0 0 0) } :root[data-theme="dark"] .a { color: #000; --y: red }';
  assert.deepEqual(colourLiterals(tokenFile, { tokens: true }), { '#000': 1 });
});

test('the folder colour swatches match the --folder-* tokens', () => {
  const tokens = Object.fromEntries(
    [...readFileSync(join(src, 'styles/theme.css'), 'utf8').matchAll(/--folder-(\w+):\s*(#[0-9a-f]+);/gi)].map((m) => [m[1], m[2].toLowerCase()]),
  );
  const swatches = Object.fromEntries(
    [...readFileSync(join(src, 'design-system/components.tsx'), 'utf8').matchAll(/\{ value: "(\w+)", label: msg\("\w+"\), color: "(#[0-9a-f]+)" \}/gi)].map((m) => [
      m[1],
      m[2].toLowerCase(),
    ]),
  );
  assert.equal(Object.keys(tokens).length, 5);
  assert.deepEqual(swatches, tokens, 'FOLDER_COLOR_OPTIONS in design-system/components.tsx must use the --folder-* values of styles/theme.css');
});

/**
 * Dialogs that load when they first open (ui/src/views/lazyDialogs.tsx, lazyHistoryModal.tsx) bring
 * their stylesheet with them, so it joins the cascade late. Each of its selectors must name a class
 * that only that dialog renders, or loading the dialog would restyle something already on screen.
 * `patterns.css` (HistoryModal) is also imported by modules in the first load, so it is already there.
 */
const LAZY_DIALOG_STYLES = {
  'views/FeatureTour.tsx': ['views/featureTour.css'],
  'views/ReleaseHistory.tsx': ['views/releaseHistory.css'],
  'views/UpdatePrompt.tsx': ['views/updatePrompt.css'],
  'views/FeedbackDialog.tsx': ['views/feedbackDialog.css'],
  'views/HistoryModal.tsx': ['views/historyModal.css'],
};

test('CSS that loads with a lazy dialog styles only that dialog', () => {
  const sources = files(src, (name) => /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name)).map((file) => ({
    file: rel(file).replace(/^src\//, ''),
    text: readFileSync(file, 'utf8'),
  }));
  // A class is used where a line names it next to `class` (className, classList, class=) or a
  // selector lookup; a command id that happens to match ("feature-tour") is not a use.
  const usedIn = (name) => {
    const word = new RegExp(`(?<![\\w-])${name}(?![\\w-])`);
    return sources
      .filter(({ text }) => text.split('\n').some((line) => word.test(line) && /class|querySelector|closest\(|matches\(/i.test(line)))
      .map((s) => s.file);
  };
  const problems = [];
  for (const [dialog, sheets] of Object.entries(LAZY_DIALOG_STYLES)) {
    for (const sheet of sheets) {
      for (const { selector } of parseRules(readFileSync(join(src, sheet), 'utf8'))) {
        if (!selector || selector.startsWith('@')) continue;
        for (const part of selector.split(',')) {
          const owned = [...part.matchAll(/\.([\w-]+)/g)].some(([, name]) => {
            const users = usedIn(name);
            return users.length > 0 && users.every((file) => file === dialog);
          });
          if (!owned) problems.push(`${sheet}: ${part.trim()}`);
        }
      }
    }
  }
  assert.deepEqual(problems, [], 'each selector needs a class used only by the dialog that loads the stylesheet');
});

#!/usr/bin/env node
// Finds interface text that isn't wrapped in t, tn, tc, tnc, tx, msg or msgc (ui/src/i18n). Used by
// `ui/src/i18n/hardcoded.test.ts`, which allows no finding and holds the exact number of
// `i18n-ignore: <reason>` markers; run it by hand to list what it finds:
//
//   node ui/scripts/i18n-hardcoded.mjs [file …]
//
// It reports, when the text holds a letter:
//   1. JSX text;
//   2. literals (and the literal branches of ?:, ??, ||, &&) in text props: label, title, aria-label…;
//   3. literals, templates and literal branches as JSX children;
//   4. literals passed to setError, announce, confirm and the like, or as their text options;
//   5. literals held by text properties of objects (label:, title:, description:, hint:…), anywhere;
//   6. literals passed as placeholder values of t, tc, tn and tx (a sentence put together from pieces);
//   7. DOM built by hand: literals assigned to textContent, title, placeholder…, set as aria-label,
//      title… attributes, or passed to createTextNode, append, prepend, replaceChildren, or drawn
//      with a canvas's fillText or strokeText;
//   8. a value put in typographic quotation marks by a template (`“${name}”`), anywhere: the
//      marks belong in the sentence ("Moved “{name}” to the Trash."), so a translation can use its own;
//   9. a module-level label table (a const whose value holds msg()/msgc() calls) rendered as a JSX
//      child or in a template without t(): `{LABELS[kind]}` shows the key, not its translation (and
//      a msgc key shows its context). Only names declared in the same file are known.
// A finding is allowed when the line before it, or its own line, carries `i18n-ignore: <reason>`.
import { readFileSync } from 'node:fs';
import { relative } from 'node:path';
import { traverse } from '@babel/core';
import { FUNCTIONS, I18N_MACHINERY, UI, parse, sourceFiles, uiPath } from './i18n-extract.mjs';

/**
 * Files whose text isn't interface text, by path: the mock vault, generated bindings, the
 * design-system gallery and its examples, the native smoke run. The i18n module's machinery is
 * I18N_MACHINERY (i18n-extract.mjs), shared with the extractor. hardcoded.test.ts pins both, so a
 * path can't be silenced without the test changing in the same diff.
 */
export const NOT_INTERFACE =
  /(^|\/)src\/(ipc\/mock(\.ts|\/)|ipc\/bindings\.ts$|design-system\/(gallery|IconCatalog|PlanningExamples|ProductExamples)\.tsx$|nativeSmoke(Diagnostics)?\.ts$)/;
/** Whether the gate reads a source file (an absolute path). */
export const isInterface = (path) => !NOT_INTERFACE.test(uiPath(path)) && !I18N_MACHINERY.includes(uiPath(path));

export const TEXT_PROPS = new Set([
  'label', 'title', 'placeholder', 'aria-label', 'aria-description', 'aria-roledescription', 'aria-valuetext', 'aria-placeholder',
  'description', 'hint', 'alt', 'emptyText', 'confirmLabel', 'cancelLabel', 'heading', 'subtitle', 'caption',
  'empty', 'emptyLabel', 'actionLabel', 'message', 'ariaLabel', 'ariaDescription',
]);
export const TEXT_CALLEES = new Set([
  'setError', 'setStatus', 'announce', 'alert', 'notify', 'notifyNative', 'setNotice', 'setMessage', 'showError',
  'toast', 'setActionError', 'setProblem', 'say', 'announcePlanner', 'showMessage', 'confirm', 'ask', 'askText',
]);
/** Object properties that hold text, wherever the object is. */
export const TEXT_KEYS = new Set([
  'label', 'title', 'description', 'hint', 'confirmLabel', 'cancelLabel', 'placeholder', 'text', 'message', 'body',
  'heading', 'detail', 'empty', 'emptyText', 'actionLabel', 'tooltip',
]);

/** DOM properties and attributes that show text. */
export const DOM_TEXT = new Set([
  'textContent', 'innerText', 'title', 'placeholder', 'ariaLabel', 'ariaDescription', 'ariaRoleDescription', 'ariaValueText', 'ariaPlaceholder', 'alt', 'label',
]);
export const DOM_ATTRIBUTES = new Set([
  'aria-label', 'aria-description', 'aria-roledescription', 'aria-valuetext', 'aria-placeholder', 'title', 'placeholder', 'alt', 'data-tooltip',
]);

const MARKER = /i18n-ignore:\s*\S/;
const QUOTES = /[“”‘’«»„‚]/;
// A colour ("#18394e") is not text, though it holds letters.
const hasLetter = (s) => /\p{L}/u.test(s) && !/^#[0-9a-f]{3,8}$/i.test(s.trim());
const isI18nCall = (node) => node?.type === 'CallExpression' && node.callee.type === 'Identifier' && FUNCTIONS.includes(node.callee.name);

const isMsgCall = (node) => node?.type === 'CallExpression' && node.callee.type === 'Identifier' && (node.callee.name === 'msg' || node.callee.name === 'msgc');
/** Whether an expression holds a msg()/msgc() call, itself included. */
function holdsMsg(node) {
  if (isMsgCall(node)) return true;
  let holds = false;
  traverse(node, { noScope: true, CallExpression(p) { if (isMsgCall(p.node)) holds = true; } });
  return holds;
}
const unwrap = (node) => {
  let n = node;
  while (n?.type === 'TSAsExpression' || n?.type === 'TSSatisfiesExpression' || n?.type === 'ParenthesizedExpression' || n?.type === 'TSNonNullExpression') n = n.expression;
  // Object.freeze({…}) keeps the shape of its argument.
  if (n?.type === 'CallExpression' && n.callee.type === 'MemberExpression' && n.callee.object.name === 'Object' && n.callee.property.name === 'freeze') return unwrap(n.arguments[0]);
  return n;
};
/** A member access as a step: its property name, a literal index as a string, or null for any. */
const stepOf = (member) => {
  if (!member.computed) return member.property.name;
  const p = member.property;
  return p.type === 'StringLiteral' || p.type === 'NumericLiteral' ? String(p.value) : null;
};
/**
 * The values a chain of steps reads from a table's value, or null where its shape can't be followed
 * (a call, a spread, a getter or method that the step may read). A field that names another label
 * table of the file is followed into it.
 */
function reach(value, steps, tables) {
  let nodes = [value];
  for (const step of steps) {
    const next = [];
    for (const raw of nodes) {
      const n = follow(raw, tables);
      if (n?.type === 'ObjectExpression') {
        for (const p of n.properties) {
          if (p.type === 'SpreadElement') return null;
          const key = p.computed ? null : (p.key.name ?? String(p.key.value));
          if (step !== null && key !== null && key !== step) continue;
          if (p.type !== 'ObjectProperty') return null;
          next.push(p.value);
        }
      } else if (n?.type === 'ArrayExpression') {
        if (step === 'length') continue;
        if (step !== null && !/^\d+$/.test(step)) return null;
        for (const e of n.elements) {
          if (e?.type === 'SpreadElement') return null;
          if (e) next.push(e);
        }
      } else return null;
    }
    nodes = next;
  }
  return nodes;
}
/** A value, with a name of another label table of the file replaced by that table's value. */
function follow(node, tables, seen = new Set()) {
  const n = unwrap(node);
  if (n?.type !== 'Identifier' || !tables.has(n.name) || seen.has(n.name)) return n;
  seen.add(n.name);
  return follow(tables.get(n.name), tables, seen);
}
/**
 * Whether a value a table holds is shown as a label: a msg()/msgc() call, the name of another label
 * table, an array of labels, or a value other than an object or array that holds a msg() call.
 */
function isLabel(node, tables) {
  const n = unwrap(node);
  if (n?.type === 'Identifier') return tables.has(n.name);
  if (n?.type === 'ArrayExpression') return n.elements.some((e) => e && e.type !== 'SpreadElement' && isLabel(e, tables));
  if (n?.type === 'ObjectExpression') return false;
  return holdsMsg(n);
}
/** Whether a value names a label table directly: itself, a field, an element or a branch. */
function namesTable(node, tables) {
  const n = unwrap(node);
  if (n?.type === 'Identifier') return tables.has(n.name);
  if (n?.type === 'ObjectExpression') return n.properties.some((p) => p.type === 'ObjectProperty' && namesTable(p.value, tables));
  if (n?.type === 'ArrayExpression') return n.elements.some((e) => e && namesTable(e, tables));
  if (n?.type === 'ConditionalExpression') return namesTable(n.consequent, tables) || namesTable(n.alternate, tables);
  return false;
}

/** Findings and markers of one file's code. */
export function scan(code, file) {
  const lines = code.split('\n');
  const markerLines = new Set();
  lines.forEach((line, i) => {
    if (MARKER.test(line)) markerLines.add(i + 1);
  });
  const findings = [];
  // Elements the pseudo-locale run skips as English by decision (release notes, paths, samples).
  let untranslated = 0;
  // Elements whose tooltip (and an accessible name that repeats their own text) is the person's:
  // the pseudo-locale run skips those, so they are counted too.
  let userLabel = 0;
  const usedMarkers = new Set();
  const seen = new Set();
  const report = (node, what) => {
    if (seen.has(node.start)) return;
    seen.add(node.start);
    const line = node.loc.start.line;
    for (const l of [line, line - 1]) {
      if (markerLines.has(l)) {
        usedMarkers.add(l);
        return;
      }
    }
    const text = code.slice(node.start, node.end).replace(/\s+/g, ' ').trim().slice(0, 80);
    findings.push({ file, line, what, text });
  };
  // Literal leaves of an expression; calls of the i18n functions (and their arguments) are wrapped.
  const leaves = (node, what) => {
    if (!node || isI18nCall(node)) return;
    if (node.type === 'StringLiteral') {
      if (hasLetter(node.value)) report(node, what);
    } else if (node.type === 'TemplateLiteral') {
      if (node.quasis.some((q) => hasLetter(q.value.cooked))) report(node, what);
    } else if (node.type === 'ConditionalExpression') {
      leaves(node.consequent, what);
      leaves(node.alternate, what);
    } else if (node.type === 'LogicalExpression') {
      if (node.operator !== '&&') leaves(node.left, what);
      leaves(node.right, what);
    } else if (node.type === 'BinaryExpression' && node.operator === '+') {
      leaves(node.left, what);
      leaves(node.right, what);
    } else if (node.type === 'ParenthesizedExpression' || node.type === 'TSAsExpression' || node.type === 'TSSatisfiesExpression')
      leaves(node.expression, what);
  };
  const valueLeaves = (node) => {
    if (!node || isI18nCall(node)) return;
    if (node.type === 'StringLiteral' || node.type === 'TemplateLiteral') leaves(node, 'placeholder value');
    else if (node.type === 'ConditionalExpression') {
      valueLeaves(node.consequent);
      valueLeaves(node.alternate);
    } else if (node.type === 'LogicalExpression') {
      if (node.operator !== '&&') valueLeaves(node.left);
      valueLeaves(node.right);
    }
  };
  const ast = parse(code, file);
  // 9. Module-level consts whose value holds a msg()/msgc() call: label tables, shown with t().
  // A const that names another table (`const T = { a: W }`, W a msg()) is one too: repeat until none is added.
  const labelTables = new Map();
  const declarators = [];
  for (const statement of ast.program.body) {
    const declaration = statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement;
    if (declaration?.type !== 'VariableDeclaration') continue;
    for (const d of declaration.declarations) if (d.id.type === 'Identifier' && d.init) declarators.push(d);
  }
  for (let added = true; added; ) {
    added = false;
    for (const d of declarators)
      if (!labelTables.has(d.id.name) && (holdsMsg(d.init) || namesTable(d.init, labelTables))) {
        labelTables.set(d.id.name, d.init);
        added = true;
      }
  }
  /**
   * The table a member chain (`LABELS[kind].label`, `STEPS[0]`) or a name reads from, when what it
   * reads is a label: a chain that ends on another field of the table (`LABELS[k].icon`) or on an
   * array's `.length` is not one. Where the table's shape can't be followed, any chain but `.length`
   * counts.
   */
  const tableOf = (node) => {
    const steps = [];
    let n = node;
    while (n?.type === 'MemberExpression' || n?.type === 'OptionalMemberExpression' || n?.type === 'TSNonNullExpression') {
      if (n.type !== 'TSNonNullExpression') steps.unshift(stepOf(n));
      n = n.object ?? n.expression;
    }
    if (n?.type !== 'Identifier' || !labelTables.has(n.name)) return null;
    const reached = reach(labelTables.get(n.name), steps, labelTables);
    if (reached === null) return steps.at(-1) === 'length' ? null : n.name;
    return reached.some((value) => isLabel(value, labelTables)) ? n.name : null;
  };
  const rawLabel = (node, where) => {
    if (!node || isI18nCall(node)) return;
    if (node.type === 'ConditionalExpression') {
      rawLabel(node.consequent, where);
      rawLabel(node.alternate, where);
    } else if (node.type === 'LogicalExpression') rawLabel(node.right, where);
    else if (tableOf(node)) report(node, `label from ${tableOf(node)} without t() (${where})`);
  };
  traverse(ast, {
    TemplateLiteral(path) {
      for (const expression of path.node.expressions) rawLabel(expression, 'template');
      // 8. Quotation marks around a value, with no words of their own.
      const pieces = path.node.quasis.map((q) => q.value.cooked ?? '');
      if (path.node.expressions.length && !pieces.some(hasLetter) && pieces.some((p) => QUOTES.test(p))) report(path.node, 'quoted value');
    },
    JSXText(path) {
      if (hasLetter(path.node.value)) report(path.node, 'JSX text');
    },
    JSXAttribute(path) {
      const name = path.node.name.type === 'JSXIdentifier' ? path.node.name.name : null;
      if (name === 'data-untranslated') untranslated += 1;
      if (name === 'data-user-label') userLabel += 1;
      const value = path.node.value;
      if (!TEXT_PROPS.has(name) || !value) return;
      if (value.type === 'StringLiteral') leaves(value, `${name}=`);
      else if (value.type === 'JSXExpressionContainer') leaves(value.expression, `${name}=`);
    },
    JSXExpressionContainer(path) {
      if (path.parent.type === 'JSXAttribute') {
        const name = path.parent.name.type === 'JSXIdentifier' ? path.parent.name.name : null;
        if (TEXT_PROPS.has(name)) rawLabel(path.node.expression, `${name}=`);
        return;
      }
      leaves(path.node.expression, 'JSX child');
      rawLabel(path.node.expression, 'JSX child');
    },
    CallExpression(path) {
      // 6. A placeholder value that is itself English text: a sentence put together from pieces.
      if (isI18nCall(path.node))
        for (const arg of path.node.arguments)
          if (arg.type === 'ObjectExpression')
            for (const p of arg.properties) if (p.type === 'ObjectProperty') valueLeaves(p.value);
      const callee = path.node.callee;
      const name = callee.type === 'Identifier' ? callee.name : callee.type === 'MemberExpression' && !callee.computed ? callee.property.name : null;
      if (name === 'setAttribute' && DOM_ATTRIBUTES.has(path.node.arguments[0]?.value)) leaves(path.node.arguments[1], `${path.node.arguments[0].value}=`);
      if (name === 'createTextNode' || name === 'append' || name === 'prepend' || name === 'replaceChildren' || name === 'fillText' || name === 'strokeText')
        for (const arg of path.node.arguments) leaves(arg, `${name}()`);
      if (!TEXT_CALLEES.has(name)) return;
      // The text is the first argument, or a text option of an options object; later arguments are options (a tone such as "error").
      const [first] = path.node.arguments;
      if (first?.type !== 'ObjectExpression') leaves(first, `${name}()`);
    },
    AssignmentExpression(path) {
      // 7. DOM built by hand: el.textContent = "…", el.title = "…".
      const left = path.node.left;
      if (left.type === 'MemberExpression' && !left.computed && DOM_TEXT.has(left.property.name)) leaves(path.node.right, `.${left.property.name} =`);
    },
    ObjectProperty(path) {
      const key = path.node.computed ? null : (path.node.key.name ?? path.node.key.value);
      if (TEXT_KEYS.has(key)) leaves(path.node.value, `${key}:`);
    },
  });
  return { findings, markers: markerLines.size, untranslated, userLabel, unusedMarkers: [...markerLines].filter((l) => !usedMarkers.has(l)) };
}

/** Every finding and marker under ui/src (or in the given files). */
export function scanAll(files = sourceFiles().filter(isInterface)) {
  const findings = [];
  const unused = [];
  let markers = 0;
  let untranslated = 0;
  let userLabel = 0;
  for (const file of files) {
    const rel = relative(UI, file);
    const out = scan(readFileSync(file, 'utf8'), rel);
    findings.push(...out.findings);
    markers += out.markers;
    untranslated += out.untranslated;
    userLabel += out.userLabel;
    unused.push(...out.unusedMarkers.map((line) => `${rel}:${line}`));
  }
  return { findings, markers, untranslated, userLabel, unused };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const files = process.argv.slice(2);
  const { findings, markers, untranslated, userLabel, unused } = scanAll(files.length ? files.map((f) => (f.startsWith('/') ? f : `${process.cwd()}/${f}`)) : undefined);
  for (const f of findings) console.log(`${f.file}:${f.line}: ${f.what} ${f.text}`);
  for (const u of unused) console.log(`${u}: marker with nothing to allow`);
  console.log(`${findings.length} finding(s), ${markers} marker(s), ${untranslated} data-untranslated, ${userLabel} data-user-label`);
}

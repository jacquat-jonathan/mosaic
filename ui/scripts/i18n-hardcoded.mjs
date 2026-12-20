#!/usr/bin/env node
// Finds interface text that isn't wrapped in t, tn, tc, tx, msg or msgc (ui/src/i18n). Used by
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
//      marks belong in the sentence ("Moved “{name}” to the Trash."), so a translation can use its own.
// A finding is allowed when the line before it, or its own line, carries `i18n-ignore: <reason>`.
import { readFileSync } from 'node:fs';
import { relative } from 'node:path';
import { traverse } from '@babel/core';
import { FUNCTIONS, UI, parse, sourceFiles } from './i18n-extract.mjs';

/** Files whose text isn't interface text: the mock vault, the design-system gallery and its examples, i18n itself (but for the language change's questions and notices, apply.ts and listen.ts), generated bindings, the native smoke run. */
export const NOT_INTERFACE =
  /(^|\/)src\/(ipc\/mock(\.ts|\/)|ipc\/bindings\.ts$|i18n\/(?!(apply|listen)\.ts$)|design-system\/(gallery|IconCatalog|PlanningExamples|ProductExamples)\.tsx$|nativeSmoke(Diagnostics)?\.ts$)/;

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

/** Findings and markers of one file's code. */
export function scan(code, file) {
  const lines = code.split('\n');
  const markerLines = new Set();
  lines.forEach((line, i) => {
    if (MARKER.test(line)) markerLines.add(i + 1);
  });
  const findings = [];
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
  traverse(ast, {
    TemplateLiteral(path) {
      // 8. Quotation marks around a value, with no words of their own.
      const pieces = path.node.quasis.map((q) => q.value.cooked ?? '');
      if (path.node.expressions.length && !pieces.some(hasLetter) && pieces.some((p) => QUOTES.test(p))) report(path.node, 'quoted value');
    },
    JSXText(path) {
      if (hasLetter(path.node.value)) report(path.node, 'JSX text');
    },
    JSXAttribute(path) {
      const name = path.node.name.type === 'JSXIdentifier' ? path.node.name.name : null;
      const value = path.node.value;
      if (!TEXT_PROPS.has(name) || !value) return;
      if (value.type === 'StringLiteral') leaves(value, `${name}=`);
      else if (value.type === 'JSXExpressionContainer') leaves(value.expression, `${name}=`);
    },
    JSXExpressionContainer(path) {
      if (path.parent.type === 'JSXAttribute') return;
      leaves(path.node.expression, 'JSX child');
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
  return { findings, markers: markerLines.size, unusedMarkers: [...markerLines].filter((l) => !usedMarkers.has(l)) };
}

/** Every finding and marker under ui/src (or in the given files). */
export function scanAll(files = sourceFiles().filter((f) => !NOT_INTERFACE.test(f))) {
  const findings = [];
  const unused = [];
  let markers = 0;
  for (const file of files) {
    const rel = relative(UI, file);
    const out = scan(readFileSync(file, 'utf8'), rel);
    findings.push(...out.findings);
    markers += out.markers;
    unused.push(...out.unusedMarkers.map((line) => `${rel}:${line}`));
  }
  return { findings, markers, unused };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const files = process.argv.slice(2);
  const { findings, markers, unused } = scanAll(files.length ? files.map((f) => (f.startsWith('/') ? f : `${process.cwd()}/${f}`)) : undefined);
  for (const f of findings) console.log(`${f.file}:${f.line}: ${f.what} ${f.text}`);
  for (const u of unused) console.log(`${u}: marker with nothing to allow`);
  console.log(`${findings.length} finding(s), ${markers} marker(s)`);
}

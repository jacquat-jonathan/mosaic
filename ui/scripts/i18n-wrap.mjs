#!/usr/bin/env node
// Development only: wraps the interface text of the given files in t()/tx(), exactly as React would
// have rendered it, so English output stays byte-identical. Not run in CI; each extraction commit
// lists what it ran on and what was edited by hand afterwards.
//
//   node ui/scripts/i18n-wrap.mjs <file.tsx> …
//
// What it wraps:
//   - JSX text, joined with neighbouring placeholders ({count}) and inline elements (<b>, <code>, <a>…)
//     into one sentence: t("{count} unread", { count }), tx("Run <code>{cmd}</code> first", { code: … });
//     the text is cleaned the way the JSX transform cleans it (lines trimmed and joined, entities decoded);
//   - string and template literals in text attributes (label, title, aria-label, placeholder…);
//   - string literals in JSX expression children ({busy ? "Saving…" : "Saved"}, {x ?? "None"});
//   - literals passed to setError, announce, showMessage({ text }), ask/askText/confirm options and the like.
// Everything else (module-level labels: msg(); DOM built by hand; plurals: tn()) is done by hand.
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { parse } from './i18n-extract.mjs';
import { DOM_ATTRIBUTES, DOM_TEXT } from './i18n-hardcoded.mjs';
import { traverse } from '@babel/core';

const SRC = resolve(import.meta.dirname, '../src');
export const TEXT_PROPS = new Set([
  'label', 'title', 'placeholder', 'aria-label', 'aria-description', 'aria-roledescription', 'aria-valuetext', 'description',
  'hint', 'alt', 'emptyText', 'confirmLabel', 'heading', 'subtitle', 'caption', 'empty', 'emptyLabel', 'actionLabel', 'cancelLabel', 'message',
]);
export const TEXT_CALLEES = new Set([
  'setError', 'setStatus', 'announce', 'alert', 'notify', 'notifyNative', 'setNotice', 'setMessage', 'showError', 'toast',
  'setActionError', 'setProblem', 'fail', 'say', 'announcePlanner',
]);
export const TEXT_OPTION_CALLEES = new Set(['showMessage', 'ask', 'askText', 'confirm', 'notify', 'notifyNative', 'openPicker']);
export const TEXT_OPTIONS = new Set(['text', 'title', 'body', 'message', 'confirmLabel', 'cancelLabel', 'placeholder', 'label', 'hint', 'description']);
export const OBJECT_TEXT_KEYS = new Set([
  'label', 'title', 'description', 'hint', 'confirmLabel', 'cancelLabel', 'placeholder', 'text', 'message', 'body',
  'heading', 'detail', 'empty', 'emptyText', 'actionLabel', 'tooltip',
]);
const INLINE = new Set(['b', 'strong', 'i', 'em', 'code', 'kbd', 'a', 'span', 'mark', 'small', 'sup', 'sub', 'u', 's', 'abbr', 'time', 'q', 'br', 'cite', 'var', 'samp']);
const VERBATIM = new Set(['code', 'kbd', 'pre', 'style', 'script', 'samp', 'var']);

const hasLetter = (s) => /\p{L}/u.test(s);
const q = (s) => JSON.stringify(s);

/** JSX text as the JSX transform renders it (Babel's cleanJSXElementLiteralChild). */
export function cleanJSXText(value) {
  const lines = value.split(/\r\n|\n|\r/);
  let lastNonEmpty = 0;
  for (let i = 0; i < lines.length; i++) if (/[^ \t]/.test(lines[i])) lastNonEmpty = i;
  let out = '';
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i].replace(/\t/g, ' ');
    if (i !== 0) line = line.replace(/^[ ]+/, '');
    if (i !== lines.length - 1) line = line.replace(/[ ]+$/, '');
    if (line) {
      if (i !== lastNonEmpty) line += ' ';
      out += line;
    }
  }
  return out;
}

/** A placeholder name for an expression: its identifier, its last property, its callee, or "value". */
/** Callees whose result reads better under another name. */
const CALL_NAMES = {
  errorMessage: 'error', String: null, baseName: 'name', displayName: 'name', shortcutOf: 'shortcut', toLocaleString: null,
  toFixed: null, trim: null, toLowerCase: null, toUpperCase: null, join: 'list', formatKeys: 'keys', round: 'count',
};
function nameFor(node) {
  if (node.type === 'Identifier') return node.name;
  if (node.type === 'MemberExpression' && !node.computed && node.property.type === 'Identifier')
    return node.property.name === 'length' ? 'count' : node.property.name;
  if (node.type === 'CallExpression') {
    const callee = node.callee.type === 'MemberExpression' ? node.callee.property : node.callee;
    const named = callee.type === 'Identifier' ? CALL_NAMES[callee.name] : undefined;
    if (named) return named;
    // String(x), n.toLocaleString(), s.trim(): the name of what they're called on.
    if (named === null) return nameFor(node.callee.type === 'MemberExpression' ? node.callee.object : (node.arguments[0] ?? node.callee));
    return nameFor(node.callee);
  }
  if (node.type === 'TSNonNullExpression' || node.type === 'TSAsExpression') return nameFor(node.expression);
  // index + 1, a 1-based position.
  if (node.type === 'BinaryExpression' && node.operator === '+' && node.right.type === 'NumericLiteral') return 'number';
  return 'value';
}

class Values {
  constructor(code) {
    this.code = code;
    this.list = []; // [name, source]
  }
  add(node) {
    const source = this.code.slice(node.start, node.end);
    const same = this.list.find(([, s]) => s === source);
    if (same) return same[0];
    let base = nameFor(node).replace(/^[^A-Za-z_]+/, '') || 'value';
    if (!/^\w+$/.test(base)) base = 'value';
    let name = base;
    for (let k = 2; this.list.some(([n]) => n === name); k++) name = `${base}${k}`;
    this.list.push([name, source]);
    return name;
  }
  render() {
    return this.list.length ? `{ ${this.list.map(([n, s]) => (n === s ? n : `${n}: ${s}`)).join(', ')} }` : '';
  }
}

/** Escapes text that holds braces so it isn't read as a placeholder when values are interpolated. */
const escapeBraces = (s) => s.replace(/[{}]/g, (c) => `'${c}'`);

/** t("…", values) for a template literal; null when it holds no letter. */
function templateCall(code, node, used) {
  const values = new Values(code);
  let text = '';
  node.quasis.forEach((quasi, i) => {
    text += escapeBraces(quasi.value.cooked);
    if (i < node.expressions.length) text += `{${values.add(node.expressions[i])}}`;
  });
  if (!hasLetter(text.replace(/\{\w+\}/g, ''))) return null;
  if (!values.list.length) text = text.replace(/'([{}])'/g, '$1');
  used.add('t');
  return values.list.length ? `t(${q(text)}, ${values.render()})` : `t(${q(text)})`;
}

/** Wraps the string and template literals of an expression (through ?:, ??, ||, &&); edits are leaf-level. */
function wrapLiterals(code, node, edits, used) {
  if (!node) return;
  if (node.type === 'StringLiteral') {
    if (hasLetter(node.value)) {
      edits.push([node.start, node.end, `t(${q(node.value)})`]);
      used.add('t');
    }
  } else if (node.type === 'TemplateLiteral') {
    const call = templateCall(code, node, used);
    if (call) edits.push([node.start, node.end, call]);
  } else if (node.type === 'ConditionalExpression') {
    wrapLiterals(code, node.consequent, edits, used);
    wrapLiterals(code, node.alternate, edits, used);
  } else if (node.type === 'LogicalExpression') {
    if (node.operator !== '&&') wrapLiterals(code, node.left, edits, used);
    wrapLiterals(code, node.right, edits, used);
  } else if (node.type === 'ParenthesizedExpression') wrapLiterals(code, node.expression, edits, used);
}

function apply(code, edits) {
  edits.sort((a, b) => b[0] - a[0]);
  let last = Infinity;
  for (const [start, end, text] of edits) {
    if (end > last) throw new Error(`overlapping edits at ${start}`);
    code = code.slice(0, start) + text + code.slice(end);
    last = start;
  }
  return code;
}

const isInsideI18n = (path) =>
  !!path.findParent((p) => p.isCallExpression() && p.node.callee.type === 'Identifier' && ['t', 'tn', 'tc', 'tx', 'msg', 'msgc'].includes(p.node.callee.name));

/** Pass 1: attributes, expression children and call arguments. */
function passLiterals(code, file, used) {
  const ast = parse(code, file);
  const edits = [];
  traverse(ast, {
    JSXAttribute(path) {
      const name = path.node.name.type === 'JSXIdentifier' ? path.node.name.name : null;
      if (!TEXT_PROPS.has(name) || !path.node.value) return;
      const value = path.node.value;
      if (value.type === 'StringLiteral') {
        if (hasLetter(value.value) && !/^\p{Ll}/u.test(value.value)) {
          edits.push([value.start, value.end, `{t(${q(value.value)})}`]);
          used.add('t');
        }
      } else if (value.type === 'JSXExpressionContainer' && !isInsideI18n(path)) wrapLiterals(code, value.expression, edits, used);
    },
    JSXExpressionContainer(path) {
      if (path.parent.type === 'JSXAttribute' || isInsideI18n(path)) return;
      const e = path.node.expression;
      // A lone string or template child is joined with its neighbours by pass 2.
      if (e.type === 'StringLiteral' || e.type === 'TemplateLiteral') return;
      if (['ConditionalExpression', 'LogicalExpression'].includes(e.type)) wrapLiterals(code, e, edits, used);
    },
    AssignmentExpression(path) {
      // DOM built by hand: el.textContent = "…".
      const left = path.node.left;
      if (left.type === 'MemberExpression' && !left.computed && DOM_TEXT.has(left.property.name) && !isInsideI18n(path))
        wrapLiterals(code, path.node.right, edits, used);
    },
    ObjectProperty(path) {
      // Inside a function: text properties of menus, pickers and messages (module level is msg(), by hand).
      const key = path.node.computed ? null : (path.node.key.name ?? path.node.key.value);
      if (!OBJECT_TEXT_KEYS.has(key) || !path.getFunctionParent() || isInsideI18n(path)) return;
      if (path.parentPath.parentPath.isCallExpression() && (TEXT_OPTION_CALLEES.has(path.parentPath.parent.callee.name) || TEXT_OPTION_CALLEES.has(path.parentPath.parent.callee.property?.name))) return;
      wrapLiterals(code, path.node.value, edits, used);
    },
    CallExpression(path) {
      const callee = path.node.callee;
      const name = callee.type === 'Identifier' ? callee.name : callee.type === 'MemberExpression' && !callee.computed ? callee.property.name : null;
      if (!name || isInsideI18n(path)) return;
      // The text is the first argument; later ones are options (a tone such as "error").
      if (TEXT_CALLEES.has(name)) wrapLiterals(code, path.node.arguments[0], edits, used);
      if (name === 'setAttribute' && DOM_ATTRIBUTES.has(path.node.arguments[0]?.value)) wrapLiterals(code, path.node.arguments[1], edits, used);
      if (['createTextNode', 'append', 'prepend', 'replaceChildren'].includes(name))
        for (const arg of path.node.arguments) wrapLiterals(code, arg, edits, used);
      if (TEXT_OPTION_CALLEES.has(name))
        for (const arg of path.node.arguments)
          if (arg.type === 'ObjectExpression')
            for (const p of arg.properties)
              if (p.type === 'ObjectProperty' && !p.computed && TEXT_OPTIONS.has(p.key.name ?? p.key.value)) wrapLiterals(code, p.value, edits, used);
    },
  });
  return apply(code, edits);
}

/** Object keys whose values are ids, never text. */
const ID_KEYS = new Set(['id', 'name', 'key', 'value', 'kind', 'type', 'icon', 'view', 'href', 'tone', 'variant', 'mode', 'section', 'command', 'shortcut']);

/** Pass for `--lines`: every string or template literal with a letter on the lines named (chosen by
 *  hand from a review of what the passes above leave), as t() in a function and msg() at module level. */
function passForced(code, file, used, lines) {
  const ast = parse(code, file);
  const edits = [];
  const skip = (path) =>
    !lines.has(path.node.loc.start.line) ||
    isInsideI18n(path) ||
    path.parentPath.isImportDeclaration() ||
    path.parentPath.isExportDeclaration() ||
    (path.parentPath.isObjectProperty() && path.parent.key === path.node) ||
    (path.parentPath.isObjectProperty() && ID_KEYS.has(path.parent.key.name ?? path.parent.key.value)) ||
    path.parentPath.isSwitchCase() ||
    path.parentPath.isTSLiteralType() ||
    // ["today", "Plan Today"]: the id that leads an option tuple.
    (path.parentPath.isArrayExpression() && path.parent.elements[0] === path.node && /^[a-z][\w-]*$/.test(path.node.value ?? '')) ||
    (path.parentPath.isBinaryExpression() && ['===', '!==', '==', '!=', 'in'].includes(path.parent.operator)) ||
    path.findParent((p) => p.isTemplateLiteral() && p.node !== path.node);
  traverse(ast, {
    StringLiteral(path) {
      if (skip(path) || !hasLetter(path.node.value)) return;
      const text = path.node.value;
      if (path.parentPath.isJSXAttribute()) {
        used.add('t');
        edits.push([path.node.start, path.node.end, `{t(${q(text)})}`]);
      } else if (!path.getFunctionParent()) {
        used.add('msg');
        edits.push([path.node.start, path.node.end, `msg(${q(text)})`]);
      } else {
        used.add('t');
        edits.push([path.node.start, path.node.end, `t(${q(text)})`]);
      }
    },
    TemplateLiteral(path) {
      if (skip(path) || path.parentPath.isTaggedTemplateExpression()) return;
      const call = templateCall(code, path.node, used);
      if (call) edits.push([path.node.start, path.node.end, call]);
    },
  });
  return edits.length ? apply(code, edits) : code;
}

/** Pass 2: JSX text runs. */
function passText(code, file, used, report) {
  const ast = parse(code, file);
  const edits = [];
  const consumed = new Set();
  const tagName = (el) => {
    const n = el.openingElement.name;
    return n.type === 'JSXIdentifier' ? n.name : null;
  };
  const isInline = (child) =>
    child.type === 'JSXElement' &&
    INLINE.has(tagName(child)) &&
    child.children.every(
      (c) =>
        c.type === 'JSXText' ||
        (c.type === 'JSXExpressionContainer' && ['Identifier', 'MemberExpression', 'StringLiteral', 'CallExpression'].includes(c.expression.type)),
    );
  const placeholderExpr = (child) =>
    child.type === 'JSXExpressionContainer' &&
    ['Identifier', 'MemberExpression', 'CallExpression', 'TSNonNullExpression', 'TemplateLiteral', 'StringLiteral', 'BinaryExpression'].includes(child.expression.type);
  traverse(ast, {
    JSXElement(path) {
      const el = path.node;
      if (isInsideI18n(path) || consumed.has(el)) return;
      const parentName = tagName(el);
      const children = el.children;
      if (VERBATIM.has(parentName)) return;
      // Inline elements are handled as part of their parent's run unless the parent has no text.
      let run = [];
      const flush = () => {
        // Trim elements without text at either end: icons and the like are not part of the sentence.
        const bare = (c) => c?.type === 'JSXElement' && !c.children.some((g) => g.type !== 'JSXText' || hasLetter(g.value));
        while (run.length && bare(run[0])) run.shift();
        while (run.length && bare(run.at(-1))) run.pop();
        const pieces = run;
        run = [];
        if (!pieces.length) return;
        // Only elements and spaces: each element's own text is its own sentence.
        if (!pieces.some((c) => c.type === 'JSXExpressionContainer' || (c.type === 'JSXText' && cleanJSXText(c.value).trim()))) return;
        const values = new Values(code);
        const renderers = [];
        let text = '';
        for (const c of pieces) {
          if (c.type === 'JSXText') text += escapeBraces(cleanJSXText(c.value));
          else if (c.type === 'JSXExpressionContainer') {
            const e = c.expression;
            if (e.type === 'StringLiteral') text += escapeBraces(e.value);
            else if (e.type === 'TemplateLiteral') {
              e.quasis.forEach((quasi, i) => {
                text += escapeBraces(quasi.value.cooked);
                if (i < e.expressions.length) text += `{${values.add(e.expressions[i])}}`;
              });
            } else text += `{${values.add(e)}}`;
          } else {
            const name0 = tagName(c);
            let tag = name0 === 'a' ? 'link' : name0;
            for (let k = 2; renderers.some(([n]) => n === tag); k++) tag = `${name0 === 'a' ? 'link' : name0}${k}`;
            const open = code.slice(c.openingElement.start, c.openingElement.end);
            if (c.openingElement.selfClosing || !c.children.length) {
              const self = c.openingElement.selfClosing ? open : `${open}${code.slice(c.closingElement.start, c.closingElement.end)}`;
              renderers.push([tag, `() => ${self}`]);
              text += `<${tag}/>`;
            } else {
              let inner = '';
              for (const g of c.children) {
                if (g.type === 'JSXText') inner += escapeBraces(cleanJSXText(g.value));
                else if (g.expression.type === 'StringLiteral') inner += escapeBraces(g.expression.value);
                else inner += `{${values.add(g.expression)}}`;
              }
              renderers.push([tag, `(text) => ${open}{text}${code.slice(c.closingElement.start, c.closingElement.end)}`]);
              text += `<${tag}>${inner}</${tag}>`;
            }
          }
        }
        if (!hasLetter(text.replace(/\{\w+\}/g, '').replace(/<\/?\w+\/?>/g, ''))) return;
        const lead = /^\s*/.exec(text)[0];
        const tail = /\s*$/.exec(text)[0];
        let key = text.slice(lead.length, text.length - tail.length);
        if (!values.list.length) key = key.replace(/'([{}])'/g, '$1');
        let call;
        if (renderers.length) {
          used.add('tx');
          call = `tx(${q(key)}, { ${renderers.map(([n, r]) => `${n}: ${r}`).join(', ')} }${values.list.length ? `, ${values.render()}` : ''})`;
        } else {
          used.add('t');
          call = values.list.length ? `t(${q(key)}, ${values.render()})` : `t(${q(key)})`;
        }
        const out = `${lead ? `{${q(lead)}}` : ''}{${call}}${tail ? `{${q(tail)}}` : ''}`;
        edits.push([pieces[0].start, pieces.at(-1).end, out]);
        for (const c of pieces) if (c.type === 'JSXElement') consumed.add(c);
        if (pieces.length > 1 && pieces.some((p) => p.type === 'JSXExpressionContainer')) report.push(`${file}:${pieces[0].loc.start.line}: ${key}`);
      };
      for (const c of children) {
        if (c.type === 'JSXText') {
          if (cleanJSXText(c.value) === '' && !run.length) continue;
          run.push(c);
        } else if (placeholderExpr(c) || isInline(c)) run.push(c);
        else flush();
      }
      flush();
    },
  });
  return apply(code, edits);
}

function addImport(code, file, used) {
  if (!used.size) return code;
  const ast = parse(code, file);
  const rel = relative(dirname(file), resolve(SRC, 'i18n')).split('\\').join('/');
  const spec = rel.startsWith('.') ? rel : `./${rel}`;
  const existing = ast.program.body.find((n) => n.type === 'ImportDeclaration' && n.source.value === spec);
  if (existing) {
    const have = new Set(existing.specifiers.map((s) => s.local.name));
    const add = [...used].filter((n) => !have.has(n));
    if (!add.length) return code;
    const typed = new Set(existing.specifiers.filter((s) => s.importKind === 'type').map((s) => s.local.name));
    const names = [...have, ...add].sort().map((n) => (typed.has(n) ? `type ${n}` : n));
    return code.slice(0, existing.start) + `import { ${names.join(', ')} } from ${q(spec)};` + code.slice(existing.end);
  }
  const imports = ast.program.body.filter((n) => n.type === 'ImportDeclaration');
  const at = imports.length ? imports.at(-1).end : 0;
  const line = `import { ${[...used].sort().join(', ')} } from ${q(spec)};`;
  return at ? `${code.slice(0, at)}\n${line}${code.slice(at)}` : `${line}\n${code}`;
}

/** A name for a local variable that shadows an i18n function: the singular of the list it walks, or "value". */
function renameFor(binding) {
  const call = binding.path.parentPath?.isCallExpression() ? binding.path.parentPath : binding.path.parentPath?.parentPath;
  const list = call?.node?.callee?.object;
  const listName = list?.type === 'Identifier' ? list.name : list?.type === 'MemberExpression' ? list.property.name : null;
  const base = listName && /[a-z]s$/i.test(listName) ? listName.replace(/ies$/, 'y').replace(/s$/, '') : 'value';
  let name = base;
  for (let k = 2; binding.scope.hasBinding(name) || binding.path.scope.hasBinding(name); k++) name = `${base}${k}`;
  return name;
}

/** True when the binding is declared by a shorthand destructuring property ({ t } = …). */
function findShorthand(b) {
  let found = false;
  b.scope.path.traverse({
    ObjectProperty(p) {
      if (p.node.shorthand && p.node.value === b.identifier) found = true;
    },
  });
  return found;
}

/** Renames local bindings that would shadow an i18n function where one is now called; reports any it can't. */
function unshadow(code, file, used, problems) {
  const ast = parse(code, file);
  const bindings = new Set();
  traverse(ast, {
    CallExpression(path) {
      const c = path.node.callee;
      if (c.type !== 'Identifier' || !used.has(c.name)) return;
      const b = path.scope.getBinding(c.name);
      if (b && b.kind !== 'module') bindings.add(b);
    },
  });
  const edits = [];
  for (const b of bindings) {
    const name = renameFor(b);
    const declShorthand = findShorthand(b);
    edits.push([b.identifier.start, b.identifier.end, declShorthand ? `${b.identifier.name}: ${name}` : name]);
    for (const ref of [...b.referencePaths, ...b.constantViolations]) {
      // A call of the shadowed name is one this script inserted: it must reach the i18n import.
      if (ref.parentPath?.isCallExpression() && ref.parent.callee === ref.node && ref.parent.arguments[0]?.type === 'StringLiteral') continue;
      const id = ref.isAssignmentExpression() ? ref.node.left : ref.node;
      if (id.type !== 'Identifier') {
        problems.push(`${file}:${ref.node.loc?.start.line}: rename “${b.identifier.name}” by hand`);
        continue;
      }
      const shorthand = ref.parentPath?.isObjectProperty() && ref.parent.shorthand;
      edits.push([id.start, id.end, shorthand ? `${id.name}: ${name}` : name]);
    }
  }
  return edits.length ? apply(code, edits) : code;
}
export function wrapSource(code, file, lines = null) {
  const used = new Set();
  const report = [];
  let out = lines ? passForced(code, file, used, lines) : passLiterals(code, file, used);
  if (!lines) out = passText(out, file, used, report);
  out = addImport(out, file, used);
  const problems = [];
  out = unshadow(out, file, used, problems);
  return { code: out, report, shadows: problems };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  // `--lines file:12,40 …` wraps every literal on those lines (see passForced).
  const forced = process.argv[2] === '--lines';
  for (const arg of process.argv.slice(forced ? 3 : 2)) {
    const [name, list] = forced ? arg.split(':') : [arg, null];
    const file = resolve(name);
    const code = readFileSync(file, 'utf8');
    const lines = list ? new Set(list.split(',').map(Number)) : null;
    const { code: out, report, shadows: problems } = wrapSource(code, file, lines);
    if (out !== code) writeFileSync(file, out);
    for (const line of report) console.log(`joined: ${line}`);
    for (const line of problems) console.log(`SHADOW: ${line}`);
  }
}

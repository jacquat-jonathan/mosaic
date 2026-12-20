import assert from 'node:assert/strict';
import test from 'node:test';
import { chunkName, compareSame, compareValues, declarations, parseRules } from './css-rules.mjs';

const flat = (css) => parseRules(css).map((r) => [r.context.join(' | '), r.selector, r.body]);

test('splits rules and nested at-rules', () => {
  assert.deepEqual(flat('.a{color:red}@media (min-width:1px){@supports (display:grid){.b{display:grid}}.c{gap:0}}'), [
    ['', '.a', 'color:red'],
    ['@media (min-width:1px) | @supports (display:grid)', '.b', 'display:grid'],
    ['@media (min-width:1px)', '.c', 'gap:0'],
  ]);
});

test('braces and semicolons inside strings, comments and url() do not end a rule', () => {
  assert.deepEqual(flat('.a::before{content:"}{;"}/* } */.b[data-x=\'{\']{background:url(data:image/svg+xml;utf8,x)}'), [
    ['', '.a::before', 'content:"}{;"'],
    ['', ".b[data-x='{']", 'background:url(data:image/svg+xml;utf8,x)'],
  ]);
});

test('reads @container, @keyframes and declaration-only at-rules', () => {
  assert.deepEqual(flat('@container mds (width<=760px){.x{display:none}}@keyframes spin{from{rotate:0}to{rotate:1turn}}@font-face{font-family:A;src:url(a.woff2)}'), [
    ['@container mds (width<=760px)', '.x', 'display:none'],
    ['@keyframes spin', 'from', 'rotate:0'],
    ['@keyframes spin', 'to', 'rotate:1turn'],
    ['', '@font-face', 'font-family:A;src:url(a.woff2)'],
  ]);
});

test('keeps top-level statements and nested style rules', () => {
  assert.deepEqual(flat('@charset "UTF-8";.a{color:red;.b{color:blue}}'), [
    ['', '@charset "UTF-8"', ''],
    ['', '.a', 'color:red'],
    ['.a', '.b', 'color:blue'],
  ]);
});

test('names chunks without their hash and splits declarations outside parentheses', () => {
  assert.equal(chunkName('assets/CalendarView-ChWjm_0U.css'), 'CalendarView');
  assert.equal(chunkName('assets/TodoView-BdfHV-CL.css'), 'TodoView');
  assert.deepEqual(declarations('color:var(--a,#fff);background:url(a;b)'), [
    ['color', 'var(--a,#fff)'],
    ['background', 'url(a;b)'],
  ]);
});

const sheet = (name, css) => ({ name, bytes: css.length, rules: parseRules(css) });

test('--same finds moved, changed and resized rules', () => {
  const before = [sheet('entry:index', '.a{color:red}.b{color:blue}')];
  assert.deepEqual(compareSame(before, [sheet('entry:index', '.a{color:red}.b{color:blue}')]), []);
  assert.equal(compareSame(before, [sheet('entry:index', '.b{color:blue}.a{color:red}')]).length, 1);
  assert.match(compareSame(before, [sheet('lazy:index', '.a{color:red}.b{color:blue}')])[0], /chunks differ/);
});

test('--values allows value changes, custom properties and listed deletions only', () => {
  const before = [sheet('entry:index', ':root{--a:1}.a{color:#fff}.dark .a{color:#000}')];
  const after = [sheet('entry:index', ':root{--a:1;--paper:#fff}.a{color:var(--paper)}')];
  assert.deepEqual(compareValues(before, after, ['.dark .a']).problems, []);
  assert.equal(compareValues(before, after).problems.length, 1);
  const added = [sheet('entry:index', ':root{--a:1}.a{color:#fff;margin:0}.dark .a{color:#000}')];
  assert.match(compareValues(before, added).problems[0], /properties changed/);
  const reordered = [sheet('entry:index', ':root{--a:1}.a{margin:0;color:#fff}.dark .a{color:#000}')];
  const moved = [sheet('entry:index', ':root{--a:1}.a{color:var(--paper);margin:0}.dark .a{color:#000}')];
  assert.deepEqual(compareValues(reordered, moved).problems, []);
  const twice = [sheet('entry:index', '.a{margin:0;margin-top:1px;margin:2px}')];
  assert.match(compareValues(twice, [sheet('entry:index', '.a{margin-top:1px;margin:0;margin:2px}')]).problems[0], /properties changed/);
  const split = [sheet('entry:index', '.a{color:var(--a)}.b{color:var(--b)}')];
  assert.deepEqual(compareValues([sheet('entry:index', '.a,.b{color:red}')], split, ['.a,.b'], ['.a', '.b']).problems, []);
});

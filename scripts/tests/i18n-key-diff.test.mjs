import assert from 'node:assert/strict';
import { test } from 'node:test';
import { diffKeys, keysOf, summary } from '../i18n-key-diff.mjs';

test('keys are read from keys.ts, and a close match counts as a rename', () => {
  const source = 'export type TextKey =\n  | "Close tab"\n  | "Say \\"hi\\""\n  | "menu\\u0004Open";\n\nexport type PluralKey = never;\n';
  assert.deepEqual(keysOf(source), ['Close tab', 'Say "hi"']);
  const diff = diffKeys(['Close tab', 'Open the vault', 'Gone entirely'], ['Close tab', 'Open a vault', 'Brand new text']);
  assert.deepEqual(diff, { added: ['Brand new text'], removed: ['Gone entirely'], renamed: [['Open the vault', 'Open a vault']] });
  assert.match(summary(diff), /Probably renamed: translations are lost \(1\)/);
  assert.match(summary({ added: [], removed: [], renamed: [] }), /No keys added/);
});

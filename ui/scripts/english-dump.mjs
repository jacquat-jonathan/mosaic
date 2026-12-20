#!/usr/bin/env node
// Development only: proves that wrapping the interface's text in t() left English unchanged. It walks
// a UI build through the same states twice (before and after a change) and records, per state, the
// page's rendered text (innerText) and its accessibility tree (roles and accessible names). The two
// dumps must be identical.
//
// Usage (from the repository root):
//   node scripts/dev/style-snapshot.mjs build <dir>          a development build with the mock vault
//   node ui/scripts/english-dump.mjs dump <dir> <out.json>  walk it and write the dump
//   node ui/scripts/english-dump.mjs diff <a.json> <b.json> print every difference; exit 1 if any
// Set PW_CHROMIUM to a Chromium executable if Playwright's own browser is not installed.
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { serve, STATES as STYLE_STATES } from '../../scripts/dev/style-snapshot.mjs';

const ui = resolve(import.meta.dirname, '..');
const NOW = '2026-11-04T12:00:00Z';
const tab = (page, name) => page.getByRole('tab', { name, exact: true });
const open = (page, path) => page.evaluate((p) => window.__mosaic.useWorkspace.getState().open(p, { newTab: true }), path);
const settings = async (page, section) => {
  await open(page, 'mosaic:settings');
  await page.getByRole('navigation', { name: 'Settings sections', exact: true }).getByRole('button', { name: section, exact: true }).click();
  await page.waitForTimeout(300);
};
const escape = async (page) => {
  await page.keyboard.press('Escape');
  await page.waitForTimeout(200);
};

/** The states, in order: the style snapshot's, then more of the app. Each starts where the last left off. */
export const STATES = [
  ...STYLE_STATES.filter(([name]) => !name.startsWith('probe')),
  ['tree-menu', async (page) => {
    await page.evaluate(() => document.querySelector('.print-root [data-act="close"]')?.click());
    await page.locator('.print-root').waitFor({ state: 'detached' });
    // The print state left the Files sidebar open.
    await page.locator('.tree-row[data-path="Styles.md"]').click({ button: 'right' });
    await page.getByRole('menu').first().waitFor();
  }],
  ['new-note', async (page) => {
    await escape(page);
    await page.keyboard.press('Meta+n');
    await page.waitForTimeout(400);
  }],
  ['palette', async (page) => {
    await escape(page);
    await page.keyboard.press('Meta+p');
    await page.getByRole('dialog').first().waitFor();
  }],
  ['switcher', async (page) => {
    await escape(page);
    await page.keyboard.press('Meta+o');
    await page.getByRole('dialog').first().waitFor();
  }],
  ['tags', async (page) => {
    await escape(page);
    await tab(page, 'Find').click();
    await page.waitForTimeout(300);
  }],
  ['ai-chat', async (page) => {
    await tab(page, 'AI').click();
    await page.waitForTimeout(300);
  }],
  ['ai-automations', async (page) => {
    await page.getByRole('radio', { name: 'Automations', exact: true }).click();
    await page.waitForTimeout(300);
  }],
  ['workflows', async (page) => {
    await open(page, 'mosaic:workflows');
    await page.waitForTimeout(400);
  }],
  ['todo', async (page) => {
    await open(page, 'mosaic:todo');
    await page.waitForTimeout(400);
  }],
  ['graph', async (page) => {
    await open(page, 'mosaic:graph');
    await page.waitForTimeout(400);
  }],
  ['notifications', async (page) => {
    await open(page, 'mosaic:notifications');
    await page.waitForTimeout(400);
  }],
  ...['Appearance', 'Editor & files', 'Vault folders', 'Templates', 'Calendar & note links', 'Calendar accounts', 'Workspace', 'Connections & safety', 'Shortcuts', 'About & updates'].map(
    (section) => [`settings-${section}`, (page) => settings(page, section)],
  ),
];

/** Records what a person reads, and what assistive technology announces. */
async function snapshot(page) {
  // Until two readings agree: some views (the canvas) finish drawing a moment later.
  let last = await read(page);
  for (let k = 0; k < 20; k++) {
    await page.waitForTimeout(250);
    const next = await read(page);
    if (next.text === last.text && next.aria === last.aria) return next;
    last = next;
  }
  return last;
}

async function read(page) {
  // Timings ("2 results · 3 ms") differ from run to run.
  const steady = (s) => s.replace(/\b\d+ ms\b/g, 'N ms');
  const text = steady(await page.evaluate(() => document.body.innerText));
  const aria = steady(await page.locator('body').ariaSnapshot());
  return { text, aria };
}

async function dump(dir, out) {
  const require = createRequire(join(ui, 'package.json'));
  const { chromium } = require('@playwright/test');
  const browser = await chromium.launch({ executablePath: process.env.PW_CHROMIUM || undefined });
  const { server, url } = await serve(resolve(dir));
  const result = {};
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'en-US', timezoneId: 'UTC', reducedMotion: 'reduce' });
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    await page.clock.setFixedTime(new Date(NOW));
    await page.addInitScript(() => {
      if (!localStorage.getItem('mosaic:settings'))
        localStorage.setItem('mosaic:settings', JSON.stringify({ autoCheckUpdates: false, confirmTrash: false }));
    });
    await page.goto(url);
    for (const [name, setup] of STATES) {
      try {
        await setup(page);
        result[name] = await snapshot(page);
      } catch (error) {
        result[name] = { error: error.message.split('\n')[0] };
        if (process.env.DUMP_DEBUG) console.log(error.message);
      }
      console.log(`${name}: ${result[name].error ? `not reached (${result[name].error})` : 'recorded'}`);
    }
    for (const [name, query] of [['note-window', '?window=note&path=Welcome.md'], ['capture-window', '?window=capture']]) {
      const other = await context.newPage();
      await other.clock.setFixedTime(new Date(NOW));
      await other.goto(`${url}/${query}`);
      await other.waitForTimeout(1500);
      result[name] = await snapshot(other);
      await other.close();
      console.log(`${name}: recorded`);
    }
  } finally {
    await browser.close();
    server.close();
  }
  writeFileSync(out, `${JSON.stringify(result, null, 1)}\n`);
}

function diff(a, b) {
  const x = JSON.parse(readFileSync(a, 'utf8'));
  const y = JSON.parse(readFileSync(b, 'utf8'));
  let differences = 0;
  for (const state of new Set([...Object.keys(x), ...Object.keys(y)])) {
    for (const part of ['error', 'text', 'aria']) {
      const p = x[state]?.[part] ?? '';
      const q = y[state]?.[part] ?? '';
      if (p === q) continue;
      const pl = p.split('\n');
      const ql = q.split('\n');
      for (let i = 0; i < Math.max(pl.length, ql.length); i++)
        if (pl[i] !== ql[i]) {
          differences++;
          console.log(`${state} ${part} line ${i + 1}:\n  - ${pl[i] ?? '(none)'}\n  + ${ql[i] ?? '(none)'}`);
          break;
        }
    }
  }
  const reached = Object.values(y).filter((s) => !s.error).length;
  console.log(`english-dump: ${Object.keys(y).length} states (${reached} reached), ${differences} difference(s)`);
  return differences ? 1 : 0;
}

const [command, ...args] = process.argv.slice(2);
if (command === 'dump' && args[1]) await dump(args[0], args[1]);
else if (command === 'diff' && args[1]) process.exitCode = diff(args[0], args[1]);
else {
  console.error('Usage: english-dump.mjs dump <build-dir> <out.json> | diff <a.json> <b.json>');
  process.exitCode = 2;
}

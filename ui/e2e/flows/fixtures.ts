import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { test as base } from "../fixtures";

export { expect, openVaultByButton } from "../fixtures";

/**
 * The specs in this folder are the browser-coverage flows: CI runs exactly this folder against the
 * instrumented dev server (VITE_COVERAGE=true) and every other spec against a plain one, so every
 * spec here imports this `test`, and no spec elsewhere does. After each test it saves the page's
 * Istanbul counters for `pnpm --dir ui coverage report`.
 */
export const test = base.extend<{ coverage: undefined }>({
  // These flows open the vault through the welcome screen's button, as a person would.
  openVaultBy: "button",
  coverage: [
    async ({ page }, use) => {
      await use(undefined);
      if (process.env.VITE_COVERAGE !== "true") return;
      const coverage = await page.evaluate(
        () => (window as unknown as { __coverage__?: Record<string, unknown> }).__coverage__ ?? null,
      );
      if (!coverage) throw new Error("E2E coverage was requested, but the app was not instrumented");
      const directory = path.resolve(import.meta.dirname, "../../.nyc_output");
      await mkdir(directory, { recursive: true });
      await writeFile(path.join(directory, `e2e-${randomUUID()}.json`), JSON.stringify(coverage));
    },
    { auto: true },
  ],
});

import { defineConfig, devices } from "@playwright/test";

// UI flows against the dev server with its in-memory mock vault (no Tauri, no disk). Chrome uses
// the runner's installed browser; CI installs Playwright WebKit to approximate Mosaic's WKWebView.
export default defineConfig({
  testDir: "e2e",
  // Tests share no state (each gets its own page and in-page mock vault), so --shard splits by test
  // rather than by file and CI shards stay balanced as large spec files grow.
  fullyParallel: true,
  timeout: 30_000,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["line"], ["html", { open: "never" }]] : "list",
  use: {
    baseURL: "http://localhost:1440",
    headless: true,
    // Tests read the interface in English with US formatting, whatever the machine's language.
    locale: "en-US",
    // CI records only the retry of a failing test instead of every test; local runs have no
    // retries, so they keep recording and retain what fails.
    trace: process.env.CI ? "on-first-retry" : "retain-on-failure",
    screenshot: "only-on-failure",
    video: process.env.CI ? "on-first-retry" : "retain-on-failure",
  },
  projects: [
    { name: "chrome", use: { ...devices["Desktop Chrome"], channel: "chrome" } },
    // Mosaic uses WKWebView on macOS. Playwright WebKit is not identical, but catches the same
    // class of Safari/WebKit compatibility and layout mistakes much earlier than Chrome alone.
    // The accessibility scan (e2e/a11y.spec.ts) runs in Chrome only: axe's results don't depend on
    // the engine, and its baseline is recorded there.
    { name: "webkit", use: { ...devices["Desktop Safari"] }, testIgnore: ["**/a11y.spec.ts"] },
  ],
  webServer: {
    command: "pnpm exec vite --port 1440 --strictPort",
    url: "http://localhost:1440",
    reuseExistingServer: false,
    timeout: 60_000,
  },
});

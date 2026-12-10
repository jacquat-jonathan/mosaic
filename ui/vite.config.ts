/// <reference types="vitest/config" />
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import { transformAsync } from "@babel/core";
import babelIstanbul from "babel-plugin-istanbul";
import fs from "node:fs";
import path from "node:path";
import coveragePolicy from "../coverage-policy.json";

/**
 * Serves Excalidraw's fonts from the bundle instead of its default CDN (the app never touches the
 * network). Dev: middleware. Build: emitted as assets.
 */
function excalidrawFonts(): Plugin {
  const src = path.resolve(import.meta.dirname, "node_modules/@excalidraw/excalidraw/dist/prod/fonts");
  const files = (dir: string): string[] =>
    fs
      .readdirSync(dir, { withFileTypes: true })
      .flatMap((e) => (e.isDirectory() ? files(path.join(dir, e.name)) : [path.join(dir, e.name)]));
  return {
    name: "excalidraw-fonts",
    configureServer(server) {
      server.middlewares.use("/excalidraw-assets/fonts", (req, res, next) => {
        const file = path.join(src, decodeURIComponent((req.url ?? "").split("?")[0]));
        if (!file.startsWith(src) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) return next();
        res.setHeader("Content-Type", "font/woff2");
        fs.createReadStream(file).pipe(res);
      });
    },
    generateBundle() {
      for (const f of files(src)) {
        this.emitFile({
          type: "asset",
          fileName: `excalidraw-assets/fonts/${path.relative(src, f)}`,
          source: fs.readFileSync(f),
        });
      }
    },
  };
}

/** Instruments original TS/TSX before Vite creates different client and SSR transforms. */
function coverageInstrumentation(): Plugin {
  return {
    name: "mosaic:coverage",
    enforce: "pre",
    async transform(code, id) {
      if (process.env.VITE_COVERAGE !== "true") return;
      const filename = id.split("?", 1)[0];
      const sourceRoot = `${path.resolve(import.meta.dirname, "src")}${path.sep}`;
      if (
        !filename.startsWith(sourceRoot) ||
        !/\.[jt]sx?$/.test(filename) ||
        /\.test\.[jt]sx?$/.test(filename) ||
        filename.endsWith("/ipc/bindings.ts")
      )
        return;
      // Rollup allows null entries in `sources`, which Babel's input map type rejects. Copy the fields
      // by name: Rollup's SourceMap is a class, so spreading it does not carry them all.
      const inputMap = this.getCombinedSourcemap();
      const transformed = await transformAsync(code, {
        filename,
        babelrc: false,
        configFile: false,
        sourceMaps: true,
        inputSourceMap: {
          version: inputMap.version,
          file: inputMap.file ?? "",
          names: inputMap.names,
          mappings: inputMap.mappings,
          sources: inputMap.sources.map((source) => source ?? ""),
          sourcesContent: inputMap.sourcesContent?.map((content) => content ?? ""),
        },
        // Only .tsx and .jsx hold JSX: in a .ts file `<T>(x: T) => x` is a generic arrow function.
        parserOpts: { plugins: /x$/.test(filename) ? ["typescript", "jsx"] : ["typescript"] },
        plugins: [[babelIstanbul, { cwd: import.meta.dirname }]],
      });
      if (!transformed?.code) return;
      return { code: transformed.code, map: transformed.map ? JSON.stringify(transformed.map) : undefined };
    },
  };
}

// Tauri expects a fixed port and no browser auto-open.
export default defineConfig(({ command }) => ({
  plugins: [coverageInstrumentation(), react(), excalidrawFonts()],
  clearScreen: false,
  server: { port: 1420, strictPort: true },
  // Production builds emit hidden maps: the bundle check reads them, then `pnpm build` moves them out
  // of dist (and so out of the app) into dist-maps. The dev server and Vitest keep full maps, which
  // the coverage instrumentation above needs.
  build: {
    target: "safari15",
    outDir: "dist",
    sourcemap: command === "build" ? "hidden" : true,
    chunkSizeWarningLimit: 5000,
  },
  // e2e/ holds Playwright flows (pnpm e2e), not Vitest tests.
  test: {
    include: ["src/**/*.test.{ts,tsx}"],
    setupFiles: ["./test/coverage.ts"],
    coverage: {
      // Istanbul is shared with instrumented browser journeys so both suites merge against the
      // same statement, branch and function map instead of double-counting incompatible maps.
      provider: "istanbul",
      include: ["src/**/*.{ts,tsx}"],
      exclude: ["src/**/*.test.{ts,tsx}", "src/ipc/bindings.ts"],
      reporter: ["text", "json", "json-summary", "lcov", "html"],
      reportsDirectory: "coverage",
      // Direct `vitest --coverage` is unit-only, not the merged CI gate.
      thresholds: coveragePolicy.ui_unit,
    },
  },
}));

# Performance measurements

The `Performance report` workflow runs weekly (Saturday 03:17 UTC) or manually on macOS 15. It does not run in the release workflow or gate merges. Correctness failures fail the reporting job; noisy timing regressions are signals in its summary, not permission to skip correctness checks.

Hosted macOS runners are scarce. The schedule was Monday 05:23 UTC until December 2026, but GitHub started those runs 8 to 12 hours late, in the busiest hours, and three in a row failed because no runner was acquired. Saturday early UTC lands in hours when macOS jobs were observed to start at once, and even with that lag stays on a weekend day; the lag and the quiet hours are observations, not guarantees. A run whose measurement job never got a runner (cancelled with zero steps) is re-run automatically by [rerun-unacquired.yml](../.github/workflows/rerun-unacquired.yml), up to its third attempt; a measurement that really failed is never re-run. When a scheduled run fails and no report has succeeded for 13 days (two missed weeks), its Linux **Recent successful report** job fails too, so the failed scheduled run sends GitHub's failure notification. That job is re-run with the measurement, so each attempt checks again: the alert goes out on the first stale attempt, and a later attempt that measures successfully resets the 13 days. With weekly runs, one missed week leaves about six days of margin below the limit. Two missed weeks exceed it by one day minus GitHub's start lag and the re-run attempts (about 50 minutes for three): with the observed lag of up to 12 hours, about 11 hours remain, so the alert still goes out on the second missed week. If all three attempts miss a runner, re-run the workflow when macOS runners are free. It retains raw samples, logs, browser failure traces, source identity, tools, runner details and production chunk sizes for 90 days.

Run from the repository root with the documented development tools and installed Chrome:

```sh
pnpm install --frozen-lockfile
node --test scripts/performance/report.test.mjs
node scripts/performance/report.mjs core target/performance
pnpm --dir ui exec playwright test --config playwright.perf.config.ts
node scripts/performance/report.mjs native target/performance   # macOS with a graphical session; optional
node scripts/performance/report.mjs build
node scripts/performance/report.mjs report target/performance
node scripts/performance/report.mjs compare path/to/baseline/report.json target/performance/report.json
```

`MOSAIC_PERF_SAMPLES` chooses 5–30 independent core repetitions (default five). Browser fixtures use five repetitions after setup. Use an isolated `CARGO_TARGET_DIR` when other worktrees are being tested. Compilation, fixture generation and initial browser setup are excluded from timings. Core runs serialize the benchmark tests to avoid timing one workload against another. They use release optimization and fresh temporary vault/database directories; no real vault or desktop app is opened. `scripts/bench.sh` remains usable on its own, with its historical one-second search assertion. The reporter sets `MOSAIC_PERF_REPORT=1` to collect that timing without imposing the historical wall-clock gate.

## What is measured

| Measurement | Fixture and correctness requirement |
|---|---|
| Cold index | Empty database, 5,000 notes in 50 folders, deterministic text and links; search returns results. Cold means database-empty, not an OS cache flush. |
| Warm index | Same unchanged vault/database after the cold sync. |
| Search | 20 queries per repetition over the same 5,000-note database; result count remains stable. |
| Burst index | Change 100 notes then sync; all 100 changed notes must be searchable. |
| Concurrent indexers | Two independent SQLite connections, 20 edit/sync rounds each; both final edits must survive. This models app/CLI contention but is not a two-process desktop measurement. |
| Large vault | `large` profile in `fixture.json`: 20,000 and 50,000 notes in 200 folders, two links each, a tag and a tag nested under it (`#tag3/sub4`), an alias on every tenth (`crates/mosaic-core/tests/perf_large.rs`). After an untimed sync it times what a tree refresh asks for (`files.list("", true)`, `aliases()`, `unfinished_renames()`), `tags()` (the Tags pane reloads it on every vault revision; a parent tag counts its nested tags' notes), `backlinks` right after a save (which rebuilds the cached link-resolution set) and again warm, `link_graph()`, one `query`, and a tag rename: its preview (one pass over the index for the notes that carry `#tag3` or a tag nested under it, a twentieth of the vault, then only those are read) and the rename itself (those notes written through the normal write path, each with its history version and index update). Results are checked (entry, alias, tag, row and renamed-note counts). About 10 s per repetition for both sizes. |
| External edit to screen | Headless Chrome + Vite + mock IPC, 1,000-note fixture; externally changed text must appear in the real editor. Includes event debounce, rendering and driver-observation overhead. |
| Burst to screen | 50 mock writes/events, then updated editor text; same 1,000-note fixture. |
| Vault switch | Leave for an empty mock vault (not timed), then await full activation of the 1,000-note vault and its visible tree. Each mock vault keeps its own files, as in the app. No native disk/IPC cost is claimed. |
| Bundle | Actual production JS/CSS files, per-chunk bytes/gzip bytes plus totals. Gzip is a consistent comparison measure, not the desktop's delivery transport. |
| Entry | `bundle.entry_js` and `bundle.entry_css`: the bytes `index.html` loads before the window can show anything (its script, module preloads and stylesheets), the same sum `scripts/check-ui-bundle.mjs` holds to a budget on every build. |
| Packaged launch | `native` profile in `fixture.json`: a release-profile smoke bundle (real WKWebView, command router and index) launched five times on a temporary vault of 20,000 generated notes in 200 folders, after one untimed launch that builds the index. `native.launch_to_ui_start` is process start to the frontend's first script; `native.launch_to_tree_20000` is process start to the file tree having rows. Each launch must restore the vault and report all 20,000 notes indexed, or the stage fails instead of timing a partial index. |
| Packaged memory | `native.app_rss_20000` and `native.webkit_rss_20000`: resident memory of the app process and of the WebKit helper processes that appeared during that launch, two seconds after the tree is ready and the index complete. |

`fixture.json` versions the workloads. Each collection stage records source/workload identity; final reporting refuses mixed or stale core, browser, and production-build stages. The core collector records the Rust version from the benchmark shell, and build metadata records the actual Node/pnpm versions. Every report stores raw values and count/min/median/p95/max, fixture parameters, benchmark source hashes, source commit and dirty diff hash, OS/CPU/memory/image and exact Rust/Node/pnpm/Chrome versions. A dirty local report is calibration evidence only, not an immutable shipping-commit claim. The initial local report in `docs/performance/local-baseline.json` was collected with the hardened reporter and serialized core workloads. It is dirty-worktree calibration evidence, requiring explicit `--allow-dirty` for comparisons; CI will establish its own clean reference. Other architecture work could be running; it establishes an executable baseline, not a promised end-user latency.

A first local run (Linux cloud container, release build, other work running; calibration only, not a baseline) measured at 20,000 / 50,000 notes: recursive list 46 / 125 ms, aliases 3 / 5 ms, backlinks right after a save 16 / 53 ms against 0.06 ms warm, link graph 61 / 206 ms, query 34 / 110 ms. Tags with nested tags, added later, took about 8 / 21 ms (20–23 ms across runs) (the exact-tag query it replaced took 9 / 26 ms on the same vault). A tag rename, added later (same container, other builds running): the preview of 1,000 / 2,500 notes took 22 / 62 ms, and renaming them 1.6 / 4.5 s, about 1.7 ms a note, nearly all of it the write path every save takes (the file, its kept version, the index). Every tree refresh pays the list, so at 50,000 notes it costs about an eighth of a second before the UI builds its tree; the first link lookup after each save pays the rebuild. These are the places to look if the weekly macOS numbers agree.

## Packaged launch and memory

`report.mjs native OUTPUT_DIR` runs `scripts/native-smoke.sh --performance` (see [NATIVE_SMOKE.md](NATIVE_SMOKE.md)), then stores the launches in `OUTPUT_DIR/native.json` with the same source identity as the other stages. Run it before `build`: packaging rebuilds `ui/dist` with the smoke flag, and the report must describe the ordinary bundle. The stage is optional. Without it (no Mac, no graphical session, or a failed stage in the weekly run, which is `continue-on-error` with its own 40-minute limit) the report has no `native.*` rows and its notes say so; the comparator then lists those metrics as missing rather than passing them.

Read the numbers for what they are:

- **Launch times start in the harness**, just before it starts the app's executable, and end at marks the product sets itself (`ui/src/perfMarks.ts`: `mosaic:ui-start` in `main.tsx`, `mosaic:tree-ready` when the file tree first has rows). They include process start, WKWebView creation, loading the entry bundle, restoring the vault and the first tree build. "Tree ready" is the tree's rows being committed to the DOM, not a painted frame. The harness starts the executable directly, so LaunchServices and Gatekeeper costs of a first launch from Finder are not included, and files are warm in the OS cache after the untimed launch.
- **Memory is resident set size from `ps`**, which counts shared pages in every process that maps them: compare a metric with its own history, don't add the two rows up as "the app's memory". WebKit helpers are attributed by appearing during the launch; when that fails in any launch, the WebKit row is left out and the notes say so.
- **The bundle is the smoke bundle** (test-only `native-smoke` feature and identifier), built with the release profile so Rust is optimized as shipped. It is not the signed universal release.
- The pull-request smoke job runs the same measurement once on 200 notes with a debug build, to prove the mechanism works; those numbers are not reported.

## Budgets that gate merges

Two sizes are exact and free of runner noise, so they are checked on every pull request instead of being weekly signals:

- **MCP tool list.** `the_tool_list_stays_within_its_context_budget` (`crates/mosaic-cli/tests/mcp.rs`) sums what a client puts in the model's context for every tool (name, description and input schema as compact JSON; 90,310 bytes for 112 tools when the budget was set; 91,773 for 113 since partial reads and `read_files`) and fails above `TOOL_LIST_BUDGET_BYTES`, naming the five largest tools. It also fails when the list falls more than 10% below the budget, so a saving is locked in by lowering the budget in the same change. `mosaic mcp --tools` lets a client list one group instead of everything (`notes`: 33,825 bytes).
- **UI entry.** `scripts/check-ui-bundle.mjs` fails a production build whose entry JavaScript or CSS is over `ENTRY_BUDGET` ([BUILD_INPUTS.md](BUILD_INPUTS.md)).

Raise either limit only in a change that says what the extra bytes buy.

**Slow tool calls** are a signal from real use, not a check. The MCP server times every tool call (`call_tool` in `crates/mosaic-cli/src/mcp.rs`) and writes those of a second or more to the diagnostics log (`~/Library/Logs/Mosaic/mosaic.log`, code `slow_tool`): the tool's name, the milliseconds and whether it failed, never arguments or results. `MOSAIC_LOG_TOOL_CALLS=1` records every call (`tool_call`), for measuring a session. The command line's `mosaic call` and the commands built on tools go through the same server, so they are timed too. `mosaic doctor` counts the slow calls in the log.

## Budgets and comparisons

The comparator refuses different fixture/runner/tool/workload fingerprints and records missing metrics instead of silently passing them. Workload fingerprints include only the marked core benchmark bodies plus browser/harness files, so changing application code does not invalidate an otherwise comparable experiment. Raw sample counts and reported statistics are validated before comparison. Dirty reports require an explicit `--allow-dirty` opt-in for local calibration; scheduled CI never uses it. Timing signals require at least five samples in each report. A provisional signal is a median **or p95** increase over 25% and over 5 ms (bundle bytes: over 25% and 1 KiB). These are investigation triggers, not calibrated product SLAs. Small differences below those absolute margins are not meaningful on shared runners. `--strict` is available for a deliberately controlled experiment and also rejects missing/new metrics or insufficient samples; CI does not use it. Regression tests prove a doubled latency produces a signal, noise does not, incompatible runs are rejected, and dropped metrics are visible.

The workflow compares against the last successful main reference run only when fingerprints match. A changed runner image or tool version starts a separate baseline; comparison failure is visible without invalidating the new measurements. Download an older compatible artifact for longer-term comparison. Before introducing blocking budgets, retain at least ten compatible reference runs, inspect variance/outliers, choose per-metric thresholds from those distributions, and review the policy change. Do not optimize viewer loading or refresh traversal based on one run. No production optimization is included here because no bottleneck has been established.

When integrating build-input improvement 12, make this workflow consume its shared tool pins too; the report already captures actual tool versions and rejects cross-version comparisons. Packaged startup timings come from improvement 09's native harness under their own `native` profile; the browser fixture must never be relabelled as WKWebView.

import { test } from "node:test";
import assert from "node:assert/strict";
import { compare, distribution, workloadFingerprint, validateCoreSamples, requireSameSource, largeMetrics, nativeSamples, nativeNotes } from "./report.mjs";
const report = (values) => ({
  schema: 2,
  source: { dirty: false },
  workload: "same-workload",
  compatibility: "same-runner-and-fixture",
  metrics: { search: { unit: "ms", ...distribution(values) } },
});
test("deliberate slowdown is detected without making ordinary noise a gate", () => {
  const baseline = report([20, 21, 19, 20, 22]);
  assert.equal(compare(baseline, report([40, 42, 38, 40, 44]))[0].status, "regression signal");
  assert.equal(compare(baseline, report([21, 22, 20, 21, 23]))[0].status, "within provisional budget");
  assert.equal(compare(baseline, report([40]))[0].status, "insufficient samples");
});
test("incomparable runs, dropped metrics and invalid samples cannot silently pass", () => {
  const baseline = report([1, 2, 3, 4, 5]);
  assert.throws(() => compare(baseline, { ...baseline, compatibility: "other-cpu" }), /Incompatible/);
  assert.equal(compare(baseline, { ...baseline, metrics: {} })[0].status, "missing");
  assert.throws(() => distribution([]));
  assert.throws(() => distribution([NaN]));
  assert.throws(() => distribution([-1]));
});

test("distribution uses a conventional median and nearest-rank p95", () => {
  assert.equal(distribution([4, 1, 3, 2]).median, 2.5);
  assert.equal(distribution([4, 1, 3, 2]).p95, 4);
});

test("dirty calibration and changed workloads need explicit handling", () => {
  const baseline = report([20, 21, 19, 20, 22]);
  const dirty = { ...baseline, source: { dirty: true } };
  assert.throws(() => compare(baseline, dirty), /Dirty reports/);
  assert.equal(compare(baseline, dirty, { allowDirty: true })[0].status, "within provisional budget");
  assert.throws(() => compare(baseline, { ...baseline, workload: "changed fixture code" }), /Incompatible/);
  const core = `production A
// PERFORMANCE WORKLOAD BEGIN search
search 5000 notes
// PERFORMANCE WORKLOAD END search
// PERFORMANCE WORKLOAD BEGIN concurrent
2 indexers
// PERFORMANCE WORKLOAD END concurrent`;
  assert.equal(workloadFingerprint(core, {}), workloadFingerprint(core.replace("production A", "production B"), {}));
  assert.notEqual(workloadFingerprint(core, {}), workloadFingerprint(core.replace("5000", "1000"), {}));
  assert.notEqual(workloadFingerprint(core, {}), workloadFingerprint(core, { browser: "changed" }));
  assert.throws(() => workloadFingerprint("", {}), /markers/);
});
test("invalid artifact statistics cannot masquerade as within budget", () => {
  const baseline = report([20, 21, 19, 20, 22]);
  for (const patch of [{ median: null }, { p95: -1 }, { count: 1000 }, { samples: [] }, { unit: "seconds" }]) {
    const bad = structuredClone(baseline);
    Object.assign(bad.metrics.search, patch);
    assert.throws(() => compare(baseline, bad), /Invalid/);
  }
});

test("missing or duplicated core metrics cannot hide behind a correct total count", () => {
  const samples = Array.from({ length: 5 }, (_, repetition) => [
    ...["core.cold_index_5000", "core.warm_index_5000", "core.burst_100_sync", "core.concurrent_indexers_5000_40_edits"].map((name) => ({ name, unit: "ms", value: 1, repetition })),
    ...Array.from({ length: 20 }, () => ({ name: "core.search_5000", unit: "ms", value: 1, repetition })),
    ...largeMetrics.flatMap((metric) => [20000, 50000].map((notes) => ({ name: `core.${metric}_${notes}`, unit: "ms", value: 1, repetition }))),
  ]).flat();
  validateCoreSamples(samples, 5);
  // The large profile is required too: a run without the 50,000-note vault is incomplete.
  assert.throws(() => validateCoreSamples(samples.filter((s) => s.name !== "core.link_graph_50000"), 5), /Missing core/);
  const bad = structuredClone(samples);
  bad[0] = { ...bad[1] };
  assert.throws(() => validateCoreSamples(bad, 5), /Missing core/);
  assert.throws(() => validateCoreSamples(samples.slice(1), 5), /Missing core/);
});

test("mixed or missing stage provenance is rejected", () => {
  const identity = { commit: "abc", diffSha256: "def", workload: "ghi" };
  requireSameSource(identity, { ...identity });
  assert.throws(() => requireSameSource(undefined, identity), /identity/);
  assert.throws(() => requireSameSource(identity, { ...identity, diffSha256: "new edits" }), /identity/);
  assert.throws(() => requireSameSource(identity, { ...identity, workload: "new benchmark" }), /identity/);
});

test("packaged launch samples must be the fixture's workload on a complete index", () => {
  const profile = { notes: 20000, launches: 2 };
  const launch = (patch = {}) => ({ launch_to_ui_start_ms: 410.5, launch_to_tree_ms: 980, app_rss_bytes: 150_000_000, webkit_rss_bytes: 300_000_000, indexed_notes: 20000, ...patch });
  const measured = (...launches) => ({ notes: 20000, launches });
  const { samples, webkitAttributed } = nativeSamples(measured(launch(), launch({ launch_to_tree_ms: 1010 })), profile);
  assert.equal(webkitAttributed, true);
  assert.deepEqual(samples.filter((s) => s.name === "native.launch_to_tree_20000"), [
    { name: "native.launch_to_tree_20000", unit: "ms", value: 980, repetition: 0 },
    { name: "native.launch_to_tree_20000", unit: "ms", value: 1010, repetition: 1 },
  ]);
  assert.deepEqual([...new Set(samples.map((s) => `${s.name} ${s.unit}`))], [
    "native.launch_to_ui_start ms", "native.launch_to_tree_20000 ms", "native.app_rss_20000 bytes", "native.webkit_rss_20000 bytes",
  ]);
  // Another vault size, too few launches or a partial index is another workload, not a sample.
  assert.throws(() => nativeSamples({ notes: 200, launches: [launch(), launch()] }, profile), /do not match/);
  assert.throws(() => nativeSamples(measured(launch()), profile), /do not match/);
  assert.throws(() => nativeSamples(undefined, profile), /do not match/);
  assert.throws(() => nativeSamples(measured(launch(), launch({ indexed_notes: 19999 })), profile), /incomplete index/);
  for (const patch of [{ launch_to_tree_ms: undefined }, { launch_to_ui_start_ms: NaN }, { app_rss_bytes: 0 }, { launch_to_tree_ms: -1 }])
    assert.throws(() => nativeSamples(measured(launch(), launch(patch)), profile), /Invalid native measurement/);
});

test("helper memory that was not attributed is left out and said so, like a missing native stage", () => {
  const profile = { notes: 20000, launches: 2 };
  const launch = (webkit_rss_bytes) => ({ launch_to_ui_start_ms: 400, launch_to_tree_ms: 900, app_rss_bytes: 150_000_000, webkit_rss_bytes, indexed_notes: 20000 });
  const partial = nativeSamples({ notes: 20000, launches: [launch(300_000_000), launch(0)] }, profile);
  assert.equal(partial.webkitAttributed, false);
  assert.ok(!partial.samples.some((s) => s.name.startsWith("native.webkit_rss")));
  assert.equal(partial.samples.length, 6);
  assert.match(nativeNotes(partial, profile).join("\n"), /WebKit helper memory could not be attributed/);
  assert.match(nativeNotes({ webkitAttributed: true }, profile)[0], /20000 generated notes/);
  assert.equal(nativeNotes({ webkitAttributed: true }, profile).length, 1);
  assert.deepEqual(nativeNotes(null, profile), ["Native launch stage missing: this report has no packaged launch time or memory."]);
});

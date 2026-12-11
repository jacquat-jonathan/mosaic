// Fails when the weekly performance report has not succeeded recently. A macOS job that never gets
// a runner is cancelled with zero steps; the run then concludes `failure` (as the 23 Nov to 7 Dec
// 2026 runs did) and rerun-unacquired.yml re-runs it, but a failure caused only by runners says
// nothing about how long reports have been missing. This job says so once none succeeded for 13 days.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
export const maxAgeDays = 13; // two missed weekly runs
/** Days since the newest successful run, or Infinity when there is none. */
export function daysSinceSuccess(runs, now = new Date()) {
  const times = runs.filter(r => r.conclusion === 'success').map(r => Date.parse(r.updated_at)).filter(Number.isFinite);
  return times.length ? (now.getTime() - Math.max(...times)) / 86_400_000 : Infinity;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const repo = process.env.GH_REPO;
  assert.match(repo ?? '', /^[\w.-]+\/[\w.-]+$/, 'GH_REPO must be owner/repository');
  const data = JSON.parse(execFileSync('gh', ['api', `repos/${repo}/actions/workflows/performance.yml/runs?branch=main&status=success&per_page=1`], { encoding: 'utf8' }));
  const days = daysSinceSuccess(data.workflow_runs);
  if (days > maxAgeDays) {
    console.log(`::error::No successful performance report for ${Number.isFinite(days) ? Math.floor(days) + ' days' : 'ever'}; hosted macOS runners may not have been acquired. Re-run the workflow.`);
    process.exit(1);
  }
  console.log(`Last successful performance report: ${days.toFixed(1)} days ago.`);
}

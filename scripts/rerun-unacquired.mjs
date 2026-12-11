// Re-runs a failed Check or Performance report run once a hosted runner was never acquired for one
// of its jobs: GitHub cancels such a job after about 15 minutes with zero steps, and the jobs that
// report on it then fail. Real failures are never retried: a run is re-run only when every
// unsuccessful job either never started or is a gate of that workflow that only reports on the
// jobs it needs. A workflow not listed here is never re-run.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { basename } from 'node:path';
import { pathToFileURL } from 'node:url';
/** Per workflow file, the jobs that `needs` others; scripts/tests/ci-workflows.test.mjs keeps this in step. */
export const gateJobsByWorkflow = {
  'check.yml': ['UI coverage', 'Required checks', 'CI feedback'],
  'performance.yml': ['Recent successful report'],
};
export const maxAttempts = 3;
/** The gate jobs of the run's workflow (from its `path`), or undefined for a workflow not handled here. */
export function gateJobsFor(run) {
  const file = basename(String(run.path ?? '').split('@')[0]);
  return Object.hasOwn(gateJobsByWorkflow, file) ? gateJobsByWorkflow[file] : undefined;
}
/** Returns the jobs that were never acquired when the run should be re-run, else an empty list. */
export function unacquiredJobs(run, jobs) {
  const gates = gateJobsFor(run);
  if (!gates || run.conclusion !== 'failure' || !(run.run_attempt < maxAttempts)) return [];
  const unsuccessful = jobs.filter(job => !['success', 'skipped'].includes(job.conclusion));
  const unacquired = unsuccessful.filter(job => job.status === 'completed' && !job.steps?.length);
  const explained = unsuccessful.every(job => unacquired.includes(job) || gates.includes(job.name));
  return explained ? unacquired : [];
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [id] = process.argv.slice(2), repo = process.env.GH_REPO;
  assert.match(id ?? '', /^\d+$/, 'Usage: rerun-unacquired.mjs RUN_ID');
  assert.match(repo ?? '', /^[\w.-]+\/[\w.-]+$/, 'GH_REPO must be owner/repository');
  const gh = (...args) => JSON.parse(execFileSync('gh', ['api', ...args], { encoding: 'utf8' }) || 'null');
  const run = gh(`repos/${repo}/actions/runs/${id}`);
  const label = `${run.name} run ${id} attempt ${run.run_attempt}`;
  if (!gateJobsFor(run)) { console.log(`${label}: workflow ${run.path} is not handled; nothing to re-run.`); process.exit(0); }
  const jobs = [];
  for (let page = 1; page <= 10; page++) {
    const data = gh(`repos/${repo}/actions/runs/${id}/attempts/${run.run_attempt}/jobs?per_page=100&page=${page}`);
    jobs.push(...data.jobs);
    if (jobs.length >= data.total_count || !data.jobs.length) break;
  }
  const rerun = unacquiredJobs(run, jobs);
  if (!rerun.length) { console.log(`${label}: nothing to re-run.`); process.exit(0); }
  console.log(`${label}: no runner for ${rerun.map(j => j.name).join(', ')}; re-running failed jobs.`);
  gh('-X', 'POST', `repos/${repo}/actions/runs/${id}/rerun-failed-jobs`);
}

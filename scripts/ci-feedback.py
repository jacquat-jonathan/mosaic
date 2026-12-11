#!/usr/bin/env python3
"""Record observed job timings/cache evidence; never infer cold/warm from run order."""
import argparse
from datetime import datetime
import http.client
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

API = 'https://api.github.com'
# Terminal colour codes: GitHub keeps them in job logs (step headers, coloured tool output).
ANSI = re.compile(r'\x1b\[[0-9;?]*[ -/]*[@-~]')
# Bounds on waiting, so this diagnostic step takes seconds, not minutes: retry pauses over the
# whole run, the timeout of one log request, and the time after which no further log is fetched.
RETRY_PAUSE_BUDGET = 30
LOG_TIMEOUT = 20
LOG_DEADLINE = 60
_pause_budget = [RETRY_PAUSE_BUDGET]


def plain(log):
    return None if log is None else ANSI.sub('', log)


def seconds(start, end):
    if not start or not end or end.startswith('0001-'):
        return None
    return max(0, (datetime.fromisoformat(end.replace('Z', '+00:00')) -
                   datetime.fromisoformat(start.replace('Z', '+00:00'))).total_seconds())


def cache_evidence(log):
    log = plain(log) or ''
    hits = sorted(set(re.findall(r'(?:Cache hit for:|Cache restored successfully|Restored from cache key)[^\r\n]*', log)))
    misses = sorted(set(re.findall(r'(?:Cache not found|No cache found|No cache found for)[^\r\n]*', log)))
    return {'classification': 'mixed' if hits and misses else 'warm' if hits else 'cold' if misses else 'unknown',
            'hits': hits, 'misses': misses}


def summarize_job(job, log):
    retries = sorted(set(re.findall(r'\[\d+/\d+\].*\(retry #\d+\)', plain(log) or '')))
    return {'name': job['name'], 'id': job['id'], 'conclusion': job['conclusion'],
            'runner_name': job.get('runner_name'), 'labels': job.get('labels', []),
            'duration_seconds': seconds(job.get('started_at'), job.get('completed_at')),
            'cache': cache_evidence(log),
            'observed_test_retry_lines': retries, 'logs_available': log is not None,
            'steps': [{'name': step['name'], 'conclusion': step.get('conclusion'),
                       'duration_seconds': seconds(step.get('started_at'), step.get('completed_at'))}
                      for step in job.get('steps', [])]}


def transient(stderr):
    """False for answers a retry will not change: a 4xx other than rate limiting, or gh refusing output."""
    return not re.search(r'HTTP 4(?!29)\d\d|escape sequences', stderr or '')


def gh(*args, attempts=3):
    """Calls the GitHub API, retrying transient failures with a growing pause within the run's pause budget."""
    for attempt in range(1, attempts + 1):
        try:
            return subprocess.check_output(['gh', 'api', *args], text=True, stderr=subprocess.PIPE)
        except subprocess.CalledProcessError as error:
            sys.stderr.write(error.stderr or '')
            pause = 5 * attempt
            if attempt == attempts or not transient(error.stderr) or pause > _pause_budget[0]:
                raise
            _pause_budget[0] -= pause
            time.sleep(pause)


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def job_log(repo, job_id, token, api=API, timeout=LOG_TIMEOUT):
    """Downloads a job's log without gh, whose newer versions refuse to print logs with colour codes.

    The API answers with a redirect to a short-lived download URL: the token is sent to the API only,
    never to that URL. No retry: a missing log is reported, not waited for."""
    request = urllib.request.Request(f'{api}/repos/{repo}/actions/jobs/{job_id}/logs', headers={
        'Authorization': f'Bearer {token}', 'Accept': 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'mosaic-ci-feedback'})
    try:
        with urllib.request.build_opener(_NoRedirect).open(request, timeout=timeout) as response:
            return response.read().decode('utf-8', 'replace')
    except urllib.error.HTTPError as error:
        if error.code not in (301, 302, 303, 307, 308):
            raise
        location = error.headers.get('Location', '')
    if urllib.parse.urlsplit(location).scheme not in ('https', 'http'):
        raise ValueError(f'unexpected log redirect for job {job_id}')
    download = urllib.request.Request(location, headers={'User-Agent': 'mosaic-ci-feedback'})
    with urllib.request.urlopen(download, timeout=timeout) as response:
        return response.read().decode('utf-8', 'replace')


def api_token():
    token = os.environ.get('GH_TOKEN') or os.environ.get('GITHUB_TOKEN')
    if token:
        return token
    try:
        return subprocess.check_output(['gh', 'auth', 'token'], text=True, stderr=subprocess.DEVNULL).strip() or None
    except (OSError, subprocess.CalledProcessError):
        return None


def markdown(report):
    lines = ['## CI timing and failure evidence', '',
             f'Run [{report["run_id"]}]({report["url"]}), attempt {report["attempt"]}, source `{report["source"]}`.', '',
             'Cache class comes only from retained log evidence; unknown is not cold. '
             'Job duration includes setup and excludes queue time. Retries shown are observed runner lines, not a flake rate.', '',
             '| Job | Result | Seconds | Cache evidence | Observed test retries |', '| --- | --- | ---: | --- | ---: |']
    for job in report['jobs']:
        lines.append(f'| {job["name"]} | {job["conclusion"]} | {job["duration_seconds"]} | '
                     f'{job["cache"]["classification"]} | {len(job["observed_test_retry_lines"])} |')
    failed = [job for job in report['jobs'] if job['conclusion'] != 'success']
    if failed:
        lines += ['', '### Failure triage', '']
        for job in failed:
            steps = ', '.join(step['name'] for step in job['steps'] if step['conclusion'] == 'failure') or 'No failed step recorded; inspect runner/cancellation state'
            lines.append(f'- {job["name"]}: {steps}. [Job logs]({report["url"]}/job/{job["id"]}).')
        lines += ['', 'Inspect existing E2E trace/video/screenshot artifacts before changing retries. The aggregate coverage job intentionally fails when an input test job fails.']
    return '\n'.join(lines) + '\n'


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--repo', required=True)
    parser.add_argument('--run', required=True)
    parser.add_argument('--attempt', type=int)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    if not re.fullmatch(r'[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+', args.repo) or not args.run.isdecimal():
        raise SystemExit('Expected owner/repository and numeric run id')
    run = json.loads(gh(f'repos/{args.repo}/actions/runs/{args.run}'))
    attempt = args.attempt or run['run_attempt']
    pages = json.loads(gh('--paginate', '--slurp', f'repos/{args.repo}/actions/runs/{args.run}/attempts/{attempt}/jobs?per_page=100'))
    report = {'run_id': args.run, 'attempt': attempt, 'source': run['head_sha'], 'url': run['html_url'], 'jobs': []}
    token, deadline = api_token(), time.monotonic() + LOG_DEADLINE
    if not token:
        print('No GitHub token; job logs are not fetched.', file=sys.stderr)
    for job in (job for page in pages for job in page['jobs']):
        if job['status'] != 'completed' or job['name'] == 'CI feedback':
            continue
        log = None
        if token and time.monotonic() < deadline:
            try:
                log = job_log(args.repo, job['id'], token)
            except (OSError, ValueError, http.client.HTTPException) as error:  # URLError, HTTPError, timeouts; truncated reads
                print(f'No log for {job["name"]}: {error}', file=sys.stderr)
        report['jobs'].append(summarize_job(job, log))
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.with_suffix('.json').write_text(json.dumps(report, indent=2) + '\n')
    document = markdown(report)
    args.output.with_suffix('.md').write_text(document)
    if os.environ.get('GITHUB_STEP_SUMMARY'):
        with open(os.environ['GITHUB_STEP_SUMMARY'], 'a') as output:
            output.write(document)


if __name__ == '__main__':
    main()

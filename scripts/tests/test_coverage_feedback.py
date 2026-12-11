import importlib.util
import json
import os
from pathlib import Path
import subprocess
import shutil
import tempfile
import unittest
import unittest.mock
import urllib.error

ROOT = Path(__file__).resolve().parents[2]


def module(name):
    spec = importlib.util.spec_from_file_location(name, ROOT / 'scripts' / f'{name}.py')
    result = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(result)
    return result


coverage = module('coverage-report')
feedback = module('ci-feedback')
rebase = module('rebase-coverage-maps')


class CoverageFeedbackTests(unittest.TestCase):
    def test_source_paths_spaces_and_duplicate_records(self):
        root = Path('/checkout')
        data = 'SF:src/a b.ts\nDA:2,0\nDA:3,1\nend_of_record\nSF:/checkout/ui/src/a b.ts\nDA:2,4\nend_of_record\n'
        self.assertEqual(coverage.parse_lcov(data, root, root / 'ui'), {'ui/src/a b.ts': {2: 4, 3: 1}})
        with self.assertRaises(ValueError):
            coverage.parse_lcov('SF:../../secret\nDA:1,1', root, root / 'ui')

    def test_empty_and_zero_coverage_are_not_reported_as_full(self):
        for data in ['', 'SF:a.ts\nend_of_record', 'DA:1,1']:
            with self.assertRaises(ValueError):
                coverage.parse_lcov(data, Path('/checkout'), Path('/checkout'))
        files = coverage.parse_lcov('SF:a.ts\nDA:1,0\nend_of_record', Path('/checkout'), Path('/checkout'))
        report = coverage.summarize(files, {'a.ts': {1}, 'missing.ts': {1}}, {'Core': ['a.ts']})
        self.assertEqual(report['domains']['Core']['percent'], 0)
        self.assertIsNone(report['domains']['Other']['percent'])
        self.assertEqual(report['changed_files'][0]['uncovered'], [1])
        self.assertEqual(report['unmeasured_changed_files'], ['missing.ts'])

    def test_added_changed_deleted_lines_and_non_executable_lines(self):
        diff = '+++ b/ui/src/a b.ts\n@@ -1,2 +1,3 @@\n+x\ndiff --git a/new.ts b/new.ts\n+++ b/new.ts\n@@ -0,0 +1 @@\n+x\ndiff --git a/deleted.ts b/deleted.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-x\n'
        changed = coverage.changed_lines(diff)
        self.assertEqual(changed, {'ui/src/a b.ts': {1, 2, 3}, 'new.ts': {1}})
        report = coverage.summarize({'ui/src/a b.ts': {1: 1, 3: 0}}, changed, {})
        self.assertEqual(report['changed_files'][0]['total'], 2)
        self.assertEqual(report['changed_files'][0]['uncovered'], [3])


    def test_diff_source_headers_and_git_quoted_paths(self):
        # Real Git output: header-like added source must not redirect later hunks.
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            def git(*args):
                return subprocess.check_output(['git', *args], cwd=root, text=True)
            git('init', '-q'); git('config', 'user.name', 'Fixture'); git('config', 'user.email', 'fixture@example.invalid')
            names = ['real.ts', 'é file.ts', 'odd\vfile.ts']
            for name in names:
                (root / name).write_text('before\n' + 'unchanged\n' * 8 + 'last\n')
            git('add', '.'); git('commit', '-qm', 'base')
            for name in names:
                (root / name).write_text('++ b/not-a-path.ts\n' + 'unchanged\n' * 8 + 'changed\n')
            git('add', '.'); git('commit', '-qm', 'head')
            diff = git('-c', 'core.quotePath=false', 'diff', '--no-ext-diff', '--no-renames', '--unified=0', 'HEAD~1', 'HEAD', '--')
            self.assertEqual(coverage.changed_lines(diff), {name: {1, 10} for name in names})

    def test_deleted_hunk_has_no_changed_lines(self):
        self.assertEqual(coverage.changed_lines('+++ b/a.ts\n@@ -1,2 +0,0 @@'), {'a.ts': set()})

    def test_policy_preserves_floors_and_override_cannot_lower_gate(self):
        policy = json.loads((ROOT / 'coverage-policy.json').read_text())
        self.assertEqual(policy['ui_merged'], {'lines': 83, 'statements': 81, 'branches': 74, 'functions': 78})
        self.assertEqual(policy['rust']['lines'], 75)
        for override, success in [('82', False), ('nan', False), ('101', False), ('90', True)]:
            result = subprocess.run(['python3', str(ROOT / 'scripts/coverage-policy.py'), 'ui_merged', 'lines', 'TEST_FLOOR'], env={**os.environ, 'TEST_FLOOR': override}, capture_output=True)
            self.assertEqual(result.returncode == 0, success)

    def test_rejected_override_stops_shell_before_nyc_gate(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / 'ui/scripts').mkdir(parents=True)
            (root / 'ui/.nyc_output').mkdir()
            (root / 'scripts').mkdir()
            (root / 'bin').mkdir()
            for file in ['ui/scripts/coverage.sh', 'scripts/coverage-policy.py', 'scripts/coverage-report.py', 'scripts/rebase-coverage-maps.py', 'coverage-policy.json']:
                shutil.copyfile(ROOT / file, root / file)
            for layer in ['unit', 'e2e']:
                (root / f'ui/.nyc_output/{layer}-fixture.json').write_text('{}')
            fake = root / 'bin/pnpm'
            fake.write_text("#!/bin/sh\nif [ \"$3\" = report ]; then mkdir -p coverage; printf 'SF:src/a.ts\\nDA:1,1\\nend_of_record\\n' > coverage/lcov.info; else touch gate-ran; fi\n")
            fake.chmod(0o755)
            result = subprocess.run(['bash', 'ui/scripts/coverage.sh', 'report'], cwd=root,
                                    env={**os.environ, 'PATH': str(root / 'bin') + ':' + os.environ['PATH'],
                                         'MOSAIC_UI_COVERAGE_MIN': '1', 'COVERAGE_BASE_SHA': ''}, capture_output=True)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn(b'policy floor 83', result.stderr)
            self.assertFalse((root / 'ui/gate-ran').exists())

    def test_maps_from_another_runner_are_keyed_by_this_checkout(self):
        mac, linux = '/Users/runner/work/mosaic/mosaic/ui', '/home/runner/work/mosaic/mosaic/ui'
        def entry(root):
            return {'path': f'{root}/src/a.ts', 's': {'0': 1}, 'inputSourceMap': {'version': 3, 'sources': [f'{root}/src/a.ts']}}
        rebased, changed = rebase.rebase_map({f'{mac}/src/a.ts': entry(mac)}, linux)
        self.assertTrue(changed)
        self.assertEqual(rebased, {f'{linux}/src/a.ts': entry(linux)})
        local, changed = rebase.rebase_map({f'{linux}/src/a.ts': entry(linux)}, linux)
        self.assertFalse(changed)
        self.assertEqual(local, {f'{linux}/src/a.ts': entry(linux)})
        with self.assertRaises(ValueError):
            rebase.rebase_map({'/elsewhere/lib/a.ts': {'path': '/elsewhere/lib/a.ts'}}, linux)
        with self.assertRaises(ValueError):
            rebase.rebase_map({f'{mac}/src/a.ts': {}, f'{linux}/src/a.ts': {}}, linux)

    def test_rebase_cli_rewrites_only_foreign_maps(self):
        with tempfile.TemporaryDirectory() as directory:
            ui = Path(directory) / 'ui'
            output = ui / '.nyc_output'
            output.mkdir(parents=True)
            local = f'{{"{ui}/src/a.ts": {{"path": "{ui}/src/a.ts"}}}}'
            (output / 'unit-1.json').write_text(local)
            (output / 'e2e-1.json').write_text(json.dumps({'/Users/runner/work/m/m/ui/src/a.ts': {'path': '/Users/runner/work/m/m/ui/src/a.ts'}}))
            result = subprocess.run(['python3', str(ROOT / 'scripts/rebase-coverage-maps.py'), str(output), '--ui-root', str(ui)],
                                    capture_output=True, text=True, check=True)
            self.assertIn('Rebased 1 of 2', result.stdout)
            self.assertEqual((output / 'unit-1.json').read_text(), local)
            self.assertEqual(json.loads((output / 'e2e-1.json').read_text()), {f'{ui}/src/a.ts': {'path': f'{ui}/src/a.ts'}})

    def test_timing_cache_classes_and_missing_logs_are_explicit(self):
        for log, expected in [('Cache restored successfully', 'warm'), ('Cache not found for key x', 'cold'), ('Cache restored successfully\nCache not found', 'mixed'), ('', 'unknown'), (None, 'unknown')]:
            self.assertEqual(feedback.cache_evidence(log)['classification'], expected)
        job = {'name': 'UI', 'id': 1, 'conclusion': 'failure', 'started_at': '2026-11-06T00:00:00Z', 'completed_at': '2026-11-06T00:01:10Z', 'steps': []}
        summary = feedback.summarize_job(job, None)
        self.assertEqual(summary['duration_seconds'], 70)
        self.assertFalse(summary['logs_available'])
        self.assertEqual(summary['observed_test_retry_lines'], [])

    def test_github_api_calls_retry_transient_failures(self):
        calls, pauses = [], []
        def flaky(command, **kwargs):
            calls.append(command)
            if len(calls) < 3:
                raise subprocess.CalledProcessError(1, command, stderr='HTTP 502: Bad Gateway')
            return '{}'
        def failing(stderr):
            def call(command, **kwargs):
                calls.append(command)
                raise subprocess.CalledProcessError(1, command, stderr=stderr)
            return call
        with unittest.mock.patch.object(feedback, '_pause_budget', [30], create=True), \
                unittest.mock.patch.object(feedback.subprocess, 'check_output', flaky), \
                unittest.mock.patch.object(feedback.time, 'sleep', pauses.append):
            self.assertEqual(feedback.gh('repos/o/r/actions/runs/1'), '{}')
            self.assertEqual(len(calls), 3)
            self.assertEqual(pauses, [5, 10])
            calls.clear()
            with unittest.mock.patch.object(feedback.subprocess, 'check_output', failing('error connecting to api.github.com')):
                with self.assertRaises(subprocess.CalledProcessError):
                    feedback.gh('x')
            self.assertEqual(len(calls), 3)

    def test_answers_that_will_not_change_are_not_retried_and_pauses_are_bounded(self):
        calls, pauses = [], []
        def failing(stderr):
            def call(command, **kwargs):
                calls.append(command)
                raise subprocess.CalledProcessError(1, command, stderr=stderr)
            return call
        refusals = ['the response contains terminal escape sequences; pass --allow-escape-sequences to output it anyway',
                    'gh: Not Found (HTTP 404)', 'gh: Resource not accessible by integration (HTTP 403)']
        with unittest.mock.patch.object(feedback, '_pause_budget', [30], create=True), \
                unittest.mock.patch.object(feedback.time, 'sleep', pauses.append):
            for stderr in refusals:
                calls.clear()
                with unittest.mock.patch.object(feedback.subprocess, 'check_output', failing(stderr)):
                    with self.assertRaises(subprocess.CalledProcessError):
                        feedback.gh('repos/o/r/actions/jobs/1/logs')
                self.assertEqual(len(calls), 1, stderr)
            self.assertEqual(pauses, [])
            # Transient failures share one pause budget across the run: once spent, no more waiting.
            with unittest.mock.patch.object(feedback.subprocess, 'check_output', failing('HTTP 503')):
                for _ in range(5):
                    with self.assertRaises(subprocess.CalledProcessError):
                        feedback.gh('x')
            self.assertLessEqual(sum(pauses), 30)

    def test_colour_codes_in_logs_do_not_change_cache_or_retry_evidence(self):
        coloured = ('2026-12-11T09:11:16Z \x1b[36;1mbash scripts/check-toolchain.sh node\x1b[0m\n'
                    '2026-12-11T09:11:17Z \x1b[32mCache restored successfully\x1b[0m\n'
                    '2026-12-11T09:12:00Z \x1b[2m[5/127]\x1b[22m [webkit] \u203a e2e/a.spec.ts:3:1 \u203a opens \x1b[33m(retry #1)\x1b[39m\n'
                    '2026-12-11T09:13:00Z [5/127] [webkit] \u203a e2e/a.spec.ts:3:1 \u203a opens (retry #1)\n')
        self.assertEqual(feedback.cache_evidence(coloured), {'classification': 'warm', 'hits': ['Cache restored successfully'], 'misses': []})
        job = {'name': 'E2E', 'id': 1, 'conclusion': 'success', 'steps': []}
        summary = feedback.summarize_job(job, coloured)
        self.assertEqual(summary['observed_test_retry_lines'], ['[5/127] [webkit] \u203a e2e/a.spec.ts:3:1 \u203a opens (retry #1)'])
        self.assertTrue(summary['logs_available'])

    def test_job_logs_are_downloaded_without_gh_and_the_token_stays_with_the_api(self):
        import http.server
        import threading
        seen = {}
        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                seen[self.path] = self.headers.get('Authorization')
                if self.path == '/repos/o/r/actions/jobs/7/logs':
                    self.send_response(302)
                    self.send_header('Location', f'http://127.0.0.1:{self.server.server_port}/blob?sig=1')
                    self.end_headers()
                elif self.path.startswith('/blob'):
                    body = '\x1b[32mCache restored successfully\x1b[0m\n'.encode()
                    self.send_response(200)
                    self.send_header('Content-Length', str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                else:
                    self.send_response(404)
                    self.end_headers()
            def log_message(self, *args):
                pass
        server = http.server.HTTPServer(('127.0.0.1', 0), Handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        api = f'http://127.0.0.1:{server.server_port}'
        try:
            with unittest.mock.patch.dict(os.environ, {'no_proxy': '*', 'NO_PROXY': '*'}):
                log = feedback.job_log('o/r', 7, 'secret', api=api, timeout=5)
                self.assertEqual(feedback.cache_evidence(log)['classification'], 'warm')
                self.assertEqual(seen['/repos/o/r/actions/jobs/7/logs'], 'Bearer secret')
                self.assertIsNone(seen['/blob?sig=1'])
                with self.assertRaises(urllib.error.HTTPError):
                    feedback.job_log('o/r', 8, 'secret', api=api, timeout=5)
        finally:
            server.shutdown()
            server.server_close()

    def test_report_cli_fetches_logs_once_and_reports_missing_ones(self):
        jobs = [{'id': n, 'name': name, 'status': 'completed', 'conclusion': 'success', 'steps': []}
                for n, name in [(1, 'Rust'), (2, 'UI checks'), (3, 'CI feedback'), (4, 'E2E')]]
        def api(command, **kwargs):
            if '/logs' in command[-1]:
                raise subprocess.CalledProcessError(1, command, stderr='the response contains terminal escape sequences')
            if command[-1].endswith('/runs/9'):
                return json.dumps({'run_attempt': 1, 'head_sha': 'abc', 'html_url': 'https://example.invalid/run/9'})
            return json.dumps([{'jobs': jobs}])
        fetched, pauses = [], []
        def job_log(repo, job_id, token, **kwargs):
            fetched.append(job_id)
            if job_id == 2:
                raise urllib.error.URLError('timed out')
            if job_id == 4:
                raise feedback.http.client.IncompleteRead(b'')
            return '\x1b[32mCache not found for key x\x1b[0m'
        output = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, output)
        argv = ['ci-feedback.py', '--repo', 'o/r', '--run', '9', '--output', str(output / 'feedback')]
        with unittest.mock.patch.object(feedback.subprocess, 'check_output', api), \
                unittest.mock.patch.object(feedback, 'job_log', job_log), \
                unittest.mock.patch.object(feedback.time, 'sleep', pauses.append), \
                unittest.mock.patch.dict(os.environ, {'GH_TOKEN': 't', 'GITHUB_STEP_SUMMARY': ''}), \
                unittest.mock.patch.object(feedback.sys, 'argv', argv):
            feedback.main()
        report = json.loads((output / 'feedback.json').read_text())
        self.assertEqual(fetched, [1, 2, 4])
        self.assertEqual(pauses, [])
        self.assertEqual([(job['name'], job['logs_available'], job['cache']['classification']) for job in report['jobs']],
                         [('Rust', True, 'cold'), ('UI checks', False, 'unknown'), ('E2E', False, 'unknown')])

    def test_report_cli_uses_actual_git_diff_and_lcov(self):
        # Use a real repository diff to verify line identity; the production parser receives exactly this format.
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            def git(*args):
                return subprocess.check_output(['git', *args], cwd=root, text=True)
            git('init', '-q'); git('config', 'user.name', 'Fixture'); git('config', 'user.email', 'fixture@example.invalid')
            (root / 'a b.ts').write_text('first\nold\n')
            git('add', '.'); git('commit', '-qm', 'base')
            (root / 'a b.ts').write_text('first\nnew\nadded\n')
            git('add', '.'); git('commit', '-qm', 'head')
            diff = git('-c', 'core.quotePath=false', 'diff', '--no-ext-diff', '--no-renames', '--unified=0', 'HEAD~1', 'HEAD', '--')
            self.assertEqual(coverage.changed_lines(diff), {'a b.ts': {2, 3}})


if __name__ == '__main__':
    unittest.main()

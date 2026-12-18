"""The packaged smoke run's measurement helpers (scripts/native-smoke/measure.py)."""
import importlib.util, pathlib, tempfile, unittest

SOURCE = pathlib.Path(__file__).resolve().parents[1] / 'native-smoke' / 'measure.py'
spec = importlib.util.spec_from_file_location('native_measure', SOURCE)
measure = importlib.util.module_from_spec(spec)
spec.loader.exec_module(measure)


class GeneratedNotes(unittest.TestCase):
    def test_notes_are_deterministic_tagged_and_linked_to_existing_notes(self):
        with tempfile.TemporaryDirectory() as first, tempfile.TemporaryDirectory() as second:
            self.assertEqual(measure.generate_notes(pathlib.Path(first), 250), 250)
            measure.generate_notes(pathlib.Path(second), 250)
            notes = sorted(pathlib.Path(first).rglob('*.md'))
            self.assertEqual(len(notes), 250)
            # About 100 notes to a folder.
            self.assertEqual(sorted(p.name for p in (pathlib.Path(first) / 'Generated').iterdir()), ['folder-000', 'folder-001'])
            names = {p.stem for p in notes}
            for note in notes:
                text = note.read_text()
                # Once per note: the index's count of the tag is then the number of notes indexed.
                self.assertEqual(text.count(f'#{measure.TAG}'), 1)
                links = [part.split(']]')[0] for part in text.split('[[')[1:]]
                self.assertEqual(len(links), 2)
                self.assertTrue(set(links) <= names, links)
                self.assertEqual(text, (pathlib.Path(second) / note.relative_to(first)).read_text())

    def test_no_notes_and_one_note_work_and_a_negative_count_is_refused(self):
        with tempfile.TemporaryDirectory() as vault:
            self.assertEqual(measure.generate_notes(pathlib.Path(vault), 0), 0)
            self.assertEqual(list(pathlib.Path(vault).rglob('*.md')), [])
            self.assertEqual(measure.generate_notes(pathlib.Path(vault), 1), 1)
            self.assertIn('[[note-00000]]', (pathlib.Path(vault) / 'Generated/folder-000/note-00000.md').read_text())
            with self.assertRaises(ValueError): measure.generate_notes(pathlib.Path(vault), -1)

    def test_a_large_vault_keeps_to_200_folders(self):
        with tempfile.TemporaryDirectory() as vault:
            measure.generate_notes(pathlib.Path(vault), 20500)
            self.assertEqual(len(list((pathlib.Path(vault) / 'Generated').iterdir())), 200)
            self.assertEqual(len(list(pathlib.Path(vault).rglob('*.md'))), 20500)

    def test_the_warm_up_waits_for_the_index_and_timed_launches_do_not(self):
        self.assertEqual(measure.index_wait_seconds(20000, True), 460)
        self.assertEqual(measure.index_wait_seconds(200, True), 64)
        # Timed launches find the notes indexed: a long wait would only hide a cold index.
        self.assertEqual(measure.index_wait_seconds(20000, False), 30)
        self.assertEqual(measure.index_wait_seconds(0, False), 30)


class Reports(unittest.TestCase):
    def test_only_the_final_report_of_this_launch_is_accepted(self):
        self.assertTrue(measure.accept_report({'ok': True, 'launch': 'abc'}, 'abc'))
        # A failure is final too: the runner then reports it.
        self.assertTrue(measure.accept_report({'ok': False, 'launch': 'abc', 'error': 'x'}, 'abc'))
        # An earlier launch's report, still on disk.
        self.assertFalse(measure.accept_report({'ok': True, 'launch': 'old'}, 'abc'))
        # A progress report of this launch.
        self.assertFalse(measure.accept_report({'pending': True, 'launch': 'abc', 'checks': []}, 'abc'))
        # A report that names no launch, and a launch without a nonce.
        self.assertFalse(measure.accept_report({'ok': True}, 'abc'))
        self.assertFalse(measure.accept_report({'ok': True, 'launch': ''}, ''))
        for junk in (None, [], 'ok', {}): self.assertFalse(measure.accept_report(junk, 'abc'))

    def test_launch_times_come_from_the_spawn_time_and_the_page_marks(self):
        timings = {'timeOrigin': 1_000_400.0, 'uiStart': 250.5, 'bootDone': 600, 'treeReady': 900}
        self.assertEqual(measure.launch_sample(1_000_000.0, timings), {'launch_to_ui_start_ms': 650.5, 'launch_to_tree_ms': 1300.0})

    def test_missing_or_impossible_times_are_never_a_sample(self):
        good = {'timeOrigin': 1_000_400.0, 'uiStart': 250, 'treeReady': 900}
        for patch in ({'treeReady': None}, {'uiStart': None}, {'timeOrigin': None}, {'treeReady': float('nan')}, {'uiStart': True}, {'treeReady': '900'}):
            with self.assertRaises(ValueError, msg=patch): measure.launch_sample(1_000_000.0, {**good, **patch})
        with self.assertRaises(ValueError): measure.launch_sample(1_000_000.0, None)
        # The page can't start before the process, and the tree can't come before the script.
        with self.assertRaises(ValueError): measure.launch_sample(2_000_000.0, good)
        with self.assertRaises(ValueError): measure.launch_sample(1_000_000.0, {**good, 'treeReady': 100})


class Memory(unittest.TestCase):
    PS = '\n'.join([
        '  101   2048 /Applications/Safari.app/Contents/MacOS/Safari',
        '  202  40960 /System/Library/Frameworks/WebKit.framework/Versions/A/XPCServices/com.apple.WebKit.WebContent.xpc/Contents/MacOS/com.apple.WebKit.WebContent',
        '  303   8192 /System/Library/Frameworks/WebKit.framework/Versions/A/XPCServices/com.apple.WebKit.Networking.xpc/Contents/MacOS/com.apple.WebKit.Networking',
        '  404  10240 /tmp/Mosaic Native Smoke.app/Contents/MacOS/mosaic-app',
        'garbage line',
        '',
    ])

    def test_resident_size_is_read_in_bytes(self):
        self.assertEqual(measure.resident_bytes(' 123456\n'), 123456 * 1024)
        for bad in ('', '\n', '0', 'abc', '12 34'):
            with self.assertRaises(ValueError, msg=bad): measure.resident_bytes(bad)

    def test_webkit_helpers_are_found_by_name_whatever_the_path(self):
        self.assertEqual(measure.webkit_helpers(self.PS), {
            202: {'name': 'com.apple.WebKit.WebContent', 'bytes': 40960 * 1024},
            303: {'name': 'com.apple.WebKit.Networking', 'bytes': 8192 * 1024},
        })
        self.assertEqual(measure.webkit_helpers(''), {})

    def test_only_helpers_that_appeared_since_the_launch_are_counted(self):
        after = measure.webkit_helpers(self.PS)
        self.assertEqual(measure.helper_memory({202}, after), {'bytes': 8192 * 1024, 'processes': ['com.apple.WebKit.Networking']})
        self.assertEqual(measure.helper_memory(set(), after), {'bytes': 49152 * 1024, 'processes': ['com.apple.WebKit.Networking', 'com.apple.WebKit.WebContent']})
        # None found is recorded as zero, not an error: attribution is best effort.
        self.assertEqual(measure.helper_memory({202, 303}, after), {'bytes': 0, 'processes': []})


if __name__ == '__main__': unittest.main()

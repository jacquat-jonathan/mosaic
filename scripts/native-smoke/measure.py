"""Launch-time and memory measurement for the packaged smoke bundle (see docs/PERFORMANCE.md).

Everything here is plain data handling, so it is unit-tested on any platform
(scripts/tests/test_native_measure.py); run.py does the launching and calls `ps`.
"""
import math, pathlib

# Every generated note carries this tag. The index counts a tag once per note, so its count of this
# one is the number of generated notes indexed (ui/src/nativeSmoke.ts waits for it to reach `count`).
TAG = 'mosaicperf'
WORDS = ('alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf', 'hotel', 'india', 'juliet')


def generate_notes(vault: pathlib.Path, count: int) -> int:
    """Writes `count` deterministic notes under Generated/, about 100 to a folder (at most 200
    folders), each with the tag and two links to other generated notes. Returns `count`."""
    if count < 0: raise ValueError('The number of notes cannot be negative')
    folders = max(1, min(200, count // 100))
    for i in range(count):
        folder = vault / 'Generated' / f'folder-{i % folders:03}'
        folder.mkdir(parents=True, exist_ok=True)
        text = ' '.join(WORDS[(i + j) % len(WORDS)] for j in range(60))
        links = f'[[note-{(i + 1) % count:05}]] and [[note-{(i * 7 + 3) % count:05}]]'
        (folder / f'note-{i:05}.md').write_text(f'# Generated note {i}\n\n#{TAG}\n\nSee {links}.\n\n{text}\n')
    return count


def index_wait_seconds(notes: int, warm_up: bool) -> int:
    """How long a `measure` launch may wait for the index to hold every generated note. The warm-up
    launch indexes them all; the timed launches find them indexed, so a long wait there would only
    hide a cold index."""
    return 60 + notes // 50 if warm_up else 30


def accept_report(result, nonce: str) -> bool:
    """True only for the final report of the launch that carries `nonce`: not a progress report, and
    not a report an earlier launch left behind."""
    return isinstance(result, dict) and 'ok' in result and bool(nonce) and result.get('launch') == nonce


def launch_sample(spawn_epoch_ms: float, timings) -> dict:
    """Times from starting the executable to the interface's script (`uiStart`) and to the file tree's
    first rows (`treeReady`). The marks are ms since `timeOrigin`, the epoch time the page started
    loading, so they share a clock with `spawn_epoch_ms`."""
    if not isinstance(timings, dict): raise ValueError('The report has no timings')
    values = {}
    for key in ('timeOrigin', 'uiStart', 'treeReady'):
        value = timings.get(key)
        if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
            raise ValueError(f'The report has no usable {key}: {value!r}')
        values[key] = value
    ui = values['timeOrigin'] + values['uiStart'] - spawn_epoch_ms
    tree = values['timeOrigin'] + values['treeReady'] - spawn_epoch_ms
    if ui < 0 or tree < ui: raise ValueError(f'Impossible launch times: script after {ui} ms, tree after {tree} ms')
    return {'launch_to_ui_start_ms': ui, 'launch_to_tree_ms': tree}


def resident_bytes(ps_output: str) -> int:
    """The resident size from `ps -o rss= -p <pid>` (kibibytes), in bytes."""
    fields = ps_output.split()
    if len(fields) != 1 or not fields[0].isdigit() or int(fields[0]) <= 0:
        raise ValueError(f'No resident size in ps output: {ps_output!r}')
    return int(fields[0]) * 1024


def webkit_helpers(ps_output: str) -> dict:
    """WebKit's helper processes (web content, networking, GPU) in `ps -axo pid=,rss=,comm=` output:
    {pid: {'name', 'bytes'}}. Lines that don't parse are skipped."""
    helpers = {}
    for line in ps_output.splitlines():
        fields = line.split(None, 2)
        if len(fields) != 3 or not fields[0].isdigit() or not fields[1].isdigit(): continue
        name = fields[2].strip().rsplit('/', 1)[-1]
        if name.startswith('com.apple.WebKit.'): helpers[int(fields[0])] = {'name': name, 'bytes': int(fields[1]) * 1024}
    return helpers


def helper_memory(before, after: dict) -> dict:
    """The helpers that appeared since `before` (the pids seen just before the launch): the launched
    app's own, as far as `ps` can tell. macOS starts them outside the app's process tree, so on a
    machine where another WebKit app starts at the same moment this counts that one's too."""
    new = {pid: helper for pid, helper in after.items() if pid not in before}
    return {'bytes': sum(h['bytes'] for h in new.values()), 'processes': sorted(h['name'] for h in new.values())}

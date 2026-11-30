#!/usr/bin/env python3
"""Key Istanbul maps collected in another checkout by this checkout's UI source paths.

CI collects WebKit maps on macOS (/Users/runner/work/...) and the other layers on Linux
(/home/runner/work/...). NYC merges maps by absolute path, so each foreign path is moved
onto this UI root before the merged report. Maps already under this root are left as written.
"""
import argparse
import json
import os
from pathlib import Path

MARKER = '/ui/src/'


def rebase(raw, ui_root):
    local = f'{ui_root}/src/'
    if raw.startswith(local) or not raw.startswith('/'):
        return raw
    index = raw.find(MARKER)
    if index < 0:
        raise ValueError(f'Coverage path is not UI source: {raw}')
    return local + raw[index + len(MARKER):]


def rebase_map(data, ui_root):
    """Return the rebased map and whether any path changed."""
    result, changed = {}, False
    for key, file in data.items():
        new_key = rebase(key, ui_root)
        changed |= new_key != key
        if isinstance(file, dict):
            if isinstance(file.get('path'), str):
                path = rebase(file['path'], ui_root)
                changed |= path != file['path']
                file['path'] = path
            source_map = file.get('inputSourceMap')
            if isinstance(source_map, dict) and isinstance(source_map.get('sources'), list):
                sources = [rebase(source, ui_root) for source in source_map['sources']]
                changed |= sources != source_map['sources']
                source_map['sources'] = sources
        if new_key in result:
            raise ValueError(f'Two coverage entries rebase onto {new_key}')
        result[new_key] = file
    return result, changed


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('directory', type=Path, help='NYC temp directory (.nyc_output)')
    parser.add_argument('--ui-root', required=True, help='absolute UI directory of this checkout')
    args = parser.parse_args()
    ui_root = os.path.abspath(args.ui_root)
    files = sorted(args.directory.glob('*.json'))
    rebased = 0
    for path in files:
        data, changed = rebase_map(json.loads(path.read_text(encoding='utf-8')), ui_root)
        if changed:
            path.write_text(json.dumps(data), encoding='utf-8')
            rebased += 1
    print(f'Rebased {rebased} of {len(files)} coverage maps onto {ui_root}')


if __name__ == '__main__':
    main()

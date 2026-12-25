"""Streaming readers shared by collection and original-record verification."""

from typing import Any

import os
from pathlib import Path
import stat
import sys

if sys.version_info >= (3, 14):
    from compression import zstd
else:
    from backports import zstd

RecordReadError = zstd.ZstdError
UNSUPPORTED_SUFFIXES = ('.jsonl.gz', '.jsonl.xz', '.jsonl.bz2', '.jsonl.lz4')


def compressed(path: Any) -> bool:
    return str(path).endswith('.jsonl.zst')


def open_record(path: Any) -> Any:
    return zstd.open(path, 'rb') if compressed(path) else Path(path).open('rb')


def scan_record_tree(root: Any) -> tuple[list[tuple[Path, os.stat_result]], int]:
    """Single-pass os.scandir walk checking filename suffixes before stat/is_file.

    Returns (sorted [(Path, stat_result), ...], unsupported_compressed_count).
    Avoids double tree walks and thousands of redundant stat syscalls on /mnt/c.
    """
    matched: list[tuple[Path, os.stat_result]] = []
    unsupported = 0
    stack: list[str] = [str(root)]
    while stack:
        current = stack.pop()
        try:
            with os.scandir(current) as entries:
                for entry in entries:
                    name = entry.name
                    try:
                        if entry.is_dir(follow_symlinks=False):
                            stack.append(entry.path)
                            continue
                    except OSError:
                        continue
                    if name.endswith('.jsonl') or name.endswith('.jsonl.zst'):
                        try:
                            st = entry.stat()
                        except OSError:
                            continue
                        if stat.S_ISREG(st.st_mode):
                            matched.append((Path(entry.path), st))
                    elif name.endswith(UNSUPPORTED_SUFFIXES):
                        try:
                            if entry.is_file():
                                unsupported += 1
                        except OSError:
                            continue
        except OSError:
            continue
    matched.sort(key=lambda item: item[0])
    return matched, unsupported


def record_files(root: Any) -> list[Path]:
    files, _ = scan_record_tree(root)
    return [path for path, _ in files]


def unsupported_files(root: Any) -> int:
    _, unsupported = scan_record_tree(root)
    return unsupported

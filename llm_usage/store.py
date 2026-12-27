"""Only numeric usage, opaque identities and collection metadata enter SQLite."""

from collections import OrderedDict
from collections.abc import Iterator, Mapping
from contextlib import contextmanager, suppress
import os
from pathlib import Path
import sqlite3
import threading
import time  # noqa: F401 — re-exported for test monkeypatching
from typing import Any, ClassVar

from .db.events import EventsMixin
from .db.limits_query import LimitsMixin
from .db.migrations import SCHEMA_VERSION, current_version, migrate
from .db.schema import (
    BUCKET_SQL,
    DETAILS,
    EFFORT_LEVELS,
    GENERIC_FOLDERS,
    HISTORY_FIELDS,
    KST,
    METRICS,
    NAMED_EFFORT_ROUTES,
    ONE_TIME_SOURCES,
    PROJECTION_FROM_DAY,
    QUOTA_PARENTS,
    SERIES_KEYS,
    STATUS_LINE_SOURCES,
    SUPPORTED_ROUTES,
    TOKENS,
    USER_ENDED_DETAIL,
    calendar_buckets,
    clean_label,
    identity,
    model_effort,
    project_label,
    repository_root,
    route_events,
    stamp,
)
from .db.usage_query import UsageMixin

__all__ = [
    'BUCKET_SQL',
    'DETAILS',
    'EFFORT_LEVELS',
    'GENERIC_FOLDERS',
    'HISTORY_FIELDS',
    'KST',
    'METRICS',
    'NAMED_EFFORT_ROUTES',
    'ONE_TIME_SOURCES',
    'PROJECTION_FROM_DAY',
    'QUOTA_PARENTS',
    'SCHEMA_VERSION',
    'SERIES_KEYS',
    'STATUS_LINE_SOURCES',
    'SUPPORTED_ROUTES',
    'TOKENS',
    'USER_ENDED_DETAIL',
    'Store',
    'calendar_buckets',
    'clean_label',
    'current_version',
    'identity',
    'migrate',
    'model_effort',
    'project_label',
    'repository_root',
    'route_events',
    'stamp',
]


class Store(EventsMixin, LimitsMixin, UsageMixin):
    # unused_*: the pre-reset notice (off unless its notification is turned on) for a window
    # longer than a day with at least unused_percent left within unused_hours of its reset.
    DEFAULT_THRESHOLDS: ClassVar[dict[str, int]] = {
        'stale_seconds': 600,
        'retention_days': 30,
        'low_percent': 15,
        'quota_hide_days': 7,
        'unused_percent': 50,
        'unused_hours': 48,
    }

    # The web and the collector start together. When one of them migrates the schema or
    # creates the rollup, the other waits for it instead of failing its start; gunicorn
    # stops a worker that has not booted within its 120 s timeout.
    INIT_TIMEOUT = 90

    # Large existing databases defer session_daily build / WITHOUT ROWID compaction to the
    # collector so the web process answers /healthz well inside deploy.py's 60 s window.
    DEFER_HEAVY_BYTES = 32 * 1024 * 1024

    def __init__(
        self,
        path: str | Path,
        thresholds: Mapping[str, int] | None = None,
        rollup: bool = True,
        *,
        defer_heavy: bool = False,
    ) -> None:
        self.path = str(path)
        # Whole-hour aggregations read usage_hourly; False reads events (equivalence checks).
        self.table = 'usage_hourly' if rollup else 'events'
        self.rcount = 'COALESCE(SUM(requests),0) AS requests'
        self.thresholds = {**self.DEFAULT_THRESHOLDS, **(thresholds or {})}
        self._memo_cache: OrderedDict[Any, dict[str, Any]] = OrderedDict()
        self._usage_cache: OrderedDict[Any, dict[str, Any]] = OrderedDict()
        self._origin_cache: OrderedDict[Any, dict[str, int]] = OrderedDict()
        self._limits_events_cache: OrderedDict[Any, dict[str, Any]] = OrderedDict()
        # gunicorn serves requests on several threads that share this Store.
        self._usage_lock = threading.Lock()
        self._lifetime_cache: OrderedDict[Any, dict[str, Any]] = OrderedDict()
        self._options_cache: OrderedDict[Any, dict[str, Any]] = OrderedDict()
        self._project_cache: OrderedDict[Any, dict[str, Any]] = OrderedDict()
        self._prior_cache: OrderedDict[Any, dict[str, Any]] = OrderedDict()
        Path(path).parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        large = defer_heavy and self._db_size() >= self.DEFER_HEAVY_BYTES
        with self.connect(timeout=self.INIT_TIMEOUT) as c:
            c.execute('PRAGMA journal_mode=WAL')
            migrate(c, compact=not large)
        self._ensure_rollup()
        self._ensure_event_revision()
        if not large:
            self.ensure_session_rollup()
        for suffix in ('', '-wal', '-shm'):
            sidecar = Path(str(path) + suffix)
            if sidecar.exists():
                with suppress(OSError):
                    os.chmod(sidecar, 0o600)

    def _db_size(self) -> int:
        try:
            return Path(self.path).stat().st_size
        except OSError:
            return 0

    @contextmanager
    def connect(self, timeout: float = 15) -> Iterator[sqlite3.Connection]:
        c = sqlite3.connect(self.path, timeout=timeout)
        c.row_factory = sqlite3.Row
        c.execute(f'PRAGMA busy_timeout={max(1000, int(timeout * 1000))}')
        c.execute('PRAGMA synchronous=NORMAL')
        # REPLACE deletes the conflicting events row; only with recursive triggers does
        # that deletion run the rollup's delete trigger (otherwise it would count twice).
        c.execute('PRAGMA recursive_triggers=ON')
        c.execute('PRAGMA temp_store=MEMORY')
        c.execute('PRAGMA cache_size=-32768')
        # Each concurrent request has its own mapping. Bound resident pages on long histories.
        c.execute('PRAGMA mmap_size=67108864')
        try:
            with c:
                yield c
        finally:
            c.close()

    @contextmanager
    def read_snapshot(self, connection: sqlite3.Connection | None = None) -> Iterator[sqlite3.Connection]:
        """Nested queries may share their caller's read transaction and page cache."""
        if connection is not None:
            if not connection.in_transaction:
                raise ValueError('expected an active read transaction')
            yield connection
            return
        with self.connect() as c:
            c.execute('BEGIN')
            yield c

    @contextmanager
    def write_transaction(self, timeout: float = 15) -> Iterator[sqlite3.Connection]:
        """Open a connection and immediately acquire SQLite's RESERVED write lock to avoid TOCTOU races."""
        with self.connect(timeout=timeout) as c:
            c.execute('BEGIN IMMEDIATE')
            yield c

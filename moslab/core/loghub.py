"""Log hub: broadcasts server logs to the settings page as ANSI-colored lines (SSE).

- HubHandler is hooked into uvicorn's logging config and renders using
  uvicorn's built-in color formatters (DefaultFormatter/AccessFormatter,
  use_colors=True → lines contain ANSI escape sequences);
- A ring buffer keeps the most recent N lines (replayed when the page opens);
  subscribers pull increments via SSE polling;
- Terminal console colors are controlled by uvicorn's use_colors setting and
  are independent of the page mirror (the page always renders ANSI; without
  ANSI it falls back to plain text).
"""

from __future__ import annotations

import logging
import threading
import time

import uvicorn.logging
import uvicorn.config


class LogHub:
    """Ring buffer + line sequence numbers + SSE subscriber cursors. Thread-safe."""

    def __init__(self, maxlen: int = 1000) -> None:
        self._lock = threading.Lock()
        self._lines: list[tuple[int, float, str]] = []   # (seq, ts, text)
        self._seq = 0
        self._maxlen = maxlen
        self._waiters: list[tuple[int, threading.Event]] = []  # (seq, event) waiting for new lines

    def emit(self, text: str) -> None:
        with self._lock:
            self._seq += 1
            self._lines.append((self._seq, time.time(), text))
            if len(self._lines) > self._maxlen:
                self._lines = self._lines[-self._maxlen:]
            for wait_seq, ev in self._waiters:
                if wait_seq < self._seq:
                    ev.set()
            self._waiters = [w for w in self._waiters if not w[1].is_set()]

    def after(self, seq: int) -> list[tuple[int, float, str]]:
        """Return all lines after seq (non-blocking, for SSE polling)."""
        with self._lock:
            return [x for x in self._lines if x[0] > seq]

    def wait(self, seq: int, timeout: float) -> None:
        """Block until a new line after seq arrives or the timeout expires."""
        ev = threading.Event()
        with self._lock:
            if self._seq > seq:
                return
            self._waiters.append((seq, ev))
        ev.wait(timeout)


hub = LogHub()


class HubHandler(logging.Handler):
    """logging → ANSI-colored lines → LogHub (referenced directly by uvicorn dictConfig)."""

    def __init__(self, level: int | str = logging.NOTSET) -> None:
        super().__init__(level)
        self._fmt_default = uvicorn.logging.DefaultFormatter(
            fmt="%(levelprefix)s %(message)s", use_colors=True)
        self._fmt_access = uvicorn.logging.AccessFormatter(
            fmt=uvicorn.config.LOGGING_CONFIG["formatters"]["access"]["fmt"],
            use_colors=True,
        )

    def emit(self, record: logging.LogRecord) -> None:
        try:
            fmt = self._fmt_access if record.name == "uvicorn.access" else self._fmt_default
            hub.emit(fmt.format(record).rstrip("\n"))
        except Exception:   # the log mirror must never affect the main flow
            pass


def build_log_config() -> dict:
    """uvicorn LOGGING_CONFIG + moslab_hub handler (wired into the uvicorn/error/access channels)."""
    import copy

    cfg = copy.deepcopy(uvicorn.config.LOGGING_CONFIG)
    cfg["handlers"]["moslab_hub"] = {
        "class": "moslab.core.loghub.HubHandler",
        "level": "INFO",
    }
    # Attach only to uvicorn (error records propagate up; double attaching would duplicate lines) and uvicorn.access
    for name in ("uvicorn", "uvicorn.access"):
        if name in cfg["loggers"]:
            cfg["loggers"][name].setdefault("handlers", []).append("moslab_hub")
    return cfg

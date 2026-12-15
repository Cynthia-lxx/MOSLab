# -*- coding: utf-8 -*-
"""dlock scene child (MOS chapter 6, live deadlock scenes).

Runs as an independent subprocess (`python -X utf8 -u dlock_child.py '<json>'`)
so a deadlocked thread never stalls the main process — killing this process is
the only clean recovery path.

Scenes:
- mutex: two named kernel mutexes (MOSLAB-DL-A/B), two threads. order=reverse
  deadlocks deterministically (A->B vs B->A); order=same never deadlocks.
  WCT-visible (spike 1: count=5, cycle=1).
- comm: two queues; order=reverse = both threads wait-first -> rendezvous
  deadlock (6.7.2). WCT sees one node, no cycle (spike 2) — detection relies
  on bookkeeping + thread state.
- srw: SRWLock exclusive pair, same reverse/same logic. WCT cannot see SRWLock
  chains (spike 1 limitation) — thread-state + bookkeeping observation only.

Output protocol (stdout, one JSON per line, flushed):
- READY <tid1> <tid2>   readiness handshake (after settle time)
- BOOK {...}            hold/wait table + heartbeat counter, every 0.5 s
Non-JSON lines (tracebacks etc.) are ignored by the parent's reader.
"""

from __future__ import annotations

import ctypes
import json
import os
import queue
import sys
import threading
import time

INFINITE = 0xFFFFFFFF
_k32 = ctypes.WinDLL("kernel32")


class Book:
    """Hold/wait accounting + ostrich heartbeat (the child's own bookkeeping)."""

    def __init__(self):
        self.lock = threading.Lock()
        self.hold = {}      # tid -> [obj names]
        self.wait = {}      # tid -> obj name
        self.hb = 0         # heartbeat counter: increments while the process is responsive
        self.senders = {}   # obj name -> tid that produces it (comm scene only)
        self.extra = {}     # scene-specific counters (strategy/rw scenes)

    def acquire(self, tid, obj):
        with self.lock:
            self.hold.setdefault(tid, []).append(obj)
            self.wait.pop(tid, None)

    def wait_on(self, tid, obj):
        with self.lock:
            if obj:
                self.wait[tid] = obj
            else:
                self.wait.pop(tid, None)

    def release(self, tid, obj):
        with self.lock:
            lst = self.hold.get(tid, [])
            if obj in lst:
                lst.remove(obj)

    def beat(self):
        with self.lock:
            self.hb += 1

    def snapshot(self):
        with self.lock:
            return {
                "hold": {t: list(v) for t, v in self.hold.items() if v},
                "wait": dict(self.wait),
                "hb": self.hb,
                "senders": dict(self.senders),
                "extra": dict(self.extra),
            }


def emit(payload):
    print("BOOK " + json.dumps(payload), flush=True)


def _heartbeat(book):
    while True:
        book.beat()
        time.sleep(0.5)


def _mutex_scene(book, cfg):
    """Named kernel mutexes. reverse = t1 A->B, t2 B->A (deadlock);
    same = both A->B (no deadlock). delay_ms = the gap between the two
    acquisitions (timing conditioning)."""
    a = ctypes.c_void_p(_k32.CreateMutexW(None, False, "MOSLAB-DL-A"))
    b = ctypes.c_void_p(_k32.CreateMutexW(None, False, "MOSLAB-DL-B"))
    delay = cfg.get("delay_ms", 300) / 1000.0
    reverse = cfg.get("order") == "reverse"

    def worker(tid, l1, l2, n1, n2):
        _k32.WaitForSingleObject(l1, INFINITE)
        book.acquire(tid, n1)
        time.sleep(delay)
        book.wait_on(tid, n2)
        _k32.WaitForSingleObject(l2, INFINITE)
        book.wait_on(tid, "")
        time.sleep(1.0)          # hold both locks: the four-condition snapshot
        book.release(tid, n2)
        book.release(tid, n1)

    t1 = threading.Thread(target=worker, args=("t1", a, b, "A", "B"), daemon=True)
    t2 = threading.Thread(target=worker,
                          args=("t2", b, a, "B", "A") if reverse else ("t2", a, b, "A", "B"),
                          daemon=True)
    return [t1, t2]


def _comm_scene(book, cfg):
    """Two queues (6.7.2 communication deadlock). reverse = both threads wait
    first, so nobody ever sends -> rendezvous deadlock; same = send-first
    handshake completes. The BOOK payload carries the sender map so the
    detection layer can close a message-wait cycle (resource-matrix models
    cannot represent this deadlock shape)."""
    q1, q2 = queue.Queue(maxsize=1), queue.Queue(maxsize=1)
    delay = cfg.get("delay_ms", 0) / 1000.0
    reverse = cfg.get("order") == "reverse"
    book.senders = {"q1": "t1", "q2": "t2"}   # fixed producer map: t1 sends q1, t2 sends q2

    def worker(tid, inbox, in_tag, outbox):
        if reverse:
            book.wait_on(tid, in_tag)
            time.sleep(delay)
            inbox.get()          # blocks forever: the peer is also waiting
            book.wait_on(tid, "")
            outbox.put(in_tag)
        else:
            outbox.put(in_tag)   # send first: the peer's rendezvous completes
            time.sleep(delay)
            book.wait_on(tid, in_tag)
            inbox.get()
            book.wait_on(tid, "")

    t1 = threading.Thread(target=worker, args=("t1", q2, "q2", q1), daemon=True)
    t2 = threading.Thread(target=worker, args=("t2", q1, "q1", q2), daemon=True)
    return [t1, t2]


def _srw_scene(book, cfg):
    """SRWLock exclusive pair. Same acquisition-order logic as mutex, but WCT
    cannot traverse SRWLock chains (spike 1) — bookkeeping + thread state are
    the only live observation channels."""
    sl_a, sl_b = ctypes.c_size_t(0), ctypes.c_size_t(0)
    delay = cfg.get("delay_ms", 300) / 1000.0
    reverse = cfg.get("order") == "reverse"

    def worker(tid, l1, l2, n1, n2):
        _k32.AcquireSRWLockExclusive(ctypes.byref(l1))
        book.acquire(tid, n1)
        time.sleep(delay)
        book.wait_on(tid, n2)
        _k32.AcquireSRWLockExclusive(ctypes.byref(l2))
        book.wait_on(tid, "")
        time.sleep(1.0)
        _k32.ReleaseSRWLockExclusive(ctypes.byref(l2))
        _k32.ReleaseSRWLockExclusive(ctypes.byref(l1))
        book.release(tid, n1)

    t1 = threading.Thread(target=worker, args=("t1", sl_a, sl_b, "A", "B"), daemon=True)
    t2 = threading.Thread(target=worker,
                          args=("t2", sl_b, sl_a, "B", "A") if reverse else ("t2", sl_a, sl_b, "A", "B"),
                          daemon=True)
    return [t1, t2]


def _strategy_scene(book, cfg):
    """Prevention policy comparison (6.6 / 6.7.1) on the same two-mutex load
    with reverse intent (t1 A->B, t2 B->A). policy:
    - none: plain blocking acquisition, reverse intent -> deadlock baseline
    - ordered: both threads acquire in the fixed global order A->B
    - trylock: hold the first lock, try-acquire the second, on failure release
      and back off (backoff_ms; 0 = busy retry -> livelock shape)
    - twophase: try-acquire both, release everything on any failure, retry
    Counters live in book.extra: done/retries per thread."""
    a = ctypes.c_void_p(_k32.CreateMutexW(None, False, "MOSLAB-DL-A"))
    b = ctypes.c_void_p(_k32.CreateMutexW(None, False, "MOSLAB-DL-B"))
    policy = cfg.get("policy", "none")
    rounds = max(1, int(cfg.get("rounds", 10)))
    gap = cfg.get("delay_ms", 300) / 1000.0
    backoff = max(0, int(cfg.get("backoff_ms", 50))) / 1000.0
    handles = {"A": a, "B": b}
    counts = {"done": {"t1": 0, "t2": 0}, "retries": {"t1": 0, "t2": 0}}
    book.extra = counts

    def finish_round(tid, held, n1, n2):
        time.sleep(0.02)             # short critical section, both locks held
        _k32.ReleaseMutex(handles[n2])
        _k32.ReleaseMutex(handles[n1])
        book.release(tid, n2)
        book.release(tid, n1)
        with book.lock:
            counts["done"][tid] += 1

    def worker(tid, first, second):
        n1, n2 = ("A", "B") if first == a else ("B", "A")
        for _ in range(rounds):
            if policy == "none":
                _k32.WaitForSingleObject(first, INFINITE)
                book.acquire(tid, n1)
                time.sleep(gap)
                book.wait_on(tid, n2)
                _k32.WaitForSingleObject(second, INFINITE)   # reverse intent deadlocks here
                book.wait_on(tid, "")
                finish_round(tid, True, n1, n2)
            elif policy == "ordered":
                # both workers get called with (a, b): fixed global order
                _k32.WaitForSingleObject(first, INFINITE)
                book.acquire(tid, n1)
                time.sleep(gap)
                book.wait_on(tid, n2)
                _k32.WaitForSingleObject(second, INFINITE)
                book.wait_on(tid, "")
                finish_round(tid, True, n1, n2)
            elif policy == "trylock":
                while True:
                    _k32.WaitForSingleObject(first, INFINITE)
                    book.acquire(tid, n1)
                    if _k32.WaitForSingleObject(second, 0) == 0:
                        book.acquire(tid, n2)
                        finish_round(tid, True, n1, n2)
                        break
                    with book.lock:
                        counts["retries"][tid] += 1
                    _k32.ReleaseMutex(handles[n1])
                    book.release(tid, n1)
                    if backoff:
                        time.sleep(backoff)
            else:  # twophase
                while True:
                    got1 = _k32.WaitForSingleObject(first, 0) == 0
                    if got1:
                        book.acquire(tid, n1)
                    got2 = got1 and _k32.WaitForSingleObject(second, 0) == 0
                    if got2:
                        book.acquire(tid, n2)
                        finish_round(tid, True, n1, n2)
                        break
                    with book.lock:
                        counts["retries"][tid] += 1
                    if got1:
                        _k32.ReleaseMutex(handles[n1])
                        book.release(tid, n1)
                    if backoff:
                        time.sleep(backoff)

    if policy == "ordered":
        t1 = threading.Thread(target=worker, args=("t1", a, b), daemon=True)
        t2 = threading.Thread(target=worker, args=("t2", a, b), daemon=True)
    else:
        t1 = threading.Thread(target=worker, args=("t1", a, b), daemon=True)
        t2 = threading.Thread(target=worker, args=("t2", b, a), daemon=True)
    return [t1, t2]


def _rw_scene(book, cfg):
    """Reader-writer starvation metering (6.7.4): N readers cycle shared
    acquisitions with short holds; one writer blocks on exclusive. SRWLock
    grants no fairness, so sustained readers can starve the writer — the
    bookkeeping meters it instead of assuming it. Counters in book.extra:
    reader/writer acquisition counts and the writer's last/max blocking time."""
    sl = ctypes.c_size_t(0)
    readers = max(1, min(4, int(cfg.get("readers", 3))))
    duration = max(5.0, float(cfg.get("duration_s", 30.0)))
    hold = 0.01
    counts = {
        "readers": [0] * readers,
        "writer": 0,
        "writer_wait_last_ms": 0.0,
        "writer_wait_max_ms": 0.0,
        "duration_s": duration,
    }
    book.extra = counts
    deadline = time.perf_counter() + duration

    def reader(idx):
        while time.perf_counter() < deadline:
            _k32.AcquireSRWLockShared(ctypes.byref(sl))
            time.sleep(hold)
            _k32.ReleaseSRWLockShared(ctypes.byref(sl))
            with book.lock:
                counts["readers"][idx] += 1

    def writer():
        while time.perf_counter() < deadline:
            t0 = time.perf_counter()
            _k32.AcquireSRWLockExclusive(ctypes.byref(sl))
            wait_ms = (time.perf_counter() - t0) * 1000.0
            time.sleep(0.02)
            _k32.ReleaseSRWLockExclusive(ctypes.byref(sl))
            with book.lock:
                counts["writer"] += 1
                counts["writer_wait_last_ms"] = round(wait_ms, 1)
                counts["writer_wait_max_ms"] = max(counts["writer_wait_max_ms"], round(wait_ms, 1))

    threads = [threading.Thread(target=reader, args=(i,), daemon=True) for i in range(readers)]
    threads.append(threading.Thread(target=writer, daemon=True))
    return threads


SCENES = {"mutex": _mutex_scene, "comm": _comm_scene, "srw": _srw_scene,
          "strategy": _strategy_scene, "rw": _rw_scene}


def main():
    cfg = json.loads(sys.argv[1])
    book = Book()
    threads = SCENES[cfg.get("scene", "mutex")](book, cfg)
    for t in threads:
        t.start()

    threading.Thread(target=_heartbeat, args=(book,), daemon=True).start()

    time.sleep(1.0)  # settle: spike-proven enough for WCT to see the full cycle
    # Handshake carries the child's own pid: in the send-first order variant the
    # worker threads may already be finished, so tid ownership is not a reliable
    # identity probe for the parent.
    print(f"READY {os.getpid()} {threads[0].native_id} {threads[1].native_id}", flush=True)

    while True:
        emit(book.snapshot())
        time.sleep(0.5)


if __name__ == "__main__":
    main()

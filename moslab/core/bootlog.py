# -*- coding: utf-8 -*-
"""启动阶段打点（bootlog）：从本模块被导入的那一刻起计时，mark() 在各
初始化点记录阶段耗时，snapshot() 供 /api/boot 与启动进度界面消费。

设计：
- 打点零成本（append + 两次 time 调用），可散布在模块导入与 create_app 各步；
- 阶段名稳定（前端/启动窗口按 name 渲染条目）；
- finish() 在应用 startup 事件里调用，snapshot() 的 done 表示后端已就绪。
"""
from __future__ import annotations

import time

_epoch = time.time()
_monotonic0 = time.monotonic()
_phases: list[dict] = []
_done = False


def mark(name: str) -> None:
    """记录一个阶段完成点：dur = 距上一打点，total = 距进程起点。"""
    now = time.monotonic()
    prev = _phases[-1]["_mono"] if _phases else _monotonic0
    _phases.append({
        "name": name,
        "ms": round((now - prev) * 1000, 1),
        "total": round((now - _monotonic0) * 1000, 1),
        "_mono": now,
    })


def finish() -> None:
    global _done
    mark("后端就绪")
    _done = True


def snapshot() -> dict:
    return {
        "startedAt": _epoch,
        "done": _done,
        "phases": [{k: p[k] for k in ("name", "ms", "total")} for p in _phases],
        "totalMs": _phases[-1]["total"] if _phases else 0.0,
    }

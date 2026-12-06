"""Shell WebSocket 端点：一个连接 = 一个 ConPTY 会话。

协议：
  客户端 → 服务端：JSON——{"type":"input","data":"..."} / {"type":"resize","cols":N,"rows":N}
  服务端 → 客户端：JSON——{"type":"output","data":"..."} / {"type":"exit","code":N}

REST：
  GET  /api/shell/shells       快层探测（已知位置 + 缓存，毫秒级）
  POST /api/shell/scan         深层扫描（PATH 全扫，秒级，仅手动触发，结果持久化）
  POST /api/shell/custom       添加自定义 shell（{name,path,args}，存 data/shell_custom.json）
  GET  /api/shell/custom       列出自定义 shell
  DELETE /api/shell/custom?id= 删除自定义 shell

会话的 shell 由连接查询参数 ?shell=<id> 指定（id 来自上述探测/扫描/自定义，
未知 id 回退 PowerShell）。
"""

from __future__ import annotations

import asyncio
import json
from pathlib import Path

from fastapi import APIRouter, Query, WebSocket, WebSocketDisconnect

from moslab.core.shell import DEFAULT_SHELL_ARGV, ShellSession, detect_shells, scan_shells, shell_argv

router = APIRouter()


@router.get("/api/shell/shells")
def shells() -> dict:
    items = detect_shells()
    return {"items": items, "total": len(items)}


@router.post("/api/shell/scan")
def scan() -> dict:
    return scan_shells()


@router.get("/api/shell/custom")
def list_custom() -> dict:
    from moslab.core.shell import _load_custom

    items = list(_load_custom().values())
    return {"items": items, "total": len(items)}


@router.post("/api/shell/custom")
def add_custom(body: dict) -> dict:
    from moslab.core.shell import _load_custom, _CUSTOM_FILE

    name = (body.get("name") or "").strip()
    path = (body.get("path") or "").strip()
    args = body.get("args") or []
    if not name or not path:
        from moslab.core.errors import MoslabError
        raise MoslabError("bad_param", "name 与 path 不能为空")
    if not isinstance(args, list) or not all(isinstance(a, str) for a in args):
        from moslab.core.errors import MoslabError
        raise MoslabError("bad_param", "args 必须是字符串数组")
    import os
    sid = Path(path).stem + f"-{abs(hash(path)) % 10000:04d}"
    data = _load_custom()
    data[sid] = {"id": sid, "name": name, "path": os.path.expandvars(path), "args": args,
                 "source": "custom"}
    _CUSTOM_FILE.parent.mkdir(parents=True, exist_ok=True)
    _CUSTOM_FILE.write_text(json.dumps(list(data.values()), ensure_ascii=False, indent=2), "utf-8")
    return {"items": list(data.values()), "total": len(data)}


@router.delete("/api/shell/custom")
def delete_custom(id: str = Query(...)) -> dict:
    from moslab.core.shell import _load_custom, _CUSTOM_FILE

    data = _load_custom()
    removed = data.pop(id, None)
    _CUSTOM_FILE.parent.mkdir(parents=True, exist_ok=True)
    _CUSTOM_FILE.write_text(json.dumps(list(data.values()), ensure_ascii=False, indent=2), "utf-8")
    return {"removed": bool(removed), "total": len(data)}


@router.websocket("/ws/shell")
async def shell_ws(ws: WebSocket) -> None:
    await ws.accept()
    sid = ws.query_params.get("shell") or ""
    argv = shell_argv(sid) if sid else DEFAULT_SHELL_ARGV
    if not argv:
        argv = DEFAULT_SHELL_ARGV
    loop = asyncio.get_running_loop()

    def send_output(text: str) -> None:
        asyncio.run_coroutine_threadsafe(
            _safe_send(ws, json.dumps({"type": "output", "data": text}, ensure_ascii=False)), loop)

    session = ShellSession(argv, cols=100, rows=30, on_output=send_output)

    async def watch_exit() -> None:
        while not session.exited:
            await asyncio.sleep(0.3)
        await _safe_send(ws, json.dumps({"type": "exit", "code": session.exitstatus}))
        await ws.close()

    exit_task = asyncio.create_task(watch_exit())

    try:
        while True:
            raw = await ws.receive_text()
            try:
                msg = json.loads(raw)
            except json.JSONDecodeError:
                session.write(raw)
                continue
            mtype = msg.get("type")
            if mtype == "input":
                data = msg.get("data")
                if isinstance(data, str):
                    session.write(data)
            elif mtype == "resize":
                try:
                    session.resize(int(msg["cols"]), int(msg["rows"]))
                except (KeyError, TypeError, ValueError):
                    pass
    except WebSocketDisconnect:
        pass
    finally:
        exit_task.cancel()
        session.close()


async def _safe_send(ws: WebSocket, text: str) -> None:
    try:
        await ws.send_text(text)
    except Exception:
        pass

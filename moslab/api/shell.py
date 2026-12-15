"""Shell WebSocket endpoint: one connection = one ConPTY session.

Protocol:
  client → server: JSON — {"type":"input","data":"..."} / {"type":"resize","cols":N,"rows":N}
  server → client: JSON — {"type":"output","data":"..."} / {"type":"exit","code":N}

REST:
  GET  /api/shell/shells       fast probe (known locations + cache, milliseconds)
  POST /api/shell/scan         deep scan (full PATH sweep, seconds, manual trigger only, results persisted)
  POST /api/shell/custom       add a custom shell ({name,path,args}, stored in data/shell_custom.json)
  GET  /api/shell/custom       list custom shells
  DELETE /api/shell/custom?id= delete a custom shell

The shell for a session is chosen via the ?shell=<id> query parameter (id
comes from the probe/scan/custom lists above; unknown ids fall back to
PowerShell).
"""

from __future__ import annotations

import asyncio
import json
from pathlib import Path

from fastapi import APIRouter, Query, WebSocket, WebSocketDisconnect

from moslab.core.shell import (DEFAULT_SHELL_ARGV, ShellSession, detect_shells,
                               scan_shells, shell_argv, shell_integrated_argv)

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
        raise MoslabError("bad_param", "name and path must not be empty")
    if not isinstance(args, list) or not all(isinstance(a, str) for a in args):
        from moslab.core.errors import MoslabError
        raise MoslabError("bad_param", "args must be an array of strings")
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
    if ws.query_params.get("si") == "1":
        argv = shell_integrated_argv(sid, argv)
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

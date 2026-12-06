"""Shell WebSocket 端点：一个连接 = 一个 ConPTY 会话。

协议：
  客户端 → 服务端：JSON——{"type":"input","data":"..."} / {"type":"resize","cols":N,"rows":N}
  服务端 → 客户端：JSON——{"type":"output","data":"..."} / {"type":"exit","code":N}

会话的 shell 由连接查询参数 ?shell=<id> 指定（id 来自 /api/shell/shells 探测结果，
未知 id 回退 PowerShell）。
"""

from __future__ import annotations

import asyncio
import json

from fastapi import APIRouter, WebSocket, WebSocketDisconnect

from moslab.core.shell import DEFAULT_SHELL, ShellSession, detect_shells, shell_command

router = APIRouter()


@router.get("/api/shell/shells")
def shells() -> dict:
    items = detect_shells()
    return {"items": items, "total": len(items)}


@router.websocket("/ws/shell")
async def shell_ws(ws: WebSocket) -> None:
    await ws.accept()
    sid = ws.query_params.get("shell") or ""
    command = shell_command(sid) if sid else DEFAULT_SHELL
    if not command:
        command = DEFAULT_SHELL
    loop = asyncio.get_running_loop()

    def send_output(text: str) -> None:
        asyncio.run_coroutine_threadsafe(
            _safe_send(ws, json.dumps({"type": "output", "data": text}, ensure_ascii=False)), loop)

    session = ShellSession(command, cols=100, rows=30, on_output=send_output)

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

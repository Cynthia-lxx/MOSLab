"""Shell WebSocket 端点：一个连接 = 一个 ConPTY 会话。

协议：
  客户端 → 服务端：JSON 行——{"type":"input","data":"..."} / {"type":"resize","cols":N,"rows":N}
  服务端 → 客户端：原始终端输出（UTF-8 文本帧）；会话结束时发送 {"type":"exit","code":N}
"""

from __future__ import annotations

import asyncio
import json

from fastapi import APIRouter, WebSocket, WebSocketDisconnect

from moslab.core.shell import DEFAULT_SHELL, ShellSession

router = APIRouter()


@router.websocket("/ws/shell")
async def shell_ws(ws: WebSocket) -> None:
    await ws.accept()
    loop = asyncio.get_running_loop()

    def send_output(text: str) -> None:
        asyncio.run_coroutine_threadsafe(
            _safe_send(ws, json.dumps({"type": "output", "data": text}, ensure_ascii=False)), loop)

    session = ShellSession(DEFAULT_SHELL, cols=100, rows=30, on_output=send_output)

    async def watch_exit() -> None:
        # 会话退出：把退出码通知客户端并断开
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

"""Standalone child process: invokes native DLL exports with a generic pointer signature.

Started only by run_call() in core/winapi.py via subprocess; one line of JSON
on stdin, one line of JSON on stdout. Crashes/access violations only affect
this process and never take down the moslab server.

Generic ABI convention (Windows x64):
- At most 4 arguments, always pointer-width (c_void_p); integers passed by
  value as addresses, strings as UTF-16 buffers.
- restype = c_void_p (returns a pointer/integer value); no dereferencing.
"""

from __future__ import annotations

import ctypes
import json
import sys


def main() -> None:
    try:
        req = json.loads(sys.stdin.readline())
        path = str(req["path"])
        name = str(req["name"])
        args = req.get("args") or []
        if not isinstance(args, list) or len(args) > 4:
            raise ValueError("generic call accepts at most 4 arguments")

        dll = ctypes.WinDLL(path, use_last_error=True)
        fn = getattr(dll, name)          # export name; ordinal exports are out of scope for generic calls
        fn.restype = ctypes.c_void_p
        fn.argtypes = [ctypes.c_void_p] * len(args)

        buffers = []
        cargs = []
        for v in args:
            if v is None or v == "":
                cargs.append(None)
            elif isinstance(v, str):
                if v.lower() == "null":
                    cargs.append(None)
                else:
                    text = v[:4096]
                    buf = ctypes.create_unicode_buffer(text)
                    buffers.append(buf)
                    cargs.append(ctypes.cast(buf, ctypes.c_void_p))
            else:
                try:
                    n = int(v, 0) if isinstance(v, str) else int(v)
                except (TypeError, ValueError) as exc:
                    raise ValueError(f"argument {v!r} is not an integer/null/string") from exc
                cargs.append(ctypes.c_void_p(n & ((1 << 64) - 1)))

        ret = fn(*cargs)
        print(json.dumps({"ok": True, "ret": int(ret or 0),
                          "last_error": ctypes.get_last_error()}))
    except Exception as exc:  # noqa: BLE001 — worker boundary, every exception is reported back to the parent
        print(json.dumps({"ok": False, "error": f"{type(exc).__name__}: {exc}"}))


if __name__ == "__main__":
    main()

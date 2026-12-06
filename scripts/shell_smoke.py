"""ShellSession 封装冒烟：spawn powershell，读 prompt，echo，resize，exit。"""
import sys
import time

sys.path.insert(0, r"P:\Dev\MOSLab")

from moslab.core.shell import ShellSession

chunks = []
s = ShellSession("powershell.exe -NoLogo", cols=100, rows=30, on_output=chunks.append)


def wait_for(needle: str, timeout: float = 15.0) -> str:
    deadline = time.time() + timeout
    acc = ""
    while time.time() < deadline:
        acc = "".join(chunks)
        if needle in acc:
            return acc
        time.sleep(0.2)
    return acc


banner = wait_for("PS ")
print("banner ok:", "PS " in banner)

chunks.clear()
s.write("echo MOSLAB_OK_12345\r\n")
resp = wait_for("MOSLAB_OK_12345", 15)
ok = "MOSLAB_OK_12345" in resp
print("echo ok:", ok)
if not ok:
    print("resp tail:", repr(resp[-300:]))

s.resize(120, 40)
s.write("exit\r\n")
deadline = time.time() + 10
while time.time() < deadline and not s.exited:
    time.sleep(0.2)
print("exited:", s.exited, "| exitstatus:", s.exitstatus)

sys.exit(0 if (ok and s.exited) else 1)

"""syscalls core tests: ntdll export census + whitelisted invocation."""

import pytest

from moslab.core import syscalls
from moslab.core.errors import MoslabError


def test_export_census_counts_sum():
    data = syscalls.export_census()
    assert data["dll_name"] == "ntdll.dll"
    assert data["total_exports"] == sum(data["counts"].values())
    assert data["counts"]["nt"] > 300          # ntdll actually exports 400+ Nt*
    assert data["counts"]["zw"] > 300


def test_export_census_search_and_category():
    data = syscalls.export_census(search="CreateFile", category="nt")
    assert data["matched"] >= 1
    assert all("createfile" in it["name"].lower() for it in data["items"])
    assert all(it["category"] == "nt" for it in data["items"])


def test_export_census_search_regex():
    import re
    pat = r"^Zw[A-Z]\w*File$"
    data = syscalls.export_census(search=pat, category="zw")
    assert data["matched"] >= 1
    # server matches case-insensitively: ...Profile also ends in "file"
    assert all(re.fullmatch(pat, it["name"], re.IGNORECASE) for it in data["items"])


def test_export_census_search_invalid_regex_falls_back():
    # "CreateFile[" is not a valid regex: falls back to a plain substring match,
    # which no export name contains — and must not raise.
    data = syscalls.export_census(search="CreateFile[")
    assert data["matched"] == 0


def test_catalog_has_layers():
    cat = syscalls.catalog()
    layers = {c["layer"] for c in cat["items"]}
    assert {"nt", "win32"} <= layers


def test_invoke_qpc():
    r = syscalls.invoke("NtQueryPerformanceCounter", {})
    assert int(r["result"]["Counter"]) > 0
    assert "Hz" in r["result"]["Frequency"]


def test_invoke_qsi_basic():
    r = syscalls.invoke("NtQuerySystemInformation", {})
    assert "PageSize" in r["result"]


def test_invoke_qip_self_pid():
    import os
    r = syscalls.invoke("NtQueryInformationProcess", {})
    assert int(r["result"]["UniqueProcessId (self)"]) == os.getpid()


def test_invoke_delay():
    r = syscalls.invoke("NtDelayExecution", {"ms": 50})
    assert r["result"]["Requested"] == "50 ms"


def test_invoke_win32_layers():
    r = syscalls.invoke("GetCurrentProcessId", {})
    assert "ProcessId" in r["result"]
    r = syscalls.invoke("GetSystemTime", {})
    assert "UTC" in r["result"]
    r = syscalls.invoke("GlobalMemoryStatusEx", {})
    assert "Physical" in r["result"]


def test_invoke_rejects_outside_whitelist():
    with pytest.raises(MoslabError):
        syscalls.invoke("NtCreateFile", {})
    with pytest.raises(MoslabError):
        syscalls.invoke("ZwAllocateVirtualMemory", {})


def test_invoke_rejects_bad_param():
    with pytest.raises(MoslabError):
        syscalls.invoke("NtDelayExecution", {"ms": 9999})

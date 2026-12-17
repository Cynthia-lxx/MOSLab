"""Windows Error Reporting hang/crash archive (the dlock section's real-world
history view).

Reads the records WER already keeps in the Application channel — Application
Error 1000/1005 (crashes), Application Hang 1002 (hangs) and Windows Error
Reporting 1001 (report archive) — through an EvtQuery XPath filter, newest
first. This is the OS's own deadlock/hang aftermath record: explicit request
tier only (the query walks the channel and renders XML per event, seconds
level), no polling.
"""

from __future__ import annotations

import xml.etree.ElementTree as ET

import win32evtlog

from moslab.core.errors import MoslabError

_NS = "{http://schemas.microsoft.com/win/2004/08/events/event}"

_PROVIDER_FILTER = (
    '<QueryList><Query Path="Application"><Select Path="Application">'
    "*[System[Provider[@Name='Application Error' or @Name='Application Hang'"
    " or @Name='Windows Error Reporting']]]</Select></Query></QueryList>"
)

# event id → short type tag shown in the archive table
TYPE_BY_ID = {
    1000: "crash",      # Application Error, faulting module + exception code
    1005: "crash",      # Application Error, container/medium variant
    1002: "hang",       # Application Hang, unresponsive UI thread
    1001: "report",     # Windows Error Reporting, the report it filed
}

_MAX_DETAIL = 12      # per-event data pairs kept in the payload
_MAX_LIMIT = 1000


def archive(limit: int = 200) -> dict:
    """Newest-first hang/crash records from the Application channel."""
    limit = max(1, min(int(limit or 200), _MAX_LIMIT))
    try:
        query = win32evtlog.EvtQuery(
            "Application",
            win32evtlog.EvtQueryChannelPath | win32evtlog.EvtQueryReverseDirection,
            _PROVIDER_FILTER,
        )
    except Exception as exc:
        raise MoslabError("wer_query_failed", f"event channel query failed: {exc}") from exc
    try:
        events = win32evtlog.EvtNext(query, limit + 1)   # +1 to detect truncation
    except Exception as exc:
        raise MoslabError("wer_read_failed", f"event read failed: {exc}") from exc

    capped = len(events) > limit
    items = []
    for ev in events[:limit]:
        try:
            items.append(_render_event(win32evtlog.EvtRender(
                ev, win32evtlog.EvtRenderEventXml)))
        except ET.ParseError:
            continue   # a malformed record is skipped, not fatal
    return {"total": len(items), "capped": capped, "limit": limit, "items": items}


def _render_event(xml: str) -> dict:
    """One event XML → archive row (time, type, app, code, module, path)."""
    x = ET.fromstring(xml)
    sys_el = x.find(f"{_NS}System")
    prov_el = sys_el.find(f"{_NS}Provider")
    eid = int(sys_el.find(f"{_NS}EventID").text)
    ts = sys_el.find(f"{_NS}TimeCreated").get("SystemTime")
    data: dict[str, str] = {}
    order: list[str] = []
    for i, d in enumerate(x.findall(f"{_NS}EventData/{_NS}Data")):
        name = d.get("Name") or f"data{i}"
        text = (d.text or "").strip()
        if text:
            if name not in data:
                order.append(name)
            data[name] = text
    detail = {k: data[k] for k in order[:_MAX_DETAIL]}
    return {
        "ts": ts,
        "id": eid,
        "type": TYPE_BY_ID.get(eid, f"evt{eid}"),
        "provider": prov_el.get("Name") or "",
        "app": data.get("AppName") or data.get("ApplicationName") or "",
        "code": data.get("ExceptionCode") or data.get("StatusCode") or "",
        "module": data.get("ModuleName") or "",
        "path": data.get("AppPath") or data.get("FilePath") or "",
        "hang": data.get("HangType") or "",
        "detail": detail,
    }

"""Syscalls endpoints: ntdll export census, whitelist catalog, whitelisted invocation."""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Query

from moslab.core import syscalls

router = APIRouter()


@router.get("/exports")
def exports(
    search: str | None = Query(None, max_length=64),
    category: str | None = Query(None),
    offset: int = Query(0, ge=0),
    limit: int = Query(400, ge=1, le=1000),
) -> dict:
    return syscalls.export_census(search=search, category=category, offset=offset, limit=limit)


@router.get("/catalog")
def catalog() -> dict:
    return syscalls.catalog()


@router.post("/invoke")
def invoke(body: dict) -> dict:
    name = body.get("name")
    if not isinstance(name, str) or not name:
        raise syscalls.MoslabError("bad_param", "name is missing")
    args = body.get("args") or {}
    if not isinstance(args, dict):
        raise syscalls.MoslabError("bad_param", "args must be an object")
    return syscalls.invoke(name, args)

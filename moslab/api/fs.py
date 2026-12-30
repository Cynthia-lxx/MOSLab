# -*- coding: utf-8 -*-
"""REST layer for fileattr (MOS 4.1 files + structure dissection; thin
forwarding, same pattern as api/vmpaging.py). Meta/streams/links/mft are
millisecond-scale reads. The experiment endpoints mutate files the user
picked (the frontend confirms before calling) and keep exactly one held
handle server-side. The dir/resolve/dirops/links endpoints serve the
dirtree page (MOS 4.2 + 4.3.4): one-level listing (with desktop.ini
localized folder names), per-component path resolution, confirmed
directory operations (delete carries a permanent/recycle mode) and the
three sharing forms. The iso endpoints serve fatsim (MOS 4.5.3); the
watch/usn endpoints serve fswatch (MOS 4.3.6, directory event stream +
admin-gated volume USN journal).
"""
from typing import Optional

from fastapi import APIRouter, Query
from pydantic import BaseModel

from moslab.core import fs

router = APIRouter()


class _HoldBody(BaseModel):
    path: str
    share: str = "rw"


class _ProbeBody(BaseModel):
    path: str
    share: str = "rw"


class _RangeBody(BaseModel):
    offset: int = 0
    length: int = 64


class _ReadProbeBody(BaseModel):
    path: str
    offset: int = 0
    length: int = 64


class _WriteBody(BaseModel):
    path: str
    offset: int = 0
    data: str = ""
    truncate: bool = False


@router.get("/meta")
def get_meta(path: str = Query(...)):
    return fs.file_meta(path)


@router.get("/streams")
def get_streams(path: str = Query(...)):
    return {"streams": fs.streams(path)}


@router.get("/links")
def get_links(path: str = Query(...)):
    return fs.hardlinks(path)


@router.get("/reparse")
def get_reparse(path: str = Query(...)):
    return fs.reparse_info(path)


@router.get("/mft")
def get_mft(path: str = Query(...)):
    return fs.mft_record(path)


class _PickBody(BaseModel):
    kind: str = "file"


@router.post("/pick")
def post_pick(body: _PickBody):
    """Native file/folder dialog (server-side; full path). Blocks until the
    user picks or cancels, so the frontend disables the trigger button."""
    return fs.pick(body.kind)


@router.post("/experiment/hold")
def post_hold(body: _HoldBody):
    return fs.hold(body.path, body.share)


@router.post("/experiment/release")
def post_release():
    return fs.release()


@router.post("/experiment/probe")
def post_probe(body: _ProbeBody):
    return fs.probe_open(body.path, body.share)


@router.post("/experiment/lock")
def post_lock(body: _RangeBody):
    return fs.lock_region(body.offset, body.length)


@router.post("/experiment/unlock")
def post_unlock(body: _RangeBody):
    return fs.unlock_region(body.offset, body.length)


@router.post("/experiment/read_probe")
def post_read_probe(body: _ReadProbeBody):
    return fs.try_read(body.path, body.offset, body.length)


@router.post("/experiment/write")
def post_write(body: _WriteBody):
    return fs.write_bytes(body.path, body.offset, body.data, body.truncate)


@router.get("/experiment/read")
def get_read(path: str = Query(...), offset: int = Query(0), length: int = Query(fs.READ_WINDOW_MAX)):
    return fs.read_bytes(path, offset, length)


# ---------------------------------------------------------------- dirtree (MOS 4.2 + 4.3.4)

@router.get("/dir")
def get_dir(path: str = Query(...), limit: int = Query(fs.DIR_LIST_MAX)):
    return fs.list_dir(path, limit)


class _ResolveBody(BaseModel):
    base: str
    rel: str = ""


@router.post("/resolve")
def post_resolve(body: _ResolveBody):
    return fs.resolve_path(body.base, body.rel)


class _PathBody(BaseModel):
    path: str


class _DeleteBody(BaseModel):
    path: str
    mode: str = "permanent"   # permanent | recycle


@router.post("/dirops/mkdir")
def post_mkdir(body: _PathBody):
    return fs.mkdir(body.path)


@router.post("/dirops/rmdir")
def post_rmdir(body: _PathBody):
    return fs.rmdir(body.path)


class _RenameBody(BaseModel):
    src: str
    dst: str


@router.post("/dirops/rename")
def post_rename(body: _RenameBody):
    return fs.rename(body.src, body.dst)


@router.post("/dirops/delete")
def post_delete(body: _DeleteBody):
    if body.mode == "recycle":
        return fs.recycle_entry(body.path)
    return fs.delete_entry(body.path)


class _LinkBody(BaseModel):
    target: str
    link: str


@router.post("/links/hardlink")
def post_hardlink(body: _LinkBody):
    return fs.create_hardlink(body.target, body.link)


@router.post("/links/symlink")
def post_symlink(body: _LinkBody):
    return fs.create_symlink(body.target, body.link)


@router.post("/links/junction")
def post_junction(body: _LinkBody):
    return fs.create_junction(body.link, body.target)


# ---------------------------------------------------------------- fatsim ISO 9660 (MOS 4.5.3)

from moslab.core import iso9660   # noqa: E402  (thin forwarding module)


class _IsoLsBody(BaseModel):
    path: str
    lbn: int


@router.post("/iso/parse")
def post_iso_parse(body: _PathBody):
    return iso9660.parse(body.path)


@router.post("/iso/ls")
def post_iso_ls(body: _IsoLsBody):
    return iso9660.ls(body.path, body.lbn)


# ---------------------------------------------------------------- fswatch (MOS 4.3.6)

from moslab.core import fswatch     # noqa: E402  (thin forwarding module)


class _WatchStartBody(BaseModel):
    path: str
    subtree: bool = True


class _UsnBody(BaseModel):
    letter: str = "C:"
    max_records: int = fswatch.USN_RECORDS_MAX_DEFAULT


@router.post("/watch/start")
def post_watch_start(body: _WatchStartBody):
    return fswatch.start(body.path, body.subtree)


@router.post("/watch/stop")
def post_watch_stop():
    return fswatch.stop()


@router.get("/watch/state")
def get_watch_state():
    return fswatch.snapshot()


@router.get("/watch/events")
def get_watch_events(since: int = Query(0), limit: int = Query(fswatch.EVENTS_PULL_MAX)):
    return fswatch.events(since, limit)


@router.get("/usn/volumes")
def get_usn_volumes():
    return {"admin": fswatch.is_admin(), "volumes": fswatch.volumes()}


@router.post("/usn/read")
def post_usn_read(body: _UsnBody):
    return fswatch.usn_read(body.letter, body.max_records)


# ---------------------------------------------------------------- fsbench (MOS 4.3.7/4.4)

from moslab.core import fsbench     # noqa: E402  (thin forwarding module)


class _BootBody(BaseModel):
    letter: str = "C:"


class _BenchPrepareBody(BaseModel):
    dir: str
    size_mb: int = 64
    write_mode: str = "random"      # random | zeros
    unbuffered: bool = True


class _BenchRunBody(BaseModel):
    session: str
    profile: str = "seq1m-q1t1"
    direction: str = "read"         # read | write
    warmup: bool = False
    round_index: int = 0


class _BenchCleanupBody(BaseModel):
    session: str


class _SlackBody(BaseModel):
    path: str
    force: bool = False


@router.get("/bench/volumes")
def get_bench_volumes():
    return fsbench.volumes()


@router.post("/bench/boot")
def post_bench_boot(body: _BootBody):
    return fsbench.boot_sector(body.letter)


@router.post("/bench/io/prepare")
def post_bench_io_prepare(body: _BenchPrepareBody):
    return fsbench.io_prepare(body.dir, size_mb=body.size_mb,
                              write_mode=body.write_mode, unbuffered=body.unbuffered)


@router.post("/bench/io/run")
def post_bench_io_run(body: _BenchRunBody):
    return fsbench.io_run(body.session, profile=body.profile,
                          direction=body.direction, warmup=body.warmup,
                          round_index=body.round_index)


@router.get("/bench/io/progress")
def get_bench_io_progress(session: str = Query(...)):
    """Live phase progress (done/total ops); polled while a run call is
    in flight so multi-minute phases on slow devices report x/x."""
    return fsbench.io_progress(session)


@router.post("/bench/io/cleanup")
def post_bench_io_cleanup(body: _BenchCleanupBody):
    return fsbench.io_cleanup(body.session)


@router.post("/bench/slack")
def post_bench_slack(body: _SlackBody):
    return fsbench.slack(body.path, force=body.force)


@router.post("/bench/extents")
def post_bench_extents(body: _PathBody):
    return fsbench.extents(body.path)

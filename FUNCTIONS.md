# MOSLab FUNCTIONS

Technical reference for every page (data sources, permission gates, known limits). The
user-facing overview lives in [README.md](README.md).

## Architecture

Three layers, one process per concern:

- `moslab/core/`, the ctypes implementation layer. Every capability is a plain Python
  function calling documented Win32/NT APIs, raising one unified error type
  (`MoslabError` with a machine-readable code).
- `moslab/api/`, a thin FastAPI REST layer that forwards to core and converts errors to
  HTTP responses. Routers mount under `/api/<feature>`.
- `moslab/web/`, a vanilla-JS SPA. Each page is a lazy-loaded ES module registered in
  `app.js`; the stack is framework-free and needs no build step.
- `moslab/clientapp.py`, the embedded desktop client (a uvicorn server thread inside a
  pywebview/WebView2 window). Settings changes hot-apply in this mode (port change restarts
  the server thread, console toggle relaunches the process).

The server binds `127.0.0.1` only, serves a single local user, and marks every response
`Cache-Control: no-store` so stale assets can never mask a code change. Startup streams
per-phase timings through a bootlog that feeds the boot progress page.

### Shared infrastructure

These five pieces serve every page, so they are described once here.

- **Quick inspector**, nearly every displayed number, path and timestamp carries a
  `data-inspect` payload; clicking it opens a breakdown card with radix, byte-size, address,
  timestamp, rate, string (UTF-8/UTF-16 bytes and code points), hex-chunk, IEEE-754 bit
  pattern and filesystem-path views.
- **Handoff**, any element can declare a payload (`data-send` button or `data-handoff`
  right-click menu). The object lands in a localStorage slot for the target page and is
  claimed (prefill plus immediate query) on mount, surviving both SPA navigation and full
  reloads. Typed channels today are `process`, `module`, `vaddr` and `path`.
- **Tooltips**, every button carries a `data-tip`, resolved through one document-level
  delegate in the current UI language.
- **Motion**, all state changes animate through short keyframe transitions (120-180 ms),
  every duration multiplied by `--motion-scale` so the reduce-motion setting scales the whole
  UI to zero.
- **Bilingual i18n**, Chinese and English dictionaries ship in `i18n.js`; switching
  re-resolves the DOM live and persists to localStorage.

## Page reference

### Basics group

| Page | What it shows | Data source |
|---|---|---|
| Syscalls | ntdll export census, read-only `Nt` call bench | local `ntdll.dll` PE export table, whitelisted ctypes calls |
| Shell | real multi-session terminal | pywinpty (ConPTY) |
| Win32 API | parameterized call bench with a call queue | whitelisted ctypes runner in a worker process |
| Address Space | per-process region and module maps, hex preview, static disassembly | `VirtualQueryEx`, `EnumProcessModulesEx`, `ReadProcessMemory`, capstone |
| PE Files | header overlay, sections, imports, exports, resources, disassembly, signature | pefile, capstone, dbghelp |

- **Syscalls** parses the local `ntdll.dll` export table directly (no static dump) and
  classifies every symbol. Invocation is restricted to a read-only whitelist; names outside
  it are rejected with `not_whitelisted`. The only light side effect is `NtDelayExecution`.
- **Win32 API** declares every callable with a parameter schema and a side-effect level
  (`safe` or `observable`). A call queue chains steps where any string argument may reference
  an earlier result (`$N`, `$N.ret`, `$N.out.<field>`). Execution happens in a dedicated
  worker child process, so a crashing call costs a worker restart instead of the lab.
- **Address Space** opens targets with `PROCESS_QUERY_LIMITED_INFORMATION | VM_READ` only.
  Protected system processes that cannot open this way are skipped individually. The hex
  preview caps at 256 bytes and must land inside committed, readable regions. The
  disassembly tab decodes the same gated memory through capstone. Region-relative offsets
  stay separate from virtual addresses, invalid bytes become `.byte` data entries, and
  direct jump/call targets inside the listing are wired into flow edges (lane geometry is
  computed in the core so the frontend only draws lines).
- **PE Files** parses a picked or uploaded file with pefile, cached per
  (path, mtime, size) so a 20 MB system binary is not re-parsed on every tab switch. The
  header overlay paints every struct field onto the raw header bytes (field tables generated
  from pefile's own offset metadata); a field click deep-links into the hex view at that file
  offset. Imports, exports, resources, signature, strings and a section-tinted hex view are
  all read-only. Disassembly is linear x86-64 via capstone with a cross-reference map
  (call/jmp targets in executable sections) and rip-relative IAT annotation; MSVC mangled
  names undecorate through `dbghelp.UnDecorateSymbolName`. Resource replacement rebuilds the
  whole `.rsrc` section (the Resource Hacker approach), writes the result to a new file and
  keeps an automatic `.bak` when overwriting the original.

### Processes and threads group

| Page | What it shows | Data source |
|---|---|---|
| Processes | process, thread and job snapshots | `NtQuerySystemInformation(SystemProcessInformation)` |
| Sync Objects | sync-object workbench, system-wide handle scan | kernel objects plus `SystemExtendedHandleInformation` |
| Scheduling | core topology, priority workbench, scheduling differential | `SystemProcessorPerformanceInformation`, priority/affinity APIs |

- **Processes** is fully read-only and opens zero handles to targets (the snapshot walks the
  system information buffer). Thread start addresses are attributed to modules on selection.
- **Sync Objects** runs a three-tier structure. The workbench creates named mutexes,
  semaphores and events inside the service process and reads kernel state back through
  `NtQuery*`, so side effects stay self-process. The system-wide handle scan (manual trigger,
  results cached) walks `SystemExtendedHandleInformation`; object-type indexes are resolved
  dynamically per boot by duplicating sample handles, never hard-coded.
- **Scheduling** mirrors that structure. The workbench really applies priority class,
  dynamic-boost toggle, affinity mask and per-thread relative priorities to a picked target
  process and reads the values back. The differential scan diffs per-thread kernel and user
  times between two snapshots (manual trigger, cached).

### Memory management group

| Page | What it shows | Data source |
|---|---|---|
| Working Set View | page-level working set with shared-page attribution | `QueryWorkingSet(Ex)` plus a `VirtualQueryEx` region walk |
| Working Set Lab | trim, WS limits, fault rates, page locking | `EmptyWorkingSet`, `SetProcessWorkingSetSizeEx`, `VirtualLock` |
| Shared & Mapped | named sections, file mapping, shared modules | `CreateFileMappingW`, `MapViewOfFile`, `GetMappedFileNameW` |
| Virtual Paging | four-level walk, TLB comparison, page sizes, WOW64 segments | memory-info APIs, `GetThreadSelectorEntry` |

- **Working Set View** keeps aggregation in the core. The quick layer returns totals only,
  the deep scan (explicit trigger, cached per pid) attributes every page to its region and
  module before any row crosses the API.
- **Working Set Lab** is the designated write module of the group. Trim and WS limits act
  only on the explicitly picked target process; page locking exists in the API as
  process-local only (`VirtualLock` has no cross-process form), so it strictly targets the
  service process itself.
- **Shared & Mapped** demonstrates cross-process sharing with a resident peer process that
  opens a named section and reports its identity through protocol slots in the shared memory
  itself; `QueryWorkingSetEx` on both sides shows the shared bit and share count of the same
  pages.
- **Virtual Paging** reconstructs the four-level translation walk from live memory info and
  times TLB hits against misses on real pages. The WOW64 segment view spawns a suspended
  32-bit child, reads its selectors via `GetThreadSelectorEntry`, then terminates it
  (explicit trigger, short cache), since x64 native segments are flat.

### File system group

| Page | What it shows | Data source |
|---|---|---|
| File Dossier | metadata card, named streams, hard-link paths, reparse points, MFT dissection, file experiments | `GetFileAttributesExW`, `FindFirstStreamW`, `FindFirstFileNameW`, `FSCTL_GET_REPARSE_POINT`, `FSCTL_GET_NTFS_FILE_RECORD` |
| Directories & Paths | lazy tree, path-resolution walk, directory ops, three sharing forms | `FindFirstFileW`, `GetFullPathNameW`, `GetFinalPathNameByHandle`, `CreateHardLinkW`, `CreateSymbolicLinkW`, `FSCTL_SET_REPARSE_POINT` |
| File Watch | directory event stream, volume USN change journal | `ReadDirectoryChangesW`, `FSCTL_QUERY_USN_JOURNAL`, `FSCTL_READ_USN_JOURNAL` |
| Volume & Bench | volume overview, boot-sector dissection, I/O benchmark, slack sampling, extent run lists | `GetVolumeInformationW`, `GetDiskFreeSpaceW/ExW`, volume device read, `FSCTL_GET_RETRIEVAL_POINTERS` |

- **File Dossier** keeps exactly one held handle server-side for the share-mode experiment;
  region locks use `LockFileEx` with read-conflict probes (error 33); byte writes go through
  an armed two-step confirm on the frontend.
- **Directories & Paths** lists one level at a time with a hard cap of 200 entries per
  expand (the reparse tag comes straight from the find data, and each listed entry costs one
  attribute-only handle for its link count). Mutating operations confirm twice in the UI and
  re-diff the affected tree level in place.
- **File Watch** runs one global watcher session. A daemon thread does blocking
  `ReadDirectoryChangesW` reads and `CancelIoEx` breaks the loop at shutdown, so network or
  removable paths can never hang the stop. Events land in a bounded ring buffer with
  monotonic sequence numbers; the page polls with `?since=` and rename pairs are merged
  server-side. Paths on non-fixed drives or non-NTFS/ReFS volumes are flagged
  timeout-protected before watching starts. The volume-level USN journal needs
  `GENERIC_READ` on `\\.\X:`, which Windows only grants to elevated processes, so non-admin
  callers get a restricted marker and stay on directory-level events.
- **Volume & Bench** loads the volume overview on mount (millisecond scale, cached with a
  force flag). The boot-sector view reads `\\.\X:` sector 0 (admin-gated) and dissects the
  BPB per NTFS / FAT12/16/32 / exFAT layout; a field row click highlights its bytes in the
  hex view. The I/O benchmark runs CrystalDiskMark-style profiles on a scratch session file
  that is deleted afterwards, with prepare, run and cleanup phases driven one by one from
  the frontend, warmup passes unscored. Slack sampling reports logical size vs
  cluster-rounded on-disk usage per directory (session-cached); extents decode
  `FSCTL_GET_RETRIEVAL_POINTERS` run lists, and a denied FSCTL maps to the restricted marker.

### Input/Output group

| Page | What it shows | Data source |
|---|---|---|
| Clock & Timers | three clock sources, timer resolution, sleep/jitter experiments | `QueryPerformanceCounter`, `GetTickCount64`, `NtQueryTimerResolution`, `timeBeginPeriod`, waitable timers |
| Devices & Drivers | live PnP tree, allocated resources, kernel module list | cfgmgr32 (`CM_Get_Child/Sibling/...`), WMI `Win32_AllocatedResource`, `NtQuerySystemInformation(SystemModuleInformation)` |
| Physical Drives | drive geometry, letter mapping, storage health, write benchmark | `IOCTL_DISK_GET_DRIVE_GEOMETRY_EX`, `IOCTL_STORAGE_QUERY_PROPERTY`, SMART/SAT ioctls, NVMe health log page |
| Input & Display | raw input stream, HID devices, monitors, thin-client card, input injection | `RegisterRawInputDevices` (RIDEV_INPUTSINK pump), `GetRawInputDeviceList`, `EnumDisplayMonitors` + EDID, WTS queries, `SendInput` |
| Power | power status, sleep-state capabilities, scheme timeouts, schemes | `GetSystemPowerStatus`, `CallNtPowerInformation`, `PowerEnumerate` + `PowerReadAC/DCValueIndex` |

- **Clock & Timers** reads QPC, the tick counter and UTC system time side by side and
  reports the uptime skew between the independent sources. The sleep experiment measures
  how long `Sleep(1)` actually takes; with a period set, `timeBeginPeriod` raises the timer
  resolution and `timeEndPeriod` restores it in a `finally` block, so the classic contrast
  (about 15.6 ms per sleep at the default resolution vs about 1.5 ms at 1 ms) is measured
  in one explicit run. The jitter experiment compares a plain waitable timer against
  `CREATE_WAITABLE_TIMER_HIGH_RESOLUTION` and plots consecutive wake deltas. The resolution
  change is global to the system and never left applied.
- **Devices & Drivers** expands the PnP tree one layer per request (dirtree-style lazy,
  capped per layer). The resource view runs a WMI COM query that costs seconds, so it is
  session-cached with a force flag. The kernel module list rides
  `SystemModuleInformation`; record stride and field offsets are pinned empirically on
  x64, and `ImageBase` is zeroed by the kernel for non-admin callers on current builds
  (the page shows the module without a base in that case). Per-device detail ties the tree
  to the module table through the service `ImagePath` in the registry.
- **Physical Drives** queries geometry and bus/vendor/serial descriptors through a
  zero-access handle (`dwDesiredAccess = 0`), so no elevation is needed for the overview;
  drive letters map onto disks via `IOCTL_VOLUME_GET_VOLUME_DISK_EXTENTS`. The health view
  opens the drive with `GENERIC_READ` (admin-gated by nature; access denied maps to a
  neutral restricted reply). NVMe drives read the 512-byte health log page through
  `StorageDeviceProtocolSpecificProperty`, ATA/SATA drives read SMART attributes with the
  USB SAT pass-through as fallback, both ending in a CrystalDiskInfo-style status judgment
  (good / caution / bad / unknown) with structured reasons. Exotic bridges that support
  neither channel get an unsupported reply. The write benchmark runs buffered and
  unbuffered profiles on a scratch file that is deleted afterwards, explicit trigger only.
- **Input & Display** keeps four independent probes in one page. The raw-input session is a
  backend message-pump thread that registers mouse and keyboard as `RIDEV_INPUTSINK` sinks
  and turns `WM_INPUT` into ring-buffer events; start/stop is explicit, the session keeps
  recording while you navigate away, and the next mount catches up from the last sequence
  number. The injection row sends `SendInput` events (a 1 px cursor nudge with its mirror
  plus an inert F15 press/release) that surface in the stream like physical ones. HID
  details come from `RIDI_DEVICEINFO`, monitor cards from `EnumDisplayMonitors` with
  per-monitor DPI and a unique resolution-times-refresh mode list, and the EDID block
  (vendor, product, serial, production week) is read-only from the registry device
  parameters. The thin-client card reports `SM_REMOTESESSION` and WTS session details.
- **Power** reads the plain power status card, the firmware-offered sleep states
  (`SystemPowerCapabilities` incl. modern standby and hibernation file presence) and the
  active scheme's sleep/display timeouts. The power request list is not reachable through
  any documented API, so the scheme-level view of when the system will sleep or blank the
  display is shown instead. Everything is read-only; the scheme list marks the active one
  via `PowerGetActiveScheme`.

### Deadlock group

| Page | What it shows | Data source |
|---|---|---|
| Deadlock Lab | live deadlock scenes, wait-chain traversal, detection, recovery | `moslab.core.dlock_child` subprocess, WCT (`GetThreadWaitChain`), child hold/wait bookkeeping |

- **Deadlock Lab** runs each scene in an independent subprocess (`dlock_child`), because a
  deadlocked thread cannot be terminated in place, so a killable child is the only clean
  recovery path, and the main process never blocks on it. Detection runs on two tracks,
  the official wait chain traversal (primary; covers mutex, critical-section and semaphore
  chains) plus the child's own hold/wait bookkeeping (the side channel that also covers
  communication and SRW scenes where the wait chain is blind). The textbook detection
  algorithm runs on the real allocation/request matrix derived from that bookkeeping, not
  on canned data. Recovery terminates and restarts the child. WCT walks and observations
  run only on explicit requests; deadlocked threads are blocked and burn zero CPU between
  beats.

### Simulations group (amber)

| Page | What it simulates |
|---|---|
| Classic IPC Problems | dining philosophers, readers and writers, the sleeping barber |
| Page Replacement | several replacement algorithms racing on one reference string |
| Allocator Lab | first fit, best fit, worst fit and buddy system sharing one request stream |
| File Allocation | contiguous, linked, indexed, i-node and log-structured implementations on one op stream, LFS segments and checkpoints in depth |
| FAT Lab | FAT12/16/32 volume model on an op stream, dirent/LFN on-disk dissection, FAT vs i-node head-to-head |
| Disk Arm Scheduling | FCFS, SSTF, SCAN, C-SCAN and LOOK walking one shared request queue in parallel lanes, hot-zone mode |
| Banker & Safe State | resource trajectory, single- and multi-resource banker with a stepped safety search |
| Calculator | standard and programmer modes (radix, width, bitwise ops), memory row and history |

These pages touch no operating-system APIs; the amber group header and the amber icon in the
sidebar state that at a glance (hovering the entry says so in words as well). Two borders
are softer. The FAT lab adds a read-only ISO9660 dissection of a picked local `.iso` file
(cap 2 GB, `/api/fs/iso/*`), and the calculator is a faithful port of a real calculator
engine's command semantics, both still read-only where they leave the page.

### Settings group

| Page | What it shows |
|---|---|
| Server & Runtime | port, embedded-client behavior, live terminal mirror, saved-settings hot-apply |
| Appearance | theme hue and language switching with instant apply |

Settings changes hot-apply in the embedded client (a port change restarts the server
thread, a console toggle relaunches the process); the port persists so a plain launch
reuses the last one.

## Permission gates and safety boundaries

- Most pages run with normal user rights. The admin-gated reads and writes, each degrading
  to a one-line neutral note with the available data still shown:
  - MFT record dissection opens the volume device (`FSCTL_GET_NTFS_FILE_RECORD`).
  - Symlink creation needs developer mode or the same elevation
    (`SeCreateSymbolicLinkPrivilege`).
  - Boot-sector dissection and the USN journal read `\\.\X:` with `GENERIC_READ`.
  - Storage health opens the physical drive with `GENERIC_READ` (geometry stays
    zero-access, so the overview works without elevation).
  - The kernel module list hides `ImageBase` for non-admin callers on current builds
    (the kernel zeroes it).
- The service binds loopback only and is designed for a single local user; it should stay
  off the network.
- Read-only pages never open write primitives (the address-space module has no
  `VirtualAllocEx` / `WriteProcessMemory` at all). Mutating experiments (share-mode holds,
  region locks, byte writes, directory operations, link creation) require an explicit pick
  plus an armed two-step confirm, and their side effects stay on the paths you chose.
- Invocation benches accept whitelisted calls only; the syscall bench rejects anything
  outside its read-only list, and the Win32 bench grades every button by side-effect level.
- Benchmark and experiment scratch files (I/O bench write targets) are deleted when the run
  ends. PE resource replacement writes a new file and keeps an automatic `.bak` before
  overwriting an original.

## Testing

- `tests/` holds the pytest suite for the core layer (snapshot shapes, parsers, path and
  error contracts, 282 tests at the time of writing).
- A set of headless-Edge DOM probes drives the real UI over CDP during development (page
  mounts, per-feature assertions, bilingual checks, zero-console-error gates). They are local
  development tools and are not shipped with the repository.

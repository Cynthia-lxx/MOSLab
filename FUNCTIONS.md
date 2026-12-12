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
| Address Space | per-process region and module maps, hex preview | `VirtualQueryEx`, `EnumProcessModulesEx`, `ReadProcessMemory` |

- **Syscalls** parses the local `ntdll.dll` export table directly (no static dump) and
  classifies every symbol. Invocation is restricted to a read-only whitelist; names outside
  it are rejected with `not_whitelisted`. The only light side effect is `NtDelayExecution`.
- **Win32 API** declares every callable with a parameter schema and a side-effect level
  (`safe` or `observable`). A call queue chains steps where any string argument may reference
  an earlier result (`$N`, `$N.ret`, `$N.out.<field>`). Execution happens in a dedicated
  worker child process, so a crashing call costs a worker restart instead of the lab.
- **Address Space** opens targets with `PROCESS_QUERY_LIMITED_INFORMATION | VM_READ` only.
  Protected system processes that cannot open this way are skipped individually. The hex
  preview caps at 256 bytes and must land inside committed, readable regions.
- **Shell** detects shells in two tiers (a millisecond existence check on known install
  locations, and a manual PATH-wide deep scan cached to `data/shell_scan.json`). Custom
  shells persist in `data/shell_custom.json`.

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

- **File Dossier** keeps exactly one held handle server-side for the share-mode experiment;
  region locks use `LockFileEx` with read-conflict probes (error 33); byte writes go through
  an armed two-step confirm on the frontend.
- **Directories & Paths** lists one level at a time with a hard cap of 200 entries per
  expand (the reparse tag comes straight from the find data, and each listed entry costs one
  attribute-only handle for its link count). Mutating operations confirm twice in the UI and
  re-diff the affected tree level in place.

### Simulations group (amber)

| Page | What it simulates |
|---|---|
| Classic IPC Problems | dining philosophers, readers and writers, the sleeping barber |
| Page Replacement | several replacement algorithms racing on one reference string |
| Allocator Lab | first fit, best fit, worst fit and buddy system sharing one request stream |

These pages touch no operating-system APIs; the amber group header and the amber icon in the
sidebar state that at a glance (hovering the entry says so in words as well).

## Permission gates and safety boundaries

- Everything runs with normal user rights except two gates. MFT record dissection opens the
  volume device (`FSCTL_GET_NTFS_FILE_RECORD`) and needs an elevated process. Symlink
  creation needs developer mode or the same elevation (`SeCreateSymbolicLinkPrivilege`).
  Both degrade to a one-line neutral note with the available data still shown.
- The service binds loopback only and is designed for a single local user; it should stay
  off the network.
- Read-only pages never open write primitives (the address-space module has no
  `VirtualAllocEx` / `WriteProcessMemory` at all). Mutating experiments (share-mode holds,
  region locks, byte writes, directory operations, link creation) require an explicit pick
  plus an armed two-step confirm, and their side effects stay on the paths you chose.
- Invocation benches accept whitelisted calls only; the syscall bench rejects anything
  outside its read-only list, and the Win32 bench grades every button by side-effect level.

## Testing

- `tests/` holds the pytest suite for the core layer (snapshot shapes, parsers, path and
  error contracts, 120 tests at the time of writing).
- A set of headless-Edge DOM probes drives the real UI over CDP during development (page
  mounts, per-feature assertions, bilingual checks, zero-console-error gates). They are local
  development tools and are not shipped with the repository.

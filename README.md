<p align="center">
  <img src="/assets/banner.png" alt="MOSLab" height="160px">
</p>

<h1 align="center">MOSLab</h1>

<p align="center">
  A local lab for watching Windows work.<br>
  Every page talks to the real operating system through documented Win32 and NT APIs,
  so what you see is what your machine is actually doing.
</p>

<p align="center">
  <img alt="License" src="https://img.shields.io/badge/License-GPL--3.0-blue?style=for-the-badge">
  <img alt="Platform" src="https://img.shields.io/badge/Platform-Windows%2010%20%7C%2011%20x64-0078D6?style=for-the-badge">
  <img alt="Python" src="https://img.shields.io/badge/Python-3.12%2B-3776AB?style=for-the-badge">
</p>

## Screenshots

![Address space page, region table and a hex dump with the inspector card open](/assets/addressspace.png)
![Win32 API page, export list and a composed call sequence](/assets/win32api.png)

<details>
<summary><strong>More Screenshots</strong></summary>

![Inspector card over a displayed number, radix, bytes and bit patterns](/assets/inspector.png)
![Priority lab, priority class, processor affinity and per-thread priorities](/assets/scheduling.png)
![Working-set lab, fault rate before and after a trim](/assets/wslab.png)
![TLB speedup comparison, effective access time with and without TLB](/assets/vmpaging.png)
![Free-memory allocator lab, four allocation policies and their fragmentation over time](/assets/memalloc.png)

</details>

## Features

Each navigation group gets one panel below; the amber group holds the pure simulations
that touch no operating-system APIs.

<details>
<summary><strong>Across every page</strong></summary>

  - Click any displayed number, path or timestamp for a breakdown card, from radix and
    byte size to IEEE-754 bit patterns and file paths
  - Right-click a process row, a file path or an address and send it to another page
  - Chinese and English interfaces, switchable live
  - All state changes animate through short transitions, scaled to zero by the
    reduce-motion setting

</details>

<details>
<summary><strong>Basics</strong></summary>

  - The syscalls page enumerates the `ntdll` export table and offers a read-only bench
    for selected `Nt` calls
  - The Win32 API page is a call bench backed by an auto-discovered export library, with
    hazard grading on every call and a worker process between the lab and a crashing call
  - The address space page draws virtual-memory region and module maps per process, with
    a hex preview and a capstone static disassembly wired with jump/call flow edges
  - The PE page paints every header field byte-exact onto the raw bytes, then adds
    sections, imports, exports, resources, strings, the signature, x86-64 disassembly
    with cross references, MSVC demangling and resource replacement
  - The Shell page is a real terminal driven by ConPTY

</details>

<details>
<summary><strong>Processes and threads</strong></summary>

  - Enumerate processes, threads and jobs from NT system snapshots
  - Create and drive real semaphore, mutex and event objects in a workbench
  - A system-wide handle scan with object types resolved dynamically per boot
  - Watch Windows priority levels, affinity and scheduling behavior live on a picked target

</details>

<details>
<summary><strong>Memory management</strong></summary>

  - Page-level working-set inspection with shared-page attribution
  - A working-set lab for trimming, minimum and maximum limits, fault rates and locked
    pages
  - Named shared segments and mapped files, with a resident peer process for
    cross-process experiments
  - A four-level page-table walk with a TLB speed-up comparison and real page sizes

</details>

<details>
<summary><strong>File system</strong></summary>

  - A file dossier per path, with metadata, NTFS named streams, hard-link paths and
    reparse points
  - MFT record dissection down to the attribute chain and cluster runs, when the process
    runs elevated
  - A lazily expanded directory tree, a path-resolution walk through every component and
    directory operations behind a confirmation step
  - Hard links, symlinks and junctions created side by side for one target
  - A directory event stream over `ReadDirectoryChangesW` and the volume-level USN change
    journal
  - Volume overview, boot-sector dissection per NTFS / FAT / exFAT layout, a
    CrystalDiskMark-style I/O benchmark, cluster-slack sampling and file extent run lists

</details>

<details>
<summary><strong>Input and output</strong></summary>

  - Three clock sources read side by side, timer resolution control, and Sleep(1) and
    waitable-timer jitter experiments
  - The live PnP device tree, allocated hardware resources and the loaded kernel module
    list
  - Physical drive geometry and SMART / NVMe storage health with a good / caution / bad
    judgment, plus buffered and unbuffered write benchmarks
  - A raw mouse and keyboard input stream, HID device details, monitor modes with DPI and
    EDID identity, thin-client detection and SendInput injection
  - Power status, firmware-offered sleep states, scheme timeouts and the registered
    scheme list

</details>

<details>
<summary><strong>Deadlock</strong></summary>

  - Live deadlock scenes in a killable child process
  - Official wait-chain traversal plus the child's own hold/wait bookkeeping, so chains
    the wait chain cannot see are covered too
  - The textbook detection algorithm running on the real allocation/request matrix, and
    recovery by terminating and restarting the child

</details>

<details>
<summary><strong>Simulations</strong></summary>

  - Page replacement algorithms racing on one reference string
  - Allocation strategies (first fit, best fit, worst fit and buddy) sharing one request
    stream
  - Five file implementations (contiguous, linked, indexed, i-node, log-structured) on
    one operation stream, with LFS segments and checkpoints in depth
  - A FAT12/16/32 volume lab with on-disk dirent/LFN dissection and a read-only ISO9660
    dissection of a picked .iso file
  - Disk-arm scheduling (FCFS, SSTF, SCAN, C-SCAN, LOOK) walking one request queue in
    parallel lanes
  - Resource trajectories and the banker's algorithm with a stepped safety search
  - A standard and programmer calculator (radix, width, bitwise operations, memory,
    history)

</details>

<details>
<summary><strong>Settings</strong></summary>

  - Port and embedded-client behavior with hot-apply in the desktop client, plus a live
    terminal mirror
  - Theme hue and language switching with instant apply

</details>

## Requirements

- Windows 10 or 11 (x64)
- WebView2 runtime for the embedded desktop client, preinstalled on Windows 11
- Most pages run with normal user rights, the elevated views are listed under
  [Permissions](#permissions)

## Getting started

### Way 1, the release package

Download `moslab-0.1.0-py3.12.10-windows-x86_64-slim.zip` from the
[Releases](https://github.com/Cynthia-lxx/MOSLab/releases) page, extract it
anywhere and run `moslab.exe`. Nothing is installed and no registry entry is
written, user data lives in a `data` folder next to the executable. The server
binds `127.0.0.1` and opens a browser tab on launch.

```bash
moslab.exe               # browser mode, the default
moslab.exe --gui         # embedded desktop client (pywebview window)
moslab.exe --port 8766   # custom port
```

> The port persists in the settings page, so a plain `moslab.exe` reuses the
> last port. If the port is taken, change it there or pass `--port`.

### Way 2, from source

Clone the repository and create the virtual environment

```bash
git clone https://github.com/Cynthia-lxx/MOSLab.git
cd MOSLab
py -3.12 -m venv .venv
```

> If `py` is not recognized, install Python 3.12+ from python.org and enable
> **Add python.exe to PATH** during setup, then reopen the terminal.

Install the dependencies

```bash
.venv\Scripts\python.exe -m pip install -r requirements.txt
```

> The project is developed and tested on Python 3.12. Keep the venv on 3.12
> for a smooth install of every wheel, including `keystone-engine`.

Launch the backend and open a browser tab

```bash
.venv\Scripts\python.exe main.py
```

Embedded desktop client, a pywebview window over the same backend

```bash
.venv\Scripts\MOSLab.exe main.py --gui
```

> MOSLab.exe is a copy of the base pythonw.exe with the brand icon baked
> into its PE resources, so the Windows taskbar button shows the MOSLab
> artwork. It reads the venv's pyvenv.cfg like any full interpreter, and
> is regenerated by `scripts\make_dev_launcher.py` (re-run it after
> rebuilding the venv or upgrading Python). Plain
> `.venv\Scripts\python.exe main.py --gui` works too, but the taskbar
> button then shows the Python logo.

Useful flags

```bash
.venv\Scripts\python.exe main.py --port 8766 --no-browser
```

> The port persists in the settings page, so a plain `main.py` reuses the last port.
> If the port is taken, change it there or pass `--port`.

## Permissions

Most pages run with normal user rights. Some features ask more. MFT record dissection wants an
elevated process, symlink creation wants developer mode or the same elevation, and the
boot-sector, USN journal and storage-health views open volume or drive devices that
Windows only grants to elevated processes. When the right is missing, the page says so in
a note and still shows the available data. Start the terminal as administrator before
launching MOSLab to enable them.

The server binds `127.0.0.1` only and is meant for a single local user, so keep it off
the network. Every experiment that touches files runs on the path you pick, behind a
confirmation step.

## Documentation

Per-page data sources, APIs, permission gates and known limits live in
[`FUNCTIONS.md`](FUNCTIONS.md).

## Credits & Special Thanks

This project is licensed under the [GPL-3.0 License](LICENSE).

### The book

Special thanks to Andrew S. Tanenbaum and Herbert Bos. *Modern Operating Systems* shaped
every chapter of this lab, and watching the ideas in that book actually run on a real
machine is what the project is about.

### Interface design

- [osu!lazer](https://github.com/ppy/osu) (MIT), the design language behind the interface.
  The theme tokens, motion system and the `ui-*` custom-element kit vendored under
  `moslab/web/vendor/` are derived from an MIT-licensed source snapshot of the game client
  (see `moslab/web/vendor/manifest.json`); the osu!/ppy brands are not used
- [ImHex](https://github.com/WerWolv/ImHex) (GPL-2.0), reference for the interface layout,
  the disassembly views and the screenshot style, studied read-only

### Reference projects

Studied read-only during development and kept in a local `Refs/` folder, not
redistributed.

- [Files](https://github.com/files-community/Files) (MIT / MPL-2.0), natural-order
  sorting, recycle-bin deletion, desktop.ini localized folder names, reparse-point
  classification and instant filtering for the file-system pages
- [Task Explorer](https://github.com/GameTechWorks/TaskExplorer) (GPL-3.0), reference
  for process, handle and memory inspection
- [Windows Calculator](https://github.com/microsoft/calculator) (MIT), UI reference and
  the calculator semantics ported for the programmer mode
- [CrystalDiskInfo](https://github.com/hiyohiyo/CrystalDiskInfo) (MIT), storage-health
  judgment rules for the physical drives page
- [CrystalDiskMark](https://github.com/hiyohiyo/CrystalDiskMark) (MIT), I/O benchmark
  profiles for the volume and bench page
- [gravedigger](https://github.com/Makeph/gravedigger) (MIT), reference for x86-64
  instruction decoding
- [Windows Terminal](https://github.com/microsoft/terminal) (MIT), ConPTY session
  conventions, including the MiniTerm sample the Shell page grew out of

### Libraries

- Backend libraries, [FastAPI](https://github.com/fastapi/fastapi),
  [uvicorn](https://github.com/encode/uvicorn),
  [pywebview](https://github.com/r0x0r/pywebview),
  [pywinpty](https://github.com/spyoungtech/pywinpty),
  [pefile](https://github.com/erocpe/pefile),
  [Capstone](https://github.com/capstone-engine/capstone),
  [Keystone](https://github.com/keystone-engine/keystone),
  [pywin32](https://github.com/mhammond/pywin32)
- Frontend library, [xterm.js](https://github.com/xtermjs/xterm.js) (MIT), vendored under
  `moslab/web/vendor/xterm/` with its license file preserved

### Icons

- [Tabler Icons](https://github.com/tabler/tabler-icons) (MIT), every icon in the
  interface and the brand mark, discovered through [Yesicon](https://yesicon.app)

> MIT-licensed components are compatible with GPL-3.0, and their copyright and license
> notices are preserved in the vendored directories. GPL-licensed projects above were
> studied as reading material only; no GPL code enters this repository.

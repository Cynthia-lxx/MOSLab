![Banner](/assets/banner.png)
---
# PLAY with your Windows
**Whether you're someone interested in Windows, an OS researcher, or just a computer enthusiast, here you'll find most of the tools you need to work on Windows.**

## Features

MOSLab is a local lab for watching Windows work. The sidebar follows the chapter order of a
classic OS textbook (processes and threads, memory, the file system), and every page talks to
the real operating system through documented Win32 and NT APIs, so what you see is what your
machine is actually doing. Pure simulations stay in their own amber-marked group, separate
from the real-probing pages.

The everyday basics apply to every page.

- 18 pages in six sidebar groups, bilingual (Chinese and English) and switchable at any time
- 9 accent themes over a dark base, persisted locally
- Quick inspector on nearly every displayed number, path and timestamp (click one for a
  breakdown card, from radix and byte size to IEEE-754 bit patterns and file paths)
- Cross-feature handoff (right-click a process row, a file path or an address and send it to
  another page for further inspection)
- A tooltip on every button, and boot progress with per-phase timings

### Basics, a bench for daily poking

The entry group covers the ground you stand on before the textbook chapters start. The
syscalls page enumerates every `ntdll` export and offers a read-only bench for a whitelisted
subset of `Nt` calls. The Win32 API page is a parameterized call bench backed by an
auto-discovered export library, with hazard grading on every button and a dedicated worker
process that shields the lab from crashing calls. The address space page draws per-process
virtual-memory region and module maps. The Shell page is a real terminal driven by ConPTY
sessions in embedded windows.

### Processes and threads

Enumerate processes, threads and jobs from NT snapshots, create and drive real semaphore,
mutex and event objects in a hands-on workbench, and watch the Windows priority levels and
scheduling behavior live.

### Memory management

Page-level working-set inspection with shared-page attribution, a lab for trimming, minimum
and maximum limits, fault rates and locked pages, named shared segments and mapped files with
a resident peer process for cross-process experiments, and a four-level page-table walk with
a TLB speed-up comparison and real page sizes.

### File system

The file dossier aggregates metadata, NTFS named streams, hard-link paths and reparse points
for any path you pick, and can dissect the file's real MFT record down to the attribute chain
and cluster runs when it runs elevated. The directory lab offers a lazily expanded tree with
link and reparse badges, a per-component path-resolution walk against `GetFullPathNameW` and
`GetFinalPathNameByHandle` live results, confirmed directory operations, and the three sharing
forms (hard link, symlink and junction) created side by side for one target file.

### Simulations, clearly marked

Classic IPC puzzles (dining philosophers, readers and writers, the sleeping barber), page
replacement algorithms racing on one reference string, and allocation strategies (first fit,
best fit, worst fit and buddy) sharing one request stream. The amber group header keeps them
separate from the real-probing pages at a glance.

### Technical details

The full per-page technical reference (data sources, APIs, permission gates and known limits)
lives in [`FUNCTIONS.md`](FUNCTIONS.md).

## Download & Use

### Way 1: From GitHub

### Requirements

- Windows 10 or 11 (x64)
- Python 3.12 or newer
- git
- WebView2 runtime for the embedded GUI client (preinstalled on Windows 11)

### Step 1, get the code and set up the environment

- Clone the repository and create the virtual environment

  ```bash
  git clone https://github.com/Cynthia-lxx/MOSLab.git
  cd MOSLab
  py -3.12 -m venv .venv
  ```

  > If `py` is not recognized, install Python 3.12+ from python.org and enable
  > **Add python.exe to PATH** during setup, then reopen the terminal.

- Install the dependencies

  ```bash
  .venv\Scripts\python.exe -m pip install -r requirements.txt
  ```

  > The project is developed and tested on Python 3.12. Keep the venv on 3.12
  > for a smooth install of every wheel, including `keystone-engine`.

### Step 2, launch

- Browser mode (default, backend plus auto-opened browser tab)

  ```bash
  .venv\Scripts\python.exe main.py
  ```

- Embedded desktop client (pywebview window over the same backend)

  ```bash
  .venv\Scripts\python.exe main.py --gui
  ```

- Useful flags

  ```bash
  .venv\Scripts\python.exe main.py --port 8766 --no-browser
  ```

  > The port persists in the settings page, so a plain `main.py` reuses the last port.
  > If the port is taken, change it there or pass `--port`.

### A note on permissions

Most pages run with normal user rights. Two features ask more, MFT record dissection wants an
elevated process and symlink creation wants developer mode (or the same elevation), and both
degrade to a one-line neutral note with the available data still shown when the right is
missing. Start the terminal as administrator before launching MOSLab to enable them.

The server binds `127.0.0.1` only and is meant for a single local user, so keep it off the
network. Experiments that touch files (the share-mode conflict bench, region locks, byte
writes, directory operations and link creation) run on the paths you pick and confirm twice.

## Credits & Special Thanks

This project is licensed under the [GPL-3.0 License](LICENSE).

This project contains or references code from the following projects:

- [xterm.js](https://github.com/xtermjs/xterm.js) (MIT) — vendored under `moslab/web/vendor/xterm/` with its license file preserved.
- ConPTY session conventions follow the [Microsoft Terminal](https://github.com/microsoft/terminal) samples (MIT), used as a reference during development.

> MIT-licensed components are compatible with GPL-3.0, and their copyright and license notices are preserved in the vendored directories.

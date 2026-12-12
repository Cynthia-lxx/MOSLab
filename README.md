![Banner](/assets/banner.png)
---
# PLAY with your Windows
**Whether you're someone interested in Windows, an OS researcher, or just a computer enthusiast, here you'll find most of the tools you need to work on Windows.**

## Screenshots

![Win32 API page, export list and a composed call sequence](/assets/win32api.png)
![Free-memory allocator lab, four allocation policies and their fragmentation over time](/assets/memalloc.png)
![Address space page, region table and a hex dump with the inspector card open](/assets/addressspace.png)

<details>
<summary><strong>More screenshots</strong></summary>

![Inspector card over a displayed number, radix, bytes and bit patterns](/assets/inspector.png)
![Priority lab, priority class, processor affinity and per-thread priorities](/assets/scheduling.png)
![TLB speedup comparison, effective access time with and without TLB](/assets/vmpaging.png)
![Working-set lab, fault rate before and after a trim](/assets/wslab.png)

</details>

## Features

MOSLab is a local lab for watching Windows work. Every page talks to the real operating
system through documented Win32 and NT APIs, so what you see is what your machine is
actually doing. Simulations live in their own group, set apart from the real-probing
pages.

The basics apply to every page.

- Click any displayed number, path or timestamp for a breakdown card, from radix and
  byte size to IEEE-754 bit patterns and file paths
- Right-click a process row, a file path or an address and send it to another page
- Boot progress with per-phase timings

### Basics

- The syscalls page enumerates the `ntdll` export table and offers a read-only bench
  for selected `Nt` calls
- The Win32 API page is a call bench backed by an auto-discovered export library, with
  hazard grading on every call and a worker process between the lab and a crashing call
- The address space page draws virtual-memory region and module maps per process
- The Shell page is a real terminal driven by ConPTY

### Processes and threads

- Enumerate processes, threads and jobs from NT system snapshots
- Create and drive real semaphore, mutex and event objects in a workbench
- Watch Windows priority levels and scheduling behavior live

### Memory management

- Page-level working-set inspection with shared-page attribution
- A working-set lab for trimming, minimum and maximum limits, fault rates and locked
  pages
- Named shared segments and mapped files, with a resident peer process for
  cross-process experiments
- A four-level page-table walk with a TLB speed-up comparison and real page sizes

### File system

- A file dossier per path, with metadata, NTFS named streams, hard-link paths and
  reparse points
- MFT record dissection down to the attribute chain and cluster runs, when the process
  runs elevated
- A lazily expanded directory tree with link and reparse badges
- A path-resolution walk through every path component, checked against live
  `GetFullPathNameW` and `GetFinalPathNameByHandle` results
- Directory operations behind a confirmation step
- Hard links, symlinks and junctions created side by side for one target

### Simulations

- The classic IPC puzzles (dining philosophers, readers and writers, the sleeping
  barber)
- Page replacement algorithms racing on one reference string
- Allocation strategies (first fit, best fit, worst fit and buddy) sharing one request
  stream

### Technical details

Per-page data sources, APIs, permission gates and known limits live in
[`FUNCTIONS.md`](FUNCTIONS.md).

## Download & Use

### Way 1: From GitHub

### Requirements

- Windows 10 or 11 (x64)
- Python 3.12 or newer
- git
- WebView2 runtime for the embedded GUI client, preinstalled on Windows 11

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

- Browser mode, starts the backend and opens a browser tab

  ```bash
  .venv\Scripts\python.exe main.py
  ```

- Embedded desktop client, a pywebview window over the same backend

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

Most pages run with normal user rights. Two features ask more. MFT record dissection
wants an elevated process, symlink creation wants developer mode or the same elevation.
When the right is missing, the page says so in a note and still shows the available
data. Start the terminal as administrator before launching MOSLab to enable them.

The server binds `127.0.0.1` only and is meant for a single local user, so keep it off
the network. Every experiment that touches files runs on the path you pick, behind a
confirmation step.

## Credits & Special Thanks

This project is licensed under the [GPL-3.0 License](LICENSE).

Special thanks to Andrew S. Tanenbaum and Herbert Bos. *Modern Operating Systems* shaped
every chapter of this lab, and watching the ideas in that book actually run on a real
machine is what the project is about.

This project contains or references code from the following projects:

- [xterm.js](https://github.com/xtermjs/xterm.js) (MIT) — vendored under `moslab/web/vendor/xterm/` with its license file preserved.
- ConPTY session conventions follow the [Microsoft Terminal](https://github.com/microsoft/terminal) samples (MIT), used as a reference during development.

> MIT-licensed components are compatible with GPL-3.0, and their copyright and license notices are preserved in the vendored directories.

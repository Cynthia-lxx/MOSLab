/* mosfault.c -- MOSLab's own fault-injection driver (the self-developed NMF).
 *
 * WDM, single file, x64. Device \Device\MosFault, DOS name \DosDevices\MosFault.
 *
 * IOCTL surface (all METHOD_BUFFERED):
 *   MOSF_IOCTL_VERSION     -> {magic, version, leakRunning, leakBytes, hangPending}
 *   MOSF_IOCTL_CRASH_CODE  -> {code, p1..p4}  : KeBugCheckEx with caller's values
 *   MOSF_IOCTL_CRASH_BUILTIN -> {type 1..8}   : the eight classic driver bugs, real
 *   MOSF_IOCTL_HANG        -> {type 1..3}     : IRP pending / DPC spin / two-mutex deadlock
 *   MOSF_IOCTL_LEAK_START  -> {nonpaged, rateKBs, durationS} : pool-tag leak thread
 *   MOSF_IOCTL_LEAK_STOP   -> signal the leak thread to exit
 *
 * Security: crash / hang / leak require SeShutdownPrivilege in the caller's
 * token (admin) via SeSinglePrivilegeCheck -- the device itself needs no SDDL.
 *
 * Builtin crash types run the REAL mechanism first (the same bug NMF
 * triggers) and, when a mechanism can survive (e.g. a paged page happened
 * to be resident), guarantee the dump with KeBugCheckEx using matching
 * parameters. The pool tag 'MFLK' displays as MFLK in pool tools.
 */
#include <ntifs.h>

#define MOSFAULT_TYPE 0x8000u

#define MOSF_IOCTL_VERSION     CTL_CODE(MOSFAULT_TYPE, 0x800, METHOD_BUFFERED, FILE_ANY_ACCESS)
#define MOSF_IOCTL_CRASH_CODE  CTL_CODE(MOSFAULT_TYPE, 0x801, METHOD_BUFFERED, FILE_ANY_ACCESS)
#define MOSF_IOCTL_CRASH_BUILTIN CTL_CODE(MOSFAULT_TYPE, 0x802, METHOD_BUFFERED, FILE_ANY_ACCESS)
#define MOSF_IOCTL_HANG        CTL_CODE(MOSFAULT_TYPE, 0x803, METHOD_BUFFERED, FILE_ANY_ACCESS)
#define MOSF_IOCTL_LEAK_START  CTL_CODE(MOSFAULT_TYPE, 0x804, METHOD_BUFFERED, FILE_ANY_ACCESS)
#define MOSF_IOCTL_LEAK_STOP   CTL_CODE(MOSFAULT_TYPE, 0x805, METHOD_BUFFERED, FILE_ANY_ACCESS)

/* pool tag that displays as MFLK in pool tools (bytes reversed in memory) */
#define MOSF_POOL_TAG 'MFLK'
#define MOSF_MAGIC 0x46534F4Du   /* 'MOSF' */
#define MOSF_VERSION 1

#pragma pack(push, 4)
typedef struct _MOSF_VERSION_OUT {
    ULONG Magic;
    ULONG Version;
    ULONG LeakRunning;
    ULONG HangPending;
    ULONG64 LeakBytes;
} MOSF_VERSION_OUT, *PMOSF_VERSION_OUT;

typedef struct _MOSF_CRASH_CODE_IN {
    ULONG64 Code;
    ULONG64 P1;
    ULONG64 P2;
    ULONG64 P3;
    ULONG64 P4;
} MOSF_CRASH_CODE_IN, *PMOSF_CRASH_CODE_IN;

typedef struct _MOSF_LEAK_IN {
    ULONG NonPaged;      /* 1 = nonpaged pool, 0 = paged pool */
    ULONG RateKBs;       /* KB allocated per second */
    ULONG DurationS;     /* seconds; 0 = forever */
} MOSF_LEAK_IN, *PMOSF_LEAK_IN;
#pragma pack(pop)

static PDEVICE_OBJECT g_Device = NULL;
static KEVENT g_StopEvent;              /* SynchronizationEvent: reusable */
static KMUTEX g_MutexA, g_MutexB;       /* deadlock pair */
static KDPC g_SpinDpc;
static HANDLE g_LeakThread = NULL;
static volatile LONG g_LeakRunning = 0;
static volatile LONG64 g_LeakBytes = 0;
static volatile LONG g_PendingHangs = 0;
static ULONG g_LeakNonPaged = 0, g_LeakRateKBs = 0, g_LeakDurationS = 0;
static ULONG g_PagedGlobal = 0x534F4D42;

static UNICODE_STRING g_SymName = RTL_CONSTANT_STRING(L"\\DosDevices\\MosFault");
static UNICODE_STRING g_DevName = RTL_CONSTANT_STRING(L"\\Device\\MosFault");

/* =========================================================================
 * crash helpers -- the real bugs
 */

#pragma optimize("", off)
static VOID __declspec(noinline) MosfCrashHighIrqlKernel(VOID)
{
    KIRQL old;
    KeRaiseIrql(DISPATCH_LEVEL, &old);
    /* the real attempt: paged memory at DISPATCH_LEVEL faults when the page
     * is out; if it happens to be resident we guarantee the dump below */
    (VOID)InterlockedOr((PLONG)&g_PagedGlobal, 0);
    KeBugCheckEx(0xA /* IRQL_NOT_LESS_OR_EQUAL */, 2 /* read */,
                 (ULONG_PTR)&g_PagedGlobal, (ULONG_PTR)&g_PagedGlobal, old);
}

static VOID __declspec(noinline) MosfCrashHighIrqlUser(VOID)
{
    KIRQL old;
    volatile const UCHAR *user = (volatile const UCHAR *)0x1000;  /* never mapped */
    KeRaiseIrql(DISPATCH_LEVEL, &old);
    (VOID)*user;   /* user VA at DISPATCH_LEVEL -> bugcheck 0xA */
}
#pragma optimize("", on)

/* type 2: buffer overflow -- run past a pool block, then free */
static VOID MosfCrashBufferOverflow(VOID)
{
    PUCHAR p = (PUCHAR)ExAllocatePool2(POOL_FLAG_NON_PAGED, 0x200, MOSF_POOL_TAG);
    if (p) {
        RtlFillMemory(p, 0x200, 0x41);
        RtlFillMemory(p + 0x200, 0x200, 0x42);   /* overrun the block */
        ExFreePoolWithTag(p, MOSF_POOL_TAG);     /* corrupted header -> 0x19 */
        /* survived (unlikely): guarantee the dump */
        KeBugCheckEx(0x19 /* BAD_POOL_HEADER */, 0x20, (ULONG_PTR)p, 0, 0);
    }
}

/* type 3: code overwrite -- write into our own .text, then execute it */
static VOID __declspec(noinline) MosfCrashCodeOverwrite(VOID)
{
    volatile ULONG *text = (volatile ULONG *)(PVOID)MosfCrashCodeOverwrite;
    VOID (NTAPI * volatile self)(VOID) = MosfCrashCodeOverwrite;
    *text = 0;          /* RX page -> write fault (0xC5/0x50) */
    self();             /* RWX page -> executes zeros -> fault (0x1E) */
}

/* type 4: stack trash -- smash the frame, then return into garbage */
static VOID __declspec(noinline) MosfCrashStackTrash(VOID)
{
    volatile ULONGLONG buf[256];
    volatile ULONGLONG *over = buf + 256;
    ULONG i;
    for (i = 0; i < 256; i++) buf[i] = 0x4141414141414141ULL;
    for (i = 0; i < 128; i++) over[i] = 0x4141414141414141ULL;   /* return address region */
}

/* type 6: stack overflow -- unbounded recursion */
#pragma optimize("", off)
static VOID __declspec(noinline) MosfCrashStackOverflow(ULONG depth)
{
    volatile ULONGLONG pad[512];
    pad[0] = depth;
    MosfCrashStackOverflow(depth + 1);
}
#pragma optimize("", on)

/* type 7: hardcoded breakpoint -- int3 without a debugger */
static VOID MosfCrashBreakpoint(VOID)
{
    DbgBreakPoint();
}

/* type 8: double free */
static VOID MosfCrashDoubleFree(VOID)
{
    PVOID p = ExAllocatePool2(POOL_FLAG_NON_PAGED, 0x100, MOSF_POOL_TAG);
    if (p) {
        ExFreePoolWithTag(p, MOSF_POOL_TAG);
        ExFreePoolWithTag(p, MOSF_POOL_TAG);   /* -> 0x19 */
        KeBugCheckEx(0x19, 0x5, (ULONG_PTR)p, 0, 0);   /* guarantee */
    }
}

static NTSTATUS MosfCrashBuiltin(ULONG type)
{
    switch (type) {
    case 1: MosfCrashHighIrqlKernel(); break;
    case 2: MosfCrashBufferOverflow(); break;
    case 3: MosfCrashCodeOverwrite(); break;
    case 4: MosfCrashStackTrash(); break;
    case 5: MosfCrashHighIrqlUser(); break;
    case 6: MosfCrashStackOverflow(0); break;
    case 7: MosfCrashBreakpoint(); break;
    case 8: MosfCrashDoubleFree(); break;
    default: return STATUS_INVALID_PARAMETER;
    }
    /* a mechanism survived without crashing -- report instead of lying */
    return STATUS_UNEXPECTED_IO_ERROR;
}

/* =========================================================================
 * hang helpers
 */

/* cancel routine for pended hang IRPs so process exit / unload stay safe */
static VOID MosfCancelHang(PDEVICE_OBJECT dev, PIRP irp)
{
    UNREFERENCED_PARAMETER(dev);
    InterlockedDecrement(&g_PendingHangs);
    IoReleaseCancelSpinLock(irp->CancelIrql);
    irp->IoStatus.Status = STATUS_CANCELLED;
    IoCompleteRequest(irp, IO_NO_INCREMENT);
}

static VOID MosfHangDpc(PKDPC dpc, PVOID ctx, PVOID a1, PVOID a2)
{
    UNREFERENCED_PARAMETER(dpc); UNREFERENCED_PARAMETER(ctx);
    UNREFERENCED_PARAMETER(a1);  UNREFERENCED_PARAMETER(a2);
    /* spin at DISPATCH_LEVEL forever: one core pegged, the DPC watchdog
     * eventually fires 0x133 */
    for (;;) {
        volatile ULONG spin = 0;
        spin++;
    }
}

static VOID MosfDeadlockThreadA(PVOID ctx)
{
    LARGE_INTEGER delay;
    UNREFERENCED_PARAMETER(ctx);
    delay.QuadPart = -50 * 10000;   /* 50 ms */
    KeWaitForSingleObject(&g_MutexA, Executive, KernelMode, FALSE, NULL);
    KeDelayExecutionThread(KernelMode, FALSE, &delay);
    KeWaitForSingleObject(&g_MutexB, Executive, KernelMode, FALSE, NULL);
    /* both held forever: thread B can never proceed */
    KeDelayExecutionThread(KernelMode, FALSE, &delay);
}

static VOID MosfDeadlockThreadB(PVOID ctx)
{
    LARGE_INTEGER delay;
    UNREFERENCED_PARAMETER(ctx);
    delay.QuadPart = -50 * 10000;
    KeWaitForSingleObject(&g_MutexB, Executive, KernelMode, FALSE, NULL);
    KeDelayExecutionThread(KernelMode, FALSE, &delay);
    KeWaitForSingleObject(&g_MutexA, Executive, KernelMode, FALSE, NULL);
    KeDelayExecutionThread(KernelMode, FALSE, &delay);
}

/* =========================================================================
 * leak thread
 */

static VOID MosfLeakThread(PVOID ctx)
{
    LARGE_INTEGER oneSec;
    ULONG elapsed = 0;
    UNREFERENCED_PARAMETER(ctx);
    oneSec.QuadPart = -10 * 1000 * 1000;   /* 1 s, relative */

    for (;;) {
        ULONG flags = g_LeakNonPaged ? POOL_FLAG_NON_PAGED : POOL_FLAG_PAGED;
        ULONG kb = g_LeakRateKBs;
        NTSTATUS w;
        while (kb) {
            SIZE_T chunk = kb < 4 ? (SIZE_T)kb * 1024 : 4096;
            PVOID p = ExAllocatePool2(flags, chunk, MOSF_POOL_TAG);
            if (!p) goto done;
            kb -= (ULONG)(chunk / 1024);
            InterlockedAdd64(&g_LeakBytes, (LONG64)chunk);
        }
        elapsed++;
        if (g_LeakDurationS && elapsed >= g_LeakDurationS) break;
        /* sleep 1 s or stop signal (whichever first) */
        w = KeWaitForSingleObject(&g_StopEvent, Executive, KernelMode, FALSE, &oneSec);
        if (w == STATUS_SUCCESS) break;   /* stop was signalled */
    }
done:
    InterlockedExchange(&g_LeakRunning, 0);
    PsTerminateSystemThread(STATUS_SUCCESS);
}

static NTSTATUS MosfLeakStart(PMOSF_LEAK_IN in)
{
    HANDLE hThread = NULL;
    OBJECT_ATTRIBUTES oa;
    NTSTATUS st;

    if (in->RateKBs == 0) return STATUS_INVALID_PARAMETER;
    if (InterlockedCompareExchange(&g_LeakRunning, 1, 0) != 0)
        return STATUS_DEVICE_BUSY;

    g_LeakNonPaged = in->NonPaged;
    g_LeakRateKBs = in->RateKBs;
    g_LeakDurationS = in->DurationS;
    KeClearEvent(&g_StopEvent);

    InitializeObjectAttributes(&oa, NULL, OBJ_KERNEL_HANDLE, NULL, NULL);
    st = PsCreateSystemThread(&hThread, THREAD_ALL_ACCESS, &oa, NULL, NULL,
                              (PKSTART_ROUTINE)MosfLeakThread, NULL);
    if (!NT_SUCCESS(st)) {
        InterlockedExchange(&g_LeakRunning, 0);
        return st;
    }
    g_LeakThread = hThread;
    return STATUS_SUCCESS;
}

static VOID MosfFillStatus(PMOSF_VERSION_OUT out)
{
    out->Magic = MOSF_MAGIC;
    out->Version = MOSF_VERSION;
    out->LeakRunning = (ULONG)g_LeakRunning;
    out->HangPending = (ULONG)g_PendingHangs;
    out->LeakBytes = (ULONG64)g_LeakBytes;
}

/* =========================================================================
 * dispatch
 */

static BOOLEAN MosfPrivileged(PIRP irp)
{
    /* crash / hang / leak need SeShutdownPrivilege (admin token) */
    UNREFERENCED_PARAMETER(irp);
    return SeSinglePrivilegeCheck(SeExports->SeShutdownPrivilege,
                                  ExGetPreviousMode());
}

static NTSTATUS MosfDispatch(PDEVICE_OBJECT dev, PIRP irp)
{
    PIO_STACK_LOCATION stk = IoGetCurrentIrpStackLocation(irp);
    ULONG ioctl = stk->Parameters.DeviceIoControl.IoControlCode;
    ULONG inLen = stk->Parameters.DeviceIoControl.InputBufferLength;
    ULONG outLen = stk->Parameters.DeviceIoControl.OutputBufferLength;
    PVOID inBuf = irp->AssociatedIrp.SystemBuffer;
    NTSTATUS st = STATUS_SUCCESS;
    ULONG outBytes = 0;

    UNREFERENCED_PARAMETER(dev);

    switch (ioctl) {
    case MOSF_IOCTL_VERSION:
        if (outLen < sizeof(MOSF_VERSION_OUT)) { st = STATUS_BUFFER_TOO_SMALL; break; }
        MosfFillStatus((PMOSF_VERSION_OUT)irp->AssociatedIrp.SystemBuffer);
        outBytes = sizeof(MOSF_VERSION_OUT);
        break;

    case MOSF_IOCTL_CRASH_CODE:
        if (!MosfPrivileged(irp)) { st = STATUS_ACCESS_DENIED; break; }
        if (inLen < sizeof(MOSF_CRASH_CODE_IN)) { st = STATUS_BUFFER_TOO_SMALL; break; }
        {
            PMOSF_CRASH_CODE_IN c = (PMOSF_CRASH_CODE_IN)inBuf;
            if (c->Code == 0 || c->Code > 0xFFFF) { st = STATUS_INVALID_PARAMETER; break; }
            KeBugCheckEx((ULONG)c->Code, (ULONG_PTR)c->P1, (ULONG_PTR)c->P2,
                         (ULONG_PTR)c->P3, (ULONG_PTR)c->P4);
        }
        break;

    case MOSF_IOCTL_CRASH_BUILTIN:
        if (!MosfPrivileged(irp)) { st = STATUS_ACCESS_DENIED; break; }
        if (inLen < sizeof(ULONG)) { st = STATUS_BUFFER_TOO_SMALL; break; }
        st = MosfCrashBuiltin(*(ULONG *)inBuf);
        break;

    case MOSF_IOCTL_HANG:
        if (!MosfPrivileged(irp)) { st = STATUS_ACCESS_DENIED; break; }
        if (inLen < sizeof(ULONG)) { st = STATUS_BUFFER_TOO_SMALL; break; }
        if (*(ULONG *)inBuf == 1) {
            /* hang the requesting IRP itself: the caller's DeviceIoControl
             * blocks until the process exits (cancel) or reboot */
            KIRQL cancelIrql;
            IoMarkIrpPending(irp);
            IoAcquireCancelSpinLock(&cancelIrql);
            IoSetCancelRoutine(irp, MosfCancelHang);
            if (irp->Cancel) {
                /* cancelled before we could pend: complete here, counter
                 * untouched (cancel routine never ran) */
                IoSetCancelRoutine(irp, NULL);
                IoReleaseCancelSpinLock(cancelIrql);
                irp->IoStatus.Status = STATUS_CANCELLED;
                IoCompleteRequest(irp, IO_NO_INCREMENT);
                return STATUS_CANCELLED;
            }
            /* increment while holding the cancel spin lock: the cancel
             * routine decrements, so no lost/underflow window */
            InterlockedIncrement(&g_PendingHangs);
            IoReleaseCancelSpinLock(cancelIrql);
            return STATUS_PENDING;
        }
        if (*(ULONG *)inBuf == 2) {
            /* DPC spin: one core pegged at DISPATCH_LEVEL until the DPC
             * watchdog fires 0x133 */
            KeInitializeDpc(&g_SpinDpc, MosfHangDpc, NULL);
            KeInsertQueueDpc(&g_SpinDpc, NULL, NULL);
            st = STATUS_SUCCESS;
            break;
        }
        if (*(ULONG *)inBuf == 3) {
            /* two-mutex deadlock: two system threads cross-acquire forever */
            HANDLE hA = NULL, hB = NULL;
            OBJECT_ATTRIBUTES oa;
            InitializeObjectAttributes(&oa, NULL, OBJ_KERNEL_HANDLE, NULL, NULL);
            st = PsCreateSystemThread(&hA, THREAD_ALL_ACCESS, &oa, NULL, NULL,
                                      (PKSTART_ROUTINE)MosfDeadlockThreadA, NULL);
            if (!NT_SUCCESS(st)) break;
            st = PsCreateSystemThread(&hB, THREAD_ALL_ACCESS, &oa, NULL, NULL,
                                      (PKSTART_ROUTINE)MosfDeadlockThreadB, NULL);
            if (hA) ZwClose(hA);
            if (hB) ZwClose(hB);
            break;
        }
        st = STATUS_INVALID_PARAMETER;
        break;

    case MOSF_IOCTL_LEAK_START:
        if (!MosfPrivileged(irp)) { st = STATUS_ACCESS_DENIED; break; }
        if (inLen < sizeof(MOSF_LEAK_IN)) { st = STATUS_BUFFER_TOO_SMALL; break; }
        st = MosfLeakStart((PMOSF_LEAK_IN)inBuf);
        break;

    case MOSF_IOCTL_LEAK_STOP:
        if (!MosfPrivileged(irp)) { st = STATUS_ACCESS_DENIED; break; }
        KeSetEvent(&g_StopEvent, IO_NO_INCREMENT, FALSE);
        st = STATUS_SUCCESS;
        break;

    default:
        st = STATUS_INVALID_DEVICE_REQUEST;
        break;
    }

    if (st != STATUS_PENDING) {
        irp->IoStatus.Status = st;
        irp->IoStatus.Information = outBytes;
        IoCompleteRequest(irp, IO_NO_INCREMENT);
    }
    return st;
}

static NTSTATUS MosfCreateClose(PDEVICE_OBJECT dev, PIRP irp)
{
    UNREFERENCED_PARAMETER(dev);
    irp->IoStatus.Status = STATUS_SUCCESS;
    irp->IoStatus.Information = 0;
    IoCompleteRequest(irp, IO_NO_INCREMENT);
    return STATUS_SUCCESS;
}

static VOID MosfUnload(PDRIVER_OBJECT drv)
{
    LARGE_INTEGER wait1s;
    ULONG i;

    UNREFERENCED_PARAMETER(drv);
    wait1s.QuadPart = -10 * 1000 * 1000;

    KeSetEvent(&g_StopEvent, IO_NO_INCREMENT, FALSE);
    /* let the leak thread drain (max ~5 s) */
    if (g_LeakThread) {
        for (i = 0; i < 5; i++) {
            if (!InterlockedCompareExchange(&g_LeakRunning, 0, 0)) break;
            KeDelayExecutionThread(KernelMode, FALSE, &wait1s);
        }
        ZwClose(g_LeakThread);
        g_LeakThread = NULL;
    }
    /* pended hang IRPs: wait for their owners to exit (max ~30 s) */
    for (i = 0; i < 30; i++) {
        if (!InterlockedCompareExchange(&g_PendingHangs, 0, 0)) break;
        KeDelayExecutionThread(KernelMode, FALSE, &wait1s);
    }
    IoDeleteSymbolicLink(&g_SymName);
    if (g_Device) IoDeleteDevice(g_Device);
}

NTSTATUS DriverEntry(PDRIVER_OBJECT drv, PUNICODE_STRING reg)
{
    NTSTATUS st;
    PDEVICE_OBJECT dev = NULL;

    UNREFERENCED_PARAMETER(reg);

    drv->DriverUnload = MosfUnload;
    drv->MajorFunction[IRP_MJ_CREATE] = MosfCreateClose;
    drv->MajorFunction[IRP_MJ_CLOSE] = MosfCreateClose;
    drv->MajorFunction[IRP_MJ_DEVICE_CONTROL] = MosfDispatch;

    st = IoCreateDevice(drv, 0, &g_DevName, FILE_DEVICE_UNKNOWN, 0, FALSE, &dev);
    if (!NT_SUCCESS(st)) return st;
    dev->Flags |= DO_BUFFERED_IO;

    st = IoCreateSymbolicLink(&g_SymName, &g_DevName);
    if (!NT_SUCCESS(st)) {
        IoDeleteDevice(dev);
        return st;
    }
    g_Device = dev;

    KeInitializeEvent(&g_StopEvent, SynchronizationEvent, FALSE);
    KeInitializeMutex(&g_MutexA, 0);
    KeInitializeMutex(&g_MutexB, 0);
    return STATUS_SUCCESS;
}

// jobguard.exe <pid> [maxCommitMB] — Windows Job Object guard for one spawned process tree.
// Compiled on first use by scripts/sandbox/jobguard.js with the .NET Framework's own csc.exe
// (no npm/native dependencies). See that file for the design; the short version:
//
//   - The target pid is assigned to a fresh Job Object; every descendant it EVER creates inherits
//     membership — including a python orphaned when the agent's Bash timeout kills only its shell.
//     Orphaning changes a process's parent, never its job.
//   - JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: this guard holds the only job handle and waits for the
//     target to exit; when the guard exits (normally, or killed, or crashed) the handle closes and
//     the kernel terminates every remaining member. An orphan cannot outlive its cell.
//   - JOB_OBJECT_LIMIT_JOB_MEMORY (maxCommitMB > 0): a commit cap on the WHOLE tree, enforced by
//     the kernel at allocation time — a runaway gets failed allocations at the cap instantly,
//     instead of growing until the host's commit is exhausted.
//
// Exit codes: 0 = guarded until target exit · 2 = bad usage · 3 = OpenProcess failed (target
// already gone — benign race, spared by the caller) · 4/5/6 = job create/configure/assign failed
// (caller logs and degrades to the polling watchdog).

using System;
using System.Runtime.InteropServices;

static class JobGuard
{
    const uint PROCESS_SET_QUOTA = 0x0100;
    const uint PROCESS_TERMINATE = 0x0001;
    const uint SYNCHRONIZE = 0x00100000;
    const int JobObjectExtendedLimitInformation = 9;
    const uint JOB_OBJECT_LIMIT_JOB_MEMORY = 0x0200;
    const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;
    const uint INFINITE = 0xFFFFFFFF;

    [StructLayout(LayoutKind.Sequential)]
    struct JOBOBJECT_BASIC_LIMIT_INFORMATION
    {
        public long PerProcessUserTimeLimit;
        public long PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize;
        public UIntPtr MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass;
        public uint SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct IO_COUNTERS
    {
        public ulong ReadOperationCount;
        public ulong WriteOperationCount;
        public ulong OtherOperationCount;
        public ulong ReadTransferCount;
        public ulong WriteTransferCount;
        public ulong OtherTransferCount;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
    {
        public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
        public IO_COUNTERS IoInfo;
        public UIntPtr ProcessMemoryLimit;
        public UIntPtr JobMemoryLimit;
        public UIntPtr PeakProcessMemoryUsed;
        public UIntPtr PeakJobMemoryUsed;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, uint dwProcessId);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern IntPtr CreateJobObject(IntPtr lpJobAttributes, string lpName);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetInformationJobObject(IntPtr hJob, int infoClass, ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION info, int cbInfo);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

    static int Main(string[] args)
    {
        if (args.Length < 1) { Console.Error.WriteLine("usage: jobguard <pid> [maxCommitMB]"); return 2; }
        uint pid;
        ulong maxMB = 0;
        if (!uint.TryParse(args[0], out pid)) { Console.Error.WriteLine("jobguard: bad pid"); return 2; }
        if (args.Length > 1 && !ulong.TryParse(args[1], out maxMB)) { Console.Error.WriteLine("jobguard: bad maxCommitMB"); return 2; }

        IntPtr hProc = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE | SYNCHRONIZE, false, pid);
        if (hProc == IntPtr.Zero)
        {
            Console.Error.WriteLine("jobguard: OpenProcess(" + pid + ") failed, err=" + Marshal.GetLastWin32Error());
            return 3; // target already exited (common, benign) or access denied
        }

        IntPtr hJob = CreateJobObject(IntPtr.Zero, null);
        if (hJob == IntPtr.Zero)
        {
            Console.Error.WriteLine("jobguard: CreateJobObject failed, err=" + Marshal.GetLastWin32Error());
            return 4;
        }

        JOBOBJECT_EXTENDED_LIMIT_INFORMATION info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if (maxMB > 0)
        {
            info.BasicLimitInformation.LimitFlags |= JOB_OBJECT_LIMIT_JOB_MEMORY;
            info.JobMemoryLimit = (UIntPtr)(maxMB * 1024UL * 1024UL);
        }
        if (!SetInformationJobObject(hJob, JobObjectExtendedLimitInformation, ref info, Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION))))
        {
            Console.Error.WriteLine("jobguard: SetInformationJobObject failed, err=" + Marshal.GetLastWin32Error());
            return 5;
        }
        if (!AssignProcessToJobObject(hJob, hProc))
        {
            Console.Error.WriteLine("jobguard: AssignProcessToJobObject(" + pid + ") failed, err=" + Marshal.GetLastWin32Error());
            return 6; // e.g. nested jobs unsupported (pre-Win8) — caller degrades
        }

        WaitForSingleObject(hProc, INFINITE);
        return 0; // process exit closes hJob → KILL_ON_JOB_CLOSE reaps every survivor in the job
    }
}

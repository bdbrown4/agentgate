using Microsoft.Win32.SafeHandles;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Runtime.Versioning;

namespace AgentGate.Connect;

public sealed partial class Doctor
{
    // A package runner can exit before the stdio server it launched. At
    // that point walking the parent PID no longer finds all open pipes.
    // A private, non-inherited job keeps ownership of this launch and its
    // descendants even if the launcher has already exited.
    [SupportedOSPlatform("windows")]
    private static class WindowsJob
    {
        private const uint KillOnClose = 0x2000;
        private const int ExtendedLimitInformation = 9;

        [StructLayout(LayoutKind.Sequential)]
        private struct JobLimits
        {
            public long ProcessTime, JobTime;
            public uint LimitFlags;
            public nuint MinWorkingSet, MaxWorkingSet;
            public uint ProcessLimit;
            public nuint Affinity;
            public uint PriorityClass, SchedulingClass;
            public ulong Reads, Writes, Other, ReadBytes, WriteBytes, OtherBytes;
            public nuint ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
        }

        [DllImport("kernel32.dll", EntryPoint = "CreateJobObjectW", SetLastError = true)]
        private static extern SafeFileHandle CreateJob(nint attributes, nint name);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool SetInformationJobObject(SafeFileHandle job, int infoClass,
            in JobLimits limits, int length);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool AssignProcessToJobObject(SafeFileHandle job, SafeProcessHandle process);

        internal static SafeFileHandle Create()
        {
            var handle = CreateJob(0, 0);
            var limits = new JobLimits { LimitFlags = KillOnClose };
            if (!handle.IsInvalid &&
                SetInformationJobObject(handle, ExtendedLimitInformation, in limits, Marshal.SizeOf<JobLimits>()))
                return handle;
            var error = new Win32Exception(Marshal.GetLastWin32Error());
            handle.Dispose();
            throw error;
        }

        internal static void Attach(SafeFileHandle handle, Process process)
        {
            if (!AssignProcessToJobObject(handle, process.SafeHandle))
                throw new Win32Exception(Marshal.GetLastWin32Error());
        }
    }
}

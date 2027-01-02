"""Windows-only ownership of a local Doctor process and all its descendants."""

from __future__ import annotations

import ctypes as c
import subprocess
import sys
from contextlib import ExitStack
from ctypes.wintypes import BOOL, DWORD, HANDLE, LONG, LPCWSTR, LPVOID

if sys.platform != "win32":
    raise ImportError("Windows job objects require Windows")

# Start suspended so even a package runner that immediately starts another
# process cannot outpace job assignment. The handle is not inheritable.
CREATION_FLAGS = subprocess.CREATE_NO_WINDOW | 0x00000004  # CREATE_SUSPENDED
_KILL_ON_JOB_CLOSE = 0x2000
_EXTENDED_LIMIT_INFORMATION = 9
_PROCESS_SET_QUOTA = 0x100
_PROCESS_TERMINATE = 0x1
_SNAPSHOT_THREADS = 0x4
_THREAD_SUSPEND_RESUME = 0x2
_THREAD_QUERY_LIMITED_INFORMATION = 0x800


class _Limits(c.Structure):
    _fields_ = [
        ("process_time", c.c_int64),
        ("job_time", c.c_int64),
        ("flags", DWORD),
        ("min_working_set", c.c_size_t),
        ("max_working_set", c.c_size_t),
        ("active_processes", DWORD),
        ("affinity", c.c_size_t),
        ("priority", DWORD),
        ("scheduling", DWORD),
    ]


class _ExtendedLimits(c.Structure):
    _fields_ = [
        ("basic", _Limits),
        ("io_counters", c.c_uint64 * 6),
        ("memory_limits", c.c_size_t * 4),
    ]


class _Thread(c.Structure):
    _fields_ = [
        ("size", DWORD),
        ("usage", DWORD),
        ("id", DWORD),
        ("owner", DWORD),
        ("priority", LONG),
        ("delta", LONG),
        ("flags", DWORD),
    ]


_kernel = c.WinDLL("kernel32", use_last_error=True)


def _api(name, result, *arguments):
    func = getattr(_kernel, name)
    func.argtypes = arguments
    func.restype = result
    return func


_create_job = _api("CreateJobObjectW", HANDLE, LPVOID, LPCWSTR)
_set_limits = _api("SetInformationJobObject", BOOL, HANDLE, DWORD, LPVOID, DWORD)
_assign = _api("AssignProcessToJobObject", BOOL, HANDLE, HANDLE)
_open_process = _api("OpenProcess", HANDLE, DWORD, BOOL, DWORD)
_snapshot = _api("CreateToolhelp32Snapshot", HANDLE, DWORD, DWORD)
_first = _api("Thread32First", BOOL, HANDLE, c.POINTER(_Thread))
_next = _api("Thread32Next", BOOL, HANDLE, c.POINTER(_Thread))
_open_thread = _api("OpenThread", HANDLE, DWORD, BOOL, DWORD)
_owner = _api("GetProcessIdOfThread", DWORD, HANDLE)
_resume = _api("ResumeThread", DWORD, HANDLE)
_close = _api("CloseHandle", BOOL, HANDLE)


def _handle(stack, value):
    if not value or value == HANDLE(-1).value:
        raise c.WinError()
    stack.callback(_close, value)
    return value


def _resume_child(pid: int):
    # subprocess closes the primary thread handle. A suspended process has
    # only its initial thread. Verify its owner again after opening it.
    with ExitStack() as handles:
        snapshot = _handle(handles, _snapshot(_SNAPSHOT_THREADS, 0))
        entry = _Thread(size=c.sizeof(_Thread))
        found = _first(snapshot, c.byref(entry))
        while found:
            if entry.owner == pid:
                access = _THREAD_SUSPEND_RESUME | _THREAD_QUERY_LIMITED_INFORMATION
                thread = _handle(handles, _open_thread(access, False, entry.id))
                if _owner(thread) != pid or _resume(thread) != 1:
                    raise OSError("Could not resume local MCP process")
                return
            entry.size = c.sizeof(_Thread)
            found = _next(snapshot, c.byref(entry))
        raise OSError("Local MCP process exited before startup")


def start(pid: int):
    """Attach the suspended child and return an idempotent job closer."""
    with ExitStack() as job_handles:
        job = _handle(job_handles, _create_job(None, None))
        limits = _ExtendedLimits()
        limits.basic.flags = _KILL_ON_JOB_CLOSE
        if not _set_limits(job, _EXTENDED_LIMIT_INFORMATION, c.byref(limits), c.sizeof(limits)):
            raise c.WinError()
        with ExitStack() as handles:
            process = _handle(
                handles, _open_process(_PROCESS_SET_QUOTA | _PROCESS_TERMINATE, False, pid)
            )
            if not _assign(job, process):
                raise c.WinError()
            _resume_child(pid)
        return job_handles.pop_all().close

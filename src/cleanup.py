#!/usr/bin/env python3
"""Stop one runtime's detached workers; never select by name or ancestry.

Some child processes detach. Inherited random ownership tags survive
reparenting; pidfds bind each signal to the inspected process, not a reused PID.
"""
import argparse
import json
import os
import select
from pathlib import Path
import signal
import time
import uuid


def environment_of(directory, fd):
    try:
        return (directory / 'environ').read_bytes().split(b'\0')
    except PermissionError:
        # A process can lose its readable /proc files during exit. Only
        # its already-open pidfd can prove the original task is now gone.
        poll = select.poll()
        poll.register(fd, select.POLLIN)
        if any(events & select.POLLIN for _, events in poll.poll(200)):
            return ()
        raise


def owned(owner, born_after):
    marker = ("PI_A2A_OWNER=" + owner).encode()
    for directory in Path('/proc').iterdir():
        if not directory.name.isdecimal() or int(directory.name) == os.getpid():
            continue
        try:
            if directory.stat().st_uid != os.getuid():
                continue
            fields = (directory / 'stat').read_text().rsplit(')', 1)[1].split()
            if fields[0] == 'Z' or int(fields[19]) < born_after:
                continue  # A process predating this random owner cannot carry it.
            # Bind identity before inspecting the environment; an exited/reused
            # PID cannot redirect the later signal to another process.
            fd = os.pidfd_open(int(directory.name))
            try:
                environment = environment_of(directory, fd)
                state = (directory / 'stat').read_text().rsplit(')', 1)[1].split()[0]
                if marker in environment and state != 'Z':
                    owned_fd = fd
                    fd = None
                    yield owned_fd
            finally:
                if fd is not None:
                    os.close(fd)
        except (FileNotFoundError, ProcessLookupError):
            continue
        except PermissionError:
            # Permission denied for our own UID is not proof of no owned worker.
            raise RuntimeError('Cannot verify same-user process ownership')


def signal_owned(owner, sig, born_after):
    count = 0
    for fd in owned(owner, born_after):
        try:
            signal.pidfd_send_signal(fd, sig)
            count += 1
        except ProcessLookupError:
            pass
        finally:
            os.close(fd)
    return count


def alive(owner, born_after):
    result = False
    for fd in owned(owner, born_after):
        os.close(fd)
        result = True
    return result


def stop(owner, grace, born_after):
    if not hasattr(os, 'pidfd_open') or not hasattr(signal, 'pidfd_send_signal'):
        raise RuntimeError('Linux pidfd support is required for safe worker cleanup')
    deadline = time.monotonic() + grace
    count = signal_owned(owner, signal.SIGTERM, born_after)
    while alive(owner, born_after) and time.monotonic() < deadline:
        time.sleep(0.025)
        signal_owned(owner, signal.SIGTERM, born_after)
    # Re-scan after killing parents so a child forked during shutdown is also
    # owned and removed. Capacity is not reusable until two empty scans agree.
    deadline = time.monotonic() + 5
    empty = 0
    while empty < 2:
        count += signal_owned(owner, signal.SIGKILL, born_after)
        empty = 0 if alive(owner, born_after) else empty + 1
        if time.monotonic() >= deadline:
            raise RuntimeError('Owned workers did not stop; retain admission capacity')
        time.sleep(0.025)
    return count


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--owner', required=True, type=lambda value: str(uuid.UUID(value)))
    parser.add_argument('--grace', type=float, default=1.0)
    parser.add_argument('--start-ticks', required=True, type=int)
    args = parser.parse_args()
    print(json.dumps({'signalled': stop(args.owner, args.grace, args.start_ticks), 'remaining': 0}))

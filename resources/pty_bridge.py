#!/usr/bin/env python3
"""Small PTY bridge for Source Forge.

stdin  -> terminal keyboard input
stdout <- terminal output
fd 3   <- newline-delimited JSON control messages: {"type":"resize","cols":N,"rows":N}

This is a real pseudo-terminal. The shell runs in its own session with the PTY as
its controlling terminal, so Ctrl+C, job control and interactive programs work.
"""
from __future__ import annotations

import errno
import fcntl
import json
import os
import pty
import select
import signal
import struct
import sys
import termios


def set_winsize(fd: int, rows: int, cols: int) -> None:
    rows = max(2, min(int(rows), 500))
    cols = max(10, min(int(cols), 1000))
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))


def read_control(fd: int, master: int, buffer: bytearray) -> bool:
    """Read pending resize messages. Returns False when the control pipe closes."""
    try:
        chunk = os.read(fd, 4096)
    except BlockingIOError:
        return True
    except OSError:
        return False
    if not chunk:
        return False
    buffer.extend(chunk)
    while b"\n" in buffer:
        line, _, rest = bytes(buffer).partition(b"\n")
        buffer[:] = rest
        try:
            message = json.loads(line.decode("utf-8"))
        except (ValueError, UnicodeDecodeError):
            continue
        if message.get("type") == "resize":
            try:
                set_winsize(master, int(message.get("rows", 24)), int(message.get("cols", 80)))
            except (OSError, ValueError):
                pass
    return True


def main() -> int:
    if len(sys.argv) < 2:
        sys.stderr.write("usage: pty_bridge.py <cwd>\n")
        return 2
    cwd = sys.argv[1]
    shell = os.environ.get("SF_SHELL") or os.environ.get("SHELL") or "/bin/bash"
    rows = int(os.environ.get("SF_ROWS", "28"))
    cols = int(os.environ.get("SF_COLS", "110"))

    pid, master = pty.fork()
    if pid == 0:
        try:
            os.chdir(cwd)
        except OSError:
            os._exit(1)
        env = dict(os.environ)
        env.setdefault("TERM", "xterm-256color")
        env.setdefault("COLORTERM", "truecolor")
        env["PS1"] = os.environ.get("SF_PS1", r"\[\e[38;5;75m\]source-forge\[\e[0m\]:\w\$ ")
        try:
            os.execvpe(shell, [shell, "-i"], env)
        except OSError:
            os._exit(127)

    set_winsize(master, rows, cols)
    os.set_blocking(master, False)
    os.set_blocking(0, False)
    try:
        os.set_blocking(3, False)
    except OSError:
        pass

    stdin_open = True
    control_open = True
    control_buffer = bytearray()
    child_status: int | None = None

    def on_term(_signum, _frame):
        try:
            os.kill(pid, signal.SIGTERM)
        except OSError:
            pass

    signal.signal(signal.SIGTERM, on_term)
    signal.signal(signal.SIGHUP, on_term)

    try:
        while True:
            watch = [master]
            if stdin_open:
                watch.append(0)
            if control_open:
                watch.append(3)
            try:
                ready, _, _ = select.select(watch, [], [], 0.5)
            except InterruptedError:
                continue
            except (OSError, ValueError):
                break

            if master in ready:
                try:
                    data = os.read(master, 65536)
                except BlockingIOError:
                    data = b""
                except OSError as exc:
                    if exc.errno == errno.EIO:
                        data = b""
                    else:
                        raise
                if not data:
                    break
                try:
                    os.write(1, data)
                except BrokenPipeError:
                    break

            if stdin_open and 0 in ready:
                try:
                    data = os.read(0, 65536)
                except BlockingIOError:
                    data = None
                except OSError:
                    data = b""
                if data == b"":
                    stdin_open = False
                    try:
                        os.write(master, b"\x04")
                    except OSError:
                        pass
                elif data:
                    try:
                        os.write(master, data)
                    except OSError:
                        break

            if control_open and 3 in ready:
                control_open = read_control(3, master, control_buffer)

            try:
                done, status = os.waitpid(pid, os.WNOHANG)
            except ChildProcessError:
                child_status = 0
                break
            if done == pid:
                child_status = status
                # Drain any final output before exiting.
                for _ in range(8):
                    try:
                        tail = os.read(master, 65536)
                    except OSError:
                        break
                    if not tail:
                        break
                    try:
                        os.write(1, tail)
                    except OSError:
                        break
                break
    finally:
        if child_status is None:
            try:
                os.kill(pid, signal.SIGHUP)
            except OSError:
                pass
            try:
                _, child_status = os.waitpid(pid, 0)
            except (ChildProcessError, OSError):
                child_status = 0
        try:
            os.close(master)
        except OSError:
            pass

    if os.WIFEXITED(child_status or 0):
        return os.WEXITSTATUS(child_status or 0)
    if os.WIFSIGNALED(child_status or 0):
        return 128 + os.WTERMSIG(child_status or 0)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

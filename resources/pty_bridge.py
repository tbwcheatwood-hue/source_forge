#!/usr/bin/env python3
"""Small PTY bridge for Source Forge.

stdin  -> terminal keyboard input
stdout <- terminal output
fd 3   <- newline-delimited JSON control messages: {"type":"resize","cols":N,"rows":N}

On POSIX this is a real pseudo-terminal. The shell runs in its own session with
the PTY as its controlling terminal, so Ctrl+C, job control and interactive
programs work. When POSIX pty/termios is unavailable (Windows), it falls back to
a piped interactive shell so the terminal panel works without crashing.
"""
from __future__ import annotations

import json
import os
import signal
import subprocess
import sys
import threading
import time

POSIX_AVAILABLE = True
try:
    import errno
    import fcntl
    import pty
    import select
    import struct
    import termios
except ImportError:  # Windows: no POSIX PTY modules
    POSIX_AVAILABLE = False


def _set_winsize(fd: int, rows: int, cols: int) -> None:
    if not POSIX_AVAILABLE:
        return
    rows = max(2, min(int(rows), 500))
    cols = max(10, min(int(cols), 1000))
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))


def _read_control(fd: int, master: int, buffer: bytearray) -> bool:
    """Read pending resize messages. Returns False when the control pipe closes."""
    try:
        chunk = os.read(fd, 4096)
    except (BlockingIOError, OSError):
        return True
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
                _set_winsize(master, int(message.get("rows", 24)), int(message.get("cols", 80)))
            except (OSError, ValueError):
                pass
    return True


def _kill_tree(pid: int, sig: int) -> None:
    """Terminate the shell and every process in its session/process group."""
    if os.name == "nt":
        try:
            subprocess.run(["taskkill", "/PID", str(pid), "/T", "/F"], check=False,
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        except OSError:
            pass
        return
    try:
        os.killpg(pid, sig)
    except OSError:
        try:
            os.kill(pid, sig)
        except OSError:
            pass
    # Best-effort Linux scan: catch background jobs in the same session.
    try:
        sid = os.getsid(pid)
        if sid == os.getsid(0):
            return  # never signal our own session when the child shares it
        for name in os.listdir("/proc"):
            if not name.isdigit():
                continue
            try:
                if os.getsid(int(name)) == sid:
                    os.kill(int(name), sig)
            except OSError:
                continue
    except OSError:
        pass


def _piped_mode(cwd: str, shell: str) -> int:
    """Reliable piped interactive shell used when POSIX pty is unavailable."""
    try:
        proc = subprocess.Popen(
            [shell], cwd=cwd, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT, bufsize=0,
            creationflags=getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0),
        )
    except OSError as exc:
        sys.stderr.write(f"failed to start shell: {exc}\n")
        return 127

    def pump_in() -> None:
        try:
            while True:
                chunk = os.read(0, 65536)
                if not chunk:
                    break
                if proc.stdin:
                    proc.stdin.write(chunk)
                    proc.stdin.flush()
        except OSError:
            pass
        finally:
            # Parent stdin closed (app exit/crash): terminate the whole shell tree, do not linger.
            _kill_tree(proc.pid, signal.SIGTERM)
            threading.Timer(0.5, lambda: _kill_tree(proc.pid, signal.SIGKILL)).start()

    def pump_out() -> None:
        try:
            while True:
                chunk = proc.stdout.read(65536) if proc.stdout else b""
                if not chunk:
                    break
                os.write(1, chunk)
        except OSError:
            pass

    threading.Thread(target=pump_in, daemon=True).start()
    threading.Thread(target=pump_out, daemon=True).start()
    try:
        return proc.wait()
    except KeyboardInterrupt:
        _kill_tree(proc.pid, signal.SIGINT)
        return 130


def main() -> int:
    if len(sys.argv) < 2:
        sys.stderr.write("usage: pty_bridge.py <cwd>\n")
        return 2
    cwd = sys.argv[1]
    default_shell = os.environ.get("COMSPEC", "cmd.exe") if os.name == "nt" else "/bin/bash"
    shell = os.environ.get("SF_SHELL") or os.environ.get("SHELL") or default_shell
    if not POSIX_AVAILABLE:
        return _piped_mode(cwd, shell)

    rows = int(os.environ.get("SF_ROWS", "28"))
    cols = int(os.environ.get("SF_COLS", "110"))

    try:
        pid, master = pty.fork()
    except OSError as exc:
        sys.stderr.write(f"pty.fork failed, using pipe fallback: {exc}\n")
        return _piped_mode(cwd, shell)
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

    _set_winsize(master, rows, cols)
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
        _kill_tree(pid, signal.SIGKILL)
        raise SystemExit(0)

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
                    # stdin EOF means the Electron parent closed the channel (close/quit/crash).
                    # Treat it as shutdown, not as an interactive Ctrl-D.
                    stdin_open = False
                    break
                elif data:
                    try:
                        os.write(master, data)
                    except OSError:
                        break

            if control_open and 3 in ready:
                control_open = _read_control(3, master, control_buffer)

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
            _kill_tree(pid, signal.SIGHUP)
            deadline = time.monotonic() + 0.5
            while time.monotonic() < deadline:
                try:
                    done, status = os.waitpid(pid, os.WNOHANG)
                except ChildProcessError:
                    child_status = 0
                    break
                except OSError:
                    child_status = 0
                    break
                if done == pid:
                    child_status = status
                    break
                time.sleep(0.02)
            if child_status is None:
                _kill_tree(pid, signal.SIGKILL)
                try:
                    _, child_status = os.waitpid(pid, 0)
                except (ChildProcessError, OSError):
                    child_status = 0
        # Reap any background children left in the shell session.
        _kill_tree(pid, signal.SIGKILL)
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

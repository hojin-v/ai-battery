"""Exercise the inline config editor in a real terminal without changing user settings."""
import base64
import errno
import fcntl
import json
import os
from pathlib import Path
import pty
import select
import struct
import subprocess
import sys
import termios
import time

node, cli, directory, scenario, language = sys.argv[1:]
root = Path(directory)
state = root / "state"
state.mkdir(parents=True)
config = state / "config.json"
original = {"version": 1, "providers": {"codex": True, "claude": False, "antigravity": True},
            "providerOrder": ["codex", "claude", "antigravity"], "extra": "preserve"}
if scenario != "new-cancel":
    config.write_text(json.dumps(original) + "\n")
before = config.read_bytes() if config.exists() else None

master, slave = pty.openpty()
initial_mode = termios.tcgetattr(slave)
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 16, 80, 0, 0))
env = {**os.environ, "HOME": str(root), "USERPROFILE": str(root), "LANGUAGE": language, "TERM": "xterm-256color",
       "AI_BATTERY_STATE_DIR": str(state), "AI_BATTERY_DATA_DIR": str(root / "data")}
process = subprocess.Popen([node, cli, "config"], stdin=slave, stdout=slave, stderr=slave, env=env)
output = bytearray()
deadline = time.monotonic() + 8

def read_until(marker):
    while marker not in output:
        assert time.monotonic() < deadline, bytes(output)
        assert process.poll() is None, bytes(output)
        if select.select([master], [], [], 0.05)[0]:
            output.extend(os.read(master, 65536))

try:
    read_until(b"Esc")
    if scenario == "resize":
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 12, 32, 0, 0))
        import signal
        process.send_signal(signal.SIGWINCH)
        time.sleep(0.05)
    if scenario == "disable-all":
        os.write(master, b" \x1b[B\x1b[B ")
    else:
        # Select Claude, optionally toggle it, then move it after Gemini.
        os.write(master, b"\x1b[B")
        if scenario in ("toggle-save", "concurrent-toggle", "cancel", "new-cancel", "interrupt"):
            os.write(master, b" ")
        os.write(master, b"\x1b[C")
    if scenario in ("concurrent", "concurrent-toggle"):
        changed = {**original, "extra": "changed while editing", "providers": {**original["providers"], "codex": False}}
        config.write_text(json.dumps(changed))
    if scenario in ("cancel", "new-cancel"):
        os.write(master, b"\x1b")
    elif scenario == "interrupt":
        os.write(master, b"\x03")
    else:
        os.write(master, b"\r")
    while process.poll() is None:
        assert time.monotonic() < deadline, bytes(output)
        if select.select([master], [], [], 0.05)[0]:
            try:
                output.extend(os.read(master, 65536))
            except OSError as error:
                if error.errno != errno.EIO:
                    raise
                break
    code = process.wait(timeout=1)
    while select.select([master], [], [], 0.02)[0]:
        try:
            data = os.read(master, 65536)
        except OSError:
            break
        if not data:
            break
        output.extend(data)
    restored_mode = termios.tcgetattr(slave)
    print(json.dumps({"output": base64.b64encode(output).decode(), "exitCode": code,
                      "config": json.loads(config.read_text()) if config.exists() else None,
                      "unchanged": (config.read_bytes() if config.exists() else None) == before,
                      "modeRestored": restored_mode == initial_mode}))
finally:
    if process.poll() is None:
        process.kill()
        process.wait()
    os.close(master)
    os.close(slave)

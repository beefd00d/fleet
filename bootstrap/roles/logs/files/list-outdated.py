"""Names each unit that runs with other files than those that are there now: <unit>=<file>,<file> ...

Each unit writes down the checksums of its files when it starts: templates/remember-start.j2. Times of files say nothing once the clock was set.
A handler is lost when a run ends before it, and the next run finds the files as they should be.
"""
import hashlib
import os
import subprocess
import sys

STARTED_FOLDER = "/run/fleet/started"


def describe(files):
    """As sha256sum writes it."""
    lines = []
    for path in files:
        if os.path.exists(path):
            with open(path, "rb") as file:
                lines.append(f"{hashlib.file_digest(file, 'sha256').hexdigest()}  {path}\n")
    return "".join(lines)


def read_started(unit):
    try:
        with open(f"{STARTED_FOLDER}/{unit}", encoding="utf-8") as file:
            return file.read()
    except FileNotFoundError:
        return None


if __name__ == "__main__":
    for argument in sys.argv[1:]:
        unit, _, files = argument.partition("=")
        is_active = subprocess.run(["systemctl", "is-active", "--quiet", unit], check=False).returncode == 0
        if is_active and read_started(unit) != describe(files.split(",")):
            print(unit)

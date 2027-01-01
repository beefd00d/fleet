"""Names each unit that runs since before one of its files was changed: <unit>=<file>,<file> ...

A handler is lost when a run ends before it, and the next run finds the files as they should be.
"""
import os
import subprocess
import sys
import time

for argument in sys.argv[1:]:
    unit, _, files = argument.partition("=")
    answer = subprocess.run(
        ["systemctl", "show", "--property=ActiveState", "--property=ExecMainStartTimestampMonotonic", unit],
        capture_output=True, text=True, check=True).stdout
    values = dict(line.split("=", 1) for line in answer.splitlines())
    if values["ActiveState"] != "active":
        continue
    running_seconds = time.monotonic() - int(values["ExecMainStartTimestampMonotonic"]) / 1_000_000
    # The change time, because a copy can keep the time of its content. One in the future is from before the clock was set back.
    ages = [time.time() - os.stat(file).st_ctime for file in files.split(",") if os.path.exists(file)]
    if any(0 <= age < running_seconds for age in ages):
        print(unit)

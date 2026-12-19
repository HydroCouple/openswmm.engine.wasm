#!/usr/bin/env python3
"""Fail when the engine submodule is not checked out at the recorded pin.

The generators (gen_bindings, gen_fields, gen_python_surface) read the files
checked out in extern/openswmm.engine, not the commit the superproject
records, so a checkout behind or ahead of the pin regenerates the raw layer,
the field tables and the Python surface fixture for the wrong engine, and
their --check gates misreport. `git submodule status` marks such a checkout
with a leading '+' (another commit) or '-' (not initialized).

Usage:  python3 tools/check_submodule.py
        exit 0 at the pin; 1 otherwise, with the fix on stderr.
"""

from __future__ import annotations

import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SUBMODULE = "extern/openswmm.engine"
INIT = "git submodule update --init --recursive"


def main() -> int:
    try:
        out = subprocess.run(
            ["git", "submodule", "status", "--", SUBMODULE],
            cwd=ROOT,
            check=True,
            capture_output=True,
            text=True,
        ).stdout
    except (OSError, subprocess.CalledProcessError) as e:
        print(f"check_submodule: git submodule status failed: {e}", file=sys.stderr)
        return 1
    lines = [line for line in out.splitlines() if line.strip()]
    if not lines:
        print(f"check_submodule: {SUBMODULE} is not a submodule here", file=sys.stderr)
        return 1
    mark, sha = lines[0][0], lines[0][1:9]
    if mark == " ":
        print(f"check_submodule: {SUBMODULE} is at the pin {sha}")
        return 0
    if mark == "-":
        print(f"check_submodule: {SUBMODULE} is not initialized; run: {INIT}", file=sys.stderr)
    elif mark == "+":
        print(
            f"check_submodule: {SUBMODULE} is checked out at {sha}, not at the pin the index "
            f"records. The generators read the checkout: run `{INIT}` to return to the pin, "
            f"or stage the new pin (`git add {SUBMODULE}`) to move it.",
            file=sys.stderr,
        )
    else:
        print(f"check_submodule: {SUBMODULE} has merge conflicts ({mark})", file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main())

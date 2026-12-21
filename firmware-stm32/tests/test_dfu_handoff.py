"""Exercise the production detach and diagnostic functions without USB hardware."""
import os
from pathlib import Path
import shlex
import subprocess
import tempfile
import unittest


PROJECT = Path(__file__).resolve().parents[1]


class DfuHandoffTests(unittest.TestCase):
    def test_detach_with_and_without_timer_and_reset_report(self):
        source = (PROJECT / "src/main.c").read_text(encoding="utf-8")
        functions = []
        for name in ("request_bootloader_reboot", "console_print_reset_status"):
            start = source.index("void " + name + "(void) {")
            end = source.index("\n}", start) + 2
            functions.append(source[start:end])
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "handoff.inc").write_text("\n".join(functions), encoding="utf-8")
            binary = root / "handoff"
            compiler = shlex.split(os.environ.get("HOST_CC", "cc"))
            flags = shlex.split(os.environ.get("HOST_CFLAGS", ""))
            subprocess.run(compiler + ["-std=c11", "-Wall", "-Wextra", "-Werror"] + flags +
                           ["-I", str(root), str(PROJECT / "tests/dfu_handoff_test.c"),
                            "-o", str(binary)], check=True)
            subprocess.run([str(binary)], check=True, timeout=10)


if __name__ == "__main__":
    unittest.main()

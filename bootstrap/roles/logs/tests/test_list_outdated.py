import importlib.util
import pathlib
import subprocess
import tempfile
import unittest

PROGRAM = pathlib.Path(__file__).parent.parent / "files" / "list-outdated.py"
spec = importlib.util.spec_from_file_location("list_outdated", PROGRAM)
list_outdated = importlib.util.module_from_spec(spec)
spec.loader.exec_module(list_outdated)


class Checksums(unittest.TestCase):
    def test_they_are_those_that_the_unit_writes_at_its_start(self):
        with tempfile.TemporaryDirectory() as folder:
            files = [f"{folder}/one", f"{folder}/other"]
            for number, path in enumerate(files):
                pathlib.Path(path).write_text("x" * number, encoding="utf-8")
            written = subprocess.run(["sha256sum", *files], check=True, capture_output=True, text=True).stdout
            self.assertEqual(list_outdated.describe(files), written)
            pathlib.Path(files[0]).write_text("changed", encoding="utf-8")
            self.assertNotEqual(list_outdated.describe(files), written)


if __name__ == "__main__":
    unittest.main()

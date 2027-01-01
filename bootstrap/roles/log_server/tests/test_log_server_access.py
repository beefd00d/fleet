"""The two tokens of a log server: what is taken, what the gateway gets, and what counts as proof.

    python3 -m unittest discover bootstrap/roles/log_server/tests
"""
import base64
import contextlib
import importlib.util
import io
import json
import pathlib
import sys
import tempfile
import unittest
from unittest import mock

FILE = pathlib.Path(__file__).resolve().parent.parent / "files" / "log-server-access.py"
sys.dont_write_bytecode = True
specification = importlib.util.spec_from_file_location("log_server_access", FILE)
access = importlib.util.module_from_spec(specification)
specification.loader.exec_module(access)

READ, WRITE = "a" * 64, "b" * 64
TOKENS = {"read": READ, "write": WRITE}


class WithFolder(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder = pathlib.Path(folder.name)
        patcher = mock.patch.object(access, "FOLDER", str(self.folder))
        patcher.start()
        self.addCleanup(patcher.stop)
        self.given = self.folder / "given"

    def write(self, text):
        self.given.write_text(text)
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            access.write(str(self.given))
        self.assertNotIn(READ, output.getvalue())
        return output.getvalue().strip()


class Writing(WithFolder):
    def test_each_token_gets_only_its_own_paths(self):
        self.assertEqual(self.write(f"write {WRITE}\n\nread {READ}\n"), "changed")
        file = self.folder / "auth.yml"
        self.assertEqual(file.stat().st_mode & 0o777, 0o600)
        password = (self.folder / "store-password").read_text()
        login = f"Authorization: Basic {base64.b64encode(f'fleet:{password}'.encode()).decode()}"
        users = json.loads(file.read_text())["users"]
        self.assertEqual({user["bearer_token"]: [path for route in user["url_map"] for path in route["src_paths"]] for user in users},
                         {WRITE: ["/insert/native"], READ: ["/select/logsql/.+", "/store/metrics"]})
        self.assertTrue(all(route["headers"] == [login] and route["url_prefix"] == "http://127.0.0.1:9428" for user in users for route in user["url_map"]))

    def test_a_second_run_changes_nothing_also_without_the_file(self):
        self.write(f"read {READ}\nwrite {WRITE}")
        before = {file.name: file.read_text() for file in self.folder.iterdir()}
        self.assertEqual(self.write(f"read {READ}\nwrite {WRITE}"), "")
        for given in ("", str(self.folder / "gone")):
            access.write(given)
        self.assertEqual({file.name: file.read_text() for file in self.folder.iterdir()} | {"given": before["given"]}, before)

    def test_new_tokens_replace_the_old_ones_and_keep_the_password(self):
        self.write(f"read {READ}\nwrite {WRITE}")
        password = (self.folder / "store-password").read_text()
        self.assertEqual(self.write(f"read {'c' * 64}\nwrite {'d' * 64}"), "changed")
        self.assertEqual(access.read_used_tokens(), {"read": "c" * 64, "write": "d" * 64})
        self.assertEqual((self.folder / "store-password").read_text(), password)

    def test_refuses_anything_else_and_shows_no_token(self):
        for text in ("", f"read {READ}", f"read {READ}\nwrite {READ}", f"read {READ}\nread {WRITE}", f"read {READ}\nwrite short",
                     f"read {READ}\nwrite {WRITE}\nmore x", f"read {READ}\nwrite {WRITE} x", f'read {READ}\nwrite "{WRITE}"'):
            with self.subTest(text=text), self.assertRaises(SystemExit) as stopped:
                self.write(text)
            self.assertNotRegex(str(stopped.exception), "a{9}|b{9}")
        self.assertFalse((self.folder / "auth.yml").exists())


class Proving(unittest.TestCase):
    def find(self, answer):
        with mock.patch.object(access, "ask", lambda _address, path, token: answer(path, token)):
            return access.find_problem("100.64.0.7", TOKENS)

    @staticmethod
    def good(path, token):
        return 200 if (path, token) in ((access.SEND_PATH, WRITE), (access.READ_PATH, READ)) else 400 if token else 401

    def test_a_good_log_server(self):
        self.assertIsNone(self.find(self.good))

    def test_every_other_answer_is_a_problem(self):
        asked = [(access.SEND_PATH, READ), (access.READ_PATH, WRITE), (access.SEND_PATH, None), (access.READ_PATH, None),
                 *((path, None) for path in access.OWN_PATHS)]
        for wrong in asked:
            for status in (200, 302, None):
                with self.subTest(wrong=wrong[0], status=status):
                    self.assertIsNotNone(self.find(lambda path, token: status if (path, token) == wrong else self.good(path, token)))
        self.assertIn("HTTP 502", self.find(lambda path, token: 502))


if __name__ == "__main__":
    unittest.main()

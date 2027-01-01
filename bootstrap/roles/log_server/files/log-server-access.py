"""The two tokens of a log server.

  log-server-access.py write <file>      makes the file of the gateway. Without a file, from the tokens that it has already
  log-server-access.py check <address>   tries what each token may do, and what it may not

The file has two lines, "read <token>" and "write <token>". Prints no token, also not when something is wrong.
"""
import base64
import json
import os
import re
import secrets
import sys
import time
import urllib.error
import urllib.request

FOLDER = "/etc/fleet/log-server"
STORE = "http://127.0.0.1:9428"
GATEWAY_PORT = 9427
SEND_PATH = "/insert/native?version=v1"
READ_PATH = "/select/logsql/query?query=*&limit=0&start=1m"
TOKEN_LINE = re.compile(r"(read|write) ([A-Za-z0-9_-]{32,256})")
# What the gateway and the store say about themselves, some of it from their memory.
OWN_PATHS = ("/", "/metrics", "/flags", "/health", "/-/healthy", "/-/reload", "/debug/pprof/", "/debug/pprof/cmdline", "/debug/pprof/heap")
ANSWER_SECONDS = 10
START_SECONDS = 90
LOOK_PAUSE_SECONDS = 2
OK = 200
FIRST_REFUSAL = 400


def read_given_tokens(path):
    with open(path, encoding="utf-8") as file:
        lines = [line.strip() for line in file if line.strip()]
    found = [TOKEN_LINE.fullmatch(line) for line in lines]
    tokens = {match[1]: match[2] for match in found if match}
    if len(lines) != 2 or len(tokens) != 2 or tokens["read"] == tokens["write"]:
        sys.exit(f'{path} must have two lines, "read <token>" and "write <token>", with two different tokens of at least 32 letters and digits')
    return tokens


def read_used_tokens():
    with open(f"{FOLDER}/auth.yml", encoding="utf-8") as file:
        return {user["name"]: user["bearer_token"] for user in json.load(file)["users"]}


def describe_gateway(tokens, store_password):
    """JSON is YAML too. What is not listed is refused."""
    login = base64.b64encode(f"fleet:{store_password}".encode()).decode()
    to_store = {"url_prefix": STORE, "headers": [f"Authorization: Basic {login}"]}
    return json.dumps({"users": [
        {"name": "write", "bearer_token": tokens["write"], "url_map": [{"src_paths": ["/insert/native"], **to_store}]},
        {"name": "read", "bearer_token": tokens["read"], "url_map": [
            {"src_paths": ["/select/logsql/.+"], **to_store},
            # The gateway has numbers of its own at /metrics.
            {"src_paths": ["/store/metrics"], "drop_src_path_prefix_parts": 1, **to_store},
        ]},
    ]}) + "\n"


def read_or_nothing(path):
    try:
        with open(path, encoding="utf-8") as file:
            return file.read()
    except FileNotFoundError:
        return ""


def save(path, text):
    """Only root can read it, from the first moment on."""
    if os.path.lexists(f"{path}.new"):
        os.unlink(f"{path}.new")
    with os.fdopen(os.open(f"{path}.new", os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w", encoding="utf-8") as file:
        file.write(text)
        file.flush()
        os.fsync(file.fileno())
    os.replace(f"{path}.new", path)


def write(given_file):
    tokens = read_given_tokens(given_file) if given_file and os.path.exists(given_file) else read_used_tokens()
    password = read_or_nothing(f"{FOLDER}/store-password")
    if not password:
        password = secrets.token_hex(32)
        save(f"{FOLDER}/store-password", password)
    wanted = describe_gateway(tokens, password)
    if read_or_nothing(f"{FOLDER}/auth.yml") != wanted:
        save(f"{FOLDER}/auth.yml", wanted)
        print("changed")


def ask(address, path, token):
    """The HTTP status, or None without an answer."""
    request = urllib.request.Request(f"http://{address}:{GATEWAY_PORT}{path}", data=b"")
    if token:
        request.add_header("Authorization", f"Bearer {token}")
    try:
        # Without the proxy of the machine, which must not see a token.
        with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(request, timeout=ANSWER_SECONDS) as answer:
            return answer.status
    except urllib.error.HTTPError as error:
        return error.code
    except OSError:
        return None


def find_problem(address, tokens):
    for path, token, name in ((SEND_PATH, tokens["write"], "accept logs"), (READ_PATH, tokens["read"], "answer questions")):
        status = ask(address, path, token)
        if status != OK:
            return f"The log server does not {name} (HTTP {status or 'nothing'})"
    forbidden = (
        (SEND_PATH, tokens["read"], "takes logs with the token that may only read"),
        (READ_PATH, tokens["write"], "answers questions with the token that may only write"),
        (SEND_PATH, None, "takes logs without a token"),
        (READ_PATH, None, "answers questions without a token"),
        *((path, None, f"answers {path} without a token") for path in OWN_PATHS),
    )
    for path, token, problem in forbidden:
        status = ask(address, path, token)
        if status is None or status < FIRST_REFUSAL:
            return f"The log server {problem}"
    return None


def check(address):
    tokens = read_used_tokens()
    deadline = time.monotonic() + START_SECONDS
    while problem := find_problem(address, tokens):
        if time.monotonic() > deadline:
            sys.exit(f"{problem}. Look at: journalctl -u fleet-log-store -u fleet-log-gateway")
        time.sleep(LOOK_PAUSE_SECONDS)


if __name__ == "__main__":
    {"write": write, "check": check}[sys.argv[1]](sys.argv[2])

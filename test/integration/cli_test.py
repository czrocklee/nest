"""Process-level checks for nest-server and nest-admin.

Usage: python3 -I cli_test.py NEST_SERVER NEST_ADMIN WEB_ROOT NEST_TEST_SERVER NEST_TEST_ACCESS

NEST_TEST_SERVER and NEST_TEST_ACCESS are test-only builds that stand in for
Cloudflare Access with a locally generated key pair.

Uses only throwaway SQLite files and loopback ports it allocates itself.
Exit codes under test: 0 success, 1 runtime failure, 2 usage error.
"""

import base64
import contextlib
import http.client
import json
import os
import shutil
import signal
import socket
import sqlite3
import stat
import subprocess
import sys
import tempfile
import time
import uuid
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

SERVER, ADMIN, WEB_ROOT, TEST_SERVER, TEST_ACCESS = (Path(arg).resolve(strict=True) for arg in sys.argv[1:6])
failures: list[str] = []
ORIGIN = "https://nest.example.test"
Reply = tuple[int, dict]


def check(ok: bool, name: str, detail: object = "") -> None:
    print(("PASS " if ok else "FAIL ") + name + (f": {detail}" if detail != "" else ""), flush=True)
    if not ok:
        failures.append(name)


def free_ports() -> tuple[int, int]:
    """Two distinct free ports: both are held until each has been chosen."""
    with socket.socket() as first, socket.socket() as second:
        first.bind(("127.0.0.1", 0))
        second.bind(("127.0.0.1", 0))
        return first.getsockname()[1], second.getsockname()[1]


def occupy() -> socket.socket:
    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    sock.listen(1)
    return sock


def get(port: int, path: str) -> int:
    return fetch(port, path)[0]


def health_status(port: int) -> int | None:
    try:
        return get(port, "/healthz")
    except ConnectionRefusedError:
        return None


def fetch(port: int, path: str, headers: dict[str, str] | None = None,
          method: str = "GET", body: str | bytes | None = None) -> tuple[int, dict, dict]:
    """Returns status, JSON body ({} if none) and lowercased response headers."""
    started = time.monotonic()
    try:
        with contextlib.closing(http.client.HTTPConnection("127.0.0.1", port, timeout=8)) as conn:
            conn.request(method, path, body=body, headers=headers or {})
            response = conn.getresponse()
            content = response.read()
            response_headers = {k.lower(): v for k, v in response.getheaders()}
            try:
                return response.status, json.loads(content), response_headers
            except ValueError:
                return response.status, {}, response_headers
    except (OSError, http.client.HTTPException) as error:
        error.add_note(f"{method} {path} failed after {time.monotonic() - started:.3f}s")
        raise


def start_server(db: Path, port: int, health_port: int, web_root: Path = WEB_ROOT, single_cpu: bool = False,
                 members: Path | None = None, jwks: Path | None = None, hold: Path | None = None,
                 rate: Path | None = None, time_zone: str | None = None, stderr: int = subprocess.PIPE):
    def pin() -> None:
        os.sched_setaffinity(0, {min(os.sched_getaffinity(0))})

    binary = [SERVER] if jwks is None else [TEST_SERVER, "--test-jwks", jwks]
    if time_zone:
        binary.extend(["--time-zone", time_zone])
    env = os.environ.copy()
    for name, path in (("NEST_TEST_HOLD", hold), ("NEST_TEST_RATE", rate)):
        if path is None:
            env.pop(name, None)
        else:
            env[name] = str(path)
    server = subprocess.Popen(
        [*binary, "--db", db, "--web-root", web_root, "--port", str(port), "--health-port", str(health_port),
         # Without jwks no test presents an assertion that needs a key, so
         # Cloudflare is never contacted.
         "--access-team-domain", "household.cloudflareaccess.com", "--access-audience", "test-aud",
         "--members", members or MEMBERS, "--public-origin", ORIGIN],
        stdout=subprocess.DEVNULL,
        stderr=stderr,
        text=True,
        preexec_fn=pin if single_cpu else None,
        env=env,
    )
    children.callback(stop, server)
    return server


def wait_ready(proc: subprocess.Popen, health_port: int, name: str) -> None:
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline:
        if (code := proc.poll()) is not None:
            detail = proc.stderr.read().strip() if proc.stderr else ""
            raise RuntimeError(f"server exited {code} before readiness: {detail}")
        if health_status(health_port) == 200:
            print(f"PASS {name}", flush=True)
            return
        time.sleep(0.02)
    raise TimeoutError(f"server did not become ready on health port {health_port} within 10s")


def wait_held(hold: Path) -> bool:
    deadline = time.monotonic() + 5
    while not hold.exists() and time.monotonic() < deadline:
        time.sleep(0.005)
    return hold.exists()


def wait_open_for_writing(proc: subprocess.Popen, path: Path) -> bool:
    deadline = time.monotonic() + 8
    while proc.poll() is None and time.monotonic() < deadline:
        with contextlib.suppress(FileNotFoundError):  # closed while listing
            if any(fd.readlink() == path and fd.lstat().st_mode & stat.S_IWUSR
                   for fd in Path(f"/proc/{proc.pid}/fd").iterdir()):
                return True
        time.sleep(0.002)
    return False


def wait_stopped(proc: subprocess.Popen) -> bool:
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        if os.waitid(os.P_PID, proc.pid, os.WSTOPPED | os.WNOHANG) is not None:
            return True
        time.sleep(0.002)
    return False


def stop(proc: subprocess.Popen) -> int:
    if proc.poll() is None:
        proc.send_signal(signal.SIGTERM)
    try:
        return proc.wait(timeout=5)
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.wait()
        raise
    finally:
        if proc.stderr:
            proc.stderr.close()


def setup_args(db: object, budget: int = 100000) -> list:
    return [ADMIN, "--db", str(db), "setup", "--start-month", "2020-01", "--budget", str(budget),
            "--actor", "t@example.test"]


def admin(db: object, *extra: str, budget: int = 100000, umask: int = -1) -> subprocess.CompletedProcess:
    return subprocess.run([*setup_args(db, budget), *extra], capture_output=True, text=True, timeout=30, umask=umask)


def cli_directory() -> tempfile.TemporaryDirectory:
    # Keep SQLite files and locks, but isolate request deadlines from host disk flushes.
    root = os.getenv("TEST_TMPDIR")
    if root:
        return tempfile.TemporaryDirectory(prefix="nest-cli-test-", dir=root)
    # The suite keeps all 24 first-open databases and needs room for their WALs.
    with contextlib.suppress(OSError):
        if shutil.disk_usage("/dev/shm").free >= 16 * 1024 * 1024:
            return tempfile.TemporaryDirectory(prefix="nest-cli-test-", dir="/dev/shm")
    return tempfile.TemporaryDirectory(prefix="nest-cli-test-")


with cli_directory() as tmp_name, contextlib.chdir(tmp_name), contextlib.ExitStack() as children:
    tmp = Path.cwd()
    print(f"CLI test directory: {tmp}", flush=True)

    MEMBERS = tmp / "members.json"
    MEMBERS.write_text(json.dumps({"member.a@example.test": "A", "member.b@example.test": "B",
                                   "member.c@example.test": "C\x01"}))

    (tmp / "static").mkdir()
    (tmp / "static/theme.json").write_text('{"theme":"working directory"}')
    web = tmp / "configured-web"
    (web / "static").mkdir(parents=True)
    (web / "index.html").write_text("Nest")
    (web / "theme.json").write_text('{"theme":"main"}')
    (web / "static/theme.json").write_text('{"theme":"nested"}')
    port, health = free_ports()
    proc = start_server(tmp / "web.sqlite", port, health, web_root=web)
    wait_ready(proc, health, "custom web root startup")
    for path, theme in (("/theme.json", "main"), ("/static/theme.json", "nested")):
        status, body, _ = fetch(port, path)
        check(status == 200 and body == {"theme": theme}, f"{path} comes from --web-root", (status, body))
    check(stop(proc) == 0, "custom web root server exits 0")

    db = tmp / "ledger.sqlite"
    port, health = free_ports()
    proc = start_server(db, port, health)
    wait_ready(proc, health, "normal startup")
    check(get(port, "/") == 200 and get(port, "/healthz") == 404, "the application serves the page but not healthz")

    # Unlike a plain occupied socket, a second Nest listener can also request port sharing.
    duplicate = start_server(tmp / "duplicate.sqlite", free_ports()[0], health)
    with contextlib.suppress(subprocess.TimeoutExpired):
        duplicate.wait(timeout=8)
    check(duplicate.poll() == 1 and f"cannot bind health listener to 127.0.0.1:{health}" in duplicate.stderr.read(),
          "two servers cannot share a health port", duplicate.returncode)
    stop(duplicate)
    check(health_status(health) == 200, "the original health listener still answers")

    def b64(data: dict) -> str:
        return base64.urlsafe_b64encode(json.dumps(data).encode()).rstrip(b"=").decode()

    claims = b64({"email": "member.a@example.test", "aud": ["test-aud"], "exp": 4102444800})
    forged = {
        "alg none": f"{b64({'alg': 'none', 'kid': 'k'})}.{claims}.",
        "HS256": f"{b64({'alg': 'HS256', 'kid': 'k'})}.{claims}.c2ln",
    }
    for label, token in forged.items():
        status, body, _ = fetch(port, "/api/me", {"Cf-Access-Jwt-Assertion": token})
        check(status == 401 and body.get("error", {}).get("code") == "unauthenticated",
              f"{label} is refused with 401", (status, body))
    for method, path, expected_status, expected_code in (
        *(("GET", path, 401, "unauthenticated") for path in
          ("/api/me", "/api/ledger", "/api/categories", "/api/merchants", "/api/summary", "/api/expenses",
           "/api/budget-changes", "/api/adjustments", "/api/trend", "/api/search?q=a", "/api/audit",
           "/api/memories", f"/api/events/{uuid.uuid4()}/expenses")),
        ("PUT", "/api/memories/2020-01", 401, "unauthenticated"),
        ("PUT", f"/api/events/{uuid.uuid4()}", 401, "unauthenticated"),
        ("DELETE", f"/api/events/{uuid.uuid4()}", 401, "unauthenticated"),
        ("POST", "/api/event-assignments", 401, "unauthenticated"),
        ("GET", "/api/no-such-endpoint", 404, "not_found"),
        ("POST", "/api/no-such-endpoint", 404, "not_found"),
        ("DELETE", "/api/no-such-endpoint", 404, "not_found"),
        ("POST", "/api/me", 405, "method_not_allowed"),
        ("PUT", "/api/ledger", 405, "method_not_allowed"),
        ("POST", "/api/expenses", 401, "unauthenticated"),
        ("DELETE", "/api/expenses", 405, "method_not_allowed"),
        ("PUT", "/api/expenses/1", 401, "unauthenticated"),
        ("DELETE", "/api/expenses/1", 401, "unauthenticated"),
        ("POST", "/api/expenses/1/restore", 401, "unauthenticated"),
        ("GET", "/api/expenses/1", 405, "method_not_allowed"),
        ("POST", "/api/budget-changes/preview", 401, "unauthenticated"),
        ("PUT", "/api/budget-changes/preview", 405, "method_not_allowed"),
        ("DELETE", "/api/budget-changes/preview", 405, "method_not_allowed"),
        ("PUT", "/api/budget-changes/2027-01", 401, "unauthenticated"),
        ("DELETE", "/api/budget-changes/2027-01", 401, "unauthenticated"),
        ("GET", "/api/budget-changes/2027-01", 405, "method_not_allowed"),
        ("POST", "/api/categories", 401, "unauthenticated"),
        ("POST", "/api/adjustments", 401, "unauthenticated"),
        ("PUT", "/api/adjustments/1", 401, "unauthenticated"),
        ("DELETE", "/api/adjustments/1", 401, "unauthenticated"),
        ("PUT", "/api/categories/1", 401, "unauthenticated"),
        ("DELETE", "/api/categories/1", 405, "method_not_allowed"),
        ("GET", "/api/exchange-rate?date=2026-12-01", 401, "unauthenticated"),
        ("GET", "/api/bills", 401, "unauthenticated"),
        ("POST", f"/api/expenses/by-request/{uuid.uuid4()}/abandon", 401, "unauthenticated"),
    ):
        status, body, headers = fetch(port, path, method=method)
        check(status == expected_status and body.get("error", {}).get("code") == expected_code
              and headers.get("cache-control") == "no-store",
              f"{method} {path} is a JSON {expected_status} with no-store", (status, body, headers))
    check(get(port, "/index.html") == 200 and get(port, "/missing.js") == 404, "static files still served")
    check(stop(proc) == 0, "SIGTERM exits 0")

    (tmp / "members-malformed.json").write_text("[")
    for label in ("missing", "malformed"):
        never = tmp / f"never-{label}.sqlite"
        proc = start_server(never, *free_ports(), members=tmp / f"members-{label}.json")
        code = proc.wait(timeout=8)
        stop(proc)
        check(code == 1 and not never.exists(), f"{label} members file exits 1 before creating a database", code)

    # Full HTTP path with assertions signed by a local stand-in for Access.
    keys = tmp / "access"
    keys.mkdir()
    subprocess.run([TEST_ACCESS, "keygen", keys], check=True, timeout=30)

    def assertion(email: str, audience: str = "test-aud") -> dict[str, str]:
        token = subprocess.run([TEST_ACCESS, "sign", keys, email, audience], check=True, capture_output=True,
                               text=True, timeout=10).stdout.strip()
        return {"Cf-Access-Jwt-Assertion": token}

    port, health = free_ports()
    # The default-month reads and budget previews need one month throughout the test. In the
    # final hour of the Tokyo day, UTC has the same date and its midnight is still hours away.
    tokyo = datetime.now(ZoneInfo("Asia/Tokyo"))
    today = tokyo.date().isoformat()
    signed_db = tmp / "signed.sqlite"
    rate = tmp / "rate"
    proc = start_server(signed_db, port, health, jwks=keys / "jwks.json", rate=rate,
                        time_zone="UTC" if tokyo.hour == 23 else None)
    wait_ready(proc, health, "test server starts")
    status, body, headers = fetch(port, "/api/me", assertion("Member.A@example.test"))
    check(status == 200 and body == {"email": "member.a@example.test", "name": "A"}
          and headers.get("content-type") == "application/json" and headers.get("cache-control") == "no-store",
          "/api/me returns the member with JSON and no-store", (status, body, headers))
    status, body, _ = fetch(port, "/api/me", assertion("member.c@example.test"))
    check(status == 200 and body == {"email": "member.c@example.test", "name": "C\x01"},
          "member names with control characters round-trip through JSON", (status, body))
    auth_a, auth_b = assertion("member.a@example.test"), assertion("member.b@example.test")
    status, body, _ = fetch(port, "/api/ledger", auth_a)
    check(status == 200 and body.get("status") == "uninitialized", "/api/ledger answers a member", (status, body))
    for path in ("/api/audit", "/api/categories", "/api/merchants", "/api/bills"):
        status, body, _ = fetch(port, path, auth_a)
        check(status == 200 and "epoch" in body and body["epoch"] is None, f"{path} has no epoch before setup", (status, body))
    with contextlib.closing(http.client.HTTPConnection("127.0.0.1", port, timeout=8)) as conn:
        for icon in json.loads((WEB_ROOT / "manifest.webmanifest").read_text())["icons"]:
            conn.request("GET", icon["src"])
            response = conn.getresponse()
            content = response.read()
            size = "x".join(str(int.from_bytes(content[i:i + 4])) for i in (16, 20))
            check(content.startswith(b"\x89PNG") and size == icon["sizes"]
                  and response.getheader("Content-Type") == icon["type"], f"the icon of {size} is as listed", icon)
    status, body, _ = fetch(port, "/api/me", assertion("outsider@example.test"))
    check(status == 403 and body.get("error", {}).get("code") == "forbidden", "a verified non-member gets 403",
          (status, body))
    status, body, _ = fetch(port, "/api/me", assertion("member.a@example.test", audience="other-app"))
    check(status == 401, "an assertion for another application gets 401", (status, body))

    # Expense entry over HTTP.
    def entry(**changes: object) -> dict:
        return {"requestId": str(uuid.uuid4()), "amount": 1280, "categoryId": 1, "merchant": "Summit",
                "spentOn": today} | changes

    def write(method: str, path: str, body: object = None, *, auth: dict[str, str] = auth_a,
              member: str = "member.a@example.test", **headers: str | None) -> Reply:
        merged = auth | {"Content-Type": "application/json", "X-Nest-Member": member,
                         "X-Nest-Epoch": epoch, "Origin": ORIGIN}
        merged |= {name.replace("_", "-"): value for name, value in headers.items()}
        if body is not None and not isinstance(body, (str, bytes)):
            body = json.dumps(body)
        return fetch(port, path, {k: v for k, v in merged.items() if v is not None}, method, body)[:2]

    def post(body: object, auth: dict[str, str] = auth_a, **headers: str | None) -> Reply:
        return write("POST", "/api/expenses", body, auth=auth, **headers)

    def refused(name: str, result: Reply, expected_status: int, expected_code: str) -> dict:
        status, reply = result
        check(status == expected_status and reply.get("error", {}).get("code") == expected_code, name, result)
        return reply

    def invalid_query(path: str) -> None:
        refused(f"{path[:75]} is refused", fetch(port, path, auth_a)[:2], 400, "invalid_input")

    epoch = str(uuid.uuid4())
    refused("no ledger refuses entries", post(entry()), 409, "ledger_not_initialized")
    refused("a dollar bill before setup", post(entry(billId=1, currency="USD")), 409, "ledger_not_initialized")
    refused("no ledger has no summary", fetch(port, "/api/summary", auth_a)[:2], 409, "ledger_not_initialized")

    out = admin(signed_db)
    epoch = fetch(port, "/api/ledger", auth_a)[1]["epoch"]
    check(out.returncode == 0 and out.stdout == f"ledger active: start 2020-01, monthly budget JPY 100000, epoch {epoch}\n"
          and uuid.UUID(epoch).version == 4,
          "admin reports the default currency and ledger details", (out.stdout, out.stderr))
    first = entry()
    refused("an abandon with a body is refused",
            write("POST", f"/api/expenses/by-request/{first['requestId']}/abandon", {}), 400, "invalid_input")
    status, body = post(first)
    check(status == 201 and body["createdBy"] == "member.a@example.test" and body["createdByName"] == "A"
          and body["amount"] == 1280 and body["merchant"] == "Summit" and body["modified"] is False
          and body["eventId"] is None and body["deletedAt"] is None, "POST /api/expenses records an entry", (status, body))
    status, replay = post(first, X_Nest_Member="Member.A@example.test")
    check(status == 200 and replay == body, "the same request again is a replay", (status, replay))

    # A left a page open and B signed in: B's assertion, A's page.
    stale = entry()
    refused("a page of another member is refused", post(stale, auth_b), 409, "member_mismatch")
    refused("the member is checked before parsing the body", post("{", auth_b), 409, "member_mismatch")
    refused("a missing member header is refused", post(stale, X_Nest_Member=None), 400, "invalid_input")
    refused("a foreign origin is refused", post(stale, Origin="https://evil.example.test"), 403, "origin_mismatch")
    refused("a null origin is refused", post(stale, Origin="null"), 403, "origin_mismatch")
    refused("an empty origin is refused", post(stale, Origin=""), 403, "origin_mismatch")
    refused("a form content type is refused", post(stale, Content_Type="text/plain"), 400, "invalid_input")
    refused("a missing epoch is refused", post(stale, X_Nest_Epoch=None), 400, "invalid_input")
    refused("another epoch is refused", post(stale, X_Nest_Epoch=str(uuid.uuid4())), 409, "ledger_restored")
    refused("another epoch is refused for a replay", post(first, X_Nest_Epoch=str(uuid.uuid4())), 409,
            "ledger_restored")
    body = refused("a reused requestId is a conflict", post(first | {"amount": 1}), 409, "request_id_conflict")
    check(body["expense"] == replay, "a conflict carries the stored entry", body)

    # Settling a request whose answer was lost.
    def abandon(request_id: str, auth: dict[str, str] = auth_a, member: str = "member.a@example.test",
                **headers: str | None) -> Reply:
        return write("POST", f"/api/expenses/by-request/{request_id}/abandon", auth=auth, member=member, **headers)

    as_b = {"auth": auth_b, "member": "member.b@example.test"}
    lost = entry()
    check(abandon(first["requestId"]) == (200, {"status": "stored", "expense": replay}),
          "abandoning a stored request reports the entry")
    for _ in range(2):
        check(abandon(lost["requestId"]) == (200, {"status": "abandoned"}), "a request is abandoned")
    refused("a late original is refused", post(lost), 409, "request_abandoned")
    body = refused("another member's request is a conflict", abandon(first["requestId"], **as_b),
                   409, "request_id_conflict")
    check(body["expense"] == replay, "and carries the entry", body)
    body = refused("another member's abandoned request is a conflict", abandon(lost["requestId"], **as_b),
                   409, "request_id_conflict")
    check("expense" in body and body["expense"] is None, "and carries no entry", body)
    refused("a page of another member abandons nothing", abandon(first["requestId"], auth_b), 409, "member_mismatch")
    body = refused("nor does one of another epoch", abandon(first["requestId"], X_Nest_Epoch=str(uuid.uuid4())), 409,
                   "ledger_restored")
    check(body.get("epoch") == epoch, "a refused abandon identifies the ledger that refused it", body)
    refused("nor one without an epoch", abandon(first["requestId"], X_Nest_Epoch=None), 400, "invalid_input")
    refused("a malformed requestId is refused", abandon("not-a-uuid"), 400, "invalid_input")
    refused("abandoning from a foreign origin is refused",
            abandon(str(uuid.uuid4()), Origin="https://evil.example.test"), 403, "origin_mismatch")
    for name, bad in {"impossible date": entry(spentOn="2027-02-30"), "future date": entry(spentOn="9999-01-01"),
                      "date before the start": entry(spentOn="2019-12-31"), "unknown category": entry(categoryId=99),
                      "malformed": "{", "empty": "", "invalid UTF-8": json.dumps(entry(note="?")).encode().replace(b"?", b"\xff"),
                      "NUL suffix": json.dumps(entry()).encode() + b"\0{}",
                      "oversized": "[" * 1_000_000}.items():
        refused(f"bad entry is 400: {name}", post(bad), 400, "invalid_input")

    status, body = post(entry(amount=-280, categoryId=5, merchant=None), auth_b, X_Nest_Member="member.b@example.test",
                        Origin=None)
    check(status == 201 and body["createdByName"] == "B", "the other member records a refund", (status, body))

    status, body = post(entry(amount=-280, categoryId=5, merchant=None) | {"requestId": body["requestId"]}, auth_b,
                        X_Nest_Member="member.b@example.test", Content_Type="Application/JSON ; charset=utf-8")
    check(status == 200, "the JSON media type is matched without case or parameters", (status, body))

    # Eight copies of one request at once store one entry.
    contended = json.dumps(entry(amount=1000))
    with ThreadPoolExecutor(8) as pool:
        outcomes = Counter(status for status, _ in pool.map(lambda _: post(contended), range(8)))
    check(outcomes == Counter({200: 7, 201: 1}), "concurrent copies of a request store one entry", dict(outcomes))

    status, body, headers = fetch(port, "/api/expenses", auth_b)
    check(status == 200 and body.get("epoch") == epoch and body["month"] == today[:7]
          and [e["amount"] for e in body["expenses"]] == [1000, -280, 1280]
          and headers.get("cache-control") == "no-store", "both members see every entry", (status, body))
    status, body, _ = fetch(port, "/api/summary", auth_a)
    months = (int(today[:4]) - 2020) * 12 + int(today[5:7])
    check(status == 200 and body.get("epoch") == epoch and body["status"] == "active"
          and body["base"] == 100000 and body["spent"] == 2000
          and body["remaining"] == months * 100000 - 2000, "the summary adds up", body)
    status, past, _ = fetch(port, "/api/summary?month=2020-01", auth_a)
    check(status == 200 and past["remaining"] == 100000, "and that of a past month", past)
    for query in ("month=2019-12", "month=9999-01", "month=2020-13", "month="):
        for path in ("/api/summary", "/api/expenses"):
            invalid_query(f"{path}?{query}")
    status, body, _ = fetch(port, "/api/trend", auth_a)
    check(status == 200 and body.get("epoch") == epoch and body["status"] == "active" and len(body["months"]) == 12
          and body["months"][-1] == {"month": today[:7], "base": 100000, "spent": 2000}
          and all(month["spent"] == 0 for month in body["months"][:-1]), "the trend ends with this month", body)
    status, body, _ = fetch(port, "/api/search?q=%E8%B6%85%E5%B8%82%20sum", auth_a)
    check(status == 200 and body.get("epoch") == epoch
          and (body["count"], body["amount"]) == (len(body["expenses"]), sum(e["amount"] for e in body["expenses"]))
          and {(e["merchant"], e["categoryId"]) for e in body["expenses"]} == {("Summit", 1)},
          "a search finds words of the category and the merchant", (status, body))
    status, body, _ = fetch(port, "/api/audit?includeRecording=true", auth_a)
    newest, oldest = body["entries"][0], body["entries"][-1]
    check(status == 200 and body.get("epoch") == epoch and body["hasOlder"] is False and oldest["command"] == "ledger.setup"
          and oldest["before"] is None and oldest["after"]["epoch"] == epoch and oldest["after"]["baseCurrency"] == "JPY",
          "the audit log begins with the setup", (status, oldest))
    status, older, _ = fetch(port, f"/api/audit?includeRecording=true&before={newest['id']}", auth_a)
    check(older.get("epoch") == epoch and older["entries"] == body["entries"][1:],
          "and is read on from an entry in the same ledger", (status, newest))
    status, body, _ = fetch(port, "/api/audit", auth_a)
    check(not {"expense.create", "expense.abandon"} & {row["command"] for row in body["entries"]},
          "without what was only recorded unless asked for", (status, body))
    for query in ("before=x", "before=", "includeRecording=1"):
        invalid_query(f"/api/audit?{query}")
    status, body, _ = fetch(port, "/api/search?q=+", auth_a)
    check(status == 200 and body == {"epoch": epoch, "count": 0, "amount": 0, "expenses": []},
          "even an empty search belongs to this ledger", (status, body))
    for query in ("", "?q=", "?q=%20", "?q=%", "?q=%4", "?q=%4x", "?q=a%00", "?q=a%0Ab", "?q=a&q=b",
                  "?q=%FF", "?q=%E4%BD", "?q=%C0%AF", "?q=%ED%A0%80", "?q=" + "a" * 257):
        invalid_query(f"/api/search{query}")
    status, body, _ = fetch(port, "/api/categories", auth_a)
    check(status == 200 and body.get("epoch") == epoch and len(body["categories"]) == 19
          and len(body["byUse"]) == 19 and body["categories"][0]["name"] == "超市日用",
          "/api/categories lists the defaults", status)
    status, body, _ = fetch(port, "/api/merchants", auth_a)
    check(status == 200 and body == {"epoch": epoch, "merchants": [{"name": "Summit", "categoryId": 1}]},
          "/api/merchants lists the recorded merchant", (status, body))
    with contextlib.closing(sqlite3.connect(signed_db)) as conn:
        audits = conn.execute("SELECT count(*) FROM audit_log WHERE command = 'expense.create'").fetchone()[0]
        rows = conn.execute("SELECT count(*) FROM expense").fetchone()[0]
    check(audits == 3 and rows == 3, "three entries, three audit records", (audits, rows))

    # Changing an entry. The page of either member may do it.
    def alter(method: str, path: str, body: object = None, auth: dict[str, str] = auth_b,
              member: str = "member.b@example.test", resource: str = "expenses",
              **headers: str) -> Reply:
        return write(method, f"/api/{resource}/{path}".rstrip("/"), body, auth=auth, member=member, **headers)

    def check_write_headers(send, method: str, path: str, body: object) -> None:
        name = f"{method} {send.__name__} {path}"
        refused(f"{name}: another epoch", send(method, path, body, X_Nest_Epoch=str(uuid.uuid4())),
                409, "ledger_restored")
        refused(f"{name}: another member's page", send(method, path, body, member="member.a@example.test"),
                409, "member_mismatch")
        refused(f"{name}: a foreign origin", send(method, path, body, Origin="https://evil.example.test"),
                403, "origin_mismatch")

    entry_id = replay["id"]
    content = {"version": 1, "amount": 990, "categoryId": 2, "merchant": "Kiosk", "note": "", "spentOn": today}
    status, changed = alter("PUT", str(entry_id), content)
    check(status == 200 and changed["amount"] == 990 and changed["version"] == 2 and changed["modified"] is True
          and changed["createdBy"] == "member.a@example.test", "PUT replaces an entry", (status, changed))
    body = refused("the old version is a conflict", alter("PUT", str(entry_id), content), 409, "version_conflict")
    check(body["expense"] == changed, "and carries the current entry", body)
    before = fetch(port, "/api/summary", auth_a)[1]["spent"]
    status, body = alter("DELETE", f"{entry_id}?version=2")
    check(status == 200 and body["deletedAt"] is not None and body["version"] == 3
          and fetch(port, "/api/summary", auth_a)[1]["spent"] == before - 990, "DELETE takes it off the balance", body)
    listed = [entry["id"] for entry in fetch(port, "/api/expenses", auth_a)[1]["expenses"]]
    everything = [entry["id"] for entry in fetch(port, "/api/expenses?includeDeleted=true", auth_a)[1]["expenses"]]
    check(entry_id not in listed and entry_id in everything, "a deleted entry is listed only on request")
    status, body = alter("POST", f"{entry_id}/restore", {"version": 3})
    check(status == 200 and body["deletedAt"] is None and fetch(port, "/api/summary", auth_a)[1]["spent"] == before,
          "restoring puts it back", (status, body))
    for method, path, body in (("PUT", str(entry_id), content | {"version": 4}),
                               ("DELETE", f"{entry_id}?version=4", None),
                               ("POST", f"{entry_id}/restore", {"version": 4})):
        check_write_headers(alter, method, path, body)
    for method, path, body in (("PUT", "99999", content), ("DELETE", "99999?version=1", None),
                               ("POST", "99999/restore", {"version": 1})):
        refused(f"{method} {path} is not found", alter(method, path, body), 404, "not_found")
    for path in (str(entry_id), f"{entry_id}?version=", f"{entry_id}?version=4x", f"{entry_id}?version=99999999999999999999",
                 f"{entry_id}?version=4&version=3", f"{entry_id}?version=4=5", f"{entry_id}?version=%34",
                 f"{entry_id}?version=4&v%65rsion=3"):
        refused(f"DELETE {path} is 400", alter("DELETE", path), 400, "invalid_input")
    refused("a DELETE with a body is 400", alter("DELETE", f"{entry_id}?version=4", {"version": 3}), 400,
            "invalid_input")
    for query in ("includeDeleted=yes", "includeDeleted=true&includeDeleted=false", "includeDeleted=true=false",
                  "month=2026-10&month=2026-11", "%6Donth=2026-10"):
        invalid_query(f"/api/expenses?{query}")
    for number in ("-1", "99999999999999999999999"):
        for method, path, body in (("PUT", number, content), ("DELETE", f"{number}?version=1", None),
                                   ("POST", f"{number}/restore", {"version": 1})):
            status, _ = alter(method, path, body)
            check(status in (400, 404), f"{method} {path} names nothing", status)
    check([e["version"] for e in fetch(port, "/api/expenses", auth_a)[1]["expenses"] if e["id"] == entry_id] == [4],
          "and none of these changed the entry")

    # Month notes and events are shared, including the entries assigned to them.
    def memory(method: str, path: str, body: object = None, **headers: str) -> Reply:
        return alter(method, "", body, resource=path, **headers)

    def memory_conflict(method: str, path: str, draft: dict | None, current: dict | None) -> None:
        conflict = refused(f"stale {method} {path}", memory(method, path, draft), 409, "version_conflict")
        check(set(conflict) == {"error", "epoch", "current"} and conflict["epoch"] == epoch and conflict["current"] == current,
              "a conflict returns just this record in its ledger", conflict)

    this_month = today[:7]
    event_id = str(uuid.uuid4())
    month_path, event_path = f"memories/{this_month}", f"events/{event_id}"
    note = {"text": "Our trip\n海边", "version": 0}
    trip = {"title": "Seaside", "startsOn": today, "endsOn": today, "note": "By train", "version": 0}
    for path, draft in ((month_path, note), (event_path, trip)):
        check_write_headers(memory, "PUT", path, draft)
    for path, bad in (
        ("memories/2020-13", note), ("events/trip", trip),
        *((month_path, note | fields) for fields in ({"text": 1}, {"text": "x" * 501}, {"version": "0"})),
        *((event_path, trip | fields) for fields in
          ({"title": "x" * 65}, {"note": None}, {"startsOn": "2020-02-30"}, {"endsOn": "2020-01-01"},
           {"version": False}, {"id": event_id})),
    ):
        refused(f"PUT {path} with {bad}", memory("PUT", path, bad), 400, "invalid_input")
    invalid_query("/api/events/trip/expenses")
    stored_note = note | {"month": this_month, "version": 1}
    stored_trip = trip | {"id": event_id, "version": 1}
    memory_conflict("PUT", month_path, note | {"version": 1}, None)
    check(memory("PUT", month_path, note) == (200, stored_note), "PUT saves a multiline month note")
    check(memory("PUT", event_path, trip) == (200, stored_trip), "PUT saves an event")
    status, memories, _ = fetch(port, "/api/memories", auth_a)
    check(status == 200 and memories == {"epoch": epoch, "notes": [stored_note], "events": [stored_trip],
                                         "months": [{"month": this_month, "count": 3, "amount": 1710}],
                                         "totals": [], "anniversary": None}, "the other member sees both", memories)
    memory_conflict("PUT", month_path, note | {"text": "new"}, stored_note)
    memory_conflict("PUT", event_path, trip | {"title": "new"}, stored_trip)
    memory_conflict("DELETE", f"{event_path}?version=2", None, stored_trip)
    deletion = f"{event_path}?version=1"
    check_write_headers(memory, "DELETE", deletion, None)
    for query in ("", "?version=0", "?version=-1", f"?version={2**53 - 1}"):
        refused(f"DELETE of an event with '{query}'", memory("DELETE", event_path + query), 400, "invalid_input")
    status, linked = post(entry(eventId=event_id))
    check(status == 201 and linked["eventId"] == event_id, "POST links an entry", linked)
    refused("a linked event cannot be deleted", memory("DELETE", deletion), 400, "invalid_input")
    status, unlinked = alter("PUT", str(linked["id"]), content)
    check(status == 200 and unlinked["eventId"] is None, "PUT without an event unlinks the entry", unlinked)
    check(memory("DELETE", deletion)[0] == 200 and not fetch(port, "/api/memories", auth_a)[1]["events"],
          "DELETE removes the unlinked event")
    memory_conflict("DELETE", deletion, None, None)
    memory_conflict("PUT", event_path, trip, None)

    event_id = str(uuid.uuid4())
    anniversary = "2020" + today[4:]  # A leap year also covers February 29.
    check(memory("PUT", f"events/{event_id}", trip | {"startsOn": anniversary})[0] == 200, "another event is saved")
    status, linked = alter("PUT", str(entry_id), content | {"version": 4, "eventId": event_id})
    check(status == 200 and linked["eventId"] == event_id, "PUT links an entry", linked)
    status, earlier = post(entry(spentOn=anniversary, categoryId=1, amount=20))
    check(status == 201, "an earlier entry for the same day of the year", earlier)
    selected = {"id": unlinked["id"], "version": 2}
    batch = {"eventId": event_id, "expenses": [selected, {"id": earlier["id"], "version": 1}]}
    check_write_headers(memory, "POST", "event-assignments", batch)
    for bad in ([], [selected | {"version": "2"}], [selected | {"id": True}], [selected | {"amount": 1}]):
        refused(f"invalid selection {bad}", memory("POST", "event-assignments", batch | {"expenses": bad}),
                400, "invalid_input")
    refused("a batch cannot overwrite a link", memory("POST", "event-assignments", batch | {
        "expenses": [selected, {"id": entry_id, "version": 5}]}), 409, "version_conflict")
    check(memory("POST", "event-assignments", batch) == (200, {"count": 2}), "the first entry was still unassigned")
    assigned = unlinked | {"eventId": event_id, "version": 3}
    older = earlier | {"eventId": event_id, "version": 2, "modified": True}
    status, body, _ = fetch(port, f"/api/events/{event_id}/expenses", auth_a)
    check(status == 200 and body == {"epoch": epoch, "expenses": [assigned, linked, older]},
          "an event lists entries across months", body)
    status, body, _ = fetch(port, "/api/memories", auth_a)
    check(status == 200 and body["totals"] == [{"eventId": event_id, "count": 3, "amount": 2000}]
          and body["months"] == [{"month": anniversary[:7], "count": 1, "amount": 20},
                                 {"month": this_month, "count": 4, "amount": 2700}]
          and body["anniversary"] == {"spentOn": anniversary, "merchant": "Summit", "note": "",
                                      "eventId": event_id, "amount": 20}, "event and month totals and anniversary", body)
    history = fetch(port, "/api/audit", auth_a)[1]["entries"]
    check(history[0]["command"] == "event.assign" and history[0]["actorName"] == "B"
          and history[0]["after"] == batch | {"expenses": [selected | {"version": 3}, {"id": earlier["id"], "version": 2}]}
          and {"event.put", "event.delete", "memory.put"} <= {row["command"] for row in history},
          "history includes the memories and the new versions of assigned entries", history[0])

    # The budget. The ledger began in 2020-01 with 100000 a month.
    def budget(method: str, path: str, body: object = None, **headers: str) -> Reply:
        return alter(method, path.removeprefix("/"), body, resource="budget-changes", **headers)

    status, body, _ = fetch(port, "/api/budget-changes", auth_a)
    check(status == 200 and body["revision"] == 1 and [(change["effectiveMonth"], change["amount"], change["setBy"])
                                                       for change in body["changes"]] ==
          [("2020-01", 100000, "t@example.test")], "GET /api/budget-changes lists the first budget", (status, body))
    old_epoch = str(uuid.uuid4())
    body = refused("a previous ledger's dialog cannot read the new budget",
                   fetch(port, "/api/budget-changes", auth_a | {"X-Nest-Epoch": old_epoch})[:2], 409, "ledger_restored")
    check(body.get("epoch") == epoch, "and is told which ledger answered", body)
    refused("a malformed budget epoch is not a restore",
            fetch(port, "/api/budget-changes", auth_a | {"X-Nest-Epoch": "bad"})[:2], 400, "invalid_input")
    edit = {"expectedRevision": 1, "op": "put", "month": this_month, "amount": 130000}
    remaining = fetch(port, "/api/summary", auth_a)[1]["remaining"]
    status, preview = budget("POST", "/preview", edit)
    check((status, preview) == (200, {"asOfMonth": this_month, "affectedFrom": this_month, "affectedUntil": None,
                                      "deltaBase": 30000, "deltaRemainingAsOf": 30000}), "a preview tells the effect",
          (status, preview))
    form = {"expectedRevision": 1, "expectedAsOfMonth": this_month, "amount": 130000}
    refused("a preview of another month is stale", budget("PUT", f"/{this_month}", form | {
        "expectedAsOfMonth": "2020-01"}), 409, "preview_stale")
    status, body = budget("PUT", f"/{this_month}", form)
    check(status == 200 and body["revision"] == 2 and body["changes"][1]["amount"] == 130000
          and body["changes"][1]["setByName"] == "B"
          and fetch(port, "/api/summary", auth_a)[1]["remaining"] - remaining == 30000,
          "PUT does what the preview told", (status, body))
    for method, path, old in (("PUT", f"/{this_month}", form), ("POST", "/preview", edit),
                              ("DELETE", f"/{this_month}?expectedRevision=1&expectedAsOfMonth={this_month}", None)):
        conflict = refused(f"{method} {path} at the old revision is a conflict", budget(method, path, old),
                           409, "budget_revision_conflict")
        check({name: conflict.get(name) for name in body} == body, "and carries the budget as it is", conflict)
        check_write_headers(budget, method, path, old)
    form, edit = form | {"expectedRevision": 2}, edit | {"expectedRevision": 2}
    query = f"expectedAsOfMonth={this_month}"
    for method, path, bad in (
        ("PUT", "/2020-13", form), ("PUT", "/2020-1", form), ("PUT", "/2019-12", form),
        *(("PUT", f"/{this_month}", form | fields) for fields in
          ({"amount": "1"}, {"amount": -1}, {"amount": 100000001}, {"amount": 1.5}, {"expectedRevision": None},
           {"expectedAsOfMonth": "2027"}, {"month": this_month})),
        *(("POST", "/preview", edit | fields) for fields in
          ({"op": "delete"}, {"op": "move"}, {"month": 1}, {"amount": None}, {"expectedAsOfMonth": this_month})),
        ("DELETE", f"/{this_month}", None), ("DELETE", f"/{this_month}?expectedRevision=2", None),
        ("DELETE", f"/{this_month}?expectedRevision=2x&{query}", None),
        ("DELETE", f"/{this_month}?expectedRevision=2&expectedAsOfMonth=now", None),
        ("DELETE", f"/2020-01?expectedRevision=2&{query}", None),
    ):
        refused(f"{method} {path} {bad} is 400", budget(method, path, bad), 400, "invalid_input")
    refused("deleting a change that is not there", budget("DELETE", f"/2020-05?expectedRevision=2&{query}"), 404,
            "not_found")
    status, preview = budget("POST", "/preview", {"expectedRevision": 2, "op": "delete", "month": this_month})
    check(status == 200 and preview["deltaRemainingAsOf"] == -30000, "a deletion can be previewed", (status, preview))
    status, body = budget("DELETE", f"/{this_month}?expectedRevision=2&{query}")
    check(status == 200 and body["revision"] == 3 and len(body["changes"]) == 1
          and fetch(port, "/api/summary", auth_a)[1]["remaining"] == remaining, "DELETE takes the change back",
          (status, body))
    with contextlib.closing(sqlite3.connect(signed_db)) as conn:
        audits = conn.execute("SELECT count(*) FROM audit_log WHERE command LIKE 'budget.%'").fetchone()[0]
    check(audits == 2, "two edits of the budget, two audit records", audits)

    # Categories.
    def category(method: str, path: str, body: object, **headers: str) -> Reply:
        return alter(method, path, body, resource="categories", **headers)

    addition = {"requestId": str(uuid.uuid4()), "name": " 宠物\u3000", "icon": "🐈"}
    status, body = category("POST", "", addition)
    added = {"id": 20, "requestId": addition["requestId"], "name": "宠物", "icon": "🐈", "version": 1}
    check(status == 201 and body["categories"][-1] == added, "POST /api/categories adds one", (status, body))
    check(category("POST", "", addition) == (status, body), "and the same request no second one")
    listed = fetch(port, "/api/categories", auth_a)[1]
    check(listed["categories"] == body["categories"], "and it is listed")
    duplicate = {"requestId": str(uuid.uuid4()), "name": "宠物", "icon": "x"}
    conflict = refused("a name that is taken", category("POST", "", duplicate), 409, "category_name_taken")
    check(conflict["categories"] == listed["categories"], "carries every category")
    content = {"version": 1, "name": "猫", "icon": "🐈"}
    status, body = category("PUT", "20", content)
    check(status == 200 and body["categories"][-1] == added | {"name": "猫", "version": 2}, "PUT replaces a category",
          (status, body))
    conflict = refused("a request whose category was renamed", category("POST", "", addition),
                       409, "request_id_conflict")
    check(conflict["categories"] == body["categories"], "carries every category")
    conflict = refused("the old version of a category", category("PUT", "20", content), 409, "version_conflict")
    check(conflict["categories"] == body["categories"], "carries every category")
    refused("a category that does not exist", category("PUT", "99", content), 404, "not_found")
    for bad in ({"name": ""}, {"name": " "}, {"name": "x" * 33}, {"name": "a\nb"}, {"name": None}, {"icon": ""},
                {"icon": "x" * 17}, {"icon": 1}, {"id": 1}, {"requestId": "1"}, {"requestId": None}):
        refused(f"POST a category with {bad}", category("POST", "", addition | {"name": "x"} | bad), 400,
                "invalid_input")
    for bad in ({"version": "2"}, {"name": ""}, {"sortOrder": 1}):
        refused(f"PUT a category with {bad}", category("PUT", "20", content | {"version": 2} | bad), 400,
                "invalid_input")
    for method, path, body in (("POST", "", addition | {"name": "y"}), ("PUT", "20", content | {"version": 2})):
        check_write_headers(category, method, path, body)
    check(fetch(port, "/api/categories", auth_a)[1]["categories"][-1]["version"] == 2, "and nothing was changed")

    # Adjustments.
    def adjustment(method: str, path: str, body: object = None, **headers: str) -> Reply:
        return alter(method, path, body, resource="adjustments", **headers)

    summary = fetch(port, "/api/summary", auth_a)[1]
    draft = {"requestId": str(uuid.uuid4()), "amount": 50000, "reason": "年终奖", "madeOn": today}
    status, added = adjustment("POST", "", draft)
    check(status == 200 and added["amount"] == 50000 and added["createdByName"] == "B" and added["version"] == 1,
          "POST /api/adjustments puts money in", (status, added))
    check(adjustment("POST", "", draft) == (200, added), "the same request again is a replay")
    after = fetch(port, "/api/summary", auth_a)[1]
    check(after["adjusted"] == 50000 and after["remaining"] - summary["remaining"] == 50000
          and after["spent"] == summary["spent"] and after["base"] == summary["base"],
          "and it raises the balance only", after)
    body = refused("a reused requestId of an adjustment", adjustment("POST", "", draft | {"amount": 1}),
                   409, "request_id_conflict")
    check(body["adjustment"] == added, "carries what was stored", body)
    body = refused("the other member's adjustment request, sent again as it was",
                   adjustment("POST", "", draft, auth=auth_a, member="member.a@example.test"), 409, "request_id_conflict")
    check(body["adjustment"] == added and fetch(port, "/api/summary", auth_a)[1] == after,
          "carries what was stored, and writes nothing", body)
    content = {"version": 1, "amount": -3000, "reason": "存起来", "madeOn": today}
    status, changed = adjustment("PUT", str(added["id"]), content)
    check(status == 200 and changed["amount"] == -3000 and changed["version"] == 2, "PUT replaces it", changed)
    body = refused("the old version of an adjustment", adjustment("PUT", str(added["id"]), content),
                   409, "version_conflict")
    check(body["adjustment"] == changed, "carries what is stored", body)
    check(fetch(port, "/api/adjustments", auth_a)[1] == {"epoch": epoch, "month": this_month, "adjustments": [changed]},
          "GET /api/adjustments lists the month")
    for bad in ({"amount": 0}, {"amount": "1"}, {"amount": 100000001}, {"amount": -100000001}, {"reason": " "},
                {"reason": "x" * 65}, {"reason": None}, {"madeOn": "2027-02-30"}, {"madeOn": "2019-12-31"},
                {"madeOn": "2999-01-01"}, {"requestId": "1"}, {"version": 1}):
        refused(f"POST an adjustment with {bad}",
                adjustment("POST", "", draft | {"requestId": str(uuid.uuid4())} | bad), 400, "invalid_input")
    for bad in ({"version": None}, {"amount": 0}, {"reason": ""}, {"requestId": draft["requestId"]}):
        refused(f"PUT an adjustment with {bad}", adjustment("PUT", str(added["id"]), content | {"version": 2} | bad),
                400, "invalid_input")
    deletion = f"{added['id']}?version=2"
    for method, path, body in (("POST", "", draft), ("PUT", str(added["id"]), content), ("DELETE", deletion, None)):
        check_write_headers(adjustment, method, path, body)
    refused("DELETE an adjustment without a version", adjustment("DELETE", str(added["id"])), 400, "invalid_input")
    refused("an adjustment that does not exist", adjustment("DELETE", "99?version=1"), 404, "not_found")
    status, body = adjustment("DELETE", deletion)
    check(status == 200 and body["deletedAt"] is not None
          and fetch(port, "/api/summary", auth_a)[1]["remaining"] == summary["remaining"],
          "DELETE takes it off the balance", body)
    history = fetch(port, "/api/audit", auth_a)[1]["entries"][:3]
    check([(item["command"], item.get("entityId")) for item in history]
          == [(f"adjustment.{verb}", str(added["id"])) for verb in ("delete", "update", "create")]
          and len({item["id"] for item in history}) == 3,
          "three distinct audit records identify the same adjustment", history)

    # Entries in yuan. A day before today has no rate of its own to fall back on.
    yesterday = (tokyo.date() - timedelta(days=1)).isoformat()
    yuan = entry(amount=8650, currency="CNY")
    rate.write_text("24.091")
    status, body, _ = fetch(port, f"/api/exchange-rate?date={today}&currency=CNY", auth_a)
    check((status, body) == (200, {"baseCurrency": "JPY", "rateMicro": 24091000, "rateDate": today}),
          "the rate of today", (status, body))
    before = fetch(port, "/api/summary", auth_a)[1]["spent"]
    status, body = post(yuan)
    converted = {"amount": 2084, "currency": "CNY", "originalAmount": 8650, "rateMicro": 24091000, "rateDate": today}
    check(status == 201 and converted.items() <= body.items()
          and fetch(port, "/api/summary", auth_a)[1]["spent"] == before + 2084, "an entry in yuan counts in yen",
          (status, body))
    # Start with an empty rate cache: a cache hit would hide an unnecessary lookup.
    check(stop(proc) == 0, "stop before replay")
    calls = tmp / "rate.calls"
    check(calls.read_text().splitlines() == [f"CNY JPY {today}"], "one yuan to yen fetch for today")
    calls.unlink()
    rate.unlink()
    proc = start_server(signed_db, port, health, jwks=keys / "jwks.json", rate=rate,
                        time_zone="UTC" if tokyo.hour == 23 else None)
    wait_ready(proc, health, "restart for replay")
    check(post(yuan) == (200, body), "and is a replay when it is sent again")
    content = {"version": 1, "currency": "CNY", "amount": 8650, "categoryId": 2, "note": "n", "spentOn": today}
    yuan_id = body["id"]
    status, body = alter("PUT", str(yuan_id), content)
    check(status == 200 and converted.items() <= body.items(), "PUT keeps the rate", (status, body))
    refused("abandoned yuan request", post(lost | {"currency": "CNY"}), 409, "request_abandoned")
    check(not calls.exists(), "no fetch for a replay, unchanged conversion or abandoned request")
    past = entry(amount=-100, currency="CNY", spentOn=yesterday)
    for date in ("1999-01-01", "9999-01-01"):
        refused(f"a yuan payment outside the ledger: {date}", post(past | {"spentOn": date}), 400, "invalid_input")
        refused(f"a yuan edit outside the ledger: {date}",
                alter("PUT", str(yuan_id), content | {"version": 2, "spentOn": date}), 400, "invalid_input")
    refused("request ID conflict before date validation", post(yuan | {"spentOn": "1999-01-01"}),
            409, "request_id_conflict")
    refused("version conflict before date validation", alter("PUT", str(yuan_id), content | {"spentOn": "1999-01-01"}),
            409, "version_conflict")
    check(not calls.exists(), "out-of-range payments cannot start the rate provider's failure cooldown",
          calls.read_text() if calls.exists() else "")
    invalid_query("/api/exchange-rate?date=1999-01-01&currency=CNY")
    refused("a stale edit on a valid day is a conflict", alter("PUT", str(yuan_id), content | {"spentOn": yesterday}),
            409, "version_conflict")
    check(not calls.exists(), "a known version conflict cannot start a rate cooldown")
    refused("without a rate nothing is recorded", post(past), 503, "unavailable")
    check(calls.read_text().splitlines() == [f"CNY JPY {yesterday}"], "only the valid payment requested a quote")
    refused("nor told", fetch(port, f"/api/exchange-rate?date={yesterday}&currency=CNY", auth_a)[:2], 503, "unavailable")
    rate.write_text("20")
    status, body = post(past)
    check(status == 201 and body["amount"] == -20 and body["rateDate"] == yesterday, "until there is one", (status, body))
    status, changed = alter("PUT", str(yuan_id), content | {"version": 2, "spentOn": yesterday})
    check(status == 200 and (changed["amount"], changed["rateDate"]) == (1730, yesterday),
          "PUT converts at the rate of the new date", (status, changed))
    for query in ("", "date=&", "date=2027-02-30&", "date=9999-01-01&", f"date={today}&date={today}&"):
        invalid_query(f"/api/exchange-rate?{query}currency=CNY")

    # Monthly bills.
    swimming = {"categoryId": 6, "merchant": "Swimming", "amount": 11000, "skippedMonth": None}
    status, body = alter("PUT", "", swimming, resource="bills")
    check(status == 200 and body == {"month": today[:7], "bills": [swimming | {"id": 1, "isRecorded": False}]},
          "a bill is added", (status, body))
    payment = entry(categoryId=6, merchant="Swimming", amount=11000, billId=1)
    dollar_bill = payment | {"currency": "USD"}
    refused("a dollar bill from before the switch to yen", post(dollar_bill, X_Nest_Epoch=old_epoch),
            409, "ledger_restored")
    for change in ({"billId": 0}, {"merchant": " "}, {"amount": -1}, {"currency": "XXX"}):
        refused(f"invalid bill even before the switch: {change}", post(dollar_bill | change, X_Nest_Epoch=old_epoch),
                400, "invalid_input")
    refused("a foreign bill payment", post(dollar_bill), 400, "invalid_input")
    refused("a stale amount", post(payment | {"amount": 9000}), 409, "bill_not_due")
    refused("a missing bill", post(payment | {"billId": 2}), 409, "bill_not_due")
    refused("invalid bill ID", post(payment | {"billId": 0}), 400, "invalid_input")
    status, paid = post(payment)
    check(status == 201 and post(payment) == (200, paid), "payment replays even though no longer due", paid)
    refused("another payment", post(payment | {"requestId": str(uuid.uuid4())}), 409, "bill_not_due")
    refused("removing the condition changes the request", post({k: v for k, v in payment.items() if k != "billId"}),
            409, "request_id_conflict")
    check(post(entry(categoryId=6, merchant="swimming", amount=9000))[0] == 201, "manual entries are independent")
    check(alter("DELETE", f"{paid['id']}?version=1")[0] == 200, "only the manual payment remains")
    refused("manual payment settles the reminder", post(payment | {"requestId": str(uuid.uuid4())}), 409, "bill_not_due")
    status, body, _ = fetch(port, "/api/bills", auth_a)
    check(status == 200 and body.get("epoch") == epoch and body["bills"] == [swimming | {"id": 1, "isRecorded": True}],
          "and is recorded by an entry of its merchant", (status, body))
    refused("a bill of no category", alter("PUT", "", swimming | {"categoryId": 99}, resource="bills"), 400,
            "invalid_input")
    refused("a bill of another epoch", alter("DELETE", "1", resource="bills", X_Nest_Epoch=str(uuid.uuid4())), 409,
            "ledger_restored")
    with contextlib.closing(sqlite3.connect(signed_db)) as conn:
        audits = conn.execute("SELECT count(*) FROM audit_log").fetchone()
        refused("a bill DELETE with a body is refused", alter("DELETE", "1", {}, resource="bills"), 400, "invalid_input")
        check(conn.execute("SELECT id FROM bill").fetchall() == [(1,)]
              and conn.execute("SELECT count(*) FROM audit_log").fetchone() == audits,
              "the refused deletion leaves the bill and audit log unchanged")
    check(alter("DELETE", "1", resource="bills") == (200, {"month": today[:7], "bills": []}), "a bill is deleted")

    check(stop(proc) == 0, "and exits 0")

    # Hold the original after a failed lookup. No earlier euro entry can supply a fallback (§7.6).
    hold = tmp / "hold"
    late_rate = tmp / "late-rate"
    port, health = free_ports()
    proc = start_server(signed_db, port, health, jwks=keys / "jwks.json", hold=hold, rate=late_rate)
    wait_ready(proc, health, "test server with a held creation starts")
    late = entry(amount=100, currency="EUR")
    abandoned = entry(amount=778)
    refused("a request of another member's page is not held",
            post(entry(amount=776), X_Nest_Member="member.b@example.test"), 409, "member_mismatch")

    @contextlib.contextmanager
    def held_post(draft: dict):
        with ThreadPoolExecutor(1) as pool:
            original = pool.submit(post, draft)
            try:
                yield original
            finally:
                hold.unlink(missing_ok=True)

    with held_post(late) as original:
        check(wait_held(hold), "the original is held")
        check((tmp / "late-rate.calls").read_text().splitlines() == [f"EUR JPY {today}"],
              "the original tried to fetch the missing rate")
        late_rate.write_text("160")
        status, retried = post(late)
        check(status == 201 and retried["amount"] == 160, "the retry gets a rate and is stored first", (status, retried))
    check(original.result() == (200, retried), "the failed lookup does not prevent replay", original.result())
    with contextlib.closing(sqlite3.connect(signed_db)) as conn:
        rows = conn.execute("SELECT id FROM expense WHERE request_id = ?", (late["requestId"],)).fetchall()
        audits = conn.execute("SELECT count(*) FROM audit_log WHERE command = 'expense.create' AND entity_id = ?",
                              (str(retried["id"]),)).fetchone()[0]
    check(rows == [(retried["id"],)] and audits == 1, "exactly one entry and one creation audit", (rows, audits))
    check(stop(proc) == 0, "holding test server exits 0")

    read_fd, write_fd = os.pipe2(os.O_NONBLOCK)
    log = children.enter_context(os.fdopen(read_fd, "rb", buffering=0))
    children.callback(os.close, write_fd)
    proc = start_server(signed_db, port, health, jwks=keys / "jwks.json", hold=hold, stderr=write_fd)
    wait_ready(proc, health, "it starts again")
    other = http.client.HTTPConnection("127.0.0.1", port, timeout=8)
    with held_post(abandoned) as original, contextlib.closing(other):
        check(wait_held(hold), "the second original is held")
        # Crow counts even idle keep-alive connections when choosing the next worker.
        other.request("GET", "/api/ledger", headers=auth_b)
        response = other.getresponse()
        check(response.status == 200 and json.loads(response.read())["epoch"] == epoch and not response.will_close,
              "the other member can read the ledger and keep the connection open during a held write")
        check(abandon(abandoned["requestId"]) == (200, {"status": "abandoned"}),
              "a request is abandoned while its original is held")
    refused("the late original is then refused", original.result(), 409, "request_abandoned")

    # A cold cache and no provider force the lookup through the damaged stored quote.
    with contextlib.closing(sqlite3.connect(signed_db)) as conn, conn:
        changed = conn.execute("UPDATE expense SET rate_date = '2024-02-30' WHERE id = ?", (yuan_id,)).rowcount
        check(changed == 1, "the invalid rate date matches the SQLite schema pattern")
    payment = {"amount": 100, "categoryId": 1, "currency": "CNY", "spentOn": "2024-03-01"}
    # A full nonblocking pipe makes logging fail for the POST, then recover for the PUT.
    log.read()
    with contextlib.suppress(BlockingIOError):
        while True:
            os.write(write_fd, bytes(4096))
    refused("a broken fallback rate is not a provider outage", post(entry(**payment)), 500, "storage")
    log.read()
    failure = refused("an edit reports the broken fallback rate",
                      alter("PUT", str(retried["id"]), payment | {"version": retried["version"]}), 500, "storage")
    diagnostic = log.read() or b""
    check(f"expense {yuan_id}:".encode() in diagnostic and failure.get("error", {}).get("message") == "internal error",
          "after stderr recovers only the log identifies the damaged entry", (diagnostic, failure))
    check(stop(proc) == 0, "and exits 0")

    # The page sets up a ledger, here one that starts later.
    port, health = free_ports()
    future_db = tmp / "future.sqlite"
    proc = start_server(future_db, port, health, jwks=keys / "jwks.json", rate=tmp / "future-rate")
    wait_ready(proc, health, "test server without a ledger starts")

    def set_up(body: object, auth: dict[str, str] = auth_a, *, origin: str | None = None) -> Reply:
        return write("POST", "/api/ledger", body, auth=auth, X_Nest_Epoch=None, Origin=origin)

    setup = {"startMonth": "9999-01", "initialBudget": 300000}
    refused("a page of another member sets nothing up", set_up(setup, auth_b), 409, "member_mismatch")
    refused("nor does another origin", set_up(setup, origin="https://evil.example.test"), 403, "origin_mismatch")
    for changes in ({"startMonth": "9999-13"}, {"initialBudget": -1}, {"initialBudget": "1"}, {"epoch": "x"},
                    {"baseCurrency": "XXX"}):
        refused(f"a setup with {changes} is refused", set_up(setup | changes), 400, "invalid_input")
    check(fetch(port, "/api/ledger", auth_a)[1] == {"status": "uninitialized", "timeZone": "Asia/Tokyo"},
          "and nothing is set up")
    # A midnight between setup and GET may change the day, not the snapshot ID.
    def check_ledger_day(reply: dict, zone: str, earliest: str) -> dict:
        latest = datetime.now(ZoneInfo(zone)).date().isoformat()
        check(reply.get("serverLedgerDay") in {earliest, latest}, "ledger date in " + zone, reply)
        return {key: value for key, value in reply.items() if key != "serverLedgerDay"}

    tokyo_day = datetime.now(ZoneInfo("Asia/Tokyo")).date().isoformat()
    status, body = set_up(setup)
    body = check_ledger_day(body, "Asia/Tokyo", tokyo_day)
    current = check_ledger_day(fetch(port, "/api/ledger", auth_a)[1], "Asia/Tokyo", tokyo_day)
    check(status == 201 and body == current and body["status"] == "not_started"
          and body["baseCurrency"] == "JPY" and body["timeZone"] == "Asia/Tokyo"
          and body["lastAuditId"] == "1"
          and body["startMonth"] == "9999-01" and uuid.UUID(body["epoch"]).version == 4,
          "the page sets up a ledger", (status, body))
    refused("a ledger is set up once", set_up(setup), 409, "ledger_initialized")
    status, body, _ = fetch(port, "/api/budget-changes", auth_a)
    check([(change["effectiveMonth"], change["amount"], change["setByName"]) for change in body["changes"]]
          == [("9999-01", 300000, "A")], "with its budget", body)
    epoch = fetch(port, "/api/ledger", auth_a)[1]["epoch"]
    status, body, _ = fetch(port, "/api/summary", auth_a)
    check(status == 200 and body == {"epoch": epoch, "status": "not_started", "startMonth": "9999-01"},
          "the summary of a ledger that has not started", (status, body))
    check(fetch(port, "/api/trend", auth_a)[1] == body, "and its trend", body)
    refused("a ledger that has not started has nothing to search", fetch(port, "/api/search?q=a", auth_a)[:2],
            409, "ledger_not_started")
    refused("a ledger that has not started refuses entries", post(entry()), 409, "ledger_not_started")
    refused("nor can it accept foreign payments", post(entry(currency="CNY")), 409, "ledger_not_started")
    refused("nor preview them", fetch(port, f"/api/exchange-rate?date={today}&currency=CNY", auth_a)[:2], 409,
            "ledger_not_started")
    check(not (tmp / "future-rate.calls").exists(), "no lookup before the ledger starts")
    check(stop(proc) == 0, "future test server exits 0")

    admin_db = tmp / "admin-usd.sqlite"
    check(admin(admin_db, "--currency", "XXX").returncode != 0, "admin rejects an unknown currency")
    out = admin(admin_db, "--currency", "USD", budget=100005)
    with contextlib.closing(sqlite3.connect(admin_db)) as conn:
        initial = conn.execute("SELECT base_currency, amount FROM ledger CROSS JOIN budget_change").fetchall()
        admin_epoch = conn.execute("SELECT epoch FROM ledger").fetchone()[0]
    check(out.returncode == 0 and out.stdout ==
          f"ledger active: start 2020-01, monthly budget USD 1000.05, epoch {admin_epoch}\n",
          "admin reports the selected currency and ledger details", (out.stdout, out.stderr))
    check(initial == [("USD", 100005)], "admin takes the budget in cents", initial)

    port, health = free_ports()
    dollar_db, quote = tmp / "dollar.sqlite", tmp / "dollar-rate"
    proc = start_server(dollar_db, port, health, jwks=keys / "jwks.json", rate=quote, time_zone="Etc/UTC")
    wait_ready(proc, health, "dollar test server starts")
    check(fetch(port, "/api/ledger", auth_a)[1] == {"status": "uninitialized", "timeZone": "Etc/UTC"},
          "even before setup the page knows the server's time zone")
    day = datetime.now(ZoneInfo("UTC")).date().isoformat()
    query = f"/api/exchange-rate?date={day}&currency="
    calls = tmp / "dollar-rate.calls"
    refused("no quote before there is a target currency", fetch(port, query + "EUR", auth_a)[:2],
            409, "ledger_not_initialized")
    check(not calls.exists(), "no lookup before setup")
    status, ledger = set_up({"startMonth": day[:7], "initialBudget": 12345, "baseCurrency": "USD"})
    epoch = ledger.get("epoch")
    ledger = check_ledger_day(ledger, "UTC", day)
    current = check_ledger_day(fetch(port, "/api/ledger", auth_a)[1], "UTC", day)
    check(status == 201 and epoch and ledger == current
          and ledger == {"status": "active", "startMonth": day[:7], "epoch": epoch,
                         "timeZone": "Etc/UTC", "baseCurrency": "USD", "lastAuditId": "1"},
          "the page selects dollars", ledger)
    check(fetch(port, "/api/audit", auth_a)[1]["entries"][0]["after"]["baseCurrency"] == "USD",
          "setup records the chosen currency")
    dollars = entry(amount=123, spentOn=day)
    status, saved = post(dollars)
    check(status == 201 and saved["amount"] == 123 and saved["currency"] == "USD" and saved["originalAmount"] is None
          and post(dollars | {"currency": "USD"}) == (200, saved), "omitted and explicit dollars replay alike", saved)
    check(check_ledger_day(fetch(port, "/api/ledger", auth_a)[1], "UTC", day) == ledger | {"lastAuditId": "2"},
          "an expense advances the ledger's audit ID even when hidden from history; its replay does not")
    for currency, amount in (("XXX", 123), ("USD", 10000001), ("JPY", 10000001), ("EUR", 50000001)):
        refused(f"invalid {currency} amount {amount}", post(entry(currency=currency, amount=amount, spentOn=day)),
                400, "invalid_input")

    # A foreign payment may exceed the input limit of the new base currency.
    large = {"amount": 10_000_001, "currency": "USD", "categoryId": 1, "spentOn": day}
    for method, path, body in (("POST", "/api/expenses", large | {"requestId": saved["requestId"]}),
                               ("PUT", f"/api/expenses/{saved['id']}", large | {"version": 1})):
        refused(f"{method} large foreign payment from another epoch", write(method, path, body, X_Nest_Epoch=old_epoch),
                409, "ledger_restored")
        refused(f"{method} large base payment", write(method, path, body), 400, "invalid_input")
        refused(f"{method} invalid date even in the old ledger",
                write(method, path, body | {"spentOn": "2027-02-30"}, X_Nest_Epoch=old_epoch), 400, "invalid_input")

    invalid_query(query + "XXX")
    invalid_query(query + "USD")
    quote.write_text("1.25")
    euro_rate = {"baseCurrency": "USD", "rateMicro": 1250000, "rateDate": day}
    check(fetch(port, query + "EUR", auth_a)[:2] == (200, euro_rate), "a euro quote is in dollars per euro")
    check(calls.read_text().splitlines() == [f"EUR USD {day}"], "the preview requests dollars per euro")
    euros = entry(amount=202, currency="EUR", spentOn=day)
    status, converted = post(euros)
    check(status == 201 and converted["currency"] == "EUR" and converted["originalAmount"] == 202
          and converted["amount"] == 253, "2.02 euros rounds to 253 cents", converted)
    quote.unlink()
    refused("a pound quote cannot borrow the euro rate", fetch(port, query + "GBP", auth_a)[:2], 503, "unavailable")
    refused("nor can a pound expense", post(entry(currency="GBP", spentOn=day)), 503, "unavailable")
    quote.write_text("0.0065")
    status, yen = post(entry(currency="JPY", amount=100, spentOn=day))
    check(status == 201 and yen["currency"] == "JPY" and yen["originalAmount"] == 100 and yen["amount"] == 65,
          "100 whole yen count as 65 cents", yen)
    check(calls.read_text().splitlines()[-1] == f"JPY USD {day}", "a payment without a preview requests dollars per yen")
    summary = fetch(port, f"/api/summary?month={day[:7]}", auth_a)[1]
    check((summary["base"], summary["spent"]) == (12345, 441), "budget and spending are in cents", summary)
    check(stop(proc) == 0, "stop before replaying euros")

    proc = start_server(dollar_db, port, health, jwks=keys / "jwks.json", rate=quote, time_zone="UTC")
    wait_ready(proc, health, "dollar test server restarts with a different rate")
    check(post(euros) == (200, converted), "a replay keeps the original euro conversion")
    refused("changing only currency is not a replay", post(euros | {"currency": "GBP"}), 409, "request_id_conflict")
    quote.unlink()
    check(fetch(port, query + "EUR", auth_a)[:2] == (200, euro_rate),
          "the stored euro rate is still available after restart")
    content = {"version": 1, "amount": 202, "categoryId": 1, "note": "", "spentOn": day}
    status, changed = alter("PUT", str(converted["id"]), content)
    check(status == 200 and changed["currency"] == "USD" and changed["amount"] == 202
          and changed["originalAmount"] is changed["rateMicro"] is changed["rateDate"] is None,
          "an edit without a currency replaces euros with dollars", changed)
    # No yen quote is cached in this process. The changed rate is valid in isolation but no longer gives 65 cents.
    with contextlib.closing(sqlite3.connect(dollar_db)) as conn, conn:
        check(conn.execute("UPDATE expense SET rate_micro = 65000 WHERE id = ?", (yen["id"],)).rowcount == 1,
              "only the stored yen rate changed")
        before = conn.execute("SELECT (SELECT count(*) FROM expense), count(*) FROM audit_log").fetchone()
    refused("a preview rejects a rate inconsistent with its payment", fetch(port, query + "JPY", auth_a)[:2],
            500, "storage")
    refused("a new purchase cannot use an inconsistent conversion", post(entry(currency="JPY", amount=100, spentOn=day)),
            500, "storage")
    with contextlib.closing(sqlite3.connect(dollar_db)) as conn:
        check(conn.execute("SELECT (SELECT count(*) FROM expense), count(*) FROM audit_log").fetchone() == before,
              "a broken conversion adds no expense or audit")
    check(stop(proc) == 0, "dollar test server exits 0")

    port, health = free_ports()
    proc = start_server(tmp / "keyless.sqlite", port, health, jwks=tmp / "no-such-jwks.json")
    wait_ready(proc, health, "test server without keys starts")
    status, body, _ = fetch(port, "/api/me", assertion("member.a@example.test"))
    check(status == 503 and body.get("error") == {"code": "unavailable", "message": "Access verification is unavailable"},
          "no key set gets 503 without internal detail", (status, body))
    check(stop(proc) == 0, "keyless test server exits 0")

    out = subprocess.run([SERVER, "--db", tmp / "x.sqlite", "--web-root", WEB_ROOT], capture_output=True, text=True,
                         timeout=10)
    check(out.returncode == 2 and not (tmp / "x.sqlite").exists(), "server without Access options is a usage error",
          out.returncode)

    for single_cpu in (False, True):
        results = []
        for _ in range(10):
            with occupy() as blocker:
                proc = start_server(db, blocker.getsockname()[1], free_ports()[0], single_cpu=single_cpu)
                results.append(proc.wait(timeout=8))
                stop(proc)
        check(set(results) == {1}, f"occupied application port exits 1 (single cpu={single_cpu})", results)

    with occupy() as blocker:
        proc = start_server(db, free_ports()[0], blocker.getsockname()[1])
        code = proc.wait(timeout=8)
        stop(proc)
        check(code == 1, "occupied health port exits 1", code)

    missing_db = tmp / "never-created.sqlite"
    proc = start_server(missing_db, *free_ports(), web_root=tmp / "missing")
    code = proc.wait(timeout=8)
    stop(proc)
    check(code == 1 and not missing_db.exists(), "missing web root exits 1 before creating a database", code)

    if os.geteuid() != 0:
        for target in ("file", "dir"):
            web = tmp / f"web-{target}"
            web.mkdir()
            shutil.copy(WEB_ROOT / "index.html", web / "index.html")
            (web if target == "dir" else web / "index.html").chmod(0)
            try:
                proc = start_server(tmp / f"unreadable-{target}.sqlite", *free_ports(), web_root=web)
                code = proc.wait(timeout=8)
                stop(proc)
            finally:
                web.chmod(0o700)
                (web / "index.html").chmod(0o600)
            check(code == 1, f"unreadable web root ({target}) exits 1", code)
    else:
        print("SKIP unreadable web root: running as root", flush=True)

    for binary in (ADMIN, SERVER):
        foreign = tmp / f"foreign-{binary.name}.sqlite"
        with contextlib.closing(sqlite3.connect(foreign)) as conn:
            conn.execute("CREATE TABLE other_data AS SELECT 7 AS n")
        before = foreign.read_bytes()
        if binary == ADMIN:
            code = admin(foreign).returncode
        else:
            proc = start_server(foreign, *free_ports())
            code = proc.wait(timeout=8)
            stop(proc)
        check(code == 1 and foreign.read_bytes() == before,
              f"{binary.name} exits 1 without changing an unrelated SQLite file", code)

    usage = tmp / "usage.sqlite"
    out = admin(usage, "--dry-run", "true")
    check(out.returncode == 2 and out.stdout == "" and not usage.exists(),
          "an admin usage error exits 2 and creates no database", out.returncode)
    check("defaults to JPY" in out.stderr and "cannot be changed" in out.stderr and "hundredths" in out.stderr,
          "setup usage explains the permanent currency choice and budget units", out.stderr)
    out = admin(":memory:")
    check(out.returncode == 1 and "epoch" not in out.stdout, "admin rejects in-memory path", out.returncode)

    created = tmp / "created.sqlite"
    existing = tmp / "existing.sqlite"
    existing.touch()
    existing.chmod(0o640)
    codes = [admin(path, umask=0).returncode for path in (created, existing)]
    modes = [oct(path.stat().st_mode & 0o777) for path in (created, existing)]
    check(codes == [0, 0] and modes == ["0o600", "0o640"],
          "setup creates a database for its owner alone and leaves an existing file's mode", (codes, modes))

    def start_setup(path: Path) -> subprocess.Popen:
        worker = children.enter_context(subprocess.Popen(
            setup_args(path), stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True))
        # On failure, kill the worker before Popen.__exit__ waits for it.
        children.callback(worker.kill)
        return worker

    def setup_result(worker: subprocess.Popen) -> tuple[int, str]:
        _, err = worker.communicate(timeout=30)
        return worker.returncode, err.strip()

    # A foreign writer commits its schema after Nest has seen an empty file but
    # before Nest can take the migration lock.
    late, wal = tmp / "late.sqlite", tmp / "late.sqlite-wal"
    with contextlib.closing(sqlite3.connect(late, isolation_level=None)) as conn:
        assert conn.execute("PRAGMA journal_mode = WAL").fetchone()[0] == "wal"
    before = late.read_bytes()
    with contextlib.closing(sqlite3.connect(late, isolation_level=None)) as conn:
        # Only Nest can checkpoint on close, whichever process closes first.
        conn.setconfig(sqlite3.SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE, True)
        conn.execute("BEGIN IMMEDIATE")
        conn.execute("CREATE TABLE other_data (n INTEGER)")
        conn.execute("PRAGMA user_version = 1")
        worker = start_setup(late)
        was_open = wait_open_for_writing(worker, late)
        # Hold Nest until the writer is gone: only the last connection to close checkpoints.
        worker.send_signal(signal.SIGSTOP)
        was_stopped = wait_stopped(worker)
        conn.execute("COMMIT")
        pending = wal.read_bytes()
    worker.send_signal(signal.SIGCONT)
    code, err = setup_result(worker)
    check(was_open and was_stopped and code == 1, "a foreign schema committed during bootstrap is refused",
          (was_open, was_stopped, code, err))
    check(late.read_bytes() == before and wal.exists() and wal.read_bytes() == pending != b"",
          "refusal leaves the foreign database and its WAL unchanged")

    locked = tmp / "locked.sqlite"
    with contextlib.closing(sqlite3.connect(locked, isolation_level=None)) as conn:
        conn.execute("BEGIN EXCLUSIVE")
        worker = start_setup(locked)
        time.sleep(0.15)
        conn.execute("ROLLBACK")
    code, err = setup_result(worker)
    check(code == 0, "short initial lock is waited out", err)
    check(not Path(f"{locked}-wal").exists(), "successful setup still checkpoints on close")

    def start_pair(path: Path) -> list[subprocess.Popen]:
        return [start_setup(path), start_setup(path)]

    def results_of(workers: list[subprocess.Popen]) -> tuple:
        return tuple(sorted(map(setup_result, workers)))

    expected = ((0, ""), (1, "nest-admin: ledger is already initialized"))

    raced = tmp / "raced-wal.sqlite"
    with contextlib.closing(sqlite3.connect(raced, isolation_level=None)) as conn:
        assert conn.execute("PRAGMA journal_mode = WAL").fetchone()[0] == "wal"
        conn.execute("BEGIN IMMEDIATE")
        workers = start_pair(raced)
        time.sleep(0.2)
        conn.execute("ROLLBACK")
    outcome = results_of(workers)
    check(outcome == expected, "concurrent first opens on a WAL file: one setup, one business conflict", outcome)

    outcomes = Counter(results_of(start_pair(tmp / f"fresh-{i}.sqlite")) for i in range(24))
    check(outcomes == Counter({expected: 24}),
          "concurrent first opens on a nonexistent file (24 trials)", dict(outcomes))

print(f"{len(failures)} failure(s)")
sys.exit(1 if failures else 0)

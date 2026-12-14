#!/usr/bin/env python3
"""Exercise a *local binary*, never an existing service or database.

    cargo build --locked -p pay-linux
    python3 scripts/test-linux-server.py target/debug/pay-linux

Uses only Python's standard library. No live accounts, DNS, reverse proxy,
external credentials, or Cloudflare configuration are needed.
"""
import argparse
import hmac
import json
import secrets
import socket
import sqlite3
import subprocess
import tempfile
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, contextmanager
from http.client import HTTPConnection
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

HOST = "127.0.0.1"
LOGIN = "/api/auth/login"
DASHBOARD = "/api/admin/dashboard"
INGEST = "/api/ingest/webhook"
LINKS = "/api/admin/payment-links"
ACCOUNT = {"bank_code": "VCB", "account_number": "0123456789"}


def wait_for(description, check, timeout=18):
    limit = time.monotonic() + timeout
    while time.monotonic() < limit:
        if check():
            return
        time.sleep(0.1)
    raise AssertionError(f"Timed out waiting for {description}")


class LocalPay:
    def __init__(self, binary, folder):
        self.binary = binary
        self.db = folder / "test.sqlite3"
        with closing(socket.socket()) as listener:
            listener.bind((HOST, 0))
            self.port = listener.getsockname()[1]
        bind = f"{HOST}:{self.port}"
        # Never inherit the operator's PAY_* or proxy configuration.
        self.env = {
            "PAY_BIND": bind,
            "PAY_PUBLIC_ORIGIN": f"http://{bind}",
            "PAY_DB": str(self.db),
            "PAY_ADMIN_PASSWORD": secrets.token_hex(24),
            "PAY_SESSION_SECRET": secrets.token_hex(32),
            "PAY_INGEST_SECRET": secrets.token_hex(32),
            "PAY_ALLOW_LOOPBACK_WEBHOOKS": "1",
        }

    def request(self, path, body=None, *, status=200, headers=None, with_headers=False):
        hdr = {"Content-Type": "application/json", **(headers or {})}
        with closing(HTTPConnection(HOST, self.port, timeout=5)) as client:
            if body is None:
                client.request("GET", path, headers=hdr)
            else:
                client.request("POST", path, json.dumps(body), hdr)
            res = client.getresponse()
            raw = res.read()
            assert res.status == status, f"{path}: got {res.status}, wanted {status}"
            data = json.loads(raw)
            return (data, res.headers) if with_headers else data

    def query(self, statement):
        with closing(sqlite3.connect(self.db.as_uri() + "?mode=ro", uri=True)) as db:
            return db.execute(statement).fetchall()

    @contextmanager
    def running(self):
        with subprocess.Popen([self.binary], cwd=self.db.parent, env=self.env) as proc:
            def ready():
                assert proc.poll() is None, f"Server exited early ({proc.returncode})"
                try:
                    return self.request("/healthz")["runtime"] == "linux-native"
                except ConnectionRefusedError:
                    return False

            try:
                wait_for("pay-linux startup", ready)
                assert self.db.stat().st_mode & 0o077 == 0
                yield
            finally:
                proc.terminate()
                try:
                    proc.wait(timeout=8)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    raise
                assert proc.returncode == 0, f"Shutdown failed ({proc.returncode})"

    def login(self):
        result, headers = self.request(
            LOGIN, {"password": self.env["PAY_ADMIN_PASSWORD"]}, with_headers=True,
            headers={"Origin": self.env["PAY_PUBLIC_ORIGIN"]},
        )
        cookie = headers["Set-Cookie"]
        assert result["authenticated"] and "HttpOnly" in cookie and "SameSite=Strict" in cookie
        return {"Cookie": cookie.split(";", 1)[0]}

    def ingest(self, event):
        return self.request(INGEST, event, headers={"X-Api-Key": self.env["PAY_INGEST_SECRET"]})


class Shop(BaseHTTPRequestHandler):
    """Idempotent local shop: apply a payment but lose the first ACK."""

    def do_POST(self):
        raw = self.rfile.read(int(self.headers["Content-Length"]))
        shop = self.server
        ts = self.headers.get("X-SePay-Timestamp", "").encode()
        digest = hmac.digest(shop.secret.encode(), ts + b"." + raw, "sha256").hex()
        signature = self.headers.get("X-SePay-Signature", "")
        delivery_id = self.headers.get("X-Delivery-Id", "")
        if self.path != "/shop" or not delivery_id.isdigit() or not hmac.compare_digest(
            signature, "sha256=" + digest
        ):
            self.send_error(400)
            return
        event = json.loads(raw)
        if delivery_id not in shop.applied:
            shop.applied.add(delivery_id)
            shop.received += event["transferAmount"]
        shop.calls.append((delivery_id, self.headers["X-Delivery-Attempt"], event))
        self.send_response(200 if shop.available else 503)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps({"success": shop.available}).encode())

    def log_message(self, *args):
        pass


def check_config(pay):
    for override in [
        {"PAY_SESSION_SECRET": "short"},
        {"PAY_SESSION_SECRET": pay.env["PAY_INGEST_SECRET"]},
        {"PAY_PUBLIC_ORIGIN": "http://example.invalid"},
        {"PAY_PUBLIC_ORIGIN": "https://example.invalid"},  # demo loopback flag still enabled
    ]:
        run = subprocess.run(
            [pay.binary], env={**pay.env, **override}, cwd=pay.db.parent,
            capture_output=True, timeout=5,
        )
        assert run.returncode == 1 and not pay.db.exists(), list(override)
    print("PASS invalid secrets, unsafe origin and production loopback flag refused")


def check_auth(pay):
    pay.request(DASHBOARD, status=401)
    pay.request(INGEST, {}, status=401)
    pay.request(LOGIN, {"password": "incorrect"}, status=401)
    pay.request(LOGIN, {}, headers={"Origin": "https://example.invalid"}, status=403)
    pay.request(LOGIN, {}, headers={"Content-Type": "text/plain"}, status=415)
    assert pay.request("/api/auth/me")["authenticated"] is False
    admin = pay.login()
    assert pay.request("/api/auth/me", headers=admin)["authenticated"]
    pay.request("/api/auth/logout", {}, headers=admin)
    pay.request(DASHBOARD, headers=admin, status=401)
    print("PASS authentication, cookie attributes, cross-origin guard and logout revocation")


def checkout(pay, shop):
    admin = pay.login()
    created = pay.request(
        "/api/admin/accounts", {**ACCOUNT, "account_holder": "TEST ONLY", "is_default": True},
        headers=admin, status=201,
    )
    order = {
        "account_id": created["accounts"][0]["id"], "expected_amount": 150000,
        "order_code": "DH123456", "title": "Synthetic order", "expires_in_minutes": 30,
    }
    link = pay.request(LINKS, order, headers=admin, status=201)["link"]
    public = "/api/public/payment-links/" + link["slug"]
    pending = pay.request(public)
    assert pending["account_number"] == ACCOUNT["account_number"]
    assert pending["remaining_amount"] == 150000 and "<svg" in pending["qr_svg"]

    webhook = {
        "name": "Local shop", "url": f"http://{HOST}:{shop.server_port}/shop",
        "secret_key": shop.secret, "filter_banks": ["VCB"], "filter_account": ACCOUNT["account_number"],
    }
    result = pay.request("/api/admin/webhooks", webhook, headers=admin, status=201)
    assert shop.secret not in json.dumps(result)

    event = {
        **ACCOUNT, "transaction_type": "credit", "amount": 150000,
        "reference_code": "TEST0002", "description": order["order_code"],
    }
    wrong = {**event, "reference_code": "TEST0001", "description": "DH999999"}
    assert pay.ingest(wrong)["status"] == "processed"
    assert pay.request(public)["status"] == "pending"
    assert pay.query("SELECT count(*) FROM payment_allocations") == [(0,)]
    assert pay.query("SELECT count(*) FROM webhook_deliveries") == [(0,)]
    print("PASS public checkout with QR; wrong memo recorded without allocation or delivery")

    with ThreadPoolExecutor(max_workers=8) as pool:
        results = list(pool.map(pay.ingest, [event] * 8))
    assert sorted(r["status"] for r in results) == ["duplicate"] * 7 + ["processed"]
    paid = pay.request(public)
    assert paid["status"] == "paid" and paid["paid_amount"] == 150000
    assert not paid.get("account_number") and not paid.get("qr_svg")
    assert pay.request(DASHBOARD, headers=admin)["total_count"] == 2
    assert pay.query("SELECT amount FROM payment_allocations") == [(150000,)]
    print("PASS concurrent ingest: eight requests, one payment, one allocation")

    wait_for("first failed delivery", lambda: pay.query(
        "SELECT status, attempt_number, response_code FROM webhook_deliveries"
    ) == [("pending", 1, 503)])
    assert shop.received == 150000  # applied before the first ACK failed
    return public, event, order


def recovery(pay, shop, public, event):
    assert pay.request(public)["status"] == "paid"
    assert pay.ingest(event)["status"] == "duplicate"
    tx = pay.request("/api/admin/transactions", headers=pay.login())
    assert tx["total"] == len(tx["data"]) == 2
    assert pay.query("SELECT amount FROM payment_allocations") == [(150000,)]
    wait_for("retry after restart", lambda: pay.query(
        "SELECT status, attempt_number, response_code FROM webhook_deliveries"
    ) == [("success", 2, 200)])
    assert len(shop.calls) == 2
    assert len(shop.applied) == 1 and shop.received == 150000
    for attempt, (delivery_id, attempt_number, payload) in enumerate(shop.calls, 1):
        assert delivery_id == shop.calls[0][0] and attempt_number == str(attempt)
        assert payload == shop.calls[0][2]
        assert payload["transferAmount"] == 150000 and payload["transferType"] == "in"
        assert payload["referenceCode"] == event["reference_code"]
        assert payload["code"] == event["description"]
    assert pay.query("PRAGMA integrity_check") == [("ok",)]
    assert not pay.query("PRAGMA foreign_key_check")
    print("PASS SQLite persistence, replay, signed 503 → restart → 200, one shop credit")


def check_expiry_and_disable(pay, shop, order, event):
    admin = pay.login()
    code = "DH123457"
    late = pay.request(LINKS, {**order, "order_code": code}, headers=admin, status=201)["link"]
    # Move only the synthetic link's deadline to avoid sleeping a minute in CI.
    with closing(sqlite3.connect(pay.db)) as db:
        db.execute(
            "UPDATE payment_links SET expires_at='2000-01-01T00:00:00.000Z' WHERE slug=?",
            (late["slug"],),
        )
        db.commit()
    outcome = pay.ingest({**event, "description": code, "reference_code": "TEST0003"})
    assert outcome["status"] == "processed" and not outcome["new_allocation"] and not outcome["queued"]
    public = pay.request("/api/public/payment-links/" + late["slug"])
    assert public["status"] == "expired" and public["paid_amount"] == 0 and not public.get("qr_svg")
    assert pay.query("SELECT count(*) FROM transactions") == [(3,)]
    path = "/api/admin/webhooks"
    rules = pay.request(path, headers=admin)["webhooks"]
    assert len(rules) == 1 and rules[0]["is_active"] and shop.secret not in json.dumps(rules)
    pay.request(f"{path}/{rules[0]['id']}/disable", {}, headers=admin)
    assert not pay.request(path, headers=admin)["webhooks"][0]["is_active"]
    assert pay.query("SELECT status FROM webhook_deliveries") == [("success",)]
    print("PASS expired receipt ledger-only; redacted rule list, disable and audit retained")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path)
    args = parser.parse_args()
    if not __debug__:
        parser.error("Run without Python optimization so assertions are enabled")
    with tempfile.TemporaryDirectory(prefix="pay-linux-") as folder:
        pay = LocalPay(args.binary.resolve(strict=True), Path(folder).resolve())
        check_config(pay)
        with HTTPServer((HOST, 0), Shop) as shop:
            shop.secret = secrets.token_hex(32)
            shop.calls, shop.available = [], False
            shop.applied, shop.received = set(), 0
            thread = threading.Thread(target=shop.serve_forever, daemon=True)
            thread.start()
            try:
                with pay.running():
                    check_auth(pay)
                    public, event, order = checkout(pay, shop)
                shop.available = True
                with pay.running():
                    recovery(pay, shop, public, event)
                    check_expiry_and_disable(pay, shop, order, event)
            finally:
                shop.shutdown()
                thread.join()


if __name__ == "__main__":
    main()

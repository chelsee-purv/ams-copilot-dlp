"""Unit tests for the Option 2 proxy addon. Run: python3 -m unittest discover -s test -p 'proxy_test.py'"""
import json
import re
import sys
import threading
import types
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

# The addon's pure logic doesn't need mitmproxy; stub the import so tests run anywhere.
stub = types.ModuleType("mitmproxy")
stub.ctx, stub.http = types.SimpleNamespace(), types.SimpleNamespace(HTTPFlow=object)
sys.modules.setdefault("mitmproxy", stub)
sys.path.insert(0, str(ROOT / "proxy"))
import copilot_dlp_proxy as p  # noqa: E402

RS = "\x1e"


def frame(*records):
    return "".join(json.dumps(r) + RS for r in records)


class Decision(BaseHTTPRequestHandler):
    """Stands in for Gateway + decision Worker: 'SSN' is blocked with a block-page redirect."""

    def do_POST(self):
        body = self.rfile.read(int(self.headers["content-length"]))
        mode = self.server.mode
        if b"078-05-1120" in body:
            self.send_response(302)
            self.send_header("location", "https://blocked.teams.cloudflare.com/")
        elif mode == "edge":
            self.send_response(403)
            self.end_headers()
            self.wfile.write(b"error code: 1010\n")
            return
        elif mode == "deny":
            self.send_response(403)
            self.send_header("x-ams-dlp-decision", "deny")
        else:
            self.send_response(200)
            self.send_header("x-ams-dlp-decision", "allow")
            self.send_header("x-ams-dlp-bytes", str(len(body) + (1 if mode == "short" else 0)))
        self.end_headers()

    def log_message(self, *args):
        pass


class ProxyTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = HTTPServer(("127.0.0.1", 0), Decision)
        cls.server.mode = "ok"
        threading.Thread(target=cls.server.serve_forever, daemon=True).start()
        cls.endpoint = f"http://127.0.0.1:{cls.server.server_port}/v1/check"

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()

    def setUp(self):
        self.server.mode = "ok"

    def check(self, text, fail_mode="closed", endpoint=None):
        return p.check_text(text, self.endpoint if endpoint is None else endpoint, fail_mode, 2.0)

    def test_hub_matching(self):
        self.assertTrue(p.is_hub("substrate.office.com", "/m365Copilot/Chathub/u@t?x=1"))
        self.assertTrue(p.is_hub("SUBSTRATE.OFFICE.COM", "/m365copilot/streamhub/a"))
        self.assertFalse(p.is_hub("substrate.office.com", "/search/api/v2/query"))
        self.assertFalse(p.is_hub("copilot-harness.example", "/m365Copilot/Chathub/u"))
        self.assertTrue(p.is_hub("copilot-harness.example", "/m365Copilot/Chathub/u", ("copilot-harness.example",)))

    def test_analyze(self):
        self.assertEqual(p.analyze(frame({"protocol": "json", "version": 1}))["kind"], "pass")
        self.assertEqual(p.analyze(frame({"type": 6}))["kind"], "pass")
        self.assertEqual(p.analyze(frame({"type": 1, "target": "Metrics", "arguments": ["x"]}))["kind"], "pass")
        a = p.analyze(frame({"type": 4, "target": "chat", "invocationId": "0", "arguments": [{"message": {"text": "hello"}}]}))
        self.assertEqual((a["kind"], a["invocation_ids"]), ("check", ["0"]))
        self.assertIn("hello", a["text"])
        consumer = p.analyze(frame({"type": 1, "target": "send", "arguments": [{"text": "hi"}]}))
        self.assertEqual((consumer["kind"], consumer["invocation_ids"]), ("check", []))
        self.assertEqual(p.analyze(None)["kind"], "uninspectable")
        self.assertEqual(p.analyze("not json" + RS)["kind"], "uninspectable")

    def test_failed_turn_matches_copilot_service_format(self):
        records = [json.loads(r) for r in p.failed_turn(["3"], "blocked msg").decode().split(RS) if r]
        self.assertEqual(records, [
            {"type": 2, "invocationId": "3", "item": {"result": {"value": "InvalidRequest", "message": "blocked msg"}}},
            {"type": 3, "invocationId": "3"},
        ])

    def test_verdicts(self):
        self.assertEqual(self.check("capital of France?")["reason"], "clean")
        blocked = self.check("ssn 078-05-1120")
        self.assertEqual((blocked["action"], blocked["reason"]), ("block", "sensitive-data"))
        self.server.mode = "short"
        self.assertEqual(self.check("hello")["detail"], "integrity")
        self.server.mode = "deny"
        self.assertEqual(self.check("hello")["detail"], "worker-deny")
        self.server.mode = "edge"
        self.assertEqual(self.check("hello")["detail"], "edge-error")

    def test_fail_modes(self):
        dead = "http://127.0.0.1:9/v1/check"
        self.assertEqual(self.check("hello", endpoint=dead)["action"], "block")
        self.assertEqual(self.check("hello", "open", endpoint=dead)["reason"], "unverified-fail-open")
        self.assertEqual(self.check("hello", endpoint="")["detail"], "no-endpoint")
        # A DLP match always blocks, even when failing open.
        self.assertEqual(self.check("ssn 078-05-1120", "open")["action"], "block")

    def test_constants_match_extension(self):
        core = (ROOT / "extension/src/core.js").read_text()
        hubs = re.findall(r'\["([^"]+)", "(/m365copilot/[^"]+)"\]', core)
        self.assertEqual(tuple(hubs), p.HUBS)
        self.assertIn(f'MARKER_NAME = "{p.MARKER_NAME}"', core)
        self.assertIn(f'MARKER_VALUE = "{p.MARKER_VALUE}"', core)
        for key, text in p.MESSAGES.items():
            self.assertIn(f'{key}: {json.dumps(text)}', core)
        self.assertIn(f"maxBytes: {p.MAX_BYTES // 1024} * 1024", (ROOT / "extension/src/verdict.js").read_text())


if __name__ == "__main__":
    unittest.main()

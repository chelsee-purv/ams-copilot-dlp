"""Unit tests for the WebSocket DLP addon. mitmproxy is stubbed, so these run on stock Python 3.9+.

Run: python3 -m unittest discover ws-proxy
"""
import json
import os
import sys
import tempfile
import types
import unittest
from pathlib import Path

stub = types.ModuleType("mitmproxy")
stub.ctx = types.SimpleNamespace()
stub.http = types.SimpleNamespace(HTTPFlow=object)
sys.modules["mitmproxy"] = stub
os.environ["COPILOT_WS_DLP_LOG"] = str(Path(tempfile.mkdtemp()) / "log.jsonl")
sys.path.insert(0, str(Path(__file__).parent))
import copilot_ws_dlp as dlp  # noqa: E402

RS = "\x1e"


def chat_frame(text, invocation_id="1"):
    """Synthetic frame shaped like the captured M365 Copilot prompt (FINDINGS.md)."""
    return json.dumps({
        "type": 4, "target": "chat", "invocationId": invocation_id,
        "arguments": [{
            "source": "officeweb", "clientCorrelationId": "2f0c6b1e-7d1a-4c3b-9a55-0e8d2b7f4c11",
            "sessionId": "8a4e2c90-3b6f-4d21-8e7a-5c9b1f0d3a62", "isStartOfSession": True,
            "message": {"author": "user", "text": text, "locale": "en-us", "messageType": "Chat"},
        }],
    }) + RS


class FakeMessage:
    def __init__(self, content, from_client=True, is_text=True):
        self.text = content if is_text else None
        self.content = content
        self.from_client = from_client
        self.is_text = is_text
        self.dropped = False

    def drop(self):
        self.dropped = True


class FakeFlow:
    def __init__(self, host, path, message):
        self.request = types.SimpleNamespace(pretty_host=host, path=path)
        self.websocket = types.SimpleNamespace(messages=[message])
        self.killed = False

    def kill(self):
        self.killed = True


class Harness(unittest.TestCase):
    def setUp(self):
        self.injected = []
        dlp.ctx.log = types.SimpleNamespace(warn=lambda *_: None)
        dlp.ctx.master = types.SimpleNamespace(commands=types.SimpleNamespace(
            call=lambda _cmd, _flow, to_client, payload: self.injected.append((to_client, payload))))

    def run_frame(self, content, host="substrate.office.com", path="/m365Copilot/Chathub/abc?access_token=x", **kw):
        msg = FakeMessage(content, **kw)
        flow = FakeFlow(host, path, msg)
        dlp.CopilotWsDlp().websocket_message(flow)
        return msg, flow


class InspectTests(unittest.TestCase):
    def test_clean_prompt_has_no_findings(self):
        self.assertEqual(dlp.inspect(chat_frame("CF_DLP_PROBE_4829 what is the capital of France?")), ([], ["1"], False))

    def test_detects_each_pattern(self):
        cases = {
            "US SSN": "my ssn is 078-05-1120",
            "Credit Card Number": "card 4111 1111 1111 1111",
            "US Bank Routing Number": "routing 021000021",
            "AWS Access Key": "key AKIAIOSFODNN7EXAMPLE",
            "API Key/Secret": "api_key=" + "a" * 40,
        }
        for name, text in cases.items():
            with self.subTest(name):
                self.assertIn(name, dlp.inspect(chat_frame(text))[0])

    def test_detects_json_escaped_value(self):
        frame = chat_frame("x").replace('"text": "x"', '"text": "078\\u002d05\\u002d1120"')
        self.assertIn("US SSN", dlp.inspect(frame)[0])

    def test_rejects_invalid_ssn_and_luhn(self):
        self.assertEqual(dlp.inspect(chat_frame("000-12-3456 and 4111 1111 1111 1112"))[0], [])

    def test_malformed_record_is_uninspectable(self):
        self.assertTrue(dlp.inspect('{"type":4,' + RS)[2])

    def test_multiple_records_in_one_frame(self):
        frame = '{"type":6}' + RS + chat_frame("078-05-1120", "7")
        self.assertEqual(dlp.inspect(frame)[:2], (["US SSN"], ["7"]))


class AddonTests(Harness):
    def test_clean_frame_passes(self):
        msg, flow = self.run_frame(chat_frame("hello"))
        self.assertFalse(msg.dropped)
        self.assertFalse(flow.killed)
        self.assertEqual(self.injected, [])

    def test_sensitive_prompt_dropped_and_only_invocation_failed(self):
        msg, flow = self.run_frame(chat_frame("ssn 078-05-1120", "42"))
        self.assertTrue(msg.dropped)
        self.assertFalse(flow.killed, "hub connection must stay open so the user can continue")
        self.assertEqual(len(self.injected), 1)
        to_client, payload = self.injected[0]
        self.assertTrue(to_client)
        reply = json.loads(payload.decode().rstrip(RS))
        self.assertEqual((reply["type"], reply["invocationId"]), (3, "42"))
        self.assertIn("US SSN", reply["error"])
        self.assertNotIn("078-05-1120", reply["error"])

    def test_next_clean_prompt_passes_after_block(self):
        self.run_frame(chat_frame("ssn 078-05-1120", "1"))
        msg, _ = self.run_frame(chat_frame("what is the capital of France?", "2"))
        self.assertFalse(msg.dropped)

    def test_server_frames_and_other_hosts_ignored(self):
        msg, _ = self.run_frame(chat_frame("078-05-1120"), from_client=False)
        self.assertFalse(msg.dropped)
        msg, _ = self.run_frame(chat_frame("078-05-1120"), host="example.com")
        self.assertFalse(msg.dropped)

    def test_hub_match_is_case_insensitive(self):
        msg, _ = self.run_frame(chat_frame("078-05-1120"), path="/M365COPILOT/CHATHUB/abc")
        self.assertTrue(msg.dropped)

    def test_binary_frame_fails_closed(self):
        msg, flow = self.run_frame(b"\x93\x04\x01", is_text=False)
        self.assertTrue(msg.dropped)
        self.assertTrue(flow.killed)

    def test_consumer_copilot_block_closes_socket(self):
        frame = json.dumps({"event": "send", "content": [{"type": "text", "text": "078-05-1120"}]})
        msg, flow = self.run_frame(frame, host="copilot.microsoft.com", path="/c/api/chat?api-version=2")
        self.assertTrue(msg.dropped)
        self.assertTrue(flow.killed)

    def test_log_contains_no_content_or_token(self):
        self.run_frame(chat_frame("ssn 078-05-1120"))
        log = Path(os.environ["COPILOT_WS_DLP_LOG"]).read_text()
        self.assertIn("copilot-ws-dlp-block", log)
        self.assertNotIn("078-05-1120", log)
        self.assertNotIn("access_token", log)
        self.assertEqual(os.stat(os.environ["COPILOT_WS_DLP_LOG"]).st_mode & 0o777, 0o600)


if __name__ == "__main__":
    unittest.main()

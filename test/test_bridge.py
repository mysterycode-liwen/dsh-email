"""Regression tests for bridge.py's MIME / CJK decoding helpers.

Run with `python test/test_bridge.py -v`.
These cover the mojibake and HTML-sanitizing fixes that previously relied on
manual checks against a live mailbox.
"""
import base64
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import bridge


class DecodeTests(unittest.TestCase):
    def test_decode_bytes_utf8_gbk_and_big5(self):
        self.assertEqual(bridge.decode_bytes("邮件测试".encode("utf-8")), "邮件测试")
        self.assertEqual(bridge.decode_bytes("邮件测试".encode("gb18030"), "gb18030"), "邮件测试")
        self.assertEqual(bridge.decode_bytes("中文測試".encode("big5"), "big5"), "中文測試")

    def test_decode_bodypeek_base64_chinese(self):
        raw = base64.b64encode("你好，世界".encode("utf-8"))
        self.assertEqual(bridge._decode_bodypeek_literal(raw), "你好，世界".encode("utf-8"))

    def test_decode_bodypeek_quoted_printable(self):
        raw = "=E4=BD=A0=E5=A5=BD".encode("ascii")
        self.assertEqual(bridge._decode_bodypeek_literal(raw), "你好".encode("utf-8"))

    def test_decode_bodypeek_plain_text_untouched(self):
        raw = "plain ASCII body".encode("ascii")
        self.assertEqual(bridge._decode_bodypeek_literal(raw), raw)

    def test_dec_rfc2047_header(self):
        self.assertEqual(bridge.dec("=?utf-8?B?5L2g5aW9?="), "你好")

    def test_html_to_text_drops_css_and_scripts(self):
        html = "<style>a{color:red}</style><script>alert(1)</script><p>你好<br>世界</p>"
        text = bridge.html_to_text(html)
        self.assertIn("你好", text)
        self.assertIn("世界", text)
        self.assertNotIn("color:red", text)
        self.assertNotIn("alert(1)", text)

    def test_sanitize_html_strips_js_urls_and_event_handlers(self):
        html = '<a href="javascript:alert(1)" onclick="bad()">link</a><img src="x" onerror="bad()">'
        safe = bridge.sanitize_html(html)
        self.assertNotIn("javascript:", safe)
        self.assertNotIn("onerror", safe)
        self.assertNotIn("onclick", safe)
        self.assertIn("link", safe)

    def test_sanitize_html_rewrites_cid_images(self):
        html = '<img src="cid:logo@example.com">'
        safe = bridge.sanitize_html(html, {"logo@example.com": "data:image/png;base64,AAAA"})
        self.assertIn("data:image/png;base64,AAAA", safe)


class NetEaseIdTests(unittest.TestCase):
    def test_imap_client_id_sent_for_netease(self):
        class FakeClient:
            def __init__(self):
                self.calls = []

            def _simple_command(self, name, arg):
                self.calls.append((name, arg))
                return ("OK", [b"ID completed"])

        c = FakeClient()
        bridge._imap_client_id(c, {"imapHost": "imap.163.com", "username": "someone@163.com"})
        self.assertEqual(len(c.calls), 1)
        self.assertEqual(c.calls[0][0], "ID")
        self.assertIn('"name" "DeepSeek Harness Mail"', c.calls[0][1])
        self.assertIn("AUTH", bridge.imaplib.Commands["ID"])

    def test_imap_client_id_skipped_for_other_hosts(self):
        class FakeClient:
            def __init__(self):
                self.calls = []

            def _simple_command(self, name, arg):
                self.calls.append((name, arg))
                return ("OK", [])

        for host, user in [("imap.qq.com", "a@qq.com"), ("imap.gmail.com", "a@gmail.com")]:
            c = FakeClient()
            bridge._imap_client_id(c, {"imapHost": host, "username": user})
            self.assertEqual(c.calls, [])


class FolderEntriesTests(unittest.TestCase):
    def test_list_failure_raises_with_server_message(self):
        class FakeClient:
            def list(self):
                return ("NO", [b"BAD [AUTHENTICATIONFAILED] Unsafe Login"])

        with self.assertRaises(RuntimeError) as cm:
            bridge._folder_entries(FakeClient())
        self.assertIn("Unsafe Login", str(cm.exception))

    def test_list_transport_error_propagates(self):
        class FakeClient:
            def list(self):
                raise OSError("connection reset")

        with self.assertRaises(OSError):
            bridge._folder_entries(FakeClient())

    def test_parses_sent_folder_and_flags(self):
        class FakeClient:
            def list(self):
                return ("OK", [b'(\\HasNoChildren \\Sent) "/" "Sent Items"'])

        self.assertEqual(bridge._folder_entries(FakeClient()), [("Sent Items", "\\HasNoChildren \\Sent")])

    def test_list_sent_surfaces_folder_error(self):
        class FakeClient:
            def list(self):
                return ("NO", [b"Unsafe Login"])

        acc = {"username": "a@163.com", "imapHost": "imap.163.com"}
        orig = bridge.imap_connect
        bridge.imap_connect = lambda account: FakeClient()
        try:
            out = bridge.op_list_sent({"account": acc})
        finally:
            bridge.imap_connect = orig
        self.assertFalse(out["ok"])
        self.assertIn("Unsafe Login", out["error"])


class SnippetTests(unittest.TestCase):
    def test_part_mime_headers_fold_without_double_decode(self):
        hdr = b"From: a@example.com\r\nSubject: hi\r\n\r\n"
        body = (b"Content-Type: text/plain; charset=UTF-8\r\n"
                b"Content-Transfer-Encoding: quoted-printable\r\n\r\n"
                + "提莫 您好！".encode("utf-8"))
        msg = bridge._assemble_summary_message(hdr, body)
        self.assertEqual(bridge._summary_snippet(msg), "提莫 您好！")

    def test_html_body_with_css_and_data_uri_leaves_no_code(self):
        hdr = b"From: a@example.com\r\nSubject: hi\r\n\r\n"
        html = ('<html><head><style>.divStyle { color: red; }</style></head>'
                '<body>尊敬的用户：验证码 123456<br>'
                '&lt;img width="100%" src="data:image/png;base64,iVBORw0KGgoAAA="&gt;'
                '</body></html>').encode("utf-8")
        body = (b'Content-Type: text/html; charset="UTF-8"\r\n\r\n'
                + html)
        msg = bridge._assemble_summary_message(hdr, body)
        snippet = bridge._summary_snippet(msg)
        self.assertIn("验证码 123456", snippet)
        self.assertNotIn("divStyle", snippet)
        self.assertNotIn("base64", snippet)
        self.assertNotIn("<img", snippet)

    def test_mime_boundary_not_in_snippet(self):
        hdr = b"From: a@example.com\r\nSubject: hi\r\n\r\n"
        body = ("--b3a99005ff395a9725563a4bd4c\r\n"
                "Content-Type: text/plain; charset=UTF-8\r\n"
                "Content-Transfer-Encoding: quoted-printable\r\n\r\n"
                "亲爱的用户：\r\n\r\n--b3a99005ff395a9725563a4bd4c--").encode("utf-8")
        msg = bridge._assemble_summary_message(hdr, body)
        snippet = bridge._summary_snippet(msg)
        self.assertIn("亲爱的用户", snippet)
        self.assertNotIn("b3a99005", snippet)


if __name__ == "__main__":
    unittest.main()

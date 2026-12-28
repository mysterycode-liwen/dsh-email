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


if __name__ == "__main__":
    unittest.main()

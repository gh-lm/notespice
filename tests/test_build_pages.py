"""Checks the website generator's inline Markdown."""
import pathlib
import sys
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent.parent / "tools"))
import build_pages  # noqa: E402


class Inline(unittest.TestCase):
    def test_link_inside_code_stays_literal(self):
        out = build_pages.inline("a note with `[x](javascript:alert(1))` in it")
        self.assertEqual(out, "a note with <code>[x](javascript:alert(1))</code> in it")

    def test_code_inside_link_label(self):
        out = build_pages.inline("see [the `docs` page](docs.html)")
        self.assertEqual(out, 'see <a href="docs.html">the <code>docs</code> page</a>')

    def test_no_nul_bytes_survive(self):
        out = build_pages.inline("odd \x000\x00 text with `code` and [a](b.html)")
        self.assertNotIn("\x00", out)


if __name__ == "__main__":
    unittest.main()

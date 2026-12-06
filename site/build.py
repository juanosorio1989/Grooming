"""Build the static wagcast.com site into site/dist (Cloudflare Pages output).

Run: python3 site/build.py   (needs the `markdown` package)
The legal pages come from docs/legal/*.md (single source) and are written to
dist/<name>.html (served at /<name>): privacy, terms, sms. In each, the quote
block right after the H1 that starts with "**Draft" (internal notes) is dropped,
and the build fails if a `[placeholder]` is left.
"""
import pathlib
import re
import shutil

import markdown

ROOT = pathlib.Path(__file__).resolve().parent
REPO = ROOT.parent
DIST = ROOT / "dist"

# (served name, source under docs/legal, page title)
PAGES = [
    ("privacy", "privacy-policy.md", "Privacy Policy"),
    ("terms", "terms.md", "Terms of Service"),
    ("sms", "sms.md", "SMS messages"),
]

PAGE = """<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>{title} — Wagcast</title>
<link rel="stylesheet" href="/style.css">
</head>
<body>
<main>
<header><a href="/">Wagcast</a></header>
{body}
<footer>Contact: <a href="mailto:support@wagcast.com">support@wagcast.com</a> · <a href="/">Home</a> · <a href="/privacy">Privacy</a> · <a href="/terms">Terms</a> · <a href="/sms">SMS</a></footer>
</main>
</body>
</html>
"""


def render(source: str, name: str) -> str:
    # Drop the internal-notes blockquote directly after the H1 (only if it is a draft note).
    m = re.match(r"\A(# [^\n]*\n\n)((?:>[^\n]*\n)+)\n*", source)
    if m and m.group(2).startswith("> **Draft"):
        source = m.group(1) + source[m.end():]
    else:
        raise SystemExit(f"{name}: no draft note found (every legal page needs one)")
    leftovers = re.findall(r"\[[^\]\n]+\](?!\()", source)
    if leftovers:
        raise SystemExit(f"{name} still has placeholders: {leftovers}")
    return markdown.markdown(source, extensions=["extra", "sane_lists"])


def main() -> None:
    if DIST.exists():
        shutil.rmtree(DIST)
    DIST.mkdir()
    for name in ("index.html", "style.css"):
        shutil.copy(ROOT / name, DIST / name)
    for name, src, title in PAGES:
        body = render((REPO / "docs/legal" / src).read_text(encoding="utf-8"), name)
        (DIST / f"{name}.html").write_text(PAGE.format(title=title, body=body), encoding="utf-8")
    print(f"built {DIST}")


if __name__ == "__main__":
    main()

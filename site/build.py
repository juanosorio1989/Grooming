"""Build the static wagcast.com site into site/dist (Cloudflare Pages output).

Run: python3 site/build.py   (needs the `markdown` package)
The privacy page comes from docs/legal/privacy-policy.md; its leading quote block
(internal draft notes) is dropped.
"""
import pathlib
import re
import shutil

import markdown

ROOT = pathlib.Path(__file__).resolve().parent
REPO = ROOT.parent
DIST = ROOT / "dist"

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
<footer>Contact: <a href="mailto:support@wagcast.com">support@wagcast.com</a> · <a href="/">Home</a></footer>
</main>
</body>
</html>
"""


def main() -> None:
    if DIST.exists():
        shutil.rmtree(DIST)
    DIST.mkdir()
    for name in ("index.html", "style.css", "_redirects"):
        shutil.copy(ROOT / name, DIST / name)

    source = (REPO / "docs/legal/privacy-policy.md").read_text(encoding="utf-8")
    # Drop the first blockquote (internal draft notes), keep everything else.
    source = re.sub(r"\n(?:>.*\n)+", "\n", source, count=1)
    leftovers = re.findall(r"\[(?:Brand|Operator|contact email|domain|effective date|backup days)\]", source)
    if leftovers:
        raise SystemExit(f"privacy policy still has placeholders: {leftovers}")
    body = markdown.markdown(source, extensions=["extra", "sane_lists"])
    out = DIST / "privacy"
    out.mkdir()
    (out / "index.html").write_text(PAGE.format(title="Privacy Policy", body=body), encoding="utf-8")
    print(f"built {DIST}")


if __name__ == "__main__":
    main()

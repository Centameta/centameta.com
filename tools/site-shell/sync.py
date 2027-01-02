#!/usr/bin/env python3
"""Put the same header and footer on every page.

    python3 tools/site-shell/sync.py          # write them into every page
    python3 tools/site-shell/sync.py --check  # change nothing, fail if a page differs

Edit header.html or footer.html next to this file, then run it. A page marks
the two places with these comments; what is between them is replaced:

    <!-- site-header --> ... <!-- /site-header -->
    <!-- site-footer --> ... <!-- /site-footer -->

Dev-only, standard library only. The served site does not use it.
"""
import re
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent
SECTIONS = {
    "products": ("products", "demo", "preview"),
    "docs": ("dev", "agent", "playground"),
    "blog": ("blogs",),
}
# /product/ only forwards to the new address, so it has no header.
SKIP = {"product/index.html"}


def shell(name, page):
    text = (HERE / f"{name}.html").read_text().rstrip("\n")
    top = page.split("/")[0]
    address = "/" + page.removesuffix("index.html")
    for section, folders in SECTIONS.items():
        mark = ' aria-current="true"' if top in folders else ""
        text = text.replace(f' data-section="{section}"', mark)
    if name == "header":
        # The open page itself is "page", not only "true".
        text = text.replace(f' aria-current="true" href="{address}"', f' aria-current="page" href="{address}"')
        text = text.replace(f'<a href="{address}"', f'<a aria-current="page" href="{address}"')
    return text


def main():
    check = "--check" in sys.argv[1:]
    wrong = []
    for path in sorted(ROOT.rglob("*.html")):
        page = path.relative_to(ROOT).as_posix()
        if page.startswith(("tools/", "src/", ".")) or page in SKIP:
            continue
        before = after = path.read_text()
        for name in ("header", "footer"):
            pattern = re.compile(rf"(<!-- site-{name} -->\n).*?(<!-- /site-{name} -->)", re.S)
            if not pattern.search(after):
                wrong.append(f"{page}: no site-{name} comments")
                continue
            block = shell(name, page)
            after = pattern.sub(lambda m: m[1] + block + "\n" + m[2], after, count=1)
        if after != before:
            if check:
                wrong.append(f"{page}: header or footer is out of date")
            else:
                path.write_text(after)
                print(f"updated {page}")
    if wrong:
        sys.exit("\n".join(wrong))


if __name__ == "__main__":
    main()

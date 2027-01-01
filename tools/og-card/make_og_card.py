#!/usr/bin/env python3
"""Draw a 1200x630 link preview card for a centameta.com blog post.

Dev-only tool (not part of the served site). Draws the two-line headline on
`tools/og-card/template.png`, the shared dark card with the Centameta mark,
the `ENGINEERING BLOG` label, `centameta.com`, the bottom rule and the grid.

Usage:
  python3 tools/og-card/make_og_card.py \
    --line1 "nixy-edge v0.2.0:" --line2 "the first tagged release" \
    --out images/og/nixy-edge-v0-2-0.png

Needs Pillow (`python3 -c "import PIL"`). The font comes from `fonts/` in this
repository, so run it from the repository root or pass absolute paths.
"""
from __future__ import annotations

import argparse
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
TEMPLATE = HERE / "template.png"
FONT = ROOT / "fonts" / "sora-latin.woff2"
SIZE = 56
STROKE = 1.0
WHITE = (244, 244, 245)
CREAM = (229, 209, 166)
X = 71
Y1 = 310
Y2 = 384
SIZE_PX = (1200, 630)


def render(
    line1: str,
    line2: str,
    out: Path,
    template: Path = TEMPLATE,
    font_path: Path = FONT,
) -> Path:
    """Draw the two headline lines on the template and save the PNG."""
    img = Image.open(template).convert("RGB")
    if img.size != SIZE_PX:
        raise SystemExit(f"template must be {SIZE_PX[0]}x{SIZE_PX[1]}, got {img.size}")
    draw = ImageDraw.Draw(img)
    font = ImageFont.truetype(str(font_path), SIZE)
    draw.text((X, Y1), line1, font=font, fill=WHITE, stroke_width=STROKE, stroke_fill=WHITE)
    draw.text((X, Y2), line2, font=font, fill=CREAM, stroke_width=STROKE, stroke_fill=CREAM)
    out.parent.mkdir(parents=True, exist_ok=True)
    img.save(out, "PNG", optimize=True)
    return out


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--line1", required=True, help="first headline line (white)")
    parser.add_argument("--line2", required=True, help="second headline line (cream)")
    parser.add_argument("--out", required=True, help="output PNG path, e.g. images/og/<slug>.png")
    parser.add_argument("--template", default=str(TEMPLATE), help="1200x630 template PNG")
    args = parser.parse_args(argv)
    out = render(args.line1, args.line2, Path(args.out), Path(args.template))
    print(f"wrote {out} ({SIZE_PX[0]}x{SIZE_PX[1]})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

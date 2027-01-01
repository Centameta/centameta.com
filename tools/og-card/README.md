# Link preview cards

Dev-only helper for the 1200 by 630 pictures in `images/og/`. The served site
has no build step and does not load this tool.

```sh
python3 tools/og-card/make_og_card.py \
  --line1 "nixy-edge v0.2.0:" --line2 "the first tagged release" \
  --out images/og/nixy-edge-v0-2-0.png
```

`template.png` is the shared card: dark grid background, the Centameta mark,
the `ENGINEERING BLOG` label, `centameta.com` and the bottom rule. The script
draws the two headline lines in the site's Sora font (line 1 white, line 2
cream) and writes the PNG. It needs Pillow (`python3 -c "import PIL"`) and the
font in `fonts/`; nothing else.

For a new blog post, name the picture after the post slug
(`images/og/<slug>.png`) and point the page's `og:image` and `twitter:image`
at it. Keep the headline to two short lines so it stays clear at thumbnail
size.

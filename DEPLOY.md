# Deploying Centameta

This is a static site. You can serve it from the repository root with any static host.

## GitHub Pages
1. Push to `main`.
2. In the repo settings, set **Source** to `main` and folder `/ (root)`.
3. Add a `CNAME` file containing `centameta.com` if using a custom domain.
4. Verify `https://centameta.com` loads within a few minutes.

## Netlify
- Connect the repo and set **Publish directory** to `/`.
- Add the custom domain `centameta.com` in Site settings.

## Vercel
- Import the repo and set the framework preset to **Other**.
- Set **Output Directory** to `/`.

## Manual
From the repository root, run `python3 -m http.server 8000 --bind 127.0.0.1`
and open <http://127.0.0.1:8000/>.

The Device Creator [homepage](./index.html) is served at `/`.
The [Agent view](./agent/index.html) includes a static workflow guide and links
to the [full Markdown guide](./agent.txt). The [Dev view](./dev/index.html)
provides shell quickstarts, and [`/llms.txt`](./llms.txt) lists agent resources.
Keep `.nojekyll` so GitHub Pages serves the files as-is, including the Markdown
front matter in `agent.txt`.
Device Creator and the Architectural Blueprint share their brand tokens in
[`brand-theme.css`](./brand-theme.css).

## Notes
- Blog posts live under `blogs/YYYY/MM/DD_slug.html`.
- Update `blogs/index.html` when adding posts.
- `sitemap.xml` and `blogs/feed.xml` should be kept in sync with new content.

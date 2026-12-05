# Vendored runtime assets

Embedded into the binary via `include_bytes!` and emitted to
`<out>/assets/vendor/` once per build when any page needs them (the
per-page flag union across all language variants gates the write). KaTeX
only — mermaid renders through hikari's own engine. Both projects are
MIT-licensed.

| File | Project | Version | Source |
|---|---|---|---|
| `katex.min.js` | KaTeX (UMD build, exposes `window.katex`) | 0.16.11 | <https://cdn.jsdelivr.net/npm/katex@0.16.11/dist/katex.min.js> |
| `katex.min.css` | KaTeX stylesheet | 0.16.11 | <https://cdn.jsdelivr.net/npm/katex@0.16.11/dist/katex.min.css> |
| `fonts/*.woff2` | KaTeX web fonts (woff2 only — every modern browser picks the woff2 entry first, so the woff/ttf fallbacks the CSS also lists are never requested) | 0.16.11 | <https://cdn.jsdelivr.net/npm/katex@0.16.11/dist/fonts/> |

Update by re-downloading the pinned versions (or bumping the version in the
URLs above) — no build step is involved.

# Quick Start

## Build a site

```bash
git clone https://github.com/celestia-island/lagrange
cd lagrange
cargo run --release -- build --src docs --out target/site
```

Open `target/site/index.html` — it redirects to the English book.

## Live hikari components

Code blocks tagged `hikari` are compiled and rendered at build time. The
resulting HTML is shown in a preview pane with a toggle to view the source.

A block is a block expression whose last expression is the rsx root, so `let`
bindings may precede it. Put a `hikari tsx` block and a `hikari rust` block
next to each other (blank lines only between them) and they pair into ONE
card with a TSX / Rust switch; the order does not matter. The TSX body must be
a complete module that `export default`s a Vue component — the webui lane
compiles, type-checks and mounts it. The older `hikari:tsx` / `hikari:rust`
spellings still work.

The lane also server-renders each TSX example, so a reader without
JavaScript sees real markup. Three things can come of that:

- the example renders: its markup replaces the stage's no-JS copy;
- the example needs a browser — a dialog that opens on mount, anything
  that reads `window` or waits for an animation frame: it is client-only.
  That is not a defect: the stage keeps its no-JS fallback — the engine's
  anchor and copy, byte for byte, which is what the client's lazy mount
  (`src/docsShell/liveDemos.ts`) expects to find — and the browser mounts
  the example when the stage scrolls into view. The build reports each
  such example once;
- the example fails — it throws while rendering, cannot be loaded, or is
  missing from the registry (a renderer bundle built from another docs
  tree): the build fails naming `lang/path/tsxKey`.
  `LAGRANGE_DOCS_LENIENT=1` keeps the fallback with a warning instead.

hikari's WASM components (highlight, mermaid, QR, 3D) are never loaded at
build time: in the SSR bundle every guest resolves to a stand-in module
that is still loading for good (`scripts/wasm-guests.ts`), so on the server
each loader stays in hikari's own documented "plain text until loaded"
state — the same first paint a browser shows — and the real guest loads in
the browser. The bundle check builds a probe that imports every guest of
the installed hikari, so this holds whether or not the site's own examples
reach one.

```hikari rust
rsx! {
    div {
        class: "demo-greeting",
        style: "padding:1rem;border:1px solid #ccc;border-radius:8px;text-align:center;",
        h2 { "Hello from hikari!" }
        p { "This component was compiled at build time and rendered to static HTML." }
    }
}
```

A Rust block that fails to compile is reported and shown as unavailable. Set
`LAGRANGE_LIVE_STRICT=1` to fail the build instead, and `LAGRANGE_LIVE_DEPS`
to a TOML file whose `[dependencies]` table names the component crates the
blocks should build against (the default mirrors this crate's own versions).

Section titles in `SUMMARY.md` may carry a sidebar icon: `## Buttons {icon=pointer}`
(a lucide icon name, or a URL). A page's own icon is its frontmatter `icon`.
Entries whose page is missing in one language link to the default language's
page. On sites with a long sidebar, `[layout] sidebar_expand = "auto"` opens
only the chain of groups holding the current page (`all`, the default, keeps
every group open); `[[redirects]]` in `lagrange.toml` (`from` / `to`,
language-relative paths) emits redirect stubs for moved pages: this crate
writes a meta-refresh
jump page on the legacy lane and carries the table in the manifest; the webui
lane's SSR step (the hikari shell) turns that table into language-negotiated
stubs. A table whose target is neither a page nor another redirect, or that
leads back into itself, fails the build.

## Directory layout

```
docs/
├── logo.webp            # shared assets live at the docs root
├── en/
│   ├── README.md        # -> ../../README.md (the repo landing page)
│   ├── SUMMARY.md       # drives the sidebar
│   └── guides/*.md
├── zh-Hans/
│   ├── README.md        # one translated landing page per language
│   └── ...
```

Each subdirectory of `docs/` is one language. `SUMMARY.md` drives the sidebar.
`README.md` and `index.md` both map to `index.html`; symlinking
`docs/en/README.md` to the root `README.md` keeps GitHub and the docs site in
sync.

## Markdown support

Headings, paragraphs, fenced code, lists, blockquotes, tables, thematic breaks,
images, inline `code`, **bold**, *italic*, [links](./architecture.md), and raw
HTML blocks (so a centred `<p align="center">…</p>` in a README passes through
untouched).

> Blockquotes are supported too.

## Deploying

The build emits a static directory — see the root
[README](./README.md#deploying-the-site) for GitHub Pages, Cloudflare Pages and
Vercel recipes.

## Theme-conditional images

Screenshots that must differ between light and dark pages carry the
ecosystem's URL-fragment convention — GitHub's `#gh-light-mode-only` /
`#gh-dark-mode-only`, or the mkdocs-material aliases `#only-light` /
`#only-dark`:

```markdown
![Dashboard in light mode](dashboard.webp#gh-light-mode-only)
![Dashboard in dark mode](dashboard.dark.webp#gh-dark-mode-only)
```

The fragment is stripped from the emitted `src`, and the page hides the
variant that does not match the reader's `prefers-color-scheme`. An image
without a fragment belongs to both schemes, so a plain screenshot only needs
the default (light) file. The same markdown renders correctly on GitHub,
which understands the `gh-*` spelling.

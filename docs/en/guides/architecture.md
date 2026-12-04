# Architecture

Lagrange is a single crate (`lagrange-library`) shipping a library and a
`lagrange` CLI.

## Pipeline

The docs tree ships through **one lane** — the hikari shell:

```mermaid
flowchart TD
    md[markdown] --> pest[pest parser]
    pest --> ast[AST]
    ast --> vdom[tairitsu VDom]
    vdom --> html[HTML bodies]
    ast --> knowledge[knowledge.json]
    knowledge --> manifest[docs-manifest.json]
    manifest --> webui[webui SSR renderer]
    webui --> shell[FaceShell chrome]
    shell --> pages[per-language HTML]
    webui --> hydration[hydration bundle]
```

The renderer runs from the webui bundle — the repo root
(`packages/webui/dist-docs`) or anywhere via `LAGRANGE_WEBUI_DIR`; `just docs`
and CI build the bundle via pnpm first. The bundle is a build input, like the
docs tree itself: every page renders through the real hikari component tree —
the same `HkFaceShell` / `HkAdminHeader` shell the family's consoles wear,
with the site logo in the brand slot, the language and theme buttons in the
top-right action area, and the SUMMARY sidebar with rail collapse. The search
is an inline field on desktop and one icon button opening a bottom sheet
below 768px; there is no footer band (a static, account-free site has no
status to report). Pages live at per-language URLs (`<lang>/<path>.html`);
the flat page paths become language-negotiated redirect stubs.

There is no fallback chrome. When the bundle or Node is missing, `lagrange
build` fails naming the remedy (`pnpm --dir packages/webui build:docs:all`)
before anything is published, and a failed build records `ok:false` in
`build_status.json` — its output directory is not a site.

## Modules

| Module | Responsibility |
|--------|----------------|
| `markdown` | pest grammar, AST, block + inline parser |
| `render` | AST -> tairitsu `VNode` -> HTML string |
| `theme` | CSS generated from the hikari palette |
| `site` | walks the docs tree, renders each page, writes a static site |
| `webui_lane` | docs-manifest.json emission + the Node SSR renderer spawn |
| `cli` | the `lagrange` binary |

## The closed loop

Lagrange renders its own documentation: `just docs` runs
`lagrange build docs`, and the CI workflow deploys the result. If you are
reading this on the published site, it was produced by Lagrange.

## Built on

- [tairitsu](https://github.com/celestia-island/tairitsu) — the virtual DOM
  used as the rendering IR.
- [hikari](https://github.com/celestia-island/hikari) — the colour palette used
  for theming.
- [pest](https://pest.rs) — the parser generator.

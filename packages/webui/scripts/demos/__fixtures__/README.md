# Engine fence parity fixtures

`engine-fences.json` is **frozen output of the Rust block scanner**
(`src/markdown/parser.rs`): for each of the three pages below, every code
fence's exact `code` string in document order, as a real `lagrange` binary
rendered it. The Node port (`../markdown-fences.ts`) must reproduce every
byte — `scripts/__tests__/buildDemos.test.ts` holds it to this file.

| file | what it exercises |
|---|---|
| `cases.md` | top-level fences, indented bodies, tight / loose / ordered / nested list items, block quotes, tilde and four-backtick fences, an unterminated fence, a `<div>` container |
| `crlf.lf.md` | the same page as CRLF with a BOM — rebuilt byte for byte by the freezer and by the test |
| `more.md` | three-level lists, lazy continuation, tables and HTML runs before a fence, tab indentation, nested quotes, trailing whitespace |

The pages deliberately break every editor convention (trailing spaces, no
final newline, tabs): the bytes ARE the test. `.editorconfig` here turns the
auto-fixes off for this directory.

## Re-verify or re-freeze

```sh
# from packages/webui, with a built lagrange binary
node scripts/demos/freeze-engine-fences.ts --lagrange <path-to-lagrange>            # verify only
node scripts/demos/freeze-engine-fences.ts --lagrange <path-to-lagrange> --write    # re-freeze the JSON
node scripts/demos/freeze-engine-fences.ts --lagrange <path-to-lagrange> --tsx-seam # also check the demo keys
```

- **verify** builds the three pages in a scratch directory and diffs every
  code block against the Node scan. Exit 0 = byte-identical, 1 = a
  difference (printed), anything else = the build itself failed.
- **`--write`** is for a deliberate parser change. It rewrites this JSON
  from the binary's output (binary version, date and per-input digests are
  recorded in it); the parity unit test then stays red until the Node port
  is updated to match — in the same commit.
- **`--tsx-seam`** builds a page of `hikari tsx` fences in the awkward
  shapes and compares the keys the engine publishes (each card's
  `<!--lg-live-tsx:…-->` anchor, the page's `demos` list in
  `docs-manifest.json`, the `demos` source table) with the Node `tsxKey`s.
  It is the end-to-end check of SPEC §2.1 / §2.3. A binary from before the
  live-demo manifest has nothing to compare and exits 2.

Edit a page here and the `_inputs` digest in the JSON stops matching: the
freezer's test says so.

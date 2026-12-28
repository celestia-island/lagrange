// Diagram card layout guard: the canvas must keep claiming its flex row.
//
// The 2026-11-26 hub defect was invisible to every gate: `.lg-diagram-preview`
// is a flex row, `.lg-diagram-canvas` was a flex item with the default
// `flex: 0 1 auto`, and its content (hikari's mermaid board) is a
// `width: 100%` block — so the item had no intrinsic width, the percentage
// resolved against zero, the canvas collapsed to its 2px border, and the board
// fitted against a 0-wide viewport (painting the diagram mirrored and
// invisible). `vue-tsc`, the vitest suite and the docs build all stayed green;
// only a browser showed it. This pins the SOURCE shape that makes the card
// work, the same way `src/sheetShape.guard.test.ts` pins the console sheets.
//

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));

/** Sheet source with comments removed, so a documented example can never
 *  satisfy a pin. */
function stripComments(css: string): string {
  return css
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/[^\n]*/g, "$1");
}

/** The declaration body of the first rule whose selector is EXACTLY
 *  `selector` (searched from `from`), or null when there is no such block.
 *
 *  An exact token match matters: a plain `indexOf` also matches
 *  `.lg-diagram-canvas` inside `.lg-diagram-canvas-x`, so a renamed selector
 *  would keep the guard green while the shipped sheet styles nothing
 *  (measured — that survived an earlier version of this file). Depth is
 *  tracked by BRACE COUNT, so one-line nested SCSS still reads correctly. */
function ruleBody(css: string, selector: string, from = 0): string | null {
  let idx = css.indexOf(selector, from);
  while (idx >= 0) {
    const before = idx === 0 ? "" : css[idx - 1];
    let open = idx + selector.length;
    while (open < css.length && /\s/.test(css[open])) open += 1;
    const startsSelector = before === "" || /[\s{};,]/.test(before);
    if (startsSelector && css[open] === "{") {
      let depth = 0;
      for (let i = open; i < css.length; i += 1) {
        const ch = css[i];
        if (ch === "{") depth += 1;
        else if (ch === "}") {
          depth -= 1;
          if (depth === 0) return css.slice(open + 1, i);
        }
      }
      return null;
    }
    idx = css.indexOf(selector, idx + 1);
  }
  return null;
}

const sheet = stripComments(
  readFileSync(resolve(here, "../docsContent.scss"), "utf8"),
);

/** The Rust renderer owns the markup this sheet styles. Read it so a rename
 *  on either side (a live mutation let `> .lg-diagram-canvas` become
 *  `-x` and still pass a source-shape-only pin) fails here — the guard must
 *  cover the seam, not just the sheet. */
const rendererPath = resolve(here, "../../../../../src/render.rs");
if (!existsSync(rendererPath)) {
  // A move of the renderer must fail HERE with a readable message, not as an
  // opaque ENOENT at import time.
  throw new Error(
    `diagramCardLayout guard: the Rust renderer moved (expected ${rendererPath}) — `
      + "point this cross-file read at its new home",
  );
}
const renderer = readFileSync(rendererPath, "utf8");

describe("diagram card layout", () => {
  it("keeps the canvas a stretched flex item with a real width floor", () => {
    const preview = ruleBody(sheet, ".lg-diagram-preview");
    expect(preview, ".lg-diagram-preview rule must exist").not.toBeNull();
    // The premise of the defect: a flex row centres/shrinks its items.
    expect(preview!).toMatch(/display:\s*flex/);

    const canvas = ruleBody(preview!, ".lg-diagram-canvas");
    expect(canvas, "the canvas rule must stay nested under the preview").not.toBeNull();
    // `flex: 1 1 auto` makes the item claim the row (so a `width: 100%` child
    // has a definite width to resolve against). `min-width: 0` is the standard
    // companion for a flex item that may carry wide content: it opts out of
    // the automatic min-content floor so the preview's `overflow-x` keeps
    // working. (Measured after this fix: the definite width already implies
    // the floor, so the declaration is defensive — it matters again if the
    // board ever reports a min-content size.)
    expect(canvas!).toMatch(/flex:\s*1 1 auto/);
    expect(canvas!).toMatch(/min-width:\s*0/);
  });

  it("styles the canvas class the renderer actually emits", () => {
    // The sheet and the markup are two files: a selector that no longer
    // matches the emitted class paints nothing while every other gate stays
    // green (measured: renaming the selector survived the shape pin alone).
    expect(renderer).toContain('attr("class", "lg-diagram-canvas")');
    expect(ruleBody(sheet, ".lg-diagram-canvas")).not.toBeNull();
  });

  it("the reader is not vacuous (negative control)", () => {
    // A selector that exists nowhere must read as absent — otherwise the pin
    // above could be satisfied by a stray match and the guard would be a
    // no-op on any real edit.
    expect(ruleBody(sheet, ".lg-diagram-canvas-that-does-not-exist")).toBeNull();
    // And the reader must actually descend into a nested block.
    const preview = ruleBody(sheet, ".lg-diagram-preview")!;
    expect(ruleBody(preview, ".katex")).toMatch(/color:/);
  });
});

describe("diagram embedded content spacing", () => {

  it("removes preview padding and source-card margins in both lanes", () => {
    // MUT:diagram-flush-spacing — restoring preview padding or the generic
    // 1rem margin inside a source pane catches the source-shape assertions in
    // each lane; ordinary fenced blocks keep their separate margin pins below.
    expect(ruleBody(sheet, ".lg-diagram-preview")).toMatch(/padding:\s*0/);
    const source = ruleBody(sheet, ".lg-diagram-source");
    expect(source, "source rule").not.toBeNull();
    expect(source!).toMatch(/border-top:\s*0/);
    expect(ruleBody(source!, ".hk-code-highlight")).toMatch(/margin:\s*0/);
  });

  /// The hydrated host must not carry a min-height floor: the diagram stage
  /// owns the height, and a floor left dead space under short graphs. The rule
  /// lived in TWO sheets with equal specificity (measured live: deleting only
  /// the body sheet's copy was a runtime no-op), so both are pinned absent.
  ///
  /// MUT:diagram-host-floor — restoring `min-height: 120px` in either sheet
  /// turns this red.
  it("carries no retired toggle-pill rules", () => {
    // MUT:ssr-pill-owns-its-look — this pin never passes while a retired
    // `.lg-diagram-toggle` rule exists in the sheet, and it catches the
    // fixture resurfacing the old pill markup too (reviewer-proven: a
    // re-added rule kept 13/13 green before this existed).
    expect(
      sheet.includes(".lg-diagram-toggle"),
      "sheet still styles the retired toggle pill",
    ).toBe(false);
    expect(
      readFileSync(resolve(here, "docsMain.boot.test.ts"), "utf8").includes(
        "lg-diagram-toggle",
      ),
      "fixture resurfaced the pill",
    ).toBe(false);
  });

  it("drops the min-height floor from both mermaid host sheets", () => {
    const shell = stripComments(
      readFileSync(resolve(here, "../docsShell.scss"), "utf8"),
    );
    for (const [label, cssFile] of [["body", sheet], ["shell", shell]] as const) {
      const rule = ruleBody(cssFile, ".lagrange-docs-mermaid");
      expect(rule, `${label} host rule must exist`).not.toBeNull();
      expect(rule, `${label} must not floor the host`).not.toMatch(/min-height/);
    }
  });

  /// Hydration moves the SOURCE pane's INNER HTML into
  /// `.lagrange-docs-diagram-pane` (the preview pane keeps its
  /// `.lg-diagram-preview` wrapper — outerHTML travel), so the server wrapper
  /// `.lg-diagram-source` is gone by the time a reader sees the card — the
  /// margin rule above stops matching. Measured live 2026-11-28: the source
  /// body kept `margin: 16px 0px`. This pins the hydrated selector, and the
  /// boot test pins the data attribute it needs.
  ///
  /// MUT:diagram-pane-identity — dropping either half re-introduces the gap.
  it("zeroes the source card margin in the HYDRATED pane too", () => {
    const rule = ruleBody(sheet, '.lagrange-docs-diagram-pane[data-pane="source"] .hk-code-highlight');
    expect(rule, "hydrated source selector must exist").not.toBeNull();
    expect(rule).toMatch(/margin:\s*0/);
  });
});

/**
 * Inline code chips: the renderer emits the hikari Tag with the
 * `hi-tag-code` hook, and the body sheet is what keeps the chip
 * PROPORTIONAL to its context — the Tag sheet pins font-size at an absolute
 * 0.75rem, which read a third the heading's size (user report 2026-12-05).
 * The whole subject of that fix is the `em` unit: a rem value here would
 * compile, ship and look right in paragraphs while silently re-breaking
 * every heading chip, so the unit itself is the pinned fact.
 *
 * MUT: changing `0.88em` to any absolute value (or dropping the rule) turns
 * this red.
 */
describe("inline code chip scale", () => {
  it("sizes the hi-tag-code hook in em so a chip follows its context", () => {
    const rule = ruleBody(sheet, ".hi-tag-code");
    expect(rule, "the body sheet must size the hi-tag-code hook").not.toBeNull();
    expect(rule).toMatch(/font-size:\s*0\.88em/);
    // The padding scales with the chip too (the Tag sheet's rem padding is
    // what made heading chips read as a thin band around small text).
    expect(rule).toMatch(/padding:\s*0\.12em 0\.35em/);
  });
});

/**
 * Code blocks need breathing room. The `.hk-code-highlight*` rules the card
 * bridges in from hikari's component sheet give the box no margin, and the
 * generic `pre` rule in this sheet deliberately skips
 * `.hk-code-highlight-code` — so a fenced block sat flush against its
 * neighbours (the CLA page's `Signed-off-by:` block, docs.celestia.world
 * 2026-11-27).
 *
 * MUT: deleting (or zeroing) the margin turns this pin RED.
 */
describe("code block margins", () => {
  it("gives every code block at least 1rem above and below", () => {
    const rule = ruleBody(sheet, ".hk-code-highlight");
    expect(rule, ".hk-code-highlight rule must exist under the body scope").not.toBeNull();
    expect(rule).toMatch(/margin:\s*1rem 0/);
  });

  /// The card header is LAGRANGE chrome and must be flexed by lagrange's own
  /// sheet: its old `hi-code-highlight-header` borrow only looked right because
  /// the aliased component sheet happened to flex it, and deleting the borrow
  /// without a local rule left the label and the pill stacked on two rows
  /// (measured live 2026-11-28: `display: block`, zero padding).
  ///
  /// MUT: dropping either `.lg-diagram-header` block never passes these.
  it("flexes the diagram header", () => {
    const rule = ruleBody(sheet, ".lg-diagram-header");
    expect(rule, "the sheet must style .lg-diagram-header").not.toBeNull();
    expect(rule).toMatch(/display:\s*flex/);
    expect(rule).toMatch(/justify-content:\s*space-between/);
    // …and the language chip gets its own type treatment.
    expect(ruleBody(sheet, ".lg-diagram-lang")).toMatch(/text-transform:\s*uppercase/);
  });

  /// The renderer emits the LIBRARY's classes only: `hi-code-highlight*` was
  /// the hand-written scaffold's namespace and the alias bridge that styled it
  /// is gone. A stray `hi-` rule here would be dead CSS — or, worse, a sign the
  /// markup went back to being hand-written.
  ///
  /// MUT: reintroducing a `hi-code-highlight` rule (or going back to hand-written
  /// markup) never passes these assertions.
  it("carries no retired hi- code-highlight rules", () => {
    expect(
      sheet.includes(".hi-code-highlight"),
      "sheet still styles the retired scaffold",
    ).toBe(false);
    expect(
      sheet.includes(".hk-code-highlight"),
      "sheet must style the component",
    ).toBe(true);
  });
});

/**
 * The parser's own `language-mermaid` fences, rendered through the SAME
 * highlighter lagrange uses at build time, must carry token spans.
 *
 * syntect ships no Mermaid syntax: before `src/highlight/mermaid.sublime-syntax`
 * a ```` ```mermaid ```` source pane held zero `<span>`s while every other
 * fence was fully coloured (docs.celestia.world 2026-11-27). This guard reads
 * the grammar and every corpus fence — not a hand-written sample — so a
 * future fence using a construct the grammar drops shows up HERE.
 */
describe("the mermaid corpus stays highlightable", () => {
  const grammar = resolve(here, "../../../../../src/highlight/mermaid.sublime-syntax");

  it("ships the grammar the renderer loads", () => {
    expect(existsSync(grammar)).toBe(true);
    const source = readFileSync(grammar, "utf8");
    // the spans the sheet colours: keyword / string / comment / constant
    for (const scope of ["keyword.operator.link.mermaid", "keyword.control.diagram.mermaid"]) {
      expect(source, `${scope} in the grammar`).toContain(scope);
    }
  });

  it("every mermaid fence in the docs tree opens with a head the grammar scopes", () => {
    const docsRoot = resolve(here, "../../../../../docs");
    const files: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = resolve(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith(".md")) files.push(full);
      }
    };
    walk(docsRoot);
    expect(files.length).toBeGreaterThan(0);

    const state = readFileSync(grammar, "utf8");
    // The head vocabulary straight out of the grammar's own `head:` rule —
    // reading it from there is the point: a fence whose head the rule forgot
    // fails here instead of silently losing every colour.
    // The alternation lives inside the grammar's `head` rule; pull it out
    // by line (the `\s` / `\d` escapes make a single regex brittle).
    // The `- match:` line sits directly above its `scope:` line.
    const lines = state.split("\n");
    const scopeAt = lines.findIndex((line) => line.includes("keyword.control.diagram.mermaid"));
    const headLine = scopeAt > 0 ? lines[scopeAt - 1] : undefined;
    expect(headLine, "the grammar's head rule").toBeTruthy();
    // The alternation is the FIRST `( … )` group of the match line (the
    // stateDiagram version suffix `(?:-v\d+)?` comes after it). Extract it
    // textually — balanced-paren scan from the first `(` — because the
    // grammar's own regex uses constructs (`(?i:…)`), escapes and
    // backreference-free but Oniguruma-only syntax that a JS RegExp cannot
    // compile.
    // Skip the inline-flag prefix `(?i:` before the real group.
    const body = headLine!.slice(headLine!.indexOf("(?i:") + 4);
    const open = body.indexOf("(");
    expect(open, "the head rule opens a group").toBeGreaterThanOrEqual(0);
    let depth = 0;
    let close = -1;
    for (let i = open; i < body.length; i += 1) {
      if (body[i] === "(") depth += 1;
      else if (body[i] === ")") {
        depth -= 1;
        if (depth === 0) {
          close = i;
          break;
        }
      }
    }
    const alternation = body.slice(open + 1, close);
    // The stateDiagram entry carries its own version-suffix group
    // (`(?:-v\d+)?`); everything else is a bare word.
    const heads = alternation.split("|").map((h) => h.replace(/\(\?:.*$/, ""));
    const fences = files.flatMap((file) =>
      [...readFileSync(file, "utf8").matchAll(/```mermaid\n([\s\S]*?)```/g)].map((m) => ({
        file,
        body: m[1],
      })),
    );
    expect(fences.length).toBeGreaterThan(0);
    for (const fence of fences) {
      const first = fence.body.split(/\r?\n/).find((line) => line.trim() !== "")?.trim() ?? "";
      const head = /^([A-Za-z]+)/.exec(first)?.[1] ?? "";
      const known = heads.some((h) => h.toLowerCase() === head.toLowerCase() || head.toLowerCase().startsWith(h.toLowerCase()));
      expect(known, `${fence.file}: mermaid head "${head}" is not in the grammar's head rule`).toBe(true);
    }
  });
});

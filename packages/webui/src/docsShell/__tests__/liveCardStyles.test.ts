// Live example card STYLES (docsContent.scss / docsShell.scss) — a
// source-shape guard, the way diagramCardLayout.test.ts pins the diagram
// card. happy-dom lays nothing out, so a rule that stops matching, or a
// card frame that drifts from the diagram card's, is invisible to every
// other gate and shows only in a browser.
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));

/** Sheet source with comments removed, so a documented example can never  [comment-gate-ok: 说明该用例为何存在的历史背景；行为由本文件的断言与变异锚钉住，非独立行为声称]
 *  satisfy a pin. */
function stripComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1");
}

/** The declaration body of the first rule whose selector is EXACTLY
 *  `selector` (searched from `from`), or null. An exact token match matters:
 *  `indexOf(".lg-live")` would also match `.lg-live-header`. Depth is
 *  tracked by brace count, so nested SCSS reads correctly. */
function ruleBody(css: string, selector: string, from = 0): string | null {
  let idx = css.indexOf(selector, from);
  while (idx >= 0) {
    const before = idx === 0 ? "" : css[idx - 1];
    let open = idx + selector.length;
    while (open < css.length && /\s/.test(css[open]!)) open += 1;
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

/** Declarations of a rule body as `name: value` pairs (SCSS nesting and
 *  `&` blocks dropped). */
function declarations(body: string): Map<string, string> {
  const out = new Map<string, string>();
  let depth = 0;
  let start = 0;
  const flat: string[] = [];
  for (let i = 0; i < body.length; i += 1) {
    if (body[i] === "{") depth += 1;
    else if (body[i] === "}") {
      depth -= 1;
      if (depth === 0) start = i + 1;
    } else if (body[i] === ";" && depth === 0) {
      flat.push(body.slice(start, i));
      start = i + 1;
    }
  }
  for (const decl of flat) {
    const colon = decl.indexOf(":");
    if (colon > 0) out.set(decl.slice(0, colon).trim(), decl.slice(colon + 1).trim());
  }
  return out;
}

const content = stripComments(readFileSync(resolve(here, "../docsContent.scss"), "utf8"));
const shell = stripComments(readFileSync(resolve(here, "../docsShell.scss"), "utf8"));

describe("live example card frame", () => {
  // MUT:live-frame-parity — the card must read as the diagram card's
  // sibling: same frame, same outer rhythm, same canvas.
  it("shares the diagram card's frame, margin and canvas", () => {
    const diagram = declarations(ruleBody(content, ".lg-diagram") ?? "");
    const live = declarations(ruleBody(content, ".lg-live") ?? "");
    for (const prop of ["margin", "border", "border-radius", "overflow"]) {
      expect(live.get(prop), prop).toBe(diagram.get(prop));
    }
    expect(live.get("background")).toBe("rgb(var(--color-background))");
  });

  it("has the diagram card's header band, and wraps", () => {
    const diagram = declarations(ruleBody(content, ".lg-diagram-header") ?? "");
    const live = declarations(ruleBody(content, ".lg-live-header") ?? "");
    for (const prop of ["background", "border-bottom"]) {
      expect(live.get(prop), prop).toBe(diagram.get(prop));
    }
    expect(live.get("display")).toBe("flex");
    expect(live.get("flex-wrap")).toBe("wrap");
    expect(live.get("justify-content")).toBe("space-between");
  });

  // MUT:live-pill-shrink-wrap — measured in Chromium at 375px: without
  // these three declarations the pills take `width: 100%` from the family
  // sheet and the header stacks three rows high.
  it("lets its pills hug their triggers", () => {
    const pills = declarations(ruleBody(content, ".lg-live-header .hk-tabs") ?? "");
    expect(pills.get("width")).toBe("auto");
    expect(pills.get("max-width")).toBe("100%");
    expect(pills.get("min-width")).toBe("0");
  });

  it("keeps the actions cluster right-aligned and able to wrap", () => {
    const actions = declarations(ruleBody(content, ".lg-live-actions") ?? "");
    expect(actions.get("display")).toBe("flex");
    expect(actions.get("flex-wrap")).toBe("wrap");
    expect(actions.get("margin-left")).toBe("auto");
  });

  it("never shows a raw body, even if the inline style is lost", () => {
    const raw = declarations(ruleBody(content, ".lg-live-raw") ?? "");
    expect(raw.get("display")).toBe("none");
  });

  it("gives the source panes an inset from the card frame", () => {
    const source = declarations(ruleBody(content, ".lg-live-source") ?? "");
    expect(source.get("padding")).toBeTruthy();
    expect(source.has("margin")).toBe(false);
  });

  it("keeps the live pill host out of the layout", () => {
    const host = declarations(ruleBody(content, ".lagrange-docs-live-tabs") ?? "");
    expect(host.get("display")).toBe("contents");
  });

  // MUT:live-stage-inset-twin — the example's inset must match the ENGINE's
  // own lane, not the diagram card: the engine's `styles/layout.scss` gives
  // `.lg-live-stage` `padding: 1rem` and its preview nothing (R6 reviewer,
  // 2026-12-03, read at that file; the rule lives on the live-demos engine
  // branch until it merges), while the first webui cut put 1.25rem on the
  // preview — a different inset from a different twin. This lane carries
  // the same 1rem ON THE STAGE; when the engine branch merges, a follow-up
  // can read that sheet directly instead of the literal.
  it("insets the stage exactly like the engine's own live lane", () => {
    const stage = declarations(ruleBody(content, ".lg-live-stage") ?? "");
    expect(stage.get("padding"), "the engine twin's inset").toBe("1rem");
    const preview = declarations(ruleBody(content, ".lg-live-preview") ?? "");
    expect(preview.get("padding"), "the stage owns the inset").toBe("0");
  });
});

describe("sidebar fallback tag", () => {
  // MUT:fallback-tag-style — the row-end language tag must stay quiet: no
  // pill box, no error colour, muted text, and no `display` of its own (the
  // rail's hiding rule must keep winning).
  it("is a quiet text tag scoped to the docs menu, not the library's count pill", () => {
    const body = ruleBody(shell, ".lagrange-docs-nav .hk-menu-sidebar-badge:not(.hk-menu-sidebar-badge--dot)");
    expect(body, "the scoped rule must exist").not.toBeNull();
    const tag = declarations(body!);
    expect(tag.get("background")).toBe("none");
    expect(tag.get("color")).toBe("rgb(var(--color-muted))");
    expect(tag.get("padding")).toBe("0");
    expect(tag.has("display"), "must not set display: the rail hides the pill form").toBe(false);
    // …and nothing restyles the badge for any OTHER host: the docs sheet
    // carries no unscoped `.hk-menu-sidebar-badge` rule.
    expect(ruleBody(shell, ".hk-menu-sidebar-badge")).toBeNull();
  });
});

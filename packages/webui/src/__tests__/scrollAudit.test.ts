// Pure-function gate for scripts/audit-scroll-areas.ts — synthetic CSS/HTML
// through the exact functions the build-time audit runs, so the rules that
// decide "may render a browser-native scrollbar" are pinned here without a
// build. The ratchet itself (baseline vs. artifacts) is exercised by
// `build:docs:all`; this file holds its LOGIC: comment stripping, the two
// managed-scrollbar fingerprints, the allowlist, fingerprints' formatting
// stability, and added/persistent/closed.
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
  ALLOWLIST,
  allowlistedClass,
  BASELINE_COMMENT,
  allowlistedSelector,
  auditOutDir,
  BASELINE,
  baselineJson,
  compareFindings,
  cssScrollFindings,
  entryFingerprint,
  findingToEntry,
  fingerprintOf,
  htmlScrollFindings,
  parseCssRules,
  readBaseline,
  runScrollAudit,
  scrollingAxes,
  selectorSegments,
  stripCssComments,
  tightenedEntries,
  type ScrollFinding,
} from "../../scripts/audit-scroll-areas.ts";

describe("css findings", () => {
  it("reports a bare overflow rule with its selector, declaration and line", () => {
    const findings = cssScrollFindings(".stage {\n  padding: 1rem;\n  overflow: auto;\n}", "x.css");
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ kind: "css", target: ".stage", declaration: "overflow: auto", line: 3 });
  });

  it("keeps overflow-x/overflow-y apart and reads both values of a two-value overflow", () => {
    const findings = cssScrollFindings(
      ".a { overflow-x: auto; overflow-y: hidden; }\n.b { overflow: hidden auto; }\n.c { overflow: auto hidden; }\n.d { overflow: hidden clip; }",
      "x.css",
    );
    expect(findings.map((f) => [f.target, f.declaration])).toEqual([
      [".a", "overflow-x: auto"],
      [".b", "overflow: hidden auto"],
      [".c", "overflow: auto hidden"],
    ]);
    expect(scrollingAxes("overflow", "hidden auto")).toEqual({ x: false, y: true });
    expect(scrollingAxes("overflow-y", "scroll")).toEqual({ x: false, y: true });
  });

  it("exempts a rule body that carries scrollbar-width:none and a selector whose file hides the webkit bar", () => {
    const findings = cssScrollFindings(
      ".kept { overflow: auto; scrollbar-width: none; }\n"
        + ".w { overflow-x: auto; }\n"
        + ".w::-webkit-scrollbar { display: none; }\n"
        + ".thumb { overflow: auto; }\n"
        + ".thumb::-webkit-scrollbar-thumb { display: none; }",
      "x.css",
    );
    // -webkit-scrollbar-thumb alone hides nothing: the BARE pseudo is the
    // fingerprint the family uses (docsShell.scss's viewport rule).
    expect(findings.map((f) => f.target)).toEqual([".thumb"]);
  });

  it("finds rules nested inside at-rules and skips a rule behind @charset", () => {
    const findings = cssScrollFindings(
      '@charset "utf-8";\n@media (max-width: 600px) { .m { overflow: auto; } }\n@keyframes spin { from { overflow: visible; transform: none; } }',
      "x.css",
    );
    expect(findings.map((f) => f.target)).toEqual([".m"]);
  });

  it("parses rules whose values contain braces and semicolons inside strings", () => {
    const rules = parseCssRules('.q { content: "{;}" ; overflow: auto; }');
    expect(rules).toHaveLength(1);
    expect(rules[0]!.decls.map((d) => d.text)).toEqual(['content: "{;}"', "overflow: auto"]);
    expect(cssScrollFindings('.q { content: "{;}" ; overflow: auto; }', "x.css")).toHaveLength(1);
  });

  it("splits selector lists on top-level commas only", () => {
    expect(selectorSegments(".a:not(.b, .c), .d[e='f,g'] > .h")).toEqual([".a:not(.b, .c)", ".d[e='f,g']>.h"]);
  });

  // MUT:selector-combinator-normalization — the Vite build emits the minified
  // `.a>.b` form while expanded SCSS emits `.a > .b`; both must normalize to
  // one comparable segment (S1-1: without this the real audit flagged
  // `.lagrange-docs-snippet-scroll>table` as NEW).
  it("normalizes combinator whitespace to the minified selector form", () => {
    expect(selectorSegments(".a > .b")).toEqual([".a>.b"]);
    expect(selectorSegments(".a + .b, .c ~ .d")).toEqual([".a+.b", ".c~.d"]);
    expect(selectorSegments(".a > .b > .c")).toEqual([".a>.b>.c"]);
    // Quoted attribute contents are copied literally.
    expect(selectorSegments('.x[data-q="a > b"] > .y')).toEqual(['.x[data-q="a > b"]>.y']);
  });
});

describe("comment stripping", () => {
  // MUT:strip — breaking stripCssComments (keeping comment text) must turn
  // the first assertion red: a commented-out overflow then becomes a
  // finding, which is exactly the false positive the strip exists to kill
  // (precedent: liveCardStyles.test.ts's stripComments).
  it("never reports overflow that only exists inside comments", () => {
    const css = ["/* overflow: auto */", "/* .dead { overflow: scroll; } */", ".live { /* temp */ overflow-y: auto; }"].join("\n");
    const findings = cssScrollFindings(css, "x.css");
    expect(findings.map((f) => f.target)).toEqual([".live"]);
  });

  it("keeps https:// URLs intact while removing // line comments, and preserves line numbers", () => {
    const stripped = stripCssComments(".u { background: url(https://example.com/a.png); }");
    expect(stripped).toContain("url(https://example.com/a.png)");
    const findings = cssScrollFindings("/* one */\n/* two */\n.l { // note\n  overflow: auto;\n}", "x.css");
    expect(findings[0]!.line).toBe(4);
  });
});

describe("allowlist", () => {
  it("exempts the runtime upgrade shells' whole selector family, boundary-safe", () => {
    expect(allowlistedSelector(".lagrange-docs-table-scroll")).not.toBeNull();
    expect(allowlistedSelector(".lagrange-docs-table-scroll[data-overlay='1'] .lagrange-docs-table-viewport")).not.toBeNull();
    expect(allowlistedSelector(".lagrange-docs-code-scroll > pre.hk-code-highlight-code")).not.toBeNull();
    // A lookalike suffix class is NOT the family.
    expect(allowlistedSelector(".lagrange-docs-table-scroll-impersonator")).toBeNull();
    expect(allowlistedSelector(".bare")).toBeNull();
  });

  // MUT:allow-xterm — the third-party terminal sheet (HkTerminal imports
  // @xterm/xterm/css/xterm.css) drives its own viewport, so `.xterm` is
  // exempt; the class-token boundary keeps every lookalike reported. Deleting
  // the entry reds this test AND the selftest twin.
  it("exempts xterm's own viewport but not class-token lookalikes", () => {
    const own = cssScrollFindings(".xterm .xterm-viewport { overflow-y: scroll; }", "xterm.css");
    expect(own).toHaveLength(0);
    const lookalikes = cssScrollFindings(
      ".xterm-something { overflow: auto; } .my-xterm { overflow-y: scroll; }",
      "lookalike.css",
    );
    expect(lookalikes.map((f) => f.target).sort()).toEqual([".my-xterm", ".xterm-something"]);
  });

  it("keeps NO blanket hikari prefix and no generic pre exemption — R1 policy", () => {
    // The install tree ships no scrollbar contract to trust (R1): every
    // hikari class is observed like any other, exemptions are per-mechanism.
    expect(allowlistedSelector(".hk-code-highlight-code")).toBeNull();
    expect(allowlistedSelector(".hk-scroll-container[data-axis=horizontal]>.hk-scroll-container-viewport")).toBeNull();
    expect(allowlistedSelector(".lagrange-docs-body pre:not(.hk-code-highlight-code)")).toBeNull();
    expect(allowlistedSelector(".hk-something")).toBeNull();
    expect(allowlistedSelector(".hi-scroll-container")).toBeNull();
    expect(allowlistedClass("hk-btn")).toBeNull();
    expect(allowlistedClass("hi-scroll-container")).toBeNull();
  });

  it("exempts selectors nested under the search panel, not lookalikes", () => {
    expect(allowlistedSelector(".lagrange-docs-search-panel .lagrange-docs-search-list")).not.toBeNull();
    expect(allowlistedSelector(".lagrange-docs-search-hit-snippet table")).toBeNull();
  });

  // MUT:scroll-shell-allowlist — the wave's three shell hosts and the two
  // exact pre-boot scroller selectors they wrap are exempt; deleting an entry
  // turns the corresponding assertion red in BOTH this test and the selftest
  // twin. ALL FIVE entries are EXACT selectors: a descendant rule naming the
  // class is a separate surface and stays reported — no family-width false
  // exemption. MUT:shell-host-exact-selector — switching any shell-host entry
  // back to family reds the descendant negatives below.
  it("exempts the scroll-shell wave's shell hosts and the exact pre-boot selectors, boundary-safe", () => {
    expect(allowlistedSelector(".lagrange-docs-body .lagrange-docs-diagram-scroll")).not.toBeNull();
    expect(allowlistedSelector(".lagrange-docs-body .lagrange-docs-live-scroll")).not.toBeNull();
    expect(allowlistedSelector(".lagrange-docs-snippet-scroll > table")).not.toBeNull();
    // Both written forms are the same selector: expanded SCSS and the
    // minified Vite build (S1-1 regression).
    expect(allowlistedSelector(".lagrange-docs-snippet-scroll>table")).not.toBeNull();
    expect(cssScrollFindings(".lagrange-docs-snippet-scroll > table { overflow-x: auto; }", "x.css")).toHaveLength(0);
    expect(cssScrollFindings(".lagrange-docs-snippet-scroll>table { overflow-x: auto; }", "x.css")).toHaveLength(0);
    // The shell-host entries are exact too: a descendant rule under the host
    // (body-prefixed or not) is a separate surface and stays reported.
    expect(allowlistedSelector(".lagrange-docs-body .lagrange-docs-diagram-scroll .katex")).toBeNull();
    expect(allowlistedSelector(".lagrange-docs-diagram-scroll .katex")).toBeNull();
    expect(allowlistedSelector(".lagrange-docs-body .lagrange-docs-live-scroll .lg-live-demo")).toBeNull();
    expect(allowlistedSelector(".lagrange-docs-snippet-scroll table p")).toBeNull();
    // The pre-boot native scrollers of the two SSR shells (the shell class
    // does not exist before boot, so their base rules can never name it).
    // MUT:preboot-exact-selector — relaxing the === match to startsWith reds
    // the body-prefixed negatives right below (mut-delta.md Delta 2, D2-2).
    expect(allowlistedSelector(".lagrange-docs-body .lg-diagram-preview")).not.toBeNull();
    expect(allowlistedSelector(".lagrange-docs-body .lg-live-stage")).not.toBeNull();
    expect(allowlistedSelector(".lg-diagram-preview")).toBeNull();
    expect(allowlistedSelector(".lg-diagram-preview p")).toBeNull();
    expect(allowlistedSelector(".lg-live-stage pre")).toBeNull();
    // Both directions of the exact match: selectors PREFIXED by the exact
    // value (body-prefixed descendants) stay reported too, so relaxing === to
    // startsWith turns these red.
    expect(allowlistedSelector(".lagrange-docs-body .lg-diagram-preview p")).toBeNull();
    expect(allowlistedSelector(".lagrange-docs-body .lg-live-stage pre")).toBeNull();
    // Lookalike suffixes stay reported.
    expect(allowlistedSelector(".lagrange-docs-snippet-scroll-impersonator")).toBeNull();
    expect(allowlistedSelector(".lg-live-stage-impersonator")).toBeNull();
    expect(allowlistedSelector(".lg-diagram-preview-impersonator")).toBeNull();
    // The CSS lane reports those descendant / lookalike rules.
    const unintended = cssScrollFindings(
      [
        ".lagrange-docs-body .lagrange-docs-diagram-scroll .katex { overflow: auto; }",
        ".lagrange-docs-diagram-scroll .katex { overflow: auto; }",
        ".lagrange-docs-body .lagrange-docs-live-scroll .lg-live-demo { overflow: auto; }",
        ".lagrange-docs-snippet-scroll table p { overflow: auto; }",
        ".lg-diagram-preview p { overflow: auto; }",
        ".lg-live-stage pre { overflow: auto; }",
        ".lg-diagram-preview-impersonator { overflow: auto; }",
        ".lagrange-docs-body .lg-diagram-preview p { overflow: auto; }",
        ".lagrange-docs-body .lg-live-stage pre { overflow: auto; }",
      ].join("\n"),
      "x.css",
    );
    expect(unintended.map((f) => f.target).sort()).toEqual([
      ".lagrange-docs-body .lagrange-docs-diagram-scroll .katex",
      ".lagrange-docs-body .lagrange-docs-live-scroll .lg-live-demo",
      ".lagrange-docs-body .lg-diagram-preview p",
      ".lagrange-docs-body .lg-live-stage pre",
      ".lagrange-docs-diagram-scroll .katex",
      ".lagrange-docs-snippet-scroll table p",
      ".lg-diagram-preview p",
      ".lg-diagram-preview-impersonator",
      ".lg-live-stage pre",
    ]);
  });

  it("matches element class tokens only for the family shell entries", () => {
    expect(allowlistedClass("lagrange-docs-code-scroll")).not.toBeNull();
    expect(allowlistedClass("lagrange-docs-table-scroll")).not.toBeNull();
    expect(allowlistedClass("lagrange-docs-diagram-scroll")).toBeNull();
    expect(allowlistedClass("lagrange-docs-live-scroll")).toBeNull();
    expect(allowlistedClass("lagrange-docs-snippet-scroll")).toBeNull();
    expect(allowlistedClass("pane")).toBeNull();
    // Every exemption must say why it exists.
    expect(ALLOWLIST.every((e) => e.reason.length > 20)).toBe(true);
  });

  it("reports an inline-styled bare element, bare hikari classes included", () => {
    const html = ['<div class="pane" style="overflow-y:auto">x</div>', '<div class="hk-scroll" style="overflow:auto">x</div>', "<pre style='overflow:scroll'>x</pre>"].join("\n");
    const findings = htmlScrollFindings(html, "en/a.html");
    expect(findings.map((f) => [f.target, f.declaration, f.line])).toEqual([
      ["div.pane", "overflow-y: auto", 1],
      ["div.hk-scroll", "overflow: auto", 2],
      ["pre", "overflow: scroll", 3],
    ]);
  });

  it("reports an inline element once across a whole run of pages", () => {
    const html = '<div class="pane" style="overflow-y:auto">x</div>';
    const first = htmlScrollFindings(html, "en/a.html");
    const seen = new Map(first.map((f) => [fingerprintOf(f), f]));
    const second = htmlScrollFindings(html, "zh-Hans/a.html", ALLOWLIST, seen);
    expect(second.filter((f) => f.file === "zh-Hans/a.html")).toHaveLength(0);
  });

  // MUT:inline-accumulate — htmlScrollFindings returns THIS call's new
  // findings only, never the whole accumulated seen map: a run that
  // accumulates across pages must grow by exactly the new findings, or a
  // single inline element on a many-page site floods the report (the
  // reviewer's 10-page probe printed one NEW finding six times).
  it("returns each call's new findings only, accumulating across pages without duplication", () => {
    const pageA = '<div class="pane-a" style="overflow:auto">x</div>';
    const pageB = '<div class="pane-b" style="overflow-y:scroll">x</div>';
    const seen = new Map<string, ScrollFinding>();
    const fromA = htmlScrollFindings(pageA, "en/a.html", ALLOWLIST, seen);
    const fromB = htmlScrollFindings(pageB, "zh-Hans/a.html", ALLOWLIST, seen);
    expect(fromA).toHaveLength(1);
    expect(fromB).toHaveLength(1);
    expect(fromB[0]!.file).toBe("zh-Hans/a.html");
    const againOnB = htmlScrollFindings(pageB, "ko/a.html", ALLOWLIST, seen);
    expect(againOnB).toHaveLength(0);
    const run = auditOutDir(scratchAuditFiles({
      "assets/docs/style-x.css": ".managed { overflow: auto; scrollbar-width: none; }",
      "en/a.html": pageA,
      "zh-Hans/a.html": pageB,
    }), { entries: [] });
    expect(run.findings.filter((f) => f.kind === "inline")).toHaveLength(2);
    expect(new Set(run.findings.filter((f) => f.kind === "inline").map(fingerprintOf)).size).toBe(2);
  });
});

describe("webkit hide exemptions are same-base-name only", () => {
  // MUT:webkit-wide — R3 narrowed the exemption: the hide rule's base must
  // be a single compound equal to the overflow rule's segment. Overflow
  // does NOT inherit, so ancestor and compound shapes stay reported.
  it("exempts the identical single-compound selector (positive)", () => {
    const findings = cssScrollFindings(".x { overflow: auto; }\n.x::-webkit-scrollbar { display: none; }", "x.css");
    expect(findings).toHaveLength(0);
  });

  it("does not let an ancestor's hide rule exempt a descendant's overflow (negative)", () => {
    const findings = cssScrollFindings(".y::-webkit-scrollbar { display: none; }\n.y .x { overflow: auto; }", "x.css");
    expect(findings.map((f) => f.target)).toEqual([".y .x"]);
  });

  it("does not exempt a compound selector from a bare-name hide rule (negative)", () => {
    const findings = cssScrollFindings(".x::-webkit-scrollbar { display: none; }\n.wrap .x { overflow: auto; }", "x.css");
    expect(findings.map((f) => f.target)).toEqual([".wrap .x"]);
  });

  it("does not exempt via a compound hide rule either — the compound stays reported", () => {
    const findings = cssScrollFindings(".wrap .x::-webkit-scrollbar { display: none; }\n.wrap .x { overflow: auto; }", "x.css");
    expect(findings.map((f) => f.target)).toEqual([".wrap .x"]);
  });

  it("still exempts the file's flat idiom and keeps pseudo-variants meaningless", () => {
    const findings = cssScrollFindings(
      ".v { overflow: auto; }\n.v::-webkit-scrollbar { display: none; }\n.t { overflow: auto; }\n.t::-webkit-scrollbar-thumb { display: none; }",
      "x.css",
    );
    expect(findings.map((f) => f.target)).toEqual([".t"]);
  });
});

describe("nested preludes are clean and never allowlist-absorbed", () => {
  // MUT:prelude-reset — a declaration right before a nested block used to
  // leak into the nested prelude ("padding: 0; .lagrange-docs-table-scroll"),
  // and that garbage string hit the table-scroll family allowlist,
  // swallowing a real nested bare surface. The prelude must be the nested
  // selector alone, and rule-internal nesting is covered ONLY by the
  // parent's unparsed-nesting accounting — never judged as its own rule.
  it("reports the accounting with the clean nested selector, and no css finding", () => {
    const findings = cssScrollFindings(".lagrange-docs-code-scroll { padding: 0; .lagrange-docs-table-scroll { overflow: auto; } }", "x.css");
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ kind: "unparsed-nesting", target: ".lagrange-docs-code-scroll" });
    expect(findings[0]!.declaration).toBe("unparsed nested block(s): .lagrange-docs-table-scroll");
    expect(cssScrollFindings(findings.map((f) => f.declaration).join(";"), "x.css").filter((f) => f.kind === "css")).toHaveLength(0);
  });

  it("covers a nested bare surface through the accounting, not through a judged rule", () => {
    const findings = cssScrollFindings(".outer { margin: 0; .bare-inner { overflow-y: scroll; } }", "x.css");
    expect(findings).toHaveLength(1);
    expect(findings[0]!.kind).toBe("unparsed-nesting");
    expect(findings[0]!.declaration).not.toContain("margin");
  });
});

describe("css nesting is fail-visible", () => {
  // MUT:unparsed-nesting — a rule containing a nested block must land as
  // unparsed-nesting accounting, with NEITHER its own declarations NOR the
  // nested ones judged: a scrollbar-width sitting only in the nested block
  // must not launder an outer overflow into silence.
  // MUT:bare-reset-guard — `base.length > 0` in webkitHiddenSelectors keeps
  // a BARE `::-webkit-scrollbar { display: none }` (no selector prefix, so
  // its stripped base is "") out of the exemption set; deleting the guard
  // let the bare reset swallow every finding in the file (253g-r3). This
  // negative test pins that the bare form exempts nothing.
  it("does not let a bare webkit reset exempt anything", () => {
    const findings = cssScrollFindings(
      "::-webkit-scrollbar { display: none; } .k { overflow-x: auto; } .j { overflow-y: scroll; }",
      "x.css",
    );
    expect(fingerprintOf(findings[0]!)).toBe("css | client | .k | overflow-x: auto");
    expect(fingerprintOf(findings[1]!)).toBe("css | client | .j | overflow-y: scroll");
    expect(findings).toHaveLength(2);
  });

  it("reports a nested rule as unparsed-nesting and skips its body", () => {
    const findings = cssScrollFindings(".outer { overflow: auto; .inner { overflow: hidden; } }", "x.css");
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ kind: "unparsed-nesting", target: ".outer" });
    expect(findings[0]!.declaration).toContain(".inner");
  });

  it("does not let a nested scrollbar-width exempt the outer rule", () => {
    const findings = cssScrollFindings(".clean { overflow: auto; .ghost { scrollbar-width: none; } }", "x.css");
    expect(findings).toHaveLength(1);
    expect(findings[0]!.kind).toBe("unparsed-nesting");
  });

  it("still parses at-rules as groups, not nesting", () => {
    // @media blocks are descended as containers; their inner rules are
    // judged, and no unparsed-nesting accounting appears.
    const findings = cssScrollFindings("@media (min-width: 10px) { .m { overflow: auto; } }", "x.css");
    expect(findings.map((f) => [f.kind, f.target])).toEqual([["css", ".m"]]);
  });

  it("lands nesting findings in the baseline machinery with a lane", () => {
    const finding = cssScrollFindings(".outer { .inner { overflow: auto; } }", "hikari-components.css")[0]!;
    expect(fingerprintOf(finding)).toBe("unparsed-nesting | engine | .outer | unparsed nested block(s): .inner");
    expect(findingToEntry(finding)).toEqual({
      kind: "unparsed-nesting",
      lane: "engine",
      target: ".outer",
      declaration: "unparsed nested block(s): .inner",
    });
  });
});

describe("overlay and axes semantics", () => {
  it("counts the legacy overlay value as a scroll container", () => {
    const findings = cssScrollFindings(".o { overflow: overlay; }", "x.css");
    expect(findings.map((f) => f.declaration)).toEqual(["overflow: overlay"]);
    expect(scrollingAxes("overflow", "overlay")).toEqual({ x: true, y: true });
  });

  it("maps every axis spelling to its axis and nothing else", () => {
    expect(scrollingAxes("overflow", "auto")).toEqual({ x: true, y: true });
    expect(scrollingAxes("overflow-x", "auto")).toEqual({ x: true, y: false });
    expect(scrollingAxes("overflow-y", "scroll")).toEqual({ x: false, y: true });
    expect(scrollingAxes("overflow", "hidden auto")).toEqual({ x: false, y: true });
    expect(scrollingAxes("overflow", "auto hidden")).toEqual({ x: true, y: false });
    expect(scrollingAxes("overflow", "hidden")).toEqual({ x: false, y: false });
    expect(scrollingAxes("overflow", "clip visible")).toEqual({ x: false, y: false });
  });
});

describe("fingerprints", () => {
  // Formatting-, case- and line-ending-stable: a minified build and a
  // hand-edited sheet must stay one finding (whitespace/letter-case carries
  // no delta — the task's "deltaMode 无关").
  it("is stable across minified/pretty/CRLF/case/spacing spellings", () => {
    const pretty = cssScrollFindings(".stage {\n  overflow: auto;\n}", "a.css")[0]!;
    const minified = cssScrollFindings(".stage{overflow:AUTO}", "b.css")[0]!;
    const spaced = cssScrollFindings(".stage {\r\n  overflow :  auto !important ;\r\n}", "c.css")[0]!;
    expect(fingerprintOf(minified)).toBe(fingerprintOf(pretty));
    expect(fingerprintOf(spaced)).toBe(fingerprintOf(pretty));
  });

  it("keeps the engine sheet a different lane, and drops the file from inline fingerprints", () => {
    const client = cssScrollFindings(".stage { overflow: auto; }", "style-CoHYLPfh.css")[0]!;
    const engine = cssScrollFindings(".stage { overflow: auto; }", "assets/docs/hikari-components.css")[0]!;
    expect(fingerprintOf(client)).toBe("css | client | .stage | overflow: auto");
    expect(fingerprintOf(engine)).toBe("css | engine | .stage | overflow: auto");
    expect(fingerprintOf(htmlScrollFindings('<div class="p" style="overflow:auto">', "en/x.html")[0]!)).toBe("inline | div.p | overflow: auto");
    expect(fingerprintOf(htmlScrollFindings('<div class="p" style="overflow:auto">', "ko/deep/x.html")[0]!)).toBe("inline | div.p | overflow: auto");
  });

  // MUT:lane-wide — the engine sheet is recognized by BASENAME EQUALITY.
  // The probe must be a SUFFIX form: `hikari-components.cssx` contains the
  // sheet's name, yet basename equality calls it client while BOTH wide
  // predicates — includes() and startsWith() — would mislabel it engine.
  // (A prefix form like `my-hikari-components-notes.css` discriminates
  // nothing: includes() and === agree on it.)
  it("labels a lookalike sheet name as client — basename equality, not substring", () => {
    const suffix = cssScrollFindings(".s { overflow: auto; }", "assets/docs/hikari-components.cssx")[0]!;
    expect(fingerprintOf(suffix)).toBe("css | client | .s | overflow: auto");
    expect(findingToEntry(suffix).lane).toBe("client");
    const engine = cssScrollFindings(".s { overflow: auto; }", "assets/docs/hikari-components.css")[0]!;
    expect(findingToEntry(engine).lane).toBe("engine");
  });
});

describe("ratchet", () => {
  // MUT:ratchet — breaking compareFindings' added detection (e.g. treating
  // every finding as persistent, or comparing counts with <=) must turn the
  // added assertions red: a NEW native-bar surface that passes silently is
  // the one failure this gate exists to prevent.
  it("detects additions, ignores persistent findings, and names closed entries", () => {
    const known = cssScrollFindings(".stage { overflow: auto; }", "style-a.css")[0]!;
    const knownAgain = cssScrollFindings(".stage{overflow:auto}", "style-b.css")[0]!;
    const fresh = cssScrollFindings(".newbar { overflow-y: scroll; }", "style-a.css")[0]!;
    const base = { entries: [findingToEntry(known)] };

    const clean = compareFindings([known, knownAgain], base);
    expect(clean.added).toHaveLength(0);
    expect(clean.persistent.map(fingerprintOf)).toEqual([fingerprintOf(known), fingerprintOf(knownAgain)]);
    expect(clean.closed).toHaveLength(0);

    const grown = compareFindings([known, fresh], base);
    expect(grown.added.map((f) => f.target)).toEqual([".newbar"]);

    const fixed = compareFindings([], base);
    expect(fixed.closed.map(entryFingerprint)).toEqual([entryFingerprint(base.entries[0]!)]);
    expect(fixed.added).toHaveLength(0);
  });

  it("cannot close an entry whose lane this run did not scan, and tighten carries it", () => {
    const client = cssScrollFindings(".stage { overflow: auto; }", "style-a.css")[0]!;
    const engineEntry = { kind: "css" as const, lane: "engine" as const, target: ".hk-code-highlight-code", declaration: "overflow-x: auto" };
    const base = { entries: [findingToEntry(client), engineEntry] };

    const fixtureRun = compareFindings([client], base, new Set(["client"]));
    expect(fixtureRun.closed).toHaveLength(0);
    expect(fixtureRun.unjudged.map(entryFingerprint)).toEqual([entryFingerprint(engineEntry)]);

    const engineRun = compareFindings([client], base, new Set(["client", "engine"]));
    expect(engineRun.closed.map(entryFingerprint)).toEqual([entryFingerprint(engineEntry)]);
    expect(engineRun.unjudged).toHaveLength(0);

    // Tighten over a fixture-only run must carry the engine entry verbatim
    // (with its curated reason), never retire it.
    const carried = tightenedEntries([client], base, new Set(["client"]));
    expect(carried.map(entryFingerprint)).toEqual([entryFingerprint(engineEntry), fingerprintOf(client)]);
    expect(carried[0]!.reason).toBeUndefined();
  });

  it("carries a curated reason over a tighten by fingerprint", () => {
    const known = cssScrollFindings(".stage { overflow: auto; }", "style-a.css")[0]!;
    const base = { entries: [{ ...findingToEntry(known), reason: "accepted surface, next UI wave" }] };
    const carried = tightenedEntries([known], base, new Set(["client"]));
    expect(carried).toHaveLength(1);
    expect(carried[0]!.reason).toBe("accepted surface, next UI wave");
    const fresh = cssScrollFindings(".n { overflow: auto; }", "style-a.css")[0]!;
    expect(tightenedEntries([known, fresh], base, new Set(["client"]))[1]!.reason).toBeUndefined();
  });

  it("round-trips the baseline JSON sorted and fingerprint-stable", () => {
    const known = cssScrollFindings(".stage { overflow: auto; }", "a.css")[0]!;
    const inline = htmlScrollFindings('<div class="p" style="overflow:auto">', "en/x.html")[0]!;
    const json = baselineJson({ entries: [findingToEntry(inline), findingToEntry(known)] });
    expect(JSON.parse(json).entries).toEqual([findingToEntry(known), findingToEntry(inline)]);
    // The written shape reads back through the same validator unchanged.
    const dir = mkdtempSync(join(tmpdir(), "scroll-audit-test-"));
    const file = join(dir, "baseline.json");
    writeFileSync(file, json, "utf8");
    try {
      const { baseline, problem } = readBaseline(file);
      expect(problem).toBeUndefined();
      expect(baseline!.entries.map(entryFingerprint)).toEqual([fingerprintOf(known), fingerprintOf(inline)]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects malformed baselines instead of passing empty", () => {
    expect(withBaselineFile("{ not json").problem).toBeDefined();
    expect(withBaselineFile('{"entries": [{"kind": "css"}]}').problem).toBeDefined();
    expect(withBaselineFile('{"entries": [{"kind": "inline", "lane": "client", "target": "t", "declaration": "d"}]}').problem).toBeDefined();
    expect(withBaselineFile('{"entries": [{"kind": "unparsed-nesting", "target": "t", "declaration": "d"}]}').problem).toBeDefined();
    const good = withBaselineFile('{"entries": [{"kind": "unparsed-nesting", "lane": "client", "target": "t", "declaration": "d"}], "$comment": "x"}');
    expect(good.problem).toBeUndefined();
    expect(good.baseline!.entries).toHaveLength(1);
    expect(withBaselineFile("[]").problem).toBeDefined();
  });
});

describe("the IO shell's ratchet wiring", () => {
  // MUT:baseline-missing — with no baseline on disk the check must FAIL
  // (fail-closed): a run that cannot judge must never read as a pass.
  function scratchOut(files: Record<string, string>): string {
    const dir = mkdtempSync(join(tmpdir(), "scroll-audit-out-"));
    for (const [name, content] of Object.entries(files)) {
      const file = join(dir, name);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, content, "utf8");
    }
    return dir;
  }

  it("fails with exit 1 when the baseline is missing", () => {
    // Discriminating form: an artifact set with ZERO findings. A mutant
    // that drops the fail-closed return would fall through to the
    // nothing-found path and exit 0 — reading "cannot judge" as "clean".
    const out = scratchOut({ "assets/docs/style-x.css": ".managed { overflow: auto; scrollbar-width: none; }" });
    const lines: string[] = [];
    try {
      const code = runScrollAudit({ out, baselinePath: join(out, "nope.json"), log: (l) => lines.push(l), warn: (l) => lines.push(l) });
      expect(code).toBe(1);
      expect(lines.some((l) => l.includes("no baseline"))).toBe(true);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });

  it("refuses --tighten that would widen, and refuses to retire closed entries without --accept-closed", () => {
    const out = scratchOut({
      "assets/docs/style-x.css": ".known { overflow: auto; } .fresh { overflow-y: scroll; } .unknown { overflow: auto; }",
    });
    const baselinePath = join(out, "baseline.json");
    const seeded = JSON.stringify({ $comment: [], entries: [
      { kind: "css", lane: "client", target: ".known", declaration: "overflow: auto" },
      { kind: "css", lane: "client", target: ".fresh", declaration: "overflow-y: scroll" },
    ] }, null, 2);
    writeFileSync(baselinePath, `${seeded}\n`, "utf8");
    const lines: string[] = [];
    try {
      // Widen direction: the shipped CSS carries a surface the baseline
      // does not know (.unknown) — the tighten refuses and the file stays put.
      const widenCode = runScrollAudit({ out, baselinePath, tighten: true, log: (l) => lines.push(l), warn: (l) => lines.push(l) });
      expect(widenCode).toBe(1);
      expect(lines.some((l) => l.includes(".unknown") && l.includes("NEW"))).toBe(true);
      expect(readFileSync(baselinePath, "utf8")).toBe(`${seeded}\n`);
      // Retirement direction: the fresh surface is GONE from the shipped
      // CSS, so .fresh is judged closed — the tighten REFUSES until
      // --accept-closed names the drop (253f-r3: it used to retire the
      // entry silently).
      writeFileSync(join(out, "assets", "docs", "style-x.css"), ".known { overflow: auto; }", "utf8");
      const seededBefore = readFileSync(baselinePath, "utf8");
      const refuseCode = runScrollAudit({ out, baselinePath, tighten: true, log: (l) => lines.push(l), warn: (l) => lines.push(l) });
      expect(refuseCode).toBe(1);
      expect(lines.some((l) => l.includes(".fresh") && l.includes("retired"))).toBe(true);
      expect(readFileSync(baselinePath, "utf8")).toBe(seededBefore);
      // Confirmed: the drop lands, .known survives with its fingerprint.
      expect(
        runScrollAudit({ out, baselinePath, tighten: true, acceptClosed: true, log: (l) => lines.push(l), warn: (l) => lines.push(l) }),
      ).toBe(0);
      const after = JSON.parse(readFileSync(baselinePath, "utf8"));
      expect(after.entries).toHaveLength(1);
      expect(after.entries[0]!.target).toBe(".known");
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });

  it("judges a clean tree green against a seeded baseline", () => {
    const out = scratchOut({ "assets/docs/style-x.css": ".known { overflow: auto; }" });
    const baselinePath = join(out, "baseline.json");
    writeFileSync(baselinePath, baselineJson({ entries: [{ kind: "css", lane: "client", target: ".known", declaration: "overflow: auto", reason: "accepted" }] }), "utf8");
    try {
      expect(runScrollAudit({ out, baselinePath, log: () => {}, warn: () => {} })).toBe(0);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });

  // MUT:M3 — the engine lane is a judgment, not a label a mutant may
  // relabel to client. Two direct pins, both red under M3:
  it("judges an engine-sheet finding with lane engine (M3 pin a)", () => {
    // MUT:M3-a — the finding's OWN lane must be engine: the sheet's name
    // is what makes it engine, so a laneOfSheet mutant that labels
    // everything client turns this fingerprint client and goes red.
    const out = scratchOut({
      "assets/docs/style-x.css": ".client-surface { overflow: auto; }",
      "assets/docs/hikari-components.css": ".engine-surface { overflow: auto; }",
    });
    const baselinePath = join(out, "baseline.json");
    writeFileSync(baselinePath, baselineJson({ entries: [{ kind: "css", lane: "client", target: ".client-surface", declaration: "overflow: auto" }] }), "utf8");
    try {
      const { findings } = auditOutDir(out, { entries: [] });
      const engine = findings.map(findingToEntry).find((e) => e.target === ".engine-surface");
      expect(engine).toEqual({ kind: "css", lane: "engine", target: ".engine-surface", declaration: "overflow: auto" });
      expect(fingerprintOf(findings.find((f) => f.target === ".engine-surface")!)).toBe("css | engine | .engine-surface | overflow: auto");
      void baselinePath;
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });

  it("nags a baseline engine entry when the engine sheet is in the input, instead of carrying it (M3 pin b)", () => {
    const out = scratchOut({ "assets/docs/hikari-components.css": ".known-engine { overflow: auto; }" });
    const baselinePath = join(out, "baseline.json");
    writeFileSync(
      baselinePath,
      baselineJson({ entries: [{ kind: "css", lane: "engine", target: ".known-engine", declaration: "overflow: auto", reason: "engine-lane accounting" }] }),
      "utf8",
    );
    const warns: string[] = [];
    const logs: string[] = [];
    try {
      const code = runScrollAudit({ out, baselinePath, log: (l) => logs.push(l), warn: (l) => warns.push(l) });
      expect(code).toBe(0);
      // Judged: the engine entry is nagged like any persistent finding…
      expect(warns.some((l) => l.includes("css | engine | .known-engine | overflow: auto"))).toBe(true);
      // …and NOT carried as unjudged: this run scanned its lane.
      expect(logs.some((l) => l.includes("carried, not judged"))).toBe(false);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });

  it("carries css entries as unjudged when the input scanned no stylesheets (HTML-only out)", () => {
    // The engine always writes assets/docs; an out whose sheet dir exists
    // but is empty (no *.css) with pages present is the HTML-only shape:
    // lanes = {pages} only, so css-lane baseline entries cannot be judged.
    const out = scratchOut({ "en/a.html": '<div class="pane">x</div>' });
    mkdirSync(join(out, "assets", "docs"), { recursive: true });
    const baselinePath = join(out, "baseline.json");
    writeFileSync(
      baselinePath,
      baselineJson({ entries: [{ kind: "css", lane: "client", target: ".gone", declaration: "overflow: auto" }] }),
      "utf8",
    );
    const logs: string[] = [];
    try {
      const code = runScrollAudit({ out, baselinePath, log: (l) => logs.push(l), warn: () => {} });
      expect(code).toBe(0);
      expect(logs.some((l) => l.includes("carried, not judged"))).toBe(true);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });

  // MUT:M-A — the pages dimension of entryJudged is load-bearing: a
  // stylesheet-only run cannot judge inline entries (no page was read), so
  // they must ride along carried-not-judged and survive a tighten. A mutant
  // that judges inline entries unconditionally deletes the accounting here.
  it("carries inline entries as unjudged when the input scanned no pages, and tighten keeps them (CSS-only sentinel)", () => {
    const out = scratchOut({ "assets/docs/style-x.css": ".known { overflow: auto; }" }); // NO pages at all
    const baselinePath = join(out, "baseline.json");
    writeFileSync(
      baselinePath,
      baselineJson({
        entries: [
          { kind: "css", lane: "client", target: ".known", declaration: "overflow: auto", reason: "accepted" },
          { kind: "inline", target: "div.pane", declaration: "overflow: auto", reason: "page inline accounting" },
        ],
      }),
      "utf8",
    );
    const logs: string[] = [];
    const warns: string[] = [];
    try {
      const code = runScrollAudit({ out, baselinePath, log: (l) => logs.push(l), warn: (l) => warns.push(l) });
      expect(code).toBe(0);
      // The css lane was scanned: its entry nags. The pages lane was not:
      // the run says it carried what it could not judge.
      expect(warns.some((l) => l.includes("css | client | .known | overflow: auto"))).toBe(true);
      expect(logs.some((l) => l.includes("carried, not judged"))).toBe(true);
      // And a tighten over this run keeps the inline accounting entry.
      expect(runScrollAudit({ out, baselinePath, tighten: true, log: () => {}, warn: () => {} })).toBe(0);
      const after = JSON.parse(readFileSync(baselinePath, "utf8")) as { entries: Array<{ target: string }> };
      expect(after.entries.map((e) => e.target)).toContain("div.pane");
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });
});

describe("the committed baseline", () => {
  // MUT:comment-drift — the script's BASELINE_COMMENT generator and the
  // committed JSON's $comment must stay byte-identical: the generator
  // rewrites $comment on every --tighten, so a drift means the committed
  // copy teaches readers a stale usage contract (the --accept-closed gate
  // shipped once with exactly this drift, caught in review round 253g).
  it("keeps the committed $comment in lockstep with the script's generator", () => {
    const baselinePath = resolve(dirname(fileURLToPath(import.meta.url)), "../../scripts/scroll-audit-baseline.json");
    const committed = JSON.parse(readFileSync(baselinePath, "utf8"));
    expect(committed.$comment).toBe(BASELINE_COMMENT);
  });


  it("exists, shape-checks, and carries the known bare surfaces with curated reasons", () => {
    const { baseline, problem } = readBaseline(BASELINE);
    expect(problem).toBeUndefined();
    const fingerprints = baseline!.entries.map(entryFingerprint);
    // The three surfaces the scroll-shell wave took over are NO LONGER
    // baselined: the diagram preview and live stage base rules are matched
    // by their exact pre-boot scroller allowlist entries, the search snippet
    // table's overflow now lives under the shell host family. Deleting any of
    // those allowlist entries puts the finding back and reds the audit gate.
    // MUT:allowlist-putback — re-adding a retired baseline entry reds the
    // not.toContain pins below (mut.md M-j2).
    expect(fingerprints).not.toContain("css | client | .lagrange-docs-search-hit-snippet table | overflow-x: auto");
    expect(fingerprints).not.toContain("css | client | .lagrange-docs-body .lg-diagram-preview | overflow: auto");
    expect(fingerprints).not.toContain("css | client | .lagrange-docs-body .lg-live-stage | overflow: auto");
    expect(allowlistedSelector(".lagrange-docs-body .lg-diagram-preview")).not.toBeNull();
    expect(allowlistedSelector(".lagrange-docs-body .lg-live-stage")).not.toBeNull();
    expect(allowlistedSelector(".lagrange-docs-snippet-scroll>table")).not.toBeNull();
    expect(fingerprints).toContain("css | client | .lagrange-docs-body pre:not(.hk-code-highlight-code) | overflow: auto");
    expect(fingerprints).toContain("css | client | .hk-scroll-container[data-axis=horizontal]>.hk-scroll-container-viewport | overflow: auto hidden");
    expect(fingerprints).toContain("css | engine | .hk-code-highlight-code | overflow-x: auto");
    // Every accepted surface states why it is accepted (R1: reasons are the
    // accounting; allowlist is no longer the place bare surfaces live).
    expect(baseline!.entries.every((e) => typeof e.reason === "string" && e.reason.length > 20)).toBe(true);
  });

  it("is what the current fixture build produces — the ratchet holds right now", () => {
    // Re-derive the CSS-side fingerprints from the actual client stylesheet
    // of the last check-ssr-bundle run, and require every one of them to sit
    // in the baseline. This is the mutation anchor in reverse: an audit rule
    // that starts MISSING surfaces (over-eager exemption) shows up here
    // before any build reds. No build on this checkout → nothing to
    // re-derive, and the committed-baseline test above still holds.
    const scratchRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../dist-docs/selfcheck");
    const cssFiles = ["lenient", "strict"]
      .flatMap((run) => (existsSync(join(scratchRoot, run, "assets", "docs")) ? readdirSync(join(scratchRoot, run, "assets", "docs")).map((name) => join(scratchRoot, run, "assets", "docs", name)) : []))
      .filter((file) => file.endsWith(".css"));
    if (cssFiles.length === 0) return;
    const found = cssFiles.flatMap((file) => cssScrollFindings(readFileSync(file, "utf8"), "style-live.css")).map(fingerprintOf);
    const { baseline } = readBaseline(BASELINE);
    const held = new Set(baseline!.entries.map(entryFingerprint));
    expect(found.filter((f) => !held.has(f))).toEqual([]);
  });
});

/** A throwaway out directory from a name→content map. */
function scratchAuditFiles(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "scroll-audit-files-"));
  for (const [name, content] of Object.entries(files)) {
    const file = join(dir, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content, "utf8");
  }
  return dir;
}

/** readBaseline against an ad-hoc string: the validator is path-bound, so
 *  the malformed-baseline behavior is exercised through a temp file — the
 *  production path, not a re-implementation. */
function withBaselineFile(text: string): ReturnType<typeof readBaseline> {
  const dir = mkdtempSync(join(tmpdir(), "scroll-audit-test-"));
  const file = join(dir, "baseline.json");
  writeFileSync(file, text, "utf8");
  try {
    return readBaseline(file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

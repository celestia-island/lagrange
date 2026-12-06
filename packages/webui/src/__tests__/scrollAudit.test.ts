// Pure-function gate for scripts/audit-scroll-areas.ts — synthetic CSS/HTML
// through the exact functions the build-time audit runs, so the rules that
// decide "may render a browser-native scrollbar" are pinned here without a
// build. The ratchet itself (baseline vs. artifacts) is exercised by
// `build:docs:all`; this file holds its LOGIC: comment stripping, the two
// managed-scrollbar fingerprints, the allowlist, fingerprints' formatting
// stability, and added/persistent/closed.
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
  ALLOWLIST,
  allowlistedClass,
  allowlistedSelector,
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
  scrollingAxes,
  selectorSegments,
  stripCssComments,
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
    expect(selectorSegments(".a:not(.b, .c), .d[e='f,g'] > .h")).toEqual([".a:not(.b, .c)", ".d[e='f,g'] > .h"]);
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

  it("exempts the generic body pre rule and hikari's own class prefixes", () => {
    expect(allowlistedSelector(".lagrange-docs-body pre:not(.hk-code-highlight-code)")).not.toBeNull();
    expect(allowlistedSelector(".hk-code-highlight-content")).not.toBeNull();
    expect(allowlistedSelector(".hi-scroll-container")).not.toBeNull();
    expect(allowlistedSelector(".s-admin-shell")).toBeNull();
  });

  it("exempts selectors nested under the search panel, not lookalikes", () => {
    expect(allowlistedSelector(".lagrange-docs-search-panel .lagrange-docs-search-list")).not.toBeNull();
    expect(allowlistedSelector(".lagrange-docs-search-hit-snippet table")).toBeNull();
  });

  it("matches element class tokens: prefix for hikari, equality for family", () => {
    expect(allowlistedClass("hk-btn")).not.toBeNull();
    expect(allowlistedClass("hi-scroll-container")).not.toBeNull();
    expect(allowlistedClass("lagrange-docs-code-scroll")).not.toBeNull();
    expect(allowlistedClass("lagrange-docs-table-scroll")).not.toBeNull();
    expect(allowlistedClass("pane")).toBeNull();
    // Every exemption must say why it exists.
    expect(ALLOWLIST.every((e) => e.reason.length > 20)).toBe(true);
  });

  it("reports an inline-styled bare element and exempts allowlisted classes", () => {
    const html = ['<div class="pane" style="overflow-y:auto">x</div>', '<div class="hk-scroll" style="overflow:auto">x</div>', "<pre style='overflow:scroll'>x</pre>"].join("\n");
    const findings = htmlScrollFindings(html, "en/a.html");
    expect(findings.map((f) => [f.target, f.declaration, f.line])).toEqual([
      ["div.pane", "overflow-y: auto", 1],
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
    const good = withBaselineFile('{"entries": [{"kind": "css", "lane": "client", "target": "t", "declaration": "d"}], "$comment": "x"}');
    expect(good.problem).toBeUndefined();
    expect(good.baseline!.entries).toHaveLength(1);
    expect(withBaselineFile("[]").problem).toBeDefined();
  });
});

describe("the committed baseline", () => {
  it("exists, shape-checks, and carries the three known bare surfaces", () => {
    const { baseline, problem } = readBaseline(BASELINE);
    expect(problem).toBeUndefined();
    const fingerprints = baseline!.entries.map(entryFingerprint);
    expect(fingerprints).toContain("css | client | .lagrange-docs-body .lg-diagram-preview | overflow: auto");
    expect(fingerprints).toContain("css | client | .lagrange-docs-body .lg-live-stage | overflow: auto");
    expect(fingerprints).toContain("css | client | .lagrange-docs-search-hit-snippet table | overflow-x: auto");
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

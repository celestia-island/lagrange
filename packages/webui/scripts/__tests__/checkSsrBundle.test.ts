// The SSR bundle self-check (`scripts/check-ssr-bundle.ts`): its pure halves
// here, and — when a build is present — the real check against the real
// bundle. `build:docs:all` ends with the same command.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  CLIENT_DIR,
  SCRATCH,
  SSR_BUNDLE,
  UNKNOWN_KEY,
  buttonPageHtml,
  checkSsrBundle,
  pkgRootOfBundleCheck,
  registeredKey,
  runBundle,
  runRecordProblems,
  selfCheckManifest,
  standInExercised,
  strictExpectation,
  verifySite,
  wasmHostsInBundle,
} from "../check-ssr-bundle.ts";
import type { BundleRun } from "../check-ssr-bundle.ts";
import type { RunReport } from "../ssr-docs.ts";
import { LIVE_TSX_FALLBACK, liveCardHtml, liveAnchor } from "../demos/live-card-fixture.ts";
import { rustKey, tsxKey } from "../demos/live-hash.ts";

const tmpDirs: string[] = [];
const tmp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "lagrange-selfcheck-"));
  tmpDirs.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
});

describe("registeredKey", () => {
  it("reads the first key of a filled registry, and null from an empty or missing one", () => {
    const root = tmp();
    expect(registeredKey(root), "missing file").toBeNull();
    const gen = join(root, "src", "docsShell");
    mkdirSync(gen, { recursive: true });
    writeFileSync(join(gen, "demos.generated.ts"), 'export const demoLoaders: Record<string, () => Promise<{ default: Component }>> = {\n};\n');
    expect(registeredKey(root), "empty registry").toBeNull();
    writeFileSync(
      join(gen, "demos.generated.ts"),
      'export const demoLoaders = {\n  "0123456789abcdef": () => import("./__demos__/0123456789abcdef.tsx"),\n  "fedcba9876543210": () => import("./__demos__/fedcba9876543210.tsx"),\n};\n',
    );
    expect(registeredKey(root)).toBe("0123456789abcdef");
  });
});

// MUT:wasm-host-scan — a WASM guest that survived into the SSR bundle does
// not fail any check below by itself: the fixture draws no WASM. It kills a
// real site's render from a worker port, long after this gate went green —
// so the scan names the file, wherever in the bundle it sits.
describe("wasmHostsInBundle", () => {
  const ssrOf = (root: string): string => join(root, ...SSR_BUNDLE.slice(0, -1));

  it("finds nothing without a bundle, or in a clean one, at any depth", () => {
    expect(wasmHostsInBundle(tmp())).toEqual([]);
    const clean = tmp();
    mkdirSync(join(ssrOf(clean), "assets"), { recursive: true });
    writeFileSync(join(ssrOf(clean), "ssr-docs.js"), 'import x from "./assets/io-abc.js";');
    writeFileSync(join(ssrOf(clean), "assets", "io-abc.js"), "export const x = 1;");
    expect(wasmHostsInBundle(clean)).toEqual([]);
  });

  it("names the script file that carries the WASI host's worker URL", () => {
    const root = tmp();
    mkdirSync(join(ssrOf(root), "assets"), { recursive: true });
    writeFileSync(join(ssrOf(root), "assets", "io-abc.js"), 'new Worker(new URL("./worker-thread.bundle.js", import.meta.url))');
    // Not a script: the client's own files are not the SSR bundle's to judge.
    writeFileSync(join(ssrOf(root), "notes.txt"), "worker-thread.bundle.js");
    expect(wasmHostsInBundle(root)).toEqual([join(...SSR_BUNDLE.slice(0, -1), "assets", "io-abc.js")]);
  });
});

/** A finished run's report with the given client-only examples. */
function report(clientOnly: string[], overrides: Partial<RunReport> = {}): RunReport {
  return { at: "now", lenient: false, pages: 2, written: 3, rendered: 1, clientOnly, clientOnlyStages: clientOnly.length, finished: true, ...overrides };
}

// MUT:client-only-from-log — the first example's expected state used to be
// read off a LOG LINE, so a renderer that printed the right words and did
// nothing passed as "client-only". The structured report is the only
// witness: a missing report is a problem, never a pass.
describe("strictExpectation", () => {
  it("expects the example injected unless the run's report lists it as client-only", () => {
    expect(strictExpectation(UNKNOWN_KEY, report([]))).toEqual({ injected: true, problems: [] });
    expect(strictExpectation(UNKNOWN_KEY, report(["aaaaaaaaaaaaaaaa"]))).toEqual({ injected: true, problems: [] });
    expect(strictExpectation(UNKNOWN_KEY, report([UNKNOWN_KEY]))).toEqual({ injected: false, problems: [] });
  });

  it("MUT:stale-report-guard — refuses to judge a report from BEFORE the client-only contract", () => {
    // A stale bundle renders fine and writes a fresh-looking report with
    // only the old three fields; the freshness gate accepts it, but the
    // report does not say anything about client-only — the guard never
    // judges such a report: it names the rebuild instead.
    // comment-gate-ok: the MUT:stale-report-guard anchor is the it() title
    // directly above this block (within ten lines); this comment restates
    // the same mutation contract for the reader, no second mutation exists.
    const stale = strictExpectation(UNKNOWN_KEY, {
      at: new Date().toISOString(),
      lenient: false,
      pages: 2,
    } as unknown as RunReport);
    expect(stale.problems[0]).toContain("predates the client-only contract");
    expect(stale.problems[0]).toContain("build:docs:all");
  });

  it("refuses to judge a run that left no report", () => {
    const expectation = strictExpectation(UNKNOWN_KEY, null);
    expect(expectation.injected).toBe(true);
    expect(expectation.problems.join("\n")).toContain("left no ssr-docs.last-run.json");
  });
});

// MUT:unfinished-record — the renderer writes its record twice (a bare
// one when it starts, the real one after its last page). A run that died in
// between must not be judged on the bare one, on any registry.
describe("runRecordProblems", () => {
  const manifest = selfCheckManifest(UNKNOWN_KEY); // three (page, language) variants
  const runOf = (r: RunReport | null, status: number | null = 0): BundleRun => ({ status, log: "", report: r });

  it("accepts a finished record that accounts for the manifest", () => {
    expect(runRecordProblems("strict", runOf(report([], { pages: 2, written: 3 })), manifest)).toEqual([]);
  });

  it("refuses the bare record a run writes before its pages", () => {
    const problems = runRecordProblems("strict", runOf(report([], { written: 0, finished: false })), manifest);
    expect(problems.join("\n")).toContain("not finished");
    expect(problems.join("\n")).toContain("wrote 0 page(s); the manifest has 3");
  });

  it("refuses a record that does not account for the manifest, even when finished", () => {
    expect(runRecordProblems("lenient", runOf(report([], { written: 2 })), manifest).join("\n")).toContain("wrote 2 page(s); the manifest has 3");
  });

  it("refuses a successful run that left no record, and does not judge a failed one", () => {
    expect(runRecordProblems("strict", runOf(null), manifest).join("\n")).toContain("left no ssr-docs.last-run.json of its own");
    expect(runRecordProblems("strict", runOf(null, 1), manifest)).toEqual([]);
  });
});

// MUT:stale-run-report — the report sits beside the bundle, so an orphan
// from another install or an earlier run could be judged in place of this
// run's. It is deleted before every spawn and refused when older than it.
describe("the run report belongs to the run", () => {
  const fake = (reportLine: string): string => {
    const dir = tmp();
    const bundle = join(dir, "fake-bundle.js");
    writeFileSync(
      bundle,
      [
        // Stand where the real renderer stands: write a report next to
        // itself, then exit 0.
        `require("node:fs").writeFileSync(__dirname + "/ssr-docs.last-run.json", JSON.stringify({ at: ${reportLine}, lenient: false, pages: 1, written: 1, rendered: 0, clientOnly: [], clientOnlyStages: 0, finished: true }));`,
        "process.exit(0);",
      ].join("\n"),
    );
    return bundle;
  };

  it("is read when the run wrote it, and refused when it predates the spawn", () => {
    const out = tmp();
    const fresh = runBundle(fake("new Date().toISOString()"), "unused-manifest.json", out, out, false);
    expect(fresh.status).toBe(0);
    expect(fresh.report?.written).toBe(1);

    const stale = runBundle(fake('"2000-01-01T00:00:00.000Z"'), "unused-manifest.json", out, out, false);
    expect(stale.status).toBe(0);
    expect(stale.report).toBeNull();
    expect(strictExpectation(UNKNOWN_KEY, stale.report).problems.join("\n")).toContain("left no ssr-docs.last-run.json of its own");
  });

  it("is deleted before the spawn, so a run that writes nothing leaves none", () => {
    const bundle = fake("new Date().toISOString()");
    const report = join(dirname(bundle), "ssr-docs.last-run.json");
    expect(existsSync(report)).toBe(false);
    expect(runBundle(bundle, "unused-manifest.json", tmp(), tmp(), false).report?.written).toBe(1);
    expect(existsSync(report)).toBe(true);
    // The next run writes no report at all: the previous one must not be
    // judged in its place.
    writeFileSync(bundle, "process.exit(0);");
    const silent = runBundle(bundle, "unused-manifest.json", tmp(), tmp(), false);
    expect(silent.status).toBe(0);
    expect(existsSync(report)).toBe(false);
    expect(silent.report).toBeNull();
  });
});

describe("standInExercised", () => {
  it("is true only when the bundle carries the stand-in chunk", () => {
    expect(standInExercised(tmp())).toBe(false);
    const root = tmp();
    mkdirSync(join(root, ...SSR_BUNDLE.slice(0, -1), "assets"), { recursive: true });
    expect(standInExercised(root)).toBe(false);
    writeFileSync(join(root, ...SSR_BUNDLE.slice(0, -1), "assets", "ssr-wasm-still-loading-DwqTtDJ5.js"), "");
    expect(standInExercised(root)).toBe(true);
  });
});

describe("the self-check manifest", () => {
  it("is the engine's shape: demo lists, a source table keyed by rustKey, redirects, a fallback entry", () => {
    const manifest = selfCheckManifest(UNKNOWN_KEY);
    expect(manifest.pages[0]!.langs.en.demos).toEqual([UNKNOWN_KEY]);
    expect(manifest.pages[0]!.langs["zh-Hans"]!.demos).toEqual([UNKNOWN_KEY]);
    expect(manifest.pages[0]!.langs.en.html.split(liveAnchor(UNKNOWN_KEY))).toHaveLength(2);
    // The table's key and its row are the same body — the SPEC's multi-line
    // source — so the row's demo id is the engine's V3 (R14', 2026-12-03:
    // keying the table off a single-line lookalike left it exercising
    // nothing).
    const SPEC_RUST = 'rsx! {\n    Button { variant: ButtonVariant::Primary, "Primary" }\n}';
    expect(Object.keys(manifest.demos!)).toEqual([rustKey(SPEC_RUST)]);
    expect(manifest.demos![rustKey(SPEC_RUST)]!.rust).toBe(SPEC_RUST);
    expect(manifest.demos![rustKey(SPEC_RUST)]!.tsx).not.toBeNull();
    expect(manifest.redirects).toEqual([
      { from: "components/layer1/button.html", to: "components/button.html" },
      { from: "guides/moved.html", to: "https://example.com/moved" },
    ]);
    expect(manifest.navs.en![0]!.children![0]!.children![1]!.fallback).toBe(true);
    expect(manifest.site.sidebarExpand).toBe("auto");
    // A complete JSON document — the bundle reads it with JSON.parse.
    expect(JSON.parse(JSON.stringify(manifest)).site.defaultLang).toBe("en");
  });

  it("gives the example page exactly one injectable stage and one Rust-only card", () => {
    const html = buttonPageHtml(tsxKey("x"));
    expect(html.match(/<!--lg-live-tsx:[0-9a-f]{16}-->/g)).toHaveLength(1);
    expect(html.match(/class="lg-live"/g)).toHaveLength(2);
    expect(html).toContain(LIVE_TSX_FALLBACK);
  });
});

/** A sidebar row as the server renders it, with its optional language tag. */
const row = (label: string, tag = ""): string =>
  `<button class="hk-menu-sidebar-row"><span class="hk-menu-label">${label}</span>${tag}</button>`;

/** A tree with everything `verifySite` expects for `key`. */
function goodTree(key: string, injected: boolean): string {
  const out = tmp();
  const write = (path: string, text: string): void => {
    mkdirSync(dirname(join(out, path)), { recursive: true });
    writeFileSync(join(out, path), text);
  };
  const stub = (map: string): string => `<!doctype html><html><head></head><body><script>var map = ${map};location.replace(pick(map, tags) || "/x");</script></body></html>`;
  const card =
    (injected
      ? liveCardHtml({ tsxKey: key, tsxStageHtml: `<div class="lg-live-demo" data-demo="${key}"><p>live</p></div>` })
      : liveCardHtml({ tsxKey: key }))
    // The Rust-only card that follows it on the page.
    + liveCardHtml({ tsxKey: null, rustHtml: '<button class="hk-btn">Primary</button>' });
  const page = (lang: string, rows: string, body: string): string =>
    `<!doctype html><html lang="${lang}"><head><link rel="stylesheet" href="/assets/docs/style-x.css"></head><body><div id="lagrange-docs-root"><nav>${rows}</nav>${body}</div><script type="application/json" id="lagrange-page-data">{}</script><script type="module" src="/assets/docs/docsMain-x.js"></script></body></html>`;
  const both = (lang: string, title: string): string => page(lang, `${row(title)}${row("Icon", '<span class="hk-menu-sidebar-badge">EN</span>')}`, card);
  write("en/components/button.html", both("en", "Button"));
  write("zh-Hans/components/button.html", both("zh-Hans", "按钮"));
  write("en/guides/intro.html", page("en", row("Intro"), "<h1>Intro</h1>"));
  write("components/button.html", stub('{"en":"/en/components/button.html"}'));
  write("guides/intro.html", stub('{"en":"/en/guides/intro.html"}'));
  write("index.html", stub("{}"));
  write("en/index.html", stub('{"en":"/en/guides/intro.html"}'));
  write("zh-Hans/index.html", stub('{"zh-Hans":"/zh-Hans/components/button.html"}'));
  write("components/layer1/button.html", stub('{"en":"/en/components/button.html","zh-Hans":"/zh-Hans/components/button.html"}'));
  write("guides/moved.html", '<meta http-equiv="refresh" content="0;url=https://example.com/moved">');
  write("assets/docs/docsMain-abc.js", "");
  write("assets/docs/style-abc.css", "");
  return out;
}

describe("verifySite", () => {
  it("accepts a complete tree, injected or kept", () => {
    expect(verifySite(goodTree(UNKNOWN_KEY, true), { key: UNKNOWN_KEY, injected: true })).toEqual([]);
    expect(verifySite(goodTree(UNKNOWN_KEY, false), { key: UNKNOWN_KEY, injected: false })).toEqual([]);
  });

  // MUT: M-red-selfcheck-bites — a verifier that never reports a problem
  // would pass any bundle. Each break below must be named.
  // MUT:ssr-anchor-residue — dropping the `anchors === 0` half of the
  // injected-branch assertion leaves this case green: a page can carry the
  // rendered example AND a leftover anchor (a silent half-injection) and
  // the self-check must refuse it, not just the missing-demo case.
  it("refuses a page that still carries an anchor beside a rendered example", () => {
    const key = UNKNOWN_KEY;
    const tree = goodTree(key, true);
    const pagePath = join(tree, "en/components/button.html");
    writeFileSync(pagePath, readFileSync(pagePath, "utf8") + `<!--lg-live-tsx:${key}-->`);
    const problems = verifySite(tree, { key, injected: true });
    expect(problems.some((problem) => problem.includes("the TSX example is injected"))).toBe(true);
  });

  it("names what a broken build is missing", () => {
    const key = UNKNOWN_KEY;
    const missingPage = goodTree(key, true);
    rmSync(join(missingPage, "zh-Hans", "components", "button.html"));
    expect(verifySite(missingPage, { key, injected: true })).toContain("zh-Hans/components/button.html written");

    const notInjected = verifySite(goodTree(key, false), { key, injected: true });
    expect(notInjected.join("\n")).toContain("the TSX example is injected");

    const keptWrong = verifySite(goodTree(key, true), { key, injected: false });
    expect(keptWrong.join("\n")).toContain("the no-JS fallback is kept whole");

    const noRedirect = goodTree(key, true);
    rmSync(join(noRedirect, "components", "layer1", "button.html"));
    expect(verifySite(noRedirect, { key, injected: true })).toContain("components/layer1/button.html: redirect stub");

    const openEverything = goodTree(key, true);
    const intro = join(openEverything, "en", "guides", "intro.html");
    writeFileSync(intro, readFileSync(intro, "utf8").replace(row("Intro"), `${row("Intro")}${row("Icon")}`));
    expect(verifySite(openEverything, { key, injected: true }).join("\n")).toContain("an unrelated folded group's row is not rendered");
  });
});

// The real thing. Skipped when this package has not been built — `pnpm test`
// runs before `build:docs:all` on a fresh checkout, and after it in the
// gate (the bundle is what `build:docs:all` leaves behind).
describe("the real SSR bundle", () => {
  const pkgRoot = pkgRootOfBundleCheck;
  const built = existsSync(join(pkgRoot, ...SSR_BUNDLE)) && existsSync(join(pkgRoot, ...CLIENT_DIR, ".vite", "manifest.json"));
  // MUT:skipif-silent — a skipped gate that reads as a passing one is the
  // exact "silent success" this whole review chain keeps finding (R15/R16).
  // This case always runs and says out loud whether the bundle was
  // exercised, so a fresh checkout can never mistake the skip for a pass.
  it("reports whether the real bundle was exercised", () => {
    if (built) {
      expect(built).toBe(true);
      return;
    }
    // eslint-disable-next-line no-console
    console.warn(
      "SKIPPED the real SSR bundle check: no dist-docs bundle present — "
        + "run the three build steps (build:demos → docs-client → docs-ssr) before trusting a green suite",
    );
    expect(built).toBe(false);
  });

  it.skipIf(!built)("passes the whole self-check", { timeout: 120_000 }, () => {
    const lines: string[] = [];
    expect(checkSsrBundle({ pkgRoot, log: (line) => lines.push(line) })).toBe(0);
    expect(lines.join("\n")).toMatch(/\b(strict run succeeds and injects|empty registry: strict run fails)/);
    expect(lines.at(-1)).toBe("check-ssr-bundle: OK");
    // The scratch tree lives inside the ignored build output.
    expect(existsSync(join(pkgRoot, ...SCRATCH))).toBe(true);
  });
});

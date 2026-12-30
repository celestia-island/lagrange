// Build-time self-check of the SSR bundle — the LAST step of
// `build:docs:all`.
//
// WHY. `build:docs:ssr` only BUNDLES `scripts/ssr-docs.ts`; the bundle is
// executed by the engine's webui lane (`lagrange build` →
// `webui_lane::run`), long after this package's gates have gone green. So
// the wiring inside the bundle — reading a manifest, rendering each page,
// injecting the TSX examples, writing the redirect stubs — had never been
// executed by anything in this package (lagrange R2' 2026-12-03: the unit
// tests call `injectLiveDemos` directly, the bundle itself was untested).
//
// WHAT. This script runs the BUILT bundle exactly the way the engine does —
//
//     node dist-docs/ssr/ssr-docs.js --manifest … --out … --client-dir …
//
// — against a hand-built manifest (SPEC §2.3) and a copy of the freshly
// built client directory, in a scratch directory under `dist-docs/`, and
// checks what it wrote:
//
//   - every (page, language) rendered with the full shell;
//   - the TSX example: INJECTED when this build's registry holds the
//     fixture's example; otherwise the strict run FAILED naming
//     lang/path/tsxKey and the lenient run kept the no-JS fallback — the
//     injection code ran either way, through the bundle;
//   - an unknown key fails strict and degrades under LAGRANGE_DOCS_LENIENT
//     (the negative control, always);
//   - flat-page, redirect, root and language-root stubs;
//   - the client assets, flattened under `assets/docs/`;
//   - no WASM guest's host in the bundle: hikari's guests must resolve to
//     the never-settling stand-in (scripts/wasm-guests.ts), because a guest
//     evaluated in Node crashes the whole run from a worker port. Scanning
//     the bundle only proves that when the site's own graph reaches a guest;
//     so the check also builds a PROBE bundle that imports every guest the
//     installed hikari carries, discovered from its install rather than
//     copied, and scans that — the gate can fail in a docs tree without a
//     single WASM example.
//
// It needs no network, no engine and no docs tree. Exit 0 = all checks pass.
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { LIVE_TSX_FALLBACK, liveCardHtml } from "./demos/live-card-fixture.ts";
import { rustKey } from "./demos/live-hash.ts";
import type { Manifest } from "../src/docsShell/template";
import type { RunReport } from "./ssr-docs.ts";

const here = dirname(fileURLToPath(import.meta.url));
export const pkgRootOfBundleCheck = resolve(here, "..");
export const SSR_BUNDLE = ["dist-docs", "ssr", "ssr-docs.js"] as const;
export const CLIENT_DIR = ["dist-docs", "client"] as const;
export const SCRATCH = ["dist-docs", "selfcheck"] as const;

/** A key no registry can hold: 2^64 − 1 in hex, not a hash anyone made. */
export const UNKNOWN_KEY = "ffffffffffffffff";
/** The SPEC §6 bodies verbatim — the fixture's ids then match the engine's
 *  (V1/V2/V3), which the single-line lookalike above does not. */
const SPEC_TSX_SOURCE = "export default () => <p>hi</p>;";
const SPEC_RUST_SOURCE = 'rsx! {\n    Button { variant: ButtonVariant::Primary, "Primary" }\n}';

/** The first example this build's registry can load, or null when the
 *  registry is empty (no `LAGRANGE_DOCS_SRC` at build time). Read off the
 *  generated module's text — it cannot be imported under plain node. */
export function registeredKey(pkgRoot: string = pkgRootOfBundleCheck): string | null {
  let text: string;
  try {
    text = readFileSync(join(pkgRoot, "src", "docsShell", "demos.generated.ts"), "utf8");
  } catch {
    return null;
  }
  return /"([0-9a-f]{16})":\s*\(\)/.exec(text)?.[1] ?? null;
}

/** The example page's body: a paired card whose TSX stage still holds the
 *  engine's anchor + no-JS copy, then a Rust-only card. */
export function buttonPageHtml(key: string): string {
  return (
    '<h1 id="button">Button</h1><p>An example page.</p>'
    + liveCardHtml({ tsxKey: key })
    + "<p>Between the cards.</p>"
    + liveCardHtml({ tsxKey: null, rustHtml: '<button class="hk-btn">Primary</button>' })
    + "<p>After the cards.</p>"
  );
}

/** A hand-built manifest in the engine's shape: two pages (one in two
 *  languages), three-level navs with one untranslated entry, a redirect
 *  into the site and one off it, a source table with a Rust-only example. */
export function selfCheckManifest(key: string): Manifest {
  const button = { title: "Button", html: buttonPageHtml(key), math: false, demos: [key] };
  const intro = { title: "Intro", html: "<h1>Intro</h1><p>Guide.</p>", math: false };
  // WHAT THIS FIXTURE IS, AND IS NOT. The manifest below hand-builds the
  // engine's shape so `verifySite` can be exercised in isolation — it is a
  // unit input for the CHECKER's logic, not a statement about the engine.
  // The engine contract lives across the boundary and is pinned there:
  // `src/webui_lane.rs`'s serialization test pins the Rust field names and
  // shapes (this fixture must be updated in the same commit when a field
  // changes), the review rounds' seam tables compare the two sides field by
  // field against real code, and the full-chain e2e (engine build →
  // ssr-docs over the REAL manifest) exercises the fields for real. A
  // manifest the engine cannot produce would pass THIS suite by design.
  return {
    site: {
      title: "Lagrange",
      description: "self-check",
      logo: null,
      base: "",
      defaultLang: "en",
      langs: [
        { code: "en", label: "English" },
        { code: "zh-Hans", label: "简体中文" },
      ],
      buildStamp: "selfcheck",
      favicon: null,
      sidebarExpand: "auto",
    },
    pages: [
      { path: "components/button.html", langs: { en: button, "zh-Hans": { ...button, title: "按钮" } } },
      { path: "guides/intro.html", langs: { en: intro } },
    ],
    navs: {
      en: [
        {
          title: "Basic Components",
          href: "",
          icon: "component",
          children: [
            {
              title: "Buttons & Actions",
              href: "",
              icon: "pointer",
              children: [
                { title: "Button", href: "components/button.html", icon: "rectangle-horizontal" },
                { title: "Icon", href: "/en/components/icon.html", fallback: true },
              ],
            },
          ],
        },
        { title: "Guides", href: "", icon: "book-open", children: [{ title: "Intro", href: "guides/intro.html" }] },
      ],
      "zh-Hans": [
        {
          title: "基础组件",
          href: "",
          icon: "component",
          children: [
            {
              title: "按钮与操作",
              href: "",
              icon: "pointer",
              children: [
                { title: "按钮", href: "components/button.html", icon: "rectangle-horizontal" },
                { title: "Icon", href: "/en/components/icon.html", fallback: true },
              ],
            },
          ],
        },
        { title: "指南", href: "", icon: "book-open", children: [{ title: "简介", href: "guides/intro.html" }] },
      ],
    },
    // ONE real TSX source row. Without it `explainMissingDemo` can only say
    // "no example sources to compare against" — the empty-table branch is
    // what let the advice WIRING survive a whole-branch mutation (R14',
    // 2026-12-03). This row never matches the fixture's key, so it exercises
    // the "no source hashes to this key" branch, which still proves the call
    // site ran. It is also the row the rust-only card's id derives from.
    demos: {
      [rustKey(SPEC_RUST_SOURCE)]: {
        tsx: SPEC_TSX_SOURCE,
        rust: SPEC_RUST_SOURCE,
        rustHtml: '<button class="hk-btn">Primary</button>',
      },
    },
    redirects: [
      { from: "components/layer1/button.html", to: "components/button.html" },
      { from: "guides/moved.html", to: "https://example.com/moved" },
    ],
  };
}

export interface BundleRun {
  status: number | null;
  log: string;
  /** The run report the bundle wrote for THIS run, or null when it exited
   *  non-zero or left none. */
  report: RunReport | null;
}

/**
 * The script files of the SSR bundle that still carry a WASM guest's host.
 *
 * `@bytecodealliance/preview2-shim`'s Node side answers a guest's first
 * cli/clocks call by spawning a sync worker from `new URL("./worker-thread.bundle.js", …)`;
 * under the bundler that URL names a file which is never emitted, and the
 * worker's death is rethrown on a port's next tick — outside every
 * try/catch in the renderer. The literal is code, so it survives
 * minification; with the guests resolved to the stand-in nothing imports
 * the shim and no file contains it.
 */
export function wasmHostsInBundle(pkgRoot: string = pkgRootOfBundleCheck): string[] {
  const ssr = join(pkgRoot, ...SSR_BUNDLE.slice(0, -1));
  const offending: string[] = [];
  const walk = (dir: string): void => {
    // Symlinks are not followed: the bundle is a build output, and a link
    // out of it (a linked dependency, a cycle) is not the bundle's to judge.
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const file = join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (entry.isFile() && entry.name.endsWith(".js") && readFileSync(file, "utf8").includes("worker-thread.bundle.js")) {
        offending.push(file.slice(pkgRoot.length + 1));
      }
    }
  };
  if (existsSync(ssr)) walk(ssr);
  return offending;
}

/** The chunk every guest resolves to under the stand-in — emitted once the
 *  bundle's graph reaches a guest import site at all. Its ABSENCE means
 *  this build reaches no guest, so the WASM guard is not exercised here. */
const STAND_IN_CHUNK = /^ssr-wasm-still-loading-[\w-]+\.js$/;
/** The stand-in's body as the built chunk carries it (types stripped):
 *  the line that never settles. */
const STAND_IN_SOURCE = "await new Promise(() => {});";

/** Whether the built SSR bundle contains the stand-in chunk. */
export function standInExercised(pkgRoot: string = pkgRootOfBundleCheck): boolean {
  const assets = join(pkgRoot, ...SSR_BUNDLE.slice(0, -1), "assets");
  return existsSync(assets) && readdirSync(assets).some((name) => STAND_IN_CHUNK.test(name));
}

/** Every script file under a directory that carries a text, at any depth;
 *  symlinks are not followed (same rule as the bundle scan). */
function scriptsCarrying(root: string, needle: string): string[] {
  const hits: string[] = [];
  if (!existsSync(root)) return hits;
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const file = join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (entry.isFile() && entry.name.endsWith(".js") && readFileSync(file, "utf8").includes(needle)) hits.push(file);
    }
  };
  walk(root);
  return hits;
}

/** Where hikari's guests live in this install: `src/wasm/<kind>/hikari_wasm_<kind>.js`. */
const GUEST_ROOT = ["node_modules", "@celestia-island", "hikari", "src", "wasm"];

/**
 * The guest modules the installed hikari carries, by absolute path — read
 * from the install, never copied into this file, so a new guest kind is
 * probed by the next run without anyone remembering to add it.
 */
export function installedGuests(pkgRoot: string = pkgRootOfBundleCheck): string[] {
  const root = join(pkgRoot, ...GUEST_ROOT);
  if (!existsSync(root)) return [];
  const guests: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const file = join(root, entry.name, `hikari_wasm_${entry.name}.js`);
    if (existsSync(file)) guests.push(file);
  }
  return guests.sort();
}

/**
 * Build a bundle that imports every installed guest through the real vite
 * config in docs-ssr mode, and return the files of that bundle which still
 * carry the WASI host's worker URL — empty when every guest resolved to the
 * stand-in. This is the half of the WASM guard the site's own bundle cannot
 * show: with no guest in the site's graph the scan above has nothing to
 * find, and only this probe can fail.
 */
export function probeGuests(pkgRoot: string, scratch: string, log: (line: string) => void): { guests: string[]; hosts: string[]; problems: string[] } {
  const guests = installedGuests(pkgRoot);
  if (guests.length === 0) {
    return { guests, hosts: [], problems: [`no guest found under ${join(...GUEST_ROOT)} of the installed hikari — the probe has nothing to map`] };
  }
  const dir = join(scratch, "guest-probe");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const entry = join(dir, "probe.ts");
  // Literal specifiers, one dynamic import per guest: vite analyses each
  // statically, which is exactly the path the plugin intercepts.
  const imports = guests.map((guest) => `  import(${JSON.stringify(relative(dir, guest).split("\\").join("/"))}),`);
  writeFileSync(entry, [
    "// Generated by scripts/check-ssr-bundle.ts — the guest stand-in probe.",
    "// Each import below is what a hikari loader does lazily; under the",
    "// docs-ssr plugin every one must resolve to the never-settling stand-in.",
    "const loads = [",
    ...imports,
    "];",
    "void loads;",
    "",
  ].join("\n"));
  const vite = join(dirname(createRequire(import.meta.url).resolve("vite/package.json")), "bin", "vite.js");
  const out = join(dir, "dist");
  const built = spawnSync(process.execPath, [vite, "build", "--mode", "docs-ssr", "--ssr", entry, "--outDir", out, "--emptyOutDir"], {
    cwd: pkgRoot,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (built.status !== 0) {
    return { guests, hosts: [], problems: [`the guest probe did not build (exit ${built.status}): ${(built.stderr ?? "").trim().split("\n").slice(-3).join(" | ")}`] };
  }
  const hosts = scriptsCarrying(out, "worker-thread.bundle.js").map((file) => relative(pkgRoot, file));
  const problems: string[] = [];
  // The stand-in chunk carries its one line verbatim; the site bundle's
  // name test does not apply here, where vite nests chunks under assets/.
  if (scriptsCarrying(out, STAND_IN_SOURCE).length === 0) {
    problems.push("the guest probe bundle has no stand-in chunk — the plugin mapped nothing");
  }
  if (hosts.length > 0) {
    problems.push(`the guest probe bundle carries the WASI host: ${hosts.join(", ")}`);
  }
  if (problems.length === 0) log(`  · guest probe: ${guests.length} guest(s) from the install, each mapped to the stand-in`);
  return { guests, hosts, problems };
}

/** The run report `ssr-docs.ts` writes beside its bundle. Read only for a
 *  run that exited 0 AND was written by that run: the report is deleted
 *  before every spawn and its `at` must not predate the spawn, so a record
 *  orphaned by another install or an earlier run can never be judged. */
const RUN_REPORT = "ssr-docs.last-run.json";

export interface StrictExpectation {
  /** Whether the fixture's example is expected as injected markup. */
  injected: boolean;
  problems: string[];
}

/**
 * Whether a run that exited 0 left a record of itself that accounts for
 * the manifest: present, finished, and naming every (page, language) it
 * was given. The check consumes this for EVERY run, not only the one whose
 * first example is judged — otherwise a renderer that stops writing its
 * record (or its pages) passes on a site whose registry happens to be
 * empty. Failed runs are judged by their message instead.
 */
export function runRecordProblems(name: string, run: BundleRun, manifest: Manifest): string[] {
  if (run.status !== 0) return [];
  if (run.report === null) return [`${name} run left no ${RUN_REPORT} of its own`];
  const expected = manifest.pages.reduce((count, page) => count + Object.keys(page.langs).length, 0);
  const problems: string[] = [];
  if (run.report.finished !== true) {
    problems.push(`${name} run's record is not finished — the renderer marks it so only after its last page`);
  }
  if (run.report.written !== expected) {
    problems.push(`${name} run wrote ${run.report.written} page(s); the manifest has ${expected}`);
  }
  return problems;
}

/**
 * What the strict run says about the registry's first example: injected,
 * or client-only (the stage keeps its fallback by design). Judged on the
 * run's structured report, never on a log line: a report the run did not
 * write is a problem in itself, so a renderer that prints the right words
 * and does nothing cannot pass as "client-only".
 */
export function strictExpectation(key: string, report: RunReport | null): StrictExpectation {
  if (report === null) return { injected: true, problems: [`the strict run left no ${RUN_REPORT} of its own beside the bundle`] };
  // A report without the client-only contract is a STALE BUNDLE's output —
  // written before the contract existed and fresh enough (the run just
  // happened) to pass the age gate. Judge nothing from it: the operator
  // rebuilds the bundle and re-runs.
  if (!Array.isArray(report.clientOnly)) {
    return {
      injected: true,
      problems: [
        `the ${RUN_REPORT} predates the client-only contract — this bundle was built from older sources; rebuild it (pnpm --dir packages/webui build:docs:all) and re-run the check`,
      ],
    };
  }
  return { injected: !report.clientOnly.includes(key), problems: [] };
}

/** The engine's own command line (`webui_lane::run`), verbatim. */
export function runBundle(ssrBundle: string, manifestFile: string, out: string, clientDir: string, lenient: boolean): BundleRun {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined && name !== "LAGRANGE_DOCS_LENIENT") env[name] = value;
  }
  if (lenient) env.LAGRANGE_DOCS_LENIENT = "1";
  // A stale report must not survive into this run's judgement: deleted
  // first, and below refused unless it is younger than this spawn.
  const reportPath = join(dirname(ssrBundle), RUN_REPORT);
  rmSync(reportPath, { force: true });
  const startedAt = Date.now();
  const result = spawnSync(
    process.execPath,
    [ssrBundle, "--manifest", manifestFile, "--out", out, "--client-dir", clientDir],
    { encoding: "utf8", env, maxBuffer: 64 * 1024 * 1024 },
  );
  const log = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  if (result.status !== 0) return { status: result.status, log, report: null };
  let report: RunReport | null = null;
  try {
    const parsed = JSON.parse(readFileSync(reportPath, "utf8")) as RunReport;
    // The renderer stamps `at` when it starts; a record older than this
    // spawn was not written by it (same-machine clock, one second of slack).
    if (typeof parsed.at === "string" && Date.parse(parsed.at) >= startedAt - 1000) report = parsed;
  } catch {
    report = null;
  }
  return { status: result.status, log, report };
}

export type Problem = string;

function read(out: string, ...parts: string[]): string | null {
  const file = join(out, ...parts);
  return existsSync(file) ? readFileSync(file, "utf8") : null;
}

/** Everything a complete build of the fixture site must have written. The
 *  example's expected state is passed in: injected (this build can load
 *  it) or kept (the registry is empty and the run was lenient). */
export function verifySite(out: string, expected: { key: string; injected: boolean }): Problem[] {
  const problems: Problem[] = [];
  const need = (label: string, ok: boolean, detail?: string): void => {
    if (!ok) problems.push(detail ? `${label}: ${detail}` : `${label}`);
  };

  // ── pages, one file per (page, language), full shell ─────────────────
  const pages: [lang: string, path: string, title: string, chain: string, folded: string][] = [
    ["en", "components/button.html", "Button", "Button", "Intro"],
    ["zh-Hans", "components/button.html", "按钮", "按钮", "简介"],
    ["en", "guides/intro.html", "Intro", "Intro", "Icon"],
  ];
  for (const [lang, path, title, chain, folded] of pages) {
    const html = read(out, lang, path);
    need(`${lang}/${path} written`, html !== null);
    if (html === null) continue;
    need(`${lang}/${path}: document shell`, html.startsWith("<!doctype html>") && html.includes(`<html lang="${lang}">`));
    need(`${lang}/${path}: hydration mount + payload`, html.includes('<div id="lagrange-docs-root">') && html.includes('id="lagrange-page-data"'));
    need(`${lang}/${path}: client entry linked`, /<script type="module" src="\/assets\/docs\/[^"]+\.js">/.test(html));
    need(`${lang}/${path}: stylesheet linked`, /<link rel="stylesheet" href="\/assets\/docs\/[^"]+\.css">/.test(html));
    // "auto" sidebar, server-rendered: the current page's chain is open and
    // the other top-level group is folded (its rows are not in the markup).
    need(`${lang}/${path}: the current page's row is in the sidebar`, html.includes(`>${title}</span>`));
    need(`${lang}/${path}: an unrelated folded group's row is not rendered`, !html.includes(`>${folded}</span>`));
    // The untranslated entry (a child of "Basic Components") carries its
    // language tag wherever its group is open; on the guide page that
    // whole group is folded, so the row — tag and all — is not rendered.
    if (path === "components/button.html") {
      need(`${lang}/${path}: fallback row tag`, html.includes('hk-menu-sidebar-badge">EN</span>'));
    } else {
      need(`${lang}/${path}: a folded fallback row shows no tag`, !html.includes("hk-menu-sidebar-badge"));
    }
  }

  // ── the example ─────────────────────────────────────────────────────
  for (const lang of ["en", "zh-Hans"]) {
    const html = read(out, lang, "components/button.html");
    if (html === null) continue;
    const anchors = (html.match(/<!--lg-live-tsx:[0-9a-f]{16}-->/g) ?? []).length;
    const injected = html.includes(`class="lg-live-demo" data-demo="${expected.key}"`);
    if (expected.injected) {
      need(`${lang}/components/button.html: the TSX example is injected`, injected && anchors === 0);
      need(`${lang}/components/button.html: no no-JS copy beside a rendered example`, !html.includes(LIVE_TSX_FALLBACK));
    } else {
      need(`${lang}/components/button.html: the no-JS fallback is kept whole`, anchors === 1 && html.includes(LIVE_TSX_FALLBACK) && !injected);
    }
    // The Rust-only card needs no injection.
    need(`${lang}/components/button.html: the Rust-only card`, html.includes('data-live="7f096bcfabbb70bb"') && html.includes("hk-btn"));
  }

  // ── stubs ───────────────────────────────────────────────────────────
  const isStub = (text: string | null): boolean => text !== null && text.includes("location.replace(pick(map, tags)");
  for (const flat of ["components/button.html", "guides/intro.html", "index.html", "en/index.html", "zh-Hans/index.html"]) {
    need(`${flat}: language-negotiated stub`, isStub(read(out, ...flat.split("/"))));
  }
  const redirect = read(out, "components", "layer1", "button.html");
  need("components/layer1/button.html: redirect stub", isStub(redirect));
  need("redirect negotiates over the TARGET's languages", redirect?.includes('"/en/components/button.html"') === true && redirect?.includes('"/zh-Hans/components/button.html"') === true);
  // A `from` that is a real page is skipped: that path is the flat stub
  // of the page, not a redirect.
  const offSite = read(out, "guides", "moved.html");
  need("guides/moved.html: off-site redirect", offSite?.includes('content="0;url=https://example.com/moved"') === true);

  // ── assets, flattened ───────────────────────────────────────────────
  const assets = join(out, "assets", "docs");
  const files: string[] = existsSync(assets) ? readdirSync(assets) : [];
  need("assets/docs/: entry script", files.some((f) => /^docsMain-[\w-]+\.js$/.test(f)), files.join(", "));
  need("assets/docs/: merged stylesheet", files.some((f) => /\.css$/.test(f)), files.join(", "));
  need("assets/docs/: nothing nested (flattened)", !files.some((f) => f.endsWith(".json") || f.includes("/")), files.join(", "));
  return problems;
}

export interface CheckOptions {
  pkgRoot?: string;
  log?: (line: string) => void;
}

/** Run the whole check against this package's current build. */
export function checkSsrBundle(opts: CheckOptions = {}): number {
  const log = opts.log ?? ((line: string) => console.log(line));
  const pkgRoot = opts.pkgRoot ?? pkgRootOfBundleCheck;
  const bundle = join(pkgRoot, ...SSR_BUNDLE);
  const client = join(pkgRoot, ...CLIENT_DIR);
  if (!existsSync(bundle) || !existsSync(join(client, ".vite", "manifest.json"))) {
    log("check-ssr-bundle: no build to check — run `pnpm build:docs` and `pnpm build:docs:ssr` first");
    return 1;
  }
  const scratch = join(pkgRoot, ...SCRATCH);
  // The scratch tree is this check's own, inside the ignored build output.
  rmSync(scratch, { recursive: true, force: true });
  mkdirSync(scratch, { recursive: true });
  const clientCopy = join(scratch, "client");
  const manifestDir = join(scratch, "manifest");
  mkdirSync(clientCopy, { recursive: true });
  mkdirSync(manifestDir, { recursive: true });
  // A copy: the bundle copies `<client-dir>/assets` into its output, and the
  // real client directory stays exactly as the build left it.
  cpSync(client, clientCopy, { recursive: true });

  const key = registeredKey(pkgRoot);
  log(`check-ssr-bundle: ${key ? `registry holds an example (${key})` : "EMPTY registry (no docs tree at build time)"}`);
  let failed = 0;
  const report = (label: string, problems: Problem[]): void => {
    if (problems.length === 0) {
      log(`  ✓ ${label}`);
      return;
    }
    failed += problems.length;
    log(`  ✗ ${label}`);
    for (const problem of problems) log(`      ${problem}`);
  };

  const records: [string, BundleRun, Manifest][] = [];
  const run = (name: string, manifest: Manifest, lenient: boolean): { out: string; run: BundleRun } => {
    const manifestFile = join(manifestDir, `${name}.json`);
    writeFileSync(manifestFile, JSON.stringify(manifest), "utf8");
    const out = join(scratch, name);
    const result = runBundle(bundle, manifestFile, out, clientCopy, lenient);
    records.push([name, result, manifest]);
    return { out, run: result };
  };

  // ── 0. the bundle's own shape ───────────────────────────────────────
  // Before anything is run: a guest that survived into the bundle would
  // not fail a check here by itself (the fixture draws no WASM), it would
  // kill a real site's render long after this gate went green.
  report("the bundle carries no WASM guest's host", wasmHostsInBundle(pkgRoot));
  // Said out loud, so a green line above is never mistaken for proof the
  // stand-in did something. Without the stand-in chunk this build proves
  // nothing about the mapping: either its graph reaches no guest at all (a
  // docs tree without WASM examples), or the mapping is broken — in which
  // case the host scan above is the verdict. The mapping itself is pinned
  // by scripts/__tests__/wasmGuests.test.ts.
  log(
    standInExercised(pkgRoot)
      ? "  · the stand-in chunk is in this bundle: its graph reaches a guest, so the line above proves the mapping"
      : "  · NOT EXERCISED above: no stand-in chunk in this bundle (no guest reachable, or the mapping is broken — the host scan above is the verdict)",
  );
  // The half that does not depend on the site: a bundle that imports every
  // installed guest through the same plugin and config.
  report("every guest of the installed hikari maps to the stand-in", probeGuests(pkgRoot, scratch, log).problems);

  // ── 1. the fixture site, with this build's registry ──────────────────
  const strict = run("strict", selfCheckManifest(key ?? UNKNOWN_KEY), false);
  // With an empty registry the fixture's key IS the unknown key, and the
  // lenient run below is the negative control's other half.
  const lenient = key === null ? run("lenient", selfCheckManifest(UNKNOWN_KEY), true) : null;
  if (key !== null) {
    // The registry's first example is whatever the docs tree offers: one
    // that needs a browser is client-only, and then the no-JS fallback kept
    // whole IS the correct page. The run's own report says which — read
    // after a successful run, judged by `strictExpectation`.
    const expectation = strictExpectation(key, strict.run.report);
    report(
      expectation.injected ? "strict run succeeds and injects the registered example" : "strict run succeeds; the registered example is client-only",
      strict.run.status === 0 ? [...expectation.problems, ...verifySite(strict.out, { key, injected: expectation.injected })] : [`the bundle exited ${strict.run.status}`, strict.run.log.trim()],
    );
  } else {
    // Nothing to inject with: the strict run must FAIL, naming the
    // coordinates — and the lenient run must write the whole site.
    const named = strict.run.log.includes(`live example ${UNKNOWN_KEY} on en/components/button.html is not in the demo registry`);
    report("empty registry: strict run fails, naming lang/path/tsxKey", strict.run.status !== 0 && named ? [] : [`exit ${strict.run.status}`, strict.run.log.trim()]);
    report(
      "empty registry: lenient run writes the site, example kept as no-JS fallback",
      lenient?.run.status === 0 ? verifySite(lenient.out, { key: UNKNOWN_KEY, injected: false }) : [`the bundle exited ${lenient?.run.status}`, lenient?.run.log.trim() ?? ""],
    );
  }

  // ── 2. the negative control, whatever the registry holds ────────────
  // A key no registry can hold: strict fails with the three coordinates,
  // lenient keeps the fallback and still writes every page. With an empty
  // registry the two runs above ARE this case and are not repeated.
  const unknownStrict = key === null ? strict : run("unknown-strict", selfCheckManifest(UNKNOWN_KEY), false);
  const unknownNamed = unknownStrict.run.log.includes(`live example ${UNKNOWN_KEY} on en/components/button.html is not in the demo registry`);
  report("unknown key: strict run fails, naming lang/path/tsxKey", unknownStrict.run.status !== 0 && unknownNamed ? [] : [`exit ${unknownStrict.run.status}`, unknownStrict.run.log.trim()]);
  // MUT:explain-wiring — the advice gate lives in `explainLiveDemoError`,
  // and a whole-branch mutation of its CALL SITE (`ssr-docs.ts`'s catch)
  // survived every other check (R14'): the strict log is the one place the
  // operator reads that advice, so assert it here. A manifest carrying no
  // TWO branches only, and the fixture's row is what selects which one runs:
  // the demos table carries ONE row with a non-null `tsx`, so the comparator
  // has a source to walk and lands on "no example source in the manifest
  // hashes to this key"; null that row and it lands on the empty-table
  // wording instead. Only the first proves the call site ran with real
  // sources, so the alternation accepts the first two sentences and rejects
  // the empty-table one (R15, 2026-12-03: the old three-way alternation
  // accepted it, so the assertion's name overclaimed by one notch — nulling
  // the row now turns this red, which is the discriminating mutation).
  // The positive "carries this example's source" arm is unreachable here by
  // construction: it needs a source whose hash EQUALS the missing key, and
  // `ffffffffffffffff` is not any hash.
  const adviceRe = /ssr-docs: (the manifest carries this example's source|no example source in the manifest hashes)/;
  report(
    "unknown key: strict run names the advice its kind routes to",
    adviceRe.test(unknownStrict.run.log) ? [] : ["the docs-tree advice is missing from the strict error", unknownStrict.run.log.trim()],
  );
  const unknownLenient = lenient ?? run("unknown-lenient", selfCheckManifest(UNKNOWN_KEY), true);
  report(
    "unknown key: lenient run keeps the fallback and still writes the site",
    unknownLenient.run.status === 0 ? verifySite(unknownLenient.out, { key: UNKNOWN_KEY, injected: false }) : [`the bundle exited ${unknownLenient.run.status}`, unknownLenient.run.log.trim()],
  );

  // Last, over every run above: each successful one left a finished record
  // that accounts for the manifest it was given.
  report(
    "every successful run left a finished record of the pages it wrote",
    records.flatMap(([name, result, manifest]) => runRecordProblems(name, result, manifest)),
  );

  log(failed === 0 ? "check-ssr-bundle: OK" : `check-ssr-bundle: ${failed} problem(s)`);
  return failed === 0 ? 0 : 1;
}

// Self-execute only as a script: the test file imports the helpers.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exitCode = checkSsrBundle();
}

// Freeze / re-verify the ENGINE fence parity fixtures, and check the TSX
// key seam against a real lagrange binary.
//
// WHY. A demo's identity is the hash of its fence BODY, and two scanners
// read that body: the Rust block scanner (`src/markdown/parser.rs`) for the
// manifest, and this package's line-for-line port
// (`demos/markdown-fences.ts`) for the client registry. The port's unit test
// compares against FROZEN ENGINE OUTPUT (`__fixtures__/engine-fences.json`).
// This tool is how that file is produced and how it is re-checked whenever
// either side changes — the engine's parser, or its live-demo manifest.
//
// Usage (from this package's directory; only `--write` touches the tree,
// and only the one JSON file):
//
//   node scripts/demos/freeze-engine-fences.ts --lagrange <lagrange-binary> [--write] [--tsx-seam]
//
//   1. PARITY (always) — builds the three fixture pages with the given
//      binary in a throwaway directory and compares every code block's
//      exact source with what the Node scanner reads off the same markdown.
//      Any difference: exit 1.
//   2. --write — rewrites `engine-fences.json` from the binary's output,
//      with provenance (binary version, date, per-input digests). For a
//      deliberate parser change: the parity unit test then stays red until
//      the Node port is updated to match. The exit code still reports
//      whether engine and Node agree right now.
//   3. --tsx-seam — builds a page of `hikari tsx` fences and compares the
//      keys the ENGINE publishes (each card's anchor in the markup, the
//      page's `demos` list in docs-manifest.json) with the Node `tsxKey`s,
//      and re-hashes every source in the manifest's `demos` table. This is
//      the end-to-end check of SPEC §2.1 / §2.3. A binary from before the
//      live-demo manifest has nothing to compare: exit 2.
//
// The fixture pages are rebuilt byte for byte — the CRLF one from
// `crlf.lf.md`, exactly as the unit test re-creates it.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { liveFenceKind, liveFenceSource, scanFences } from "./markdown-fences.ts";
import { rustKey, tsxKey } from "./live-hash.ts";

const here = dirname(fileURLToPath(import.meta.url));
export const FIXTURES_DIR = resolve(here, "__fixtures__");
export const FROZEN_FILE = join(FIXTURES_DIR, "engine-fences.json");

/** The fixture pages by docs-tree path. `crlf.md` is rebuilt from its LF
 *  twin — a BOM, then CRLF everywhere: the bytes the unit test feeds the
 *  scanner. */
export function fixtureSources(fixturesDir: string = FIXTURES_DIR): Record<string, string> {
  const lf = readFileSync(join(fixturesDir, "crlf.lf.md"), "utf8");
  return {
    "cases.md": readFileSync(join(fixturesDir, "cases.md"), "utf8"),
    "crlf.md": `\uFEFF${lf.replace(/\n/g, "\r\n")}`,
    "more.md": readFileSync(join(fixturesDir, "more.md"), "utf8"),
  };
}

/** The minimum a docs tree needs to build at all. */
const SITE_TOML = [
  "[site]",
  'title = "Parity"',
  'description = "engine fence parity probe"',
  "[languages]",
  'default = "en"',
  'order = ["en"]',
  "",
].join("\n");

/** Write a throwaway docs tree of `pages` under `root` and return `src`. */
export function writeSite(root: string, pages: Record<string, string>): string {
  const src = join(root, "src");
  mkdirSync(join(src, "en"), { recursive: true });
  writeFileSync(join(src, "lagrange.toml"), SITE_TOML, "utf8");
  const rows = Object.keys(pages).map((file) => `- [${file.replace(/\.md$/, "")}](${file})`);
  writeFileSync(join(src, "en", "SUMMARY.md"), `${rows.join("\n")}\n`, "utf8");
  for (const [file, text] of Object.entries(pages)) {
    writeFileSync(join(src, "en", file), text, "utf8");
  }
  return src;
}

/** Run `lagrange build` on `src` with `cwd` as the working directory (a
 *  scratch tree: the binary finds no `packages/webui` there, so only its
 *  own lane runs). `skipLive` is the legacy "do not render live blocks"
 *  switch — right for plain code fences, wrong for the seam page. */
export function runLagrange(
  binary: string,
  src: string,
  out: string,
  cwd: string,
  skipLive: boolean,
): { status: number | null; log: string } {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined && name !== "LAGRANGE_SKIP_LIVE") env[name] = value;
  }
  if (skipLive) env.LAGRANGE_SKIP_LIVE = "1";
  // The webui hand-off would look for a bundle next to the cwd; there is none.
  env.LAGRANGE_WEBUI_DIR = join(cwd, "no-webui-here");
  const result = spawnSync(binary, ["build", "--src", src, "--out", out], {
    cwd,
    env,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  return { status: result.status, log: `${result.stdout ?? ""}${result.stderr ?? ""}` };
}

function unescapeHtml(text: string): string {
  return text
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

/**
 * Every code block's exact source out of a built page, in document order.
 *
 * Two renderer generations. Until lagrange 0.3.9 the fenced code card's copy
 * button carried the raw source in `data-copy` — exact bytes, HTML-escaped.
 * Since #191/#199 the button is the family IconButton with no payload and
 * the source is the highlighted `<pre><code>` body, recovered here by
 * dropping the highlight spans. That second path is exact for every source
 * that does not start with a newline (an HTML parser drops one newline right
 * after `<pre>`); every fixture block starts with text.
 */
export function extractCodeBlocks(html: string): string[] {
  const payloads: string[] = [];
  for (const match of html.matchAll(/ data-copy="(.*?)"/gs)) payloads.push(unescapeHtml(match[1]!));
  if (payloads.length > 0) return payloads;
  const bodies: string[] = [];
  for (const match of html.matchAll(
    /<pre class="hk-code-highlight-code[^"]*"[^>]*>\s*<code[^>]*>([\s\S]*?)<\/code><\/pre>/g,
  )) {
    bodies.push(unescapeHtml(match[1]!.replace(/<[^>]+>/g, "")));
  }
  return bodies;
}

/** A human-readable description of where two source lists differ, or null. */
export function firstDifference(engine: readonly string[], node: readonly string[]): string | null {
  if (engine.length !== node.length) {
    return `${engine.length} code block(s) in the build, ${node.length} in the Node scan`;
  }
  for (let i = 0; i < engine.length; i += 1) {
    if (engine[i] !== node[i]) {
      return `block #${i + 1} differs\n      engine: ${JSON.stringify(engine[i])}\n      node:   ${JSON.stringify(node[i])}`;
    }
  }
  return null;
}

// ── the TSX key seam ───────────────────────────────────────────────────────

/** A page of `hikari tsx` fences in the shapes that made two scanners
 *  diverge before: plain, in a tight and a loose list item, two list levels
 *  deep, in a block quote, with trailing blank lines, with the compat info
 *  string, and one left unterminated. A paragraph between each, so no two
 *  fences pair up into one card. The body is what gets hashed. */
export const SEAM_PAGE = [
  "# Seam",
  "",
  "```hikari tsx",
  "export default () => <p>plain</p>;",
  "```",
  "",
  "Between.",
  "",
  "- item",
  "",
  "  ```hikari tsx",
  "  export default () => <p>in a tight list item</p>;",
  "  ```",
  "",
  "Between.",
  "",
  "- first",
  "",
  "- second",
  "",
  "  ```hikari tsx",
  "  export default () => <p>in a loose list item</p>;",
  "  ```",
  "",
  "Between.",
  "",
  "- outer",
  "  - inner",
  "",
  "    ```hikari tsx",
  "    export default () => <p>two list levels deep</p>;",
  "    ```",
  "",
  "Between.",
  "",
  "> quoted",
  ">",
  "> ```hikari tsx",
  "> export default () => <p>in a block quote</p>;",
  "> ```",
  "",
  "Between.",
  "",
  "```hikari tsx",
  "export default () => <p>trailing blanks</p>;",
  "",
  "",
  "   ",
  "```",
  "",
  "Between.",
  "",
  "```hikari:tsx",
  'import { ref } from "vue";',
  "export default () => <p>compat info string</p>;",
  "```",
  "",
  "Between.",
  "",
  "```hikari tsx",
  "export default () => <p>never closed</p>",
].join("\n");

/** `SEAM_PAGE` as a CRLF file with a BOM — the same examples, other bytes. */
export const SEAM_PAGE_CRLF = `\uFEFF${SEAM_PAGE.replace(/\n/g, "\r\n")}`;

/** The `tsxKey`s a page's markup carries, in document order, repeats kept.
 *
 *  The legacy lane embeds the page a SECOND time — the hydration payload
 *  (`window.__LAGRANGE_PAGE__`) carries the same HTML inside a `<script>`
 *  JSON string, anchors included. Those are not markup: strip script blocks
 *  before counting, or every anchor doubles and the seam report lies (the
 *  first real run, 2026-12-03, "DIFFER"ed exactly this way — the manifest
 *  half, which parses JSON, was right all along). */
export function anchorKeys(html: string): string[] {
  const markup = html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, "");
  return [...markup.matchAll(/<!--lg-live-tsx:([0-9a-f]{16})-->/g)].map((match) => match[1]!);
}

/** The `tsxKey`s the Node scanner derives from the same markdown. */
export function nodeTsxKeys(markdown: string): string[] {
  return scanFences(markdown)
    .filter((fence) => liveFenceKind(fence.info) === "tsx")
    .map((fence) => tsxKey(liveFenceSource(fence.code)));
}

/** The fields of docs-manifest.json this check reads (SPEC §2.3). */
export interface ManifestLike {
  pages?: { path: string; langs?: Record<string, { demos?: string[] }> }[];
  demos?: Record<string, { tsx?: string | null; rust?: string | null; rustHtml?: string | null }>;
}

export interface SeamPage {
  markdown: string;
  /** The page's path in the build (`seam.html`) — its manifest key. */
  path: string;
  /** The built page's HTML. */
  html: string;
  label: string;
}

export interface SeamReport {
  /** False when something was comparable and disagreed. */
  ok: boolean;
  /** False when the binary predates the live-demo manifest. */
  comparable: boolean;
  lines: string[];
}

/** Compare, per page, the anchors in the markup and the manifest's `demos`
 *  list with the Node keys; then re-hash every source the manifest's
 *  `demos` table carries. */
export function seamReport(pages: SeamPage[], manifest: ManifestLike): SeamReport {
  const lines: string[] = [];
  let ok = true;
  let comparable = false;
  const everyKey = new Set(pages.flatMap((page) => nodeTsxKeys(page.markdown)));
  for (const page of pages) {
    const expected = [...new Set(nodeTsxKeys(page.markdown))];
    const listed = manifest.pages?.find((entry) => entry.path === page.path)?.langs?.en?.demos;
    const anchors = anchorKeys(page.html);
    if (anchors.length === 0 && listed === undefined) {
      lines.push(`  ${page.label}: no live-demo anchors and no manifest demos — this build predates the live manifest`);
      continue;
    }
    comparable = true;
    const anchorsOk = JSON.stringify(anchors) === JSON.stringify(expected);
    const listedOk = JSON.stringify(listed ?? []) === JSON.stringify(expected);
    ok = ok && anchorsOk && listedOk;
    lines.push(
      `  ${page.label}: ${expected.length} example(s); markup anchors ${anchorsOk ? "MATCH" : "DIFFER"}; `
        + `manifest demos ${listedOk ? "MATCH" : "DIFFER"}`,
    );
    if (!anchorsOk) lines.push(`      engine anchors: ${JSON.stringify(anchors)}\n      node keys:      ${JSON.stringify(expected)}`);
    if (!listedOk) lines.push(`      engine demos:   ${JSON.stringify(listed)}\n      node keys:      ${JSON.stringify(expected)}`);
  }
  const table = Object.entries(manifest.demos ?? {});
  if (table.length === 0) {
    lines.push("  manifest.demos: absent or empty (the seam pages pair no Rust with their TSX)");
  } else {
    comparable = true;
    let rehashed = 0;
    for (const [key, demo] of table) {
      // The table is keyed by rustKey; each source must hash to a key the
      // Node scan also produced for the page it sits on.
      const rustOk = demo.rust == null || rustKey(demo.rust) === key;
      const tsxOk = demo.tsx == null || everyKey.has(tsxKey(demo.tsx));
      if (rustOk && tsxOk) rehashed += 1;
      else {
        ok = false;
        lines.push(`  manifest.demos[${key}]: a published source does not hash to a Node key`);
      }
    }
    lines.push(`  manifest.demos: ${rehashed}/${table.length} entr${table.length === 1 ? "y" : "ies"} re-hash to their keys`);
  }
  return { ok, comparable, lines };
}

// ── the command ────────────────────────────────────────────────────────────

export interface FreezeOptions {
  /** Path to a `lagrange` binary. */
  binary: string;
  /** Rewrite the frozen JSON from this binary's output. */
  write?: boolean;
  /** Also run the TSX key seam check. */
  tsxSeam?: boolean;
  fixturesDir?: string;
  frozenFile?: string;
  log?: (line: string) => void;
}

export function freezeEngineFences(opts: FreezeOptions): number {
  const log = opts.log ?? ((line: string) => console.log(line));
  const fixturesDir = opts.fixturesDir ?? FIXTURES_DIR;
  const frozenFile = opts.frozenFile ?? FROZEN_FILE;
  if (!existsSync(opts.binary)) {
    log(`freeze-engine-fences: no such binary: ${opts.binary}`);
    return 1;
  }
  const version = spawnSync(opts.binary, ["--version"], { encoding: "utf8" }).stdout.trim();
  const root = mkdtempSync(join(tmpdir(), "lagrange-freeze-"));
  try {
    // ── 1. parity ──────────────────────────────────────────────────────
    const sources = fixtureSources(fixturesDir);
    const out = join(root, "out");
    const run = runLagrange(opts.binary, writeSite(root, sources), out, root, true);
    if (run.status !== 0) {
      log(`freeze-engine-fences: lagrange build failed (exit ${run.status}):\n${run.log}`);
      return 1;
    }
    log(`freeze-engine-fences: ${version || "lagrange (no --version output)"} — ${opts.binary}`);
    const frozen: Record<string, string[]> = {};
    let agree = true;
    for (const [file, markdown] of Object.entries(sources)) {
      const engine = extractCodeBlocks(readFileSync(join(out, file.replace(/\.md$/, ".html")), "utf8"));
      const node = scanFences(markdown).map((fence) => fence.code);
      frozen[file] = engine;
      const diff = firstDifference(engine, node);
      if (diff) {
        agree = false;
        log(`  ${file}: ${engine.length} code block(s) — the Node scan DIFFERS: ${diff}`);
      } else {
        log(`  ${file}: ${engine.length} code block(s) — the Node scan matches, byte for byte`);
      }
    }
    if (opts.write) {
      writeFileSync(
        frozenFile,
        `${JSON.stringify(
          {
            _provenance:
              "Frozen output of the Rust block scanner (src/markdown/parser.rs): each code fence's exact `code` string, "
              + "in document order, as the engine rendered it. Regenerate with "
              + "`node scripts/demos/freeze-engine-fences.ts --lagrange <binary> --write`; the Node port "
              + "(scripts/demos/markdown-fences.ts) must reproduce every byte — scripts/__tests__/buildDemos.test.ts.",
            _binary: version,
            _captured: new Date().toISOString().slice(0, 10),
            _inputs: Object.fromEntries(
              Object.entries(sources).map(([file, text]) => [
                file,
                createHash("sha256").update(text, "utf8").digest("hex"),
              ]),
            ),
            ...frozen,
          },
          null,
          1,
        )}\n`,
        "utf8",
      );
      log(`  wrote ${frozenFile}`);
    }
    let exit = agree ? 0 : 1;

    // ── 2. the TSX key seam ────────────────────────────────────────────
    if (opts.tsxSeam) {
      const seam = join(root, "seam");
      const seamOut = join(seam, "out");
      const seamSrc = writeSite(seam, { "seam.md": SEAM_PAGE, "seam-crlf.md": SEAM_PAGE_CRLF });
      // No `LAGRANGE_SKIP_LIVE`: the seam page is nothing but live fences,
      // and it pairs no Rust, so nothing gets compiled.
      const seamRun = runLagrange(opts.binary, seamSrc, seamOut, seam, false);
      if (seamRun.status !== 0) {
        log(`  tsx seam: lagrange build failed (exit ${seamRun.status}):\n${seamRun.log}`);
        return exit || 1;
      }
      const manifestPath = join(seamOut, "docs-manifest.json");
      const manifest: ManifestLike = existsSync(manifestPath)
        ? (JSON.parse(readFileSync(manifestPath, "utf8")) as ManifestLike)
        : {};
      const read = (name: string): string => readFileSync(join(seamOut, name), "utf8");
      const pages: SeamPage[] = [
        { markdown: SEAM_PAGE, path: "seam.html", label: "seam.md" },
        { markdown: SEAM_PAGE_CRLF, path: "seam-crlf.html", label: "seam-crlf.md (CRLF + BOM)" },
      ].map((page) => ({ ...page, html: read(page.path) }));
      const report = seamReport(pages, manifest);
      log("  tsx seam — the keys the engine publishes vs the Node tsxKey:");
      for (const line of report.lines) log(line);
      if (!report.comparable) {
        log("  tsx seam: this build predates the live-demo manifest — nothing to compare (exit 2)");
        return exit === 0 ? 2 : exit;
      }
      if (!report.ok) exit = exit || 1;
    }
    return exit;
  } finally {
    // The scratch tree is this command's own, under the system temp dir.
    rmSync(root, { recursive: true, force: true });
  }
}

/** `--lagrange <binary>`, `--write`, `--tsx-seam`, and `--out <file>` (where
 *  `--write` puts the frozen JSON; default: the committed fixture). */
export function parseArgs(argv: string[]): { binary?: string; write: boolean; tsxSeam: boolean; out?: string } {
  const i = argv.indexOf("--lagrange");
  const o = argv.indexOf("--out");
  return {
    binary: i >= 0 ? argv[i + 1] : undefined,
    write: argv.includes("--write"),
    tsxSeam: argv.includes("--tsx-seam"),
    out: o >= 0 ? argv[o + 1] : undefined,
  };
}

// Self-execute only as a script: the test file imports the helpers.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const args = parseArgs(process.argv.slice(2));
  if (!args.binary) {
    console.error(
      "usage: node scripts/demos/freeze-engine-fences.ts --lagrange <lagrange-binary> [--write] [--tsx-seam]",
    );
    process.exitCode = 1;
  } else {
    process.exitCode = freezeEngineFences({
      binary: args.binary,
      write: args.write,
      tsxSeam: args.tsxSeam,
      frozenFile: args.out,
    });
  }
}

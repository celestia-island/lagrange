// build:demos — the TSX demo registry of the docs site (SPEC §3.1, §3.4).
//
// `lagrange build` (Rust) turns a `hikari tsx` fence into an example card
// whose stage is server-rendered HTML and, on the client, a live Vue app.
// Both halves need the example as a real module of THIS package's bundle:
// the SSR renderer renders it to string, the client mounts it when it
// scrolls into view. This script builds that module set:
//
//   1. scan `LAGRANGE_DOCS_SRC` (the site's docs directory) for live fences,
//      mirroring the engine's own block scanner line for line
//      (`demos/markdown-fences.ts`) so both derive the same `tsxKey`;
//   2. write one module per example, `src/docsShell/__demos__/<tsxKey>.tsx`,
//      and the loader registry `src/docsShell/demos.generated.ts` — both
//      git-ignored, always written (an empty registry when the variable is
//      unset or the tree has no example), because the hydration entry
//      statically imports the registry and must always resolve it;
//   3. type-check the examples with `vue-tsc` (strict): a missing
//      `export default` or any type error fails the build, reported per
//      demo as `tsxKey + file:line + error`;
//   4. collect the component sheets the site's `hikari rust` fences render
//      into `src/docsShell/live-styles.generated.ts`, so a Rust snapshot is
//      styled even when no TSX example imports its component.
//
// Usage:  node scripts/build-demos.ts [--if-missing]
//   --if-missing  only create the two generated modules when absent, with
//                 EMPTY content — the form `pnpm test` / `pnpm lint` call so
//                 a fresh checkout resolves the entry's imports. It never
//                 scans, never type-checks, never overwrites.
//
// Runs under plain `node` (type stripping; Node >= 22.18), never through a
// package-manager task: in a symlinked worktree a task-state `pnpm exec`
// verifies the shared install against the branch lock and can "repair" the
// main checkout's node_modules (_ledger/toolchain-pnpm.md). Hence also the
// `.ts` extensions on every import and erasable-only TypeScript.
import {
  existsSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { collectLiveFences, type SourceFile } from "./demos/collect.ts";
import {
  barrelOrder,
  collectComponentIdentifiers,
  resolveLiveStyles,
} from "./demos/live-styles.ts";
import {
  DEMOS_DIR,
  REGISTRY_FILE,
  STYLES_FILE,
  demoModuleSource,
  liveStylesSource,
  registrySource,
  syncDemoFiles,
  syncFile,
} from "./demos/registry.ts";
import {
  keyOfDemoFile,
  resolveVueTscBin,
  runTypecheck,
  type TypecheckRun,
} from "./demos/typecheck.ts";

/** A demo module must `export default` a Vue component (SPEC §1.1). The
 *  compiler is the authority (a module without a default does not satisfy the
 *  registry's `{ default: Component }`); this pre-check only fails sooner and
 *  names the markdown fence instead of the generated file. */
const HAS_DEFAULT_EXPORT = /(?:^|[^A-Za-z0-9_$])export\s+default\b|\bas\s+default\b/;

const IF_MISSING_NOTE =
  "build-demos: generated the empty demo registry (set LAGRANGE_DOCS_SRC and run `pnpm build:demos` to fill it)";

export interface BuildLog {
  info(line: string): void;
  warn(line: string): void;
  error(line: string): void;
}

export interface BuildDemosOptions {
  /** This package's directory (the generated paths are relative to it). */
  pkgRoot: string;
  /** `LAGRANGE_DOCS_SRC`; unset or empty → an empty registry. */
  docsSrc: string | undefined;
  /** Replaces the vue-tsc run (tests inject a fast fake). */
  typecheck?: (opts: { pkgRoot: string; vueTscBin: string }) => TypecheckRun;
  /** Replaces the hikari package lookup (tests inject a fixture tree). */
  hikariRoot?: string;
  log?: BuildLog;
}

const CONSOLE_LOG: BuildLog = {
  info: (line) => console.log(line),
  warn: (line) => console.warn(line),
  error: (line) => console.error(line),
};

/** Every `*.md` under `dir`, depth-first in byte order of names — the walk
 *  order is part of "idempotent": the same tree must always produce the
 *  same first-occurrence order. Hidden directories and `node_modules` are
 *  not documentation. */
export async function listMarkdown(dir: string): Promise<SourceFile[]> {
  const out: SourceFile[] = [];
  async function walk(current: string): Promise<void> {
    const entries = await readdir(current, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const full = join(current, entry.name);
      let directory = entry.isDirectory();
      let file = entry.isFile();
      if (entry.isSymbolicLink()) {
        const target = await stat(full).catch(() => null);
        directory = target?.isDirectory() ?? false;
        file = target?.isFile() ?? false;
      }
      if (directory) {
        if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
        await walk(full);
      } else if (file && entry.name.endsWith(".md")) {
        out.push({
          file: relative(dir, full).split(sep).join("/"),
          text: await readFile(full, "utf8"),
        });
      }
    }
  }
  await walk(dir);
  return out;
}

/** The real directory of the installed `@celestia-island/hikari` package.
 *  The package's `.` export is import-only (`require.resolve` refuses it),
 *  so the ESM resolver goes first; the style entry — exported without
 *  conditions — is the CommonJS fallback. Symlinks are resolved on purpose:
 *  the generated imports must name one real path per sheet. */
export function resolveHikariPackageRoot(): string {
  try {
    const entry = realpathSync(fileURLToPath(import.meta.resolve("@celestia-island/hikari")));
    return dirname(dirname(entry)); // …/hikari/src/index.ts → …/hikari
  } catch {
    // fall through to the CommonJS form
  }
  const styles = createRequire(import.meta.url).resolve("@celestia-island/hikari/styles");
  return dirname(dirname(dirname(realpathSync(styles)))); // …/hikari/src/styles/index.scss
}

/** `--if-missing`: make sure the two generated modules exist. Missing ones
 *  are created EMPTY; present ones are not read, let alone rewritten — a
 *  registry a developer filled from a docs tree survives `pnpm test`. */
export async function ensureGenerated(pkgRoot: string, log: BuildLog = CONSOLE_LOG): Promise<number> {
  let created = false;
  for (const [name, content] of [
    [REGISTRY_FILE, registrySource([])],
    [STYLES_FILE, liveStylesSource([])],
  ] as const) {
    const file = join(pkgRoot, name);
    if (existsSync(file)) continue;
    await syncFile(file, content);
    created = true;
  }
  if (created) log.info(IF_MISSING_NOTE);
  return 0;
}

/** One build pass. Returns the process exit code. */
export async function buildDemos(opts: BuildDemosOptions): Promise<number> {
  const log = opts.log ?? CONSOLE_LOG;
  const { pkgRoot } = opts;
  const registryFile = join(pkgRoot, REGISTRY_FILE);
  const stylesFile = join(pkgRoot, STYLES_FILE);
  const demosDir = join(pkgRoot, DEMOS_DIR);

  // ── 1. scan ────────────────────────────────────────────────────────
  let files: SourceFile[] = [];
  if (opts.docsSrc) {
    const docsDir = resolve(opts.docsSrc);
    const stats = await stat(docsDir).catch(() => null);
    if (!stats?.isDirectory()) {
      // A CONFIGURED directory that does not exist is a mistake, not "no
      // demos": failing here beats shipping a site whose cards never mount.
      log.error(`build-demos: LAGRANGE_DOCS_SRC is not a directory: ${docsDir}`);
      return 1;
    }
    files = await listMarkdown(docsDir);
  }
  const collected = collectLiveFences(files);
  if (collected.demos.size === 0) {
    const why = opts.docsSrc ? `no TSX example under ${resolve(opts.docsSrc)}` : "LAGRANGE_DOCS_SRC is not set";
    log.info(`build-demos: empty demo registry (${why})`);
  }

  // ── 2. generate the modules + the registry ─────────────────────────
  const modules = new Map<string, string>();
  for (const [key, demo] of collected.demos) modules.set(key, demoModuleSource(demo.source));
  const sync = await syncDemoFiles(demosDir, modules);
  const registryText = registrySource(collected.demos.keys());
  const registry = await syncFile(registryFile, registryText);

  // ── 4. Rust-snapshot styles ─────────────────────────────────────────
  const identifiers = collected.rust.flatMap((source) => collectComponentIdentifiers(source));
  let styles = liveStylesSource([]);
  let missing: string[] = [];
  if (identifiers.length > 0) {
    const hikariRoot = opts.hikariRoot ?? resolveHikariPackageRoot();
    const barrel = join(hikariRoot, "src", "index.ts");
    const barrelSource = await readFile(barrel, "utf8").catch(() => "");
    const resolution = resolveLiveStyles(identifiers, {
      componentsDir: join(hikariRoot, "src", "components"),
      order: barrelOrder(barrelSource),
      exists: (file) => existsSync(file),
      read: (file) => readFileSync(file, "utf8"),
    });
    styles = liveStylesSource(resolution.scss);
    missing = resolution.missing;
  }
  const stylesState = await syncFile(stylesFile, styles);

  // ── 3. type gate ───────────────────────────────────────────────────
  let failures = 0;
  const noDefault = new Set<string>();
  for (const [key, demo] of collected.demos) {
    if (HAS_DEFAULT_EXPORT.test(demo.source)) continue;
    // One error per demo, one line per occurrence (the nine language files
    // carry the same fence).
    noDefault.add(key);
    failures += 1;
    for (const { file, line } of demo.occurrences) {
      log.error(
        `  tsxKey ${key}  ${file}:${line}  the example does not \`export default\` a Vue component `
          + `(${relative(pkgRoot, join(demosDir, `${key}.tsx`))})`,
      );
    }
  }
  if (collected.demos.size > 0) {
    const run = opts.typecheck ?? runTypecheck;
    const typecheck = run({ pkgRoot, vueTscBin: resolveVueTscBin(import.meta.url) });
    const registryLines = registryText.split("\n");
    for (const diagnostic of typecheck.diagnostics) {
      // A registry-line diagnostic (TS2322 on the loader's `default`)
      // belongs to the demo whose entry sits on that line.
      const registryKey = /^\s*"([0-9a-f]{16})":/.exec(registryLines[diagnostic.line - 1] ?? "") ?? [];
      const key = keyOfDemoFile(diagnostic.file) ?? registryKey[1] ?? null;
      // The compiler agrees with the pre-check on a missing default export;
      // report that once, in the pre-check's markdown-facing wording.
      if (key !== null && registryKey[1] === key && noDefault.has(key)) continue;
      const demo = key ? collected.demos.get(key) : undefined;
      const where = demo?.occurrences.map(({ file, line }) => `${file}:${line}`).join(", ") ?? "(not a demo file)";
      log.error(
        `  ${key ? `tsxKey ${key}` : diagnostic.file}  ${where}  `
          + `${diagnostic.file}(${diagnostic.line},${diagnostic.column})  `
          + `${diagnostic.code}: ${diagnostic.message.replace(/\n/g, " ")}`,
      );
    }
    failures += typecheck.diagnostics.length;
    if (typecheck.failed && typecheck.diagnostics.length === 0) {
      failures += 1;
      log.error(`build-demos: vue-tsc failed without a parsable diagnostic:\n${typecheck.raw}`);
    }
  }

  // ── report ─────────────────────────────────────────────────────────
  for (const id of missing) {
    log.warn(
      `build-demos: no component file for "${id}" under @celestia-island/hikari/src/components `
        + "(tried Hk{id}.tsx, H{id}.tsx, {id}.tsx) — its Rust snapshot keeps whatever sheets the page already loads",
    );
  }
  const changed = [
    registry === "written" ? relative(pkgRoot, registryFile) : null,
    stylesState === "written" ? relative(pkgRoot, stylesFile) : null,
    ...sync.written.map((file) => relative(pkgRoot, file)),
    ...sync.removed.map((file) => `${relative(pkgRoot, file)} (removed)`),
  ].filter((entry): entry is string => entry !== null);
  log.info(
    `build-demos: ${collected.demos.size} TSX example(s) from ${files.length} markdown file(s), `
      + `${identifiers.length} Rust component reference(s), ${missing.length} unresolved; `
      + (changed.length === 0 ? "generated files unchanged" : `wrote ${changed.join(", ")}`),
  );
  if (failures > 0) {
    log.error(`build-demos: type check FAILED — ${failures} error(s) in ${collected.demos.size} demo(s)`);
    return 1;
  }
  return 0;
}

/** The package this script belongs to, read off the module's own URL —
 *  never off the working directory. `pnpm test` / `pnpm lint` run it before
 *  anything else; from a repo root, another package or a symlink it must
 *  still find (and write) THIS package's generated modules. */
export function packageRootOf(moduleUrl: string): string {
  return resolve(dirname(fileURLToPath(moduleUrl)), "..");
}

async function main(argv: string[]): Promise<number> {
  const pkgRoot = packageRootOf(import.meta.url);
  if (argv.includes("--if-missing")) return ensureGenerated(pkgRoot);
  return buildDemos({ pkgRoot, docsSrc: process.env.LAGRANGE_DOCS_SRC });
}

// Self-execute only as a script: the test file imports `buildDemos` and the
// helpers, and must not trigger a build on import. `realpath` on both sides:
// Node loads the main module through its real path.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (err: unknown) => {
      console.error(err instanceof Error ? err.stack ?? err.message : String(err));
      process.exitCode = 1;
    },
  );
}

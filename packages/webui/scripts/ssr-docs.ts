// Docs-site SSR renderer — the build-time half of the hikari docs lane.
//
// `lagrange build` (Rust) walks the docs tree, writes the legacy lane,
// and emits `docs-manifest.json`. This script (bundled to
// dist-docs/ssr/ssr-docs.js by `vite build --ssr`) then:
//
//   1. reads the manifest (site meta, per-language navs, pages with
//      pre-rendered body HTML + per-language availability, the configured
//      redirects);
//   2. renderToString's the DocsPage shell for EVERY (page, language)
//      the page exists in → `<out>/<lang>/<path>.html` (per-language
//      URLs: SEO, caching and stable citations) — after rendering each
//      page's TSX examples into their stages (SPEC §3.2);
//   3. replaces each legacy flat page with a redirect stub (JS
//      language-negotiated, meta-refresh + canonical fallback to the
//      default language) so every pre-existing URL keeps resolving, and
//      writes the same stub for every CONFIGURED redirect (SPEC §2.5);
//   4. rewrites the root index.html as the same negotiation over
//      language roots;
//   5. copies the client bundle's assets into `<out>/assets/docs/`.
//
// No-JS contract: the SSR HTML carries the full shell + body — examples
// included, as static markup; the hydration entry only upgrades
// interactions (sidebar rail, dialogs, search, mermaid mounts, the live
// example apps).
//
// Exit code: a TSX example that FAILS to render — it throws, cannot be
// loaded, is missing from the registry — fails the run (strict) unless
// `LAGRANGE_DOCS_LENIENT=1` degrades it to the no-JS fallback with a
// warning. An example that merely needs a browser (it reads `window`,
// calls `requestAnimationFrame`, …) is not a failure: its stage keeps the
// no-JS fallback in BOTH modes and the client mounts it; the run reports
// each such example once, at the end. The Rust caller treats a non-zero
// exit as "webui lane failed" and keeps the legacy chrome — which is why
// a lane that must ship runs under `LAGRANGE_WEBUI_STRICT` on that side.
//
// WASM is never evaluated here: hikari's guest components are lazy, and in
// the browser they load a frame after the first render. The SSR bundle
// resolves them to a stand-in that is still loading forever (vite.config.ts,
// docs-ssr mode), so a build-time render stays in each loader's own
// "plain text until loaded" state instead of instantiating a guest whose
// Node WASI host spawns a worker thread — which the bundler's rewrite of
// the worker's URL turns into an uncatchable crash of the whole run
// (hikari's docs, 2026-12-04: every page after the first markdown editor).
import { createSSRApp } from "vue";
import { renderToString } from "vue/server-renderer";
import { cp, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DocsPage } from "../src/docsShell/DocsPage";
import { installDocsLocale } from "../src/docsShell/i18n";
import { defaultRedirectUrl, redirectStub } from "../src/docsShell/redirect";
import { demoLoaders } from "../src/docsShell/demos.generated";
import {
  buildPageData,
  buildRedirectTargets,
  buildRootRedirectTargets,
  languageRootStubs,
  pageTemplate,
  redirectStubs,
  resolveClientAssetsFrom,
  type ClientAssets,
  type Manifest,
} from "../src/docsShell/template";
import { tsxKey } from "./demos/live-hash.ts";
import {
  explainLiveDemoError,
  explainMissingDemo,
  LiveDemoSsrError,
  injectLiveDemos,
} from "./demos/ssr-inject.ts";

function parseArgs(): { manifest: string; out: string; clientDir: string } {
  const args = process.argv.slice(2);
  const get = (name: string): string => {
    const i = args.indexOf(`--${name}`);
    const v = i >= 0 ? args[i + 1] : undefined;
    if (!v) throw new Error(`ssr-docs: --${name} is required`);
    return v;
  };
  return { manifest: get("manifest"), out: get("out"), clientDir: get("client-dir") };
}

/** What a finished run records next to its bundle (`ssr-docs.last-run.json`):
 *  the shape `scripts/check-ssr-bundle.ts` reads. camelCase on purpose —
 *  it is a contract between two scripts, not a debugging leftover. */
export interface RunReport {
  at: string;
  lenient: boolean;
  pages: number;
  written: number;
  rendered: number;
  /** `tsxKey` of every client-only example, in order of first sighting. */
  clientOnly: string[];
  clientOnlyStages: number;
  /** `false` in the record written when the run starts, `true` only in the
   *  one written after the last page: a run that died in between leaves a
   *  record that says so. */
  finished: boolean;
}

/** Strict by default: an example that cannot be rendered fails the run.
 *  `LAGRANGE_DOCS_LENIENT=1` keeps the no-JS fallback and warns instead. */
const LENIENT = process.env.LAGRANGE_DOCS_LENIENT === "1";

const warn = (line: string): void => {
  console.warn(line);
};

/** Why a `tsxKey` the page names is missing from the registry. The
 *  manifest's own `demos` table carries the engine's example sources: when
 *  one of them hashes to the missing key, the bytes agree and the REGISTRY
 *  was built from somewhere else; when none does, the two scanners read
 *  different bytes for that fence — the one failure the whole parity port
 *  (`demos/markdown-fences.ts`) exists to prevent, so say so by name. */

/** Read the vite client manifest and pick the docs entry (the pure
 * selection + prefix-strip lives in template.ts so it has a unit gate). */
async function resolveClientAssets(clientDir: string): Promise<ClientAssets> {
  const raw = JSON.parse(await readFile(join(clientDir, ".vite", "manifest.json"), "utf8"));
  return resolveClientAssetsFrom(raw);
}

async function copyAssets(clientDir: string, out: string): Promise<void> {
  const src = join(clientDir, "assets");
  const dest = join(out, "assets", "docs");
  await mkdir(dirname(dest), { recursive: true });
  await cp(src, dest, { recursive: true });
}

async function main(): Promise<void> {
  const args = parseArgs();
  const manifest: Manifest = JSON.parse(await readFile(args.manifest, "utf8"));
  const assets = await resolveClientAssets(args.clientDir);
  await copyAssets(args.clientDir, args.out);
  const base = manifest.site.base;
  const here = dirname(fileURLToPath(import.meta.url));

  // Stamp the run into the bundle dir next to this script. Written first
  // as a bare "a run started" (a crashed run leaves that much), and again
  // at the end with the run's result — the structured record the bundle
  // check reads instead of parsing the log. Best effort: a read-only
  // install tree cannot be stamped, and nothing here needs it to be.
  const stamp = join(here, "ssr-docs.last-run.json");
  const result: RunReport = {
    at: new Date().toISOString(),
    lenient: LENIENT,
    pages: manifest.pages.length,
    written: 0,
    rendered: 0,
    clientOnly: [],
    clientOnlyStages: 0,
    finished: false,
  };
  try {
    await writeFile(stamp, JSON.stringify(result));
  } catch {
    // read-only install trees are fine
  }

  let written = 0;
  let demosRendered = 0;
  let demosKept = 0;
  // Client-only examples, reported at first sighting and counted after:
  // the same example sits on every language's page, and a run that dies
  // midway must still have said what it saw so far.
  const clientOnly = new Set<string>();
  for (const page of manifest.pages) {
    for (const [lang, variant] of Object.entries(page.langs)) {
      // The page's TSX examples render BEFORE the shell, through the same
      // locale the shell is about to use.
      await installDocsLocale(lang);
      let injected;
      try {
        injected = await injectLiveDemos({
          lang,
          path: page.path,
          html: variant.html,
          declared: variant.demos,
          loaders: demoLoaders,
          lenient: LENIENT,
          warn,
        });
      } catch (err) {
        // The docs-tree comparison is the advice a MISSING key needs; an
        // unbounded stage or a render failure names its own defect, and
        // pointing that at `LAGRANGE_DOCS_SRC` sends the operator rebuilding
        // the wrong thing (R9, 2026-12-03).
        if (err instanceof LiveDemoSsrError) {
          throw new Error(`${err.message}${explainLiveDemoError(err, manifest, explainMissingDemo)}`);
        }
        throw err;
      }
      demosRendered += injected.rendered.length;
      demosKept += injected.kept.length;
      for (const demo of injected.clientOnly) {
        result.clientOnlyStages += 1;
        if (!clientOnly.has(demo.key)) {
          clientOnly.add(demo.key);
          result.clientOnly.push(demo.key);
          warn(`ssr-docs: client-only example ${demo.key} on ${lang}/${page.path}: needs ${demo.needs.join(", ")} — its stages keep the no-JS fallback and mount in the browser`);
        }
      }

      const data = buildPageData(manifest, page.path, lang, { ...variant, html: injected.html });
      const app = createSSRApp(DocsPage, { page: data });
      const body = await renderToString(app);
      const file = join(args.out, lang, page.path);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(
        file,
        pageTemplate({
          site: manifest.site,
          lang,
          title: variant.title,
          url: data.url,
          body,
          dataJson: JSON.stringify(data),
          assets,
          base,
          math: variant.math,
        }),
      );
      written += 1;
      result.written = written;
      result.rendered = demosRendered;
    }

    // The legacy flat page becomes a language-negotiated redirect stub.
    const langUrls = buildRedirectTargets(manifest, page.path);
    await mkdir(dirname(join(args.out, page.path)), { recursive: true });
    await writeFile(join(args.out, page.path), redirectStub({
      defaultUrl: defaultRedirectUrl(langUrls, manifest.site.defaultLang),
      langUrls,
    }));
  }

  // Configured redirects (SPEC §2.5): the same negotiation stub at each
  // `from`. A `from` that is a real page's path is skipped — that path was
  // just written above, and a stub over it would loop.
  const redirects = redirectStubs(manifest);
  for (const stub of redirects.stubs) {
    const dest = join(args.out, stub.path);
    await mkdir(dirname(dest), { recursive: true });
    await writeFile(dest, stub.html);
  }
  for (const { from, to, reason } of redirects.skipped) {
    warn(`ssr-docs: redirect ${from} → ${to} NOT written: ${reason}`);
  }
  for (const { from, to, reason } of redirects.warnings) {
    warn(`ssr-docs: redirect ${from} → ${to}: ${reason}`);
  }

  // Root index: negotiate over language landing pages.
  const rootLangs = buildRootRedirectTargets(manifest);
  await writeFile(join(args.out, "index.html"), redirectStub({
    defaultUrl: defaultRedirectUrl(rootLangs, manifest.site.defaultLang),
    langUrls: rootLangs,
  }));

  // Language roots: `<lang>/` must open too (a visitor typing it, a
  // directory link, trailing-slash canonical). The targets + the
  // authored-index skip live in `languageRootStubs` (template.ts) so they
  // are unit-tested; this loop only writes them.
  for (const stub of languageRootStubs(manifest)) {
    const dest = join(args.out, stub.path);
    await mkdir(dirname(dest), { recursive: true });
    await writeFile(dest, stub.html);
  }

  result.finished = true;
  try {
    await writeFile(stamp, JSON.stringify(result));
  } catch {
    // read-only install trees are fine
  }

  console.error(
    `ssr-docs: wrote ${written} pages (+${redirects.stubs.length} redirects) into ${args.out}; `
      + `${demosRendered} TSX example(s) rendered`
      + (result.clientOnly.length > 0 ? `, ${result.clientOnly.length} client-only example(s) left for the browser (${result.clientOnlyStages} stage(s))` : "")
      + (demosKept > 0 ? `, ${demosKept} left as no-JS fallback (lenient)` : ""),
  );
}

main().then(
  () => finish(0),
  (err: unknown) => {
    // A strict failure is a build failure: say which example, on which
    // page, and stop — the Rust caller keeps the legacy chrome for the
    // whole site, or fails itself under LAGRANGE_WEBUI_STRICT.
    console.error(err instanceof Error ? err.message : String(err));
    finish(1);
  },
);

/**
 * End the process once the run's work is done. This is a batch program:
 * every page has been written (awaited) by the time `main` settles, and
 * there is nothing left to wait for — but a component may have left a
 * TIMER running. hikari's docs (2026-12-05): the blocking-toast page left
 * a toast auto-dismiss pending, and a renderer that had written its last
 * page and its summary stayed alive until the job's timeout, because Node
 * only exits when its event loop empties. So exit on purpose. stderr is
 * flushed first, so the summary — or the failure — is never the line that
 * gets lost; the timer is a way out if the flush callback never comes.
 */
function finish(code: number): void {
  process.stderr.write("", () => process.exit(code));
  setTimeout(() => process.exit(code), 1000).unref();
}

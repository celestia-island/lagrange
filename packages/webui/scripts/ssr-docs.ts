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
// Exit code: a TSX example the registry cannot render FAILS the run
// (strict) unless `LAGRANGE_DOCS_LENIENT=1` degrades it to the no-JS
// fallback with a warning. The Rust caller treats a non-zero exit as
// "webui lane failed" and keeps the legacy chrome.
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
import { LiveDemoSsrError, injectLiveDemos } from "./demos/ssr-inject.ts";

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
function explainMissingDemo(key: string, manifest: Manifest): string {
  const sources = Object.entries(manifest.demos ?? {}).filter(([, demo]) => demo.tsx !== null);
  for (const [rustKey, demo] of sources) {
    const source = demo.tsx;
    if (source !== null && tsxKey(source) === key) {
      return (
        `the manifest carries this example's source (rustKey ${rustKey}) and it hashes to the same key, `
        + "so the registry was built from a different docs tree — rebuild with LAGRANGE_DOCS_SRC pointing at THIS site's docs"
      );
    }
  }
  return sources.length === 0
    ? "the manifest carries no example sources to compare against (examples without a Rust twin are not listed there)"
    : "no example source in the manifest hashes to this key — the engine and build:demos read different bytes for this fence";
}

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

  // Stamp the run into the bundle dir for diagnostics (best effort).
  try {
    await writeFile(
      join(here, "ssr-docs.last-run.json"),
      JSON.stringify({ at: new Date().toISOString(), pages: manifest.pages.length, lenient: LENIENT }),
    );
  } catch {
    // read-only install trees are fine
  }

  let written = 0;
  let demosRendered = 0;
  let demosKept = 0;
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
          const explain =
            err.kind === "missing" ? `\n  ssr-docs: ${explainMissingDemo(err.tsxKey, manifest)}` : "";
          throw new Error(`${err.message}${explain}`);
        }
        throw err;
      }
      demosRendered += injected.rendered.length;
      demosKept += injected.kept.length;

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

  console.error(
    `ssr-docs: wrote ${written} pages (+${redirects.stubs.length} redirects) into ${args.out}; `
      + `${demosRendered} TSX example(s) rendered`
      + (demosKept > 0 ? `, ${demosKept} left as no-JS fallback (lenient)` : ""),
  );
}

main().catch((err: unknown) => {
  // A strict failure is a build failure: say which example, on which page,
  // and stop — the Rust caller keeps the legacy chrome for the whole site.
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});

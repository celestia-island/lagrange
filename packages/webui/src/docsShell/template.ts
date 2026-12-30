// Page/asset templating for the SSR lane — split out of
// scripts/ssr-docs.ts so the emitted HTML and the client-manifest path
// handling have an executing unit gate (review round 3 of PR #119:
// reverting the KaTeX base fix or the asset-prefix strip left every
// gate green because both lived inside the un-unit-tested orchestrator).
// hikari's SHIPPED pre-paint boot asset (hikari#1550), inlined verbatim:
// `?raw` is resolved by the vite SSR build that bundles this lane, so the
// emitted <script> carries the same bytes hikari's drift contract pins.
// eslint-disable-next-line import/no-unresolved -- exports map serves it
import themeBootJs from "@celestia-island/hikari/styles/theme-boot.js?raw";
import { defaultRedirectUrl, escapeAttr, redirectStub } from "./redirect";
import type { DocsPageData } from "./types";
/** How the sidebar's groups start out (SPEC §2.4, `lagrange.toml`
 *  `[layout] sidebar_expand`): "all" = every group expanded (the default and
 *  the behaviour before the field existed); "auto" = only the chain of
 *  groups holding the current page opens, the rest start folded. */
export type SidebarExpand = "all" | "auto";

/** The subset of the Rust-emitted docs-manifest.json this lane reads.
 * Field names are camelCase — pinned on the Rust side by
 * `src/webui_lane.rs`'s serialization test. */
export interface Manifest {
  site: {
    title: string;
    description: string;
    logo: string | null;
    base: string;
    defaultLang: string;
    langs: { code: string; label: string }[];
    buildStamp: string;
    favicon: string | null;
    /** Absent on an older manifest = "all". */
    sidebarExpand?: SidebarExpand;
  };
  pages: { path: string; langs: Record<string, ManifestPageLang> }[];
  navs: Record<string, ManifestNavNode[]>;
  /** Site-wide example sources keyed by `rustKey` (SPEC §2.3). Read only
   *  for diagnostics — the registry `build:demos` made is what renders. */
  demos?: Record<string, ManifestDemo>;
  /** Configured redirects (SPEC §2.5), language-relative paths. */
  redirects?: ManifestRedirect[];
}

export interface ManifestNavNode {
  title: string;
  href: string;
  /** Sidebar glyph: a lucide icon name (`book-open`) or any URL. Absent →
   *  the shell's fallback (hollow dot for pages, caret + group dot for
   *  sections). A SECTION's icon is the SUMMARY's `{icon=…}` suffix. */
  icon?: string;
  /** True only for an item this language has no page for: its `href` is a
   *  root-absolute URL into the default language's copy. The shell loads it
   *  as a full page and marks the row with the source language. */
  fallback?: boolean;
  children?: ManifestNavNode[];
}

export interface ManifestPageLang {
  title: string;
  html: string;
  /** KaTeX vendor needed (mermaid is hikari-side now). */
  math: boolean;
  /** `tsxKey`s of the TSX examples on this page, de-duplicated in order of
   *  appearance. Absent on a page without examples (or an older manifest). */
  demos?: string[];
}

/** One example's sources, as the engine collected them (SPEC §2.3). */
export interface ManifestDemo {
  tsx: string | null;
  rust: string | null;
  rustHtml: string | null;
}

export interface ManifestRedirect {
  /** Language-relative path without the language segment. */
  from: string;
  to: string;
}

export interface ClientAssets {
  entryJs: string;
  cssFiles: string[];
}

/** One entry in the vite client manifest (the fields this lane reads). */
export interface ViteManifestEntry {
  file: string;
  isEntry?: boolean;
  isDynamicEntry?: boolean;
  css?: string[];
}

/**
 * Pick the docs entry out of a vite client manifest and strip the build's
 * `assets/` prefix: the copy step places those files directly under
 * `<out>/assets/docs/`, so keeping the prefix double-prefixes the URL and
 * every asset 404s (measured, PR #119 round 3 mutation M12).
 *
 * Stylesheet resolution has TWO manifest shapes (the docs-client build
 * owns both): with CSS code splitting the entry chunk lists its sheets in
 * `css`; with `cssCodeSplit: false` — the shape this lane builds since the
 * async-chunk style loss (rolldown swept statically-needed modules into an
 * async chunk whose CSS never loaded: the DPI slider rendered height:0 and
 * the sun-clock globe mounted unstyled) — vite 8 emits the single merged
 * sheet as its own manifest entry and attaches NOTHING to the entry. The
 * fallback picks those standalone `.css` entries so the template always
 * links the shell's styles.
 *
 * MUT:css-manifest-fallback: removing the fallback, or widening its guard,
 * never passes both pin tests — each direction has its own named test
 * (`falls back to the standalone merged sheet when cssCodeSplit is off` /
 * `split-mode css keeps winning over the fallback`), and the R3 round
 * killed each mutation with exactly its own test.
 */
export function resolveClientAssetsFrom(raw: Record<string, ViteManifestEntry>): ClientAssets {
  const entryKey = Object.keys(raw).find((k) => raw[k]?.isEntry && k.includes("docsMain"));
  if (!entryKey) throw new Error("ssr-docs: client manifest has no docsMain entry");
  const entry = raw[entryKey];
  const strip = (f: string) => f.replace(/^assets\//, "");
  const split = (entry.css ?? []).map(strip);
  const merged =
    split.length > 0
      ? []
      : Object.values(raw)
          .filter((v) => v?.file?.endsWith(".css") && !v.isEntry && !v.isDynamicEntry)
          .map((v) => strip(v.file));
  return { entryJs: strip(entry.file), cssFiles: [...split, ...merged] };
}

/** JSON placed inside a `<script>` must not be able to close it. */
export function escapeJsonForScript(json: string): string {
  return json.replace(/</g, "\\u003c").replace(/-->/g, "--\\u003e");
}

/**
 * Speculation Rules injected into every generated page head: same origin
 * only (`href_matches: "/*"` never matches a cross-origin href), `moderate`
 * eagerness — hover-started prefetch/prerender, so an in-site link click
 * lands on an already-rendered page instead of the white gap a bare MPA
 * navigation paints between unload and first paint. Firefox honors the
 * prefetch half (137+) and ignores prerender; Safari smooths the navigation
 * itself via cross-document View Transitions (stylesheet's `@view-transition`
 * block).
 * in `src/site.rs` — both embed this exact JSON, and each lane's tests pin
 * its own copy.
 */
const SPECULATION_RULES_JSON =
  '{"prefetch":[{"source":"document","where":{"href_matches":"/*"},"eagerness":"moderate"}],"prerender":[{"source":"document","where":{"href_matches":"/*"},"eagerness":"moderate"}]}';

export interface PageTemplateOptions {
  site: Manifest["site"];
  lang: string;
  title: string;
  url: string;
  body: string;
  dataJson: string;
  assets: ClientAssets;
  base: string;
  math: boolean;
}

/** The per-language page HTML (full shell + body + hydration entry). */
export function pageTemplate(opts: PageTemplateOptions): string {
  const { site, lang, title, url, body, dataJson, assets, base, math } = opts;
  const fullTitle = title === site.title ? title : `${title} · ${site.title}`;
  // ONLY the hikari bundle's CSS. The body's content styles live in the
  // bundle too (docsContent.scss, scoped under .lagrange-docs-body) —
  // linking the Rust lane's whole-page sheet here was an S1: its
  // :root/body/.content rules hijacked the shell (round 6 of PR #119).
  const cssLinks = [
    // `hi-*` component styles (code-highlight scaffolding, tags) — the
    // Rust renderer emits those classes and hikari's Vue bundle does not
    // own them. Component-scoped only, never a whole-page sheet.
    `<link rel="stylesheet" href="${escapeAttr(`${base}/assets/docs/hikari-components.css`)}">`,
    ...assets.cssFiles.map(
      (f) => `<link rel="stylesheet" href="${escapeAttr(`${base}/assets/docs/${f}`)}">`,
    ),
  ].join("\n    ");
  // EVERY asset URL in this template rides the site base — including the
  // KaTeX vendor pair. Root-absolute paths resolve outside a subpath
  // deployment and kill math rendering there (PR #119 round 2/3).
  const katexTags = math
    ? `<link rel="stylesheet" href="${escapeAttr(`${base}/assets/vendor/katex.min.css`)}">\n    <script defer src="${escapeAttr(`${base}/assets/vendor/katex.min.js`)}"></script>`
    : "";
  return `<!doctype html>
<html lang="${escapeAttr(lang)}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>${escapeAttr(fullTitle)}</title>
  <meta name="description" content="${escapeAttr(site.description)}">
  <link rel="canonical" href="${escapeAttr(url)}">
  ${site.favicon ? `<link rel="icon" href="${escapeAttr(site.favicon)}">` : ""}
  <script type="speculationrules">${SPECULATION_RULES_JSON}</script>
  ${cssLinks}
  ${katexTags}
  <script>
  /* PRE-HYDRATION THEME BOOTSTRAP (hikari#1546): hikari's SHIPPED boot asset
   * — the solar system-mode chain, inlined verbatim. It reads hikari's own
   * storage keys (hikari-theme / hikari-theme-mode / hikari-solar-*) and
   * writes only data-theme + data-mode; the COLORS come from the static
   * theme-vars sheet bundled into the stylesheet link below.
   *
   * PLACEMENT IS LOAD-BEARING: this script sits AFTER the stylesheet links
   * (and before </head>) on purpose. The pre-rendered vars are an
   * html[data-mode] block and the CUSTOM-THEME replay is an html:root
   * block — same specificity — so HEAD ORDER is the only thing that lets
   * the replay outrank the static sheet, and the runtime's own block
   * (appended later) outrank the replay. Moving this script above the
   * links silently reverts a custom theme to stock colors.
   *
   * PARITY SCOPE, measured: for the default "timezone" strategy and for
   * "manual", the first paint equals what initTheme() applies at hydration
   * (verified: identical mode AND body background, JS blocked vs hydrated).
   * A stored custom theme is now exact too, once its memo exists (written by
   * the runtime on the first applyTheme — hikari#1552). The remaining
   * designed divergence: strategy "ip" can refine after the bundle, because
   * the runtime's geolocation/IP cascade is async and networked.
   *
   * The asset is drift-checked upstream (themeBoot.contract.test.ts),
   * dependency-free, and ES2020 — a browser older than that cannot run the
   * app either and simply keeps an unthemed first paint. */
${themeBootJs}
  </script>
</head>
<body>
  <div id="lagrange-docs-root">${body}</div>
  <script type="application/json" id="lagrange-page-data">${escapeJsonForScript(dataJson)}</script>
  <script type="module" src="${escapeAttr(`${base}/assets/docs/${assets.entryJs}`)}"></script>
  <script>${bootRecoveryJs(base, assets.entryJs)}</script>
</body>
</html>
`;
}

/**
 * Boot recovery for the deploy window (measured 2026-11-26, user report
 * "every button is dead"): GitHub Pages caches the HTML for ten minutes
 * (`max-age=600`), so right after a deploy a visitor's cached HTML still
 * names the PREVIOUS build's entry bundle — which the new deploy deleted
 * (hashed filenames), so the module 404s. Nothing on the page is wired: no
 * search, no language menu, no theme dialog, mermaid cards stay empty. It is
 * not a crash — the script never loaded.
 *
 * An inline WATCHER under the module tag: if the boot has not landed within
 * 12 seconds (24 x 500ms polls), hard-reload ONCE with a cache-buster so the
 * CDN serves the new HTML (which names the live bundle). Once-only via
 * sessionStorage, so a genuinely broken build cannot reload-loop; skipped
 * entirely when the boot did happen.
 */
export function bootRecoveryJs(base: string, entryJs: string): string {
  return `
(function(){
  // Stored values: "1" = a recovery reload was issued from THIS tab and its
  // outcome is unknown; "resume" = the reloaded page has started watching
  // again (the reader is inside a recovery attempt, not a loop).
  var KEY = 'lagrange-boot-reload';
  var LIMIT = 24; // 24 x 500ms = 12s of grace before the reload decision
  var prior = null;
  try { prior = sessionStorage.getItem(KEY); } catch {}
  // A previous page in this tab stood down (reloaded once, still bad). Do not
  // give up for the tab's whole life: THIS page is the recovery attempt —
  // keep watching. If it boots, clear the flag; if it hits the limit, stand
  // down again (flag stays "1", still once per page load, never a loop).
  try { if (prior === '1') sessionStorage.setItem(KEY, 'resume'); } catch {}
  var attempts = 0;
  var timer = setInterval(function(){
    attempts += 1;
    // The ONLY boot signal is the explicit flag docsMain sets at the end of a
    // successful hydration. DOM heuristics are useless here: the SSR body a
    // 404'd page always carries (sidebar rows, content) would positively
    // assert "booted" on the exact failure this watcher detects.
    var booted = window.__lagrangeBoot === true;
    if (booted || attempts > LIMIT) {
      clearInterval(timer);
      if (booted) {
        // Healthy boot clears the recovery state — a FUTURE deploy window in
        // this tab gets its own reload instead of standing down forever.
        try { sessionStorage.removeItem(KEY); } catch {}
        return;
      }
      try { sessionStorage.setItem(KEY, prior === '1' ? 'resume' : '1'); } catch {}
      var u = new URL(location.href);
      u.searchParams.set('lr', String(Date.now()));
      location.replace(u.toString());
    }
  }, 500);
})();
`;
}
/** Build the DocsPageData payload a page embeds (one per page+language). */
export function buildPageData(
  manifest: Manifest,
  pagePath: string,
  lang: string,
  variant: ManifestPageLang,
): DocsPageData {
  const base = manifest.site.base;
  return {
    site: {
      ...manifest.site,
      // Resolved here, once: the shell reads a settled value (and treats
      // an absent one — a page cached from before the field existed — as
      // "all").
      sidebarExpand: manifest.site.sidebarExpand === "auto" ? "auto" : "all",
    },
    lang,
    path: pagePath,
    url: `${base}/${lang}/${pagePath}`,
    title: variant.title,
    nav: manifest.navs[lang] ?? [],
    locales: Object.keys(manifest.pages.find((p) => p.path === pagePath)?.langs ?? {}).map(
      (code) => ({ code, url: `${base}/${code}/${pagePath}` }),
    ),
    renderMode: "html",
    markdown: "",
    html: variant.html,
  };
}

/** A language-relative site path as the redirect table spells it: no
 *  leading slash, no `..` hop, not a URL. Returns null for anything else. */
function redirectPath(value: string): string | null {
  const path = value.trim().replace(/^\/+/, "");
  if (path === "" || /^[a-z][a-z0-9+.-]*:/i.test(path) || /[\\?#]/.test(path)) return null;
  const segments = path.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) return null;
  return segments.join("/");
}

/** The language-negotiated stubs for the CONFIGURED redirects (SPEC §2.5).
 *
 * Each `from` becomes the same stub a flat page gets: it negotiates
 * the browser's language over the languages the TARGET page exists in, and
 * lands on the default language otherwise.
 *
 * MUT: M-red-page-wins — a `from` that is also a real page must be SKIPPED:
 * the page loop already wrote that path (as a stub over the flat
 * page, or the authored page itself), and a redirect stub written over it
 * would send the reader round in circles.
 *
 * MUT: M-red-target-langs — the stub must negotiate over the TARGET's
 * languages, not the site's: a language without that page must not be
 * offered a URL that 404s. A target the manifest does not know is still
 * written (over every language) and reported — never silently dropped. */
export function redirectStubs(manifest: Manifest): {
  /** Stubs to write, one per redirect. */
  stubs: { path: string; html: string }[];
  /** Redirects that wrote nothing, and why. */
  skipped: { from: string; to: string; reason: string }[];
  /** Redirects that wrote a stub on a assumption worth a look. */
  warnings: { from: string; to: string; reason: string }[];
} {
  const base = manifest.site.base;
  const stubs: { path: string; html: string }[] = [];
  const skipped: { from: string; to: string; reason: string }[] = [];
  const warnings: { from: string; to: string; reason: string }[] = [];
  const pagePaths = new Set(manifest.pages.map((p) => p.path));
  for (const redirect of manifest.redirects ?? []) {
    const from = redirectPath(redirect.from);
    // A `#fragment` on the target is the author's deep link: negotiate the
    // PATH half, then re-attach the fragment to every language URL, so a
    // moved `v1.html#install` still lands on the anchor (the shell lane
    // replaces the jump page that used to carry it).
    const rawTarget = redirect.to.trim();
    const hashAt = rawTarget.indexOf("#");
    const frag = hashAt >= 0 ? rawTarget.slice(hashAt + 1) : "";
    const target = hashAt >= 0 ? rawTarget.slice(0, hashAt) : rawTarget;
    const withFrag = (url: string): string => (frag !== "" ? `${url}#${frag}` : url);
    const to = redirectPath(target);
    if (!from) {
      skipped.push({ from: redirect.from, to: redirect.to, reason: "from is not a language-relative path" });
      continue;
    }
    if (pagePaths.has(from)) {
      skipped.push({ from: redirect.from, to: redirect.to, reason: "a real page has this path" });
      continue;
    }
    // Off-site targets: one URL, no negotiation (an empty map makes the
    // stub land on its default for every visitor). Protocol-relative
    // (`//host/x`) counts — the ENGINE declares it external too
    // (`normalize_redirect_target`), and treating it as a site path here
    // rewrote it into `/en/cdn.example.org/x` (R6, 2026-12-03).
    if (/^(https?:)?\/\//i.test(target)) {
      stubs.push({
        path: from,
        html: redirectStub({ defaultUrl: withFrag(target), langUrls: [], favicon: manifest.site.favicon }),
      });
      continue;
    }
    if (!to) {
      skipped.push({ from: redirect.from, to: redirect.to, reason: "to is not a language-relative path or a URL" });
      continue;
    }
    let langUrls = buildRedirectTargets(manifest, to);
    if (langUrls.length === 0) {
      // Unknown target: offer every language rather than nothing, and say so.
      langUrls = manifest.site.langs.map((l) => ({ code: l.code, url: `${base}/${l.code}/${to}` }));
      warnings.push({
        from: redirect.from,
        to: redirect.to,
        reason: `target ${to} is not a page of this build — the stub negotiates over every language`,
      });
    }
    const fragTarget = (t: { code: string; url: string }): { code: string; url: string } => ({
      code: t.code,
      url: withFrag(t.url),
    });
    stubs.push({
      path: from,
      html: redirectStub({
        defaultUrl: withFrag(defaultRedirectUrl(langUrls, manifest.site.defaultLang)),
        langUrls: langUrls.map(fragTarget),
        favicon: manifest.site.favicon,
      }),
    });
  }
  return { stubs, skipped, warnings };
}
/** The redirect targets a flat page negotiates over: one URL per
 * language the page exists in (round 9 of PR #119: this assembly lived
 * in the un-unit-tested orchestrator, where dropping 8 of 9 targets
 * left every gate green — M43). */
export function buildRedirectTargets(
  manifest: Manifest,
  pagePath: string,
): { code: string; url: string }[] {
  const base = manifest.site.base;
  const page = manifest.pages.find((p) => p.path === pagePath);
  return Object.keys(page?.langs ?? {}).map((code) => ({
    code,
    url: `${base}/${code}/${pagePath}`,
  }));
}

/** The page a language root opens on: a language's landing page,
 * resolved from the pages that actually exist for it.
 *
 * MUT: R1 (no `index.html` in the language) — the root stub used to send
 * every visitor to `<lang>/`, a URL that only resolves when the docs tree
 * gives that language a README/index. Sites without one (the hub) answered
 * GitHub Pages' own 404 for their domain root. MUT: R2 (a language with
 * `intro.html` but no README) — `intro.html` is the per-language landing
 * name the hub standardises on (`docs/<lang>/intro.md`, the SUMMARY's
 * lead row), so it outranks alphabetical order. MUT: R3 (a language with
 * neither) — falls to its first page rather than a dead URL.
 *
 * Order: `index.html` (a README/index folded into its directory — the
 * name lagrange's own docs use), then `intro.html` (only ever at the
 * language root; a nested `guides/intro.html` is NOT honoured), then the
 * first page the build lists for that language. */
export function languageEntryPath(manifest: Manifest, code: string): string | null {
  const existing = manifest.pages.filter((p) => code in p.langs).map((p) => p.path);
  if (existing.includes("index.html")) return "index.html";
  if (existing.includes("intro.html")) return "intro.html";
  return existing[0] ?? null;
}

/** The `<lang>/index.html` stubs the build must ALSO write, so a typed
 * directory URL opens (a language without a README/index has no page
 * there, and the host answers its own 404).
 *
 * The `index.html` arm is load-bearing and easy to lose: when a language
 * DOES author a landing page, the page loop has already written
 * `<lang>/index.html`, and a stub written over it replaces real content
 * with a redirect to itself. MUT: M17 (round 12 — deleting this skip
 * overwrote a planted authored page with `url=/en/guides/architecture.html`).
 *
 * Pure so it can be unit-tested: the script that writes these is not in any
 * test's import graph, which is how the guard went unguarded for six rounds. */
export function languageRootStubs(
  manifest: Manifest,
): { path: string; html: string }[] {
  const base = manifest.site.base;
  const out: { path: string; html: string }[] = [];
  for (const lang of manifest.site.langs) {
    const entry = languageEntryPath(manifest, lang.code);
    if (!entry || entry === "index.html") continue;
    const url = `${base}/${lang.code}/${entry}`;
    out.push({
      path: `${lang.code}/index.html`,
      html: redirectStub({
        defaultUrl: url,
        langUrls: [{ code: lang.code, url }],
        favicon: manifest.site.favicon,
      }),
    });
  }
  return out;
}

/** The root index negotiates over the language landing pages. */
export function buildRootRedirectTargets(manifest: Manifest): {
  code: string;
  url: string;
}[] {
  const base = manifest.site.base;
  return manifest.site.langs
    .map((l) => {
      const entry = languageEntryPath(manifest, l.code);
      return entry ? { code: l.code, url: `${base}/${l.code}/${entry}` } : null;
    })
    .filter((t): t is { code: string; url: string } => t !== null);
}

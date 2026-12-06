// SSR-lane template + redirect-stub guards (PR #119 round 3).
// MUT anchors name the mutation each pin survives.
// The redirect targets and the language-root stubs are assembled here so
// every one of them is reachable by a unit test.

import { describe, expect, it } from "vitest";
import {
  buildPageData,
  buildRedirectTargets,
  buildRootRedirectTargets,
  escapeJsonForScript,
  languageEntryPath,
  languageRootStubs,
  pageTemplate,
  redirectStubs,
  resolveClientAssetsFrom,
  type ClientAssets,
  type Manifest,
  type ManifestPageLang,
} from "../template";
import { escapeAttr } from "../redirect";
import type { DocsPageData } from "../types";

const assets: ClientAssets = { entryJs: "docsMain-abc.js", cssFiles: ["docsMain-abc.css"] };

function site(overrides: Partial<Manifest["site"]> = {}): Manifest["site"] {
  return {
    title: "Lagrange",
    description: "d",
    logo: "/logo.webp",
    base: "",
    defaultLang: "en",
    langs: [
      { code: "en", label: "English" },
      { code: "zh-Hans", label: "简体中文" },
    ],
    buildStamp: "0.2.12 · 2026-11-22",
    favicon: null,
    ...overrides,
  };
}

function render(opts: { base?: string; math?: boolean; favicon?: string | null } = {}): string {
  const base = opts.base ?? "";
  return pageTemplate({
    site: site({ base, favicon: opts.favicon ?? null }),
    lang: "en",
    title: "Architecture",
    url: `${base}/en/guides/architecture.html`,
    body: "<p>body</p>",
    dataJson: "{}",
    assets,
    base,
    math: opts.math ?? false,
  });
}

describe("pageTemplate boot recovery watcher", () => {
  it("ships inline UNDER the module tag and reloads once via sessionStorage", () => {
    const html = render();
    const moduleAt = html.indexOf('<script type="module"');
    const watcherAt = html.indexOf("lagrange-boot-reload");
    expect(moduleAt).toBeGreaterThanOrEqual(0);
    expect(watcherAt).toBeGreaterThan(moduleAt);
    // Once-only: a broken build must not reload-loop the reader.
    expect(html).toContain("sessionStorage.getItem(KEY)");
    expect(html).toContain("sessionStorage.setItem(KEY");
    // Cache-buster so the CDN serves the NEW html on the recovery pass.
    expect(html).toContain("searchParams.set('lr'");
  });

  it("every page gets the watcher, base or not", () => {
    for (const base of ["", "/repo"]) {
      expect(render({ base })).toContain("lagrange-boot-reload");
    }
  });
});

describe("pageTemplate asset URLs", () => {
  it("carries the site base on the client JS and CSS", () => {
    const html = render({ base: "/repo" });
    expect(html).toContain('src="/repo/assets/docs/docsMain-abc.js"');
    expect(html).toContain('href="/repo/assets/docs/docsMain-abc.css"');
  });

  // M11: the exact round-2 regression. A root-absolute KaTeX URL
  // resolves OUTSIDE a subpath deployment and math dies there.
  it("carries the site base on the KaTeX vendor pair (subpath deploy)", () => {
    const html = render({ base: "/repo", math: true });
    expect(html).toContain('href="/repo/assets/vendor/katex.min.css"');
    expect(html).toContain('src="/repo/assets/vendor/katex.min.js"');
    expect(html).not.toContain('href="/assets/vendor/katex');
    expect(html).not.toContain('src="/assets/vendor/katex');
  });

  // Round 6 S1: the lane must NOT link the Rust lane's whole-page sheet.
  // Doing so hijacked the hikari shell (`:root`/`body`/`.content` rules:
  // a 913px viewport got a 1549px non-scrolling shell, and light mode
  // went illegible). The body's content styles ship INSIDE the bundle,
  // scoped under .lagrange-docs-body.
  it("links the component sheet + the bundle, never the legacy page sheet", () => {
    const html = render({ base: "/repo" });
    expect(html).not.toContain("theme.css");
    expect(html).toContain('href="/repo/assets/docs/hikari-components.css"');
    expect(html).toContain('href="/repo/assets/docs/docsMain-abc.css"');
    const hrefs = [...html.matchAll(/<link rel="stylesheet" href="([^"]+)"/g)].map((m) => m[1]);
    expect(hrefs, "component sheet then bundle, both base-prefixed").toEqual([
      "/repo/assets/docs/hikari-components.css",
      "/repo/assets/docs/docsMain-abc.css",
    ]);
  });

  it("omits the KaTeX pair entirely on non-math pages", () => {
    expect(render({ math: false })).not.toContain("katex.min");
  });

  it("escapes quotes in interpolated values", () => {
    const html = render({ favicon: '/a"b.webp' });
    expect(html).toContain('href="/a&quot;b.webp"');
    expect(html).not.toContain('href="/a"b.webp"');
  });
});

describe("escapeAttr (M10)", () => {
  it("neutralizes every attribute-breaking character", () => {
    expect(escapeAttr('a"b')).toBe("a&quot;b");
    expect(escapeAttr("a&b")).toBe("a&amp;b");
    expect(escapeAttr("a<b")).toBe("a&lt;b");
    expect(escapeAttr("-")).toBe("-");
  });
});

describe("escapeJsonForScript", () => {
  it("cannot close the carrier script tag", () => {
    const out = escapeJsonForScript('{"a":"</script><script>alert(1)</script>"}');
    expect(out).not.toContain("</script>");
    expect(out).toContain("\\u003c/script");
  });

  it("neutralizes a comment-close sequence", () => {
    expect(escapeJsonForScript('{"a":"-->"}')).toBe('{"a":"--\\u003e"}');
  });
});

describe("resolveClientAssetsFrom (M12)", () => {
  it("strips the build's assets/ prefix so URLs do not double-prefix", () => {
    const out = resolveClientAssetsFrom({
      "src/docsShell/docsMain.ts": {
        file: "assets/docsMain-abc.js",
        isEntry: true,
        css: ["assets/docsMain-abc.css", "assets/other.css"],
      },
    } as never);
    expect(out.entryJs).toBe("docsMain-abc.js");
    expect(out.cssFiles).toEqual(["docsMain-abc.css", "other.css"]);
  });

  it("refuses a manifest without the docs entry instead of emitting a dead script tag", () => {
    expect(() =>
      resolveClientAssetsFrom({ "index.html": { file: "assets/x.js", isEntry: true } } as never),
    ).toThrow(/docsMain/);
  });

  it("falls back to the standalone merged sheet when cssCodeSplit is off", () => {
    // The docs-client build ships `cssCodeSplit: false` (the async-chunk
    // style loss): vite 8 emits ONE stylesheet as its own manifest entry
    // and leaves the docsMain entry's `css` EMPTY. The template must link
    // that sheet or every page renders unstyled.
    // MUT:css-manifest-fallback: removing the fallback never keeps this
    // suite green — the assertion below is that direction's named killer.
    const out = resolveClientAssetsFrom({
      "src/docsShell/docsMain.ts": { file: "assets/docsMain-abc.js", isEntry: true } as never,
      "style-hash.css": { file: "assets/style-hash.css" } as never,
      "assets/HkTimeZoneGlobe-x.css": { file: "assets/HkTimeZoneGlobe-x.css" } as never,
    } as never);
    expect(out.entryJs).toBe("docsMain-abc.js");
    expect(out.cssFiles).toEqual(["style-hash.css", "HkTimeZoneGlobe-x.css"]);
  });

  it("split-mode css keeps winning over the fallback (no eager async sheets)", () => {
    const out = resolveClientAssetsFrom({
      "src/docsShell/docsMain.ts": {
        file: "assets/docsMain-abc.js",
        isEntry: true,
        css: ["assets/docsMain-abc.css"],
      } as never,
      "HkTimeZoneGlobe-x.css": { file: "assets/HkTimeZoneGlobe-x.css" } as never,
    } as never);
    expect(out.cssFiles).toEqual(["docsMain-abc.css"]);
  });
});

describe("buildPageData", () => {
  it("emits one locale URL per language the page exists in", () => {
    const manifest: Manifest = {
      site: site({ base: "/repo" }),
      pages: [
        {
          path: "guides/a.html",
          langs: {
            en: { title: "A", html: "<p>x</p>", math: false },
            "zh-Hans": { title: "甲", html: "<p>甲</p>", math: true },
          },
        },
      ],
      navs: { en: [{ title: "G", href: "" }] },
    };
    const data = buildPageData(manifest, "guides/a.html", "zh-Hans", manifest.pages[0].langs["zh-Hans"]);
    expect(data.url).toBe("/repo/zh-Hans/guides/a.html");
    expect(data.locales).toEqual([
      { code: "en", url: "/repo/en/guides/a.html" },
      { code: "zh-Hans", url: "/repo/zh-Hans/guides/a.html" },
    ]);
    expect(data.title).toBe("甲");
    expect(data.renderMode).toBe("html");
  });
});

describe("redirect target assembly (round 9 M43)", () => {
  const manifest: Manifest = {
    site: site({ base: "/repo", defaultLang: "en" }),
    pages: [
      {
        path: "guides/a.html",
        langs: {
          en: { title: "A", html: "<p>x</p>", math: false },
          "zh-Hans": { title: "甲", html: "<p>甲</p>", math: false },
        },
      },
    ],
    navs: {},
  };

  it("builds one target per language the page exists in", () => {
    expect(buildRedirectTargets(manifest, "guides/a.html")).toEqual([
      { code: "en", url: "/repo/en/guides/a.html" },
      { code: "zh-Hans", url: "/repo/zh-Hans/guides/a.html" },
    ]);
  });

  it("an empty page answers no targets (the stub then lands on default)", () => {
    expect(buildRedirectTargets(manifest, "nope.html")).toEqual([]);
  });

  // The root index negotiates over the language LANDING PAGES, not the
  // bare language directories: `<lang>/` only resolves when the docs
  // tree gives that language a README/index, and a site without one
  // answered the host's 404 from its own domain root (hub, 2026-11-24).
  it("the root index lands on each language's first page when it has no README", () => {
    const targets = buildRootRedirectTargets(manifest);
    expect(targets.map((t) => t.code)).toEqual(["en", "zh-Hans"]);
    // The fixture's only page is guides/a.html — that IS the entry.
    expect(targets[0].url).toBe("/repo/en/guides/a.html");
    expect(targets[1].url).toBe("/repo/zh-Hans/guides/a.html");
  });

  it("a language with intro.html and no README lands on intro.html", () => {
    const m: Manifest = {
      ...manifest,
      pages: [
        { path: "aaa.html", langs: { en: {} as never } },
        { path: "intro.html", langs: { en: {} as never } },
      ],
    };
    expect(languageEntryPath(m, "en")).toBe("intro.html");
  });

  it("a language with a folded README (index.html) lands on its index", () => {
    const m: Manifest = {
      ...manifest,
      pages: [
        { path: "intro.html", langs: { en: {} as never } },
        { path: "index.html", langs: { en: {} as never } },
      ],
    };
    expect(languageEntryPath(m, "en")).toBe("index.html");
  });

  // Round 12 M17: the stub loop used to live in the un-unit-tested SSR
  // script, so deleting the authored-index skip clobbered a real page with
  // a self-redirect and 81 tests stayed green.
  it("writes a <lang>/index.html stub for a language with no authored index", () => {
    const stubs = languageRootStubs(manifest);
    expect(stubs.map((s) => s.path)).toEqual(["en/index.html", "zh-Hans/index.html"]);
    expect(stubs[0].html).toContain('url=/repo/en/guides/a.html');
  });

  it("does NOT write a stub over a language that authored index.html", () => {
    const m: Manifest = {
      ...manifest,
      pages: [
        { path: "index.html", langs: { en: {} as never } },
        { path: "intro.html", langs: { "zh-Hans": {} as never } },
      ],
    };
    // MUT: M17 (dropping the `entry === "index.html"` skip) — `en` then gets
    // a stub that redirects to itself, replacing the authored page.
    expect(languageRootStubs(m).map((s) => s.path)).toEqual(["zh-Hans/index.html"]);
  });

  it("a configured language with no pages yields no root target", () => {
    const m: Manifest = {
      ...manifest,
      site: site({ langs: [{ code: "en", label: "English" }, { code: "ja", label: "日本語" }] }),
      pages: [{ path: "intro.html", langs: { en: {} as never } }],
    };
    expect(languageEntryPath(m, "ja")).toBeNull();
    expect(buildRootRedirectTargets(m).map((t) => t.code)).toEqual(["en"]);
  });
});

/** `lagrange.toml`'s `[[redirects]]` (SPEC §2.5): every `from` becomes the
 *  same language-negotiated stub a legacy flat page gets. */
describe("configured redirects", () => {
  const variant: ManifestPageLang = { title: "T", html: "", math: false };
  const manifest: Manifest = {
    site: site({ base: "/repo", defaultLang: "en" }),
    pages: [
      {
        path: "components/button.html",
        langs: {
          en: { title: "Button", html: "<p>x</p>", math: false },
          "zh-Hans": { title: "按钮", html: "<p>甲</p>", math: false },
        },
      },
      { path: "old/real.html", langs: { en: { title: "R", html: "", math: false } } },
    ],
    navs: {},
  };
  const only = (redirects: Manifest["redirects"] | undefined) =>
    redirectStubs(redirects ? { ...manifest, redirects } : manifest);

  it("MUT:redirect-fragment — a `to` with `#anchor` negotiates the path and lands on the anchor in every language", () => {
    // The manifest's `to` carries the terminal page's fragment (the Rust
    // side re-attaches it after chain resolution): the stub must negotiate
    // over the languages the PAGE exists in — with the anchor on each URL —
    // not skip the redirect because the value is not a bare path.
    const { stubs, skipped } = only([
      { from: "v1.html", to: "old/real.html#install" },
    ]);
    expect(skipped, "the fragment must not skip the stub").toEqual([]);
    expect(stubs).toHaveLength(1);
    expect(stubs[0].path).toBe("v1.html");
    // MUT:redirect-fragment (map half) — the fixture page exists in `en`
    // only: the negotiation map offers exactly that language, anchor
    // intact, and never a fragment-less URL.
    expect(stubs[0].html).toContain("url=/repo/en/old/real.html#install");
    expect(stubs[0].html).toContain('"en":"/repo/en/old/real.html#install"');
    expect(stubs[0].html).not.toContain('"en":"/repo/en/old/real.html"');
  });

  it("writes one stub per `from`, negotiating over the TARGET's languages", () => {
    const { stubs, skipped, warnings } = only([
      { from: "components/layer1/button.html", to: "components/button.html" },
    ]);
    expect(stubs.map((s) => s.path)).toEqual(["components/layer1/button.html"]);
    // The default language's URL is the meta-refresh + canonical target…
    expect(stubs[0]!.html).toContain('content="0;url=/repo/en/components/button.html"');
    // …and both languages the target exists in are negotiable.
    expect(stubs[0]!.html).toContain('"/repo/en/components/button.html"');
    expect(stubs[0]!.html).toContain('"/repo/zh-Hans/components/button.html"');
    expect(skipped).toEqual([]);
    expect(warnings).toEqual([]);
  });

  // MUT: M-red-page-wins — writing a stub over a real page's path would
  // replace that page with a redirect (possibly to itself).
  it("skips a `from` that is a real page's path — the page wins", () => {
    const { stubs, skipped } = only([{ from: "old/real.html", to: "components/button.html" }]);
    expect(stubs).toEqual([]);
    expect(skipped).toEqual([
      { from: "old/real.html", to: "components/button.html", reason: "a real page has this path" },
    ]);
  });

  // MUT: M-red-target-langs — a language WITHOUT the target page must not
  // be offered: its URL would 404 on arrival.
  it("offers only the languages the TARGET page exists in", () => {
    const { stubs } = only([{ from: "new.html", to: "old/real.html" }]);
    // The negotiation map carries exactly the target's languages.
    expect(stubs[0]!.html).toMatch(/var map = \{"en":"\/repo\/en\/old\/real\.html"\};/);
    expect(stubs[0]!.html).not.toContain("/repo/zh-Hans/old/real.html");
  });

  // MUT: M-red-same-base — a redirect's destination must be built by the
  // SAME formula as every ordinary page's flat→language stub. A reader of
  // the source took `${base}/${lang}/${to}` for a doubled base on a
  // sub-path site (R3 of the engine PR, 2026-12-03); this pins that `base`
  // here is exactly the site's own sub-path prefix, once — the form the
  // deployed sub-path sites already serve for every page.
  it("builds a redirect's destination exactly like an ordinary page's stub, base included once", () => {
    const subPath = {
      ...manifest,
      site: { ...manifest.site, base: "/docs" },
      redirects: [{ from: "old/a.html", to: "components/button.html" }],
    };
    const page = buildRedirectTargets(subPath, "components/button.html").find((l) => l.code === "en")!.url;
    const { stubs } = redirectStubs(subPath);
    expect(page).toBe("/docs/en/components/button.html");
    expect(stubs[0]!.html).toContain(`"${page}"`);
    expect(stubs[0]!.html).not.toContain("/docs/docs/");
  });

  // MUT: M-red-protocol-relative — the engine declares `//host/x` external
  // (`normalize_redirect_target`), so the stub must send the reader THERE,
  // not rewrite the authority into a site path under the default language
  // (R6, 2026-12-03: `/en/cdn.example.org/x`).
  it("treats a protocol-relative target as off-site, like the engine does", () => {
    const { stubs, skipped } = only([{ from: "old/cdn.html", to: "//cdn.example.org/x" }]);
    expect(stubs.map((entry) => entry.path)).toEqual(["old/cdn.html"]);
    expect(stubs[0]!.html).toContain("url=//cdn.example.org/x");
    expect(stubs[0]!.html).not.toContain("/en/cdn.example.org");
    expect(skipped).toEqual([]);
  });

  // MUT: M-red-scheme-case — the stub writer is case-insensitive on the
  // scheme (the engine folds too), and an upper-spelled URL must travel
  // verbatim: its authority is not a site path (R8, 2026-12-03). Dropping
  // the `i` flag turns this case green-into-red.
  it("treats an upper-spelled scheme as off-site and preserves its case", () => {
    const { stubs, skipped } = only([{ from: "old/upper.html", to: "HTTPS://Elsewhere.Example/Y" }]);
    expect(stubs.map((entry) => entry.path)).toEqual(["old/upper.html"]);
    expect(stubs[0]!.html).toContain("url=HTTPS://Elsewhere.Example/Y");
    expect(stubs[0]!.html).not.toContain("/en/HTTPS");
    expect(skipped).toEqual([]);
  });

  it("accepts a leading slash and normalizes it away", () => {
    const { stubs } = only([
      { from: "/components/layer1/button.html", to: "/components/button.html" },
    ]);
    expect(stubs.map((s) => s.path)).toEqual(["components/layer1/button.html"]);
    expect(stubs[0]!.html).toContain("url=/repo/en/components/button.html");
  });

  it("refuses paths that escape the site or are not paths", () => {
    const { stubs, skipped } = only([
      { from: "../elsewhere.html", to: "components/button.html" },
      { from: "components/button.html?x=1", to: "components/button.html" },
      { from: "", to: "components/button.html" },
      { from: "fine.html", to: "../up.html" },
      { from: "fine-too.html", to: "" },
    ]);
    expect(stubs).toEqual([]);
    expect(skipped.map((s) => s.reason)).toEqual([
      "from is not a language-relative path",
      "from is not a language-relative path",
      "from is not a language-relative path",
      "to is not a language-relative path or a URL",
      "to is not a language-relative path or a URL",
    ]);
  });

  it("still writes a stub for an unknown target, over every language, and says so", () => {
    const { stubs, skipped, warnings } = only([{ from: "a.html", to: "not-built/yet.html" }]);
    expect(skipped).toEqual([]);
    expect(stubs[0]!.html).toContain('"/repo/en/not-built/yet.html"');
    expect(stubs[0]!.html).toContain('"/repo/zh-Hans/not-built/yet.html"');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]!.reason).toContain("not a page of this build");
  });

  it("sends an off-site target straight there, without negotiation", () => {
    const { stubs } = only([{ from: "moved.html", to: "https://example.com/new.html" }]);
    expect(stubs[0]!.html).toContain('content="0;url=https://example.com/new.html"');
    expect(stubs[0]!.html).toContain(
      'location.replace(pick(map, tags) || "https://example.com/new.html")',
    );
  });

  it("writes nothing for a manifest without redirects (an older build)", () => {
    expect(only(undefined)).toEqual({ stubs: [], skipped: [], warnings: [] });
  });

  it("one language-negotiated stub per `from`, whatever the target resolves to", () => {
    const { stubs } = only([
      { from: "a.html", to: "components/button.html" },
      { from: "b.html", to: "old/real.html" },
      { from: "c.html", to: "https://example.com/" },
    ]);
    expect(new Set(stubs.map((s) => s.path)).size).toBe(3);
  });
});

describe("buildPageData — the sidebar expand policy (SPEC §2.4)", () => {
  const page = (langs: Record<string, ManifestPageLang>): Manifest["pages"][number] => ({
    path: "guides/a.html",
    langs,
  });
  const withExpand = (sidebarExpand: "all" | "auto" | undefined): DocsPageData["site"] => {
    const en: ManifestPageLang = { title: "A", html: "", math: false };
    const m: Manifest = { site: site({ sidebarExpand }), pages: [page({ en })], navs: {} };
    return buildPageData(m, "guides/a.html", "en", en).site;
  };

  it("passes the manifest's policy through as a settled value", () => {
    expect(withExpand("auto").sidebarExpand).toBe("auto");
    expect(withExpand("all").sidebarExpand).toBe("all");
  });

  // MUT: M-sidebar-expand-default — a manifest from before the field
  // existed must land on "all", the behaviour every existing site has.
  it("resolves an absent field to \"all\"", () => {
    expect(withExpand(undefined).sidebarExpand).toBe("all");
  });

  it("embeds the page's demo keys alongside its html", () => {
    const m: Manifest = {
      site: site(),
      pages: [page({ en: { title: "A", html: "<p>x</p>", math: false, demos: ["aaaaaaaaaaaaaaaa"] } })],
      navs: {},
    };
    // The SSR step renders the examples into `html` first; the payload
    // carries the result and nothing else changes about the page data.
    expect(buildPageData(m, "guides/a.html", "en", m.pages[0]!.langs.en!).html).toBe("<p>x</p>");
  });
});

describe("speculation rules (smooth in-site navigation)", () => {
  // MUT:smooth-nav-rules — the page head carries the browser's own
  // prefetch/prerender contract: hover-started, same-origin only, so an
  // in-site link click lands on an already-rendered document instead of
  // painting the MPA white gap. Losing either half never pins the fix: the
  // rules element always stays inside the HEAD (speculations are
  // head-scoped), and BOTH halves are required — prefetch (Firefox 137+
  // honors it) and prerender (Chromium's instant landing).
  it("MUT:smooth-nav-rules — injects the rules element into the head, same-origin scoped, moderate eagerness", () => {
    const html = render();
    const rulesAt = html.indexOf('<script type="speculationrules">');
    const headEnd = html.indexOf("</head>");
    expect(rulesAt, "rules element missing from the page").toBeGreaterThanOrEqual(0);
    expect(rulesAt, "rules element must sit inside <head>").toBeLessThan(headEnd);

    const rulesJson = html.slice(
      html.indexOf(">", rulesAt) + 1,
      html.indexOf("</script>", rulesAt),
    );
    const parsed = JSON.parse(rulesJson) as Record<
      string,
      Array<{ eagerness: string; where: { href_matches: string } }>
    >;
    for (const half of ["prefetch", "prerender"]) {
      const rule = parsed[half]?.[0];
      expect(rule, `the ${half} half is required`).toBeTruthy();
      expect(rule.eagerness).toBe("moderate");
      expect(rule.where.href_matches).toBe("/*");
    }
  });
});

/** The site icon rides EVERY emitted head: full pages (long-standing) and
 * now the redirect stubs too — a visitor who only ever sees a stub (a
 * typed flat path, the site root, a language root) keeps the site icon in
 * the tab instead of the browser default. */
describe("favicon passthrough", () => {
  const ICON = "https://celestia.world/logos/hikari.webp";

  it("pageTemplate emits the icon link from the manifest value", () => {
    const html = render({ favicon: ICON });
    expect(html).toContain(`<link rel="icon" href="${ICON}">`);
  });

  it("pageTemplate omits the link when the site has no icon", () => {
    expect(render({ favicon: null })).not.toContain('rel="icon"');
  });

  it("escapeAttr neutralizes a hostile favicon value", () => {
    const html = render({ favicon: 'x" onerror="y' });
    expect(html).toContain('href="x&quot; onerror=&quot;y"');
  });

  it("MUT:stub-favicon — configured redirects carry the icon in their head", () => {
    const variant: ManifestPageLang = { title: "T", html: "", math: false };
    const manifest: Manifest = {
      site: site({ base: "/repo", favicon: ICON }),
      pages: [{ path: "real.html", langs: { en: variant } }],
      navs: {},
      redirects: [{ from: "legacy.html", to: "real.html" }],
    };
    const { stubs } = redirectStubs(manifest);
    expect(stubs).toHaveLength(1);
    expect(stubs[0].html).toContain(`<link rel="icon" href="${ICON}">`);
    // And a site without an icon keeps the stub head bare, as before.
    const bare = redirectStubs({ ...manifest, site: site({ base: "/repo", favicon: null }) });
    expect(bare.stubs[0].html).not.toContain('rel="icon"');
  });

  it("MUT:stub-favicon — language root stubs carry the icon too", () => {
    const variant: ManifestPageLang = { title: "T", html: "", math: false };
    const manifest: Manifest = {
      site: site({ base: "", favicon: ICON }),
      pages: [
        { path: "intro.html", langs: { en: variant, "zh-Hans": variant } },
      ],
      navs: {},
    };
    for (const stub of languageRootStubs(manifest)) {
      expect(stub.html, stub.path).toContain(`<link rel="icon" href="${ICON}">`);
    }
  });
});

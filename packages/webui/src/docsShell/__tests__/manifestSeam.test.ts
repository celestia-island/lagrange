// Seam test: the Rust→TS manifest contract. The fixture below is the
// byte shape src/webui_lane.rs serializes — the Rust serialization test
// (webui_lane.rs, "manifest_serializes_the_page_contract_the_renderer_
// parses") pins the same keys from its side; this file pins the TS side.
// Both halves exist because review round 2 of PR #119 caught a silent
// break: Rust emitted snake_case (`default_lang`), TS read camelCase,
// every fixture was hand-built, and both gates stayed green while
// redirects landed on the wrong language.
import { describe, expect, it } from "vitest";
import { defaultRedirectUrl, redirectStub } from "../redirect";
import { languageRootStubs, pageTemplate, type Manifest } from "../template";

/** EXACT Rust-emitted shape (serde camelCase). Keep in lockstep with
 *  the Rust test's structs. The live-example additions — a page variant's
 *  `demos`, the top-level `demos` source table, `redirects`, the site's
 *  `sidebarExpand`, a nav node's `fallback` (SPEC §2.3–2.5) — are all
 *  OPTIONAL on the TS side, so a manifest from before they existed still
 *  parses (pinned below). */
const RUST_MANIFEST_JSON = `{
  "site": {
    "title": "Lagrange",
    "description": "d",
    "logo": "/logo.webp",
    "base": "",
    "defaultLang": "zh-Hans",
    "langs": [
      { "code": "en", "label": "English" },
      { "code": "zh-Hans", "label": "简体中文" }
    ],
    "buildStamp": "0.2.12 · 2026-11-22",
    "favicon": "https://celestia.world/logos/lagrange.webp",
    "sidebarExpand": "auto"
  },
  "pages": [
    {
      "path": "guides/architecture.html",
      "langs": {
        "en": { "title": "Architecture", "html": "<p>x</p>", "math": false,
                "demos": ["bd2c999f818e038e", "07256a06c2996d42"] },
        "zh-Hans": { "title": "架构", "html": "<p>正文</p>", "math": true,
                     "demos": ["bd2c999f818e038e"] }
      }
    }
  ],
  "demos": {
    "40c87bf3a1fd738a": { "tsx": "export default () => <p>hi</p>;", "rust": "rsx! { Button { \\"Primary\\" } }", "rustHtml": "<button>Primary</button>" }
  },
  "navs": {
    "en": [
      { "title": "Guides", "href": "", "icon": "book-open", "children": [
        { "title": "Architecture", "href": "guides/architecture.html" },
        { "title": "Only in Chinese", "href": "/en/guides/zh-only.html", "fallback": true }
      ] }
    ]
  },
  "redirects": [ { "from": "guides/old.html", "to": "guides/architecture.html" } ]
}`;

describe("docs-manifest Rust→TS seam", () => {
  it("parses the Rust-emitted JSON into the fields the renderer reads", () => {
    const m = JSON.parse(RUST_MANIFEST_JSON) as Manifest;
    // The two fields the snake_case regression blanked.
    expect(m.site.defaultLang).toBe("zh-Hans");
    expect(m.site.buildStamp).toBe("0.2.12 · 2026-11-22");
    // The site icon: pinned on the Rust side by webui_lane.rs's
    // serialization test (same URL form) — a rename or a null-vs-absent
    // drift here must not be able to blank every page's tab icon while
    // both gates stay green.
    expect(m.site.favicon).toBe("https://celestia.world/logos/lagrange.webp");
    expect(m.site.langs).toHaveLength(2);
    expect(m.pages[0]?.langs["zh-Hans"]?.math).toBe(true);
    expect(m.navs["en"]?.[0]?.children?.[0]?.href).toBe("guides/architecture.html");
  });

  // MUT: M-manifest-favicon-seam — the Rust-emitted icon value must
  // reach EVERY emitted head through the parsed manifest (page heads and
  // redirect stubs alike). Breaking either pass — dropping the field on
  // the way into pageTemplate, or losing it between the manifest and a
  // stub — turns this test red while every unit-level fixture (which
  // builds Manifest objects by hand) stays green.
  it("carries the Rust-emitted favicon into page heads and redirect stubs", () => {
    const m = JSON.parse(RUST_MANIFEST_JSON) as Manifest;
    const assets = { entryJs: "docsMain-abc.js", cssFiles: ["docsMain-abc.css"] };
    const page = pageTemplate({
      site: m.site,
      lang: "en",
      title: "Architecture",
      url: "/en/guides/architecture.html",
      body: "<p>x</p>",
      dataJson: "{}",
      assets,
      base: "",
      math: false,
    });
    expect(page).toContain(
      '<link rel="icon" href="https://celestia.world/logos/lagrange.webp">',
    );
    const stubs = languageRootStubs(m);
    // The fixture has no authored index, so BOTH languages must yield a
    // root stub — a zero-iteration loop would silently pass the tail.
    expect(stubs.map((s) => s.path)).toEqual(["en/index.html", "zh-Hans/index.html"]);
    for (const stub of stubs) {
      expect(stub.html, stub.path).toContain(
        '<link rel="icon" href="https://celestia.world/logos/lagrange.webp">',
      );
    }
  });

  it("parses the live-example additions under their camelCase names", () => {
    const m = JSON.parse(RUST_MANIFEST_JSON) as Manifest;
    // MUT: M-manifest-demo-keys — a page variant's keys are `demos`.
    expect(m.pages[0]?.langs["en"]?.demos).toEqual(["bd2c999f818e038e", "07256a06c2996d42"]);
    expect(m.demos?.["40c87bf3a1fd738a"]).toEqual({
      tsx: "export default () => <p>hi</p>;",
      rust: 'rsx! { Button { "Primary" } }',
      rustHtml: "<button>Primary</button>",
    });
    expect(m.redirects).toEqual([{ from: "guides/old.html", to: "guides/architecture.html" }]);
    expect(m.site.sidebarExpand).toBe("auto");
    // MUT: M-manifest-nav-fields — the section icon and the fallback flag.
    expect(m.navs["en"]?.[0]?.icon).toBe("book-open");
    expect(m.navs["en"]?.[0]?.children?.[0]?.fallback).toBeUndefined();
    expect(m.navs["en"]?.[0]?.children?.[1]?.fallback).toBe(true);
    expect(m.navs["en"]?.[0]?.children?.[1]?.href).toBe("/en/guides/zh-only.html");
  });

  // MUT: M-manifest-optional-additions — a manifest from BEFORE the
  // additions must read as "no examples, no redirects, expand all": the
  // hydration entry also reads pages cached from a previous deploy.
  it("reads a manifest without the additions as the pre-existing contract", () => {
    const old = JSON.parse(RUST_MANIFEST_JSON) as Record<string, unknown>;
    delete (old.site as Record<string, unknown>).sidebarExpand;
    delete old.demos;
    delete old.redirects;
    for (const variant of Object.values((old.pages as { langs: Record<string, Record<string, unknown>> }[])[0]!.langs)) {
      delete variant.demos;
    }
    const m = old as unknown as Manifest;
    expect(m.site.sidebarExpand).toBeUndefined();
    expect(m.pages[0]?.langs.en?.demos).toBeUndefined();
    expect(m.demos).toBeUndefined();
    expect(m.redirects).toBeUndefined();
  });

  it("redirect fallback honors defaultLang, not alphabetical order", () => {
    const m = JSON.parse(RUST_MANIFEST_JSON) as Manifest;
    // BTreeMap ordering would put "en" first — the default must win.
    const langUrls = m.site.langs.map((l) => ({ code: l.code, url: `/${l.code}/` }));
    expect(defaultRedirectUrl(langUrls, m.site.defaultLang)).toBe("/zh-Hans/");
    // An unknown default degrades to the first listed, never undefined.
    // MUT: M2 (defaultRedirectUrl returning langUrls[0] unconditionally
    // turns this test RED).
    expect(defaultRedirectUrl(langUrls, "xx")).toBe("/en/");
    expect(defaultRedirectUrl([], "en")).toBe("");
  });

  it("the stub embeds the default URL and negotiates by exact + primary subtag", () => {
    const stub = redirectStub({
      defaultUrl: "/zh-Hans/guides/architecture.html",
      langUrls: [
        { code: "en", url: "/en/guides/architecture.html" },
        { code: "zh-Hans", url: "/zh-Hans/guides/architecture.html" },
      ],
    });
    expect(stub).toContain('content="0;url=/zh-Hans/guides/architecture.html"');
    expect(stub).toContain('"/zh-Hans/guides/architecture.html"');
    // Primary-subtag fallback: zh-Hant-TW hits the zh-Hans entry.
    expect(stub).toContain('var short = c.split("-")[0];');
    // Canonical + a no-JS continue link both present.
    expect(stub).toContain('rel="canonical"');
    expect(stub).toContain(">Continue</a>");
  });
});

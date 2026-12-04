// SSR injection of the TSX examples (scripts/demos/ssr-inject.ts, SPEC
// §3.2): the stage's anchor `<!--lg-live-tsx:<tsxKey>-->` — and the no-JS
// copy after it — is replaced with the example's server-rendered markup; a
// key the registry lacks, or an example that throws, fails the build naming
// `lang/path/tsxKey` — or degrades to the no-JS fallback under
// LAGRANGE_DOCS_LENIENT=1. An example that only needs a browser is neither:
// it keeps the fallback in both modes.
// @vitest-environment node — the build-time host. The client-only cases
// below need a host with NO `window` / `requestAnimationFrame`; the default
// is node today, but a happy-dom default would silently turn every one of
// them into a rendered example.
import { createSSRApp, defineComponent, h, type Component } from "vue";
import { renderToString } from "vue/server-renderer";
import { describe, expect, it, vi } from "vitest";

import { BROWSER_ONLY_GLOBALS, missingBrowserGlobal } from "../../src/docsShell/browserOnly.ts";
import {
  LiveDemoSsrError,
  explainLiveDemoError,
  explainMissingDemo,
  fillLiveStages,
  injectLiveDemos,
  liveDemoAnchor,
  liveDemoAnchors,
  type DemoLoaders,
} from "../demos/ssr-inject.ts";
import { rustKey, tsxKey } from "../demos/live-hash";

/** A demo that renders a labelled paragraph. */
function demo(label: string): Component {
  return defineComponent({
    setup() {
      return () => h("p", { class: "demo" }, label);
    },
  });
}

const BROKEN: Component = defineComponent({
  setup() {
    return () => {
      throw new Error("boom in render");
    };
  },
});

const TSX_SOURCE = "export default () => <p>hi</p>;";
const RUST_SOURCE = 'rsx! { Button { variant: ButtonVariant::Primary, "Primary" } }';
const KEY_A = "aaaaaaaaaaaaaaaa";
const KEY_B = "bbbbbbbbbbbbbbbb";
const KEY_X = "0123456789abcdef";
const FALLBACK = "This example needs JavaScript.";

function loaders(extra: Record<string, unknown> = {}): DemoLoaders {
  return {
    [KEY_A]: () => Promise.resolve({ default: demo("example A") }),
    [KEY_B]: () => Promise.resolve({ default: demo("example B") }),
    ...extra,
  };
}

/** A TSX stage as the engine emits it: the anchor, then the no-JS copy. */
const stage = (key: string, fallback: string = FALLBACK): string =>
  `<div class="lg-live-stage" data-lang-group="tsx" data-live-tsx="${key}">${liveDemoAnchor(key)}${fallback}</div>`;

const base = { lang: "en", path: "components/button.html" };

describe("liveDemoAnchors", () => {
  it("lists anchor keys in document order, once each", () => {
    const html = `${stage(KEY_B)}<p>x</p>${stage(KEY_A)}${stage(KEY_B)}`;
    expect(liveDemoAnchors(html)).toEqual([KEY_B, KEY_A]);
    // The escaped spelling inside a code block is text, not an anchor.
    expect(liveDemoAnchors("<code>&lt;!--lg-live-tsx:aaaaaaaaaaaaaaaa--&gt;</code>")).toEqual([]);
  });
});

describe("fillLiveStages — the extent of one replacement", () => {
  const A = liveDemoAnchor(KEY_A);
  const MARKUP = '<div class="lg-live-demo"><p>demo</p></div>';

  // MUT:live-ssr-fallback-left-behind — swapping the comment ALONE prints
  // the no-JS copy right beside the rendered example.
  it("replaces the anchor AND the no-JS copy after it, keeping the stage element", () => {
    const html = `<p>before</p>${stage(KEY_A)}<p>after</p>`;
    expect(fillLiveStages(html, KEY_A, MARKUP)).toBe(
      `<p>before</p><div class="lg-live-stage" data-lang-group="tsx" data-live-tsx="${KEY_A}">${MARKUP}</div><p>after</p>`,
    );
  });

  it("fills every stage of the key, each up to its OWN closing tag", () => {
    const html = `${stage(KEY_A, "one <b>bold</b>")}<hr>${stage(KEY_A, "two")}${stage(KEY_B, "stays")}`;
    expect(fillLiveStages(html, KEY_A, MARKUP)).toBe(
      `<div class="lg-live-stage" data-lang-group="tsx" data-live-tsx="${KEY_A}">${MARKUP}</div><hr>`
        + `<div class="lg-live-stage" data-lang-group="tsx" data-live-tsx="${KEY_A}">${MARKUP}</div>`
        + stage(KEY_B, "stays"),
    );
  });

  it("walks over nested divs, void tags, self-closing tags, quoted '>' and comments in the copy", () => {
    const copy = 'Enable <div class="note" title="a > b">JS</div><br/><img src="x.png"/><!-- <div> not a tag </div --> please';
    expect(fillLiveStages(stage(KEY_A, copy), KEY_A, MARKUP)).toBe(
      `<div class="lg-live-stage" data-lang-group="tsx" data-live-tsx="${KEY_A}">${MARKUP}</div>`,
    );
  });

  it("leaves a later stage's anchor of ANOTHER key untouched", () => {
    const out = fillLiveStages(`${stage(KEY_A)}${stage(KEY_X)}`, KEY_A, MARKUP);
    expect(out).toContain(MARKUP);
    expect(out).toContain(`${liveDemoAnchor(KEY_X)}${FALLBACK}</div>`);
  });

  // MUT:live-ssr-unbounded — a stage that never closes used to degrade to
  // swapping the comment alone, which left the anchor AND the fallback
  // beside real markup; the client then read the leftover anchor as "never
  // rendered" and swapped real markup for the unavailable note (R8,
  // 2026-12-03). The unbounded stage is now the caller's strict/lenient
  // decision, so the function reports it instead of half-swapping.
  it("reports null when the stage never closes", () => {
    expect(fillLiveStages(`${A}${FALLBACK}`, KEY_A, MARKUP)).toBeNull();
  });
  // MUT:live-ssr-unbounded-branch — the strict/lenient SPLIT over an
  // unbounded stage lives in injectLiveDemos, not in fillLiveStages; a
  // whole-branch mutation (always throw / always keep) passes every other
  // test here (R9, 2026-12-03).
  it("injectLiveDemos strict: an unbounded stage is refused by name", async () => {
    const html = `${stage(KEY_A)}<!--stray-->${A}`;
    const err = await injectLiveDemos({ ...base, html, loaders: loaders(), warn: () => {} }).catch(
      (e: unknown) => e,
    );
    expect((err as Error).name).toBe("LiveDemoSsrError");
    expect((err as Error).message).toContain("not balanced");
  });

  // MUT:live-ssr-explain-gate — the advice routing (missing/load get the
  // docs-tree comparison; render/unbounded name their own defect) lived in
  // ssr-docs' orchestrator with no test its mutation could fail (R10,
  // 2026-12-03: dropping the whole gate passed every other test).
  describe("explainLiveDemoError", () => {
    const MISSING_KEY = tsxKey(TSX_SOURCE);
    const manifest = {
      site: { title: "T", description: "d", logo: null, base: "", defaultLang: "en", langs: [{ code: "en", label: "E" }], buildStamp: "s", favicon: null },
      pages: [],
      navs: {},
      demos: {
        [rustKey(RUST_SOURCE)]: { tsx: TSX_SOURCE, rust: RUST_SOURCE, rustHtml: "<button />" },
      },
    } as unknown as Parameters<typeof explainLiveDemoError>[1];
    const fail = (kind: Parameters<typeof explainLiveDemoError>[0]["kind"], key = MISSING_KEY): LiveDemoSsrError =>
      new LiveDemoSsrError("en", "p.html", key, kind, "detail");

    it("routes missing and load failures to the docs-tree comparison", () => {
      for (const kind of ["missing", "load"] as const) {
        const advice = explainLiveDemoError(fail(kind), manifest, explainMissingDemo);
        expect(advice, kind).toContain("registry was built from a different docs tree");
      }
    });
    it("lets render failures and unbounded stages name their own defect", () => {
      for (const kind of ["render", "unbounded"] as const) {
        expect(explainLiveDemoError(fail(kind), manifest, explainMissingDemo), kind).toBe("");
      }
    });
    it("reports an unhashable manifest without pretending the registry is foreign", () => {
      const empty = { ...manifest, demos: {} };
      const advice = explainLiveDemoError(fail("missing"), empty, explainMissingDemo);
      expect(advice).toContain("no example sources to compare against");
    });
  });

  it("injectLiveDemos lenient: an unbounded stage keeps the fallback whole", async () => {
    const html = `${stage(KEY_A)}<!--stray-->${A}`;
    const lines: string[] = [];
    const out = await injectLiveDemos({
      ...base,
      html,
      loaders: loaders(),
      lenient: true,
      warn: (line) => lines.push(line),
    });
    expect(out.rendered).toEqual([]);
    expect(out.kept).toEqual([KEY_A]);
    // Byte-for-byte: no half-swap, the anchor and the fallback survive.
    expect(out.html).toBe(html);
    expect(lines.some((line) => line.includes("not balanced"))).toBe(true);
  });

  it("is a no-op without an anchor", () => {
    expect(fillLiveStages(stage(KEY_B), KEY_A, MARKUP)).toBe(stage(KEY_B));
  });
});

describe("injectLiveDemos", () => {
  it("replaces every stage of an example with its rendered markup", async () => {
    const html = `<h1>Button</h1>${stage(KEY_A)}${stage(KEY_B)}${stage(KEY_A)}`;
    const out = await injectLiveDemos({ ...base, html, declared: [KEY_A, KEY_B], loaders: loaders() });
    expect(out.rendered).toEqual([KEY_A, KEY_B]);
    expect(out.kept).toEqual([]);
    expect(out.html).not.toContain("lg-live-tsx:");
    expect(out.html).not.toContain(FALLBACK);
    expect(out.html.split('class="demo">example A</p>')).toHaveLength(3);
    // The host factory's root wrapper: the hook the stage padding keys off.
    expect(out.html).toContain(
      `<div class="lg-live-stage" data-lang-group="tsx" data-live-tsx="${KEY_A}"><div class="lg-live-demo" data-demo="${KEY_A}"><p class="demo">example A</p></div></div>`,
    );
  });

  it("anchors are the ground truth: an anchor the manifest did not list still renders, with a warning", async () => {
    const lines: string[] = [];
    const out = await injectLiveDemos({
      ...base,
      html: stage(KEY_A),
      declared: [KEY_X],
      loaders: loaders(),
      warn: (line) => lines.push(line),
    });
    expect(out.rendered).toEqual([KEY_A]);
    expect(out.html).toContain("example A");
    expect(lines.join("\n")).toContain(`carries an anchor for demo ${KEY_A} that the manifest does not list`);
    expect(lines.join("\n")).toContain(`lists demo ${KEY_X} but the body carries no anchor for it`);
  });

  it("does not warn when the manifest and the body agree", async () => {
    const warn = vi.fn();
    await injectLiveDemos({ ...base, html: stage(KEY_A), declared: [KEY_A], loaders: loaders(), warn });
    expect(warn).not.toHaveBeenCalled();
  });

  it("renders through the page locale (the demo host installs it)", async () => {
    const load = vi.fn(async () => ({ default: demo("localized") }));
    await injectLiveDemos({ ...base, lang: "zh-Hans", html: stage(KEY_A), loaders: { [KEY_A]: load } });
    expect(load).toHaveBeenCalledTimes(1);
  });

  // MUT:live-ssr-strict — a key the registry lacks must FAIL the build and
  // name the three coordinates. Dropping the throw (returning the fallback)
  // turns this red: the card would ship as a dead "needs JavaScript" note.
  it("fails strict on a key that is not in the registry, naming lang/path/tsxKey", async () => {
    const err = await injectLiveDemos({ ...base, html: stage(KEY_X), loaders: loaders() }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(LiveDemoSsrError);
    expect((err as Error).message).toBe(
      `ssr-docs: live example ${KEY_X} on en/components/button.html is not in the demo registry`
        + " — `build:demos` scanned a different docs tree (set LAGRANGE_DOCS_SRC to the site's docs when running build:docs:all), "
        + "or the fence body differs from what the engine hashed (registry holds 2 example(s))",
    );
  });

  // MUT:live-ssr-render-throw — `renderToString` does NOT reject on a
  // throwing example (the app's error handler swallows it); reading only
  // the promise leaves a half-rendered card on the page and the build green.
  it("fails strict when the example throws while rendering", async () => {
    const broken: DemoLoaders = { [KEY_A]: () => Promise.resolve({ default: BROKEN }) };
    const err = await injectLiveDemos({ ...base, html: stage(KEY_A), loaders: broken }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(LiveDemoSsrError);
    const message = (err as Error).message;
    expect(message).toContain(`live example ${KEY_A} on en/components/button.html failed to render`);
    expect(message).toContain("Error: boom in render");
  });

  it("fails strict when the chunk itself cannot be loaded", async () => {
    const gone: DemoLoaders = { [KEY_A]: () => Promise.reject(new Error("chunk 404")) };
    const err = await injectLiveDemos({ ...base, html: stage(KEY_A), loaders: gone }).catch(
      (e: unknown) => e,
    );
    expect((err as Error).message).toContain("failed to render (Error: chunk 404)");
  });

  // MUT:live-ssr-no-default — a chunk that LOADS but exports nothing usable
  // renders `<!---->` with no error at all. That is an authoring error, not a
  // deploy window, so it is refused in BOTH modes: under lenient it must not
  // be downgraded to "keep the fallback" the way a load failure is.
  it("refuses a loaded module with no default-exported component, even lenient", async () => {
    const empty: DemoLoaders = { [KEY_A]: () => Promise.resolve({ default: undefined } as never) };
    for (const lenient of [false, true]) {
      const err = await injectLiveDemos({ ...base, html: stage(KEY_A), loaders: empty, lenient, warn: () => {} }).catch(
        (e: unknown) => e,
      );
      expect((err as LiveDemoSsrError).tsxKey, `lenient=${lenient}`).toBe(KEY_A);
      expect((err as Error).message).toContain("has no default-exported Vue component");
    }
  });

  // A load failure IS environmental: lenient keeps the fallback for it.
  it("lenient: keeps the fallback when the chunk cannot be loaded", async () => {
    const gone: DemoLoaders = { [KEY_A]: () => Promise.reject(new Error("chunk 404")) };
    const lines: string[] = [];
    const out = await injectLiveDemos({ ...base, html: stage(KEY_A), loaders: gone, lenient: true, warn: (l) => lines.push(l) });
    expect(out.rendered).toEqual([]);
    expect(out.kept).toEqual([KEY_A]);
    expect(lines.some((line) => line.includes("chunk 404"))).toBe(true);
  });

  // MUT:live-ssr-lenient — under LAGRANGE_DOCS_LENIENT the same failures
  // keep the no-JS fallback (anchor AND copy, byte for byte) and only warn.
  it("lenient: keeps the no-JS fallback for a missing key and for a render error, with warnings", async () => {
    const lines: string[] = [];
    const warn = (line: string) => lines.push(line);
    const mixed: DemoLoaders = { ...loaders(), [KEY_B]: () => Promise.resolve({ default: BROKEN }) };
    const html = `${stage(KEY_A)}${stage(KEY_B)}${stage(KEY_X)}`;
    const out = await injectLiveDemos({ ...base, html, loaders: mixed, lenient: true, warn });
    // The example that renders still lands; the two that cannot keep
    // their stage exactly as the engine wrote it.
    expect(out.rendered).toEqual([KEY_A]);
    expect(out.kept).toEqual([KEY_B, KEY_X]);
    // A: anchor AND copy gone, markup in. B / X: byte for byte as emitted.
    expect(out.html).toBe(
      `<div class="lg-live-stage" data-lang-group="tsx" data-live-tsx="${KEY_A}">`
        + `<div class="lg-live-demo" data-demo="${KEY_A}"><p class="demo">example A</p></div></div>`
        + stage(KEY_B) + stage(KEY_X),
    );
    const text = lines.join("\n");
    expect(text).toContain(`demo ${KEY_X} is not in the demo registry — keeping its no-JS fallback`);
    expect(text).toContain(`demo ${KEY_B} failed to render — keeping its no-JS fallback (`);
    expect(text).toContain("Error: boom in render");
  });

  it("is a no-op on a page without examples", async () => {
    const html = "<p>no examples here</p>";
    const load = vi.fn();
    const out = await injectLiveDemos({ ...base, html, loaders: { [KEY_A]: load } });
    expect(out).toEqual({ html, rendered: [], kept: [], clientOnly: [] });
    expect(load).not.toHaveBeenCalled();
  });

  // ── client-only examples ──────────────────────────────────────────────
  // A dialog that opens on mount reads `requestAnimationFrame` in an
  // immediate watcher; a surface measures `window` in setup. Neither can
  // be server-rendered, and neither is broken: the stage keeps the no-JS
  // fallback in BOTH modes and the client mounts the example. Strict used
  // to fail them — hikari's docs, 2026-12-04: one open About dialog took
  // the whole webui lane down and the site shipped the legacy chrome.
  describe("client-only examples", () => {
    // The premise of every case here, asserted instead of assumed: in a
    // DOM environment each example below would render, and the tests would
    // pass for the wrong reason.
    it("runs in a host without a window", () => {
      expect(typeof globalThis.window).toBe("undefined");
      expect(typeof globalThis.requestAnimationFrame).toBe("undefined");
      expect(typeof globalThis.document).toBe("undefined");
    });

    const NEEDS_FRAME: Component = defineComponent({
      setup() {
        void requestAnimationFrame(() => {});
        return () => h("p", { class: "demo" }, "painted in the browser only");
      },
    });
    const NEEDS_WINDOW: Component = defineComponent({
      setup() {
        void (window as unknown as { innerWidth: number }).innerWidth;
        return () => h("p", { class: "demo" }, "measured");
      },
    });
    /** An undeclared identifier no browser defines either: a typo. */
    const TYPO: Component = defineComponent({
      setup() {
        return () => (0, eval)("nopeVar") as string;
      },
    });
    const one = (demo: Component): DemoLoaders => ({ [KEY_A]: () => Promise.resolve({ default: demo }) });

    it("keeps the no-JS fallback under strict, byte for byte, and reports what the example needs", async () => {
      const html = stage(KEY_A);
      const out = await injectLiveDemos({ ...base, html, loaders: one(NEEDS_FRAME) });
      expect(out.html).toBe(html);
      expect(out.rendered).toEqual([]);
      // Not a failure that lenience forgave: nothing in `kept`.
      expect(out.kept).toEqual([]);
      expect(out.clientOnly).toEqual([{ key: KEY_A, needs: ["requestAnimationFrame"] }]);
    });

    it("names each browser global the example touched", async () => {
      const out = await injectLiveDemos({ ...base, html: stage(KEY_A), loaders: one(NEEDS_WINDOW) });
      expect(out.clientOnly).toEqual([{ key: KEY_A, needs: ["window"] }]);
      expect(out.rendered).toEqual([]);
    });

    // MUT:live-ssr-client-only-lenient — the class must not depend on the
    // mode: under lenient it used to be reported as a failure that was
    // forgiven ("failed to render — keeping its no-JS fallback").
    it("is the same outcome under lenient, and not a forgiven failure", async () => {
      const lines: string[] = [];
      const html = stage(KEY_A);
      const out = await injectLiveDemos({ ...base, html, loaders: one(NEEDS_FRAME), lenient: true, warn: (l) => lines.push(l) });
      expect(out.html).toBe(html);
      expect(out.kept).toEqual([]);
      expect(out.clientOnly).toEqual([{ key: KEY_A, needs: ["requestAnimationFrame"] }]);
      expect(lines).toEqual([]);
    });

    // MUT:live-ssr-client-only-catch-all — widening the class to "any
    // ReferenceError" (or any error) hides typos in examples. An
    // undeclared name outside the browser list stays a strict failure.
    it("fails strict on an undeclared name no browser defines", async () => {
      const err = await injectLiveDemos({ ...base, html: stage(KEY_A), loaders: one(TYPO) }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(LiveDemoSsrError);
      expect((err as Error).message).toContain("failed to render (render function: ReferenceError: nopeVar is not defined)");
    });

    it("fails strict when a real error rides beside the missing browser global", async () => {
      const mixed: Component = defineComponent({
        setup() {
          return () => h("div", [h(NEEDS_FRAME), h(BROKEN)]);
        },
      });
      const err = await injectLiveDemos({ ...base, html: stage(KEY_A), loaders: one(mixed) }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(LiveDemoSsrError);
      const message = (err as Error).message;
      expect(message).toContain("requestAnimationFrame is not defined");
      expect(message).toContain("Error: boom in render");
    });

    describe("missingBrowserGlobal", () => {
      it("blames a listed browser global, with or without Vue's info prefix", () => {
        expect(missingBrowserGlobal("watcher callback: ReferenceError: requestAnimationFrame is not defined")).toBe("requestAnimationFrame");
        expect(missingBrowserGlobal("setup function: ReferenceError: window is not defined")).toBe("window");
        expect(missingBrowserGlobal("ReferenceError: document is not defined")).toBe("document");
      });
      it("refuses everything else", () => {
        // An unlisted name, however browser-ish the error looks.
        expect(missingBrowserGlobal("render function: ReferenceError: nopeVar is not defined")).toBeNull();
        // The right name, the wrong error class.
        expect(missingBrowserGlobal("render function: TypeError: window is not defined")).toBeNull();
        // A plain Error carrying the text of the real one.
        expect(missingBrowserGlobal("Error: ReferenceError: window is not defined")).toBeNull();
        expect(missingBrowserGlobal("Error: boom in render")).toBeNull();
        expect(missingBrowserGlobal("chunk 404")).toBeNull();
      });
      it("lists no name an example could use as a plain identifier", () => {
        for (const name of ["Node", "Event", "status", "name", "top", "self", "parent", "open", "close", "length", "origin"]) {
          expect(BROWSER_ONLY_GLOBALS.has(name), name).toBe(false);
        }
        expect(BROWSER_ONLY_GLOBALS.has("window")).toBe(true);
      });
    });
  });

  it("wraps the example's own renderToString output in the host root, nothing more", async () => {
    const expected = await renderToString(createSSRApp(demo("example A")));
    const out = await injectLiveDemos({ ...base, html: stage(KEY_A), loaders: loaders() });
    expect(out.html).toBe(
      `<div class="lg-live-stage" data-lang-group="tsx" data-live-tsx="${KEY_A}">`
        + `<div class="lg-live-demo" data-demo="${KEY_A}">${expected}</div></div>`,
    );
  });
});

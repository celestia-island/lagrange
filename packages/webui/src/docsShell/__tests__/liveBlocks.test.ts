// @vitest-environment happy-dom
// Live example cards on the client (src/docsShell/liveDemos.ts). The card's
// markup is the ENGINE's (SPEC §2.2) — this fixture is that exact shape, so
// a selector drift between the renderer and the shell fails here and not on
// a reader's page as a dead switch.
//
// What is pinned, and why each was a defect before it was a test:
//   - the TSX stage is MOUNTED as a live Vue app and its interactions answer
//     (the first cut of this lane only imported the mount and never called
//     it: every example rendered as static markup forever, and no gate could
//     see it — lagrange R2, 2026-12-03);
//   - every mounted app is unmounted on the page handoff;
//   - both switches move the engine's inline `display:none` instead of
//     fighting it (a stylesheet rule cannot undo an inline style);
//   - the copy payload follows the ACTIVE language.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defineComponent, h, ref } from "vue";
import {
  activeLiveLanguage,
  installLiveCardSwitches,
  liveDemoCount,
  liveRawSource,
  localizeLiveChrome,
  mountLiveDemos,
  unmountLiveDemos,
} from "../liveDemos";

const KEY = "bd2c999f818e038e";

/** An example that proves it is live: a click changes what it renders. */
const Counter = defineComponent({
  name: "CounterDemo",
  setup() {
    const count = ref(0);
    return () => h("button", { class: "counter", onClick: () => (count.value += 1) }, `count = ${count.value}`);
  },
});

/** The engine's card for a paired demo, TSX active (render.rs pins this
 *  exact shape on the Rust side). */
function cardHtml(opts: { withTsx?: boolean; withRust?: boolean } = {}): string {
  const withTsx = opts.withTsx ?? true;
  const withRust = opts.withRust ?? true;
  const languages = [
    withTsx ? '<button class="hk-tabs-trigger" data-lang="tsx" data-active="true">TSX</button>' : "",
    withRust ? '<button class="hk-tabs-trigger" data-lang="rust">Rust</button>' : "",
  ].join("");
  const header =
    withTsx && withRust
      ? `<div class="lg-live-header"><div class="hk-tabs">${languages}</div><div class="lg-live-actions">`
      : `<div class="lg-live-header"><span class="lg-live-lang">${withTsx ? "TSX" : "Rust"}</span><div class="lg-live-actions">`;
  const active = withTsx ? "tsx" : "rust";
  return `
    <div class="lg-live" data-live="3c385dc6dcf16ae2" data-live-active="${active}" data-view="preview">
      ${header}
        <button class="hk-tabs-trigger" data-pane="preview" data-active="true">Preview</button>
        <button class="hk-tabs-trigger" data-pane="source">Source</button>
        <button class="hk-icon-button hk-icon-button-32" aria-label="Copy code">copy</button>
      </div>
      <div class="lg-live-preview" data-pane="preview">
        ${
          withTsx
            ? `<div class="lg-live-stage" data-lang-group="tsx" data-live-tsx="${KEY}"><div class="lg-live-demo"><button class="server">server</button></div></div>`
            : ""
        }
        ${
          withRust
            ? `<div class="lg-live-stage" data-lang-group="rust"${withTsx ? ' style="display:none"' : ""}><button class="hk-btn">Primary</button></div>`
            : ""
        }
      </div>
      <div class="lg-live-source" data-pane="source" style="display:none">
        ${withTsx ? '<div class="lg-live-src" data-lang-group="tsx" style="display:none">tsx source</div>' : ""}
        ${withRust ? '<div class="lg-live-src" data-lang-group="rust" style="display:none">rust source</div>' : ""}
      </div>
      ${withTsx ? `<pre class="lg-live-raw" data-lang-group="tsx" style="display:none">export default () =&gt; 1;</pre>` : ""}
      ${withRust ? `<pre class="lg-live-raw" data-lang-group="rust" style="display:none">rsx! { p {} }</pre>` : ""}
    </div>`;
}

const click = (el: Element | null | undefined): void => {
  if (!el) throw new Error("click target missing");
  el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
};

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

const $ = <T extends HTMLElement = HTMLElement>(selector: string, root: ParentNode = document): T => {
  const node = root.querySelector<T>(selector);
  if (!node) throw new Error(`missing ${selector}`);
  return node;
};

beforeEach(() => {
  unmountLiveDemos();
  installLiveCardSwitches();
});

afterEach(() => {
  unmountLiveDemos();
  document.body.innerHTML = "";
});

describe("live demo mount", () => {
  it("swaps the server-rendered stage for a live app that answers clicks", async () => {
    document.body.innerHTML = cardHtml();
    mountLiveDemos({
      lang: "en",
      lazy: false,
      loaders: { [KEY]: () => Promise.resolve({ default: Counter }) },
    });
    await flush();
    const stage = $(".lg-live-stage[data-live-tsx]");
    // The static markup is gone — no stacked copies.
    expect(stage.querySelector(".server")).toBeNull();
    const counter = $("button.counter", stage);
    expect(counter.textContent).toBe("count = 0");
    click(counter);
    await flush();
    expect($("button.counter", stage).textContent).toBe("count = 1");
    expect(liveDemoCount()).toBe(1);
  });

  it("is idempotent per stage and unmounts every app on the handoff", async () => {
    document.body.innerHTML = cardHtml();
    const loaders = { [KEY]: () => Promise.resolve({ default: Counter }) };
    mountLiveDemos({ lang: "en", lazy: false, loaders });
    await flush();
    mountLiveDemos({ lang: "en", lazy: false, loaders });
    await flush();
    // MUT:live-mount-idempotent — dropping the per-stage guard mounts twice.
    expect(liveDemoCount()).toBe(1);
    expect(document.querySelectorAll("button.counter")).toHaveLength(1);

    unmountLiveDemos();
    expect(liveDemoCount()).toBe(0);
  });

  it("leaves the server-rendered markup when the key is not in the registry", async () => {
    document.body.innerHTML = cardHtml();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      mountLiveDemos({ lang: "en", lazy: false, loaders: {} });
      await flush();
      expect($(".lg-live-stage[data-live-tsx] .server")).toBeTruthy();
      expect(liveDemoCount()).toBe(0);
      expect(error.mock.calls.some((call) => String(call[0]).includes(KEY))).toBe(true);
    } finally {
      error.mockRestore();
    }
  });

  it("refuses a module with no default-exported component instead of mounting nothing", async () => {
    document.body.innerHTML = cardHtml();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      mountLiveDemos({ lang: "en", lazy: false, loaders: { [KEY]: () => Promise.resolve({ default: undefined } as never) } });
      await flush();
      expect(liveDemoCount()).toBe(0);
      // The reader keeps what the server rendered rather than an empty stage.
      expect($(".lg-live-stage[data-live-tsx] .server")).toBeTruthy();
      expect(error.mock.calls.some((call) => String(call[0]).includes(KEY))).toBe(true);
    } finally {
      error.mockRestore();
    }
  });

  it("waits for a stage to scroll into view when lazy, then mounts on arrival", async () => {
    document.body.innerHTML = cardHtml();
    let observed: HTMLElement[] = [];
    let callback: IntersectionObserverCallback | undefined;
    class FakeObserver {
      constructor(cb: IntersectionObserverCallback) {
        callback = cb;
      }
      observe(target: Element): void {
        observed.push(target as HTMLElement);
      }
      unobserve(): void {}
      disconnect(): void {}
    }
    const original = globalThis.IntersectionObserver;
    globalThis.IntersectionObserver = FakeObserver as unknown as typeof IntersectionObserver;
    // Keep the stage out of view so the immediate pass skips it.
    const rect = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockReturnValue({ top: 5000, bottom: 5100, width: 100, height: 100, left: 0, right: 100, x: 0, y: 5000, toJSON: () => ({}) } as DOMRect);
    try {
      mountLiveDemos({ lang: "en", loaders: { [KEY]: () => Promise.resolve({ default: Counter }) } });
      expect(observed.map((node) => node.dataset.liveTsx)).toEqual([KEY]);
      expect(liveDemoCount()).toBe(0);
      const stage = observed[0]!;
      callback!([{ isIntersecting: true, target: stage } as unknown as IntersectionObserverEntry], {} as IntersectionObserver);
      await flush();
      expect($("button.counter", stage)).toBeTruthy();
      expect(liveDemoCount()).toBe(1);
    } finally {
      rect.mockRestore();
      globalThis.IntersectionObserver = original;
    }
  });

  it("mounts what the observer never reports once the layout has settled", async () => {
    document.body.innerHTML = cardHtml();
    // An observer that is defined but never calls back (a test DOM, an
    // embedded WebView): without the late pass the example stays static
    // forever and nothing says why.
    class SilentObserver {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    }
    const original = globalThis.IntersectionObserver;
    globalThis.IntersectionObserver = SilentObserver as unknown as typeof IntersectionObserver;
    const rect = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockReturnValue({ top: 5000, bottom: 5100, width: 100, height: 100, left: 0, right: 100, x: 0, y: 5000, toJSON: () => ({}) } as DOMRect);
    try {
      mountLiveDemos({ lang: "en", loaders: { [KEY]: () => Promise.resolve({ default: Counter }) } });
      expect(liveDemoCount()).toBe(0);
      await new Promise((resolve) => setTimeout(resolve, 450));
      // MUT:live-observer-failsafe — dropping the late pass leaves this at 0.
      expect(liveDemoCount()).toBe(1);
      expect($("button.counter")).toBeTruthy();
    } finally {
      rect.mockRestore();
      globalThis.IntersectionObserver = original;
    }
  });
});

describe("live card switches", () => {
  it("the language switch shows that language's preview and hides the other", () => {
    document.body.innerHTML = cardHtml();
    const card = $(".lg-live");
    const tsxStage = $('.lg-live-stage[data-lang-group="tsx"]');
    const rustStage = $('.lg-live-stage[data-lang-group="rust"]');
    expect(tsxStage.style.display).toBe("");
    expect(rustStage.style.display).toBe("none");

    click($('[data-lang="rust"]', card));
    expect(activeLiveLanguage(card)).toBe("rust");
    expect(card.dataset.liveActive).toBe("rust");
    expect(rustStage.style.display).toBe("");
    expect(tsxStage.style.display).toBe("none");
    // MUT:live-lang-attr — not writing `data-live-active` leaves the copy
    // payload and every later switch on the old language.
    expect($('[data-lang="rust"]', card).classList.contains("active")).toBe(true);
    expect($('[data-lang="tsx"]', card).classList.contains("active")).toBe(false);
  });

  it("the view switch swaps preview for the ACTIVE language's source and back", () => {
    document.body.innerHTML = cardHtml();
    const card = $(".lg-live");
    click($('[data-lang="rust"]', card));
    click($('[data-pane="source"]', card));
    expect(card.dataset.view).toBe("source");
    expect($(".lg-live-source", card).style.display).toBe("");
    expect($(".lg-live-preview", card).style.display).toBe("none");
    expect($('.lg-live-src[data-lang-group="rust"]', card).style.display).toBe("");
    expect($('.lg-live-src[data-lang-group="tsx"]', card).style.display).toBe("none");

    click($('[data-lang="tsx"]', card));
    // Still the source view: the language switch re-applies the CURRENT view.
    expect(card.dataset.view).toBe("source");
    expect($('.lg-live-src[data-lang-group="tsx"]', card).style.display).toBe("");
    expect($('.lg-live-src[data-lang-group="rust"]', card).style.display).toBe("none");

    click($('[data-pane="preview"]', card));
    expect(card.dataset.view).toBe("preview");
    expect($('.lg-live-stage[data-lang-group="tsx"]', card).style.display).toBe("");
    expect($(".lg-live-source", card).style.display).toBe("none");
  });

  it("a single-language card has no switch to press and shows its one preview", () => {
    document.body.innerHTML = cardHtml({ withTsx: false });
    const card = $(".lg-live");
    expect(card.querySelector("[data-lang]")).toBeNull();
    expect(activeLiveLanguage(card)).toBe("rust");
    click($('[data-pane="source"]', card));
    click($('[data-pane="preview"]', card));
    expect($('.lg-live-stage[data-lang-group="rust"]', card).style.display).toBe("");
  });
});

describe("live card copy and chrome", () => {
  it("copies the ACTIVE language's raw source", () => {
    document.body.innerHTML = cardHtml();
    const card = $(".lg-live");
    expect(liveRawSource(card)).toBe("export default () => 1;");
    click($('[data-lang="rust"]', card));
    expect(liveRawSource(card)).toBe("rsx! { p {} }");
  });

  it("localizes the copy control's name and the unavailable notice", () => {
    document.body.innerHTML = cardHtml({ withRust: true }).replace(
      '<button class="hk-btn">Primary</button>',
      '<div class="lg-live-unavailable">Live preview unavailable for this example.</div>',
    );
    localizeLiveChrome();
    const button = $(".lg-live-actions .hk-icon-button");
    expect(button.getAttribute("title")).toBeTruthy();
    expect(button.getAttribute("aria-label")).toBe(button.getAttribute("title"));
    // The English no-JS sentence is replaced by whatever the installed
    // locale table holds (the test locale is en, so only non-emptiness is
    // assertable here; the wording itself is the i18n table's).
    expect($(".lg-live-unavailable").textContent).not.toBe("");
  });
});

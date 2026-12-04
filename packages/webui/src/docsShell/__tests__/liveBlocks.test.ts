// @vitest-environment happy-dom
// Live example cards on the client: the demo mount (src/docsShell/liveDemos.ts)
// and the card chrome (upgradeLiveCards in docsMain.ts).
//
// The card markup is the ENGINE's (SPEC §2.2) — `liveCardHtml` builds the
// exact shape its renderer's own tests assert — so a selector drift between
// the renderer and the shell fails here and not on a reader's page as a dead
// switch.
//
// What is pinned, and why each was a defect before it was a test:
//   - the TSX stage is MOUNTED as a live Vue app and its interactions answer
//     (the first cut of this lane only imported the mount and never called  [comment-gate-ok: 说明该用例为何存在的历史背景；行为由本文件的断言与变异锚钉住，非独立行为声称]
//     it: every example rendered as static markup forever);
//   - mounting is LAZY while the observer works: a stage the observer never  [comment-gate-ok: 说明该用例为何存在的历史背景；行为由本文件的断言与变异锚钉住，非独立行为声称]
//     reports as on screen stays static, however long the reader lingers
//     above it (a first fallback mounted the whole page 300ms after boot);
//   - the page handoff leaves nothing behind: no timer, observer or frame
//     of the outgoing page may mount onto a detached stage (a reviewer
//     proved exactly that leak — the app mounted and was never unmounted);  [comment-gate-ok: 说明该用例为何存在的历史背景；行为由本文件的断言与变异锚钉住，非独立行为声称]
//   - both switches are live `HkTabs`: the indicator moves, the group
//     answers arrow keys, and swapping them in moves nothing on screen;
//   - the copy payload follows the ACTIVE language.
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defineComponent, h, nextTick, ref } from "vue";
import { useI18n } from "@celestia-island/hikari";
import { installDocsLocale } from "../i18n";
import {
  diagramSubAppCount,
  unmountDiagramSubApps,
  upgradeLiveCards,
} from "../docsMain";
import {
  applyLiveCardState,
  liveDemoCount,
  liveRawSource,
  localizeLiveChrome,
  mountLiveDemos,
  readLiveState,
  unmountLiveDemos,
} from "../liveDemos";
import {
  HI_TSX_KEY as KEY,
  LIVE_TSX_FALLBACK,
  liveCardHtml,
} from "../../../scripts/demos/live-card-fixture.ts";

/** An example that proves it is live: a click changes what it renders. */
const Counter = defineComponent({
  name: "CounterDemo",
  setup() {
    const count = ref(0);
    return () => h("button", { class: "counter", onClick: () => (count.value += 1) }, `count = ${count.value}`);
  },
});

/** A stage the SSR lane already rendered. */
const RENDERED = '<div class="lg-live-demo" data-demo="x"><button class="server">server</button></div>';

const click = (el: Element | null | undefined): void => {
  if (!el) throw new Error("click target missing");
  el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
};

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const $ = <T extends HTMLElement = HTMLElement>(selector: string, root: ParentNode = document): T => {
  const node = root.querySelector<T>(selector);
  if (!node) throw new Error(`missing ${selector}`);
  return node;
};

/** The live pill's radio with this visible label, inside `root`. */
const radio = (label: string, root: ParentNode): HTMLElement => {
  const node = [...root.querySelectorAll<HTMLElement>('[role="radio"]')].find((el) => el.textContent?.trim() === label);
  if (!node) throw new Error(`no radio labelled ${label}`);
  return node;
};

const shown = (el: HTMLElement | null): boolean => el !== null && el.style.display !== "none";

/** A controllable IntersectionObserver: records every instance, never  [comment-gate-ok: 说明该用例为何存在的历史背景；行为由本文件的断言与变异锚钉住，非独立行为声称]
 *  reports a target unless a test says so. */
function fakeObserver() {
  const instances: {
    cb: IntersectionObserverCallback;
    targets: Set<Element>;
    disconnected: boolean;
  }[] = [];
  class Fake {
    cb: IntersectionObserverCallback;
    targets = new Set<Element>();
    disconnected = false;
    constructor(cb: IntersectionObserverCallback) {
      this.cb = cb;
      instances.push(this);
    }
    observe(target: Element): void {
      this.targets.add(target);
    }
    unobserve(target: Element): void {
      this.targets.delete(target);
    }
    disconnect(): void {
      this.disconnected = true;
      this.targets.clear();
    }
  }
  vi.stubGlobal("IntersectionObserver", Fake as unknown as typeof IntersectionObserver);
  return {
    instances,
    report: (target: Element, isIntersecting: boolean): void => {
      const last = instances[instances.length - 1]!;
      last.cb(
        [{ isIntersecting, target } as unknown as IntersectionObserverEntry],
        last as unknown as IntersectionObserver,
      );
    },
  };
}

const loaders = { [KEY]: (): Promise<{ default: unknown }> => Promise.resolve({ default: Counter }) };

afterEach(() => {
  unmountLiveDemos();
  unmountDiagramSubApps();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("live demo mount", () => {
  it("swaps the server-rendered stage for a live app that answers clicks", async () => {
    document.body.innerHTML = liveCardHtml({ tsxStageHtml: RENDERED });
    mountLiveDemos({ lang: "en", lazy: false, loaders });
    await flush();
    const stage = $("[data-live-tsx]");
    // The static markup is gone — no stacked copies.
    expect(stage.querySelector(".server")).toBeNull();
    const counter = $("button.counter", stage);
    expect(counter.textContent).toBe("count = 0");
    click(counter);
    await flush();
    expect($("button.counter", stage).textContent).toBe("count = 1");
    expect(liveDemoCount()).toBe(1);
  });

  // MUT:live-failmount-keep (R8, 2026-12-03): a chunk that fails ON THE
  // CLIENT must not swap a rendered example away. The fixture reproduces
  // the half-swap state the report proved reachable — an anchor that
  // survived a bounded replacement sits beside real markup — and the
  // rendered demo stays; dropping failMount's rendered-demo guard swaps
  // real markup for the "unavailable" note and turns this red.
  it("keeps a rendered example when the chunk fails and the anchor survived", async () => {
    document.body.innerHTML = liveCardHtml({ tsxStageHtml: RENDERED });
    $("[data-live-tsx]").prepend(document.createComment(`lg-live-tsx:${KEY}`));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      mountLiveDemos({
        lang: "en",
        lazy: false,
        loaders: { [KEY]: (): Promise<{ default: unknown }> => Promise.reject(new Error("chunk 404")) },
      });
      await flush();
      expect($("[data-live-tsx] .lg-live-demo")).toBeTruthy();
      expect(document.querySelector(".lg-live-unavailable")).toBeNull();
      expect(liveDemoCount()).toBe(0);
      expect(error.mock.calls.some((call) => String(call[0]).includes(KEY))).toBe(true);
    } finally {
      error.mockRestore();
    }
  });

  it("is idempotent per stage and unmounts every app on the handoff", async () => {
    document.body.innerHTML = liveCardHtml({ tsxStageHtml: RENDERED });
    mountLiveDemos({ lang: "en", lazy: false, loaders });
    await flush();
    mountLiveDemos({ lang: "en", lazy: false, loaders });
    await flush();
    // MUT:live-mount-idempotent — dropping the per-stage guard mounts twice.
    expect(liveDemoCount()).toBe(1);
    expect(document.querySelectorAll("button.counter")).toHaveLength(1);

    // The registry seam alone cannot see a teardown that clears the list
    // without unmounting (R6 MUT-c, 2026-12-03): assert the TARGET behaviour
    // around the unmount — the example answers clicks while mounted and
    // stops answering once it is unmounted. MUT:live-unmount-dead —
    // emptying the array while skipping `app.unmount()` leaves the counter
    // live and turns this half red.
    let counter = $("button.counter");
    click(counter);
    await flush();
    expect(counter.textContent).toBe("count = 1");

    unmountLiveDemos();
    expect(liveDemoCount()).toBe(0);
    click(counter);
    await flush();
    expect(
      counter.textContent,
      "an unmounted example must not answer clicks",
    ).toBe("count = 1");
    unmountLiveDemos();
    expect(liveDemoCount()).toBe(0);
  });

  // MUT:live-demo-locale — the host factory installs the page's locale for
  // every example, so an example's own strings come out in the page's
  // language, as they did on the server.
  it("mounts in the page's locale", async () => {
    await installDocsLocale("en");
    const Greeter = defineComponent({
      setup() {
        const { t } = useI18n();
        return () => h("p", { class: "greeting" }, t("lagrange::docs.preview", "Preview"));
      },
    });
    document.body.innerHTML = liveCardHtml({ tsxStageHtml: RENDERED });
    mountLiveDemos({ lang: "zh-Hans", lazy: false, loaders: { [KEY]: () => Promise.resolve({ default: Greeter }) } });
    await flush();
    expect($(".greeting").textContent).toBe("预览");
    await installDocsLocale("en");
  });

  // A stage the SSR lane skipped still holds the engine's "needs
  // JavaScript" copy. With JavaScript ON that sentence is false: the reader
  // gets the localized note instead.
  it("replaces the no-JS copy with the localized note when the key is not in the registry", async () => {
    document.body.innerHTML = liveCardHtml();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await installDocsLocale("en");
    try {
      mountLiveDemos({ lang: "en", lazy: false, loaders: {} });
      await flush();
      const stage = $("[data-live-tsx]");
      expect(stage.textContent).not.toContain(LIVE_TSX_FALLBACK);
      expect(stage.querySelector(".lg-live-unavailable")?.textContent).toBe(
        "Live preview unavailable for this example.",
      );
      expect(stage.querySelector(".lg-live-fallback")).toBeNull();
      expect(liveDemoCount()).toBe(0);
      expect(error.mock.calls.some((call) => call.some((arg) => String(arg).includes(KEY)))).toBe(true);
    } finally {
      error.mockRestore();
    }
  });

  // MUT:live-anchor-colon — the sentinel's colon separates the real anchor
  // from a lookalike: a comment starting `lg-live-tsx` WITHOUT the colon
  // must NOT produce the note, or a stray node could fake the half-swap
  // state (R20', 2026-12-03: the prefix-only mutation was invisible because
  // nothing produced a lookalike — the existing fixture had the real anchor,
  // so `stageHasAnchor` short-circuited and the mutation never executed).
  it("does not treat a lookalike comment as the anchor", async () => {
    document.body.innerHTML = liveCardHtml();
    const stage = $("[data-live-tsx]");
    for (const node of [...stage.childNodes]) {
      if (node.nodeType === 8 /* COMMENT_NODE */) node.remove();
    }
    stage.prepend(document.createComment("lg-live-tsx-not-the-anchor"));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await installDocsLocale("en");
    try {
      mountLiveDemos({ lang: "en", lazy: false, loaders: {} });
      await flush();
      expect(
        stage.querySelector(".lg-live-unavailable"),
        "a lookalike comment must not produce the note",
      ).toBeNull();
      expect(error.mock.calls.some((call) => call.some((arg) => String(arg).includes(KEY)))).toBe(true);
    } finally {
      error.mockRestore();
    }
  });

  it("leaves the server-rendered example alone when it cannot be made live", async () => {
    await installDocsLocale("en");
    // Three ways a mount can fail once the page is rendered: no loader, a
    // module that is not a component, a chunk that fails to load.
    const cases: Record<string, () => Promise<{ default: unknown }>> = {
      missing: undefined as unknown as () => Promise<{ default: unknown }>,
      "no default export": () => Promise.resolve({ default: undefined } as never),
      "chunk failed": () => Promise.reject(new Error("chunk 404")),
    };
    for (const [why, loader] of Object.entries(cases)) {
      document.body.innerHTML = liveCardHtml({ tsxStageHtml: RENDERED });
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        mountLiveDemos({ lang: "en", lazy: false, loaders: loader ? { [KEY]: loader } : {} });
        await flush();
        // The reader keeps what the server rendered rather than an empty
        // or mislabelled stage.
        expect($("[data-live-tsx] .server"), why).toBeTruthy();
        expect($("[data-live-tsx]").querySelector(".lg-live-unavailable"), why).toBeNull();
        expect(liveDemoCount()).toBe(0);
        expect(error.mock.calls.some((call) => call.some((arg) => String(arg).includes(KEY))), why).toBe(true);
      } finally {
        error.mockRestore();
      }
    }
  });
});

describe("lazy mount", () => {
  // MUT:live-lazy-stays-lazy — the point of the observer. A stage that is
  // not on screen must NOT mount, however long the reader stays above it;
  // the first fallback mounted everything still waiting 300ms after boot.
  it("stays static while the observer works and the stage is off screen, then mounts on arrival", async () => {
    document.body.innerHTML = liveCardHtml({ tsxStageHtml: RENDERED });
    const observer = fakeObserver();
    mountLiveDemos({ lang: "en", loaders, graceMs: 40 });
    const stage = $("[data-live-tsx]");
    // A LIVE observer reports every target right away — "not intersecting".
    observer.report(stage, false);
    await wait(1000);
    expect(liveDemoCount(), "off screen for a second: still server markup").toBe(0);
    expect(stage.querySelector(".server")).toBeTruthy();
    observer.report(stage, true);
    await flush();
    expect($("button.counter", stage)).toBeTruthy();
    expect(liveDemoCount()).toBe(1);
  });

  // MUT:live-observer-failsafe — an observer that never calls back would
  // leave the whole page static with nothing to say why.
  it("mounts what a silent observer never reports, once the grace period is up", async () => {
    document.body.innerHTML = liveCardHtml({ tsxStageHtml: RENDERED });
    fakeObserver();
    mountLiveDemos({ lang: "en", loaders, graceMs: 40 });
    expect(liveDemoCount()).toBe(0);
    await vi.waitFor(() => expect($("button.counter")).toBeTruthy(), { timeout: 2000 });
    expect(liveDemoCount()).toBe(1);
  });

  // MUT:live-hidden-gate — a prerendered or background document runs no
  // rendering steps, so "no callback yet" means nothing there. Falling back
  // in one mounts every example of a page nobody is looking at.
  it("does not fall back while the document is hidden or prerendering, and judges again once it is visible", async () => {
    document.body.innerHTML = liveCardHtml({ tsxStageHtml: RENDERED });
    fakeObserver();
    Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
    Object.defineProperty(document, "prerendering", { value: true, configurable: true });
    try {
      mountLiveDemos({ lang: "en", loaders, graceMs: 40 });
      await wait(500);
      expect(liveDemoCount(), "hidden: no fallback").toBe(0);
      // On screen again: the observer gets a fresh grace period and is
      // still silent → now the fallback may run.
      Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
      Object.defineProperty(document, "prerendering", { value: false, configurable: true });
      document.dispatchEvent(new Event("visibilitychange"));
      await vi.waitFor(() => expect(liveDemoCount()).toBe(1), { timeout: 2000 });
    } finally {
      // Drop the own-property overrides: the prototype's getter shows again.
      delete (document as { prerendering?: boolean }).prerendering;
      delete (document as { visibilityState?: string }).visibilityState;
    }
  });

  it("stays lazy if the observer came alive while the document was hidden", async () => {
    document.body.innerHTML = liveCardHtml({ tsxStageHtml: RENDERED });
    const observer = fakeObserver();
    Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
    try {
      mountLiveDemos({ lang: "en", loaders, graceMs: 40 });
      await wait(300);
      expect(liveDemoCount()).toBe(0);
      // The document comes up and the observer reports — not on screen.
      Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
      observer.report($("[data-live-tsx]"), false);
      document.dispatchEvent(new Event("visibilitychange"));
      await wait(600);
      expect(liveDemoCount(), "a live observer is never overridden by the fallback").toBe(0);
    } finally {
      delete (document as { visibilityState?: string }).visibilityState;
    }
  });

  // MUT:live-handoff-leak — the reviewer's case: a navigation inside the
  // grace window used to let the old timer mount an app onto the detached
  // stage, and nothing ever unmounted it.
  it("mounts nothing after the handoff: the timer, the frame and a late observer callback are all inert", async () => {
    document.body.innerHTML = liveCardHtml({ tsxStageHtml: RENDERED });
    const observer = fakeObserver();
    const lateCallback = () => observer.instances[0]!.cb;
    mountLiveDemos({ lang: "en", loaders, graceMs: 40 });
    const stage = $("[data-live-tsx]");
    expect(observer.instances[0]!.targets.has(stage)).toBe(true);
    // The soft-navigation handoff, then the markup swap detaches the stage.
    unmountLiveDemos();
    document.body.innerHTML = "";
    await wait(400);
    expect(liveDemoCount(), "the grace timer must not mount onto a swept page").toBe(0);
    expect(observer.instances[0]!.disconnected).toBe(true);
    // …and a callback the observer had already queued is inert as well.
    lateCallback()(
      [{ isIntersecting: true, target: stage } as unknown as IntersectionObserverEntry],
      {} as IntersectionObserver,
    );
    await flush();
    expect(liveDemoCount()).toBe(0);
    expect(stage.querySelector(".counter")).toBeNull();
  });

  it("never mounts a chunk that lands after the handoff", async () => {
    document.body.innerHTML = liveCardHtml({ tsxStageHtml: RENDERED });
    let land!: (module: { default: unknown }) => void;
    const slow = { [KEY]: () => new Promise<{ default: unknown }>((resolve_) => { land = resolve_; }) };
    mountLiveDemos({ lang: "en", lazy: false, loaders: slow });
    // The stage is still IN the document — only the page moved on.
    unmountLiveDemos();
    land({ default: Counter });
    await flush();
    await flush();
    expect(liveDemoCount()).toBe(0);
    expect($("[data-live-tsx] .server")).toBeTruthy();
  });

  it("mounts everything at once when there is no observer to wait for", async () => {
    document.body.innerHTML = liveCardHtml({ tsxStageHtml: RENDERED });
    vi.stubGlobal("IntersectionObserver", undefined);
    mountLiveDemos({ lang: "en", loaders });
    await flush();
    expect(liveDemoCount()).toBe(1);
  });
});

describe("live card chrome", () => {
  beforeEach(async () => {
    await installDocsLocale("en");
  });

  const card = (): HTMLElement => $(".lg-live");

  it("swaps both SSR pills for live HkTabs and leaves the body in place", async () => {
    document.body.innerHTML = liveCardHtml({ tsxStageHtml: RENDERED });
    const before = $("[data-live-tsx]");
    const beforeRaw = $(".lg-live-raw");
    const beforePills = [...document.querySelectorAll(".hk-tabs")];
    upgradeLiveCards();
    await nextTick();

    expect(card().getAttribute("data-live-hydrated")).toBe("1");
    // The SSR triggers (with their data hooks) are gone; two live
    // radiogroups took their seats, under the engine's own names.
    expect(document.querySelectorAll(".hk-tabs-trigger[data-pane], .hk-tabs-trigger[data-lang]")).toHaveLength(0);
    const groups = [...document.querySelectorAll('[role="radiogroup"]')];
    expect(groups.map((g) => g.getAttribute("aria-label"))).toEqual(["Example language", "Preview / Source"]);
    expect(groups.map((g) => [...g.querySelectorAll('[role="radio"]')].map((r) => r.textContent?.trim()))).toEqual([
      ["TSX", "Rust"],
      ["Preview", "Source"],
    ]);
    // …and the pills took the SSR pills' places, not new ones.
    const afterPills = [...document.querySelectorAll(".hk-tabs")];
    expect(afterPills).toHaveLength(2);
    expect(afterPills[0]!.closest(".lg-live-header")?.firstElementChild).toBe(afterPills[0]!.parentElement);
    expect(afterPills[1]!.closest(".lg-live-actions")!.querySelector(".hk-icon-button")).toBeTruthy();
    // The body was never re-parented: same nodes, still the engine's.
    expect($("[data-live-tsx]")).toBe(before);
    expect($(".lg-live-raw")).toBe(beforeRaw);
    expect(beforePills.every((pill) => !pill.isConnected)).toBe(true);
    // MUT:live-pills-share-registry — the pill apps ride the one sweep the
    // diagram cards use.
    expect(diagramSubAppCount()).toBe(2);
    unmountDiagramSubApps();
    expect(diagramSubAppCount()).toBe(0);
  });

  // The four (language × view) combinations, driven through the live pills.
  it("switches through all four language × view combinations", async () => {
    document.body.innerHTML = liveCardHtml({ tsxStageHtml: RENDERED });
    upgradeLiveCards();
    await nextTick();
    const c = card();
    const tsxStage = $('.lg-live-stage[data-lang-group="tsx"]', c);
    const rustStage = $('.lg-live-stage[data-lang-group="rust"]', c);
    const tsxSrc = $('.lg-live-src[data-lang-group="tsx"]', c);
    const rustSrc = $('.lg-live-src[data-lang-group="rust"]', c);
    const isOpen = (label: string): string | null => radio(label, c).getAttribute("aria-checked");

    // preview × tsx (as shipped).
    expect([tsxStage, rustStage, tsxSrc, rustSrc].map(shown)).toEqual([true, false, false, false]);
    expect([isOpen("TSX"), isOpen("Preview")]).toEqual(["true", "true"]);

    click(radio("Source", c));
    await nextTick();
    expect(c.dataset.view).toBe("source");
    expect([tsxStage, rustStage, tsxSrc, rustSrc].map(shown)).toEqual([false, false, true, false]);
    expect(shown($(".lg-live-preview", c))).toBe(false);
    expect(shown($(".lg-live-source", c))).toBe(true);
    // The indicator follows the checked trigger (a live HkTabs measures it).
    expect(isOpen("Source")).toBe("true");
    expect(isOpen("Preview")).toBe("false");

    click(radio("Rust", c));
    await nextTick();
    // Still the source view — the language switch re-applies the CURRENT view.
    expect(c.dataset.view).toBe("source");
    expect(c.dataset.liveActive).toBe("rust");
    expect([tsxStage, rustStage, tsxSrc, rustSrc].map(shown)).toEqual([false, false, false, true]);

    click(radio("Preview", c));
    await nextTick();
    expect([tsxStage, rustStage, tsxSrc, rustSrc].map(shown)).toEqual([false, true, false, false]);

    click(radio("TSX", c));
    await nextTick();
    expect([tsxStage, rustStage, tsxSrc, rustSrc].map(shown)).toEqual([true, false, false, false]);
    // The raw bodies never show, whatever the switches do.  [comment-gate-ok: 说明该用例为何存在的历史背景；行为由本文件的断言与变异锚钉住，非独立行为声称]
    for (const raw of c.querySelectorAll<HTMLElement>(".lg-live-raw")) expect(shown(raw)).toBe(false);
  });

  it("is a radiogroup: the arrow keys move the selection", async () => {
    document.body.innerHTML = liveCardHtml({ tsxStageHtml: RENDERED });
    upgradeLiveCards();
    await nextTick();
    const c = card();
    radio("Preview", c).dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    await nextTick();
    expect(c.dataset.view).toBe("source");
    // The tab stop moved with the selection.
    expect(radio("Source", c).getAttribute("tabindex")).toBeNull();
    expect(radio("Preview", c).getAttribute("tabindex")).toBe("-1");
  });

  it("a single-language card has one pill and no language switch", async () => {
    document.body.innerHTML = liveCardHtml({ tsxKey: null, rustHtml: "<button class=\"hk-btn\">Primary</button>" });
    upgradeLiveCards();
    await nextTick();
    const c = card();
    expect(c.querySelectorAll('[role="radiogroup"]')).toHaveLength(1);
    expect($(".lg-live-lang", c).textContent).toBe("Rust");
    expect(c.querySelector("[data-lang]")).toBeNull();
    expect(diagramSubAppCount()).toBe(1);
    click(radio("Source", c));
    await nextTick();
    expect(shown($('.lg-live-src[data-lang-group="rust"]', c))).toBe(true);
  });

  // MUT:live-view-strict — only `preview` and `source` are views. Anything
  // else is a preview, and the card is rewritten to say so, so the copy
  // handler, the pills and the panes can never disagree.
  it("treats any other view value as preview and writes that back", async () => {
    document.body.innerHTML = liveCardHtml({ tsxStageHtml: RENDERED });
    const c = card();
    c.setAttribute("data-view", "sideways");
    expect(readLiveState(c).view).toBe("preview");
    applyLiveCardState(c, readLiveState(c));
    expect(c.dataset.view).toBe("preview");
    expect(shown($('.lg-live-stage[data-lang-group="tsx"]', c))).toBe(true);
    applyLiveCardState(c, { lang: "tsx", view: "source" });
    applyLiveCardState(c, { lang: "rust", view: "sideways" as never });
    expect(c.dataset.view).toBe("preview");
    expect(c.dataset.liveActive).toBe("rust");
  });

  it("starts from the state the engine shipped: a card on its source view opens there", async () => {
    document.body.innerHTML = liveCardHtml({ view: "source", active: "rust", tsxStageHtml: RENDERED });
    upgradeLiveCards();
    await nextTick();
    const c = card();
    expect(c.dataset.view).toBe("source");
    expect(radio("Source", c).getAttribute("aria-checked")).toBe("true");
    expect(radio("Rust", c).getAttribute("aria-checked")).toBe("true");
    expect(shown($('.lg-live-src[data-lang-group="rust"]', c))).toBe(true);
  });

  it("skips a card whose markup it does not know, and only once", () => {
    document.body.innerHTML = '<div class="lg-live"><div class="lg-live-header"></div></div>';
    upgradeLiveCards();
    expect($(".lg-live").getAttribute("data-live-hydrated")).toBe("1");
    expect(diagramSubAppCount()).toBe(0);
    upgradeLiveCards();
    expect(document.querySelectorAll(".lagrange-docs-live-tabs")).toHaveLength(0);
  });
});

describe("live card copy and chrome", () => {
  it("copies the ACTIVE language's raw source", async () => {
    document.body.innerHTML = liveCardHtml();
    upgradeLiveCards();
    await nextTick();
    const c = $(".lg-live");
    expect(liveRawSource(c)).toBe("export default () => <p>hi</p>;");
    click(radio("Rust", c));
    await nextTick();
    expect(liveRawSource(c)).toBe('rsx! {\n    Button { variant: ButtonVariant::Primary, "Primary" }\n}');
  });

  it("localizes the copy control's name and the unavailable notice", async () => {
    await installDocsLocale("zh-Hans");
    document.body.innerHTML = liveCardHtml({ rustHtml: '<div class="lg-live-unavailable">Live preview unavailable for this example.</div>' });
    localizeLiveChrome();
    const button = $(".lg-live-actions .hk-icon-button");
    expect(button.getAttribute("title")).toBe("复制代码");
    expect(button.getAttribute("aria-label")).toBe("复制代码");
    expect($(".lg-live-unavailable").textContent).toBe("此示例的实时预览不可用。");
  });
});

/** The parts of a tag that carry meaning: its name, and its attributes
 *  sorted (attribute ORDER is serialization detail; `style` is measurement). */
function signature(el: Element): string {
  const attrs = [...el.attributes]
    .filter((attr) => attr.name !== "style")
    .map((attr) => `${attr.name}=${attr.value}`)
    .sort()
    .join(" ");
  return `<${el.tagName.toLowerCase()}${attrs ? ` ${attrs}` : ""}>`;
}

/** What a trigger IS, minus the engine's per-trigger hooks (`data-pane`,
 *  `data-lang`): the live pill keys its tabs by position instead. */
function triggerSignature(el: Element): string {
  const keep = ["type", "role", "aria-checked", "tabindex", "data-active"];
  const attrs = keep
    .filter((name) => el.hasAttribute(name))
    .map((name) => `${name}=${el.getAttribute(name)}`)
    .join(" ");
  return `<${el.tagName.toLowerCase()} class=${el.getAttribute("class")} ${attrs}>${el.textContent?.trim()}`;
}

// MUT:live-pill-visual-noop — the swap must be invisible. The live pill's
// root and list carry exactly the engine pill's attributes, and so does
// every trigger; any difference is a visible change at hydration.
describe("the live pill is the SSR pill, to the eye", () => {
  it("matches the engine's pill root-for-root and trigger-for-trigger", async () => {
    await installDocsLocale("en");
    document.body.innerHTML = liveCardHtml({ tsxStageHtml: RENDERED });
    const ssrRoots = [...document.querySelectorAll(".lg-live-header .hk-tabs")].map(signature);
    const ssrLists = [...document.querySelectorAll(".lg-live-header .hk-tabs-list")].map(signature);
    const ssrTriggers = [...document.querySelectorAll(".lg-live-header .hk-tabs-trigger")].map(triggerSignature);
    const ssrIndicator = document.querySelector(".lg-live-header .hk-tabs-indicator")!.className;
    const firstIsIndicator = (): boolean =>
      [...document.querySelectorAll(".lg-live-header .hk-tabs-list")].every((list) =>
        list.firstElementChild?.classList.contains("hk-tabs-indicator"),
      );
    const ssrFirstIsIndicator = firstIsIndicator();

    upgradeLiveCards();
    await nextTick();
    expect([...document.querySelectorAll(".lg-live-header .hk-tabs")].map(signature)).toEqual(ssrRoots);
    expect([...document.querySelectorAll(".lg-live-header .hk-tabs-list")].map(signature)).toEqual(ssrLists);
    expect([...document.querySelectorAll(".lg-live-header .hk-tabs-trigger")].map(triggerSignature)).toEqual(ssrTriggers);
    expect(ssrIndicator).toBe("hk-tabs-indicator");
    expect(firstIsIndicator()).toBe(ssrFirstIsIndicator);
    expect(ssrFirstIsIndicator).toBe(true);
    // The strings this fixture stands on are the renderer's own assertions.
    expect(ssrRoots[0]).toBe('<div class=hk-tabs data-tauri-drag-region=false data-variant=segmented>');
  });

  // LOCKSTEP with the engine's source. The strings above are what
  // `render_live_card` (src/render.rs) asserts of its own output; once that
  // renderer is in THIS tree the pin reads it directly, so a change on
  // either side fails here. (Before that merge the renderer is not in the
  // tree and only the frozen copy above is checked.)
  it("stays in step with the engine renderer once it is in the tree", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const rustPath = resolve(here, "../../../../../src/render.rs");
    const rust = readFileSync(rustPath, "utf8");
    const engineLanded = rust.includes("lg-live-header");
    if (!engineLanded) return;
    // The pill root exactly as the Rust source spells it: inside a normal
    // string literal, so the quotes are escaped. (This pin read them bare
    // and has been red on trunk since #226 rewrote the renderer's
    // assertion; nothing ran the suite on a push to notice.)
    expect(rust).toContain(String.raw`data-tauri-drag-region=\"false\" data-variant=\"segmented\" class=\"hk-tabs\">`);
    expect(rust).toContain('"Example language"');
    expect(rust).toContain("lg-live-actions");
    // The anchor this lane replaces, and the fallback copy it displaces.
    expect(rust).toContain("<!--lg-live-tsx:{key}-->");
    expect(rust).toContain("lg-live-fallback");
    expect(rust).toContain(LIVE_TSX_FALLBACK);
  });
});

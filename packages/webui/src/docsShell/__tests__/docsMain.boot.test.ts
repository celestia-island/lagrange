// @vitest-environment happy-dom
// Boot test for the hydration entry: boot() runs the real browser
// sequence — page-data read, locale install, SSR-app mount over the root,
// diagram toggle install, mermaid sub-app mounts. A crash here is a
// white-screen page.
//
// The import is STATIC on purpose: a runtime dynamic import of this
// module graph stalls past vitest's default 5s test timeout on first
// load — comment-gate-ok: cold-load latency constraint of the runner,
// not a behaviour claim about the module.
// The self-execution guard skips auto-boot under vitest.
import { describe, expect, it, vi } from "vitest";
import { nextTick } from "vue";
import { boot, codeScrollHandleCount, diagramSubAppCount } from "../docsMain";
import { diagramPreviewScrollHandleCount } from "../scrollShells";
import type { DocsPageData } from "../types";
import {
  HI_TSX_KEY,
  LIVE_TSX_FALLBACK,
  liveCardHtml,
} from "../../../scripts/demos/live-card-fixture.ts";

// The live-card case below mounts a real example through the real boot
// path. The generated registry is whatever the last `build:demos` left
// (empty on a fresh checkout), so the card's example is supplied here.
// `vi.mock` is hoisted above every import: the key it closes over must be
// hoisted with it (it is the fixture's `HI_TSX_KEY`, checked in the test).
const { LIVE_KEY } = vi.hoisted(() => ({ LIVE_KEY: "bd2c999f818e038e" }));
vi.mock("../demos.generated", () => ({
  demoLoaders: {
    [LIVE_KEY]: async () => {
      const { defineComponent, h, ref } = await import("vue");
      return {
        default: defineComponent({
          name: "CounterDemo",
          setup() {
            const count = ref(0);
            return () => h("button", { class: "counter", onClick: () => (count.value += 1) }, `count = ${count.value}`);
          },
        }),
      };
    },
  },
}));

function fixture(): void {
  const page: DocsPageData = {
    site: {
      title: "Lagrange",
      description: "d",
      logo: null,
      base: "",
      defaultLang: "en",
      langs: [{ code: "en", label: "English" }],
      buildStamp: "s",
    },
    lang: "en",
    path: "a.html",
    url: "en/a.html",
    title: "T",
    nav: [{ title: "S", href: "a.html" }],
    locales: [{ code: "en", url: "/en/a.html" }],
    renderMode: "html",
    markdown: "",
    html: '<div class="lg-diagram" data-diagram-kind="mermaid" data-diagram-rendered="0">'
      + '<div class="lg-diagram-header"><span class="lg-diagram-lang">mermaid</span>'
      + '<div class="lg-diagram-actions"><div class="hk-tabs" data-variant="segmented" data-tauri-drag-region="false">'
      + '<div class="hk-tabs-list" data-variant="segmented" role="radiogroup" aria-label="Preview / Source">'
      + '<div class="hk-tabs-indicator"></div>'
      + '<button type="button" class="hk-tabs-trigger" role="radio" aria-checked="true" data-active="true" data-pane="preview">Preview</button>'
      + '<button type="button" class="hk-tabs-trigger" role="radio" aria-checked="false" tabindex="-1" data-pane="source">Source</button>'
      + '</div></div><button type="button" class="hk-icon-button hk-icon-button-32 hk-icon-button-ghost" aria-label="Copy code" title="Copy code"><span class="hk-icon-button-icon"><svg viewBox="0 0 24 24"><path fill="currentColor" d="M19,21H8V7H19M19,5H8A2,2 0 0,0 8,23H19A2,2 0 0,0 21,21V7A2,2 0 0,0 19,5M16,1H4A2,2 0 0,0 2,3V17H4V3H16V1Z"/></svg></span></button>'
      + '</div></div>'
      // The REAL renderer shape (`src/render.rs` render_diagram_block): a
      // preview pane holding the canvas + the hidden raw source, and a
      // source pane holding the highlighted code. The boot pass reads
      // `.lg-diagram-preview` / `.lg-diagram-source` / the segmented pill;
      // a fixture that omitted them let the upgrade no-op silently.
      // MUT: dropping any of the three from this fixture never passes — the
      // upgrade stops happening and the assertions below catch it. The copy
      // button here is the family IconButton shape the renderer emits; the
      // legacy payload shape is gone.
      + '<div class="lg-diagram-preview" data-pane="preview">'
      + '<div class="lg-diagram-canvas"><div class="lg-diagram-loading" role="status"><div class="hk-spinner-wrapper hk-spinner-centered"><div class="hk-spinner hk-spinner-lg"></div></div></div></div>'
      + '<pre class="lg-diagram-raw" style="display:none"><code>graph TD; A--&gt;B</code></pre>'
      + '</div>'
      + '<div class="lg-diagram-source" data-pane="source" style="display:none">'
      + '<div class="hk-code-highlight" data-framed="false">'
      + '<div class="hk-code-highlight-content"><pre class="hk-code-highlight-code"><code class="language-mermaid">graph TD; A--&gt;B</code></pre></div></div>'
      + '</div></div>'
      // A PLAIN fenced card beside the diagram card: the boot pass's
      // localization and the code scroll shells both walk the body, so the
      // fixture carries the icon-form copy control the renderer now emits
      // (copy_as_icon, 2026-12-05) — the shape those passes must find.
      + '<div class="hk-code-highlight">'
      + '<div class="hk-code-highlight-header"><div class="hk-code-highlight-label">toml</div>'
      + '<div class="hk-code-highlight-actions"><button type="button" class="hk-icon-button hk-icon-button-32 hk-icon-button-ghost" aria-label="Copy" title="Copy"><span class="hk-icon-button-icon"><svg viewBox="0 0 24 24"><path fill="currentColor" d="M19,21H8V7H19M19,5H8A2,2 0 0,0 8,23H19A2,2 0 0,0 21,21V7A2,2 0 0,0 19,5M16,1H4A2,2 0 0,0 2,3V17H4V3H16V1Z"/></svg></span></button></div></div>'
      + '<div class="hk-code-highlight-content"><pre class="hk-code-highlight-code"><code class="language-toml">rustls = 1</code></pre></div>'
      + '</div>',
  };
  document.body.innerHTML =
    `<div id="lagrange-docs-root"><div class="s-admin-shell"><p>server html</p></div></div>`
    + `<script type="application/json" id="lagrange-page-data">${JSON.stringify(page)}</script>`;
}

describe("docsMain boot", () => {
  // Root cause note (2026-12-02, replacing the earlier misdiagnosis): this
  // environment's fetch is a stub, so HkMermaidDiagram's wasm engine can
  // never settle and the diagram renders its RAW-SOURCE FALLBACK branch
  // (MUT:docs-diagram-flush pins the flush-variant render on that branch)
  // (`hk-mermaid-fallback--flush`) instead of a board — the honest
  // rendering for a test that cannot serve wasm. The earlier skip claimed
  // the restructured boot caused it; the master control run disproved
  // that. The pin asserts the branch-agnostic contract instead: a
  // flush-variant render exists (both branches carry it when framed=false)
  // and the loading placeholder is gone.
  it("boots hydration without throwing and upgrades mermaid boxes", { timeout: 15000 }, async () => {
    fixture();
    // The fixture carries the renderer's SSR shape (a `.lg-diagram-loading`
    // host holding the shared Spinner). Whether the RUST renderer emits that
    // shape is pinned there (`render.rs` tests); asserting it again against
    // this hand-written string would only test the fixture. What the webui
    // lane owes is the REPLACEMENT: after boot no spinner may remain.
    vi.stubGlobal("location", { assign: vi.fn(), replace: vi.fn() });
    const writes: string[] = [];
    vi.stubGlobal("navigator", {
      clipboard: { writeText: async (text: string) => { writes.push(text); } },
      language: "en",
      languages: ["en"],
      userAgent: "vitest",
    });
    await boot();
    const shell = document.querySelector(".s-admin-shell");
    expect(shell).toBeTruthy();
    expect((globalThis as Record<string, unknown>).hkMermaidParser).toBeTruthy();
    const box = document.querySelector(".lg-diagram") as HTMLElement | null;
    // Since hikari 0.55.522 the pane swap mounts its canvases on an
    // animation frame, so the mermaid board lands a tick AFTER boot()
    // resolves — the flag is set synchronously by the upgrade, the board
    // sub-app settles on the frame. Poll to a settled state instead of
    // counting microtasks (same shape as the settle fixes elsewhere in
    // this suite).
    await vi.waitFor(() => {
      expect(box?.getAttribute("data-diagram-rendered")).toBe("1");
      expect(box?.querySelector(".lagrange-docs-mermaid"), box?.outerHTML).toBeTruthy();
      expect(box?.querySelector(".lg-diagram-loading")).toBeNull();
    });
    // MUT:diagram-flush-mount — dropping framed=false from the HkMermaidDiagram
    // props catches the second inner frame even when the board itself renders.
    // Branch-agnostic form (2026-12-02): this environment's fetch is a stub,
    // so HkMermaidDiagram's wasm engine can never settle and the diagram
    // renders its RAW-SOURCE FALLBACK branch (`hk-mermaid-fallback--flush`
    // carrying the same flush variant) instead of a board — the pin asserts
    // the flush-variant render exists on whichever branch renders.
    expect(
      box?.querySelector(".hk-mermaid--flush, .hk-mermaid-fallback--flush"),
    ).not.toBeNull();
    // Round 9 M40: boot() must INSTALL the copy handler — a direct unit
    // call of installCodeCopy pinned the helper but not the wiring, and
    // removing the call left every code-block copy button dead.
    // MUT:code-copy — dropping the diagram arm from `installCodeCopy` leaves
    // the family IconButton inert on this SSR lane, and this catches it.
    const copyBtn = document.querySelector<HTMLElement>(
      ".lg-diagram-actions .hk-icon-button",
    );
    expect(copyBtn, "the fixture's copy button must render").toBeTruthy();
    copyBtn!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 10));
    // The payload is the card's own hidden raw source (no data-copy).
    expect(writes).toEqual(["graph TD; A-->B"]);
    // Static chrome strings ride the shell's i18n table, not the English
    // fallback the renderer ships: with the page locale installed, both the
    // segmented toggle and the copy button's accessible name are translated.
    // The pill is hikari's segmented HkTabs (a radiogroup), and it lives in
    // the header's ACTION CLUSTER (page chrome: title left, actions right) —
    // not on a second row under the header, which is where the audit
    // screenshot circled it.
    // MUT:code-copy — mounting the tabs outside `.lg-diagram-actions` never
    // passes this placement assertion.
    const tabsHost = document.querySelector(".lg-diagram-actions .hk-tabs");
    expect(tabsHost, "the segmented pill sits in the header actions").not.toBeNull();
    const radios = [...document.querySelectorAll('[role="radiogroup"] [role="radio"]')];
    expect(radios.map((b) => b.textContent)).toEqual(["Preview", "Source"]);
    expect(radios[0].getAttribute("aria-checked")).toBe("true");
    // …and the panes really came through the swap (the preview is mounted).
    const pane = document.querySelector(".lagrange-docs-diagram-pane");
    expect(pane).not.toBeNull();
    // MUT:diagram-pane-identity — the pane carries which side it is: the
    // source pane travels as the server pane's INNER HTML (`.lg-diagram-source`
    // gone), while the preview keeps its `.lg-diagram-preview` wrapper, and
    // the source body's zero margin keys off this attribute.
    expect(pane!.getAttribute("data-pane")).toBe("preview");
    expect(copyBtn!.getAttribute("aria-label")).toBe("Copy code");
    vi.unstubAllGlobals();
  });
});

describe("docsMain boot — pane switching", () => {
  /** Click one of the two segmented radios by its visible label. */
  const clickPane = (label: string): void => {
    const radio = [...document.querySelectorAll<HTMLElement>('[role="radiogroup"] [role="radio"]')]
      .find((el) => el.textContent === label);
    expect(radio, `radio "${label}"`).toBeTruthy();
    radio!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  };

  it("keeps the diagram host in the pane after switching away and back", { timeout: 20000 }, async () => {
    // The deployed defect this pins: the preview pane was CLONED at upgrade
    // time, so returning to it rendered a copy taken BEFORE the diagram
    // mounted — an empty canvas, no `.lagrange-docs-mermaid` host at all.
    // (This lane cannot assert board NODES: the mermaid engine resolves
    // asynchronously and never settles inside the boot fixture, which is why
    // the original test only ever checked the host.)
    // MUT: reverting to a stale innerHTML copy, or dropping the re-mount,
    // turns the post-switch host assertion red.
    fixture();
    vi.stubGlobal("location", { assign: vi.fn(), replace: vi.fn() });
    vi.stubGlobal("navigator", {
      clipboard: { writeText: async () => {} },
      language: "en",
      languages: ["en"],
      userAgent: "vitest",
    });
    await boot();
    const hostInPane = (): Element | null =>
      document.querySelector(".lagrange-docs-diagram-pane .lagrange-docs-mermaid");
    expect(hostInPane(), "the diagram host mounts in the preview pane").not.toBeNull();

    clickPane("Source");
    await new Promise((r) => setTimeout(r, 80));
    const pane = document.querySelector(".lagrange-docs-diagram-pane");
    expect(pane, "a pane is on stage").not.toBeNull();
    expect(pane!.getAttribute("data-pane")).toBe("source");
    // The source pane shows the highlighted code, not the board.
    expect(pane!.querySelector(".lagrange-docs-mermaid")).toBeNull();
    expect(pane!.querySelector("code")).not.toBeNull();
    // MUT:diagram-single-header — restoring CodeHighlight's default header or
    // copy control catches the duplicated MERMAID/Copy row in the source pane.
    expect(pane!.querySelector(".hk-code-highlight-header")).toBeNull();
    expect(pane!.querySelector(".hk-code-highlight-actions .hk-icon-button")).toBeNull();

    clickPane("Preview");
    await new Promise((r) => setTimeout(r, 80));
    expect(
      hostInPane(),
      "coming back to Preview must re-mount the diagram host (the deployed defect rendered an empty canvas here)",
    ).not.toBeNull();
    vi.unstubAllGlobals();
  });

  // MUT:swap-height-tween — the card's panes are different heights, and
  // the grid snap at the exchange's edges is the "hard" height change the
  // reader reported (live: 360px → 278px in one frame). The card must arm
  // the family swap's height tween (data-height-anim + the frozen inline
  // height while both generations are on stage) and release it on settle;
  // dropping `animateHeight` from the HkDirectionalSwap props turns both
  // halves red.
  it("arms the height tween across a pane switch and releases it on settle", { timeout: 20000 }, async () => {
    fixture();
    vi.stubGlobal("location", { assign: vi.fn(), replace: vi.fn() });
    vi.stubGlobal("navigator", {
      clipboard: { writeText: async () => {} },
      language: "en",
      languages: ["en"],
      userAgent: "vitest",
    });
    // happy-dom reports offsetHeight 0 everywhere; the tween skips
    // unreadable heights BY DESIGN (a 0px freeze would collapse the
    // card). Stub a readable pair so the tween arms for real — the
    // component reads these on the host and the incoming item.
    // Since hikari 0.55.522 the tween ALSO reads real geometry
    // (readUnstretchedHeight / the host's getBoundingClientRect —
    // hikari#1661/#1668), and happy-dom returns a zero rect everywhere:
    // without stubbing it the tween early-returns before arming and the
    // armed assertions can never pass, whatever the wait shape.
    // MUT:lagrange-tween-fixture — this pin's behavioral claims are the
    // armed/released pair below; both the rect stub and the double-nextTick
    // wait are load-bearing for it.
    const proto = HTMLElement.prototype;
    const shadow = Object.getOwnPropertyDescriptor(proto, "offsetHeight");
    Object.defineProperty(proto, "offsetHeight", { configurable: true, get: () => 120 });
    const rectShadow = Object.getOwnPropertyDescriptor(proto, "getBoundingClientRect");
    Object.defineProperty(proto, "getBoundingClientRect", {
      configurable: true,
      value: () => ({
        height: 120,
        width: 300,
        top: 0,
        left: 0,
        right: 300,
        bottom: 120,
        x: 0,
        y: 0,
        toJSON() {},
      }),
    });
    try {
      await boot();
      const host = document.querySelector<HTMLElement>(".hk-dswap");
      expect(host, "the pane swap host").not.toBeNull();
      expect(host!.hasAttribute("data-height-anim")).toBe(false);
      clickPane("Source");
      // The tween arms SYNCHRONOUSLY inside onEnter (HkDirectionalSwap
      // beginHeightAnimation runs in the enter hook at 0.55.523), so the
      // armed state is observable at the first nextTick. MUT:lagrange-tween-fixture
      await nextTick();
      await nextTick();
      // Do NOT insert a macrotask before the armed assertion: in happy-dom
      // the swap's own after-hooks get that macrotask too, and they RELEASE
      // the tween before the assertion reads it. MUT:lagrange-tween-fixture
      // Mid-exchange: the frozen explicit height + the armed transition.
      expect(host!.hasAttribute("data-height-anim")).toBe(true);
      expect(host!.style.height).not.toBe("");
      await new Promise((r) => setTimeout(r, 500));
      // Settled: released back to auto (the exchange's own after-hooks fire).
      expect(host!.hasAttribute("data-height-anim")).toBe(false);
      expect(host!.style.height).toBe("");
    } finally {
      // Cleanup rides finally: an assertion throwing above must not leak
      // the prototype stub into sibling cases, and unstub takes the same
      // path (restore the captured descriptor — happy-dom's real getter
      // lives deeper than our shadow, so `delete` would kill it).
      vi.unstubAllGlobals();
      if (shadow) Object.defineProperty(proto, "offsetHeight", shadow);
      if (rectShadow) Object.defineProperty(proto, "getBoundingClientRect", rectShadow);
    }
  });
});

describe("docsMain boot — diagram pane scroll shells across toggles", () => {
  /** Click one of the two segmented radios by its visible label. */
  const clickPane = (label: string): void => {
    const radio = [...document.querySelectorAll<HTMLElement>('[role="radiogroup"] [role="radio"]')]
      .find((el) => el.textContent === label);
    expect(radio, `radio "${label}"`).toBeTruthy();
    radio!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  };

  /** Model real leave timing in happy-dom (which loads no stylesheets): Vue's
   *  Transition reads transitionDuration via getComputedStyle on the leaving
   *  element, and matchMedia decides HkDirectionalSwap's motionDuration. The
   *  two scenarios below mirror the adversarial probe: reduced motion
   *  (40ms swap emit vs 150ms CSS leave) and 80ms rAF frames (340ms emit vs
   *  a 300ms leave that finishes later). */
  function installTransitionTiming(opts: { reduced: boolean; leaveDuration: string; frameDelay?: number }): () => void {
    const original = window.getComputedStyle.bind(window);
    const styleSpy = vi.spyOn(window, "getComputedStyle").mockImplementation((el: Element, pseudo?: string | null) => {
      const styles = original(el, pseudo) as unknown as Record<string, unknown>;
      if ((el as HTMLElement).classList?.contains("hk-dswap-leave-active")) {
        return new Proxy(styles, {
          get(target, prop) {
            if (prop === "transitionDuration") return opts.leaveDuration;
            if (prop === "transitionDelay") return "0s";
            if (prop === "transitionProperty") return "opacity";
            if (prop === "animationDuration" || prop === "animationDelay" || prop === "animationName") return "";
            const value = target[prop as string];
            return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
          },
        }) as unknown as CSSStyleDeclaration;
      }
      return styles as unknown as CSSStyleDeclaration;
    });
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: opts.reduced && query.includes("prefers-reduced-motion"),
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }));
    if (opts.frameDelay !== undefined) {
      vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) =>
        setTimeout(() => cb(performance.now()), opts.frameDelay!) as unknown as number);
      vi.stubGlobal("cancelAnimationFrame", (id: number) => clearTimeout(id));
    }
    return () => {
      styleSpy.mockRestore();
      vi.unstubAllGlobals();
    };
  }

  // END-TO-END non-regression test for the production boot flow, NOT a
  // discriminator for the deferred-root mechanism: in the normal
  // HkDirectionalSwap Transition path Vue fires the pane ref callback twice
  // per toggle (a detached mount call, then a connected patch call in the
  // same flush), so the old synchronous reconcile already wrapped on the
  // second call — deleting either deferral guard leaves this test green
  // (measured; comment-gate-ok: measured non-discriminator, the real pins are the standalone harnesses and the detached-root probes below). The real pins on the mechanism are the standalone
  // HkDirectionalSwap harnesses in diagramPreviewScrollShell.test.ts
  // ("mountDiagramPreviewScrollShells — real Vue ref timing") and
  // codeScrollShell.test.ts ("mountCodeScrollShells — real Vue ref timing"),
  // whose red half is the first (detached, single-call) initial mount, and the
  // never-connected-root probes in both files (one bounded retry, then drop).
  // MUT:retry-isconnected-drop — deleting the re-check reds those probes
  // (mut-delta.md Delta 2, D2-1).
  it("wraps the fresh source code card and the fresh preview after a Source→Preview round trip", { timeout: 20000 }, async () => {
    fixture();
    vi.stubGlobal("location", { assign: vi.fn(), replace: vi.fn() });
    vi.stubGlobal("navigator", {
      clipboard: { writeText: async () => {} },
      language: "en",
      languages: ["en"],
      userAgent: "vitest",
    });
    await boot();

    const initialPreview = document.querySelector<HTMLElement>(
      ".lagrange-docs-diagram-pane[data-pane='preview'] .lg-diagram-preview",
    );
    expect(initialPreview, "the initial preview pane is on stage").not.toBeNull();
    expect(
      initialPreview!.closest(".lagrange-docs-diagram-scroll"),
      "the boot pass wraps the initial preview",
    ).not.toBeNull();

    clickPane("Source");
    await vi.waitFor(() => {
      const pane = document.querySelector<HTMLElement>(".lagrange-docs-diagram-pane[data-pane='source']");
      expect(pane, "the source pane is on stage").not.toBeNull();
      const wrapper = pane!.querySelector<HTMLElement>(".lagrange-docs-code-scroll");
      expect(wrapper, "the ref reconcile wraps the fresh source code card").not.toBeNull();
      const pre = wrapper!.querySelector<HTMLElement>("pre.hk-code-highlight-code");
      expect(pre).not.toBeNull();
      expect(wrapper!.querySelector(":scope > pre")).toBe(pre);
      expect(wrapper!.getAttribute("data-overlay")).toBe("1");
      expect(pre!.tabIndex).toBe(0);
      expect(wrapper!.querySelectorAll(".hk-scrollbar-track[data-axis='horizontal']").length).toBe(1);
    });
    expect(codeScrollHandleCount(), "boot's fenced card + the fresh source pane card").toBe(2);

    // Let the leaving generation drop so the preview reconcile's prune sees a
    // detached old preview and the registry settles to one live preview.
    await vi.waitFor(() => {
      expect(document.querySelectorAll(".lagrange-docs-diagram-pane").length).toBe(1);
    });

    clickPane("Preview");
    await vi.waitFor(() => {
      const pane = document.querySelector<HTMLElement>(".lagrange-docs-diagram-pane[data-pane='preview']");
      expect(pane, "the fresh preview pane is on stage").not.toBeNull();
      expect(
        pane!.querySelector(".lagrange-docs-diagram-scroll"),
        "the ref reconcile wraps the fresh preview",
      ).not.toBeNull();
    });
    const freshPane = document.querySelector<HTMLElement>(".lagrange-docs-diagram-pane[data-pane='preview']")!;
    const freshPreview = freshPane.querySelector<HTMLElement>(".lg-diagram-preview")!;
    const wrapper = freshPreview.parentElement!;
    expect(wrapper.classList.contains("lagrange-docs-diagram-scroll")).toBe(true);
    expect(wrapper.querySelector(":scope > .lg-diagram-preview")).toBe(freshPreview);
    expect(wrapper.getAttribute("data-overlay")).toBe("1");
    expect(freshPreview.tabIndex).toBe(0);
    expect(wrapper.querySelectorAll(".hk-scrollbar-track").length).toBe(2);
    expect(wrapper.querySelectorAll(".hk-scrollbar-thumb").length).toBe(2);
    expect(freshPreview, "the fresh preview is a new generation, not the boot node").not.toBe(initialPreview);
    expect(
      diagramPreviewScrollHandleCount(),
      "the dead preview handle is pruned, the fresh one registered",
    ).toBe(1);
    vi.unstubAllGlobals();
  });

  // R1: the card body's MutationObserver prunes the registries on the DOM
  // removal of the leaving generation. Under happy-dom (no CSS loaded) Vue's
  // Transition leave resolves in ~2ms rAF, so this case pins the prune wiring
  // (initial 1 -> source removal 0, source code 2; preview removal -> code 1,
  // preview 1) but is NOT a timing discriminator by itself; the reduced-motion
  // 150ms and slow-rAF 80ms cases below are (the removed swap-emit prune
  // failed both of them).
  // MUT:observer-removal-prune — deleting the observer's prune calls leaves
  // the stale handle in the registry and reds the assertions below.
  it("retires the leaving generation's handles once the leaving pane has left the DOM", { timeout: 20000 }, async () => {
    fixture();
    vi.stubGlobal("location", { assign: vi.fn(), replace: vi.fn() });
    vi.stubGlobal("navigator", {
      clipboard: { writeText: async () => {} },
      language: "en",
      languages: ["en"],
      userAgent: "vitest",
    });
    await boot();
    expect(diagramPreviewScrollHandleCount(), "the boot pass registers the initial preview").toBe(1);
    expect(codeScrollHandleCount(), "the boot pass registers the body's fenced card").toBe(1);

    clickPane("Source");
    await vi.waitFor(() => {
      expect(document.querySelectorAll(".lagrange-docs-diagram-pane").length).toBe(1);
    });
    // The leaving preview pane has left the DOM; the observer prune retires
    // its handle (without it the handle stays at 1 until the next toggle).
    await vi.waitFor(() => {
      expect(diagramPreviewScrollHandleCount(), "the leaving preview's handle is retired after DOM removal").toBe(0);
    }, { timeout: 3000 });
    expect(codeScrollHandleCount(), "the fresh source card + the fenced card stay live").toBe(2);

    clickPane("Preview");
    await vi.waitFor(() => {
      const pane = document.querySelector<HTMLElement>(".lagrange-docs-diagram-pane[data-pane='preview']");
      expect(pane, "the fresh preview pane is on stage").not.toBeNull();
      expect(pane!.querySelector(".lagrange-docs-diagram-scroll"), "the fresh preview is wrapped").not.toBeNull();
    });
    await vi.waitFor(() => {
      expect(document.querySelectorAll(".lagrange-docs-diagram-pane").length).toBe(1);
    });
    await vi.waitFor(() => {
      expect(codeScrollHandleCount(), "the leaving source pane's code handle is retired after DOM removal").toBe(1);
    }, { timeout: 3000 });
    expect(diagramPreviewScrollHandleCount(), "the fresh preview handle stays live").toBe(1);
    vi.unstubAllGlobals();
  });

  // S1-2 timing discriminator (reduced motion): the swap emit fires at ~40ms
  // (motionDuration()=0 + 40) while the CSS leave still runs 150ms plus the
  // rAF frames. The removed swap-emit prune saw the leaving pane still
  // connected (final handle count 2 in the adversarial probe); the observer
  // prunes after the real removal, so the final count is 0.
  // MUT:observer-removal-prune — deleting the observer prune leaves 1 here.
  it("retires the leaving preview handle under reduced motion (150ms leave after the 40ms swap emit)", { timeout: 20000 }, async () => {
    fixture();
    vi.stubGlobal("location", { assign: vi.fn(), replace: vi.fn() });
    vi.stubGlobal("navigator", {
      clipboard: { writeText: async () => {} },
      language: "en",
      languages: ["en"],
      userAgent: "vitest",
    });
    await boot();
    expect(diagramPreviewScrollHandleCount(), "the boot pass registers the initial preview").toBe(1);
    const restoreTiming = installTransitionTiming({ reduced: true, leaveDuration: "0.15s" });
    try {
      clickPane("Source");
      await vi.waitFor(() => {
        expect(document.querySelectorAll(".lagrange-docs-diagram-pane").length).toBe(1);
      }, { timeout: 5000 });
      await vi.waitFor(() => {
        expect(diagramPreviewScrollHandleCount(), "the leaving preview's handle is retired after the 150ms leave").toBe(0);
      }, { timeout: 3000 });
    } finally {
      restoreTiming();
    }
  });

  // S1-2 timing discriminator (slow frames): 80ms rAF frames push a 300ms CSS
  // leave past the 340ms swap emit (the adversarial probe's final=2); the
  // observer still retires at the actual removal, final=0.
  it("retires the leaving preview handle with 80ms rAF frames (removal lands after the 340ms swap emit)", { timeout: 20000 }, async () => {
    fixture();
    vi.stubGlobal("location", { assign: vi.fn(), replace: vi.fn() });
    vi.stubGlobal("navigator", {
      clipboard: { writeText: async () => {} },
      language: "en",
      languages: ["en"],
      userAgent: "vitest",
    });
    await boot();
    expect(diagramPreviewScrollHandleCount(), "the boot pass registers the initial preview").toBe(1);
    const restoreTiming = installTransitionTiming({ reduced: false, leaveDuration: "0.3s", frameDelay: 80 });
    try {
      clickPane("Source");
      await vi.waitFor(() => {
        expect(document.querySelectorAll(".lagrange-docs-diagram-pane").length).toBe(1);
      }, { timeout: 5000 });
      await vi.waitFor(() => {
        expect(diagramPreviewScrollHandleCount(), "the leaving preview's handle is retired after the slow-frame leave").toBe(0);
      }, { timeout: 3000 });
    } finally {
      restoreTiming();
    }
  });
});

describe("docsMain boot — live example cards", () => {
  // MUT:live-boot-mount — the boot upgrade list must wire BOTH halves of a
  // live card: the card chrome (the two live pills) and the demo mount. The
  // first cut of this lane only imported the mount and never called it, so
  // every example stayed server-rendered markup and no gate could see it
  // (lagrange R2, 2026-12-03). Dropping `mountLiveDemos` from the upgrade
  // list turns the mount half red; dropping `upgradeLiveCards` leaves the
  // engine's static triggers in place and turns the switch half red.
  it("boots a live card with live pills AND a mounted example, end to end", { timeout: 20000 }, async () => {
    expect(LIVE_KEY).toBe(HI_TSX_KEY);
    fixture();
    // The engine's card for a paired demo, its TSX stage still holding the
    // anchor + no-JS copy (the SSR lane has not run for this page).
    const payload = document.getElementById("lagrange-page-data") as HTMLScriptElement;
    const page = JSON.parse(payload.textContent as string);
    page.html += liveCardHtml();
    payload.textContent = JSON.stringify(page);

    vi.stubGlobal("location", { assign: vi.fn(), replace: vi.fn() });
    const writes: string[] = [];
    vi.stubGlobal("navigator", {
      clipboard: { writeText: async (text: string) => { writes.push(text); } },
      language: "en",
      languages: ["en"],
      userAgent: "vitest",
    });
    await boot();

    const card = document.querySelector<HTMLElement>(".lg-live")!;
    const shown = (el: HTMLElement | null): boolean => el !== null && el.style.display !== "none";
    const radio = (label: string): HTMLElement =>
      [...card.querySelectorAll<HTMLElement>('[role="radio"]')].find((el) => el.textContent?.trim() === label)!;

    // Chrome half: the engine's static triggers are gone, two live
    // radiogroups sit in their seats under the engine's own names.
    expect(card.getAttribute("data-live-hydrated")).toBe("1");
    expect(card.querySelectorAll(".hk-tabs-trigger[data-pane], .hk-tabs-trigger[data-lang]")).toHaveLength(0);
    await vi.waitFor(() => expect(card.querySelectorAll('[role="radiogroup"]')).toHaveLength(2));
    expect([...card.querySelectorAll('[role="radiogroup"]')].map((g) => g.getAttribute("aria-label"))).toEqual([
      "Example language",
      "Preview / Source",
    ]);

    // Mount half, through the real lazy path: happy-dom defines an
    // IntersectionObserver that never reports, so the stage mounts when the  [comment-gate-ok: 说明该用例为何存在的历史背景；行为由本文件的断言与变异锚钉住，非独立行为声称]
    // dead-observer grace period runs out — and the server copy it held
    // gives way to the live example.
    await vi.waitFor(() => expect(card.querySelector("button.counter")).toBeTruthy(), { timeout: 5000 });
    expect(card.querySelector(".lg-live-fallback")).toBeNull();
    expect(card.querySelector(".lg-live-stage[data-live-tsx]")!.textContent).not.toContain(LIVE_TSX_FALLBACK);

    // Switch half, driven through the live pills: source view, then Rust.
    radio("Source").dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await nextTick();
    expect(card.dataset.view).toBe("source");
    expect(shown(card.querySelector<HTMLElement>(".lg-live-preview")), "source hides previews").toBe(false);
    expect(shown(card.querySelector<HTMLElement>('.lg-live-src[data-lang-group="tsx"]')), "active language's source shows").toBe(true);
    expect(shown(card.querySelector<HTMLElement>('.lg-live-src[data-lang-group="rust"]')), "inactive source hides").toBe(false);
    radio("Rust").dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await nextTick();
    expect(card.dataset.liveActive).toBe("rust");
    expect(shown(card.querySelector<HTMLElement>('.lg-live-src[data-lang-group="rust"]')), "language switch re-filters the source view").toBe(true);

    // The copy control: re-labelled from the locale table, and it copies
    // the ACTIVE language's raw source through the real boot handler.
    const copyButton = card.querySelector<HTMLElement>(".lg-live-actions .hk-icon-button")!;
    expect(copyButton.getAttribute("title")).toBe("Copy code");
    expect(copyButton.getAttribute("aria-label")).toBe("Copy code");
    copyButton.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(writes).toEqual(['rsx! {\n    Button { variant: ButtonVariant::Primary, "Primary" }\n}']);
    vi.unstubAllGlobals();
  });
});

describe("docsMain boot — diagram chrome localization", () => {
  it("renders the diagram toggle and copy label in the page's locale", { timeout: 15000 }, async () => {
    fixture();
    // Re-write the payload with a zh-Hans page: the SSR body still carries the
    // renderer's English labels, so this pins the boot pass that replaces them.
    const payload = document.getElementById("lagrange-page-data") as HTMLScriptElement;
    const page = JSON.parse(payload.textContent as string);
    page.lang = "zh-Hans";
    page.locales = [{ code: "zh-Hans", url: "/zh-Hans/a.html" }];
    payload.textContent = JSON.stringify(page);

    vi.stubGlobal("location", { assign: vi.fn(), replace: vi.fn() });
    vi.stubGlobal("navigator", {
      clipboard: { writeText: async () => {} },
      language: "zh-Hans",
      languages: ["zh-Hans"],
      userAgent: "vitest",
    });
    await boot();

    const panes = [...document.querySelectorAll('[role="radiogroup"] [role="radio"]')].map((b) => b.textContent);
    expect(panes).toEqual(["预览", "源码"]);
    const copyBtn = document.querySelector<HTMLElement>(".lg-diagram-actions .hk-icon-button");
    expect(copyBtn!.getAttribute("title")).toBe("复制代码");
    expect(copyBtn!.getAttribute("aria-label")).toBe("复制代码");
    // The fenced card's copy control is the ICON form (no words on its face):
    // its accessible name and hover tip re-paint from the same table — this
    // is the i18n half of the 2026-12-05 icon-button flip.
    const fenceCopyBtn = document.querySelector<HTMLElement>(".hk-code-highlight-actions .hk-icon-button");
    expect(fenceCopyBtn, "the fence card's icon copy control exists").not.toBeNull();
    expect(fenceCopyBtn!.getAttribute("title")).toBe("复制代码");
    expect(fenceCopyBtn!.getAttribute("aria-label")).toBe("复制代码");
    vi.unstubAllGlobals();
  });
});

describe("docsMain boot — code card scroll shells", () => {
  /// MUT:code-scroll-boot — the upgrade list runs `mountCodeScrollShells`
  /// over the real docs body; dropping it from the list (or scoping the pass
  /// so the body never matches) leaves the fenced card unwrapped and turns
  /// this red. This is the boot-level counterpart of the unit pins in
  /// codeScrollShell.test.ts: the wrapper must appear on the REAL page
  /// markup, not only on hand-built fixtures.
  it("wraps the body's fenced card in the overlay rail host during boot", { timeout: 15000 }, async () => {
    fixture();
    vi.stubGlobal("location", { assign: vi.fn(), replace: vi.fn() });
    vi.stubGlobal("navigator", {
      clipboard: { writeText: async () => {} },
      language: "en",
      languages: ["en"],
      userAgent: "vitest",
    });
    await boot();

    const wrapper = document.querySelector<HTMLElement>(
      ".lagrange-docs-body .lagrange-docs-code-scroll",
    );
    expect(wrapper, "the boot pass wraps the body's fenced card").not.toBeNull();
    expect(wrapper!.getAttribute("data-overlay")).toBe("1");
    expect(wrapper!.querySelector("pre.hk-code-highlight-code")).toBeTruthy();
    expect(wrapper!.querySelectorAll(".hk-scrollbar-track[data-axis='horizontal']").length).toBe(1);
    vi.unstubAllGlobals();
  });
});

describe("docsMain boot — empty diagram fences", () => {
  /// An empty mermaid fence has nothing to render, so `mountPreview` returns
  /// before it mounts anything. The SSR placeholder must not survive that
  /// early return: it would announce a load that can never finish.
  ///
  /// MUT:diagram-loading-scope — dropping the `canvas.replaceChildren()` in
  /// that branch leaves a permanent live region and turns this red.
  it("clears the SSR loading host when a fence has no source", { timeout: 15000 }, async () => {
    fixture();
    const payload = document.getElementById("lagrange-page-data") as HTMLScriptElement;
    const page = JSON.parse(payload.textContent as string);
    // Same card shape, empty raw source.
    page.html = page.html.replace(
      /<pre class="lg-diagram-raw"[^>]*>[\s\S]*?<\/pre>/,
      '<pre class="lg-diagram-raw" style="display:none"><code></code></pre>',
    );
    payload.textContent = JSON.stringify(page);

    vi.stubGlobal("location", { assign: vi.fn(), replace: vi.fn() });
    vi.stubGlobal("navigator", {
      clipboard: { writeText: async () => {} },
      language: "en",
      languages: ["en"],
      userAgent: "vitest",
    });
    await boot();

    const box = document.querySelector(".lg-diagram") as HTMLElement;
    expect(box.getAttribute("data-diagram-rendered")).toBe("1");
    expect(box.querySelector(".lagrange-docs-mermaid")).toBeNull();
    expect(box.querySelector(".lg-diagram-loading")).toBeNull();
    expect(box.querySelector(".lg-diagram-canvas")!.childElementCount).toBe(0);
    vi.unstubAllGlobals();
  });
});


describe("diagram sub-app registry", () => {
  it("MUT:docs-subapp-slot — a pane round trip reuses its slot instead of appending", async () => {
    // The card's preview ref callback re-fires on every preview re-render, so
    // a Source↔Preview round trip mounts a fresh board each time. The
    // registry must REPLACE the card's slot — appending would grow it without
    // bound and keep dead App objects (review rounds 12-15).
    fixture();
    vi.stubGlobal("location", { assign: vi.fn(), replace: vi.fn() });
    await boot();
    const before = diagramSubAppCount();
    // After the upgrade the pane switch is the hydrated HkTabs radiogroup —
    // click it by visible label (the same way the pane-switching suite does).
    const clickPane = (label: string): void => {
      const radio = [
        ...document.querySelectorAll<HTMLElement>('[role="radiogroup"] [role="radio"]'),
      ].find((el) => el.textContent === label);
      radio!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    };

    for (let round = 0; round < 2; round++) {
      clickPane("Source");
      await new Promise((r) => setTimeout(r, 20));
      clickPane("Preview");
      await new Promise((r) => setTimeout(r, 20));
    }

    // Two round trips, and the registry has not grown.
    expect(diagramSubAppCount(), "the registry grew across pane round trips").toBe(before);
  });
});

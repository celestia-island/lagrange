// @vitest-environment happy-dom — the upgrade walks the DOM and reads layout
//
// Code-card scroll shells: the pre keeps its own overflow-x mechanics, the
// boot upgrade wraps it in a dedicated rail host and attaches hikari's ONE
// overlay scrollbar (the family face HkMarkdownRenderer's `.hk-md-code`
// already wears). The native bar — the 2026-12-05 user report — must never
// come back once the rail is live.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createApp, h, nextTick, ref } from "vue";
import { HkDirectionalSwap } from "@celestia-island/hikari";

import { codeScrollHandleCount, mountCodeScrollShells } from "../docsMain";

// The deferred-retry error-isolation probe needs an attach failure without
// touching the engine itself: delegate to the real attach unless the test
// switches this flag on (only the error-isolation probe does).
const attachControl = vi.hoisted(() => ({ fail: false }));
vi.mock("@celestia-island/hikari", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@celestia-island/hikari")>();
  return {
    ...actual,
    attachOverlayScrollbars: (...args: Parameters<typeof actual.attachOverlayScrollbars>) => {
      if (attachControl.fail) throw new Error("simulated attach failure");
      return actual.attachOverlayScrollbars(...args);
    },
  };
});

function bodyWith(html: string): HTMLElement {
  document.body.innerHTML = `<div class="lagrange-docs-body">${html}</div>`;
  return document.querySelector<HTMLElement>(".lagrange-docs-body")!;
}

function fencedCard(): string {
  return '<div class="hk-code-highlight"><div class="hk-code-highlight-content">'
    + '<pre class="hk-code-highlight-code"><code class="language-toml">rustls = 1</code></pre>'
    + "</div></div>";
}

describe("mountCodeScrollShells", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
  });

  it("wraps every body code card's pre in a rail host and attaches ONE horizontal overlay rail (idempotent)", () => {
    const body = bodyWith(fencedCard() + fencedCard());

    mountCodeScrollShells(document);
    mountCodeScrollShells(document);
    mountCodeScrollShells(document);

    // Each pre now lives inside its own wrapper: the wrapper is the rail
    // host (useOverlayScrollbar's exact-wrap contract — the content row
    // also holds the line-number gutter, whose box would skew the insets).
    const wrappers = body.querySelectorAll<HTMLElement>(".lagrange-docs-code-scroll");
    expect(wrappers.length).toBe(2);
    for (const wrapper of wrappers) {
      expect(wrapper.getAttribute("data-overlay")).toBe("1");
      const pre = wrapper.querySelector<HTMLElement>("pre.hk-code-highlight-code")!;
      expect(pre).toBeTruthy();
      expect(wrapper.querySelector(":scope > pre")).toBe(pre);
      // Keyboard-reachable scrolling, matching the table shell's viewport.
      expect(pre.tabIndex).toBe(0);
      // Exactly one horizontal rail, appended to the WRAPPER (the engine's
      // positioning context — rails must not scroll away with the code).
      expect(wrapper.querySelectorAll(".hk-scrollbar-track[data-axis='horizontal']").length).toBe(1);
      expect(wrapper.querySelectorAll(".hk-scrollbar-thumb").length).toBe(1);
    }
  });

  it("leaves pres outside the docs body alone", () => {
    document.body.innerHTML =
      '<div class="other-surface"><pre class="hk-code-highlight-code"><code>x</code></pre></div>';
    mountCodeScrollShells(document);
    expect(document.querySelector(".lagrange-docs-code-scroll")).toBeNull();
  });

  it("prunes the dead pane's registry entry and re-arms the fresh pane across a source-pane re-render", () => {
    const body = bodyWith(fencedCard());
    mountCodeScrollShells(document);
    expect(codeScrollHandleCount(), "one live handle after the first pass").toBe(1);

    const firstWrapper = body.querySelector<HTMLElement>(".lagrange-docs-code-scroll")!;
    const firstPre = firstWrapper.querySelector("pre")!;
    // The rail node itself, kept by reference: after the swap the wrapper is
    // DISCONNECTED (the diagram swap discards the previous generation), so
    // the document-level track count cannot see its removal any more — only
    // this reference can. That is exactly the gap the stale-rail mutations
    // slipped through before this pin existed.
    const firstTrack = firstWrapper.querySelector(".hk-scrollbar-track")!;

    // The diagram pane swap re-renders the pane from the server HTML: the
    // old wrapper leaves the DOM with the pane's nodes, a fresh unwrapped
    // pre arrives in a new pane host.
    const fresh = document.createElement("div");
    fresh.className = "lagrange-docs-diagram-pane";
    fresh.innerHTML = fencedCard();
    firstWrapper.replaceWith(fresh);
    expect(fresh.isConnected, "the fresh pane host is on the page").toBe(true);
    expect(firstPre.isConnected, "the old pane's nodes left the document").toBe(false);

    // The diagram ref callback drives the same entry point with the fresh
    // pane host as its root.
    mountCodeScrollShells(fresh);

    // The dead handle was DETACHED (its rail node removed from its wrapper
    // — visible only through the kept reference above) and its registry
    // entry SPLiced (the count pruned back down when the fresh handle
    // replaced it). Both halves must hold: skipping the detach loop, the
    // splice, or the detach call each turns exactly one of these red.
    expect(firstWrapper.querySelectorAll(".hk-scrollbar-track").length).toBe(0);
    expect(codeScrollHandleCount(), "dead entry pruned, fresh entry registered").toBe(1);

    // And the fresh pane is wrapped with exactly one rail of its own.
    const wrapper = document.querySelector<HTMLElement>(".lagrange-docs-code-scroll")!;
    expect(wrapper.querySelector("pre")).not.toBe(firstPre);
    expect(wrapper.getAttribute("data-overlay")).toBe("1");
    expect(wrapper.querySelectorAll(".hk-scrollbar-track[data-axis='horizontal']").length).toBe(1);
    expect(document.querySelectorAll(".hk-scrollbar-track").length).toBe(1);
  });

  it("keeps a live example source pane's rail across the view toggle (the toggle only flips inline visibility)", () => {
    // The live card's Source toggle (`applyLiveCardState`) never re-renders
    // nodes — it sets `style.display` — so the wrapper and rail the boot
    // pass mounted on the (hidden) source pane must still be there after the
    // pane is shown. Geometry cannot be laid out here; what this pins is the
    // DOM half of "no scrollbar at all": the rail node persists and stays
    // connected (its thumb re-derives via the engine's ResizeObserver when
    // the pane re-enters layout).
    const liveCard =
      '<div class="lg-live" data-live="demo" data-view="preview">'
      + '<div class="lg-live-source" data-pane="source" style="display:none">'
      + '<div class="lg-live-src" data-lang-group="tsx" style="display:none">'
      + '<div class="hk-code-highlight" data-framed="false"><div class="hk-code-highlight-content">'
      + '<pre class="hk-code-highlight-code"><code class="language-tsx">export default () => <p>hi</p>;</code></pre>'
      + "</div></div></div></div></div>";
    const body = bodyWith(liveCard);

    mountCodeScrollShells(document);
    const wrapper = body.querySelector<HTMLElement>(".lagrange-docs-code-scroll")!;
    expect(wrapper, "the hidden source pane's pre is wrapped at boot").toBeTruthy();
    expect(wrapper.querySelectorAll(".hk-scrollbar-track[data-axis='horizontal']").length).toBe(1);

    // The Source toggle, exactly as applyLiveCardState writes it.
    body.querySelector<HTMLElement>(".lg-live-source")!.style.display = "";
    body.querySelector<HTMLElement>(".lg-live-src")!.style.display = "";

    expect(wrapper.isConnected, "the wrapped pane survives the toggle").toBe(true);
    expect(wrapper.querySelector("pre.hk-code-highlight-code")).toBeTruthy();
    expect(wrapper.querySelectorAll(".hk-scrollbar-track[data-axis='horizontal']").length).toBe(1);
    expect(wrapper.getAttribute("data-overlay")).toBe("1");
  });

  it("re-arms a half-upgraded card: a wrapped pre with no registered handle gets its rail back, never two", () => {
    // The first pass can crash between the wrap and the attach (the upgrade
    // list isolates a throw, and a crash mid-attach can even leave an orphan
    // rail behind). The next pass must re-arm the rail on the SURVIVING box
    // — not nest a second wrapper, and not stack a second rail. The fixture
    // host has NO `data-overlay` (the earliest crash point: after the wrap,
    // before the flag), so the recovery must restore the flag and the
    // keyboard reachability too (MUT:code-scroll-half-upgrade-overlay —
    // deleting the post-attach setAttribute reds the flag assertions).
    const body = bodyWith(
      '<div class="lagrange-docs-code-scroll">'
      + '<div class="hk-scrollbar-track" data-axis="horizontal"><div class="hk-scrollbar-thumb"></div></div>'
      + "<pre class=\"hk-code-highlight-code\"><code class=\"language-toml\">rustls = 1</code></pre>"
      + "</div>",
    );

    mountCodeScrollShells(document);

    // Still exactly one wrapper (no nesting) and exactly one rail (the
    // orphan was swept before the re-arm).
    expect(body.querySelectorAll(".lagrange-docs-code-scroll").length).toBe(1);
    const wrapper = body.querySelector<HTMLElement>(".lagrange-docs-code-scroll")!;
    expect(wrapper.getAttribute("data-overlay"), "the recovery restores the first-mount overlay flag").toBe("1");
    expect(wrapper.querySelectorAll(".hk-scrollbar-track").length).toBe(1);
    expect(wrapper.querySelectorAll(".hk-scrollbar-thumb").length).toBe(1);
    expect(wrapper.querySelector("pre.hk-code-highlight-code")).toBeTruthy();
    expect(wrapper.querySelector<HTMLElement>("pre.hk-code-highlight-code")!.tabIndex).toBe(0);
  });

  // S3-1: a repeated attach crash on a recovered host leaves `[data-overlay]`
  // absent (native bar visible, not hidden without rails), registers no
  // handle, and the next successful pass still recovers the surviving host.
  it("leaves [data-overlay] off when a recovery attach fails again, and recovers on the next pass", () => {
    document.body.innerHTML = '<div class="lagrange-docs-body"></div>';
    const body = document.querySelector<HTMLElement>(".lagrange-docs-body")!;
    mountCodeScrollShells(document); // settle stale registry entries
    const before = codeScrollHandleCount();
    body.innerHTML =
      '<div class="lagrange-docs-code-scroll">'
      + '<div class="hk-scrollbar-track" data-axis="horizontal"><div class="hk-scrollbar-thumb"></div></div>'
      + "<pre class=\"hk-code-highlight-code\"><code>rustls = 1</code></pre>"
      + "</div>";
    const wrapper = body.querySelector<HTMLElement>(".lagrange-docs-code-scroll")!;
    try {
      attachControl.fail = true;
      expect(() => mountCodeScrollShells(document)).toThrow();
    } finally {
      attachControl.fail = false;
    }
    expect(wrapper.getAttribute("data-overlay"), "no flag while no overlay rails are attached").toBeNull();
    expect(codeScrollHandleCount(), "a failed recovery registers no handle").toBe(before);
    expect(wrapper.querySelectorAll(".hk-scrollbar-track").length, "orphan rails were cleared").toBe(0);

    mountCodeScrollShells(document);
    expect(wrapper.getAttribute("data-overlay")).toBe("1");
    expect(wrapper.querySelectorAll(".hk-scrollbar-track").length).toBe(1);
    expect(codeScrollHandleCount()).toBe(before + 1);
  });
});

describe("mountCodeScrollShells — real Vue ref timing", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
  });
  // The ref callback fires while the pane still sits inside the swap's
  // detached `.hk-dswap-item` (Vue mounts children before inserting the
  // item), so the production pass is called with a disconnected pane root.
  // MUT:code-scroll-ref-defer — dropping the detached-root deferral fails
  // the INITIAL-mount assertion ("the ref-time pass wraps the initial code
  // card"): the initial pane gets one ref call, while the toggle's fresh pane
  // gets a detached call followed by Vue's same-flush connected patch (which
  // wraps it even without the guard).
  it("wraps a code card mounted from a ref callback before its swap item is inserted", async () => {
    document.body.innerHTML =
      '<div class="lagrange-docs-body"><div id="swap-host"></div></div>';
    const host = document.getElementById("swap-host")!;
    const key = ref("one");
    let paneHtml = fencedCard().replace("<pre", '<pre data-generation="one"');
    const app = createApp({
      setup() {
        return () =>
          h(HkDirectionalSwap, { swapKey: key.value }, {
            default: () =>
              h("div", {
                class: "lagrange-docs-diagram-pane",
                innerHTML: paneHtml,
                ref: (el: unknown) => {
                  if (el) mountCodeScrollShells(el as HTMLElement);
                },
              }),
          });
      },
    });
    try {
      app.mount(host);
      await nextTick();
      await Promise.resolve();
      const first = host.querySelector<HTMLElement>('pre[data-generation="one"]');
      expect(first, "the initial code card mounted").not.toBeNull();
      const firstWrapper = first!.closest<HTMLElement>(".lagrange-docs-code-scroll");
      expect(firstWrapper, "the ref-time pass wraps the initial code card").not.toBeNull();
      expect(firstWrapper!.getAttribute("data-overlay")).toBe("1");
      expect(first!.tabIndex).toBe(0);
      expect(firstWrapper!.querySelectorAll(".hk-scrollbar-track[data-axis='horizontal']").length).toBe(1);

      paneHtml = fencedCard().replace("<pre", '<pre data-generation="two"');
      key.value = "two";
      await nextTick();
      await Promise.resolve();
      const fresh = host.querySelector<HTMLElement>('pre[data-generation="two"]');
      expect(fresh, "the fresh code card mounted").not.toBeNull();
      const freshWrapper = fresh!.closest<HTMLElement>(".lagrange-docs-code-scroll");
      expect(freshWrapper, "the ref-time pass wraps the fresh code card").not.toBeNull();
      expect(freshWrapper!.getAttribute("data-overlay")).toBe("1");
      expect(fresh!.tabIndex).toBe(0);
      expect(freshWrapper!.querySelectorAll(".hk-scrollbar-track[data-axis='horizontal']").length).toBe(1);
    } finally {
      app.unmount();
    }
  });
});

describe("mountCodeScrollShells — never-connected root", () => {
  // Same livelock pin as the preview pass: the deferred retry re-reads
  // `root.isConnected` and drops a root that never connects. Without that
  // re-check the retry re-enters the guard and queues microtasks forever;
  // the bounded manual drain turns that mutation into a deterministic red
  // assertion instead of a starved event loop (vitest's own timeout cannot
  // fire while the microtask queue never drains).
  // MUT:retry-isconnected-drop — deleting the re-check reds the bounded
  // drain below (rounds 5 instead of 1; mut-delta.md Delta 2, D2-1).
  // Observable pins: the bounded drain (one round, no re-queue), unchanged
  // handle count and an unwrapped root; "the guard skipped a scan" is not
  // separately observable (a detached code card fails the body-scope check
  // anyway), so the title claims only what is measured.
  it("drops a detached root that never connects after one retry (one round, no handle, not wrapped)", async () => {
    const detached = document.createElement("div");
    detached.innerHTML = fencedCard();
    const before = codeScrollHandleCount();
    const scheduled: Array<() => void> = [];
    const spy = vi.spyOn(globalThis, "queueMicrotask").mockImplementation((cb: VoidFunction) => {
      scheduled.push(cb);
    });
    try {
      mountCodeScrollShells(detached);
      expect(scheduled.length, "the disconnected root is deferred one microtask").toBe(1);
      let rounds = 0;
      while (scheduled.length > 0 && rounds < 5) {
        scheduled.shift()!();
        rounds += 1;
      }
      expect(rounds, "the retry runs once and is dropped — no recursive re-queue").toBe(1);
      expect(scheduled.length, "a root that never connects must not re-queue itself").toBe(0);
    } finally {
      spy.mockRestore();
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
    await Promise.resolve();
    expect(codeScrollHandleCount(), "no handle is created for a never-connected root").toBe(before);
    expect(detached.querySelector(".lagrange-docs-code-scroll"), "the detached code card is not wrapped").toBeNull();
  });
});

describe("mountCodeScrollShells — deferred retry error isolation", () => {
  // The ref callback's own error boundary ended when the callback returned;
  // the deferred retry runs in a microtask. An attach throw there must be
  // isolated (logged, not an uncaught top-level error), must not re-queue
  // the pass, and must leave the registry unchanged (no partial handle).
  // MUT:deferred-retry-error-isolation — deleting the try/catch lets the
  // attach error escape the microtask and turns .not.toThrow() red.
  it("isolates an attach failure in the deferred retry (no throw, no re-queue, registry unchanged)", () => {
    document.body.innerHTML = '<div class="lagrange-docs-body"></div>';
    const body = document.querySelector<HTMLElement>(".lagrange-docs-body")!;
    // Settle any stale registry entries from earlier cases (their DOM was
    // cleared by the previous beforeEach) so `before` is the real baseline.
    mountCodeScrollShells(document);
    const before = codeScrollHandleCount();
    const pane = document.createElement("div");
    pane.className = "lagrange-docs-diagram-pane";
    pane.innerHTML = fencedCard();
    const scheduled: Array<() => void> = [];
    const queueSpy = vi.spyOn(globalThis, "queueMicrotask").mockImplementation((cb: VoidFunction) => {
      scheduled.push(cb);
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      mountCodeScrollShells(pane);
      expect(scheduled.length, "the detached root is deferred one microtask").toBe(1);
      body.appendChild(pane); // the render flush inserts the pane
      attachControl.fail = true;
      expect(() => scheduled.shift()!(), "the deferred retry does not throw").not.toThrow();
      expect(scheduled.length, "the failed retry does not queue another pass").toBe(0);
      expect(codeScrollHandleCount(), "a failed attach registers no handle").toBe(before);
      expect(errorSpy, "the failure is logged, not silently swallowed").toHaveBeenCalled();
    } finally {
      attachControl.fail = false;
      errorSpy.mockRestore();
      queueSpy.mockRestore();
    }
    // The half-upgraded host stays recoverable: the next connected pass
    // re-arms the surviving host (one host, one handle).
    mountCodeScrollShells(document);
    expect(body.querySelectorAll(".lagrange-docs-code-scroll").length).toBe(1);
    expect(body.querySelector(".lagrange-docs-code-scroll")!.getAttribute("data-overlay")).toBe("1");
    expect(codeScrollHandleCount()).toBe(before + 1);
  });
});

describe("upgrade-list order (source shape)", () => {
  // The pass runs against the docs body AFTER the diagram cards hydrate: a
  // pass placed before `mountMermaidBoxes` would wrap markup the swap
  // throws away, and the freshly hydrated source pane would go unrailed.
  // The array's shape is only visible in the module source, so this is a
  // source-shape pin (the sheetShape.guard precedent).
  //
  // MUT: moving `mountCodeScrollShells` above `mountMermaidBoxes` in the
  // upgrade list turns this red. (Its relative order to the table-shell
  // pass is free — neither re-parents the other's markup.)
  const source = readFileSync(
    // This file runs in the happy-dom environment, where `import.meta.url`
    // is not a file URL — the suite's own cwd (packages/webui, the `test`
    // script's root) is the stable anchor here.
    resolve(process.cwd(), "src/docsShell/docsMain.ts"),
    "utf8",
  );

  it("mounts the code scroll shells after the diagram hydration entry", () => {
    const listStart = source.indexOf("for (const upgrade of [");
    expect(listStart, "the upgrade list exists").toBeGreaterThan(-1);
    const list = source.slice(listStart, source.indexOf("]) {", listStart));
    const mermaid = list.indexOf("mountMermaidBoxes");
    const shells = list.indexOf("mountCodeScrollShells");
    expect(mermaid, "diagram hydration is in the list").toBeGreaterThan(-1);
    expect(shells, "the code scroll shells are in the list").toBeGreaterThan(-1);
    expect(shells).toBeGreaterThan(mermaid);
  });
});

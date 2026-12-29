// @vitest-environment happy-dom — the upgrade walks the DOM and reads layout
//
// Diagram preview scroll shells: the preview (.lg-diagram-preview) keeps its
// own overflow mechanics, the upgrade wraps it in a dedicated rail host and
// attaches hikari's ONE overlay scrollbar on BOTH axes — only the horizontal
// axis is reachable today (no height cap: the preview grows with its content
// and the engine keeps the vertical rail hidden); a wide mermaid board scrolls
// sideways. The base rule keeps the pre-boot native scroller; [data-overlay]
// is what hides the native bars.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createApp, h, nextTick, ref } from "vue";
import { HkDirectionalSwap } from "@celestia-island/hikari";

import { diagramPreviewScrollHandleCount, mountDiagramPreviewScrollShells } from "../scrollShells";

// The deferred-retry error-isolation probe needs an attach failure without
// touching the engine itself: delegate to the real attach unless the test
// switches this flag on (only the error-isolation probe does; every other
// test in the file keeps the real engine behaviour).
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

/** The renderer's card shape (render.rs): the preview pane holding the canvas,
 *  and the hidden source pane beside it. */
function diagramCard(): string {
  return '<div class="lg-diagram" data-diagram-kind="mermaid">'
    + '<div class="lg-diagram-preview" data-pane="preview">'
    + '<div class="lg-diagram-canvas"></div></div>'
    + '<div class="lg-diagram-source" data-pane="source" style="display:none"></div>'
    + "</div>";
}

/** The rail set a both-axes attach mounts: the vertical track carries no
 *  data-axis, the horizontal one names its axis (the engine's vocabulary). */
function railState(host: HTMLElement): { tracks: number; horizontal: number; vertical: number; thumbs: number } {
  return {
    tracks: host.querySelectorAll(".hk-scrollbar-track").length,
    horizontal: host.querySelectorAll(".hk-scrollbar-track[data-axis='horizontal']").length,
    vertical: host.querySelectorAll(".hk-scrollbar-track:not([data-axis])").length,
    thumbs: host.querySelectorAll(".hk-scrollbar-thumb").length,
  };
}

/** The pins below read `sheet` — the docsContent.scss source after stripComments (the diagramCardLayout.test.ts strip), i.e. comment-free CSS. */
function stripComments(css: string): string {
  return css
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/[^\n]*/g, "$1");
}

/** The declaration body of the first rule whose selector is EXACTLY
 *  `selector` — depth tracked by brace count. */
function ruleBody(css: string, selector: string): string | null {
  let idx = css.indexOf(selector);
  while (idx >= 0) {
    const before = idx === 0 ? "" : css[idx - 1];
    let open = idx + selector.length;
    while (open < css.length && /\s/.test(css[open]!)) open += 1;
    if ((before === "" || /[\s{};,>]/.test(before)) && css[open] === "{") {
      let depth = 0;
      for (let i = open; i < css.length; i += 1) {
        if (css[i] === "{") depth += 1;
        else if (css[i] === "}") {
          depth -= 1;
          if (depth === 0) return css.slice(open + 1, i);
        }
      }
      return null;
    }
    idx = css.indexOf(selector, idx + 1);
  }
  return null;
}

describe("mountDiagramPreviewScrollShells", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
  });

  // MUT:diagram-preview-shell — skipping the wrap, the flag, the tabIndex or
  // either axis of the attach turns one of these assertions red.
  it("wraps every body preview in a rail host and attaches rails on BOTH axes (idempotent)", () => {
    const body = bodyWith(diagramCard() + diagramCard());

    mountDiagramPreviewScrollShells(document);
    mountDiagramPreviewScrollShells(document);
    mountDiagramPreviewScrollShells(document);

    const wrappers = body.querySelectorAll<HTMLElement>(".lagrange-docs-diagram-scroll");
    expect(wrappers.length).toBe(2);
    for (const wrapper of wrappers) {
      expect(wrapper.getAttribute("data-overlay")).toBe("1");
      const preview = wrapper.querySelector<HTMLElement>(".lg-diagram-preview")!;
      expect(preview).toBeTruthy();
      // The host wraps the viewport ITSELF (useOverlayScrollbar's exact-wrap
      // contract — the card also holds the header and the source pane, whose
      // boxes would skew the rails' insets).
      expect(wrapper.querySelector(":scope > .lg-diagram-preview")).toBe(preview);
      // Keyboard-reachable scrolling, matching the code/table viewports.
      expect(preview.tabIndex).toBe(0);
      expect(railState(wrapper)).toEqual({ tracks: 2, horizontal: 1, vertical: 1, thumbs: 2 });
    }
  });

  // MUT:diagram-preview-body-scope — dropping the body-scope check wraps a
  // preview that belongs to no docs body.
  it("leaves previews outside the docs body alone", () => {
    document.body.innerHTML =
      '<div class="other-surface"><div class="lg-diagram-preview"><div class="lg-diagram-canvas"></div></div></div>';
    mountDiagramPreviewScrollShells(document);
    expect(document.querySelector(".lagrange-docs-diagram-scroll")).toBeNull();
  });

  // MUT:diagram-preview-reconcile — skipping the detach loop, the splice, or
  // the detach call each turns exactly one of these red.
  it("prunes the dead pane's registry entry and re-arms the fresh pane across a pane re-render", () => {
    const body = bodyWith(diagramCard());
    mountDiagramPreviewScrollShells(document);
    expect(diagramPreviewScrollHandleCount(), "one live handle after the first pass").toBe(1);

    const firstWrapper = body.querySelector<HTMLElement>(".lagrange-docs-diagram-scroll")!;
    // The rail node itself, kept by reference: after the swap the wrapper is
    // DISCONNECTED, so a document-level track count cannot see its removal —
    // only this reference can (the codeScrollShell pin).
    const firstTrack = firstWrapper.querySelector(".hk-scrollbar-track")!;
    expect(firstTrack).toBeTruthy();

    // The pane swap re-renders the pane from the server HTML: the old wrapper
    // leaves the DOM with the pane's nodes, a fresh unwrapped preview arrives
    // in a new pane host (docsMain's preview markup keeps the wrapper).
    const fresh = document.createElement("div");
    fresh.className = "lagrange-docs-diagram-pane";
    fresh.setAttribute("data-pane", "preview");
    fresh.innerHTML =
      '<div class="lg-diagram-preview" data-pane="preview"><div class="lg-diagram-canvas"></div></div>';
    firstWrapper.replaceWith(fresh);
    expect(fresh.isConnected, "the fresh pane host is on the page").toBe(true);
    expect(firstWrapper.isConnected, "the old generation left the page").toBe(false);

    // The preview pane's ref callback drives the same entry point with the
    // fresh pane host as its root.
    mountDiagramPreviewScrollShells(fresh);

    expect(firstWrapper.querySelectorAll(".hk-scrollbar-track").length).toBe(0);
    expect(diagramPreviewScrollHandleCount(), "dead entry pruned, fresh entry registered").toBe(1);

    const wrapper = document.querySelector<HTMLElement>(".lagrange-docs-diagram-scroll")!;
    expect(wrapper).not.toBe(firstWrapper);
    expect(wrapper.getAttribute("data-overlay")).toBe("1");
    expect(wrapper.querySelector<HTMLElement>(".lg-diagram-preview")!.tabIndex).toBe(0);
    expect(railState(wrapper)).toEqual({ tracks: 2, horizontal: 1, vertical: 1, thumbs: 2 });
    expect(document.querySelectorAll(".hk-scrollbar-track").length).toBe(2);
  });

  // MUT:diagram-preview-half-upgrade — nesting a second host instead of
  // re-arming the surviving one reads two wrappers (or stacked rails).
  // The fixture host has NO `data-overlay` — the earliest crash point (after
  // the wrap, before the flag): the recovery must restore the flag AND the
  // rails (MUT:shell-half-upgrade-overlay — deleting the post-attach
  // setAttribute reds the flag assertions).
  it("re-arms a half-upgraded preview: a wrapped preview with no registered handle gets its flag and rails back, never two hosts", () => {
    const body = bodyWith(
      '<div class="lg-diagram"><div class="lagrange-docs-diagram-scroll">'
      + '<div class="hk-scrollbar-track" data-axis="horizontal"><div class="hk-scrollbar-thumb"></div></div>'
      + '<div class="lg-diagram-preview"><div class="lg-diagram-canvas"></div></div>'
      + "</div></div>",
    );

    mountDiagramPreviewScrollShells(document);

    expect(body.querySelectorAll(".lagrange-docs-diagram-scroll").length).toBe(1);
    const wrapper = body.querySelector<HTMLElement>(".lagrange-docs-diagram-scroll")!;
    expect(wrapper.getAttribute("data-overlay"), "the recovery restores the first-mount overlay flag").toBe("1");
    expect(railState(wrapper)).toEqual({ tracks: 2, horizontal: 1, vertical: 1, thumbs: 2 });
    expect(wrapper.querySelector<HTMLElement>(".lg-diagram-preview")!.tabIndex).toBe(0);
  });

  // S3-1: a repeated attach crash on a recovered host must leave
  // `[data-overlay]` ABSENT — the native bar stays visible instead of being
  // hidden with no overlay rails — register no handle, and a later
  // successful pass still recovers the surviving host.
  it("leaves [data-overlay] off when a recovery attach fails again, and recovers on the next pass", () => {
    document.body.innerHTML = '<div class="lagrange-docs-body"></div>';
    const body = document.querySelector<HTMLElement>(".lagrange-docs-body")!;
    mountDiagramPreviewScrollShells(document); // settle stale registry entries
    const before = diagramPreviewScrollHandleCount();
    body.innerHTML =
      '<div class="lg-diagram"><div class="lagrange-docs-diagram-scroll">'
      + '<div class="hk-scrollbar-track" data-axis="horizontal"><div class="hk-scrollbar-thumb"></div></div>'
      + '<div class="lg-diagram-preview"><div class="lg-diagram-canvas"></div></div>'
      + "</div></div>";
    const wrapper = body.querySelector<HTMLElement>(".lagrange-docs-diagram-scroll")!;
    try {
      attachControl.fail = true;
      expect(() => mountDiagramPreviewScrollShells(document)).toThrow();
    } finally {
      attachControl.fail = false;
    }
    expect(wrapper.getAttribute("data-overlay"), "no flag while no overlay rails are attached").toBeNull();
    expect(diagramPreviewScrollHandleCount(), "a failed recovery registers no handle").toBe(before);
    expect(wrapper.querySelectorAll(".hk-scrollbar-track").length, "orphan rails were cleared").toBe(0);

    mountDiagramPreviewScrollShells(document);
    expect(wrapper.getAttribute("data-overlay")).toBe("1");
    expect(wrapper.querySelectorAll(".hk-scrollbar-track").length).toBe(2);
    expect(diagramPreviewScrollHandleCount()).toBe(before + 1);
  });
});

describe("mountDiagramPreviewScrollShells — real Vue ref timing", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
  });

  // The ref callback fires at the end of the pane's patch, while the pane
  // still sits inside the swap's detached `.hk-dswap-item` (Vue mounts the
  // item's children before inserting the item). This harness renders the
  // same HkDirectionalSwap shape and lets the callback drive the production
  // pass directly, with no docsMain boot pass involved — only the pass's own
  // handling of the ref-time root can make it pass.
  // MUT:diagram-preview-ref-defer — dropping the detached-root deferral
  // fails the INITIAL-mount assertion ("the ref-time pass wraps the initial
  // preview"): the initial pane gets one ref call, while the toggle's fresh
  // pane gets a detached call followed by Vue's same-flush connected patch
  // (which wraps it even without the guard).
  it("wraps a preview mounted from a ref callback before its swap item is inserted", async () => {
    document.body.innerHTML =
      '<div class="lagrange-docs-body"><div id="swap-host"></div></div>';
    const host = document.getElementById("swap-host")!;
    const key = ref("one");
    let paneHtml =
      '<div class="lg-diagram-preview" data-generation="one"><div class="lg-diagram-canvas"></div></div>';
    const app = createApp({
      setup() {
        return () =>
          h(HkDirectionalSwap, { swapKey: key.value }, {
            default: () =>
              h("div", {
                class: "lagrange-docs-diagram-pane",
                innerHTML: paneHtml,
                ref: (el: unknown) => {
                  if (el) mountDiagramPreviewScrollShells(el as HTMLElement);
                },
              }),
          });
      },
    });
    try {
      app.mount(host);
      await nextTick();
      await Promise.resolve();
      const first = host.querySelector<HTMLElement>('.lg-diagram-preview[data-generation="one"]');
      expect(first, "the initial preview mounted").not.toBeNull();
      expect(
        first!.closest(".lagrange-docs-diagram-scroll"),
        "the ref-time pass wraps the initial preview",
      ).not.toBeNull();

      paneHtml =
        '<div class="lg-diagram-preview" data-generation="two"><div class="lg-diagram-canvas"></div></div>';
      key.value = "two";
      await nextTick();
      await Promise.resolve();
      const fresh = host.querySelector<HTMLElement>('.lg-diagram-preview[data-generation="two"]');
      expect(fresh, "the fresh preview mounted").not.toBeNull();
      const wrapper = fresh!.closest<HTMLElement>(".lagrange-docs-diagram-scroll");
      expect(wrapper, "the ref-time pass wraps the fresh preview").not.toBeNull();
      expect(wrapper!.getAttribute("data-overlay")).toBe("1");
      expect(fresh!.tabIndex).toBe(0);
      expect(wrapper!.querySelectorAll(".hk-scrollbar-track").length).toBe(2);
    } finally {
      app.unmount();
    }
  });
});

describe("mountDiagramPreviewScrollShells — never-connected root", () => {
  // The deferred retry re-checks `root.isConnected`: a root that never
  // connects is DROPPED after that single retry. Removing the re-check makes
  // the retry re-enter the guard and queue another microtask forever — a
  // livelock that starves the event loop (vitest cannot even time out). This
  // probe bounds the drain itself, so the deleting-the-recheck mutation fails
  // deterministically (rounds > 1) instead of hanging the runner.
  // MUT:retry-isconnected-drop — deleting the re-check exceeds the one-round
  // bound below (mut-delta.md Delta 2, D2-1).
  // The observable pins are the bounded drain (one round, no re-queue), the
  // unchanged handle count and the unwrapped root; "the guard skipped a scan"
  // is not separately observable here (a detached preview would fail the
  // body-scope check anyway), so it is not claimed.
  it("drops a detached root that never connects after one retry (one round, no handle, not wrapped)", async () => {
    const detached = document.createElement("div");
    detached.innerHTML =
      '<div class="lg-diagram-preview"><div class="lg-diagram-canvas"></div></div>';
    const before = diagramPreviewScrollHandleCount();
    const scheduled: Array<() => void> = [];
    const spy = vi.spyOn(globalThis, "queueMicrotask").mockImplementation((cb: VoidFunction) => {
      scheduled.push(cb);
    });
    try {
      mountDiagramPreviewScrollShells(detached);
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
    // Control returns to the event loop (a timer resolves) and nothing was
    // scanned or registered for the detached root.
    await new Promise((resolve) => setTimeout(resolve, 0));
    await Promise.resolve();
    expect(diagramPreviewScrollHandleCount(), "no handle is created for a never-connected root").toBe(before);
    expect(detached.querySelector(".lagrange-docs-diagram-scroll"), "the detached preview is not wrapped").toBeNull();
  });
});

describe("mountDiagramPreviewScrollShells — deferred retry error isolation", () => {
  // The ref callback's own error boundary ended when the callback returned;
  // the deferred retry runs in a microtask. An attach throw there must be
  // isolated (logged, not an uncaught top-level error), must not re-queue
  // the pass, and must leave the registry exactly as it was (a failed attach
  // registers no partial handle).
  // MUT:deferred-retry-error-isolation — deleting the try/catch lets the
  // attach error escape the microtask and turns .not.toThrow() red.
  it("isolates an attach failure in the deferred retry (no throw, no re-queue, registry unchanged)", () => {
    document.body.innerHTML = '<div class="lagrange-docs-body"></div>';
    const body = document.querySelector<HTMLElement>(".lagrange-docs-body")!;
    // Settle any stale registry entries from earlier cases (their DOM was
    // cleared by the previous beforeEach) so `before` is the real baseline.
    mountDiagramPreviewScrollShells(document);
    const before = diagramPreviewScrollHandleCount();
    const pane = document.createElement("div");
    pane.className = "lagrange-docs-diagram-pane";
    pane.setAttribute("data-pane", "preview");
    pane.innerHTML = '<div class="lg-diagram-preview"><div class="lg-diagram-canvas"></div></div>';
    const scheduled: Array<() => void> = [];
    const queueSpy = vi.spyOn(globalThis, "queueMicrotask").mockImplementation((cb: VoidFunction) => {
      scheduled.push(cb);
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      mountDiagramPreviewScrollShells(pane);
      expect(scheduled.length, "the detached root is deferred one microtask").toBe(1);
      body.appendChild(pane); // the render flush inserts the pane
      attachControl.fail = true;
      expect(() => scheduled.shift()!(), "the deferred retry does not throw").not.toThrow();
      expect(scheduled.length, "the failed retry does not queue another pass").toBe(0);
      expect(diagramPreviewScrollHandleCount(), "a failed attach registers no handle").toBe(before);
      expect(errorSpy, "the failure is logged, not silently swallowed").toHaveBeenCalled();
    } finally {
      attachControl.fail = false;
      errorSpy.mockRestore();
      queueSpy.mockRestore();
    }
    // The half-upgraded host stays recoverable: the next connected pass
    // re-arms the surviving host (one host, one handle).
    mountDiagramPreviewScrollShells(document);
    expect(body.querySelectorAll(".lagrange-docs-diagram-scroll").length).toBe(1);
    expect(body.querySelector(".lagrange-docs-diagram-scroll")!.getAttribute("data-overlay")).toBe("1");
    expect(diagramPreviewScrollHandleCount()).toBe(before + 1);
  });
});

describe("diagram preview shell styles (source pin)", () => {
  // MUT:diagram-preview-css-hide — dropping the [data-overlay] hide re-exposes
  // the native bars; dropping the base overflow rules out the no-JS scroller.
  const sheet = stripComments(readFileSync(resolve(process.cwd(), "src/docsShell/docsContent.scss"), "utf8"));

  it("keeps the pre-boot native scroller and hides it only under [data-overlay]", () => {
    const base = ruleBody(sheet, ".lg-diagram-preview");
    expect(base, "the preview's own rule must exist").not.toBeNull();
    expect(base!).toMatch(/overflow:\s*auto/);

    const shell = ruleBody(sheet, ".lagrange-docs-diagram-scroll");
    expect(shell, "the shell host rule must exist").not.toBeNull();
    expect(shell!).toMatch(/&\[data-overlay="1"\] > \.lg-diagram-preview/);
    expect(shell!).toMatch(/scrollbar-width:\s*none/);
    expect(shell!).toMatch(/&::-webkit-scrollbar\s*\{\s*display:\s*none/);
    expect(shell!).toMatch(/&:focus-visible/);
  });
});

describe("diagram preview shell wiring (source shape)", () => {
  // The array's shape is only visible in the module source (the
  // codeScrollShell upgrade-list pin).
  const main = readFileSync(resolve(process.cwd(), "src/docsShell/docsMain.ts"), "utf8");

  // MUT: moving mountDiagramPreviewScrollShells above mountMermaidBoxes wraps
  // markup the swap throws away and turns this red.
  it("mounts the preview shells after the diagram hydration entry", () => {
    const listStart = main.indexOf("for (const upgrade of [");
    expect(listStart, "the upgrade list exists").toBeGreaterThan(-1);
    const list = main.slice(listStart, main.indexOf("]) {", listStart));
    const mermaid = list.indexOf("mountMermaidBoxes");
    const shells = list.indexOf("mountDiagramPreviewScrollShells");
    expect(mermaid, "diagram hydration is in the list").toBeGreaterThan(-1);
    expect(shells, "the preview scroll shells are in the list").toBeGreaterThan(-1);
    expect(shells).toBeGreaterThan(mermaid);
  });

  // MUT:diagram-preview-render-hook — dropping the reconcile call (or the
  // outerHTML travel that keeps the scroller in the hydrated pane) leaves a
  // toggle's fresh preview unwrapped.
  it("reconciles the preview shell from the pane's per-render ref callback", () => {
    expect(main).toContain("mountDiagramPreviewScrollShells(hostEl)");
    expect(main).toContain("const previewHtml = preview.outerHTML;");
  });
});

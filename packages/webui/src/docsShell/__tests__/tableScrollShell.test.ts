// @vitest-environment happy-dom — the upgrade walks the DOM and reads layout
import { beforeEach, describe, expect, it } from "vitest";

import { mountTableScrollShells } from "../docsMain";

/** Give the scrolling viewport a fake overflow geometry: happy-dom does not
 *  lay out, so the three measured numbers are stubbed directly.
 *  MUT:viewport-geometry-source — flipping the shell's geometry reads back to
 *  the host (MUT-A in the R3 round) reds the edge tri-state test below. */
function stubGeometry(viewport: HTMLElement, g: { scrollLeft: number; clientWidth: number; scrollWidth: number }): void {
  Object.defineProperty(viewport, "scrollLeft", { configurable: true, writable: true, value: g.scrollLeft });
  Object.defineProperty(viewport, "clientWidth", { configurable: true, writable: true, value: g.clientWidth });
  Object.defineProperty(viewport, "scrollWidth", { configurable: true, writable: true, value: g.scrollWidth });
}

function bandEdges(host: HTMLElement): string[] {
  return [...host.querySelectorAll<HTMLElement>(".hk-edge-glow-band")].map(
    (b) => b.dataset.edge ?? "",
  );
}

function hostOf(): HTMLElement {
  return document.querySelector<HTMLElement>(".lagrange-docs-table-scroll")!;
}

function viewportOf(host: HTMLElement): HTMLElement {
  return host.querySelector<HTMLElement>(".lagrange-docs-table-viewport")!;
}

describe("mountTableScrollShells", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
  });

  it("wraps the table in an inner viewport and mounts ONE painter + the themed overlay rail (idempotent)", () => {
    document.body.innerHTML =
      '<div class="lagrange-docs-table-scroll"><table><tbody><tr><td>x</td></tr></tbody></table></div>';
    const host = hostOf();

    mountTableScrollShells(document);
    mountTableScrollShells(document);
    mountTableScrollShells(document);

    const viewport = viewportOf(host);
    // Scroll duty moved: the table now lives inside the viewport, the host
    // carries the overlay flag, and the viewport is keyboard-reachable.
    expect(viewport).toBeTruthy();
    expect(viewport.querySelector("table")).toBeTruthy();
    expect(host.querySelector(":scope > table")).toBeNull();
    expect(host.getAttribute("data-overlay")).toBe("1");
    expect(viewport.tabIndex).toBe(0);

    // Exactly one painter and one horizontal overlay rail, appended to the
    // HOST (the engine's positioning context — rails must not scroll away).
    expect(host.querySelectorAll(".hk-edge-glow").length).toBe(1);
    expect(host.querySelectorAll(".hk-scrollbar-track[data-axis='horizontal']").length).toBe(1);
    expect(host.querySelectorAll(".hk-scrollbar-thumb").length).toBe(1);
  });

  it("lights only the edges that hide content (both mid-scroll, none when parked)", async () => {
    document.body.innerHTML =
      '<div class="lagrange-docs-table-scroll"><table><tbody><tr><td>x</td></tr></tbody></table></div>';
    mountTableScrollShells(document);
    const viewport = viewportOf(hostOf());
    const host = hostOf();

    // Parked at the START of a wide table: only the RIGHT edge hides content.
    // The sense now reads the viewport (the scroller), not the host.
    stubGeometry(viewport, { scrollLeft: 0, clientWidth: 300, scrollWidth: 900 });
    viewport.dispatchEvent(new Event("scroll"));
    await new Promise((r) => requestAnimationFrame(() => r(null)));
    expect(bandEdges(host)).toEqual(["right"]);

    // MID-scroll: content hides on BOTH sides, so both bands must exist.
    // The sense runs on the next animation frame after a scroll event, so
    // the assertion waits one frame — driving the real path instead of
    // re-calling the (guarded) entry point.
    stubGeometry(viewport, { scrollLeft: 300, clientWidth: 300, scrollWidth: 900 });
    viewport.dispatchEvent(new Event("scroll"));
    await new Promise((r) => requestAnimationFrame(() => r(null)));
    expect(bandEdges(host)).toEqual(["left", "right"]);

    // Parked at the END: nothing hides to the right any more.
    stubGeometry(viewport, { scrollLeft: 600, clientWidth: 300, scrollWidth: 900 });
    viewport.dispatchEvent(new Event("scroll"));
    await new Promise((r) => requestAnimationFrame(() => r(null)));
    expect(bandEdges(host)).toEqual(["left"]);
  });

  it("yields NO bands for a table that fits (no lamp on a table that does not scroll)", async () => {
    document.body.innerHTML =
      '<div class="lagrange-docs-table-scroll"><table><tbody><tr><td>x</td></tr></tbody></table></div>';
    mountTableScrollShells(document);
    const host = hostOf();
    stubGeometry(viewportOf(host), { scrollLeft: 0, clientWidth: 600, scrollWidth: 600 });
    viewportOf(host).dispatchEvent(new Event("scroll"));
    // The sense is rAF-scheduled; the assertions ride the frame callback but
    // MUST reject on failure (a bare expect in rAF hangs the suite to the
    // timeout instead of reporting the AssertionError).
    await new Promise<void>((resolve, reject) => {
      requestAnimationFrame(() => {
        try {
          expect(bandEdges(host)).toEqual([]);
          // The painter root still mounts (its contract: an empty set keeps
          // the same subtree instead of mounting/unmounting).
          expect(host.querySelectorAll(".hk-edge-glow").length).toBe(1);
          resolve();
        } catch (err) {
          reject(err);
        }
      });
    });
  });
});

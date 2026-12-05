// @vitest-environment happy-dom — the upgrade walks the DOM and reads layout
// Code-card scroll shells: the pre keeps its own overflow-x mechanics, the
// boot upgrade wraps it in a dedicated rail host and attaches hikari's ONE
// overlay scrollbar (the family face HkMarkdownRenderer's `.hk-md-code`
// already wears). The native bar — the 2026-12-05 user report — must never
// come back once the rail is live.
import { beforeEach, describe, expect, it } from "vitest";

import { mountCodeScrollShells } from "../docsMain";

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

  it("reconciles across a source-pane re-render: the dead pane's handle is detached, the fresh pre is re-armed", () => {
    const body = bodyWith(fencedCard());
    mountCodeScrollShells(document);

    const firstWrapper = body.querySelector<HTMLElement>(".lagrange-docs-code-scroll")!;
    const firstPre = firstWrapper.querySelector("pre")!;

    // The diagram pane swap re-renders the pane from the server HTML: the
    // old wrapper leaves the DOM with the pane's nodes, a fresh unwrapped
    // pre arrives in a new pane host.
    const fresh = document.createElement("div");
    fresh.className = "lagrange-docs-diagram-pane";
    fresh.innerHTML = fencedCard();
    firstWrapper.replaceWith(fresh);

    // The diagram ref callback drives the same entry point with the fresh
    // pane host as its root.
    mountCodeScrollShells(fresh);

    // Old handle detached (its rails went with it), fresh pre wrapped again:
    // exactly one wrapper + one rail in the whole document afterwards.
    expect(document.querySelectorAll(".hk-scrollbar-track").length).toBe(1);
    const wrapper = document.querySelector<HTMLElement>(".lagrange-docs-code-scroll")!;
    expect(wrapper.querySelector("pre")).not.toBe(firstPre);
    expect(wrapper.getAttribute("data-overlay")).toBe("1");
    expect(wrapper.querySelectorAll(".hk-scrollbar-track[data-axis='horizontal']").length).toBe(1);
  });
});

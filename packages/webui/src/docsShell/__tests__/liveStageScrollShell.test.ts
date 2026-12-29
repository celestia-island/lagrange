// @vitest-environment happy-dom — the upgrade walks the DOM and reads layout
//
// Live stage scroll shells: the stage (.lg-live-stage) keeps its own
// overflow mechanics (the 70vh box, both axes); the boot pass wraps it in a
// rail host and attaches hikari's ONE overlay scrollbar. The stage node is
// server markup that nothing re-creates, so one wrap survives every card
// switch and every demo mount.
import { beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { liveStageScrollHandleCount, mountLiveStageScrollShells } from "../scrollShells";

function bodyWith(html: string): HTMLElement {
  document.body.innerHTML = `<div class="lagrange-docs-body">${html}</div>`;
  return document.querySelector<HTMLElement>(".lagrange-docs-body")!;
}

/** The renderer's card shape (render.rs): the preview pane holding the two
 *  language stages (one hidden) and the source pane beside it. */
function liveCard(): string {
  return '<div class="lg-live" data-live="demo" data-view="preview">'
    + '<div class="lg-live-preview" data-pane="preview">'
    + '<div class="lg-live-stage" data-lang-group="tsx"><div class="lg-live-demo" data-demo="k"></div></div>'
    + '<div class="lg-live-stage" data-lang-group="rust" style="display:none"></div>'
    + "</div>"
    + '<div class="lg-live-source" data-pane="source" style="display:none"></div>'
    + "</div>";
}

function railState(host: HTMLElement): { tracks: number; horizontal: number; vertical: number; thumbs: number } {
  return {
    tracks: host.querySelectorAll(".hk-scrollbar-track").length,
    horizontal: host.querySelectorAll(".hk-scrollbar-track[data-axis='horizontal']").length,
    vertical: host.querySelectorAll(".hk-scrollbar-track:not([data-axis])").length,
    thumbs: host.querySelectorAll(".hk-scrollbar-thumb").length,
  };
}

function stripComments(css: string): string {
  return css
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/[^\n]*/g, "$1");
}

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

describe("mountLiveStageScrollShells", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
  });

  // MUT:live-stage-shell — skipping the wrap, the flag, the tabIndex or either
  // axis of the attach turns one of these assertions red.
  it("wraps every body live stage in a rail host and attaches rails on BOTH axes (idempotent)", () => {
    const body = bodyWith(liveCard());

    mountLiveStageScrollShells(document);
    mountLiveStageScrollShells(document);
    mountLiveStageScrollShells(document);

    // ONE host PER STAGE (a two-language card has two stages; the pane itself
    // cannot be the host — it also holds the hidden sibling stage).
    const wrappers = body.querySelectorAll<HTMLElement>(".lagrange-docs-live-scroll");
    expect(wrappers.length).toBe(2);
    for (const wrapper of wrappers) {
      expect(wrapper.getAttribute("data-overlay")).toBe("1");
      const stage = wrapper.querySelector<HTMLElement>(".lg-live-stage")!;
      expect(stage).toBeTruthy();
      expect(wrapper.querySelector(":scope > .lg-live-stage")).toBe(stage);
      // The stage is still its preview pane's child (the wrapper replaced the
      // stage in place, it did not move the stage out of the pane).
      expect(wrapper.parentElement?.classList.contains("lg-live-preview")).toBe(true);
      expect(stage.tabIndex).toBe(0);
      expect(railState(wrapper)).toEqual({ tracks: 2, horizontal: 1, vertical: 1, thumbs: 2 });
    }
    expect(liveStageScrollHandleCount(), "one live handle per wrapped stage").toBe(2);
  });

  // MUT:live-stage-body-scope — dropping the body-scope check wraps a stage
  // that belongs to no docs body.
  it("leaves stages outside the docs body alone", () => {
    document.body.innerHTML =
      '<div class="other-surface"><div class="lg-live-stage"><div class="lg-live-demo"></div></div></div>';
    mountLiveStageScrollShells(document);
    expect(document.querySelector(".lagrange-docs-live-scroll")).toBeNull();
  });

  // MUT:live-stage-persist — the card's switches only move inline display
  // (applyLiveCardState) and the demo app mounts INTO the stage
  // (app.mount(stage) clears its children), so neither may orphan the wrapper
  // or its rails.
  it("keeps the wrapper and rails across a view/language switch and a demo mount into the stage", () => {
    const body = bodyWith(liveCard());
    mountLiveStageScrollShells(document);
    const wrapper = body.querySelector<HTMLElement>(".lagrange-docs-live-scroll")!;
    const stage = wrapper.querySelector<HTMLElement>(".lg-live-stage")!;

    // The Source toggle, exactly as applyLiveCardState writes it.
    body.querySelector<HTMLElement>(".lg-live-preview")!.style.display = "none";
    body.querySelector<HTMLElement>(".lg-live-source")!.style.display = "";
    expect(wrapper.isConnected, "the wrapped stage survives the view switch").toBe(true);

    // Back to preview + the live app mounting into the stage: Vue clears the
    // stage's children and renders the demo root inside it.
    body.querySelector<HTMLElement>(".lg-live-preview")!.style.display = "";
    body.querySelector<HTMLElement>(".lg-live-source")!.style.display = "none";
    stage.replaceChildren();
    const demoRoot = document.createElement("div");
    demoRoot.className = "lg-live-demo live";
    stage.appendChild(demoRoot);
    expect(wrapper.contains(stage), "the stage node itself is never re-created").toBe(true);
    expect(stage.querySelector(".lg-live-demo.live")).toBe(demoRoot);
    expect(railState(wrapper)).toEqual({ tracks: 2, horizontal: 1, vertical: 1, thumbs: 2 });
    expect(wrapper.getAttribute("data-overlay")).toBe("1");
    expect(liveStageScrollHandleCount()).toBe(2);
  });

  // MUT:live-stage-half-upgrade — nesting a second host instead of re-arming
  // the surviving one reads two wrappers (or stacked rails).
  // The fixture host has NO `data-overlay` (the earliest crash point: after
  // the wrap, before the flag) — the recovery must restore the flag and the
  // rails (MUT:shell-half-upgrade-overlay — deleting the recovery branch's
  // setAttribute reds the flag assertion).
  it("re-arms a half-upgraded stage: a wrapped stage with no registered handle gets its flag and rails back, never two hosts", () => {
    const body = bodyWith(
      '<div class="lagrange-docs-live-scroll">'
      + '<div class="hk-scrollbar-track" data-axis="horizontal"><div class="hk-scrollbar-thumb"></div></div>'
      + '<div class="lg-live-stage"><div class="lg-live-demo"></div></div>'
      + "</div>",
    );

    mountLiveStageScrollShells(document);

    expect(body.querySelectorAll(".lagrange-docs-live-scroll").length).toBe(1);
    const wrapper = body.querySelector<HTMLElement>(".lagrange-docs-live-scroll")!;
    expect(wrapper.getAttribute("data-overlay"), "the recovery restores the first-mount overlay flag").toBe("1");
    expect(railState(wrapper)).toEqual({ tracks: 2, horizontal: 1, vertical: 1, thumbs: 2 });
    expect(wrapper.querySelector<HTMLElement>(".lg-live-stage")!.tabIndex).toBe(0);
  });
});

describe("live stage shell styles (source pin)", () => {
  // MUT:live-stage-css-hide — dropping the [data-overlay] hide re-exposes the
  // native bars; dropping the base overflow rules out the no-JS scroller (the
  // build-rendered example must still scroll inside the 70vh stage).
  const sheet = stripComments(readFileSync(resolve(process.cwd(), "src/docsShell/docsContent.scss"), "utf8"));

  it("keeps the pre-boot native scroller and hides it only under [data-overlay]", () => {
    const base = ruleBody(sheet, ".lg-live-stage");
    expect(base, "the stage's own rule must exist").not.toBeNull();
    expect(base!).toMatch(/overflow:\s*auto/);
    expect(base!).toMatch(/max-height:\s*70vh/);

    const shell = ruleBody(sheet, ".lagrange-docs-live-scroll");
    expect(shell, "the shell host rule must exist").not.toBeNull();
    expect(shell!).toMatch(/&\[data-overlay="1"\] > \.lg-live-stage/);
    expect(shell!).toMatch(/scrollbar-width:\s*none/);
    expect(shell!).toMatch(/&::-webkit-scrollbar\s*\{\s*display:\s*none/);
    expect(shell!).toMatch(/&:focus-visible/);
  });
});

describe("live stage shell wiring (source shape)", () => {
  // MUT:live-stage-boot — removing the pass from the boot upgrade list leaves
  // every live stage with its bare native scrollbars.
  it("lists the boot pass in the upgrade list", () => {
    const main = readFileSync(resolve(process.cwd(), "src/docsShell/docsMain.ts"), "utf8");
    const listStart = main.indexOf("for (const upgrade of [");
    expect(listStart, "the upgrade list exists").toBeGreaterThan(-1);
    const list = main.slice(listStart, main.indexOf("]) {", listStart));
    expect(list, "the live stage shells are in the boot list").toContain("mountLiveStageScrollShells");
  });
});

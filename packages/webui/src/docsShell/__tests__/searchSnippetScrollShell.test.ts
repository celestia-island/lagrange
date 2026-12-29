// @vitest-environment happy-dom — the reconcile walks the DOM and reads layout
//
// Search snippet table scroll shells: a hit snippet's markdown table is a
// HORIZONTAL scroller inside the results list (the modal body already wears
// the family's one overlay rail for the window itself). The search reconcile
// wraps each table in a rail host and attaches hikari's ONE overlay scrollbar
// on the horizontal axis. The search surface is client-rendered only, so the
// host and the table's overflow-x arrive together with the first render.
import { beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import {
  mountSearchSnippetScrollShells,
  resetSearchSnippetScrollShells,
  searchSnippetScrollHandleCount,
} from "../scrollShells";

const SNIPPET_TABLE =
  '<span class="lagrange-docs-search-hit-snippet">'
  + "<table><tbody><tr><td>a | b</td></tr></tbody></table>"
  + "</span>";

/** The results list as DocsSearchBox renders it (inside the HkModal body,
 *  which is teleported OUTSIDE .lagrange-docs-body). */
function resultsWith(...hits: string[]): HTMLElement {
  document.body.innerHTML =
    '<div class="lagrange-docs-search-results" role="listbox">'
    + hits.map((hit) => `<a class="lagrange-docs-search-hit">${hit}</a>`).join("")
    + "</div>";
  return document.querySelector<HTMLElement>(".lagrange-docs-search-results")!;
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
    while (open < css.length && /\s/.test(css[open]!)) open++;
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

describe("mountSearchSnippetScrollShells", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
  });

  // MUT:snippet-shell — skipping the wrap, the flag, the tabIndex or the axis
  // turns one of these assertions red.
  it("wraps every snippet table in a rail host with ONE horizontal rail (idempotent)", () => {
    const results = resultsWith(SNIPPET_TABLE, SNIPPET_TABLE);

    mountSearchSnippetScrollShells(results);
    mountSearchSnippetScrollShells(results);
    mountSearchSnippetScrollShells(results);

    const wrappers = results.querySelectorAll<HTMLElement>(".lagrange-docs-snippet-scroll");
    expect(wrappers.length).toBe(2);
    for (const wrapper of wrappers) {
      expect(wrapper.getAttribute("data-overlay")).toBe("1");
      // The host sits INSIDE the snippet window (a snippet is a markdown
      // block; the table is its horizontal scroller).
      expect(wrapper.closest(".lagrange-docs-search-hit-snippet")).toBeTruthy();
      const table = wrapper.querySelector<HTMLElement>("table")!;
      expect(table).toBeTruthy();
      // useOverlayScrollbar's exact-wrap host contract.
      expect(wrapper.querySelector(":scope > table")).toBe(table);
      expect(table.tabIndex).toBe(0);
      // Horizontal only: the modal body owns the vertical axis.
      expect(railState(wrapper)).toEqual({ tracks: 1, horizontal: 1, vertical: 0, thumbs: 1 });
    }
    expect(searchSnippetScrollHandleCount(), "one live handle per wrapped table").toBe(2);
  });

  // MUT:snippet-scope — dropping the snippet-scope check wraps the docs body's
  // own tables (the table shell's markup, not this one's).
  it("leaves tables outside a snippet alone", () => {
    document.body.innerHTML =
      '<div class="lagrange-docs-body"><div class="lg-diagram-preview">'
      + "<table><tbody><tr><td>x</td></tr></tbody></table>"
      + "</div></div>";
    mountSearchSnippetScrollShells(document);
    expect(document.querySelector(".lagrange-docs-snippet-scroll")).toBeNull();
    expect(searchSnippetScrollHandleCount()).toBe(0);
  });

  // MUT:snippet-reconcile — every search render replaces the hits' innerHTML;
  // skipping the detach loop, the splice, or the detach call each turns one of
  // these red.
  it("prunes the dead render's handle and wraps the fresh table after a search re-render", () => {
    const results = resultsWith(SNIPPET_TABLE);
    mountSearchSnippetScrollShells(results);
    expect(searchSnippetScrollHandleCount()).toBe(1);

    const firstWrapper = results.querySelector<HTMLElement>(".lagrange-docs-snippet-scroll")!;
    expect(firstWrapper.querySelectorAll(".hk-scrollbar-track").length).toBe(1);

    // The next search render writes fresh snippet HTML (Vue's innerHTML prop):
    // the old wrapper leaves the DOM with it, a new unwrapped table arrives.
    const snippet = results.querySelector<HTMLElement>(".lagrange-docs-search-hit-snippet")!;
    snippet.innerHTML = "<table><tbody><tr><td>fresh</td></tr></tbody></table>";
    expect(firstWrapper.isConnected, "the old render's wrapper left the page").toBe(false);

    mountSearchSnippetScrollShells(results);

    expect(firstWrapper.querySelectorAll(".hk-scrollbar-track").length).toBe(0);
    expect(searchSnippetScrollHandleCount(), "dead entry pruned, fresh entry registered").toBe(1);
    const wrapper = results.querySelector<HTMLElement>(".lagrange-docs-snippet-scroll")!;
    expect(wrapper).not.toBe(firstWrapper);
    expect(wrapper.getAttribute("data-overlay")).toBe("1");
    expect(wrapper.querySelector<HTMLElement>("table")!.tabIndex).toBe(0);
    expect(railState(wrapper)).toEqual({ tracks: 1, horizontal: 1, vertical: 0, thumbs: 1 });
    expect(results.querySelectorAll(".hk-scrollbar-track").length).toBe(1);
  });

  // MUT:snippet-half-upgrade — nesting a second host instead of re-arming the
  // surviving one reads two wrappers (or stacked rails).
  // The fixture host has NO `data-overlay` (the earliest crash point: after
  // the wrap, before the flag) — the recovery must restore the flag and the
  // rail (MUT:shell-half-upgrade-overlay — deleting the recovery branch's
  // setAttribute reds the flag assertion).
  it("re-arms a half-upgraded table: a wrapped table with no registered handle gets its flag and rail back, never two hosts", () => {
    const results = resultsWith(
      '<span class="lagrange-docs-search-hit-snippet">'
      + '<div class="lagrange-docs-snippet-scroll">'
      + '<div class="hk-scrollbar-track" data-axis="horizontal"><div class="hk-scrollbar-thumb"></div></div>'
      + "<table><tbody><tr><td>x</td></tr></tbody></table>"
      + "</div></span>",
    );

    mountSearchSnippetScrollShells(results);

    expect(results.querySelectorAll(".lagrange-docs-snippet-scroll").length).toBe(1);
    const wrapper = results.querySelector<HTMLElement>(".lagrange-docs-snippet-scroll")!;
    expect(wrapper.getAttribute("data-overlay"), "the recovery restores the first-mount overlay flag").toBe("1");
    expect(railState(wrapper)).toEqual({ tracks: 1, horizontal: 1, vertical: 0, thumbs: 1 });
    expect(wrapper.querySelector<HTMLElement>("table")!.tabIndex).toBe(0);
  });

  // R6: the panel's close / results-clear paths call resetSearchSnippetScrollShells
  // — a connected-only prune cannot see the results subtree leaving (the close
  // animation's content hold serves the last render for a moment), so the
  // reset detaches the handles directly. The host stays recoverable: the next
  // search render's ref callback wraps the tables again.
  it("reset detaches every live snippet handle immediately (no wait for the next render)", () => {
    const results = resultsWith(SNIPPET_TABLE);
    mountSearchSnippetScrollShells(results);
    const wrapper = results.querySelector<HTMLElement>(".lagrange-docs-snippet-scroll")!;
    const track = wrapper.querySelector(".hk-scrollbar-track")!;
    expect(searchSnippetScrollHandleCount()).toBe(1);

    resetSearchSnippetScrollShells();

    expect(searchSnippetScrollHandleCount(), "the registry is empty immediately").toBe(0);
    expect(track.isConnected, "the rail node was detached from its host").toBe(false);
    // A later search render re-arms the surviving host (one host, one rail).
    mountSearchSnippetScrollShells(results);
    expect(searchSnippetScrollHandleCount()).toBe(1);
    expect(results.querySelectorAll(".lagrange-docs-snippet-scroll").length).toBe(1);
    expect(wrapper.getAttribute("data-overlay")).toBe("1");
    expect(railState(wrapper)).toEqual({ tracks: 1, horizontal: 1, vertical: 0, thumbs: 1 });
  });
});

describe("search snippet shell styles (source pin)", () => {
  // MUT:snippet-css-move — the table's overflow-x lives under the host family
  // (the search surface has no pre-script state, so there is nothing to keep
  // native); [data-overlay] hides the native bar. Reverting either half reds
  // this pin and puts the audit finding back.
  const sheet = stripComments(readFileSync(resolve(process.cwd(), "src/docsShell/docsShell.scss"), "utf8"));

  it("moves the table's overflow-x under the shell host and hides the native bar under [data-overlay]", () => {
    const snippet = ruleBody(sheet, ".lagrange-docs-search-hit-snippet");
    expect(snippet, "the snippet window rule must exist").not.toBeNull();
    const table = ruleBody(snippet!, "table");
    expect(table, "the snippet table rule must exist").not.toBeNull();
    expect(table!).toMatch(/display:\s*block/);
    expect(table!).toMatch(/max-width:\s*100%/);
    expect(table!).not.toMatch(/overflow-x:\s*auto/);

    const shell = ruleBody(sheet, ".lagrange-docs-snippet-scroll");
    expect(shell, "the shell host rule must exist").not.toBeNull();
    expect(shell!).toMatch(/> table\s*\{\s*overflow-x:\s*auto/);
    expect(shell!).toMatch(/&\[data-overlay="1"\] > table/);
    expect(shell!).toMatch(/scrollbar-width:\s*none/);
    expect(shell!).toMatch(/&::-webkit-scrollbar\s*\{\s*display:\s*none/);
    expect(shell!).toMatch(/&:focus-visible/);
  });
});

describe("search snippet shell wiring (source shape)", () => {
  // MUT:snippet-render-hook — dropping the reconcile call from the results
  // list's ref callback leaves every rendered snippet table unrailed (and the
  // overflow-x under the host family renders nothing to scroll).
  it("reconciles the shell from DocsSearchBox's results-list ref callback", () => {
    const box = readFileSync(resolve(process.cwd(), "src/docsShell/DocsSearchBox.tsx"), "utf8");
    expect(box).toContain('from "./scrollShells"');
    expect(box).toContain("mountSearchSnippetScrollShells(el)");
    // The call rides the results list's ref (a fresh callback per render), not
    // a one-shot mount: every search re-render must re-run it.
    const resultsAt = box.indexOf("lagrange-docs-search-results");
    expect(resultsAt).toBeGreaterThan(-1);
    expect(box.slice(resultsAt, resultsAt + 1600)).toContain("mountSearchSnippetScrollShells(el)");
    // The real HkModal close-phase content hold replays this vnode and calls
    // the function ref again one tick after close(): the ref only registers
    // while the panel is open, so the replay cannot undo close()'s reset
    // (S1-3; the behavioral pin is docsSearchBox.modal.test.tsx).
    // MUT:snippet-close-ref-guard — deleting the open guard reds this slice
    // and the real-HkModal timeline test.
    const refAt = box.indexOf("ref={(el) => {");
    expect(refAt, "the results ref callback exists").toBeGreaterThan(-1);
    const refBody = box.slice(refAt, refAt + 700);
    expect(refBody).toContain("!open.value");
    expect(refBody).toContain("mountSearchSnippetScrollShells(el)");
  });

  // R6: the registry must not hold a closed panel's handles until the next
  // search — the close path (the modal's modelValue(false) -> close()), the
  // results-clear paths (clear() and run()'s empty-query branch) and the
  // component unmount (soft navigation) each call resetSearchSnippetScrollShells.
  // MUT:snippet-cleanup-on-close — deleting any of those calls reds the
  // corresponding slice assertion below.
  it("cleans the snippet registry on the panel's close, results-clear and unmount paths", () => {
    const box = readFileSync(resolve(process.cwd(), "src/docsShell/DocsSearchBox.tsx"), "utf8");
    expect(box).toContain("resetSearchSnippetScrollShells");

    const closeAt = box.indexOf("function close()");
    const clearAt = box.indexOf("function clear()");
    const runAt = box.indexOf("async function run()");
    expect(closeAt, "close() exists").toBeGreaterThan(-1);
    expect(clearAt, "clear() exists").toBeGreaterThan(-1);
    expect(runAt, "run() exists").toBeGreaterThan(-1);
    expect(box.slice(closeAt, clearAt), "close() resets the snippet registry").toContain(
      "resetSearchSnippetScrollShells()",
    );
    expect(box.slice(clearAt, runAt), "clear() resets the snippet registry").toContain(
      "resetSearchSnippetScrollShells()",
    );
    const emptyAt = box.indexOf("if (!query.value.trim())", runAt);
    expect(emptyAt, "run()'s empty-query branch exists").toBeGreaterThan(-1);
    expect(box.slice(emptyAt, emptyAt + 260), "the empty-query branch resets the snippet registry").toContain(
      "resetSearchSnippetScrollShells()",
    );
    const unmountAt = box.indexOf("onBeforeUnmount(");
    expect(unmountAt, "the unmount hook exists").toBeGreaterThan(-1);
    expect(box.slice(unmountAt, unmountAt + 200), "unmount resets the snippet registry").toContain(
      "resetSearchSnippetScrollShells()",
    );
  });
});

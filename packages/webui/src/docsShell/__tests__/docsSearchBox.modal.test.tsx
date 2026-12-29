// @vitest-environment happy-dom
//
// Real-HkModal close path for the search snippet registry (R6): HkModal's
// closing content hold replays the last rendered children while the fold
// runs, and Vue calls a function ref on every patch of the held vnode. That
// replay used to re-arm the snippet tables one tick after close() reset them,
// leaving a detached handle in the registry after the fold. This file mounts
// the REAL HkModal (no vi.mock — docsSearchBox.test.tsx stubs it, which hid
// the content-hold path) and pins the handle timeline: sync 0 -> next tick 0
// -> fold complete 0 -> 30ms 0.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextTick } from "vue";
import { mount } from "../testUtils";
import { DocsSearchBox } from "../DocsSearchBox";
import { mountSearchSnippetScrollShells, searchSnippetScrollHandleCount } from "../scrollShells";
import type { DocsSiteMeta } from "../types";

const site: DocsSiteMeta = {
  title: "Lagrange",
  description: "d",
  logo: null,
  base: "",
  defaultLang: "en",
  langs: [{ code: "en", label: "English" }],
  buildStamp: "s",
};

function stubFetch(): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => ({
      ok: true,
      json: async () =>
        url.endsWith("search_meta.json")
          ? {
              docs: [
                {
                  id: 0,
                  lang: "en",
                  title: "Architecture",
                  url: "/guides/architecture.html",
                  document_id: "d",
                  chunks: [{ heading_path: ["Architecture"], anchor: "a", text: "pipeline" }],
                },
              ],
              shards: ["search_i_00.json"],
            }
          : { pipeline: [[0, 0]] },
    })),
  );
}

let cleanup: (() => void) | null = null;
beforeEach(() => {
  document.body.innerHTML = "";
  stubFetch();
});
afterEach(() => {
  cleanup?.();
  cleanup = null;
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

/** Open the real modal, search, inject a snippet table and wrap it. */
async function openWithTable(): Promise<{ results: HTMLElement; track: Element }> {
  const m = await mount(DocsSearchBox, { site, lang: "en" });
  cleanup = m.unmount;
  const trigger = document.querySelector<HTMLButtonElement>(
    ".lagrange-docs-search button[aria-haspopup='dialog']",
  )!;
  trigger.click();
  await nextTick();
  await new Promise((resolve) => setTimeout(resolve, 20));
  const input = document.querySelector<HTMLInputElement>(
    ".lagrange-docs-search-panel .hk-search-input-field",
  )!;
  input.value = "pipeline";
  input.dispatchEvent(new Event("input"));
  await vi.waitFor(() => expect(document.querySelector(".lagrange-docs-search-results")).not.toBeNull());
  const results = document.querySelector<HTMLElement>(".lagrange-docs-search-results")!;
  results.insertAdjacentHTML(
    "beforeend",
    '<a class="lagrange-docs-search-hit"><span class="lagrange-docs-search-hit-snippet">'
      + "<table><tbody><tr><td>pipeline</td></tr></tbody></table></span></a>",
  );
  mountSearchSnippetScrollShells(results);
  expect(searchSnippetScrollHandleCount(), "one live handle while the panel is open").toBe(1);
  const track = results.querySelector(".lagrange-docs-snippet-scroll .hk-scrollbar-track")!;
  expect(track, "the snippet table wore its overlay rail").toBeTruthy();
  return { results, track };
}

describe("DocsSearchBox snippet registry — real HkModal close path", () => {
  // MUT:snippet-close-ref-guard — removing the results ref's `open` guard
  // lets HkModal's closing content-hold replay re-arm the held table one
  // tick after close(): the timeline below reads tick=1 instead of 0.
  it("keeps the registry empty through the content-hold fold after Escape", async () => {
    const { results, track } = await openWithTable();
    const modalRoot = document.querySelector<HTMLElement>(".hk-modal-root");
    expect(modalRoot, "the real HkModal rendered").not.toBeNull();

    modalRoot!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    // Timeline step 1 (sync): close() detaches the rails immediately.
    expect(searchSnippetScrollHandleCount(), "sync after Escape").toBe(0);
    expect(track.isConnected, "the rail node is detached synchronously").toBe(false);
    // The closing content hold still serves the results vnode at this point.
    expect(results.isConnected, "the held results DOM is still in the document").toBe(true);

    // Timeline step 2 (one Vue tick): the held vnode is patched and the
    // function ref runs again; the open guard keeps it from re-registering.
    await nextTick();
    expect(searchSnippetScrollHandleCount(), "after one tick (content-hold render)").toBe(0);
    expect(
      results.querySelector(".lagrange-docs-snippet-scroll .hk-scrollbar-track"),
      "the held DOM is not re-armed while the panel is closed",
    ).toBeNull();

    // Timeline step 3 (fold settles): the held results DOM is dropped and
    // the registry has stayed empty throughout.
    await vi.waitFor(() => expect(results.isConnected).toBe(false));
    await nextTick();
    expect(searchSnippetScrollHandleCount(), "after the fold completes").toBe(0);

    // Timeline step 4 (late): any trailing fold render still leaves it empty.
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(searchSnippetScrollHandleCount(), "30ms after close").toBe(0);
  });
});

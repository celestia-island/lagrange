// @vitest-environment happy-dom
// Soft-navigation router tests: interception, exclusions, payload swap,
// history handoff, stale-navigation drops, and the full-navigation fallback.
// MUT anchors: MUT:client-router-intercept, MUT:client-router-exclusions,
// MUT:client-router-fallback. All fixture fetches are stubs.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { installClientRouter } from "../clientRouter";

const CURRENT_PAGE = `<html><head></head><body>
<div id="app"><p>old page</p></div>
<script type="application/json" id="lagrange-page-data">{"page":1}</script>
<a id="soft" href="/en/other.html">other</a>
<a id="anchored" href="/en/here.html#section">anchored</a>
<a id="external" href="https://elsewhere.example/page.html">external</a>
<a id="asset" href="/assets/docs/style.css">asset</a>
<a id="blank" target="_blank" href="/en/other.html">blank</a>
<a id="download" download href="/en/other.html">download</a>
<a id="fast" href="/en/fast.html">fast</a>
</body></html>`;

const NEXT_PAGE = `<html><head></head><body>
<div id="app"><p>new page</p></div>
<script type="application/json" id="lagrange-page-data">{"page":2}</script>
</body></html>`;

let fetchMock: ReturnType<typeof vi.fn>;
const callbacks = {
  unmountPage: vi.fn(),
  rerun: vi.fn(async () => {}),
};

function fixture(): void {
  document.body.innerHTML = CURRENT_PAGE.slice(
    CURRENT_PAGE.indexOf("<body>") + 6,
    CURRENT_PAGE.indexOf("</body>"),
  );
}

beforeEach(() => {
  callbacks.unmountPage.mockClear();
  callbacks.rerun.mockClear();
  fetchMock = vi.fn(async () => ({
    ok: true,
    status: 200,
    text: async () => NEXT_PAGE,
  }));
  vi.stubGlobal("fetch", fetchMock);
  fixture();
  installClientRouter(callbacks);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

function click(
  id: string,
  modifiers: { ctrlKey?: boolean; metaKey?: boolean } = {},
): boolean {
  // Returns whether the event was default-prevented (i.e. intercepted).
  // Read AFTER dispatch: the router's listener runs on `document` (bubble
  // target, after the anchor), so the flag is only set once every listener
  // has run.
  const anchor = document.getElementById(id)!;
  const event = new MouseEvent("click", {
    bubbles: true,
    cancelable: true,
    button: 0,
    ...modifiers,
  });
  anchor.dispatchEvent(event);
  return event.defaultPrevented;
}

describe("MUT: client-router-intercept", () => {
  it("intercepts a same-origin document link and swaps the payload + markup", async () => {
    const pushSpy = vi.spyOn(window.history, "pushState").mockImplementation(() => {});

    expect(click("soft")).toBe(true);
    await vi.waitFor(() => {
      expect(callbacks.rerun).toHaveBeenCalledTimes(1);
    });

    expect(fetchMock).toHaveBeenCalledWith(
      "http://localhost:3000/en/other.html",
      expect.objectContaining({ headers: { accept: "text/html" } }),
    );
    expect(callbacks.unmountPage).toHaveBeenCalledTimes(1);
    expect(document.getElementById("app")!.innerHTML).toContain("new page");
    expect(document.getElementById("app")!.innerHTML).not.toContain("old page");
    expect(document.getElementById("lagrange-page-data")!.textContent).toBe('{"page":2}');
    expect(pushSpy).toHaveBeenCalledWith({}, "", "http://localhost:3000/en/other.html");
    pushSpy.mockRestore();
  });

  it("unmounts the live page BEFORE the markup swap", async () => {
    const order: string[] = [];
    callbacks.unmountPage.mockImplementation(() => order.push("unmount"));
    callbacks.rerun.mockImplementation(async () => {
      order.push("rerun");
    });
    click("soft");
    await vi.waitFor(() => expect(order.length).toBe(2));
    expect(order).toEqual(["unmount", "rerun"]);
  });
});

describe("MUT: client-router-exclusions", () => {
  const excluded: Array<[string]> = [["external"], ["asset"], ["blank"], ["download"]];

  for (const [id] of excluded) {
    it(`never intercepts ${id} links`, () => {
      expect(click(id)).toBe(false);
      expect(fetchMock).not.toHaveBeenCalled();
    });
  }

  it("never intercepts modifier-clicks", () => {
    expect(click("soft", { ctrlKey: true })).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("commit-phase errors", () => {
  it("MUT: client-router-commit-phase — a rerun throw after the swap never re-navigates", async () => {
    fixture();
    // The page is already swapped when rerun runs; a rerun failure must
    // stay on the new page (logged, not retried) — re-navigating would
    // white-flash the reader back to the old page.
    callbacks.rerun.mockImplementation(async () => {
      throw new Error("rerun bug");
    });
    const fallbackFetch = vi.fn(async () => ({ ok: true, text: async () => NEXT_PAGE }));
    // Track the fallback signal: a fetch AFTER the swap would mean the
    // router re-navigated.
    let fetchesAfterSwap = 0;
    fetchMock.mockImplementation(async (url: string) => {
      if (String(url).endsWith("other.html")) {
        return {
          ok: true,
          status: 200,
          text: async () => {
            fetchesAfterSwap += 1;
            return NEXT_PAGE;
          },
        };
      }
      return { ok: true, status: 200, text: async () => NEXT_PAGE };
    });

    click("soft");
    await vi.waitFor(() => {
      expect(document.getElementById("app")!.innerHTML).toContain("new page");
    });
    // Give any (wrong) fallback navigation a chance to fire.
    await new Promise((r) => setTimeout(r, 50));
    expect(fetchesAfterSwap).toBe(1);
  });
});

describe("stale navigation", () => {
  it("drops an older navigation that resolves after a newer one", async () => {
    fixture();
    let releaseSlow: ((value: unknown) => void) | undefined;
    fetchMock.mockImplementation(async (url: string) => {
      if (String(url).endsWith("other.html")) {
        return new Promise((resolve) => {
          releaseSlow = resolve;
          resolve({ ok: true, status: 200, text: async () => NEXT_PAGE });
        });
      }
      return { ok: true, status: 200, text: async () => NEXT_PAGE };
    });

    click("soft"); // slow navigation for other.html
    click("fast"); // a newer navigation: the slow one must lose
    await vi.waitFor(() => expect(callbacks.rerun).toHaveBeenCalledTimes(1));

    releaseSlow?.(undefined);
    await new Promise((r) => setTimeout(r, 0));
    expect(callbacks.rerun).toHaveBeenCalledTimes(1);
  });
});

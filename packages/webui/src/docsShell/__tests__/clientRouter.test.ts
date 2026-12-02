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

function stubLocation(): { href: string; assigned: string[] } {
  const stubbed = {
    href: "http://localhost:3000/en/here.html",
    origin: "http://localhost:3000",
    pathname: "/en/here.html",
    search: "",
    hash: "",
    assigned: [] as string[],
    // The router's fallbacks use BOTH shapes (`location.href =` and
    // `location.assign`); the stub records whichever it gets.
    assign(v: string) {
      this.assigned.push(String(v));
    },
  };
  let href = stubbed.href;
  Object.defineProperty(stubbed, "href", {
    configurable: true,
    get: () => href,
    set: (v: string) => {
      href = v;
      stubbed.assigned.push(v);
    },
  });
  vi.stubGlobal("location", stubbed);
  return stubbed;
}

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

  it("unmounts the live page BEFORE the swap and hydrates AFTER it", async () => {
    // The observable is the SWAP ITSELF: it writes #app's markup. A test
    // that only recorded "unmount then rerun" could not tell the two
    // orderings apart (review round 8), so each step records what #app
    // contains at that moment.
    const order: string[] = [];
    const appSnapshots: string[] = [];
    callbacks.unmountPage.mockImplementation(() => {
      order.push("unmount");
      appSnapshots.push(document.getElementById("app")!.innerHTML);
    });
    callbacks.rerun.mockImplementation(async () => {
      order.push("rerun");
      appSnapshots.push(document.getElementById("app")!.innerHTML);
    });
    click("soft");
    await vi.waitFor(() => expect(order).toEqual(["unmount", "rerun"]));
    // Unmount ran against the OLD page; rerun ran against the NEW markup
    // (that is the invariant the VT ordering bug violated).
    expect(appSnapshots[0]).toContain("old page");
    expect(appSnapshots[1]).toContain("new page");
  });
});

describe("MUT: client-router-exclusions", () => {
  const excluded: Array<[string]> = [["external"], ["asset"], ["blank"], ["download"]];

  for (const [id] of excluded) {
    it(`never intercepts ${id} links`, () => {
      // The assertion is "the ROUTER did not act" — not "the event was not
      // default-prevented". A capture-stage preventDefault keeps happy-dom
      // from starting a REAL navigation for the un-prevented anchor
      // MUT:client-router-exclusions
      // (measured: a genuine DNS attempt against the RFC-2606 domain,
      // making the suite network-dependent), so defaultPrevented is
      // trivially true here and carries no information; the router's own
      // footprint (no fetch) is the pin.
      const anchor = document.getElementById(id)!;
      anchor.addEventListener("click", (e) => e.preventDefault(), {
        once: true,
        capture: true,
      });
      click(id);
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
    // SPY ON THE href SETTER (not the fetch count): a commit-phase
    // regression assigns `location.href = href`, and happy-dom's
    // Location.href setter drives its INTERNAL fetch — which never touches
    // the stubbed globalThis.fetch, so a fetch-count assertion is blind to
    // it (verified by mutation, review round 5 — MUT:client-router-commit-phase).
    // The setter spy sees the
    // assignment directly.
    const hrefAssignments: string[] = [];
    const loc = window.location as unknown as Record<string, unknown>;
    const ownDesc = Object.getOwnPropertyDescriptor(loc, "href");
    const protoDesc =
      ownDesc ??
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(loc), "href")!;
    const owner = ownDesc ? loc : Object.getPrototypeOf(loc);
    Object.defineProperty(owner, "href", {
      configurable: true,
      get() {
        return protoDesc.get!.call(loc);
      },
      set(v: string) {
        hrefAssignments.push(String(v));
      },
    });

    callbacks.rerun.mockImplementation(async () => {
      throw new Error("rerun bug");
    });

    try {
      click("soft");
      await vi.waitFor(() => {
        expect(document.getElementById("app")!.innerHTML).toContain("new page");
      });
      // The commit phase must stay on the new page: NO location.href
      // assignment (a re-navigation would white-flash back), and the
      // swapped payload is intact.
      expect(hrefAssignments, "a commit-phase re-navigation happened").toEqual([]);
      expect(document.getElementById("app")!.innerHTML).toContain("new page");
    } finally {
      Object.defineProperty(owner, "href", protoDesc);
    }
  });
});

describe("View Transition branch", () => {
  it("MUT: client-router-vt-order — hydrates the NEW markup when the VT callback is deferred", async () => {
    fixture();
    // happy-dom has no startViewTransition; stub one whose update callback
    // runs a tick LATER (the real Chromium shape). If the router reruns
    // before awaiting updateCallbackDone, rerun sees the OLD markup.
    let callbackRan = false;
    const deferred: Array<() => void> = [];
    (document as unknown as Record<string, unknown>).startViewTransition = (
      cb: () => void,
    ) => {
      deferred.push(cb);
      return {
        updateCallbackDone: (async () => {
          // Let the router's await park, then run the swap.
          await Promise.resolve();
          cb();
          callbackRan = true;
        })(),
      };
    };

    let sawNewMarkup = false;
    callbacks.rerun.mockImplementation(async () => {
      sawNewMarkup = document.getElementById("app")!.innerHTML.includes("new page");
    });

    try {
      click("soft");
      await vi.waitFor(() => expect(callbackRan).toBe(true));
      await vi.waitFor(() => expect(callbacks.rerun).toHaveBeenCalledTimes(1));
      expect(sawNewMarkup, "rerun hydrated the OLD markup (VT ordering bug)").toBe(true);
    } finally {
      delete (document as unknown as Record<string, unknown>).startViewTransition;
    }
  });

  it("MUT: client-router-vt-throw — a throwing update callback still leaves a live page", async () => {
    fixture();
    // Chromium rejects BOTH updateCallbackDone and ready when the update
    // callback throws (verified), and the outgoing app is already
    // MUT:client-router-vt-throw
    // unmounted by then — an unguarded await would abandon the reader on a
    // blank, unmounted document. The router must fall back to swapping
    // directly.
    let threw = false;
    (document as unknown as Record<string, unknown>).startViewTransition = () => {
      threw = true;
      return {
        updateCallbackDone: Promise.reject(new Error("vt callback boom")),
      };
    };
    // Silence the router's own console.error for this case.
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      click("soft");
      await vi.waitFor(() => expect(threw).toBe(true));
      await vi.waitFor(() => expect(callbacks.rerun).toHaveBeenCalledTimes(1));
      // The page is LIVE and swapped despite the rejected transition.
      expect(document.getElementById("app")!.innerHTML).toContain("new page");
      expect(document.getElementById("lagrange-page-data")!.textContent).toBe('{"page":2}');
    } finally {
      errSpy.mockRestore();
      delete (document as unknown as Record<string, unknown>).startViewTransition;
    }
  });

  it("MUT: client-router-swap-guard — a vanished #app hands over to a full navigation", async () => {
    fixture();
    // Deploy-window shape: the outgoing app is unmounted, then the swap
    // finds no `#app`. Swallowing that would leave the reader on a blank
    // page whose URL already moved — and the target page's boot watcher
    // MUT:client-router-swap-guard
    // could never fire, because the new page never sets its boot flag
    // (review round 11). The honest exit is a plain navigation.
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    callbacks.unmountPage.mockImplementation(() => {
      document.getElementById("app")?.remove();
    });
    const locationStub = stubLocation();
    // stubLocation records assignments; make sure we start clean.
    locationStub.assigned.length = 0;

    try {
      click("soft");
      await vi.waitFor(() => {
        expect(locationStub.assigned).toEqual(["http://localhost:3000/en/other.html"]);
      });
      // The page was NOT left in a half-committed state: no rerun against a
      // missing shell, and the reviewer's unhandled-rejection shape is gone.
      expect(callbacks.rerun).not.toHaveBeenCalled();
    } finally {
      errSpy.mockRestore();
    }
  });

  it("MUT: client-router-vt-fallback — a failed retry after a rejected transition still navigates", async () => {
    fixture();
    // Reaching this branch needs updateCallbackDone to reject AND the retry
    // swap to fail. The outgoing app's removal makes the retry fail; the
    // router must then hand over to a plain navigation instead of leaving a
    // silent dead page (the regression R11 found, pinned here for the VT
    // leg — round 12).
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    let transitionRan = false;
    (document as unknown as Record<string, unknown>).startViewTransition = () => {
      transitionRan = true;
      return { updateCallbackDone: Promise.reject(new Error("vt boom")) };
    };
    callbacks.unmountPage.mockImplementation(() => {
      document.getElementById("app")?.remove();
    });
    const locationStub = stubLocation();
    locationStub.assigned.length = 0;

    try {
      click("soft");
      await vi.waitFor(() => expect(transitionRan).toBe(true));
      await vi.waitFor(() => {
        expect(locationStub.assigned).toEqual(["http://localhost:3000/en/other.html"]);
      });
      expect(callbacks.rerun, "a dead shell must not be hydrated").not.toHaveBeenCalled();
    } finally {
      errSpy.mockRestore();
      delete (document as unknown as Record<string, unknown>).startViewTransition;
    }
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

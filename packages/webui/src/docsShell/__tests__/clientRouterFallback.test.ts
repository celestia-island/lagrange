// @vitest-environment happy-dom
// The fallback and popstate cases live in their OWN file: they depend on a
// pristine happy-dom window (a prior test's simulated hash jump or the
// external link's real-network navigation attempt bleeds into them when
// they run inside the main suite — measured 2026-12-02; file isolation
// (MUT:client-router-fallback covers the fallback legs here) is
// vitest's own and is the honest fix).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { installClientRouter } from "../clientRouter";

const CURRENT_PAGE = `<html><head></head><body>
<div id="app"><p>old page</p></div>
<script type="application/json" id="lagrange-page-data">{"page":1}</script>
<a id="soft" href="/en/other.html">other</a>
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

function stubLocation(): { href: string; assigned: string[] } {
  const stubbed = {
    href: "http://localhost:3000/en/here.html",
    // Records every assignment the router makes, so the assertion can tell
    // "the router navigated" from "this fixture happened to start there"
    // (the pre-seeded-href form was vacuous — review round 8).
    assigned: [] as string[],
    origin: "http://localhost:3000",
    pathname: "/en/here.html",
    search: "",
    hash: "",
  };
  // A plain object cannot observe `href =` writes, so route them through a
  // setter that also records them.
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

function clickSoft(): void {
  const anchor = document.getElementById("soft")!;
  anchor.dispatchEvent(
    new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }),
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

describe("MUT: client-router-fallback", () => {
  it("falls back to a full navigation when the fetch fails", async () => {
    const stubbed = stubLocation();
    fetchMock.mockRejectedValue(new Error("network down"));

    clickSoft();
    await vi.waitFor(() => {
      expect(stubbed.assigned).toEqual(["http://localhost:3000/en/other.html"]);
    });
    // The page was never swapped — the fallback navigated instead.
    // MUT:client-router-fallback
    expect(document.getElementById("app")!.innerHTML).toContain("old page");
  });

  it("falls back when the fetched page is missing the payload", async () => {
    const stubbed = stubLocation();
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => "<html><body><div id='app'><p>no payload</p></div></body></html>",
    });

    clickSoft();
    await vi.waitFor(() => {
      expect(stubbed.assigned).toEqual(["http://localhost:3000/en/other.html"]);
    });
    expect(document.getElementById("app")!.innerHTML).toContain("old page");
  });
});

describe("popstate", () => {
  it("re-runs soft navigation on back WITHOUT pushing", async () => {
    fixture();
    // The entry being returned to is a DOCUMENT page (the router's gate
    // sends non-.html entries to a full navigation, by design) — stub the
    // location the popstate re-fetches.
    stubLocation();
    // MUT:client-router-popstate — happy-dom's history.back() does NOT
    // dispatch popstate, so the gesture
    // is simulated directly with the event the browser would fire. The
    // location is the current entry (the stub's), which is what navigate
    // must re-fetch. pushState must never be called on this path.
    // MUT:client-router-popstate
    const pushSpy = vi.spyOn(window.history, "pushState");

    window.dispatchEvent(new PopStateEvent("popstate"));
    await vi.waitFor(() => expect(callbacks.rerun).toHaveBeenCalledTimes(1));

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      location.href,
      expect.objectContaining({ headers: { accept: "text/html" } }),
    );
    expect(pushSpy).not.toHaveBeenCalled();
    pushSpy.mockRestore();
  });
});

// @vitest-environment happy-dom
// The docs shell's seam with the family soft-navigation context
// (hikari runtime/softNavigation.ts): boot() wires the two docs nodes as
// the host halves, and a click rides the REAL upstream pipeline (not a
// mock of it) to swap them. The pipeline's own behaviours — exclusions,
// View-Transition ordering, stale drops, the fallback ladder — are
// pinned upstream (hikari softNavigation.test.ts, 30 cases); this file
// pins the SEAM only: the docs nodes carry what the pipeline hands
// them, and the page metadata follows the target page.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { navigateTo } from "@celestia-island/hikari/runtime";
import { boot, diagramSubAppCount } from "../docsMain";
import type { DocsPageData } from "../types";

function pageData(overrides: Partial<DocsPageData> = {}): DocsPageData {
  return {
    site: {
      title: "Lagrange",
      description: "site description",
      logo: null,
      base: "",
      defaultLang: "en",
      langs: [{ code: "en", label: "English" }],
      buildStamp: "s",
    },
    lang: "en",
    path: "a.html",
    url: "/en/a.html",
    title: "First page",
    nav: [{ title: "A", href: "b.html" }],
    locales: [{ code: "en", url: "/en/a.html" }],
    renderMode: "html",
    markdown: "",
    html: "<p>first page body</p>",
    ...overrides,
  };
}

function nextPageHtml(title: string, body: string): string {
  return `<html lang="de"><head><title>${title} · Lagrange</title>
<meta name="description" content="second page description"></head><body>
<div id="lagrange-docs-root"><p>${body}</p></div>
<script type="application/json" id="lagrange-page-data">${JSON.stringify(
    // The payload's html IS what the hydrated shell renders — the swap
    // hands the pipeline the markup, then rerun re-renders from the
    // payload. Both carry the second page's body here, as on a real
    // build.
    pageData({
      path: "b.html",
      url: "/de/b.html",
      lang: "de",
      title,
      html: `<p>${body}</p>`,
    }),
  )}</script>
</body></html>`;
}

const SECOND_PAGE = nextPageHtml("Second page", "second page body");

let fetchMock: ReturnType<typeof vi.fn>;

function fixture(): void {
  const page = pageData();
  document.title = "First page · Lagrange";
  document.documentElement.setAttribute("lang", "en");
  document.body.innerHTML =
    `<div id="lagrange-docs-root"><p>first page body</p></div>`
    + `<a id="soft" href="/de/b.html">second</a>`
    + `<script type="application/json" id="lagrange-page-data">${JSON.stringify(page)}</script>`;
}

beforeEach(() => {
  fixture();
  fetchMock = vi.fn(async () => ({
    ok: true,
    status: 200,
    text: async () => SECOND_PAGE,
  }));
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

describe("docs shell × hikari soft navigation seam", () => {
  it("MUT:docs-softnav-seam — an intercepted click swaps the docs nodes through the hikari pipeline", async () => {
    const pushSpy = vi.spyOn(window.history, "pushState").mockImplementation(() => {});
    // boot() installs the family pipeline with the docs host halves.
    await boot();

    document.getElementById("soft")!.dispatchEvent(
      new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }),
    );

    await vi.waitFor(() => {
      expect(document.getElementById("lagrange-docs-root")!.innerHTML).toContain("second page body");
    });
    // The payload node the shell re-reads carries the TARGET page's data.
    const payload = JSON.parse(
      document.getElementById("lagrange-page-data")!.textContent ?? "{}",
    ) as DocsPageData;
    expect(payload.title).toBe("Second page");
    // History advanced under the pipeline's pushState contract.
    expect(pushSpy).toHaveBeenCalledWith({}, "", "http://localhost:3000/de/b.html");
    pushSpy.mockRestore();
  });

  it("MUT:docs-softnav-meta — the tab title and html lang follow the target page", async () => {
    // The lagrange #224 residual, closed upstream by the pipeline's
    // default applyMeta — pinned here against the real docs shell.
    await boot();

    document.getElementById("soft")!.dispatchEvent(
      new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }),
    );

    await vi.waitFor(() => {
      expect(document.getElementById("lagrange-docs-root")!.innerHTML).toContain("second page body");
    });
    expect(document.title).toBe("Second page · Lagrange");
    expect(document.documentElement.getAttribute("lang")).toBe("de");
  });

  it("MUT:docs-softnav-navigateTo — the programmatic entry rides the same pipeline", async () => {
    // LagrangeDocsShell's sidebar go() and locale picker call hikari's
    // navigateTo; the seam is that it lands in the same docs nodes AND
    // through the same host handoff (R3 M4/M5): a rerun that never runs
    // leaves a swapped-but-never-hydrated dead page, so the pin is the
    // MUT:docs-softnav-navigateTo
    // VUE-RENDERED header marker (hydration output, not swap output) —
    // the fixture body text alone cannot distinguish them — plus the
    // unmount handoff firing on the programmatic path.
    await boot();
    await navigateTo("http://localhost:3000/de/b.html");

    await vi.waitFor(() => {
      expect(document.getElementById("lagrange-docs-root")!.innerHTML).toContain("second page body");
    });
    // HYDRATION marker: the shell's header renders the payload title only
    // when rerun actually mounted the swapped document (M4's dead page
    // keeps the raw swap markup, which carries no Vue-rendered header).
    expect(document.querySelector(".s-admin-header-title")?.textContent).toBe("Second page");
    expect(fetchMock).toHaveBeenCalledWith(
      "http://localhost:3000/de/b.html",
      expect.objectContaining({ headers: { accept: "text/html" } }),
    );
  });

  it("MUT:docs-softnav-sweep — a soft nav sweeps the outgoing diagram sub-apps", async () => {
    // The #224 invariant this PR re-wires: the host's unmount handoff
    // tears down every diagram sub-app BEFORE the markup swap. The
    // upstream pipeline calls unmountPage exactly once per commit, but
    // nothing pinned OUR handoff's sweep half (R5 N8: skipping
    // unmountDiagramSubApps left the old cards' sub-apps alive, 0 tests
    // red). Measured discriminator: the outgoing page carries one
    // MUT:docs-softnav-sweep
    // mermaid card; the target page carries none, so a swept registry
    // must read 0 after the navigation.
    const diagramBox =
      '<div class="lg-diagram" data-diagram-kind="mermaid" data-diagram-rendered="0">'
      + '<div class="lg-diagram-preview" data-pane="preview">'
      + '<div class="lg-diagram-canvas"></div>'
      + '<pre class="lg-diagram-raw" style="display:none"><code>graph TD; A--&gt;B</code></pre>'
      + "</div>"
      + '<div class="lg-diagram-source" data-pane="source" style="display:none">'
      + '<pre><code class="language-mermaid">graph TD; A--&gt;B</code></pre></div></div>';

    const page = pageData({ html: diagramBox });
    document.title = "First page · Lagrange";
    document.documentElement.setAttribute("lang", "en");
    document.body.innerHTML =
      `<div id="lagrange-docs-root">${diagramBox}</div>`
      + `<a id="soft" href="/de/b.html">second</a>`
      + `<script type="application/json" id="lagrange-page-data">${JSON.stringify(page)}</script>`;

    await boot();
    await vi.waitFor(() => expect(diagramSubAppCount()).toBeGreaterThan(0));

    document.getElementById("soft")!.dispatchEvent(
      new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }),
    );

    await vi.waitFor(() => {
      expect(document.getElementById("lagrange-docs-root")!.innerHTML).toContain("second page body");
    });
    // The outgoing card's sub-apps must be gone — the target page has no
    // diagrams, so the only legal count is zero. MUT:docs-softnav-sweep
    expect(diagramSubAppCount(), "the handoff left the outgoing sub-apps alive").toBe(0);
  });
});

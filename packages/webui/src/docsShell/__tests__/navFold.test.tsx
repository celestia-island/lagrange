// @vitest-environment happy-dom
// The sidebar's group fold under the "auto" expand policy (navFold.ts).
//
// HkMenu 0.55.525 seeds its auto-expanded groups from the ROOT items only,
// so in a three-level component index the second-level group holding the
// current page starts FOLDED — the reader cannot see where they are. The
// shell repairs that at read time on the fold store it already provides, and
// hands that store from page to page across a soft navigation. These pins
// drive the REAL HkMenu through the REAL shell: they go red the day the
// library changes the store's shape or its accordion rules.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { computed, createSSRApp, h, nextTick, type ComputedRef } from "vue";
import { renderToString } from "vue/server-renderer";
import { navigateTo } from "@celestia-island/hikari/runtime";
import type { MenuGroupState } from "@celestia-island/hikari";
import { LagrangeDocsShell, navToMenuItems } from "../LagrangeDocsShell";
import { boot } from "../docsMain";
import {
  activeChainKeys,
  adoptNavFold,
  handoffNavFold,
  navFoldHandoffPending,
  resetNavFoldHandoff,
} from "../navFold";
import { mount } from "../testUtils";
import type { DocsNavNode, DocsPageData } from "../types";

/** The component index: layer → group → page, plus a page that is only
 *  listed in the second-level group. */
const NAV: DocsNavNode[] = [
  {
    title: "Basic Components",
    href: "",
    icon: "component",
    children: [
      {
        title: "Buttons & Actions",
        href: "",
        icon: "pointer",
        children: [
          { title: "Button", href: "components/button.html", icon: "rectangle-horizontal" },
          { title: "Icon", href: "components/icon.html", icon: "image" },
        ],
      },
      { title: "Layout", href: "", icon: "layout", children: [{ title: "Card", href: "components/card.html" }] },
    ],
  },
  { title: "Data Display", href: "", icon: "table", children: [{ title: "Table", href: "components/table.html" }] },
];

const site = (sidebarExpand: "all" | "auto"): DocsPageData["site"] => ({
  title: "Lagrange",
  description: "docs",
  logo: null,
  base: "",
  defaultLang: "en",
  langs: [{ code: "en", label: "English" }],
  buildStamp: "s",
  sidebarExpand,
});

const page = (path: string, title: string, sidebarExpand: "all" | "auto" = "auto"): DocsPageData => ({
  site: site(sidebarExpand),
  lang: "en",
  path,
  url: `/en/${path}`,
  title,
  nav: NAV,
  locales: [{ code: "en", url: `/en/${path}` }],
  renderMode: "html",
  markdown: "",
  html: `<p>${title} body</p>`,
});

/** group label → open?, for every group under `scope`. */
const foldState = (scope: ParentNode): Record<string, boolean> =>
  Object.fromEntries(
    [...scope.querySelectorAll<HTMLElement>(".hk-menu-sidebar-group")].map((group) => [
      group.querySelector(".hk-menu-label")?.textContent ?? "?",
      group.hasAttribute("data-open"),
    ]),
  );

const toggle = (label: string, scope: ParentNode = document): HTMLElement => {
  const button = [...scope.querySelectorAll<HTMLElement>(".hk-menu-sidebar-group-toggle")].find(
    (row) => row.querySelector(".hk-menu-label")?.textContent === label,
  );
  if (!button) throw new Error(`no group toggle labelled ${label}`);
  return button;
};

/** A stand-in for hikari's store: the user's words, nothing else. */
function fakeStore(): MenuGroupState & { words: Map<string, boolean> } {
  const words = new Map<string, boolean>();
  return {
    words,
    get: (key) => words.get(key),
    set: (key, expanded) => void words.set(key, expanded),
  };
}

beforeEach(() => {
  resetNavFoldHandoff();
  window.localStorage.clear();
});

afterEach(() => {
  resetNavFoldHandoff();
  vi.restoreAllMocks();
});

describe("the active chain", () => {
  // The chain is addressed by the menu's own keys. Two copies of the key
  // formula would drift the moment one changed — and a chain of keys that
  // match no menu item opens nothing, silently.
  it("names the ancestors of the current page by the keys navToMenuItems gives them", () => {
    const items = navToMenuItems(NAV);
    const layer = items[0]!;
    const group = layer.children![0]!;
    expect(layer.key).toBe("section:0:Basic Components");
    expect(group.key).toBe("section:0:Buttons & Actions");
    expect([...activeChainKeys(NAV, "components/button.html")]).toEqual([layer.key, group.key]);
    expect([...activeChainKeys(NAV, "components/icon.html")]).toEqual([layer.key, group.key]);
    expect([...activeChainKeys(NAV, "components/card.html")]).toEqual([layer.key, layer.children![1]!.key]);
    // A page right under a layer: the layer alone.
    expect([...activeChainKeys(NAV, "components/table.html")]).toEqual([items[1]!.key]);
    // The page's own row is not a group; an unlisted page has no chain.
    expect(activeChainKeys(NAV, "components/button.html").has("components/button.html")).toBe(false);
    expect([...activeChainKeys(NAV, "nowhere.html")]).toEqual([]);
  });

  it("opens a page listed twice through both of its chains", () => {
    const twice: DocsNavNode[] = [
      { title: "A", href: "", children: [{ title: "P", href: "p.html" }] },
      { title: "B", href: "", children: [{ title: "P again", href: "p.html" }] },
    ];
    expect([...activeChainKeys(twice, "p.html")]).toEqual(["section:0:A", "section:1:B"]);
  });
});

describe("the real menu under each expand policy", () => {
  // MUT:sidebar-chain — the second-level group holding the current page
  // opens. Stock HkMenu leaves it folded: its auto set never reaches past
  // the root items. Removing the decoration in navFold.ts turns this red.
  it("auto: the WHOLE chain of the current page is open and every other group folded", async () => {
    const { root, unmount } = await mount(LagrangeDocsShell, { page: page("components/icon.html", "Icon") });
    try {
      expect(foldState(root)).toEqual({ "Basic Components": true, "Buttons & Actions": true, Layout: false, "Data Display": false });
      // …and the page's row is actually on screen.
      expect(root.querySelector('.hk-menu-sidebar-row[data-active="true"]')?.textContent).toContain("Icon");
      // A group with no relation to the page: its rows are not even mounted.
      expect([...root.querySelectorAll(".hk-menu-label")].some((label) => label.textContent === "Table")).toBe(false);
    } finally {
      unmount();
    }
  });

  // MUT:sidebar-expand-all — "all" is the table of contents every site had.
  it("all: every group is open, chain or not", async () => {
    const { root, unmount } = await mount(LagrangeDocsShell, { page: page("components/icon.html", "Icon", "all") });
    try {
      expect(foldState(root)).toEqual({ "Basic Components": true, "Buttons & Actions": true, Layout: true, "Data Display": true });
    } finally {
      unmount();
    }
  });

  it("an absent policy reads as all (a page cached from before the field existed)", async () => {
    const legacy = page("components/icon.html", "Icon", "all");
    delete (legacy.site as Partial<DocsPageData["site"]>).sidebarExpand;
    const { root, unmount } = await mount(LagrangeDocsShell, { page: legacy });
    try {
      expect(foldState(root)["Data Display"]).toBe(true);
    } finally {
      unmount();
    }
  });

  // The server renders the same default: a reader without JavaScript must
  // see the current page's section open in the SSR markup.
  it("SSR: the chain is open in the server-rendered markup too", async () => {
    const html = await renderToString(createSSRApp({ render: () => h(LagrangeDocsShell, { page: page("components/card.html", "Card") }) }));
    const folds = Object.fromEntries(
      [...html.matchAll(/<div class="hk-menu-sidebar-group"( data-open="true")?><button[\s\S]*?<span class="hk-menu-label">([\s\S]*?)<\/span>/g)].map(
        (match) => [match[2], match[1] !== undefined],
      ),
    );
    expect(folds).toEqual({ "Basic Components": true, "Buttons &amp; Actions": false, Layout: true, "Data Display": false });
  });
});

// The point of the handoff: a soft navigation remounts the shell, and the
// reader's own folds must arrive on the next page. This rides the REAL
// pipeline (hikari runtime → docsMain's unmountPage → pageSetup).
describe("folds across a soft navigation", () => {
  const documentFor = (path: string, title: string): string =>
    `<html lang="en"><head><title>${title} · Lagrange</title></head><body><div id="lagrange-docs-root"><p>${title} body</p></div>`
    + `<script type="application/json" id="lagrange-page-data">${JSON.stringify(page(path, title))}</script></body></html>`;

  function fixtureFirstPage(): void {
    document.title = "Button · Lagrange";
    document.documentElement.setAttribute("lang", "en");
    document.body.innerHTML =
      `<div id="lagrange-docs-root"><p>Button body</p></div>`
      + `<a id="go" href="/en/components/icon.html">icon</a>`
      + `<script type="application/json" id="lagrange-page-data">${JSON.stringify(page("components/button.html", "Button"))}</script>`;
  }

  async function navigate(path: string, title: string): Promise<void> {
    await navigateTo(`http://localhost:3000/en/${path}`);
    await vi.waitFor(() => {
      // The header title is a HYDRATION marker: only the remounted shell
      // renders it.
      expect(document.querySelector(".s-admin-header-title")?.textContent).toBe(title);
    });
  }

  // MUT:sidebar-fold-sticks — without the handoff every page starts over:
  //   the group the reader folded re-opens (a resurrection), and the group
  //   they opened folds again.
  it("keeps what the reader folded and opened, and never resurrects a folded chain group", async () => {
    fixtureFirstPage();
    const fetchMock = vi.fn(async (url: string) => {
      const path = new URL(url).pathname.replace(/^\/en\//, "");
      const title = path === "components/icon.html" ? "Icon" : "Card";
      return { ok: true, status: 200, text: async () => documentFor(path, title) };
    });
    vi.stubGlobal("fetch", fetchMock);
    const pushSpy = vi.spyOn(window.history, "pushState").mockImplementation(() => {});
    try {
      await boot();
      expect(foldState(document)).toEqual({ "Basic Components": true, "Buttons & Actions": true, Layout: false, "Data Display": false });
      // Nothing is carried before a navigation hands it over.
      expect(navFoldHandoffPending()).toBe(false);

      // The reader folds the second-level group their own page sits in…
      toggle("Buttons & Actions").click();
      await nextTick();
      expect(foldState(document)["Buttons & Actions"]).toBe(false);
      // …and opens an unrelated one.
      toggle("Data Display").click();
      await nextTick();
      expect(foldState(document)["Data Display"]).toBe(true);

      // Page B lives INSIDE the group that was just folded: the chain
      // default must not resurrect it.
      await navigate("components/icon.html", "Icon");
      expect(navFoldHandoffPending(), "the successor consumed the handoff").toBe(false);
      expect(foldState(document)).toEqual({ "Basic Components": true, "Buttons & Actions": false, Layout: false, "Data Display": true });
      expect(document.querySelector('.hk-menu-sidebar-row[data-active="true"]')).toBeNull();

      // Page C sits in another group: its chain opens, both words persist.
      await navigate("components/card.html", "Card");
      expect(foldState(document)).toEqual({ "Basic Components": true, "Buttons & Actions": false, Layout: true, "Data Display": true });
      expect(document.querySelector('.hk-menu-sidebar-row[data-active="true"]')?.textContent).toContain("Card");
      expect(pushSpy).toHaveBeenCalled();
    } finally {
      pushSpy.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  // "all" mode is every other site's status quo: its code path must not
  // start carrying anything.
  it("all mode carries no store across the handoff", async () => {
    const { unmount } = await mount(LagrangeDocsShell, { page: page("components/button.html", "Button", "all") });
    unmount();
    handoffNavFold();
    expect(navFoldHandoffPending()).toBe(false);
  });
});

describe("the store handoff itself", () => {
  const noChain: ComputedRef<ReadonlySet<string>> = computed(() => new Set());

  it("adopts the predecessor's words, layers the chain default under them, and writes nothing for the chain", () => {
    const first = fakeStore();
    adoptNavFold(first, noChain);
    first.set("folded", false);
    handoffNavFold();
    expect(navFoldHandoffPending()).toBe(true);

    const second = fakeStore();
    const chain = computed(() => new Set(["on-chain", "folded"]));
    adoptNavFold(second, chain);
    expect(navFoldHandoffPending()).toBe(false);
    // The user's word outranks the chain; an untouched chain group reads
    // open; an untouched other group is undefined (HkMenu's defaults).
    expect(second.get("folded")).toBe(false);
    expect(second.get("on-chain")).toBe(true);
    expect(second.get("other")).toBeUndefined();
    // Writes land in the one store, and the chain default never does.  [comment-gate-ok: 说明该用例为何存在的历史背景；行为由本文件的断言与变异锚钉住，非独立行为声称]
    second.set("opened", true);
    expect(first.get("opened")).toBe(true);
    expect(first.get("on-chain")).toBeUndefined();
  });

  it("is one-shot: the next mount consumes what a handoff carries, and nothing is carried without a mounted page behind it", () => {
    adoptNavFold(fakeStore(), noChain);
    expect(navFoldHandoffPending(), "nothing is carried before a navigation").toBe(false);
    handoffNavFold();
    expect(navFoldHandoffPending()).toBe(true);
    adoptNavFold(fakeStore(), noChain); // the successor consumes it
    expect(navFoldHandoffPending()).toBe(false);
    // What the test hooks (and a fresh full page load) start from: no page
    // mounted, so a handoff has nothing to hand over.
    resetNavFoldHandoff();
    handoffNavFold();
    expect(navFoldHandoffPending()).toBe(false);
  });
});

// The decoration overrides two methods of an object the library made. If
// that object changes shape, the shell must step aside and say so — never  [comment-gate-ok: 说明该用例为何存在的历史背景；行为由本文件的断言与变异锚钉住，非独立行为声称]
// throw (a broken sidebar must not take the page down), never fail silently.  [comment-gate-ok: 说明该用例为何存在的历史背景；行为由本文件的断言与变异锚钉住，非独立行为声称]
describe("a store of an unexpected shape", () => {
  it("is left untouched, with one warning", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const odd = { words: new Map() } as unknown as MenuGroupState;
    expect(() => adoptNavFold(odd, computed(() => new Set(["x"])))).not.toThrow();
    expect(odd).toEqual({ words: new Map() });
    // …and again: the warning is printed once per page, not per mount.
    expect(() => adoptNavFold(odd, computed(() => new Set(["x"])))).not.toThrow();
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });
});

// MUT:navfold-handoff-unwrap — R4 (2026-12-03): the handoff carries the store
// OBJECT, and a carried store was already decorated by the page that handed
// it off. Adopting a decoration as the base baked the previous page's chain
// into every later page: a second-level group of a page left two navigations
// ago stayed open forever (reproduced in the real built site; the older test
// here missed it because its successor page always carried a USER word on the
// stale key, which outranks any chain by construction).
describe("navFold handoff across pages", () => {
  it("does not bake the previous page's chain into the next handoff", () => {
    const first = fakeStore();
    adoptNavFold(first, computed(() => new Set(["layer", "buttons"])));
    expect(first.get("buttons"), "the first page's own chain opens").toBe(true);

    handoffNavFold();
    const second = fakeStore();
    adoptNavFold(second, computed(() => new Set(["design"])));
    // The successor reads ITS chain — and nothing of the page left behind.
    expect(second.get("design")).toBe(true);
    expect(second.get("buttons"), "the stale chain must not leak").toBeUndefined();
    expect(second.get("layer"), "the stale chain must not leak").toBeUndefined();
    // …and the first page's store keeps answering for itself unchanged.
    expect(first.get("buttons")).toBe(true);
    expect(first.get("design")).toBeUndefined();
  });

  it("keeps user words written through the decoration, across two handoffs", () => {
    const first = fakeStore();
    adoptNavFold(first, computed(() => new Set(["layer", "buttons"])));
    first.set("buttons", false); // the reader folds a chain group by hand

    handoffNavFold();
    const second = fakeStore();
    adoptNavFold(second, computed(() => new Set(["design"])));
    second.set("guides", true); // the reader opens something on page two

    handoffNavFold();
    const third = fakeStore();
    adoptNavFold(third, computed(() => new Set(["buttons"])));
    // The reader's false outranks the third page's chain, by construction.
    expect(third.get("buttons")).toBe(false);
    expect(third.get("guides"), "a word from page two rides the same base").toBe(true);
    expect(third.get("design")).toBeUndefined();
  });
});

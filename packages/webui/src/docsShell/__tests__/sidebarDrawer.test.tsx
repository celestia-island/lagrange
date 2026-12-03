// @vitest-environment happy-dom
// The component sidebar in its third form: the phone drawer (375px).
//
// A FILE OF ITS OWN because the face shell picks desktop or compact from a
// media query that is created once per test worker: after any shell has
// mounted at the default width in a file, no later assignment to
// `innerWidth` turns that file's shells compact again (measured — the  [comment-gate-ok: 说明该用例为何存在的历史背景；行为由本文件的断言与变异锚钉住，非独立行为声称]
// hamburger never appeared in docsShell.test.tsx). So the viewport is set  [comment-gate-ok: 说明该用例为何存在的历史背景；行为由本文件的断言与变异锚钉住，非独立行为声称]
// here before the first mount, and no desktop-form test shares the file.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextTick } from "vue";
import { LagrangeDocsShell, navToMenuItems } from "../LagrangeDocsShell";
import { mount } from "../testUtils";
import { resetNavFoldHandoff } from "../navFold";
import type { DocsNavNode, DocsPageData } from "../types";

(window as unknown as { innerWidth: number }).innerWidth = 375;

/** The component index: layer → group → page, one untranslated page. */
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
          { title: "Icon", href: "/en/components/icon.html", fallback: true },
        ],
      },
      { title: "Layout", href: "", icon: "layout", children: [{ title: "Card", href: "components/card.html" }] },
    ],
  },
  { title: "Data Display", href: "", icon: "table", children: [{ title: "Table", href: "components/table.html" }] },
];

const page: DocsPageData = {
  site: {
    title: "Lagrange",
    description: "docs",
    logo: null,
    base: "",
    defaultLang: "en",
    langs: [{ code: "en", label: "English" }],
    buildStamp: "s",
    sidebarExpand: "auto",
  },
  lang: "en",
  path: "components/button.html",
  url: "/en/components/button.html",
  title: "Button",
  nav: NAV,
  locales: [{ code: "en", url: "/en/components/button.html" }],
  renderMode: "html",
  markdown: "",
  html: "<p>body</p>",
};

const foldState = (scope: ParentNode): Record<string, boolean> =>
  Object.fromEntries(
    [...scope.querySelectorAll<HTMLElement>(".hk-menu-sidebar-group")].map((group) => [
      group.querySelector(".hk-menu-label")?.textContent ?? "?",
      group.hasAttribute("data-open"),
    ]),
  );

beforeEach(() => {
  resetNavFoldHandoff();
  window.localStorage.clear();
});

afterEach(() => {
  resetNavFoldHandoff();
});

describe("the component sidebar in the phone drawer", () => {
  it("carries the same tree, the same chain and the same language tag as the desktop forms", async () => {
    expect(window.innerWidth).toBe(375);
    const { root, unmount } = await mount(LagrangeDocsShell, { page });
    try {
      // The compact face has no inline sidebar: its hamburger is the only
      // way in.
      const hamburger = await vi.waitFor((): HTMLElement => {
        expect(root.querySelector("nav.hk-menu-sidebar")).toBeNull();
        const icon = root.querySelector<HTMLElement>(".s-admin-header-hamburger-icon");
        expect(icon, "the compact face renders its hamburger").toBeTruthy();
        return icon!.closest("button") ?? icon!;
      });
      hamburger.dispatchEvent(new Event("click", { bubbles: true }));
      // The drawer is teleported out of the test host: its menu is the one
      // the host does NOT contain.
      const drawerMenu = await vi.waitFor((): HTMLElement => {
        const menu = [...document.querySelectorAll<HTMLElement>("nav.hk-menu-sidebar")].find(
          (nav) => !root.contains(nav),
        );
        expect(menu, "the drawer carries the menu").toBeTruthy();
        return menu!;
      });
      // MUT:sidebar-chain-drawer — the chain opens in the drawer exactly as
      // it does in the expanded sidebar.
      expect(foldState(drawerMenu)).toEqual({
        "Basic Components": true,
        "Buttons & Actions": true,
        Layout: false,
        "Data Display": false,
      });
      expect(drawerMenu.classList.contains("lagrange-docs-nav")).toBe(true);
      // The untranslated page keeps its row-end tag.
      expect(drawerMenu.querySelector(".hk-menu-sidebar-badge")?.textContent).toBe("EN");
      expect(drawerMenu.querySelector(".hk-menu-flag")).toBeNull();
      // Depth: the pages of the open second-level group sit two levels in.
      expect(
        [...drawerMenu.querySelectorAll<HTMLElement>(".hk-menu-sidebar-row")]
          .map((row) => row.getAttribute("data-depth"))
          .filter(Boolean),
      ).toEqual(["2", "2"]);
      // Section glyphs resolve through the async lucide chunk.
      await vi.waitFor(() => {
        expect(drawerMenu.querySelector(".hk-menu-sidebar-group-toggle svg.lucide-pointer")).toBeTruthy();
      });
      // The menu model is the same one the desktop forms render.
      expect(navToMenuItems(NAV, { base: "" })[0]!.children).toHaveLength(2);
    } finally {
      unmount();
      await nextTick();
    }
  });
});

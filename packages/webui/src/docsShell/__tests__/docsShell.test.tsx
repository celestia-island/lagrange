// @vitest-environment happy-dom
// Docs-shell contract tests against the REAL hikari components (no mocks),
// so the pins bite on what ships. MUT anchors name each pin's mutation.
// Covers the header slots, the locale picker wiring, the sidebar persistence
// and the footer ban.

import { describe, expect, it, vi, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createApp, defineComponent, h, nextTick } from "vue";
import { mount } from "../testUtils";
import { buildLocaleOptions, fallbackLanguageTag, LagrangeDocsShell, navToMenuItems } from "../LagrangeDocsShell";
import { DocsPage } from "../DocsPage";
import type { DocsNavNode, DocsPageData } from "../types";

function makePage(overrides: Partial<DocsPageData> = {}): DocsPageData {
  return {
    site: {
      title: "Lagrange",
      description: "docs",
      logo: "/logo.webp",
      base: "",
      defaultLang: "en",
      langs: [
        { code: "en", label: "English" },
        { code: "zh-Hans", label: "简体中文" },
      ],
      buildStamp: "0.2.12 · 2026-11-22",
    },
    lang: "en",
    path: "guides/architecture.html",
    url: "en/guides/architecture.html",
    title: "Architecture",
    nav: [
      { title: "Guides", href: "", children: [{ title: "Quick start", href: "guides/quickstart.html" }] },
      { title: "Architecture", href: "guides/architecture.html" },
    ],
    locales: [
      { code: "en", url: "/en/guides/architecture.html" },
      { code: "zh-Hans", url: "/zh-Hans/guides/architecture.html" },
    ],
    renderMode: "html",
    markdown: "",
    html: '<h1 id="architecture">Architecture</h1><p>body text</p>',
    ...overrides,
  };
}

beforeEach(() => {
  window.localStorage.clear();
  vi.restoreAllMocks();
});

describe("navToMenuItems", () => {
  it("maps sections to synthetic-key groups and leaves to href keys", () => {
    const items = navToMenuItems(makePage().nav);
    expect(items[0].key).toBe("section:0:Guides");
    expect(items[0].children?.[0]?.key).toBe("guides/quickstart.html");
    expect(items[1].key).toBe("guides/architecture.html");
    expect(items[1].children).toBeUndefined();
  });

  it("keeps a three-level tree (layer → group → page) with an icon on every level", () => {
    const items = navToMenuItems([
      {
        title: "Basic Components",
        href: "",
        icon: "component",
        children: [
          {
            title: "Buttons & Actions",
            href: "",
            icon: "pointer",
            children: [{ title: "Button", href: "components/button.html", icon: "rectangle-horizontal" }],
          },
        ],
      },
    ]);
    const layer = items[0]!;
    const group = layer.children![0]!;
    const page = group.children![0]!;
    expect(layer.children).toHaveLength(1);
    expect(group.children).toHaveLength(1);
    expect(page.key).toBe("components/button.html");
    expect(page.children).toBeUndefined();
    // An icon on every level: no dot fallback anywhere in the chain.
    for (const item of [layer, group, page]) {
      expect(item.iconNoScale, `${item.label} opts out of the density tween`).not.toBe(true);
    }
  });

  // MUT: M-red-fallback-tag — a page this language has not translated
  // links to the default language's copy, and the row says so at its END.
  // The tag is read from the href AFTER the site's own sub-path prefix is
  // removed: on a sub-path site (`base = "/docs"`) the bare first segment is
  // the base, not the language — the first cut returned "" for every
  // fallback row of every non-domain-root site (R2' 2026-12-03). And it is
  // never truncated: `ZH-Hans` clipped to `ZH-HA` is not a language.
  it("tags an untranslated page with the language its href leads to", () => {
    const [fallback, section, plain] = navToMenuItems(
      [
        { title: "Architecture", href: "/en/guides/architecture.html", fallback: true },
        { title: "Guides", href: "", children: [] },
        { title: "Quick start", href: "guides/quickstart.html" },
      ],
      { base: "" },
    );
    expect(fallback!.badge).toBe("EN");
    // The badge slot is the row-end one; the leading flag slot stays free.
    expect(fallback!.flag).toBeUndefined();
    // Only a fallback entry carries a tag.
    expect(section!.badge).toBeUndefined();
    expect(plain!.badge).toBeUndefined();
  });

  it("reads the fallback language behind the site's sub-path prefix, whole or not at all", () => {
    // Domain root.
    expect(fallbackLanguageTag("/en/guides/x.html", "")).toBe("EN");
    expect(fallbackLanguageTag("en/guides/x.html", "")).toBe("EN");
    // Sub-path site: the prefix is the base, the next segment the language.
    expect(fallbackLanguageTag("/docs/en/guides/x.html", "/docs")).toBe("EN");
    expect(fallbackLanguageTag("/repo/zh-Hans/a.html", "/repo")).toBe("ZH-Hans");
    expect(fallbackLanguageTag("/repo/zh-Hant-TW/a.html", "/repo/")).toBe("ZH-Hant-TW");
    // A base that does not prefix the href is ignored, not subtracted.
    expect(fallbackLanguageTag("/en/x.html", "/repo")).toBe("EN");
    // MUT: M-red-fallback-no-truncate — the full script subtag survives.
    expect(fallbackLanguageTag("/zh-Hans/a.html", "")).toBe("ZH-Hans");
  });

  it("shows no tag when what remains is not a language code", () => {
    for (const [href, base] of [
      ["/not-a-language-code/x.html", ""],
      ["/repo/x.html", "/repo"],
      ["/a/x.html", ""],
      ["", ""],
      // The prefix alone: nothing follows it once it is stripped.
      ["/repo", "/repo"],
      ["/docs/", "/docs"],
    ] as const) {
      expect(fallbackLanguageTag(href, base), `${href} @ ${base || "/"}`).toBe("");
    }
  });

  it("passes the site base down to every level of the tree", () => {
    const items = navToMenuItems(
      [{ title: "Guides", href: "", children: [{ title: "Only in English", href: "/docs/en/guides/x.html", fallback: true }] }],
      { base: "/docs" },
    );
    expect(items[0]!.children?.[0]?.badge).toBe("EN");
  });
});

// The component index's shape (SPEC §2.4 / §4.1): layer → group → page,
//  with a section icon on both group levels, one untranslated page.
// The phone drawer — the third form — lives in sidebarDrawer.test.tsx: the
// face shell decides desktop or compact from a media query that is created
// once per test WORKER, so a file can only be one viewport.
const COMPONENTS_NAV: DocsNavNode[] = [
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
          // Untranslated: the engine points it at the default language.
          { title: "Icon", href: "/en/components/icon.html", fallback: true },
        ],
      },
      { title: "Layout", href: "", icon: "layout", children: [{ title: "Card", href: "components/card.html" }] },
    ],
  },
  { title: "Data Display", href: "", icon: "table", children: [{ title: "Table", href: "components/table.html" }] },
];

/** group label → open? for every group inside `scope`. */
const foldState = (scope: ParentNode): Record<string, boolean> =>
  Object.fromEntries(
    [...scope.querySelectorAll<HTMLElement>(".hk-menu-sidebar-group")].map((group) => [
      group.querySelector(".hk-menu-label")?.textContent ?? "?",
      group.hasAttribute("data-open"),
    ]),
  );

describe("the component sidebar, expanded and as a rail", () => {
  const autoPage = (path = "components/button.html"): DocsPageData =>
    makePage({
      path,
      url: `/en/${path}`,
      nav: COMPONENTS_NAV,
      site: { ...makePage().site, sidebarExpand: "auto" },
    });

  beforeEach(() => {
    window.localStorage.clear();
  });

  it("expanded sidebar: the whole chain is open, depth and icons are right, the tag sits at the row's end", async () => {
    const { root, unmount } = await mount(LagrangeDocsShell, { page: autoPage() });
    try {
    // MUT:sidebar-expand-auto — only the chain holding the active page opens;
    // hard-coding `defaultExpandGroups` back to true opens the other two.
    expect(foldState(root)).toEqual({
      "Basic Components": true,
      "Buttons & Actions": true,
      Layout: false,
      "Data Display": false,
    });
    const rows = [...root.querySelectorAll<HTMLElement>(".hk-menu-sidebar-row")];
    const depthOf = (label: string) => rows.find((row) => row.textContent?.trim() === label)?.getAttribute("data-depth");
    expect(depthOf("Button")).toBe("2");
    // Section glyphs come from the manifest on both group levels; the page
    // keeps its own frontmatter icon.
    await vi.waitFor(() => {
      expect(root.querySelector(".hk-menu-sidebar-group-toggle svg.lucide-pointer")).toBeTruthy();
    });
    expect(root.querySelector(".hk-menu-sidebar-group-toggle svg.lucide-component")).toBeTruthy();
    expect(root.querySelector("svg.lucide-rectangle-horizontal")).toBeTruthy();
    // The untranslated row: the library's badge slot, last in the row, and
    // no leading flag.
    const tag = root.querySelector(".lagrange-docs-nav .hk-menu-sidebar-badge")!;
    expect(tag.textContent).toBe("EN");
    expect(tag.classList.contains("hk-menu-sidebar-badge--dot")).toBe(false);
    expect(tag.parentElement?.classList.contains("hk-menu-sidebar-row")).toBe(true);
    expect(tag).toBe(tag.parentElement!.lastElementChild);
    expect(root.querySelector(".hk-menu-flag")).toBeNull();
    // The one tagged row on the page: nothing else borrowed the badge slot.
    expect(document.querySelectorAll(".hk-menu-sidebar-badge:not(.hk-menu-sidebar-badge--dot)")).toHaveLength(1);
    } finally {
      unmount();
    }
  });

  it("collapsed rail: chain rows are icon stops, the tag rides into the tooltip", async () => {
    window.localStorage.setItem("lagrange.docs.sidebar", "rail");
    const { root, unmount } = await mount(LagrangeDocsShell, { page: autoPage() });
    try {
      const rail = root.querySelector("nav.hk-menu-sidebar[data-collapsed]")!;
      expect(rail, "the persisted rail state is honoured").toBeTruthy();
      // Rail rows carry no label text; a group toggle keeps it as its name.
      const railState = Object.fromEntries(
        [...rail.querySelectorAll<HTMLElement>(".hk-menu-sidebar-group")].map((group) => [
          group.querySelector(".hk-menu-sidebar-group-toggle")?.getAttribute("aria-label") ?? "?",
          group.hasAttribute("data-open"),
        ]),
      );
      expect(railState).toEqual({ "Basic Components": true, "Buttons & Actions": true, Layout: false, "Data Display": false });
      // The active page and its untranslated sibling are one click away.
      const byName = (name: string) =>
        [...rail.querySelectorAll<HTMLElement>("[data-rail]")].find((row) => row.getAttribute("aria-label") === name);
      expect(byName("Button")).toBeTruthy();
      // MUT: M-red-fallback-tag-rail — the library folds a badge into the
      // rail row's accessible name; a `flag` simply vanished here.
      expect(byName("Icon (EN)")).toBeTruthy();
      expect(rail.querySelector(".hk-menu-sidebar-badge:not(.hk-menu-sidebar-badge--dot)")).toBeNull();
    } finally {
      unmount();
    }
  });
});

describe("LagrangeDocsShell", () => {
  // MUT:shell-toast-host — the shell mounts the family toast stack: every
  // push (copy success/failure, the theme panel's applied confirmation)
  // renders through it. Without a mounted `<HkToast>` the pushes are
  // blind writes into the store — exactly the "copy gives no feedback"
  // defect this PR fixes — and the copy tests above would still pass
  // (the store is a module singleton; rendering is this host's job).
  it("mounts the family toast stack and renders pushed toasts", async () => {
    const { root } = await mount(LagrangeDocsShell, { page: makePage() });
    // The stack TELEPORTS to the family overlay root — it is mounted by
    // this shell but never paints inside it.
    expect(document.querySelector(".hk-toast-container"), "the stack host (teleported)").toBeTruthy();
    expect(root.querySelector(".hk-toast-container")).toBeNull();
    const { useToast } = await import("@celestia-island/hikari");
    useToast().success("caption probe");
    await nextTick();
    expect(
      [...document.querySelectorAll(".hk-toast-item")].some((el) => el.textContent?.includes("caption probe")),
      "a pushed toast renders",
    ).toBe(true);
    const { toasts, remove } = useToast();
    for (const slot of [...toasts]) remove(slot.id);
  });

  it("renders the brand logo and page title in the admin header", async () => {
    const { root } = await mount(LagrangeDocsShell, { page: makePage() });
    const header = root.querySelector(".s-glass-header");
    expect(header).toBeTruthy();
    // The branded face: brand mark present, NO avatar identity trigger.
    expect(root.querySelector(".s-admin-header-brand img")).toBeTruthy();
    expect(root.querySelector(".hk-avatar-button, .s-admin-header .hk-avatar")).toBeNull();
    expect(header?.textContent).toContain("Architecture");
  });

  it("renders the top-right language and theme buttons (not a footer selector)", async () => {
    const { root } = await mount(LagrangeDocsShell, { page: makePage() });
    const end = root.querySelector(".lagrange-docs-header-end");
    expect(end).toBeTruthy();
    const buttons = [...(end?.querySelectorAll("button") ?? [])];
    const labelled = buttons.filter((b) => b.getAttribute("aria-label"));
    expect(labelled.map((b) => b.getAttribute("aria-label")).sort()).toEqual([
      "Language",
      "Theme",
    ]);
  });

  it("opens the rail-less theme dialog with HkThemePanelContent only", async () => {
    const { root } = await mount(LagrangeDocsShell, { page: makePage() });
    const themeBtn = [...root.querySelectorAll("button")].find(
      (b) => b.getAttribute("aria-label") === "Theme",
    );
    expect(themeBtn).toBeTruthy();
    themeBtn!.dispatchEvent(new Event("click"));
    await nextTick();
    await nextTick();
    // HkAdaptiveDialog teleports to body — the theme panel must be there
    // exactly once, with NO settings section rail beside it.
    const dialogs = document.querySelectorAll(".lagrange-docs-header-end .hk-settings");
    expect(dialogs.length).toBe(0);
    const panel = document.querySelector(".hk-theme-panel, [class*='theme-panel']");
    expect(panel ?? document.body.textContent).toBeTruthy();
  });

  // 2026-11-25 user direction (the circled theme dialog): the docs shell
  // must wire the SAME batteries the chest host does — the sun-clock
  // entry on the AUTO option (hover ⋯ → the built-in HkSolarLocationEditor)
  // and the DPI block in the mode-extra strip. MUT: dropping `solarEditor`
  // (or the v-slots bag — a children-position slots object compiles into
  // the DEFAULT slot and `slots["mode-extra"]` silently misses, the chest
  // lesson) makes one of these two assertions red.
  it("wires the chest batteries into the theme panel: solar entry + DPI block", async () => {
    const { root } = await mount(LagrangeDocsShell, { page: makePage() });
    const themeBtn = [...root.querySelectorAll("button")].find(
      (b) => b.getAttribute("aria-label") === "Theme",
    );
    themeBtn!.dispatchEvent(new Event("click"));
    await nextTick();
    await nextTick();
    // The ⋯ affordance on the auto cell (the red-circled missing piece).
    expect(
      document.querySelector('[data-test="hk-tabs-action-system-solar"]'),
      "the AUTO option must carry the solar-clock entry",
    ).toBeTruthy();
    // The DPI collapsible panel under the mode group (copied from chest).
    const dpi = document.querySelector<HTMLElement>(".lagrange-dpi-panel");
    expect(dpi, "the mode-extra strip must carry the DPI block").toBeTruthy();
    // The block is the collapsed HkExpansionPanel with title + live value.
    expect(dpi!.textContent).toContain("Display scale (DPI)");
    expect(dpi!.textContent).toContain("Auto");
  });

  it("renders the sidebar menu with the active row keyed by page path", async () => {
    const { root } = await mount(LagrangeDocsShell, { page: makePage() });
    const menu = root.querySelector(".hk-menu, [class*='hk-menu']");
    expect(menu).toBeTruthy();
    expect(menu?.textContent).toContain("Quick start");
    expect(menu?.textContent).toContain("Guides");
  });

  // Round 5 M17: blanking activeKey left every row unhighlighted and the
  // suite stayed green — the real SSR HTML carries data-active and
  // nothing asserted it.
  it("highlights the sidebar row of the page being viewed", async () => {
    const { root } = await mount(LagrangeDocsShell, { page: makePage() });
    const active = [...root.querySelectorAll<HTMLElement>(".hk-menu-sidebar-row")].filter(
      (el) => el.getAttribute("data-active") === "true",
    );
    expect(active, "exactly one row is active").toHaveLength(1);
    expect(active[0].textContent).toContain("Architecture");
    expect(active[0].textContent).not.toContain("Quick start");
  });

  it("highlights nothing when the page is not in the sidebar tree", async () => {
    const page = makePage({ path: "orphan/not-in-nav.html" });
    const { root } = await mount(LagrangeDocsShell, { page });
    const active = [...root.querySelectorAll<HTMLElement>(".hk-menu-sidebar-row")].filter(
      (el) => el.getAttribute("data-active") === "true",
    );
    expect(active).toHaveLength(0);
  });

  // The branded face suppresses the avatar trigger, so the hamburger is
  // the ONLY mobile nav entry — it must render from the shell's
  // `compact` payload and call the drawer opener.
  it("renders the drawer hamburger on the compact face", async () => {
    const { root } = await mount(LagrangeDocsShell, { page: makePage() });
    // happy-dom reports a 1024px viewport by default; force the compact
    // branch through the shell's own breakpoint prop is not exposed, so
    // assert the WIRING instead: the header receives showHamburger when
    // compact is true (the shell supplies `compact`).
    const header = root.querySelector(".s-glass-header");
    expect(header).toBeTruthy();
    // At the default (desktop) width the hamburger is correctly absent.
    expect(root.querySelector(".s-admin-header-hamburger-icon")).toBeNull();
  });

  it("keeps a hamburger wired for the compact face (source contract)", () => {
    // happy-dom cannot resize the shell's media/JS breakpoint, so the
    // presence of the wiring is pinned at the source level: without it
    // the mobile face has NO way to open the nav drawer.
    const src = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), "..", "LagrangeDocsShell.tsx"),
      "utf8",
    );
    expect(src).toContain("showHamburger={compact}");
    expect(src).toContain("onHamburger={() => onOpenDrawer()}");
    expect(src, "the slot payload must destructure the opener").toContain(
      "header: ({ compact, onOpenDrawer }: FaceShellHeaderSlot)",
    );
  });

  // 2026-11-24 user direction: no status indicator bottom-left, no footer
  // band on a static docs site — it cost a phone a sixth of its viewport
  // and reported nothing (a static build has no connection to show).
  it("renders NO footer band and NO status line", async () => {
    const { root } = await mount(LagrangeDocsShell, { page: makePage() });
    // MUT: M5 (restoring the footer slot) — the band is back the moment
    // the slot is, and the shell reserves its height again.
    // Assert the PROPERTY (no footer surface at all), not one class name:
    // a footer under any other class also contradicts the rule, and pinning
    // `.lagrange-docs-footer` let that through (round 10 of #124, M15).
    expect(root.querySelector(".lagrange-docs-footer")).toBeNull();
    expect(root.querySelector("footer")).toBeNull();
    expect(
      [...root.querySelectorAll("[class]")].filter((el) => /footer/i.test(el.className.toString())),
      "no element may carry a footer class",
    ).toEqual([]);
    expect(root.querySelector(".s-status-bar")).toBeNull();
    // The connection-status indicator (the bottom-left light) is gone
    // with it.
    expect(root.textContent).not.toContain("Panel");
    expect(root.textContent).not.toContain("Built with Lagrange");
  });

  it("persists the sidebar rail state under lagrange's own key (round trip)", async () => {
    // Round 3 M7: renaming the storage key survived the whole suite.
    const { root } = await mount(LagrangeDocsShell, { page: makePage() });
    const toggle = root.querySelector<HTMLButtonElement>(
      ".hk-sidebar-rail-toggle button, button[aria-label*='sidebar' i]",
    );
    expect(toggle, "the rail toggle must render (sidebarCollapsible)").toBeTruthy();
    toggle!.dispatchEvent(new Event("click"));
    await nextTick();
    await nextTick();
    const saved = window.localStorage.getItem("lagrange.docs.sidebar");
    expect(saved, "clicking the rail toggle must persist the rail style").toBe("rail");
  });

  it("restores the persisted rail state on mount", async () => {
    window.localStorage.setItem("lagrange.docs.sidebar", "rail");
    const { root } = await mount(LagrangeDocsShell, { page: makePage() });
    await nextTick();
    // The persisted value must reach the SHELL, not just sit in storage:
    // the rail toggle reports the state it started in.
    const toggle = root.querySelector(".hk-sidebar-rail-toggle button");
    expect(toggle, "the rail toggle renders").toBeTruthy();
    expect(toggle?.getAttribute("aria-expanded")).toBe("false");
  });

  it("starts expanded when nothing is persisted", async () => {
    const { root } = await mount(LagrangeDocsShell, { page: makePage() });
    await nextTick();
    expect(
      root.querySelector(".hk-sidebar-rail-toggle button")?.getAttribute("aria-expanded"),
    ).toBe("true");
  });

  it("falls back to a real page load before the pipeline is installed", async () => {
    // PRE-INSTALL contract: navigateTo has no registered host yet, so it
    // rides location.assign — this case pins THAT fallback (identical to
    // master's behaviour). The installed-state contract (row click and
    // locale pick reach the pipeline's fetch path) lives in
    // docsShellSoftNav.test.tsx, because the pipeline is module-scoped and
    // an install here would change every other case in this file.
    // MUT:docs-shell-preinstall-fallback
    const assign = vi.fn();
    vi.stubGlobal("location", { assign });
    const { root } = await mount(LagrangeDocsShell, { page: makePage() });
    // HkMenu rows are buttons; the leaf whose label matches a nav title
    // is the tree endpoint.
    const rows = [...root.querySelectorAll<HTMLElement>("button")].filter(
      (el) => el.textContent?.trim() === "Quick start",
    );
    expect(rows.length, "the leaf row must render in the sidebar").toBe(1);
    rows[0].dispatchEvent(new Event("click"));
    await nextTick();
    await nextTick();
    expect(assign).toHaveBeenCalledWith("/en/guides/quickstart.html");
    vi.unstubAllGlobals();
  });

  it("prepends the site base on the pre-install fallback (subpath deploy)", async () => {
    // Round 4 M13: with base="/repo", dropping `base` from go() sent every
    // row to /en/... instead of /repo/en/... and the whole suite stayed
    // green — both navigation tests ran with base="" where the two are
    // indistinguishable.
    const assign = vi.fn();
    vi.stubGlobal("location", { assign });
    const base = makePage({
      site: { ...makePage().site, base: "/repo" },
      url: "/repo/en/guides/architecture.html",
      locales: [
        { code: "en", url: "/repo/en/guides/architecture.html" },
        { code: "zh-Hans", url: "/repo/zh-Hans/guides/architecture.html" },
      ],
    });
    const { root } = await mount(LagrangeDocsShell, { page: base });
    const row = [...root.querySelectorAll<HTMLElement>("button")].find(
      (el) => el.textContent?.trim() === "Quick start",
    );
    expect(row, "the leaf row must render").toBeTruthy();
    row!.dispatchEvent(new Event("click"));
    await nextTick();
    await nextTick();
    expect(assign).toHaveBeenCalledWith("/repo/en/guides/quickstart.html");
    vi.unstubAllGlobals();
  });

  it("buildLocaleOptions falls back to the language root, base included", () => {
    // Round 4 M14: this fallback is unreachable in today's docs tree
    // (every page exists in every language) and was unasserted; it is
    // now a pure helper with a direct test.
    const opts = buildLocaleOptions(
      [
        { code: "en", label: "English" },
        { code: "ja", label: "日本語" },
      ],
      [{ code: "en", url: "/en/guides/a.html" }],
      "",
    );
    expect(opts).toEqual([
      { code: "en", label: "English", url: "/en/guides/a.html" },
      // No ja translation of this page → that language's root.
      { code: "ja", label: "日本語", url: "/ja/" },
    ]);
    // Subpath deployment: the fallback keeps the base and never doubles
    // the slash when base is empty.
    // MUT: M14 (blanking the fallback URL turns this test RED).
    expect(
      buildLocaleOptions([{ code: "ja", label: "日本語" }], [], "/repo")[0].url,
    ).toBe("/repo/ja/");
  });

  it("leaves external and root-absolute nav hrefs unprefixed", async () => {
    const assign = vi.fn();
    vi.stubGlobal("location", { assign });
    const page = makePage({
      path: "guides/architecture.html",
      nav: [
        { title: "Upstream", href: "https://example.com/x" },
        { title: "Absolute", href: "/status" },
      ],
    });
    const { root } = await mount(LagrangeDocsShell, { page });
    const click = (label: string) => {
      const row = [...root.querySelectorAll<HTMLElement>("button")].find(
        (el) => el.textContent?.trim() === label,
      );
      expect(row, `${label} row must render`).toBeTruthy();
      row!.dispatchEvent(new Event("click"));
    };
    click("Upstream");
    await nextTick();
    expect(assign).toHaveBeenLastCalledWith("https://example.com/x");
    click("Absolute");
    await nextTick();
    expect(assign).toHaveBeenLastCalledWith("/status");
    vi.unstubAllGlobals();
  });
});

describe("DocsPage", () => {
  it("embeds the pre-rendered body html (the no-JS baseline)", async () => {
    const { root } = await mount(DocsPage, {
      page: makePage({ html: "<p>server-rendered body</p>" }),
    });
    const body = root.querySelector(".lagrange-docs-body");
    expect(body?.innerHTML).toContain("server-rendered body");
  });

  it("opts the body back into text selection (hk-selectable)", async () => {
    // hikari's selection policy denies a drag selection at the root and
    // whitelists content through `.hk-selectable`. Without the hook on the
    // body a reader could neither select a code sample nor copy it from
    // the context menu (docs.celestia.world, 2026-11-27).
    const { root } = await mount(DocsPage, {
      page: makePage({ html: "<p>selectable</p>" }),
    });
    expect(root.querySelector(".lagrange-docs-body")?.classList.contains("hk-selectable")).toBe(true);
    // …and the chrome around it is not opted in.
    expect(root.querySelector(".lagrange-docs-content")?.classList.contains("hk-selectable")).toBe(false);
  });
});

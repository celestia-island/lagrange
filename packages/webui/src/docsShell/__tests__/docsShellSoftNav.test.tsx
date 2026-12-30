// @vitest-environment happy-dom
// The shell's navigation call sites under the INSTALLED family pipeline
// (hikari runtime). docsShell.test.tsx keeps the pre-install contract
// (navigateTo without a registered host falls back to location.assign);
// this file owns the installed-state contract: a sidebar row and a locale
// pick must reach navigateTo's fetch path, never a bare location.assign.
//
// MUT anchors: MUT:docs-shell-softnav-sidebar, MUT:docs-shell-softnav-locale

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextTick } from "vue";

import { installSoftNavigation } from "@celestia-island/hikari/runtime";
import { LagrangeDocsShell } from "../LagrangeDocsShell";
import type { DocsPageData } from "../types";
import { mount } from "../testUtils";

function makePage(overrides: Partial<DocsPageData> = {}): DocsPageData {
  return {
    site: {
      title: "Lagrange",
      description: "docs",
      logo: null,
      base: "",
      defaultLang: "en",
      langs: [
        { code: "en", label: "English" },
        { code: "zh-Hans", label: "简体中文" },
      ],
      buildStamp: "s",
    },
    lang: "en",
    path: "guides/architecture.html",
    url: "/en/guides/architecture.html",
    title: "Architecture",
    nav: [
      { title: "Quick start", href: "guides/quickstart.html" },
      { title: "Architecture", href: "guides/architecture.html" },
    ],
    locales: [
      { code: "en", url: "/en/guides/architecture.html" },
      { code: "zh-Hans", url: "/zh-Hans/guides/architecture.html" },
    ],
    renderMode: "html",
    markdown: "",
    html: "<p>architecture</p>",
    ...overrides,
  };
}

let fetchMock: ReturnType<typeof vi.fn>;
const assigned: string[] = [];

beforeEach(() => {
  fetchMock = vi.fn(async () => ({
    ok: true,
    status: 200,
    text: async () =>
      "<html><body><div id=\"lagrange-docs-root\"><p>next</p></div>"
      + "<script type=\"application/json\" id=\"lagrange-page-data\">{}</script></body></html>",
  }));
  vi.stubGlobal("fetch", fetchMock);
  // The pipeline's fallback ladder records location.assign; a soft
  // navigation must never reach it. MUT:docs-shell-softnav-sidebar
  // MUT:docs-shell-softnav-locale
  vi.stubGlobal("location", {
    href: "http://localhost:3000/en/guides/architecture.html",
    origin: "http://localhost:3000",
    pathname: "/en/guides/architecture.html",
    search: "",
    hash: "",
    assign: (v: string) => assigned.push(String(v)),
  });
  assigned.length = 0;
  // Installed once per module: the shell's go()/locale handlers call the
  // module-level navigateTo, which needs a registered host to take the
  // fetch path instead of the pre-install assign fallback.
  installSoftNavigation({
    // Matching the docs shell's own host: the explicit `select` names the
    // namespaced root (hikari's defaultSelect still reads the retired bare
    // `#app`), so the fetched-page fixture below carries the same id.
    select: (doc) => {
      const data = doc.getElementById("lagrange-page-data")?.textContent;
      const body = doc.getElementById("lagrange-docs-root")?.innerHTML;
      if (data == null || body == null) return null;
      return { payload: data, markup: body };
    },
    applyPayload: () => true,
    applyMarkup: () => true,
    unmountPage: () => {},
    rerun: async () => {},
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

describe("shell navigation under the installed pipeline", () => {
  it("MUT:docs-shell-softnav-sidebar — a sidebar row rides navigateTo's fetch path", async () => {
    const { root, unmount } = await mount(LagrangeDocsShell, { page: makePage() });
    try {
      await nextTick();
      const rows = [...root.querySelectorAll<HTMLElement>("button")].filter(
        (el) => el.textContent?.trim() === "Quick start",
      );
      expect(rows.length, "the leaf row must render in the sidebar").toBe(1);
      rows[0].dispatchEvent(new Event("click"));
      await vi.waitFor(() => {
        expect(fetchMock).toHaveBeenCalledWith(
          "/en/guides/quickstart.html",
          expect.objectContaining({ headers: { accept: "text/html" } }),
        );
      });
      // The pre-install shortcut must NOT fire: the row went through the
      // family pipeline, not a full page load. MUT:docs-shell-softnav-sidebar
      expect(assigned, "the row fell back to a full page load").toEqual([]);
    } finally {
      unmount();
    }
  });

  it("MUT:docs-shell-softnav-locale — a locale pick rides navigateTo's fetch path", async () => {
    const { root, unmount } = await mount(LagrangeDocsShell, { page: makePage() });
    try {
      await nextTick();
      // Open the language popover, then pick the other locale.
      const langButton = [...root.querySelectorAll<HTMLElement>("button")].find(
        (el) => el.getAttribute("aria-label") === "Language",
      );
      expect(langButton, "the language button renders").toBeTruthy();
      langButton!.dispatchEvent(new Event("click"));
      await nextTick();
      await nextTick();
      const pick = [...document.querySelectorAll<HTMLElement>("button, [role=option], li")].find(
        (el) => el.textContent?.trim() === "简体中文",
      );
      expect(pick, "the locale option renders").toBeTruthy();
      pick!.dispatchEvent(new Event("click"));
      await vi.waitFor(() => {
        expect(fetchMock).toHaveBeenCalledWith(
          "/zh-Hans/guides/architecture.html",
          expect.objectContaining({ headers: { accept: "text/html" } }),
        );
      });
      expect(assigned, "the locale pick fell back to a full page load").toEqual([]);
    } finally {
      unmount();
    }
  });
});

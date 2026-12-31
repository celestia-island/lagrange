// AI-generated: developed with the DeepSeek Harness agent (model
// DeepSeek-V4.1-Flash) — SySL-1.0 §2.3 disclosure.
//
// @vitest-environment happy-dom
// The docs reading column must follow HkFaceShell's content gutter: the
// shell owns the side measure (responsive formula, drag-adjustable rails),
// so the docs host must not cap, center or re-pad the column itself
// (2026-12-31 user report: dragging the rail moved the chrome while the
// markdown body stayed pinned at 860px).
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { nextTick } from "vue";
import { mount } from "../testUtils";
import { LagrangeDocsShell } from "../LagrangeDocsShell";
import type { DocsPageData } from "../types";

const here = dirname(fileURLToPath(import.meta.url));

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

const scss = readFileSync(join(here, "..", "docsShell.scss"), "utf-8");
const contentRule = ruleBody(stripComments(scss), ".lagrange-docs-content");

function makePage(): DocsPageData {
  return {
    site: {
      title: "Lagrange",
      description: "docs",
      logo: null,
      base: "",
      defaultLang: "en",
      langs: [{ code: "en", label: "English" }],
      buildStamp: "harness",
    },
    lang: "en",
    path: "guides/harness.html",
    url: "en/guides/harness.html",
    title: "JSON Tree",
    nav: [{ title: "Guides", href: "guides/harness.html" }],
    locales: [{ code: "en", url: "/en/guides/harness.html" }],
    renderMode: "html",
    markdown: "",
    html: "<h1>JSON Tree</h1><p>body</p>",
  };
}

describe("docs content column width", () => {
  // MUT:docs-content-no-cap — restoring max-width: 860px or margin: 0 auto
  // to the rule turns the first pin red.
  it("never caps or centers the reading column on its own", () => {
    expect(contentRule, ".lagrange-docs-content rule must exist").not.toBeNull();
    expect(contentRule).not.toMatch(/max-width\s*:/);
    expect(contentRule).not.toMatch(/margin\s*:[^;]*\bauto\b/);
    expect(contentRule).toMatch(/width\s*:\s*100%/);
  });

  // MUT:docs-content-no-side-pad — re-adding horizontal padding puts the
  // text inside the rail and double-pads the shell gutter.
  it("leaves both horizontal gutters to HkFaceShell (vertical padding only)", () => {
    expect(contentRule, ".lagrange-docs-content rule must exist").not.toBeNull();
    expect(contentRule).not.toMatch(/padding-(left|right|inline)\s*:/);
    const padding = /padding\s*:\s*([^;]+);/.exec(contentRule!);
    expect(padding, "vertical padding must remain").not.toBeNull();
    const values = padding![1]!.trim().split(/\s+/);
    // A 3-value shorthand (top horizontal bottom) must carry a zero
    // horizontal track; 4-value shorthand must zero both side tracks.
    const horizontal = values.length === 3 ? [values[1]!] : values.slice(1, 3);
    for (const value of horizontal) expect(value).toMatch(/^0(px|rem|em)?$/);
  });

  // MUT:docs-shell-explicit-padding — passing contentPadding to HkFaceShell
  // or disabling the adjustable gate removes the rails the column follows.
  it("mounts the shell's default adjustable gutters on both content edges", async () => {
    const { root, unmount } = await mount(LagrangeDocsShell, { page: makePage() });
    await nextTick();
    const main = root.querySelector<HTMLElement>(".s-admin-shell-main");
    expect(main, "the shell main region").toBeTruthy();
    expect(root.querySelectorAll(".s-content-gutter-rail").length).toBe(2);
    const left = root.querySelector<HTMLElement>(".s-content-gutter-rail[data-side='left']")!;
    const right = root.querySelector<HTMLElement>(".s-content-gutter-rail[data-side='right']")!;
    const PE = typeof window.PointerEvent !== "undefined" ? window.PointerEvent : window.MouseEvent;
    left.dispatchEvent(
      new PE("pointerdown", { button: 0, clientX: 60, pointerId: 1, buttons: 1 } as never),
    );
    await nextTick();
    // One drag drives BOTH gutter variables the article reads through.
    expect(main!.style.getPropertyValue("--s-content-gutter-l")).toBe("60px");
    expect(main!.style.getPropertyValue("--s-content-gutter-r")).toBe("60px");
    expect(right.getAttribute("role")).toBe("separator");
    expect(root.querySelector(".lagrange-docs-content")).toBeTruthy();
    unmount();
  });
});

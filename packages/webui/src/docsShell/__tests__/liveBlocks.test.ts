// @vitest-environment happy-dom
// Live component blocks (```hikari fences): the webui lane renders the
// Rust chrome (language picker, preview/source tabs, preview panes) but
// never shipped the legacy runtime that made it respond — every toggle
// was dead (lagrange #211 R1附带, R2 定级). The installer ports the
// legacy delegation semantics; MUT anchors name each behavior.
import { afterEach, describe, expect, it } from "vitest";
import { installLiveBlocks } from "../docsMain";

function fixture(): HTMLElement {
  document.body.innerHTML = `
    <div class="lg-live-block">
      <div class="lg-live-langs">
        <button class="lg-live-lang" data-lang="rust">Rust</button>
        <button class="lg-live-lang active" data-lang="tsx">TSX</button>
      </div>
      <div class="lg-live-tabs">
        <button class="lg-live-tab active" data-tab="preview">Preview</button>
        <button class="lg-live-tab" data-tab="source">Source</button>
      </div>
      <div class="lg-live-preview" data-lang-group="rust" style="display:none">rust preview</div>
      <div class="lg-live-preview" data-lang-group="tsx">tsx preview</div>
      <pre data-lg-source data-lang-group="rust" style="display:none">rust source</pre>
      <pre data-lg-source data-lang-group="tsx" style="display:none">tsx source</pre>
    </div>`;
  return document.querySelector<HTMLElement>(".lg-live-block")!;
}

const click = (el: HTMLElement): void => {
  el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
};
const visible = (el: HTMLElement): boolean => el.style.display !== "none";

afterEach(() => {
  document.body.innerHTML = "";
});

// MUT:live-tab-source — Source hides every preview and reveals the
// source block of the ACTIVE language only.
describe("installLiveBlocks", () => {
  it("Source hides previews and shows the active language's source", async () => {
    installLiveBlocks();
    const block = fixture();
    click(block.querySelector<HTMLElement>('[data-tab="source"]')!);
    const previews = [...block.querySelectorAll<HTMLElement>(".lg-live-preview")];
    expect(previews.every((p) => !visible(p))).toBe(true);
    const sources = [...block.querySelectorAll<HTMLElement>("[data-lg-source]")];
    const shown = sources.filter((s) => s.getAttribute("data-lang-group") === "tsx");
    expect(shown.every(visible)).toBe(true);
    expect(sources.filter((s) => s.getAttribute("data-lang-group") === "rust").every((s) => !visible(s))).toBe(true);
  });

  // MUT:live-tab-preview — back to Preview restores the active language's
  // preview and hides the sources again.
  it("Preview restores the active language's preview", async () => {
    installLiveBlocks();
    const block = fixture();
    click(block.querySelector<HTMLElement>('[data-tab="source"]')!);
    click(block.querySelector<HTMLElement>('[data-tab="preview"]')!);
    const previews = [...block.querySelectorAll<HTMLElement>(".lg-live-preview")];
    expect(previews.find((p) => p.getAttribute("data-lang-group") === "tsx")).toBeTruthy();
    expect(visible(previews.find((p) => p.getAttribute("data-lang-group") === "tsx")!)).toBe(true);
    expect(previews.find((p) => p.getAttribute("data-lang-group") === "rust")).toBeTruthy();
    expect(visible(previews.find((p) => p.getAttribute("data-lang-group") === "rust")!)).toBe(false);
    expect([...block.querySelectorAll<HTMLElement>("[data-lg-source]")].every((s) => !visible(s))).toBe(true);
  });

  // MUT:live-lang-switch — a language click moves the active state and
  // re-filters the previews; the source view follows the active language.
  it("language click switches the active previews and the source view follows", async () => {
    installLiveBlocks();
    const block = fixture();
    click(block.querySelector<HTMLElement>('[data-tab="source"]')!);
    click(block.querySelector<HTMLElement>('[data-lang="rust"]')!);
    const langs = [...block.querySelectorAll<HTMLElement>(".lg-live-lang")];
    expect(langs.find((l) => l.getAttribute("data-lang") === "rust")!.classList.contains("active")).toBe(true);
    expect(langs.find((l) => l.getAttribute("data-lang") === "tsx")!.classList.contains("active")).toBe(false);
    const sources = [...block.querySelectorAll<HTMLElement>("[data-lg-source]")];
    expect(visible(sources.find((s) => s.getAttribute("data-lang-group") === "rust")!)).toBe(true);
    expect(visible(sources.find((s) => s.getAttribute("data-lang-group") === "tsx")!)).toBe(false);
    // Back to preview: now the RUST preview shows.
    click(block.querySelector<HTMLElement>('[data-tab="preview"]')!);
    const previews = [...block.querySelectorAll<HTMLElement>(".lg-live-preview")];
    expect(visible(previews.find((p) => p.getAttribute("data-lang-group") === "rust")!)).toBe(true);
    expect(visible(previews.find((p) => p.getAttribute("data-lang-group") === "tsx")!)).toBe(false);
  });

  // MUT:live-click-outside — clicks that are not on a live control must
  // not disturb the block state.
  it("ignores clicks outside live controls", async () => {
    installLiveBlocks();
    const block = fixture();
    const before = block.outerHTML;
    click(block.querySelector<HTMLElement>(".lg-live-preview-inner") ?? block);
    document.body.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(block.outerHTML).toBe(before);
  });
});

// @vitest-environment happy-dom
// Paired plain code cards on the client (src/docsShell/codePair.ts and
// upgradeCodePairCards in docsMain.ts) — the engine merges an adjacent
// ```tsx + ```rust fence pair into ONE card (render.rs
// render_code_pair_card), whose state is its attributes and whose panes
// ship with inline visibility (TSX visible, Rust hidden).
//
// Pinned here:
//   - the state writer moves ONLY the attribute + inline visibility, the live
//     card's contract (the engine hid the inactive pane inline; a switch
//     must simply move that style);
//   - a boot over the engine's shipped markup swaps the static pill for the
//     live HkTabs and the radio click switches panes;
//   - the copy control copies the ACTIVE pane's source (one control, two
//     languages — the live card's rule).
import { describe, expect, it, vi } from "vitest";
import { nextTick } from "vue";
import { boot } from "../docsMain";
import {
  activeCodePairSource,
  applyCodePairState,
  normalizeCodePairLang,
  readCodePairState,
} from "../codePair";
import type { DocsPageData } from "../types";

/** The engine's shipped markup for a paired card (render.rs
 *  render_code_pair_card): the header's language pill + copy control and the
 *  two panes, TSX visible and Rust hidden INLINE. */
const CODE_PAIR_HTML =
  '<div class="lg-code" data-code-active="tsx" data-code-langs="tsx rust">'
  + '<div class="lg-code-header"><div data-tauri-drag-region="false" data-variant="segmented" class="hk-tabs">'
  + '<div aria-label="Example language" role="radiogroup" data-variant="segmented" class="hk-tabs-list"><div class="hk-tabs-indicator"></div>'
  + '<button aria-checked="true" data-active="true" data-lang="tsx" data-key="tsx" role="radio" type="button" class="hk-tabs-trigger">TSX</button>'
  + '<button aria-checked="false" data-lang="rust" data-key="rust" role="radio" tabindex="-1" type="button" class="hk-tabs-trigger">Rust</button>'
  + '</div></div>'
  + '<div class="lg-code-actions"><button aria-label="Copy code" title="Copy code" type="button" class="hk-icon-button hk-icon-button-32 hk-icon-button-ghost"><span class="hk-icon-button-icon"><svg viewBox="0 0 24 24"></svg></span></button></div></div>'
  + '<div class="lg-code-pane" data-lang-group="tsx"><div data-framed="false" data-palette="tokyonight" class="hk-code-highlight "><div class="hk-code-highlight-content"><div class="hk-code-highlight-line-numbers"><div class="hk-code-highlight-line-number">1</div></div><pre class="hk-code-highlight-code"><code class="language-tsx">const a = 1;</code></pre></div></div></div>'
  + '<div class="lg-code-pane" data-lang-group="rust" style="display:none"><div data-framed="false" data-palette="tokyonight" class="hk-code-highlight "><div class="hk-code-highlight-content"><div class="hk-code-highlight-line-numbers"><div class="hk-code-highlight-line-number">1</div></div><pre class="hk-code-highlight-code"><code class="language-rust">let b = 2;</code></pre></div></div></div>'
  + '</div>';

function cardFromHtml(html: string = CODE_PAIR_HTML): HTMLElement {
  document.body.innerHTML = html;
  return document.querySelector<HTMLElement>(".lg-code")!;
}

describe("codePair state writer", () => {
  it("normalizes anything but rust to the shipped tsx pane", () => {
    expect(normalizeCodePairLang("rust")).toBe("rust");
    expect(normalizeCodePairLang("tsx")).toBe("tsx");
    expect(normalizeCodePairLang(null)).toBe("tsx");
    expect(normalizeCodePairLang("")).toBe("tsx");
    expect(normalizeCodePairLang("cobol")).toBe("tsx");
  });

  it("applies the language to the attribute AND the inline pane visibility", () => {
    const card = cardFromHtml();
    const pane = (lang: string): HTMLElement =>
      card.querySelector<HTMLElement>(`.lg-code-pane[data-lang-group="${lang}"]`)!;
    const shown = (el: HTMLElement): boolean => el.style.display !== "none";

    expect(readCodePairState(card)).toBe("tsx");
    expect(shown(pane("tsx"))).toBe(true);
    expect(shown(pane("rust"))).toBe(false);

    applyCodePairState(card, "rust");
    expect(card.dataset.codeActive).toBe("rust");
    expect(shown(pane("tsx"))).toBe(false);
    expect(shown(pane("rust"))).toBe(true);

    // And back: the switch only MOVES the inline display.
    applyCodePairState(card, "tsx");
    expect(card.dataset.codeActive).toBe("tsx");
    expect(shown(pane("tsx"))).toBe(true);
    expect(shown(pane("rust"))).toBe(false);
  });

  it("copies the ACTIVE pane's code body", () => {
    const card = cardFromHtml();
    expect(activeCodePairSource(card)).toBe("const a = 1;");
    applyCodePairState(card, "rust");
    expect(activeCodePairSource(card)).toBe("let b = 2;");
  });
});

/** A minimal page payload carrying the engine's paired card. */
function fixture(): void {
  const page: DocsPageData = {
    site: {
      title: "Lagrange",
      description: "d",
      logo: null,
      base: "",
      defaultLang: "en",
      langs: [{ code: "en", label: "English" }],
      buildStamp: "s",
    },
    lang: "en",
    path: "a.html",
    url: "en/a.html",
    title: "T",
    nav: [{ title: "S", href: "a.html" }],
    locales: [{ code: "en", url: "/en/a.html" }],
    renderMode: "html",
    markdown: "",
    html: CODE_PAIR_HTML,
  };
  document.body.innerHTML =
    `<div id="lagrange-docs-root"><div class="s-admin-shell"><p>server html</p></div></div>`
    + `<script type="application/json" id="lagrange-page-data">${JSON.stringify(page)}</script>`;
}

describe("docsMain boot — paired code cards", () => {
  it("upgrades the pill and switches panes through the live radios", { timeout: 15000 }, async () => {
    fixture();
    vi.stubGlobal("location", { assign: vi.fn(), replace: vi.fn() });
    const writes: string[] = [];
    vi.stubGlobal("navigator", {
      clipboard: { writeText: async (text: string) => { writes.push(text); } },
      language: "en",
      languages: ["en"],
      userAgent: "vitest",
    });
    await boot();

    const card = document.querySelector<HTMLElement>(".lg-code")!;
    const pane = (lang: string): HTMLElement =>
      card.querySelector<HTMLElement>(`.lg-code-pane[data-lang-group="${lang}"]`)!;
    const shown = (el: HTMLElement): boolean => el.style.display !== "none";

    // The pill was swapped for the live control; the static triggers are gone.
    expect(card.getAttribute("data-code-hydrated")).toBe("1");
    expect(card.querySelectorAll(".hk-tabs-trigger[data-lang]")).toHaveLength(0);
    await vi.waitFor(() => expect(card.querySelectorAll('[role="radiogroup"]')).toHaveLength(1));
    // Re-query on every click: the live HkTabs re-renders its triggers, so a
    // held node reference goes stale after the first switch (the live-card
    // suite's `radio(label)` helper, verbatim).
    const radio = (label: string): HTMLElement =>
      [...card.querySelectorAll<HTMLElement>('[role="radio"]')].find(
        (el) => el.textContent?.trim() === label,
      )!;
    expect([...card.querySelectorAll<HTMLElement>('[role="radiogroup"] [role="radio"]')].map((r) => r.textContent?.trim())).toEqual([
      "TSX",
      "Rust",
    ]);

    // Switching to Rust: the attribute moves and the inline panes follow.
    radio("Rust").dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await nextTick();
    expect(card.dataset.codeActive).toBe("rust");
    expect(shown(pane("tsx"))).toBe(false);
    expect(shown(pane("rust"))).toBe(true);

    // The copy control copies the ACTIVE language's source through the real
    // boot handler (one control, two languages).
    const copyButton = card.querySelector<HTMLElement>(".lg-code-actions .hk-icon-button")!;
    expect(copyButton.getAttribute("title")).toBe("Copy code");
    copyButton.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(writes).toEqual(["let b = 2;"]);

    // Switching back to TSX re-filters both panes and the copy payload.
    radio("TSX").dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await nextTick();
    expect(card.dataset.codeActive).toBe("tsx");
    expect(shown(pane("tsx"))).toBe(true);
    expect(shown(pane("rust"))).toBe(false);
    copyButton.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(writes).toEqual(["let b = 2;", "const a = 1;"]);
    vi.unstubAllGlobals();
  });
});

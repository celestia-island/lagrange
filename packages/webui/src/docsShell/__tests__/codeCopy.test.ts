// @vitest-environment happy-dom
// Code-block copy buttons (PR #119 round 8 S1): the webui lane replaces
// the flat pages that carried the legacy copy runtime, so the hydration
// entry must re-implement it. Without a handler every copy button on the
// site is inert — measured in Chrome, invisible to every other gate.
// MUT: M40 (dropping installCodeCopy from boot() turns the boot test RED).
import { afterEach, describe, expect, it, vi } from "vitest";
import { useToast } from "@celestia-island/hikari";
import { installCodeCopy } from "../docsMain";

/** Drain the family toast store between tests: the store is a module
 *  singleton and the handler installed by `installCodeCopy` persists
 *  across tests in this file (the idempotence guard), so pushes would
 *  otherwise bleed assertions into each other. */
function clearToasts(): void {
  const { toasts, remove } = useToast();
  for (const slot of [...toasts]) remove(slot.id);
}

/** The family IconButton face the renderer emits for the fence card's copy
 *  control (`copy_as_icon`, 2026-12-05): an icon-only ghost button in the
 *  header's actions cluster. The click delegate keys off that shape. */
const FENCE_COPY_MARKUP =
  '<button type="button" class="hk-icon-button hk-icon-button-28 hk-icon-button-ghost" aria-label="Copy" title="Copy">'
  + '<span class="hk-icon-button-icon"><svg viewBox="0 0 24 24"><path fill="currentColor" d="M19,21H8V7H19M19,5H8A2,2 0 0,0 8,23H19A2,2 0 0,0 21,21V7A2,2 0 0,0 19,5M16,1H4A2,2 0 0,0 2,3V17H4V3H16V1Z"/></svg></span>'
  + '</button>';

function fixture(): HTMLElement {
  document.body.innerHTML = `
    <div class="hk-code-highlight">
      <div class="hk-code-highlight-header">
        <div class="hk-code-highlight-label">bash</div>
        <div class="hk-code-highlight-actions">${FENCE_COPY_MARKUP}</div>
      </div>
      <div class="hk-code-highlight-content">
        <pre class="hk-code-highlight-code"><code class="language-bash">cargo run --release</code></pre>
      </div>
    </div>`;
  return document.querySelector<HTMLElement>(".hk-code-highlight-actions .hk-icon-button")!;
}

let writes: string[] = [];

afterEach(() => {
  document.body.innerHTML = "";
  writes = [];
  clearToasts();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("the library code card's copy button", () => {
  /** The card markup the Rust renderer now emits (`hk-code-highlight*`):
   *  the icon button carries NO payload — the code text beside it is the
   *  target. */
  function cardFixture(): HTMLElement {
    document.body.innerHTML = `
      <div class="hk-code-highlight">
        <div class="hk-code-highlight-header">
          <div class="hk-code-highlight-label">rust</div>
          <div class="hk-code-highlight-actions">${FENCE_COPY_MARKUP}</div>
        </div>
        <div class="hk-code-highlight-content">
          <pre class="hk-code-highlight-code"><code class="language-rust"><span class="k">fn</span> main() {}</code></pre>
        </div>
      </div>`;
    return document.querySelector<HTMLElement>(".hk-code-highlight-actions .hk-icon-button")!;
  }

  /// MUT: dropping the `.hk-code-highlight-actions .hk-icon-button` arm from
  /// installCodeCopy never passes — every fence copy button stays inert, and
  /// this test catches it (the button writes nothing).
  it("copies the card's own code text, not a payload attribute", async () => {
    const button = cardFixture();
    vi.stubGlobal("navigator", {
      clipboard: { writeText: async (t: string) => { writes.push(t); } },
    });
    installCodeCopy();
    button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 10));
    // textContent — the highlighted spans must not leak into the clipboard.
    expect(writes).toEqual(["fn main() {}"]);
    expect(button.classList.contains("copied")).toBe(true);
  });

  /// The fenced-block card's button copies ITS OWN code text. There is no
  /// `data-copy` payload arm any more: the renderer emits component calls, and
  /// `IconButtonProps`/`CodeHighlightProps` cannot pass attributes through.
  it("copies the fence card's code text, not a payload attribute", async () => {
    const button = fixture();
    vi.stubGlobal("navigator", {
      clipboard: { writeText: async (t: string) => { writes.push(t); } },
    });
    installCodeCopy();
    button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 10));
    expect(writes).toEqual(["cargo run --release"]);
  });
});

describe("installCodeCopy", () => {
  it("copies the fence card's code text on click", async () => {
    vi.stubGlobal("navigator", {
      clipboard: { writeText: async (t: string) => { writes.push(t); } },
    });
    installCodeCopy();
    const button = fixture();
    button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 10));
    expect(writes).toEqual(["cargo run --release"]);
  });

  it("paints the copied state only on success, then clears it", async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal("navigator", {
        clipboard: { writeText: async (t: string) => { writes.push(t); } },
      });
      installCodeCopy();
      const button = fixture();
      button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      // The clipboard promise chain now runs through the family wrapper
      // (useClipboardWithToast → useClipboard → writeText): flush ALL
      // pending microtasks, not a fixed tick count — a depth change must
      // not silently turn this pin green.
      await vi.advanceTimersByTimeAsync(0);
      expect(button.classList.contains("copied")).toBe(true);
      vi.advanceTimersByTime(1600);
      expect(button.classList.contains("copied")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does NOT claim success when the copy failed", async () => {
    vi.stubGlobal("navigator", {});
    (document as unknown as { execCommand: () => boolean }).execCommand = () => false;
    installCodeCopy();
    const button = fixture();
    button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 10));
    expect(button.classList.contains("copied")).toBe(false);
  });

  // MUT:copy-toast-success — the reader-facing feedback is the family
  // toast: a landed write pushes the localized "copied" toast (the bare
  // `.copied` class styled nothing, so before this a successful click was
  // invisible — measured on the docs sites, 2026-11-29).
  it("raises the copied toast when the write lands", async () => {
    vi.stubGlobal("navigator", {
      clipboard: { writeText: async (t: string) => { writes.push(t); } },
    });
    installCodeCopy();
    const button = fixture();
    // Baseline BEFORE the click: the assertion must describe what THIS
    // click added, not whatever an earlier test left in the store.
    const { toasts } = useToast();
    const before = toasts.map((s) => s.messages.length).reduce((a, b) => a + b, 0);
    button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 10));
    const added = toasts.flatMap((s) => s.messages).slice(before);
    expect(added).toHaveLength(1);
    const slot = toasts.find((s) => s.messages.includes(added[0]!));
    expect(slot?.type).toBe("success");
    expect(added[0]?.text).toBe("Copied");
  });

  // MUT:copy-toast-failure — a refused write must say so, not vanish:
  // the failure toast is what tells the reader the text is NOT on their
  // clipboard (execCommand false = both paths failed).
  it("raises the failure toast when both write paths are refused", async () => {
    vi.stubGlobal("navigator", {});
    (document as unknown as { execCommand: () => boolean }).execCommand = () => false;
    installCodeCopy();
    const button = fixture();
    const { toasts } = useToast();
    const before = toasts.map((s) => s.messages.length).reduce((a, b) => a + b, 0);
    button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 10));
    const added = toasts.flatMap((s) => s.messages).slice(before);
    expect(added).toHaveLength(1);
    const slot = toasts.find((s) => s.messages.includes(added[0]!));
    expect(slot?.type).toBe("error");
    expect(added[0]?.text).toBe("Copy failed");
    expect(button.classList.contains("copied")).toBe(false);
  });

  it("ignores clicks that are not on a copy button", async () => {
    vi.stubGlobal("navigator", {
      clipboard: { writeText: async (t: string) => { writes.push(t); } },
    });
    installCodeCopy();
    fixture();
    document.querySelector("code")!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 10));
    expect(writes).toEqual([]);
  });
});

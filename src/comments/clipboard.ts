/**
 * lagrange clipboard utility — derived from tairitsu browser-glue.
 *
 * Originally extracted from tairitsu's platformHelpers.ts (lines 353-372),
 * which implements the ClipboardOps::copy_to_clipboard contract. It is pure
 * browser JavaScript with no WASM dependency.
 *
 * Source: tairitsu/packages/browser-glue/src/runtime/platformHelpers.ts
 * Mirror: tairitsu/packages/npm/celestia-tairitsu-web-glue/src/glue-platform.ts
 *
 * WRITE-RESULT CONTRACT (user direction 2026-12-01, copy paths converge):
 * the promise resolves to whether the write VERIFIABLY landed. The tairitsu
 * original fired `writeText` and returned true unconditionally — a rejected
 * write (denied permission, lost focus) still reported success and callers
 * painted "copied" feedback for a clipboard that never changed. That is the
 * exact defect this file exists to kill, so the contract here changed from
 * the tairitsu SYNC boolean to a Promise<boolean>: the async API is awaited,
 * and the textarea + `execCommand` fallback runs only on refusal — with
 * execCommand's FALSE return read as the failure it is. Every caller can
 * trust the resolved boolean. tairitsu keeps its own synchronous RPC shape
 * (its ClipboardOps fix lands on the tairitsu side); this file is where the
 * two families DIVERGE on purpose, and the divergence is documented on both
 * ends.
 *
 * `clipboard.js` beside this file is emitted output (see
 * tools/scripts/build-embedded-ts.ts); edit THIS file.
 */
export {};

declare global {
  interface Window {
    /** Installed below; read by lagrange's code-copy buttons. */
    lagrangeCopy?: (text: string) => Promise<boolean>;
  }
}

(function () {
  /**
   * Copy text to the system clipboard.
   *
   * @param {string} text - The text to copy.
   * @returns {Promise<boolean>} true only when a write verifiably landed.
   */
  async function copyToClipboard(text: string): Promise<boolean> {
    // The async API resolves only after the clipboard holds the text; a
    // rejection falls through to the legacy path instead of being swallowed.
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to the textarea fallback below.
    }
    var ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    try {
      // execCommand reports failure by RETURNING false (it only throws on
      // unsupported commands) — treating that as success surfaced "copied"
      // feedback for writes that never landed.
      return document.execCommand("copy");
    } catch (e) {
      return false;
    } finally {
      document.body.removeChild(ta);
    }
  }

  // Expose globally for lagrange's code block copy buttons.
  // Usage: window.lagrangeCopy(text) → Promise<boolean>
  if (!window.lagrangeCopy) {
    window.lagrangeCopy = copyToClipboard;
  }
})();

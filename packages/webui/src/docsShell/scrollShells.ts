// The docs shell's overlay scroll shells for this wave — the three scroll
// surfaces the build-time scroll audit used to track as accepted bare
// natives in its ratchet baseline; this wave gives them the family rail
// (scripts/scroll-audit-baseline.json no longer carries the entries):
//
//   - `.lg-diagram-preview` — the diagram card's preview (mermaid board /
//     KaTeX canvas): the shell attaches both axes, but only the horizontal
//     one is reachable today — the preview has no height / max-height, so
//     it grows with its content and the engine hides the vertical rail
//     whenever scrollHeight == clientHeight (a wide board scrolls sideways);
//   - `.lg-live-stage` — the live example stage (max-height: 70vh, both
//     axes): the SSR stage node is never rebuilt (liveDemos.ts mounts the
//     demo app INTO it through `app.mount(stage)`, so only its children
//     change), so the shell wraps it once at boot;
//   - `.lagrange-docs-search-hit-snippet table` — a markdown table rendered
//     inside a search hit snippet: horizontal only, and NOT a second window
//     scroller (the modal body already carries the family's overlay rail;
//     the snippet table is an inner horizontal scroller).
//
// All three reuse the wrapper shell pattern established by
// mountCodeScrollShells (docsMain.ts) — the inner-viewport + hk-edge-glow
// mountTableScrollShells is the other earlier shape and shares only the
// engine contract:
//
//   - the ORIGINAL element keeps its overflow mechanics — a shell only
//     wraps it in a dedicated rail host (useOverlayScrollbar's host
//     contract: a box wrapping EXACTLY the viewport — the rails read their
//     insets from it) and attaches hikari's ONE overlay scrollbar
//     (`attachOverlayScrollbars`);
//   - the native bar is hidden only under `[data-overlay="1"]`, which only
//     this upgrade sets — a no-JS page keeps its native scroller (the
//     progressive-enhancement contract; styles in docsContent.scss for the
//     two SSR surfaces and docsShell.scss for the search snippet);
//   - the viewport is keyboard-reachable (`tabIndex = 0`) with an inset
//     focus ring (an outer ring would be clipped by the enclosing card /
//     the host's own overflow);
//   - these passes run OUTSIDE a component instance (the boot pass at module
//     scope, the render hooks in ref callbacks at patch time), so
//     `useScrollScope()` returns null and `attachOverlayScrollbars`
//     registers no scope member; no `scopeRole` is passed because there is
//     no scope entry to give a role to.
//
// RECONCILE SEMANTICS — read off the three render paths, not guessed:
//
//   - the diagram card's panes re-render from the server HTML on every
//     toggle (the swap writes `innerHTML` strings into a fresh pane), so
//     this pass RECONCILES exactly like mountCodeScrollShells: handles
//     whose scroller left the DOM are detached and dropped, fresh previews
//     are wrapped and attached. The card pane's ref callback calls the pass
//     per render — docsMain runs it from BOTH panes' callbacks (the preview
//     pane's wraps its fresh preview, the source pane's keeps the
//     dead-handle prune flowing); at ref time the pane still sits inside
//     the swap's detached `.hk-dswap-item`, so the pass defers a
//     disconnected root one microtask (after the render flush has INSERTED
//     the pane) and then runs the body-scope check (mountCodeScrollShells is
//     the source pane's hook, deferred the same way);
//   - the live stage is NOT re-created: the stage is server markup, the
//     demo app mounts into it (`app.mount(stage)` in liveDemos.ts) and the
//     language/view switches only move inline `display` (applyLiveCardState)
//     — so one boot pass is enough, and the engine's ResizeObserver
//     re-reads the thumb geometry when a hidden stage is shown;
//   - the search snippet is client-rendered only (DocsSearchBox renders
//     after mount), and every search re-render replaces the snippet's
//     `innerHTML`: DocsSearchBox calls the search pass from the results list's ref
//     callback while the panel is open, so each render wraps its fresh tables
//     and retires the dead ones. The close / results-clear paths call
//     resetSearchSnippetScrollShells; HkModal's closing content hold replays
//     the results vnode (calling the function ref again), and the ref's
//     `open` guard keeps that replay from re-arming the held tables.
//
// WHY A SEPARATE MODULE (the two older shells stay in docsMain.ts):
// DocsSearchBox needs the snippet reconcile at its own render point, and
// the hydrating entry imports the page chain (docsMain → DocsPage →
// LagrangeDocsShell → DocsSearchBox) — importing docsMain from the component
// would close a module cycle. Nothing here imports the docs entry, so both
// directions stay acyclic.
import { attachOverlayScrollbars, type OverlayScrollbarHandle } from "@celestia-island/hikari";

/** One live overlay handle per upgraded scroller (the reconcile registry —
 *  HkMarkdownRenderer's `syncOverlayScrollbars` shape, the same registry
 *  mountCodeScrollShells keeps). */
interface ScrollShellHandle {
  el: HTMLElement;
  handle: OverlayScrollbarHandle;
}

const diagramPreviewHandles: ScrollShellHandle[] = [];
const liveStageHandles: ScrollShellHandle[] = [];
const searchSnippetHandles: ScrollShellHandle[] = [];

/** Registry sizes — TEST SEAMS, not public API (the codeScrollHandleCount
 *  precedent): a dead pane's entry is invisible in the DOM once its wrapper
 *  leaves the document, so only these accessors can pin the prune. */
export function diagramPreviewScrollHandleCount(): number {
  return diagramPreviewHandles.length;
}

export function liveStageScrollHandleCount(): number {
  return liveStageHandles.length;
}

export function searchSnippetScrollHandleCount(): number {
  return searchSnippetHandles.length;
}

/** Retire diagram-preview registry entries whose scroller has left the
 *  document — docsMain's card-body MutationObserver calls this after the
 *  leaving generation has been removed from the DOM (the real removal signal,
 *  not a timer), instead of leaving its handle in the registry until the next
 *  reconcile. */
export function pruneDiagramPreviewScrollHandles(): void {
  pruneDead(diagramPreviewHandles);
}

/** Drop every live snippet handle and detach its rails immediately.
 *  DocsSearchBox calls this on the panel's close / results-clear paths: the
 *  results subtree is unmounted or re-rendered without another reconcile
 *  (and the close animation's content hold serves the last render briefly), so
 *  a connected-only prune could not see it. The next open render's ref
 *  callback re-wraps the fresh tables (the ref does not re-arm while the
 *  panel is closed). */
export function resetSearchSnippetScrollShells(): void {
  for (const entry of searchSnippetHandles) entry.handle.detach();
  searchSnippetHandles.length = 0;
}

/** Detach registry entries whose scroller has left the document: the owning
 *  pane / render generation was replaced wholesale, so the handle's rails and
 *  listeners died with the detached subtree. */
function pruneDead(handles: ScrollShellHandle[]): void {
  for (let i = handles.length - 1; i >= 0; i -= 1) {
    if (!handles[i].el.isConnected) {
      handles[i].handle.detach();
      handles.splice(i, 1);
    }
  }
}

/** Wrap `el` in a rail host (or recover the host of a half-upgraded one),
 *  flip the host to `[data-overlay]`, make the scroller keyboard-reachable
 *  and attach the overlay rails to the host.
 *
 *  The half-upgrade recovery mirrors mountCodeScrollShells: a first pass can
 *  crash between the wrap and the attach (the upgrade list isolates a
 *  throw), and the next pass must re-arm the rails on the SURVIVING host —
 *  never nest a second host (MUT:scroll-shell-host-wrap: nesting one makes
 *  the per-shell "one host / one rail set" pins read two). */
function armShell(el: HTMLElement, hostClass: string, axis: "both" | "horizontal"): OverlayScrollbarHandle {
  let host = el.parentElement?.classList.contains(hostClass) ? el.parentElement : null;
  if (!host) {
    host = document.createElement("div");
    host.className = hostClass;
    el.replaceWith(host);
    host.appendChild(el);
  } else {
    // A crashed attach may have left orphan rails in the host — start
    // clean, so the re-arm below yields exactly one set. The overlay flag is
    // NOT asserted until the attach succeeds: a repeated attach crash on a
    // recovered host must not leave the native bar hidden with no rail (the
    // native bar stays visible while `[data-overlay]` is absent).
    host.removeAttribute("data-overlay");
    host.querySelectorAll(".hk-scrollbar-track").forEach((track) => track.remove());
  }
  // Keyboard-reachable scrolling, matching the table shell's viewport (a
  // bare div/pre scroller is otherwise unreachable by Tab). Set on both
  // branches: a crash between the wrap and this line leaves it unset.
  el.tabIndex = 0;
  const handle = attachOverlayScrollbars(el, { axis, host });
  // Hide the native bar only after the overlay rails are attached: the flag
  // is the "upgrade succeeded" state ([data-overlay] hides the native bar).
  // MUT:shell-half-upgrade-overlay — deleting this leaves the half-upgrade
  // fixtures' flag assertions red (fixtures construct the host without it).
  host.setAttribute("data-overlay", "1");
  return handle;
}

/**
 * Diagram preview scroll shells (the upgrade for every body
 * `.lg-diagram-preview`).
 *
 * The preview keeps its own `overflow: auto` mechanics (docsContent.scss);
 * this host only carries the rails. `axis: "both"` attaches one track per
 * axis (the vertical track carries no `data-axis`, the horizontal one does).
 * Only the horizontal axis is reachable today: the preview has no height /
 * max-height, so it grows with its content and the engine hides the vertical
 * track whenever scrollHeight == clientHeight; the vertical rail stays
 * dormant until a height cap lands.
 *
 * Two entry points drive this pass: the boot list (math cards and any card
 * that kept its server preview) and the card pane's per-render ref callback,
 * which docsMain invokes from BOTH panes (the preview pane's call wraps the
 * fresh preview box, the source pane's call keeps the dead-handle prune
 * flowing; the hydrated card's panes re-render from the server HTML on every
 * toggle, so both panes drive the reconcile). `pruneDead` drops handles whose
 * scroller has left the DOM. On the default HkDirectionalSwap path the leaving
 * generation stays connected through its CSS leave (300ms default / 150ms
 * reduced-motion, no `mode`) plus the leave rAF frames, so the ref-time prune
 * sees it alive; docsMain's card-body MutationObserver calls
 * pruneDiagramPreviewScrollHandles when Vue actually removes the leaving node
 * from the DOM (the `swap` emit is a timer — motionDuration()+40 — not the
 * removal moment). On the disabled/suppress branch (no Transition) the old
 * item unmounts synchronously in the same patch, so the observer catches it
 * too (a deferred pass can also prune it right away). The ref
 * callback runs while the pane still sits inside the swap's detached
 * `.hk-dswap-item` (Vue inserts the item only after its children mount), so
 * this pass defers a disconnected Element root one microtask — after the
 * render flush inserts the pane, still before paint — before running the
 * body-scope query below.
 */
export function mountDiagramPreviewScrollShells(root: ParentNode = document): void {
  // Ref-callback roots arrive before the swap inserts the pane (see the
  // comment above): retry once the render flush has inserted it, still
  // before paint. A root that never connects stays untouched: the body-scope
  // `closest` below would reject a detached root whose ancestor chain has no
  // `.lagrange-docs-body`, but a root detached TOGETHER WITH its
  // `.lagrange-docs-body` ancestor would still match `closest` — the guard,
  // not the scope check, is what keeps a detached tree from being scanned.
  if (typeof Element !== "undefined" && root instanceof Element && !root.isConnected) {
    queueMicrotask(() => {
      if (!root.isConnected) return;
      try {
        mountDiagramPreviewScrollShells(root);
      } catch (err) {
        // The ref-callback call's sync error boundary (Vue's
        // callWithErrorHandling) already returned when this microtask runs;
        // an attach throw escaping here would be an uncaught top-level error.
        // Isolate the whole deferred pass the way the boot upgrade list does
        // (one throwing element stops the rest of that pass; no retry loop;
        // the next reconcile re-runs it) — logged, not silent.
        console.error("docs hydration: deferred diagram-preview scroll shell failed:", err);
      }
    });
    return;
  }
  pruneDead(diagramPreviewHandles);
  for (const preview of root.querySelectorAll<HTMLElement>(".lg-diagram-preview")) {
    // Body scope: the renderer emits this class only inside the docs body.
    // Per-element `closest`, not a descendant selector, because this pass is
    // also called with a root NARROWER than the body (the preview pane's ref
    // callback passes the pane — the disconnected-root guard above defers
    // until the swap has inserted it and its ancestor chain reaches the
    // docs body) and happy-dom resolves a selector's ancestor parts inside
    // the root's subtree — `.lagrange-docs-body .lg-diagram-preview` would
    // match nothing from there (mountCodeScrollShells pins the same form).
    if (!preview.closest(".lagrange-docs-body")) continue;
    if (diagramPreviewHandles.some((entry) => entry.el === preview)) continue;
    diagramPreviewHandles.push({
      el: preview,
      handle: armShell(preview, "lagrange-docs-diagram-scroll", "both"),
    });
  }
}

/**
 * Live stage scroll shells (the boot upgrade for every body `.lg-live-stage`).
 *
 * The stage is server markup and is never replaced: `liveDemos.ts` mounts the
 * example app INTO the stage node (`app.mount(stage)` — the stage's children
 * change, the stage does not), and the language / view switches only move
 * inline `display` (`applyLiveCardState`). One boot pass is therefore all
 * this shell needs — a hidden stage (the inactive language, or the source
 * view) attaches with zero geometry and the engine's ResizeObserver
 * re-derives the thumb when it is shown. Both axes: the stage caps its
 * height at 70vh and a wide example must scroll sideways inside the card
 * instead of widening the page.
 */
export function mountLiveStageScrollShells(root: ParentNode = document): void {
  pruneDead(liveStageHandles);
  for (const stage of root.querySelectorAll<HTMLElement>(".lg-live-stage")) {
    if (!stage.closest(".lagrange-docs-body")) continue;
    if (liveStageHandles.some((entry) => entry.el === stage)) continue;
    liveStageHandles.push({
      el: stage,
      handle: armShell(stage, "lagrange-docs-live-scroll", "both"),
    });
  }
}

/**
 * Search snippet table scroll shells (the reconcile for every markdown table
 * a search hit snippet renders).
 *
 * Scope is the SNIPPET, not the whole results list: `.lagrange-docs-search-hit-
 * snippet` is the markdown window a match opens on, and only its tables are
 * horizontal scrollers that must never widen a hit card. The search surface is
 * client-rendered only (DocsSearchBox paints after its `mounted` gate), so
 * there is no pre-script state to preserve: DocsSearchBox's results-list ref
 * callback calls this pass after each render, and the table's `overflow-x`
 * lives under the shell rule (docsShell.scss) — a table that never reached
 * this pass has nothing to scroll.
 */
export function mountSearchSnippetScrollShells(root: ParentNode = document): void {
  pruneDead(searchSnippetHandles);
  // Every table in the root is inspected and the scope is a per-element
  // `closest`: the caller passes the results list (a NARROWER root than the
  // document), and happy-dom resolves ancestor parts of a selector inside
  // the root's subtree — `.lagrange-docs-search-hit-snippet table` would
  // match nothing there, while `closest` walks real ancestry for any root
  // (the mountCodeScrollShells precedent).
  for (const table of root.querySelectorAll<HTMLElement>("table")) {
    if (!table.closest(".lagrange-docs-search-hit-snippet")) continue;
    if (searchSnippetHandles.some((entry) => entry.el === table)) continue;
    searchSnippetHandles.push({
      el: table,
      handle: armShell(table, "lagrange-docs-snippet-scroll", "horizontal"),
    });
  }
}

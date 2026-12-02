/**
 * The docs shell's client-side router — phase two of the smooth-navigation
 * direction. One delegated click listener intercepts same-origin document
 * links, fetches the target page, and swaps the two stateful nodes —
 * `#lagrange-page-data` (the payload the Vue shell re-reads) and `#app`'s
 * markup — under `history.pushState`; `popstate` runs the same path with
 * push disabled. The Vue app for the outgoing page is unmounted by the
 * shell's handoff BEFORE the markup is replaced; a fresh app mounts in the
 * rerun. Stale fetches lose to a monotonic sequence counter, and ANY
 * failure falls back to a full browser navigation — soft navigation is an
 * optimization, never a correctness dependency.
 */

let installed = false;
let navSeq = 0;
// The shell's handoff, registered by installClientRouter. ONLY navigateTo
// reads it: the click and popstate listeners close over their own
// `callbacks` argument, so this module-level copy exists so programmatic
// navigations (the sidebar's go(), the locale picker) can reach the same
// pipeline without threading the object through every call site.
let registeredCallbacks: {
  unmountPage: () => void;
  rerun: () => Promise<void>;
} | null = null;

export function installClientRouter(callbacks: {
  unmountPage: () => void;
  rerun: () => Promise<void>;
}): void {
  if (installed) return;
  installed = true;
  registeredCallbacks = callbacks;

  document.addEventListener("click", (event) => {
    if (event.defaultPrevented) return;
    if (event.button !== 0) return;
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const target = event.target as HTMLElement | null;
    const anchor = target?.closest?.("a");
    if (!anchor) return;
    if (!isSoftNavigable(anchor)) return;
    event.preventDefault();
    void navigate(anchor.href, { push: true, callbacks });
  });

  // Deliberate constraints: entries carry no state (pushState stores an
  // empty object), so scroll restoration relies on the browser's
  // scrollRestoration and per-entry payloads are out of scope for this
  // router.
  window.addEventListener("popstate", () => {
    void navigate(location.href, { push: false, callbacks });
  });
}

/** Same-origin document-page hrefs only: html under the site. */
function isSoftNavigable(anchor: HTMLAnchorElement): boolean {
  const href = anchor.getAttribute("href");
  if (!href || href.startsWith("#")) return false;
  if (anchor.target && anchor.target !== "_self") return false;
  if (anchor.hasAttribute("download")) return false;
  try {
    const url = new URL(anchor.href, location.href);
    if (url.origin !== location.origin) return false;
    // In-page anchors and the current page never need a fetch.
    if (
      url.pathname === location.pathname &&
      url.search === location.search &&
      url.hash
    )
      return false;
    if (!url.pathname.endsWith(".html")) return false;
    return true;
  } catch {
    return false;
  }
}

/**
 * Programmatic soft navigation to a same-origin document URL — the entry
 * the shell's own navigation (sidebar go(), locale picker) uses instead of
 * `window.location.assign`. Resolves when the new page is rendered; any
 * fetch/parse failure falls back to a full navigation (the old page is
 * still live at that point). Throws never escape: failures land as full
 * navigations by design.
 */
export async function navigateTo(href: string): Promise<void> {
  if (!registeredCallbacks) {
    // The shell has not booted yet — ride the plain navigation.
    location.assign(href);
    return;
  }
  await navigate(href, { push: true, callbacks: registeredCallbacks });
}

async function navigate(
  href: string,
  options: {
    push: boolean;
    callbacks: { unmountPage: () => void; rerun: () => Promise<void> };
  },
): Promise<void> {
  const seq = ++navSeq;
  const { push, callbacks } = options;

  // Gate: programmatic callers must pass soft-navigable URLs too — a
  // passthrough shape (external, non-html) rides the plain navigation
  // instead of being fetched-and-swapped (the same contract the click
  // path enforces at its own gate).
  try {
    const url = new URL(href, location.href);
    if (url.origin !== location.origin || !url.pathname.endsWith(".html")) {
      location.assign(href);
      return;
    }
  } catch {
    location.assign(href);
    return;
  }

  // Phase 1 — fetch and parse. Any failure here means the OLD page is
  // still live: fall back to the plain MPA navigation (soft navigation is
  // an optimization, never a correctness dependency).
  let payload: string;
  let markup: string;
  try {
    const response = await fetch(href, { headers: { accept: "text/html" } });
    if (!response.ok) throw new Error(`soft navigation fetch: ${response.status}`);
    const html = await response.text();
    if (seq !== navSeq) return;
    const doc = new DOMParser().parseFromString(html, "text/html");
    const data = doc.getElementById("lagrange-page-data")?.textContent;
    const body = doc.getElementById("app")?.innerHTML;
    if (data === null || data === undefined || body === undefined) {
      throw new Error("soft navigation: fetched page is missing the app payload");
    }
    payload = data;
    markup = body;
  } catch (err) {
    if (seq !== navSeq) {
      // A superseded navigation's failure is dropped (the newer one owns the
      // outcome) — but not silently: this is the one path whose whole job is
      // to rescue a failed load, so a 3am debugger must see that it fired
      // and why it stood down.
      console.warn("docs soft navigation: superseded navigation failed, dropping:", err);
      return;
    }
    console.error("docs soft navigation: fetch/parse failed, full navigation:", err);
    location.href = href;
    return;
  }
  if (seq !== navSeq) return;

  // Phase 2 — commit. From here the old page is being replaced ON PURPOSE:
  // a swap-phase error is logged, never re-navigated (re-navigating would
  // white-flash the reader back to the old page — the artifact this
  // router exists to remove).
  callbacks.unmountPage();
  // The ONE swap. Guarded and never throws: it runs AFTER unmountPage, so
  // a throw here would abandon the reader on an unmounted page (and escape
  // as an unhandled rejection, since callers fire-and-forget). A missing
  // `#app` (deploy window: a cached page naming a swapped-out shell) is
  // the realistic trigger.
  const swap = (): boolean => {
    try {
      const dataNode = document.getElementById("lagrange-page-data");
      const appNode = document.getElementById("app");
      if (!appNode) {
        // A missing shell is the deploy-window shape: the markup on screen
        // cannot be hydrated any more. Do NOT swallow this — a silent
        // "swapped" page whose URL moved is a dead end (the boot watcher's
        // 12s self-heal never fires because the new page never sets its
        // boot flag). Report the failure so the caller can fall back.
        console.error("docs soft navigation: #app is gone (deploy window?)");
        return false;
      }
      if (dataNode) dataNode.textContent = payload;
      appNode.innerHTML = markup;
      // Scroll handling: fresh navigations land at the top; back/forward
      // entries restore their own scroll through the browser's
      // scrollRestoration (history entries pushed by this router carry no
      // state — a deliberate constraint, see the popstate note below).
      if (push) window.scrollTo(0, 0);
      return true;
    } catch (err) {
      console.error("docs soft navigation: swap failed:", err);
      return false;
    }
  };
  // ORDERING IS LOAD-BEARING (review round 8, verified in Chromium):
  // `rerun` hydrates `#app` in-place (a hydrate-mode mount that TRUSTS the
  // existing markup). Under a View Transition the update callback is
  // deferred, so awaiting its `updateCallbackDone` BEFORE history/rerun is
  // what guarantees the new markup is on screen when the shell mounts —
  // otherwise the shell hydrates the OLD page's DOM and the committed page
  // is a dead, non-interactive document (content swapped visually, nothing
  // wired: strictly worse than the white flash this router removes).
  const documentWithVT = document as Document & {
    startViewTransition?: (cb: () => void) => {
      updateCallbackDone: Promise<void>;
    };
  };
  if (typeof documentWithVT.startViewTransition === "function") {
    try {
      await documentWithVT.startViewTransition(() => {
        swap();
      }).updateCallbackDone;
    } catch (err) {
      // `updateCallbackDone` rejected (the update callback threw). The
      // outgoing app is already unmounted, so the page must not be left
      // blank: retry the swap once, and if that also fails, hand over to a
      // plain navigation (the honest exit — the target page's boot watcher
      // then runs its own recovery window).
      console.error("docs soft navigation: view transition failed, swapping directly:", err);
      if (!swap()) {
        location.assign(href);
        return;
      }
    }
  } else if (!swap()) {
    // No View Transition and the swap could not land: fall back rather than
    // leave the reader on an unmounted, unwired page.
    location.assign(href);
    return;
  }

  if (push) history.pushState({}, "", href);
  try {
    await callbacks.rerun();
  } catch (err) {
    // The page is already swapped; a rerun failure must not re-navigate.
    console.error("docs soft navigation: rerun failed:", err);
  }
}

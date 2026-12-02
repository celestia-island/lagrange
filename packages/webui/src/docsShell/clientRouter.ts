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

export function installClientRouter(callbacks: {
  unmountPage: () => void;
  rerun: () => Promise<void>;
}): void {
  if (installed) return;
  installed = true;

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

async function navigate(
  href: string,
  options: {
    push: boolean;
    callbacks: { unmountPage: () => void; rerun: () => Promise<void> };
  },
): Promise<void> {
  const seq = ++navSeq;
  const { push, callbacks } = options;
  try {
    const response = await fetch(href, { headers: { accept: "text/html" } });
    if (!response.ok) throw new Error(`soft navigation fetch: ${response.status}`);
    const html = await response.text();
    if (seq !== navSeq) return;

    const doc = new DOMParser().parseFromString(html, "text/html");
    const payload = doc.getElementById("lagrange-page-data")?.textContent;
    const markup = doc.getElementById("app")?.innerHTML;
    if (payload === null || payload === undefined || markup === undefined) {
      throw new Error("soft navigation: fetched page is missing the app payload");
    }
    if (seq !== navSeq) return;

    // Unmount happens synchronously after the seq check above (no await in
    // between), so a newer navigation cannot slip in past this point — it
    // would have already short-circuited THIS navigation before touching
    // the live app.
    callbacks.unmountPage();

    const swap = (): void => {
      document.getElementById("lagrange-page-data")!.textContent = payload;
      document.getElementById("app")!.innerHTML = markup;
      window.scrollTo(0, 0);
    };
    // A browser with View Transitions runs the swap inside it (the same
    // cross-fade phase one ships for cross-document navigations); without
    // one the swap is still instant — the white gap is gone either way.
    const documentWithVT = document as Document & {
      startViewTransition?: (cb: () => void) => unknown;
    };
    if (typeof documentWithVT.startViewTransition === "function") {
      documentWithVT.startViewTransition(() => {
        swap();
      });
    } else {
      swap();
    }

    if (push) history.pushState({}, "", href);
    await callbacks.rerun();
  } catch {
    // Stale navigation lost the race to a newer one: silently drop.
    if (seq !== navSeq) return;
    // Soft navigation is an optimization, never a correctness dependency:
    // any failure falls back to the plain MPA navigation the site shipped
    // with.
    location.href = href;
  }
}

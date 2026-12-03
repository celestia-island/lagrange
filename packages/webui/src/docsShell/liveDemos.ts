// Live example cards on the client (SPEC §3.3): the engine renders each
// `hikari` demo pair as a card whose STATE IS ITS ATTRIBUTES —
// `data-live-active` names the language, `data-view` the pane — and the SSR
// step fills the TSX stage with the example's server-rendered markup.
//
// This module is the interactive half:
//
//   - `mountLiveDemos` swaps each TSX stage's static markup for a live Vue
//     app the moment the stage scrolls into view, through the SAME host
//     factory the render used (`demoHost.ts`), so nothing visibly changes
//     except that the example now answers clicks;
//   - every mounted app is registered and ALL of them are unmounted by
//     `unmountLiveDemos` when the soft-navigation router hands the page over
//     — a leaked example keeps its timers, observers and raised overlays
//     alive against a detached tree;
//   - the card's two switches (language, pane) and its copy button flip the
//     attributes and the per-language stage / source / raw nodes follow.
//
// WHY ATTRIBUTES AND NOT INLINE STYLES: the engine hides the inactive
// panes with inline `display:none` so a no-JS reader sees exactly one
// preview. A switch must therefore only ever MOVE that inline style between
// siblings — a stylesheet rule alone could not undo it, and leaving it on
// the node the reader just switched to would show an empty card.
import { useI18n } from "@celestia-island/hikari";
import { demoLoaders } from "./demos.generated";
import { createDemoHost } from "./demoHost";

/** A mounted example app. Registered so the page handoff can tear it down. */
export interface LiveDemoApp {
  tsxKey: string;
  unmount: () => void;
}

/** Test seam, mirroring `diagramSubAppCount`: the registry is module state
 *  and its growth is invisible in the DOM after a soft navigation detaches
 *  the tree, so only this accessor can pin that the handoff empties it. */
let liveDemos: LiveDemoApp[] = [];

export function liveDemoCount(): number {
  return liveDemos.length;
}

/** Unmount every example this page mounted. Idempotent. */
export function unmountLiveDemos(): void {
  for (const demo of liveDemos) {
    try {
      demo.unmount();
    } catch (err) {
      console.error(`docs hydration: live demo ${demo.tsxKey} teardown failed:`, err);
    }
  }
  liveDemos = [];
}

/** Options the boot path owns and the tests need to steer. */
export interface MountLiveDemosOptions {
  /** Language of the current page — the locale each example renders in. */
  lang: string;
  /** The loaders to resolve `data-live-tsx` keys against. Defaults to the
   *  generated registry; a test passes its own to avoid the build step. */
  loaders?: Readonly<Record<string, () => Promise<{ default: unknown }>>>;
  /** `false` mounts every stage at once instead of waiting for it to
   *  scroll into view. The observer itself is created either way. */
  lazy?: boolean;
}

/** The document language a `data-live-tsx` stage should mount under. The
 *  page payload names it; a card can only ever be on one page. */
function pageLang(): string {
  return document.documentElement.lang || "en";
}

/** Mount one stage: load, build the app with the shared factory, swap the
 *  server-rendered children for the live tree, register for teardown. */
async function mountStage(
  stage: HTMLElement,
  tsxKey: string,
  lang: string,
  loaders: MountLiveDemosOptions["loaders"],
): Promise<void> {
  if (stage.dataset.liveMounted === "1") return;
  stage.dataset.liveMounted = "1";
  const loader = loaders?.[tsxKey];
  if (!loader) {
    // The build gate refused a key the registry does not hold, so this is a
    // stale cached page naming a bundle that no longer carries the example.
    // Say it and leave the server-rendered markup in place.
    console.error(`docs hydration: live demo ${tsxKey} is not in the demo registry`);
    return;
  }
  try {
    const module = await loader();
    const demo: unknown = module.default;
    if (typeof demo !== "function" && (typeof demo !== "object" || demo === null)) {
      throw new Error("the example does not default-export a Vue component");
    }
    const app = await createDemoHost(demo as never, { tsxKey, lang, ssr: false });
    // The app REPLACES the stage's children: the server-rendered example was
    // the same component, so the swap is invisible — but it must not stack
    // a second copy under the first.
    stage.replaceChildren();
    app.mount(stage);
    liveDemos.push({ tsxKey, unmount: () => app.unmount() });
  } catch (err) {
    console.error(`docs hydration: live demo ${tsxKey} failed to mount:`, err);
  }
}

/** Wire every TSX stage on the page. Idempotent per stage
 *  (`data-live-mounted`). Stages mount when they enter the viewport; a
 *  stage already in view mounts at once. */
export function mountLiveDemos(opts: MountLiveDemosOptions): void {
  const lang = opts.lang || pageLang();
  const loaders = opts.loaders ?? demoLoaders;
  const stages = document.querySelectorAll<HTMLElement>("[data-live-tsx]");
  if (stages.length === 0) return;

  if (opts.lazy === false || typeof IntersectionObserver === "undefined") {
    for (const stage of stages) {
      void mountStage(stage, stage.dataset.liveTsx!, lang, loaders);
    }
    return;
  }

  // The observer is an OPTIMIZATION, never the only path to a live example.
  // A stage that is already in view when the page boots (and every stage on
  // a short page) must not wait for a scroll that never comes, and a host
  // whose observer never calls back (a print context, an embedded WebView, a
  // test DOM) would otherwise leave the whole page static with nothing in the
  // console to say why. So: observe, and ALSO mount what is in view now, and
  // arm one late pass for anything still waiting.
  const inView = (stage: HTMLElement): boolean => {
    const rect = stage.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return true;
    const margin = 200;
    return rect.top < window.innerHeight + margin && rect.bottom > -margin;
  };
  const pending = new Set<HTMLElement>();
  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const stage = entry.target as HTMLElement;
        pending.delete(stage);
        observer.unobserve(stage);
        void mountStage(stage, stage.dataset.liveTsx!, lang, loaders);
      }
    },
    { rootMargin: "200px 0px" },
  );
  for (const stage of stages) {
    if (inView(stage)) {
      void mountStage(stage, stage.dataset.liveTsx!, lang, loaders);
      continue;
    }
    pending.add(stage);
    observer.observe(stage);
  }
  if (pending.size === 0) return;
  // A host whose observer never calls back (a test DOM, an embedded WebView,
  // a print context) would leave whatever is still waiting static forever,
  // with nothing to say why. Once the layout has had a moment to settle,
  // mount the rest: a late example is better than one that never arrives.
  window.setTimeout(() => {
    for (const stage of pending) {
      observer.unobserve(stage);
      void mountStage(stage, stage.dataset.liveTsx!, lang, loaders);
    }
    pending.clear();
  }, 300);
}

/** Apply a card's (view, language) pair to its stage / source / raw nodes.
 *  The engine's inline `display:none` is moved, never fought. */
function applyCard(card: HTMLElement): void {
  const lang = card.dataset.liveActive ?? "tsx";
  const view = card.dataset.view ?? "preview";
  for (const node of card.querySelectorAll<HTMLElement>("[data-lang-group]")) {
    const inLanguage = node.dataset.langGroup === lang;
    // Each pane belongs to exactly one view: a stage to preview, a source
    // block to source. The raw panes are never shown — the copy button reads
    // them — so they stay hidden whatever the view.
    const ownsView =
      (view === "preview" && node.classList.contains("lg-live-stage")) ||
      (view === "source" && node.classList.contains("lg-live-src"));
    node.style.display = inLanguage && ownsView ? "" : "none";
  }
  // The engine's own wrappers follow the view.
  const source = card.querySelector<HTMLElement>(".lg-live-source");
  if (source) source.style.display = view === "source" ? "" : "none";
  const preview = card.querySelector<HTMLElement>(".lg-live-preview");
  if (preview) preview.style.display = view === "preview" ? "" : "none";
}

/** Read the card's current language from its attribute. */
export function activeLiveLanguage(card: HTMLElement): "tsx" | "rust" {
  return card.dataset.liveActive === "rust" ? "rust" : "tsx";
}

/** The raw source a card's copy button should put on the clipboard: the
 *  ACTIVE language's, so a reader who switched to Rust copies Rust. */
export function liveRawSource(card: HTMLElement): string | null {
  const lang = activeLiveLanguage(card);
  for (const raw of card.querySelectorAll<HTMLElement>(".lg-live-raw[data-lang-group]")) {
    if (raw.dataset.langGroup === lang) return raw.textContent;
  }
  return null;
}

/** One delegated listener for every card's switches. */
function onCardClick(event: Event): void {
  const target = event.target as HTMLElement | null;
  const card = target?.closest?.(".lg-live") as HTMLElement | null;
  if (!card) return;
  const trigger = target!.closest<HTMLElement>("[data-lang]");
  if (trigger) {
    card.dataset.liveActive = trigger.dataset.lang ?? "tsx";
    for (const peer of card.querySelectorAll<HTMLElement>("[data-lang]")) {
      const active = peer.dataset.lang === card.dataset.liveActive;
      peer.setAttribute("aria-pressed", active ? "true" : "false");
      peer.classList.toggle("active", active);
    }
    applyCard(card);
    return;
  }
  const pane = target!.closest<HTMLElement>("[data-pane]");
  if (pane) {
    card.dataset.view = pane.dataset.pane === "source" ? "source" : "preview";
    applyCard(card);
  }
}

let cardSwitchesInstalled = false;

/** The card chrome's delegated handlers. Installed once per document. */
export function installLiveCardSwitches(): void {
  if (cardSwitchesInstalled) return;
  cardSwitchesInstalled = true;
  document.addEventListener("click", onCardClick);
}

/** Re-label the card chrome the engine renders in English (the build has
 *  no locale): the copy button's name and the "unavailable" notice. */
export function localizeLiveChrome(): void {
  const { t } = useI18n();
  const copy = t("lagrange::docs.copyCode", "Copy code");
  for (const btn of document.querySelectorAll<HTMLElement>(".lg-live-actions .hk-icon-button")) {
    btn.setAttribute("title", copy);
    btn.setAttribute("aria-label", copy);
  }
  const unavailable = t("lagrange::docs.liveUnavailable", "Live preview unavailable for this example.");
  for (const node of document.querySelectorAll<HTMLElement>(".lg-live-unavailable")) {
    node.textContent = unavailable;
  }
}

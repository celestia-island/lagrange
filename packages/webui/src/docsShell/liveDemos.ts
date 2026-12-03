// Live example cards on the client (SPEC §3.3): the engine renders each
// `hikari` demo pair as a card whose STATE IS ITS ATTRIBUTES —
// `data-live-active` names the language, `data-view` the pane — and the SSR
// step fills the TSX stage with the example's server-rendered markup.
//
// This module owns the two moving halves of that card on the client:
//
//   - THE DEMO — `mountLiveDemos` swaps a TSX stage's static markup for a
//     live Vue app when the stage scrolls into view, through the SAME host
//     factory the render used (`demoHost.ts`), so nothing visibly changes
//     except that the example now answers clicks. LAZY on purpose: a long
//     page carries dozens of examples and mounting them all at boot would
//     run every one of their setups before the reader reaches the second.
//     Every mounted app is registered and ALL of them are unmounted by
//     `unmountLiveDemos` when the soft-navigation router hands the page
//     over — a leaked example keeps its timers, observers and raised
//     overlays alive against a detached tree.
//
//   - THE CARD'S STATE — `applyLiveCardState` is the one writer of a card's
//     (language, view) pair: the two attributes, and the visibility of every
//     stage / source / raw node. The two segmented controls that drive it
//     are live `HkTabs` sub-apps mounted by docsMain.ts (the same swap the
//     diagram card does); this module keeps the pure DOM half so it can be
//     pinned on its own.
//
// WHY INLINE STYLES: the engine hides the inactive panes with inline
// `display:none` so a no-JS reader sees exactly one preview. A switch must
// therefore only ever MOVE that inline style between siblings — a stylesheet
// rule alone could not undo it, and leaving it on the node the reader just
// switched to would show an empty card. The body (stages, sources, raws) is
// never re-parented into Vue: a TSX stage hosts a separate app mounted
// imperatively, and a Vue-owned copy of the stage would drop it.
import { useI18n } from "@celestia-island/hikari";
import { demoLoaders } from "./demos.generated";
import { createDemoHost } from "./demoHost";

/** The two languages an example card can show. */
export type LiveLang = "tsx" | "rust";
/** The two panes: the rendered example, or its highlighted source. */
export type LiveView = "preview" | "source";

export interface LiveCardState {
  lang: LiveLang;
  view: LiveView;
}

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

/** The only view a card may be in. Anything else — a stray value on an old
 *  cached page, a hand-edited attribute — is a preview. */
export function normalizeLiveView(value: string | null | undefined): LiveView {
  return value === "source" ? "source" : "preview";
}

/** Read the card's state off its attributes (the engine's no-JS baseline). */
export function readLiveState(card: HTMLElement): LiveCardState {
  return {
    lang: card.dataset.liveActive === "rust" ? "rust" : "tsx",
    view: normalizeLiveView(card.dataset.view),
  };
}

/**
 * Write a card's (language, view) pair where everything else reads it: the
 * two attributes, and the visibility of every node in the card.
 *
 *   - preview view: the preview pane shows the ACTIVE language's stage, the
 *     source pane is hidden;
 *   - source view: the preview pane is hidden, the source pane shows the
 *     active language's source block;
 *   - the raw `<pre>`s are copy payloads only and never show.
 *
 * The view is normalised and WRITTEN BACK: an attribute holding anything
 * but `preview` / `source` becomes `preview` on the card itself, so the
 * copy handler, the pills and the panes can never disagree about it.
 */
export function applyLiveCardState(card: HTMLElement, state: LiveCardState): void {
  const view = normalizeLiveView(state.view);
  const lang: LiveLang = state.lang === "rust" ? "rust" : "tsx";
  card.dataset.liveActive = lang;
  card.dataset.view = view;
  const source = view === "source";
  for (const pane of card.querySelectorAll<HTMLElement>(".lg-live-preview")) {
    pane.style.display = source ? "none" : "";
  }
  for (const pane of card.querySelectorAll<HTMLElement>(".lg-live-source")) {
    pane.style.display = source ? "" : "none";
  }
  for (const node of card.querySelectorAll<HTMLElement>("[data-lang-group]")) {
    // Each pane belongs to exactly one view: a stage to preview, a source
    // block to source. The raw panes are never shown.
    const ownsView = node.classList.contains("lg-live-stage")
      ? !source
      : node.classList.contains("lg-live-src")
        ? source
        : false;
    node.style.display = node.dataset.langGroup === lang && ownsView ? "" : "none";
  }
}

/** Read the card's current language from its attribute. */
export function activeLiveLanguage(card: HTMLElement): LiveLang {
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

/** Re-label the card chrome the engine renders in English (the build has
 *  no locale): the copy button's name and the "unavailable" notice. The
 *  two pills are re-created as live components with localized labels. */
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

/** Options the boot path owns and the tests need to steer. */
export interface MountLiveDemosOptions {
  /** Language of the current page — the locale each example renders in. */
  lang?: string;
  /** The loaders to resolve `data-live-tsx` keys against. Defaults to the
   *  generated registry; a test passes its own to avoid the build step. */
  loaders?: Readonly<Record<string, () => Promise<{ default: unknown }>>>;
  /** `false` mounts every stage at once instead of waiting for it to
   *  scroll into view. */
  lazy?: boolean;
  /** How long a silent observer gets before it is presumed dead
   *  (tests shorten it). */
  graceMs?: number;
}

/** How long an IntersectionObserver that has not called back once gets
 *  before the shell presumes it never will. A live one reports every
 *  observed target on its first rendering opportunity — milliseconds. */
const DEAD_OBSERVER_GRACE_MS = 300;

/** The document language a `data-live-tsx` stage should mount under. The
 *  page payload names it (the boot path passes it); a card can only ever be
 *  on one page. */
function pageLang(): string {
  return document.documentElement.lang || "en";
}

/** Does the stage still carry its SSR anchor? The anchor goes when the SSR
 *  lane rendered the example; a stage that still has it holds only the
 *  engine's no-JS fallback copy. */
function stageHasAnchor(stage: HTMLElement): boolean {
  for (const node of stage.childNodes) {
    if (node.nodeType === Node.COMMENT_NODE && (node.nodeValue ?? "").startsWith("lg-live-tsx:")) {
      return true;
    }
  }
  return false;
}

/** Replace a stage's content with the localized "unavailable" note — the
 *  same class the engine uses for a missing Rust snapshot, so one style
 *  rule covers both. */
function showDemoUnavailable(stage: HTMLElement): void {
  const note = document.createElement("div");
  note.className = "lg-live-unavailable";
  note.textContent = useI18n().t("lagrange::docs.liveUnavailable", "Live preview unavailable for this example.");
  stage.replaceChildren(note);
}

function isComponent(value: unknown): boolean {
  return typeof value === "function" || (typeof value === "object" && value !== null);
}

/** Everything one `mountLiveDemos` call keeps alive between calls. */
interface LazyRun {
  observer: IntersectionObserver;
  timer: number | null;
  frame: number | null;
  pending: Set<HTMLElement>;
  /** Callbacks the observer has delivered so far. Zero after the grace
   *  period = it is not going to. */
  callbacks: number;
  onVisibility: (() => void) | null;
}

let lazy: LazyRun | null = null;
/** Bumped by every teardown: a chunk still in flight when the page moves
 *  on must not mount afterwards. */
let epoch = 0;

function isDocumentHidden(): boolean {
  // A prerendered or background document runs no rendering steps: neither
  // observers nor animation frames report from inside one.
  return (
    document.visibilityState === "hidden" ||
    (document as { prerendering?: boolean }).prerendering === true
  );
}

/** Stop everything a lazy run still has pending: the observer, the grace
 *  timer, the frame it was waiting for, its visibility listener. After
 *  this no stage of that run can mount. */
function disposeLazy(): void {
  const run = lazy;
  lazy = null;
  if (!run) return;
  run.observer.disconnect();
  if (run.timer !== null) window.clearTimeout(run.timer);
  if (run.frame !== null) window.cancelAnimationFrame(run.frame);
  if (run.onVisibility !== null) document.removeEventListener("visibilitychange", run.onVisibility);
  run.pending.clear();
}

/** Unmount every example this page mounted and make sure nothing the page
 *  had in flight mounts after it. Idempotent. */
export function unmountLiveDemos(): void {
  epoch += 1;
  disposeLazy();
  for (const demo of liveDemos) {
    try {
      demo.unmount();
    } catch (err) {
      console.error(`docs hydration: live demo ${demo.tsxKey} teardown failed:`, err);
    }
  }
  liveDemos = [];
}

/** A mount that cannot complete: say why, and decide what the reader sees.
 *  A stage the SSR lane rendered keeps that static example (it only lacks
 *  interactivity); one that still holds the engine's "needs JavaScript"
 *  copy gets the localized note instead — that sentence is not true here. */
function failMount(stage: HTMLElement, tsxKey: string, err: unknown, alive: () => boolean): void {
  if (!alive()) return;
  console.error(`docs hydration: live demo ${tsxKey} failed to mount:`, err);
  // The localized note replaces only a stage that still holds the engine's
  // fallback copy. A stage the SSR lane RENDERED — the half-swap case: an
  // anchor that survived a bounded replacement beside real markup — keeps
  // its example: swapping real markup for the note would tell the reader an
  // example is unavailable that they can see rendered (R8, 2026-12-03).
  if (stageHasAnchor(stage) && !stage.querySelector(".lg-live-demo")) {
    showDemoUnavailable(stage);
  }
}

/** Mount one stage: load, build the app with the shared factory, swap the
 *  server-rendered children for the live tree, register for teardown. */
async function mountStage(
  stage: HTMLElement,
  tsxKey: string,
  lang: string,
  loaders: MountLiveDemosOptions["loaders"],
  myEpoch: number,
): Promise<void> {
  if (stage.dataset.liveMounted === "1") return;
  stage.dataset.liveMounted = "1";
  // The reader may have navigated away while this stage was loading: a
  // stage that is no longer in the document, or belongs to a swept page,
  // must not grow an app — it would never be torn down.
  const alive = (): boolean => myEpoch === epoch && stage.isConnected;
  const loader = loaders?.[tsxKey];
  if (!loader) {
    failMount(stage, tsxKey, new Error("not in the demo registry"), alive);
    return;
  }
  let module: { default?: unknown };
  try {
    module = (await loader()) as { default?: unknown };
  } catch (err) {
    failMount(stage, tsxKey, err, alive);
    return;
  }
  if (!alive()) return;
  const demo = module?.default;
  if (!isComponent(demo)) {
    failMount(stage, tsxKey, new Error("the example does not default-export a Vue component"), alive);
    return;
  }
  const app = await createDemoHost(demo as never, { tsxKey, lang, ssr: false });
  if (!alive()) return;
  // `mount` clears the container: the server-rendered example gives way to
  // the live app in the same task — no frame shows an empty stage.
  app.mount(stage);
  liveDemos.push({ tsxKey, unmount: () => app.unmount() });
}

/** Once the grace period is up, mount whatever is still waiting — but only
 *  if the observer has provably never called back, and only while the
 *  document is actually rendering. */
function armDeadObserverFallback(
  run: LazyRun,
  lang: string,
  loaders: NonNullable<MountLiveDemosOptions["loaders"]>,
  myEpoch: number,
  graceMs: number,
): void {
  const mountWaiting = (): void => {
    const waiting = [...run.pending];
    run.pending.clear();
    for (const stage of waiting) {
      run.observer.unobserve(stage);
      void mountStage(stage, stage.dataset.liveTsx ?? "", lang, loaders, myEpoch);
    }
  };
  const decide = (): void => {
    run.frame = null;
    if (lazy !== run) return;
    // A live observer stays the only path, for good: it will report each
    // stage when the reader reaches it.
    if (run.callbacks > 0 || run.pending.size === 0) return;
    if (isDocumentHidden()) {
      // Hidden or prerendering: nothing reports from in here. Try again
      // once the document is on screen.
      run.onVisibility = () => {
        document.removeEventListener("visibilitychange", run.onVisibility as () => void);
        run.onVisibility = null;
        armDeadObserverFallback(run, lang, loaders, myEpoch, graceMs);
      };
      document.addEventListener("visibilitychange", run.onVisibility);
      return;
    }
    mountWaiting();
  };
  run.timer = window.setTimeout(() => {
    run.timer = null;
    if (lazy !== run) return;
    // The observer delivers its first notification in the rendering steps
    // of the next frame, AFTER that frame's animation callbacks: one frame
    // would read zero too early, two never do.
    run.frame = window.requestAnimationFrame(() => {
      run.frame = window.requestAnimationFrame(decide);
    });
  }, graceMs);
}

/**
 * Register every TSX stage on the page for lazy mounting.
 *
 * The observer is the rule and the ONLY path while it works: a stage mounts
 * when it enters the viewport (plus a margin, so the chunk is usually in by
 * the time the reader reaches it). A stage that is not laid out — a card
 * sitting on its source view, an example inside a closed drawer — has no
 * box to intersect yet and simply waits; the observer reports it the moment
 * it is rendered.
 *
 * The exception is an observer that never calls back at all (an embedded
 * WebView, a print context): after a grace period, and only while the
 * document is visible, what is still waiting mounts. As soon as the
 * observer has delivered ONE callback that fallback is off for good.
 * Without an `IntersectionObserver` at all, everything mounts at once.
 */
export function mountLiveDemos(opts: MountLiveDemosOptions = {}): void {
  const lang = opts.lang || pageLang();
  const loaders = opts.loaders ?? demoLoaders;
  // Scoped to cards: the attribute is the engine's stage hook and only a
  // card's stage is mountable — a document-wide match would adopt a stage
  // that belongs to no card if a producer ever emits one outside.
  const stages = document.querySelectorAll<HTMLElement>(".lg-live [data-live-tsx]");
  if (stages.length === 0) return;

  if (opts.lazy === false || typeof IntersectionObserver === "undefined") {
    for (const stage of stages) {
      void mountStage(stage, stage.dataset.liveTsx ?? "", lang, loaders, epoch);
    }
    return;
  }

  // A second call on the same page starts a clean run.
  disposeLazy();
  const myEpoch = epoch;
  const run: LazyRun = { observer: null as unknown as IntersectionObserver, timer: null, frame: null, pending: new Set(), callbacks: 0, onVisibility: null };
  lazy = run;
  run.observer = new IntersectionObserver(
    (entries, observer) => {
      if (lazy !== run) return; // a swept run's late callback is inert
      run.callbacks += 1;
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const stage = entry.target as HTMLElement;
        run.pending.delete(stage);
        observer.unobserve(stage);
        void mountStage(stage, stage.dataset.liveTsx ?? "", lang, loaders, myEpoch);
      }
    },
    // Start the chunk slightly before the stage is on screen.
    { rootMargin: "200px 0px" },
  );
  for (const stage of stages) {
    run.pending.add(stage);
    run.observer.observe(stage);
  }
  armDeadObserverFallback(run, lang, loaders, myEpoch, opts.graceMs ?? DEAD_OBSERVER_GRACE_MS);
}

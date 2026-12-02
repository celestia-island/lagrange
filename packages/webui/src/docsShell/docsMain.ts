// Docs-site hydration entry. The SSR lane (scripts/ssr-docs.ts) emits the full
// shell + body as static HTML; this script hydrates the Vue shell over
// it and upgrades the body's interactive blocks through the
// hikari/tairitsu system:
//
//   - mermaid fences render through HkMermaidDiagram + hikari's
//     first-party pest parser engine (`@celestia-island/hikari/mermaid`,
//     registered on the hkMermaidParser global both read) — the vendored
//     mermaid.js is GONE from this lane;
//   - KaTeX math keeps its vendored runtime for now (the template only
//     pulls it on pages that need it) — its render loop is ported here
//     from the legacy diagram.js;
//   - the preview/source segmented toggle rides a delegated listener,
//     the same semantics the legacy runtime had.
import { Fragment, computed, createApp, createSSRApp, h, onMounted, ref, type App } from "vue";
import {
  attachOverlayScrollbars,
  HkDirectionalSwap,
  HkMermaidDiagram,
  HkTabs,
  initTheme,
  installHkTouchHintBridge,
  installHkTooltipBridge,
  useClipboardWithToast,
  useI18n,
  useToast,
  type SwapDirection,
} from "@celestia-island/hikari";
import { mermaidParser } from "@celestia-island/hikari/mermaid";
import "@celestia-island/hikari/styles";
// The table scroll shells mount hikari's edge-glow PAINTER markup
// (hk-edge-glow bands) imperatively; the painter's sheet ships only with
// the component module, which no docs page mounts. Import the sheet for
// its classes — a re-USE of hikari's one painter, not a second painter.
import "@celestia-island/hikari/components/HkEdgeGlow.scss"; // exports-map: ./components/* → src/components/*
// Pre-hydration theme vars (hikari#1546): the static stock-preset sheet,
// bundled into docsMain css so the SSR <head> link carries it before any
// JS. The inline bootstrap in template.ts sets data-theme/data-mode; this
// sheet supplies the colors those attributes select.
import "@celestia-island/hikari/styles/theme-vars.css";
import { DocsPage } from "./DocsPage";
// The family soft-navigation context (hikari) — the docs shell holds only
// the host halves (which nodes carry payload/markup); the interception
// gate, the View-Transition commit ordering, and the fallback ladder are
// upstream. See hikari docs/<locale>/design/soft-navigation.md.
import { installSoftNavigation } from "@celestia-island/hikari/runtime";
import { installDocsLocale } from "./i18n";
import { initDpiPrefs } from "./dpiPrefs";
import type { DocsPageData } from "./types";
import "./docsShell.scss";
import "./docsContent.scss";

interface DiagramGlobalBox extends HTMLElement {
  dataset: DOMStringMap;
}

function readPageData(): DocsPageData {
  const el = document.getElementById("lagrange-page-data");
  if (!el || !el.textContent) {
    throw new Error("docs hydration: #lagrange-page-data payload missing");
  }
  return JSON.parse(el.textContent) as DocsPageData;
}

function showError(box: HTMLElement, msg: string): void {
  box.querySelector(".lg-diagram-error")?.remove();
  // A terminal error replaces the SSR spinner; leaving both would announce a
  // perpetual load beside the failure.
  box.querySelector(".lg-diagram-canvas")?.replaceChildren();
  const note = document.createElement("div");
  note.className = "lg-diagram-error";
  note.textContent = msg;
  const preview = box.querySelector(".lg-diagram-preview");
  preview?.insertBefore(note, preview.firstChild ?? null);
}

/** The two panes a diagram card switches between, in reading order. The
 *  order is what makes a switch "forward" or "back". */
const DIAGRAM_PANES = ["preview", "source"] as const;
type DiagramPane = (typeof DIAGRAM_PANES)[number];

/**
 * Upgrade one diagram card's chrome to the family's standard parts.
 *
 * The card's PILL and its pane switching used to be hand-rolled here
 * (`installDiagramToggle` bound a delegated click listener and flipped
 * `display` on the two panes) — a second implementation of a control hikari
 * already ships, and a hard cut between the panes with no motion at all. Both
 * now come from the library:
 *
 *  - `HkTabs` (segmented, no panels) is the Preview/Source pill: one
 *    radiogroup with the sliding indicator, arrow-key navigation and the
 *    right ARIA, instead of two buttons we restyled;
 *  - `HkDirectionalSwap` wraps the panes so the switch slides with the
 *    reading direction and cross-fades (a "back" motion when the reader
 *    returns to the preview) instead of blinking.
 *
 * The Rust renderer still emits the static markup — that is the no-JS
 * baseline — so this REPLACES the pill node and re-parents the two panes into
 * a Vue sub-app mounted in the card's body.
 */
function upgradeDiagramCard(
  box: DiagramGlobalBox,
  mountPreview: (canvas: HTMLElement) => void,
): void {
  const preview = box.querySelector<HTMLElement>(".lg-diagram-preview");
  const source = box.querySelector<HTMLElement>(".lg-diagram-source");
  // The SSR pill is the FAMILY control now (`SegmentedTabs`, the Rust form of
  // HkTabs — same sheet, same pre-measurement DOM). The hydration still swaps
  // it for the live Vue `HkTabs` because the pill must become interactive
  // (radiogroup state, arrow keys, the sliding indicator), but the swap is
  // visually a no-op: identical markup, identical classes, identical sheet.
  const toggle = box.querySelector<HTMLElement>(".hk-tabs[data-variant='segmented']");
  if (!preview || !source || !toggle) return;

  // The pill leaves its slot (HkTabs re-renders it IN that slot — the header's
  // action cluster — via the ref callback below).
  toggle.remove();

  // The panes leave the server markup and become the sub-app's content. What
  // travels is their HTML, captured HERE — before the mermaid board mounts —
  // and the preview pane re-mounts the board every time it renders (see the
  // ref callback). Holding the live nodes instead does not work: the swap
  // recreates its host element per generation, and Vue wipes children it does
  // not own.
  const previewHtml = preview.innerHTML;
  const sourceHtml = source.innerHTML;
  preview.style.display = "";
  source.style.display = "";

  // The header (language badge, copy button, and the pill's slot) is NOT part
  // of what the swap replaces: the copy control and its `data-copy` payload
  // live in the card header, and the boot pass's own copy handler binds to it.
  // Keeping the header in place and swapping only the body is also what the
  // no-JS baseline shows.
  const header = box.querySelector<HTMLElement>(".lg-diagram-header");
  // The pill's slot is the header's action cluster — the family convention
  // (page chrome: title left, actions right, the card's own control nearest
  // the corner). HkTabs mounts INTO it via the ref callback below, so the
  // hydrated header reads [label ··· tabs copy] instead of carrying a second
  // row for the pill.
  const actions = header?.querySelector<HTMLElement>(".lg-diagram-actions") ?? null;
  const host = document.createElement("div");
  host.className = "lagrange-docs-diagram-body";
  if (header) {
    box.replaceChildren(header, host);
  } else {
    box.replaceChildren(host);
  }

  const { t } = useI18n();
  const labels: Record<DiagramPane, string> = {
    preview: t("lagrange::docs.preview", "Preview"),
    source: t("lagrange::docs.source", "Source"),
  };

  const app = createApp({
    // `docsMain.ts` is a .ts module (no JSX in this lane), so the sub-app
    // renders through `h()`. Same shape either way: the pill, then the
    // directional swap holding one pane.
    setup() {
      const pane = ref<DiagramPane>("preview");
      // The tabs host moves into the header's action cluster AFTER the whole
      // tree mounts. Moving it inside the ref callback (mid-mount) steals the
      // insertion anchor of the sibling swap, which then never lands in the
      // DOM — the panes vanished until this moved to onMounted.
      onMounted(() => {
        const el = host.querySelector<HTMLElement>(".lagrange-docs-diagram-tabs");
        if (el && actions && el.parentElement !== actions) actions.prepend(el);
      });
      // Leaving the preview for the source is forward; coming back is back.
      // Two panes make the sequence itself the direction source, so the
      // library's `resolveSwapDirection` helper is not needed here.
      const direction = computed<SwapDirection>(() =>
        pane.value === "source" ? "forward" : "back",
      );
      return () =>
        h(Fragment, null, [
          h(
            "div",
            {
              class: "lagrange-docs-diagram-tabs",
              // The tabs HOST moves into the header's action cluster (Vue
              // owns the node and patches it in place; moving the container
              // itself is the same trick the pane host uses below). Without
              // the move the pill renders as a second row under the header —
              // the misplacement the audit screenshot circled.
            },
            // Children are ALWAYS an array (or a slot function). Passing a
            // bare vnode here makes Vue treat it as the default-slot CONTENT
            // of the wrapper, which for a component child renders as a comment
            // placeholder — the tabs silently disappeared on the first pass.
            [
              h(HkTabs, {
                variant: "segmented",
                block: false,
                scrollable: false,
                renderPanels: false,
                ariaLabel: `${labels.preview} / ${labels.source}`,
                modelValue: pane.value,
                "onUpdate:modelValue": (next: string) => {
                  pane.value = next === "source" ? "source" : "preview";
                },
                tabs: DIAGRAM_PANES.map((key) => ({ key, label: labels[key] })),
              }),
            ],
          ),
          h(
            HkDirectionalSwap,
            {
              swapKey: pane.value,
              direction: direction.value,
              // The two panes are different heights (a rendered board vs
              // its source block); without this the grid's single cell
              // snaps at the exchange's edges — taller the instant the
              // swap starts, shorter the frame it ends (measured live:
              // 360px → 278px in one frame). The tween is the family
              // swap's opt-in height animation (hikari 0.55.514).
              animateHeight: true,
            },
            {
              default: () => {
                const isPreview = pane.value === "preview";
                return h("div", {
                  class: "lagrange-docs-diagram-pane",
                  // The panes travel as their innerHTML, so the server-side
                  // `.lg-diagram-source` / `.lg-diagram-preview` wrappers no
                  // longer exist here. Styling needs to know WHICH pane this
                  // is (the source body drops its card margin); the data
                  // attribute is that signal.
                  "data-pane": isPreview ? "preview" : "source",
                  innerHTML: isPreview ? previewHtml : sourceHtml,
                  ref: (el: unknown) => {
                    const hostEl = el as HTMLElement | null;
                    if (!hostEl || !isPreview) return;
                    const canvas = hostEl.querySelector<HTMLElement>(".lg-diagram-canvas");
                    if (canvas && !canvas.querySelector(".lagrange-docs-mermaid")) {
                      mountPreview(canvas);
                    }
                  },
                });
              },
            },
          ),
        ]);
    },
  });
  app.mount(host);
  // The PANE app (the card's swap + toggle chrome) is a sibling of the page
  // app too, not a child — register it for the same sweep the mermaid
  // boards use, or a soft navigation leaves its listeners alive against a
  // detached subtree (review round 11).
  diagramSubApps.push(app);
}

/** Mount HkMermaidDiagram sub-apps into unrendered mermaid boxes. */
function mountMermaidBoxes(): void {
  const boxes = document.querySelectorAll<DiagramGlobalBox>(
    '.lg-diagram[data-diagram-kind="mermaid"]:not([data-diagram-rendered="1"])',
  );
  for (const box of boxes) {
    box.setAttribute("data-diagram-rendered", "1");
    // Read the source and the canvas BEFORE the chrome upgrade re-parents the
    // panes: `upgradeDiagramCard` detaches the server markup into a Vue
    // sub-app, so a lookup afterwards finds nothing and the diagram never
    // mounts — the boot test catches it (MUT: moving these lookups below the
    // upgrade turns that test red).
    const source = box.querySelector<HTMLElement>(".lg-diagram-raw")?.textContent ?? "";
    // A sub-app per diagram: the body is server HTML (not vdom), the same
    // mount pattern HkMarkdownRenderer uses for its carriers. The callback
    // fires whenever the PREVIEW pane renders, so the board re-attaches on
    // every return to it (the pane moves through the swap; its canvas may be
    // freshly emptied when HkDirectionalSwap remounts the generation).
    let previewApp: ReturnType<typeof createApp> | null = null;
    // Index of this card's current board in `diagramSubApps` (-1 until the
    // first mount) so a re-render replaces its own entry instead of
    // appending a new one.
    let previewSlot = -1;
    const mountPreview = (canvas: HTMLElement): void => {
      if (!source) {
        // Nothing to render. The server only emits a loading host for a
        // non-empty mermaid fence, but a card from an older build (or any
        // future caller) may still carry one: clear it rather than leave a
        // live region spinning for ever on a card that will never settle.
        // MUT:diagram-loading-scope — removing this leaves the placeholder.
        canvas.replaceChildren();
        return;
      }
      // One live board at a time: a switch back re-renders the pane, so the
      // previous sub-app is torn down before the new one mounts (otherwise
      // every toggle would leak an app and its listeners).
      previewApp?.unmount();
      previewApp = null;
      const host = document.createElement("div");
      host.className = "lagrange-docs-mermaid";
      canvas.replaceChildren(host);
      previewApp = createApp(HkMermaidDiagram, { source, interactive: true, framed: false });
      previewApp.mount(host);
      // Swept by the soft-navigation handoff BEFORE the markup swap (see
      // `unmountDiagramSubApps`). Not `onUnmounted`: this runs outside a
      // component setup, where lifecycle hooks have no instance.
      //
      // Replace, don't append: the pane's ref callback fires on EVERY
      // preview re-render (a Source↔Preview round-trip re-runs it), and the
      // previous board was just unmounted above — appending would leave
      // dead App entries and grow the array without bound (review round 12).
      if (previewSlot >= 0) {
        diagramSubApps[previewSlot] = previewApp;
      } else {
        previewSlot = diagramSubApps.push(previewApp) - 1;
      }
    };
    upgradeDiagramCard(box, mountPreview);
    // The first preview render may have happened before the callback was
    // wired (the sub-app mounts synchronously), so seed it explicitly.
    const firstCanvas = box.querySelector<HTMLElement>(".lg-diagram-canvas");
    if (firstCanvas && !firstCanvas.querySelector(".lagrange-docs-mermaid")) {
      mountPreview(firstCanvas);
    }
  }
}

/**
 * Markdown table scroll shells (the boot upgrade for `.lagrange-docs-table-
 * scroll` hosts the Rust renderer wraps every table in).
 *
 * Two hikari re-USEs, both imperative (the table HTML is build-rendered SSR
 * body; a Vue takeover per table re-owns live content for no behavioural
 * gain — the scrollbar and the painter are markup + sheet contracts, and
 * this upgrade drives exactly those contracts):
 *
 * - hikari's ONE overlay scrollbar (`attachOverlayScrollbars`): the native
 *   horizontal bar reads as a foreign chrome blob on the themed page (the
 *   2026-11-29 user report), so scroll duty moves to an inner viewport the
 *   engine mounts against, and the themed 6px rail replaces it — translucent
 *   thumb, shows on scroll/hover, fades at rest, identical to every
 *   HkScrollContainer face. MUT:viewport-geometry-source anchors the
 *   geometry-read side of that move (the test suite's stubs target the
 *   viewport; reading the host instead reds the edge tri-state test).
 * - the shared edge-glow painter (`hk-edge-glow`): bands render only while
 *   their edge hides content, so a phone sees the theme-color lamp on the
 *   overflowing side, both sides mid-scroll, and nothing at either end.
 *   Re-measures on scroll and on host resize (a rotated phone or a
 *   reflowed sheet changes which edges overflow without a scroll event).
 */
export function mountTableScrollShells(root: ParentNode = document): void {
  const hosts = root.querySelectorAll<HTMLElement>(".lagrange-docs-table-scroll");
  for (const host of hosts) {
    if (host.dataset.shellMounted === "1") continue;
    host.dataset.shellMounted = "1";

    // Scroll duty moves to an inner viewport: the overlay engine appends
    // its rails to the HOST (their positioning context), and rails inside a
    // scroller would scroll away with the content — a positioned box that
    // wraps exactly its viewport is the engine's documented shape. Pre-boot
    // (no JS) the SSR sheet keeps the host itself as the native scroller;
    // flipping on [data-overlay] hands the duty to the viewport, an
    // intentional progressive enhancement.
    const viewport = document.createElement("div");
    viewport.className = "lagrange-docs-table-viewport";
    // Keyboard-reachable scrolling, matching HkScrollContainer's viewport
    // (a bare div scroller is otherwise unreachable by Tab).
    viewport.tabIndex = 0;
    viewport.append(...Array.from(host.childNodes));
    host.appendChild(viewport);
    host.setAttribute("data-overlay", "1");

    attachOverlayScrollbars(viewport, { axis: "horizontal", host });

    if (host.querySelector(".hk-edge-glow")) continue;

    const glow = document.createElement("div");
    glow.className = "hk-edge-glow";
    glow.setAttribute("aria-hidden", "true");
    host.appendChild(glow);

    // Mirrors HkScrollContainer's overflowGlowEdgesFor: start/end verdicts
    // per axis, mapped to physical edges (this host is LTR horizontal).
    const sync = (): void => {
      const hiddenBefore = viewport.scrollLeft > 1;
      const hiddenAfter = viewport.scrollLeft + viewport.clientWidth < viewport.scrollWidth - 1;
      const edges = [
        ...(hiddenBefore ? ["left"] : []),
        ...(hiddenAfter ? ["right"] : []),
      ];
      // Re-render the band set (the painter's contract: bands exist per
      // requested edge; an empty set keeps the inert root).
      glow.replaceChildren(
        ...edges.map((edge) => {
          const band = document.createElement("span");
          band.className = "hk-edge-glow-band";
          band.dataset.edge = edge;
          return band;
        }),
      );
    };

    let raf = 0;
    const schedule = (): void => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        sync();
      });
    };
    viewport.addEventListener("scroll", schedule, { passive: true });
    viewport.addEventListener("resize", schedule);
    if (typeof ResizeObserver !== "undefined") {
      new ResizeObserver(schedule).observe(viewport);
    }
    sync();
  }
}

/** KaTeX boxes: the legacy render loop, ported (vendor runtime, kept
 * until the hikari/tairitsu math lane exists). */
function renderMathBoxes(): void {
  const boxes = document.querySelectorAll<DiagramGlobalBox>(
    '.lg-diagram[data-diagram-kind="math"]:not([data-diagram-rendered="1"])',
  );
  if (boxes.length === 0) return;
  const katex = (globalThis as { katex?: any }).katex;
  for (const box of boxes) {
    box.setAttribute("data-diagram-rendered", "1");
    const raw = box.querySelector<HTMLElement>(".lg-diagram-raw");
    const canvas = box.querySelector<HTMLElement>(".lg-diagram-canvas");
    if (!raw || !canvas) continue;
    if (!katex) {
      showError(box, "KaTeX unavailable");
      continue;
    }
    try {
      katex.render(raw.textContent ?? "", canvas, {
        displayMode: true,
        throwOnError: true,
        strict: "warn",
      });
    } catch (err) {
      showError(box, `KaTeX: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

/**
 * Code-block copy buttons. The BODY is the Rust renderer's markup
 * (`button.hi-code-highlight-copy[data-copy]`); the legacy lane wired
 * these from its inline runtime, which the webui lane never ships — so
 * without this handler every copy button on the site was inert (round 8
 * of PR #119, measured in Chrome).
 *
 * Delegated, so it keeps working for blocks added later, and it only
 * paints the `copied` state when the copy actually succeeded.
 *
 * Feedback is the FAMILY's, not this shell's invention: the copy runs
 * through `useClipboardWithToast` (hikari's clipboard + toast wiring,
 * upstreamed from chest's plana-legacy layer), so a landed write raises
 * the localized "copied" toast and a refused write raises the failure
 * one — the same vocabulary every family console speaks. Until 0.55.514
 * the only feedback was a bare `.copied` class NOTHING styled: clicks
 * landed, the clipboard got the text, and the reader saw nothing at all
 * (measured on docs sites 2026-11-29 — 0 toasts, and the shell did not
 * even mount the `<HkToast>` stack, so the theme panel's own applied
 * toast was a blind push too; LagrangeDocsShell mounts it now).
 */
let codeCopyInstalled = false;

export function installCodeCopy(): void {
  // Idempotent: `boot()` runs the upgrade list once, but a re-run (a test
  // file, a future remount) must not STACK handlers — every extra listener
  // fires the same click again and writes the clipboard twice.
  if (codeCopyInstalled) return;
  codeCopyInstalled = true;
  // Module scope is safe for both hooks: the toast store and the i18n
  // table are module-level reactives (no component injection), and the
  // locale is installed before this upgrade runs in `boot()`.
  const clipboard = useClipboardWithToast(useToast());
  document.addEventListener("click", (event) => {
    const target = event.target as HTMLElement | null;
    // Two button families: the renderer's own diagram-card copy button
    // (`hi-code-highlight-copy` carrying a `data-copy` payload), and the
    // library code card's button (`hk-code-highlight-copy`), which has no
    // payload — its text is the code element beside it. (The card's own wasm
    // handler cannot run on this SSR lane.)
    // Two copy controls, both COMPONENTS the renderer emits (inert on this
    // SSR lane — their own handlers are wasm-only):
    //  - the diagram card's family IconButton, whose payload is the card's
    //    hidden raw source (`IconButtonProps` has no attribute pass-through);
    //  - the fenced blocks' CodeHighlight button, whose payload is its own
    //    `pre code` text.
    const diagram = target?.closest?.(
      ".lg-diagram .lg-diagram-actions .hk-icon-button",
    ) as HTMLElement | null;
    if (diagram) {
      const raw = diagram.closest(".lg-diagram")?.querySelector(".lg-diagram-raw");
      copyFrom(clipboard, diagram, raw?.textContent ?? "");
      return;
    }
    const card = target?.closest?.(
      ".hk-code-highlight-copy",
    ) as HTMLElement | null;
    if (card) {
      const code = card.closest(".hk-code-highlight")?.querySelector("pre code");
      copyFrom(clipboard, card, code?.textContent ?? "");
      return;
    }
  });
}

function copyFrom(
  clipboard: { copy: (text: string) => Promise<boolean> },
  button: HTMLElement,
  text: string,
): void {
  void clipboard.copy(text).then((ok) => {
    // The class stays as the host-facing hook (tests pin it; a future
    // icon-swap style can key off it) — the toast above is the feedback
    // the reader actually sees.
    button.classList.toggle("copied", ok);
    if (!ok) return;
    window.setTimeout(() => button.classList.remove("copied"), 1500);
  });
}


/**
 * Live component blocks (hikari fences): language + preview/source
 * toggles. The BODY is the Rust renderer's markup; the legacy lane wired
 * these from its inline runtime, which the webui lane never ships — so
 * every live block on this lane was a dead chrome (R1 of #211's review
 * surfaced it: tabs and the language switcher render, nothing responds).
 * Delegated, mirroring the legacy runtime's semantics: a language click
 * activates that language and shows the previews in its group; a tab
 * click activates the tab and, for source, hides the previews and shows
 * the matching source block instead.
 */
let liveBlocksInstalled = false;

export function installLiveBlocks(): void {
  if (liveBlocksInstalled) return;
  liveBlocksInstalled = true;

  // Apply the block's (view, language) pair: preview shows the active
  // language's preview; source shows the active language's source block.
  // BOTH toggles funnel through here, so a language switch re-applies the
  // CURRENT view (the legacy runtime only re-filtered the previews — a
  // language click in source view left the wrong source showing).
  function apply(block: Element, isSource: boolean): void {
    const sel =
      (block.querySelector<HTMLElement>(".lg-live-lang.active"))?.getAttribute("data-lang") ?? "tsx";
    for (const p of block.querySelectorAll<HTMLElement>(".lg-live-preview")) {
      p.style.display = isSource ? "none" : p.getAttribute("data-lang-group") === sel ? "" : "none";
    }
    for (const s of block.querySelectorAll<HTMLElement>("[data-lg-source]")) {
      s.style.display = isSource && s.getAttribute("data-lang-group") === sel ? "" : "none";
    }
  }

  document.addEventListener("click", (event) => {
    const target = event.target as HTMLElement | null;
    // Language toggle: activate the picked language, re-apply the CURRENT
    // view (preview or source) for it.
    const lang = target?.closest?.(".lg-live-lang") as HTMLElement | null;
    if (lang) {
      const block = lang.closest(".lg-live-block");
      if (!block) return;
      for (const l of block.querySelectorAll<HTMLElement>(".lg-live-lang")) l.classList.remove("active");
      lang.classList.add("active");
      const isSource = (block.querySelector('.lg-live-tab.active') as HTMLElement | null)?.getAttribute("data-tab") === "source";
      apply(block, isSource);
      return;
    }
    // State toggle: preview shows the previews; source shows the matching
    // source block for the ACTIVE language instead.
    const tab = target?.closest?.(".lg-live-tab") as HTMLElement | null;
    if (!tab) return;
    const block = tab.closest(".lg-live-block");
    if (!block) return;
    for (const t of block.querySelectorAll<HTMLElement>(".lg-live-tab")) t.classList.remove("active");
    tab.classList.add("active");
    apply(block, tab.getAttribute("data-tab") === "source");
  });
}

/**
 * Translate the STATIC chrome the Rust renderer emits: the diagram cards'
 * Preview/Source toggle and their copy button. The markup ships English as
 * the no-JS fallback (the renderer is language-agnostic), and the legacy lane
 * re-labels the same nodes from its own runtime — without this pass the docs
 * shell left a Chinese page with an English "Preview | Source" pill, which is
 * exactly what the hub showed (2026-11-26).
 *
 * The strings live in `lagrange::docs.*` above. They are a hand-kept twin of
 * the legacy lane's `CHROME` table (`src/comments/ui.ts`, which ships inline
 * inside the Rust binary and cannot import this module): for THESE THREE
 * diagram keys the nine locales the legacy lane already had are byte-identical
 * here, and `de`/`pt` exist only in this table. Keep the wording in step when
 * either side changes (the twin has no mechanical pin).
 */
function localizeStaticChrome(): void {
  const { t } = useI18n();
  // The SSR pill is the family segmented control now; its labels still ship
  // English from the renderer (no locale at build time), so the boot pass
  // paints them from the page's table — same as the copy button.
  for (const btn of document.querySelectorAll<HTMLElement>(".hk-tabs-trigger[data-pane]")) {
    const pane = btn.getAttribute("data-pane");
    if (pane === "preview") btn.textContent = t("lagrange::docs.preview", "Preview");
    else if (pane === "source") btn.textContent = t("lagrange::docs.source", "Source");
  }
  // Every copy control, in both markups the renderer emits: the fenced
  // blocks' family IconButton (`.lg-diagram-copy` is gone — see #191/#199,
  // the button is the library's now) and the diagram card's ghost button.
  const copy = t("lagrange::docs.copyCode", "Copy code");
  for (const btn of document.querySelectorAll<HTMLElement>(
    [
      ".lg-diagram-actions .hk-icon-button",
      ".hk-code-highlight-copy",
    ].join(","),
  )) {
    btn.setAttribute("title", copy);
    btn.setAttribute("aria-label", copy);
  }
}

let pageApp: App | null = null;
// Per-diagram Vue sub-apps: the CARD's pane app (the swap + toggle chrome,
// registered in upgradeDiagramCard) and each mermaid board inside it
// (registered in mountPreview). They are torn down on soft navigation — a
// leaked sub-app keeps its rAF/ResizeObserver/window listeners running
// against a detached tree, and HkMermaidDiagram's memo/cache registry keeps
// growing with every navigation.
let diagramSubApps: App[] = [];

/**
 * The live diagram sub-app registry size — a TEST SEAM, not public API.
 * The registry is module state: a board's growth is invisible in the DOM
 * (the swap replaces the canvas either way) and a pane app's is invisible
 * too (its listeners live on the card body), so the slot-bounding behaviour
 * can only be pinned through this accessor.
 */
export function diagramSubAppCount(): number {
  return diagramSubApps.length;
}

function unmountDiagramSubApps(): void {
  for (const app of diagramSubApps) {
    try {
      app.unmount();
    } catch (err) {
      console.error("docs hydration: diagram sub-app teardown failed:", err);
    }
  }
  diagramSubApps = [];
}


/**
 * One page render: locale, theme, DPI, the Vue shell mount over the SSR
 * markup, and the body upgrades — the SAME sequence boot() runs, as its
 * own function so the client-side router can re-run it on soft
 * navigation. Every body upgrade is idempotent (its own guard or an
 * un-rendered-node scope), and the previous app is unmounted by the
 * router handoff before the swap.
 */
async function pageSetup(): Promise<void> {
  const page = readPageData();
  await installDocsLocale(page.lang);
  initTheme();
  // The DPI preference applies before first paint (boot rollback: a risky
  // persisted scale — or a ?dpi=auto hatch — clears before the root zoom
  // lands), the same boot order chest's bootstrapApp uses. The keyboard /
  // resize / URL safety nets register here and live for the page.
  initDpiPrefs();

  const app = createSSRApp(DocsPage, { page });
  const root = document.getElementById("app");
  if (!root) throw new Error("docs hydration: #app mount point missing");
  // Defensive only: every live caller reaches here with `pageApp` already
  // null (the router handoff unmounts and nulls it before rerun; boot enters
  // with it null). Kept so a future caller that skips the handoff cannot
  // stack a second live app on the same mount point.
  pageApp?.unmount();
  pageApp = app;
  app.mount(root, true);

  // Body upgrades run after hydration settles into the DOM. Each is
  // isolated: one upgrade failing must not take the rest down with it
  // (round 10 note — a throw in an earlier installer used to silently
  // kill every installer after it, and no test pinned the order because
  // order was never supposed to matter).
  for (const upgrade of [
    localizeStaticChrome,
    installCodeCopy,
    installLiveBlocks,
    mountMermaidBoxes,
    renderMathBoxes,
    mountTableScrollShells,
  ]) {
    try {
      upgrade();
    } catch (err) {
      console.error("docs hydration: body upgrade failed:", err);
    }
  }

  // Tell the page's boot watcher (template.ts) the module executed. The
  // watcher exists for the deploy window: a cached HTML still names the old
  // (deleted) bundle hash, the module 404s, and NOTHING on the page works —
  // the user's "every button is dead". The explicit mark is the watcher's
  // ONLY boot signal (DOM heuristics would misread the SSR shell a 404'd
  // page always carries); until it lands, the watcher's 12s window runs and
  // the recovery reload fires.
  (globalThis as Record<string, unknown>).__lagrangeBoot = true;
}

async function boot(): Promise<void> {
  // The hikari mermaid convention: HkMermaidDiagram (and any markdown
  // body renderer) reads the parser engine off this global. Register at
  // boot, before the first mount — the convention is not reactive.
  (globalThis as Record<string, unknown>).hkMermaidParser = mermaidParser;

  // The family tooltip bridges (chest's main.ts wires the same pair):
  // hover on any `title`-carrying element shows the house bubble instead
  // of the browser's, and a touch long-press shows the docked hint bar.
  // The mermaid board's edge captions carry their full text in `title`
  // (0.55.514) — without these bridges a docs reader gets the bare
  // native tooltip instead of the family surface.
  installHkTooltipBridge();
  installHkTouchHintBridge();

  await pageSetup();

  // The client-side soft navigation (the family context from hikari)
  // installs once, after the first render — it needs a live page to swap.
  // The host halves are the two docs nodes: `#lagrange-page-data` (the
  // payload the shell re-reads) and `#app`'s markup. select / applyMeta /
  // onPush keep the hikari defaults — those defaults ARE the docs shapes
  // (payload + #app markup; title + html lang + description follow the
  // target page; scroll to top on a fresh navigation). The unmount
  // handoff is the pageApp this module owns: a live Vue app owns the
  // `#app` subtree, so the swap's innerHTML write must run after the
  // unmount. A rerun failure rides hikari's fallback ladder (a full
  // navigation), so a hydration bug can no longer leave
  // "URL advanced, page dead".
  installSoftNavigation({
    applyPayload: (payload) => {
      const node = document.getElementById("lagrange-page-data");
      if (!node) return false;
      node.textContent = payload;
      return true;
    },
    applyMarkup: (markup) => {
      const app = document.getElementById("app");
      if (!app) return false;
      app.innerHTML = markup;
      return true;
    },
    unmountPage: () => {
      pageApp?.unmount();
      pageApp = null;
      unmountDiagramSubApps();
    },
    rerun: pageSetup,
  });
}

// Self-execute when this is a real docs page: the payload script tag
// precedes the (deferred) module, so its presence is the browser-page
// signal. Under vitest the module loads before any fixture exists, the
// guard stays quiet, and the boot test drives boot() explicitly.
if (typeof document !== "undefined" && document.getElementById("lagrange-page-data")) {
  void boot();
}

export { boot };

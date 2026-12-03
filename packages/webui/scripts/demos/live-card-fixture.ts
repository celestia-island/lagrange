// The engine's live example card as markup, for the tests and for the SSR
// bundle self-check (`scripts/check-ssr-bundle.ts`).
//
// This is the shape `render_live_card` in `src/render.rs` emits — the
// strings below are the ones that renderer's own tests assert. It lives as
// plain, Node-runnable TypeScript so the same fixture serves a happy-dom
// unit test and a build-time script. A selector drift between the renderer
// and the shell fails in a test instead of on a reader's page as a dead
// switch.
//
// Card anatomy (SPEC §2.2):
//
//   <div class="lg-live" data-live=<demoId> data-live-langs="tsx rust"
//        data-live-active="tsx" data-view="preview">
//     <div class="lg-live-header">
//       [language pill — only when both implementations exist | .lg-live-lang]
//       <div class="lg-live-actions">[preview|source pill] [copy button]</div>
//     </div>
//     <div class="lg-live-preview" data-pane="preview">
//       <div class="lg-live-stage" data-lang-group="tsx" data-live-tsx="<key>">
//         <!--lg-live-tsx:<key>--><div class="lg-live-fallback">…</div></div>
//       <div class="lg-live-stage" data-lang-group="rust" style="display:none">…</div>
//     </div>
//     <div class="lg-live-source" data-pane="source" style="display:none">
//       <div class="lg-live-src" data-lang-group="…" style="display:none">…</div> …
//     </div>
//     <pre class="lg-live-raw" data-lang-group="…" style="display:none">…</pre> …
//   </div>
//
// Panes come in a fixed order, TSX first, whatever order the fences were
// written in. The card's state IS its attributes; every pane's inline style
// agrees with them as shipped, so the page is right before any script runs.

/** What a TSX stage holds before the docs shell mounts the component. */
import { demoId } from "./live-hash.ts";
export const LIVE_TSX_FALLBACK = "This example is rendered in the browser and needs JavaScript.";
/** What a Rust stage holds when its snapshot could not be compiled. */
export const LIVE_UNAVAILABLE = "Live preview unavailable for this example.";
/** The V1 vector of SPEC §6 — a paired demo's `data-live`. */
export const PAIRED_DEMO_ID = "3c385dc6dcf16ae2";
/** SPEC §6 V2 — what the engine's demo_id is for a card with a TSX side and
 *  no Rust side. The paired constant above is for the two-language card;
 *  using it on a tsx-only card makes the fixture's `data-demo` disagree with
 *  the engine's (R10, 2026-12-03), and a self-check manifest built from it
 *  strict-fails against a real registry. */
export const TSX_ONLY_DEMO_ID = "07256a06c2996d42";
/** `tsxKey` of `export default () => <p>hi</p>;`. */
export const HI_TSX_KEY = "bd2c999f818e038e";

export interface PillTab {
  key: string;
  label: string;
  /** The per-trigger hook the engine threads through (`data-pane`,
   *  `data-lang`). */
  attrs?: Record<string, string>;
}

/** The family segmented control as the Rust `SegmentedTabs` component emits
 *  it: a radiogroup, the indicator first, the active trigger checked and
 *  tabbable, the others `-1`. */
export function segmentedPill(tabs: PillTab[], ariaLabel: string, active: string): string {
  const triggers = tabs
    .map((tab) => {
      const isActive = tab.key === active;
      const attrs = Object.entries(tab.attrs ?? {})
        .map(([name, value]) => ` ${name}="${value}"`)
        .join("");
      return (
        `<button type="button" class="hk-tabs-trigger" role="radio" aria-checked="${isActive}"`
        + `${isActive ? ' data-active="true"' : ' tabindex="-1"'}${attrs}>${tab.label}</button>`
      );
    })
    .join("");
  return (
    '<div class="hk-tabs" data-variant="segmented" data-tauri-drag-region="false">'
    + `<div class="hk-tabs-list" data-variant="segmented" role="radiogroup" aria-label="${ariaLabel}">`
    + `<div class="hk-tabs-indicator"></div>${triggers}</div></div>`
  );
}

/** The family ghost IconButton the renderer's copy button is. */
export const COPY_BUTTON =
  '<button type="button" class="hk-icon-button hk-icon-button-32 hk-icon-button-ghost" aria-label="Copy code" title="Copy code">'
  + '<span class="hk-icon-button-icon"><svg viewBox="0 0 24 24"><path fill="currentColor" d="M19,21H8V7H19M19,5H8A2,2 0 0,0 8,23H19A2,2 0 0,0 21,21V7A2,2 0 0,0 19,5M16,1H4A2,2 0 0,0 2,3V17H4V3H16V1Z"/></svg></span></button>';

const HIDDEN = ' style="display:none"';

const escapeHtml = (text: string): string =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** The SSR injection anchor of a TSX stage. */
export const liveAnchor = (key: string): string => `<!--lg-live-tsx:${key}-->`;

export interface LiveCardOptions {
  /** Omit for a Rust-only card. */
  tsxKey?: string | null;
  /** Omit for a TSX-only card. */
  rustHtml?: string | null;
  tsxSource?: string;
  rustSource?: string;
  /** What the TSX stage holds: the engine's anchor + fallback (default), or
   *  the markup the SSR lane injected in their place. */
  tsxStageHtml?: string | null;
  active?: "tsx" | "rust";
  view?: "preview" | "source";
  demoId?: string;
}

/** One card. TSX is the active language when both are present — the
 *  engine's default. */
export function liveCardHtml(opts: LiveCardOptions = {}): string {
  const tsxKey = opts.tsxKey === undefined ? HI_TSX_KEY : opts.tsxKey;
  const hasTsx = tsxKey !== null;
  // A rust side exists unless the caller opts it out (`rustHtml: null`).
  // A rust-ONLY card (`tsxKey: null`) always has one — without a snapshot
  // the engine renders the unavailable note inside the stage (render.rs:
  // 545), which is the shape a real build of such a page produces.
  const rustOnly = opts.tsxKey === null;
  const hasRust = opts.rustHtml !== null || rustOnly;

  const active: "tsx" | "rust" = opts.active ?? (hasTsx ? "tsx" : "rust");
  const view = opts.view ?? "preview";
  const tsxSource = opts.tsxSource ?? "export default () => <p>hi</p>;";
  // The SPEC's rust body, verbatim: the computed demo ids then equal the
  // engine's for every shape (V1 paired / V3 rust-only), instead of hashing
  // a single-line lookalike (R11, 2026-12-03: `80a8c75e…` ≠ V3).
  const rustSource =
    opts.rustSource
    ?? 'rsx! {\n    Button { variant: ButtonVariant::Primary, "Primary" }\n}';
  // The default demo_id is COMPUTED, not a constant: the engine hashes the
  // pair, so a fixture that hard-codes one card's id on a different card
  // shape disagrees with every real registry (R10, 2026-12-03 — the paired
  // constant sat on a tsx-only card, and a self-check manifest built from it
  // strict-fails against a real registry). The named constants remain for
  // callers that pin a SPEC vector.
  const defaultDemoId = demoId(hasTsx ? tsxSource : null, hasRust ? rustSource : null);

  const languages = [hasTsx ? "tsx" : null, hasRust ? "rust" : null]
    .filter((lang): lang is string => lang !== null)
    .join(" ");

  const language =
    hasTsx && hasRust
      ? segmentedPill(
          [
            { key: "tsx", label: "TSX", attrs: { "data-lang": "tsx" } },
            { key: "rust", label: "Rust", attrs: { "data-lang": "rust" } },
          ],
          "Example language",
          active,
        )
      : `<span class="lg-live-lang">${active === "tsx" ? "TSX" : "Rust"}</span>`;

  const paneSwitch = segmentedPill(
    [
      { key: "preview", label: "Preview", attrs: { "data-pane": "preview" } },
      { key: "source", label: "Source", attrs: { "data-pane": "source" } },
    ],
    "Preview / Source",
    view,
  );

  const tsxStage = hasTsx
    ? `<div class="lg-live-stage" data-lang-group="tsx" data-live-tsx="${tsxKey}"${active === "tsx" ? "" : HIDDEN}>${
        opts.tsxStageHtml ?? `${liveAnchor(tsxKey!)}<div class="lg-live-fallback">${LIVE_TSX_FALLBACK}</div>`
      }</div>`
    : "";
  const rustContent =
    opts.rustHtml
    ?? (opts.tsxKey === null
      ? '<div class="lg-live-unavailable">Live preview unavailable for this example.</div>'
      : '<button class="hk-btn">Primary</button>');
  const rustStage = hasRust
    ? `<div class="lg-live-stage" data-lang-group="rust"${active === "rust" ? "" : HIDDEN}>${rustContent}</div>`
    : "";
  const source = (lang: "tsx" | "rust", code: string): string =>
    `<div class="lg-live-src" data-lang-group="${lang}"${HIDDEN}>${code}</div>`;
  const raw = (lang: "tsx" | "rust", code: string): string =>
    `<pre class="lg-live-raw" data-lang-group="${lang}"${HIDDEN}>${escapeHtml(code)}</pre>`;

  return (
    `<div class="lg-live" data-live="${opts.demoId ?? defaultDemoId}" data-live-active="${active}" data-live-langs="${languages}" data-view="${view}">`
    + `<div class="lg-live-header">${language}<div class="lg-live-actions">${paneSwitch}${COPY_BUTTON}</div></div>`
    + `<div class="lg-live-preview" data-pane="preview"${view === "preview" ? "" : HIDDEN}>${tsxStage}${rustStage}</div>`
    + `<div class="lg-live-source" data-pane="source"${view === "source" ? "" : HIDDEN}>`
    + (hasTsx ? source("tsx", tsxSource) : "")
    + (hasRust ? source("rust", rustSource) : "")
    + `</div>`
    + (hasTsx ? raw("tsx", tsxSource) : "")
    + (hasRust ? raw("rust", rustSource) : "")
    + `</div>`
  );
}

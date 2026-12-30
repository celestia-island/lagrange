// Paired plain code cards on the client (render.rs `render_code_pair_card`):
// the engine merges an adjacent ```tsx + ```rust fence pair into ONE card
// whose state is attributes — `data-code-active` names the language on show,
// each pane carries `data-lang-group` — and ships TSX active (the no-JS
// baseline; the same tradeoff the live card makes).
//
// This module is the pure DOM half, pinned on its own (liveDemos.ts's
// precedent): `applyCodePairState` is the ONE writer of a card's language —
// the attribute and the inline visibility of every pane. The boot pass
// (docsMain.ts `upgradeCodePairCards`) swaps the static pill for a live
// `HkTabs` and drives this. WHY INLINE STYLES: the engine hides the inactive
// pane with inline `display:none`, so a switch may only ever MOVE that
// inline style between siblings — a stylesheet rule alone could not undo it
// (the live card's reason, verbatim). The panes are never re-parented into
// Vue: they are the engine's CodeHighlight markup and the code scroll
// shells own their wrappers.

/** The two languages a paired code card can show. */
export type CodePairLang = "tsx" | "rust";

/** The only language a card may be in. Anything else on the attribute — a
 *  stray value on an old cached page, a hand-edited attribute — falls back
 *  to the shipped TSX pane. */
export function normalizeCodePairLang(value: string | null | undefined): CodePairLang {
  return value === "rust" ? "rust" : "tsx";
}

/** Read the card's language off its attribute (the engine's no-JS baseline). */
export function readCodePairState(card: HTMLElement): CodePairLang {
  return normalizeCodePairLang(card.dataset.codeActive);
}

/**
 * Write the card's language where everything else reads it: the attribute,
 * and the inline visibility of every pane (the active pane shows, the other
 * hides). The pill, the panes and the copy handler can never disagree.
 */
export function applyCodePairState(card: HTMLElement, lang: CodePairLang): void {
  card.dataset.codeActive = lang;
  for (const pane of card.querySelectorAll<HTMLElement>(".lg-code-pane")) {
    pane.style.display = pane.dataset.langGroup === lang ? "" : "none";
  }
}

/** The raw source the card's copy button puts on the clipboard: the ACTIVE
 *  pane's code body (text nodes are escaped at serialization, so
 *  `textContent` is the exact source — the fenced cards' copy rule). */
export function activeCodePairSource(card: HTMLElement): string {
  const lang = readCodePairState(card);
  const pane = card.querySelector<HTMLElement>(`.lg-code-pane[data-lang-group="${lang}"]`);
  return pane?.querySelector("pre code")?.textContent ?? "";
}

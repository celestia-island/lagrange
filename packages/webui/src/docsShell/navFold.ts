// The docs sidebar's GROUP FOLD under the "auto" expand policy (SPEC §2.4).
//
// `sidebar_expand = "auto"` asks for two things a stock hikari `HkMenu`
// (0.55.525) gives only half of:
//
//   1. the WHOLE chain of groups holding the current page starts open —
//      layer → group → page — and every other group starts folded;
//   2. a group the reader opens or folds by hand STAYS that way across the
//      client-side soft navigation, which remounts the shell.
//
// What the library already provides is the fold's source of truth. The
// shell calls `provideMenuGroupState()` once per mount, above the rail
// swap, and `HkMenu` reads and writes THAT store through `get(key)` /
// `set(key, expanded)`: the user's word wins, and an "auto" set opens the
// groups containing the active row. Two gaps, two narrow repairs — neither
// touches the library:
//
//   - HkMenu seeds its auto set from the ROOT items only, so in a
//     three-level tree the second-level group holding the page never
//     opens. The chain default is therefore supplied at READ time: the
//     store the shell hands down answers `get(key)` with `true` for a key
//     on the active chain UNLESS the user already has a word for it. The
//     default is never WRITTEN — the store keeps holding the user's word
//     only, which is what keeps "never resurrect what the reader folded"
//     true: a `false` outranks the chain by construction (`??`).
//
//   - every mount creates a fresh store, so a soft navigation used to
//     forget the reader's folds. The soft-nav handoff (`docsMain.ts`
//     `unmountPage`) hands the outgoing page's store to its successor —
//     one-shot, and only in "auto" mode. A mount with no predecessor
//     (first paint, a full page load, any test) starts a fresh store, so
//     nothing leaks between unrelated mounts.
//
// The chain is read from a computed, so the server render gets the same
// default: a reader without JavaScript sees the current page's groups open
// in the SSR markup too.
//
// NOT in "all" mode: there the shell keeps the stock call
// (`provideMenuGroupState()` for the rail swap) and nothing here runs.
import type { ComputedRef } from "vue";
import type { MenuGroupState } from "@celestia-island/hikari";
import type { DocsNavNode } from "./types";

/** The menu key of a nav node — the ONE definition, shared by the item
 *  model (`navToMenuItems`) and the active-chain walk below. A leaf is
 *  keyed by its href; a section by its position and title. Two copies of
 *  this formula would drift the moment one of them changed, and a chain of
 *  keys that match no menu item opens nothing — silently. */
export function navItemKey(node: DocsNavNode, index: number): string {
  return node.href || `section:${index}:${node.title}`;
}

/**
 * Keys of every GROUP on the path to the active page — the chain "auto"
 * opens by default. `activePath` is the language-relative page path
 * (`components/button.html`); the page's row itself is not a group and is
 * not included. A page listed twice opens both of its chains.
 */
export function activeChainKeys(nav: readonly DocsNavNode[], activePath: string): ReadonlySet<string> {
  const keys = new Set<string>();
  const walk = (nodes: readonly DocsNavNode[], prefix: readonly string[]): void => {
    nodes.forEach((node, index) => {
      const key = navItemKey(node, index);
      if (node.children?.length) {
        // A section that is itself the active page is on its own chain.
        if (node.href === activePath) {
          for (const k of prefix) keys.add(k);
          keys.add(key);
        }
        walk(node.children, [...prefix, key]);
        return;
      }
      if (node.href === activePath) for (const k of prefix) keys.add(k);
    });
  };
  walk(nav, []);
  return keys;
}

/**
 * The store of the page currently mounted, and the one handed off to its
 * successor. Module state on purpose: the handoff spans the gap between two
 * page mounts, when no component instance is alive to hold it. Only the
 * "auto" policy ever puts anything here.
 */
let current: MenuGroupState | null = null;
let carried: MenuGroupState | null = null;
let warned = false;

/**
 * The UNdecorated `get`/`set` of every store this module has decorated,
 * captured before the first decoration touched it. The soft-nav handoff
 * carries the store OBJECT, and a carried store was already decorated by
 * the page that handed it off — decorating a decoration would bake the
 * previous page's chain into every later page (the second-level group of a
 * page left two navigations ago stayed open forever; R4 of the docs wave,
 * 2026-12-03, reproduced in the real built site). Adoption therefore
 * re-wraps the pristine pair this map holds, and a store keeps exactly one
 * pristine pair for its lifetime.
 */
const pristineFold = new WeakMap<
  MenuGroupState,
  { get: (key: string) => boolean | undefined; set: (key: string, expanded: boolean) => void }
>();

function warnOnce(): void {
  if (warned) return;
  warned = true;
  console.warn(
    "docs sidebar: hikari's menu fold store does not have the get/set shape this shell "
      + "decorates — the active page's chain is not auto-expanded and folds do not carry "
      + "across soft navigation (the menu keeps its own defaults)",
  );
}

/**
 * Hand the shell's freshly provided `store` its behaviour under "auto":
 * the active chain as a read-time default, on top of the fold store the
 * previous page left when there is one.
 *
 * `store.get(key)` → the base store's word for the key, else `true` on the
 * active chain, else `undefined` (untouched — HkMenu's own defaults
 * apply). `store.set` writes through to the base store, so the chain never
 * leaves a trace as a user word.
 *
 * DEFENSIVE BY CONTRACT: the decoration overrides two methods of an object
 * the library created. If that object's shape changes — no `get`, a frozen
 * object — nothing is patched, a warning is printed once, and the menu
 * simply keeps its stock behaviour. A pin test drives the real `HkMenu`
 * through this path, so such a change turns the suite red instead of
 * quietly folding the reader's current section away.
 */
export function adoptNavFold(store: MenuGroupState, chain: ComputedRef<ReadonlySet<string>>): void {
  const base = carried ?? store;
  carried = null;
  current = base;
  // The base behaviour under this page's decoration: the pristine pair the
  // map holds for a carried store, or the store's own methods when it is
  // fresh. NEVER the store's current `get` — on a handoff that is the
  // previous page's decoration.
  const basePair =
    (base && pristineFold.get(base)) ??
    (typeof base?.get === "function" && typeof base?.set === "function"
      ? { get: base.get.bind(base), set: base.set.bind(base) }
      : undefined);
  const shape =
    typeof store === "object" &&
    store !== null &&
    typeof base === "object" &&
    base !== null &&
    typeof store.get === "function" &&
    typeof store.set === "function" &&
    typeof basePair?.get === "function" &&
    typeof basePair?.set === "function";
  if (!shape) {
    warnOnce();
    return;
  }
  const get = (key: string): boolean | undefined => basePair!.get(key) ?? (chain.value.has(key) ? true : undefined);
  const set = (key: string, expanded: boolean): void => basePair!.set(key, expanded);
  try {
    // Capture the store's own pair BEFORE the overwrite, once per store:
    // everything a later handoff needs to see through this decoration.
    if (!pristineFold.has(store)) {
      pristineFold.set(store, { get: store.get.bind(store), set: store.set.bind(store) });
    }
    store.get = get;
    if (store !== base) store.set = set;
  } catch {
    warnOnce();
    return;
  }
  // A non-writable property can refuse the assignment without throwing.
  if (store.get !== get || (store !== base && store.set !== set)) warnOnce();
}

/**
 * The soft-navigation handoff: the page being left hands its fold store to
 * its successor. Called by the router's unmount step, before the markup
 * swap. One-shot — the next `adoptNavFold` consumes it; a second handoff
 * with nothing mounted in between carries nothing.
 */
export function handoffNavFold(): void {
  carried = current;
  current = null;
}

/** Forget any pending handoff. For tests: module state outlives a test, so
 *  an `afterEach` here keeps one case's folds out of the next. */
export function resetNavFoldHandoff(): void {
  carried = null;
  current = null;
}

/**
 * Point a store the shell just provided at the page's fold store.
 *
 * `HkMenu` injects the NEAREST provided fold store — the one owned by the
 * component that RENDERS it, i.e. whatever writes the sidebar slot, not the
 * component that authored the slot content (measured against hikari
 * 0.55.525: a store decorated in the page component never reaches a menu
 * written into a child's slot). So the docs shell wraps its `HkMenu` in a
 * component of its own; that wrapper provides a store and this function
 * makes the store a pure conduit to the page's one. Same defensive shape
 * contract as `adoptNavFold`.
 */
export function delegateFold(local: MenuGroupState, owner: MenuGroupState): void {
  const shape =
    typeof local === "object" &&
    local !== null &&
    typeof owner === "object" &&
    owner !== null &&
    typeof local.get === "function" &&
    typeof local.set === "function" &&
    typeof owner.get === "function" &&
    typeof owner.set === "function";
  if (!shape) {
    warnOnce();
    return;
  }
  const read = owner.get.bind(owner);
  const write = owner.set.bind(owner);
  const get = (key: string): boolean | undefined => read(key);
  const set = (key: string, expanded: boolean): void => write(key, expanded);
  try {
    local.get = get;
    local.set = set;
  } catch {
    warnOnce();
    return;
  }
  if (local.get !== get || local.set !== set) warnOnce();
}

/** Is a store waiting for the next mount to adopt? A TEST SEAM. */
export function navFoldHandoffPending(): boolean {
  return carried !== null;
}

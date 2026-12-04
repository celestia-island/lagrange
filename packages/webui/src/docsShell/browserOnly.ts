// Browser-only globals — the line between "this example needs a browser"
// and "this example is broken" for the build-time renderer.
//
// Vue's server renderer has no `window`: a component that reads one of
// these in setup, in an immediate watcher or in render throws a
// ReferenceError there and renders nothing. That is what a dialog opening
// on mount does (`requestAnimationFrame` in the surface machine), and it is
// not a defect — the client mounts the example and it works. An undeclared
// name OUTSIDE this list is a typo in the example, and must keep failing
// the build.

/**
 * Every name the hikari components READ AS A VALUE (measured by grep over
 * hikari's `packages/vue/src`, 2026-12-05: an `instanceof`, a call, a
 * property access — not a type annotation, which is erased and can never
 * throw), and none that an example would plausibly use as a plain variable
 * name: `Node`, `Event`, `status`, `name`… are deliberately absent, so an
 * undeclared one of those is still an authoring error, however browser-ish
 * it looks. This list is the contract — a new name is added when a
 * component starts reading it, never to make a failing example pass; and
 * every name must exist as a global in a browser (a test asks).
 */
export const BROWSER_ONLY_GLOBALS: ReadonlySet<string> = new Set([
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "window",
  "document",
  "navigator",
  "localStorage",
  "sessionStorage",
  "location",
  "history",
  "screen",
  "matchMedia",
  "getComputedStyle",
  "IntersectionObserver",
  "ResizeObserver",
  "MutationObserver",
  "HTMLElement",
  "SVGElement",
  "HTMLCanvasElement",
]);

const REFERENCE_ERROR = /^([A-Za-z_$][\w$]*) is not defined$/;

// One collected render error: Vue's `info` ("setup function", "watcher
// callback", "render function") and the error, or the error alone.
const COLLECTED_ERROR = /^(?:[a-z]+(?: [a-z]+)*: )?([A-Za-z]+Error): (.*)$/;

/** The same judgement over a COLLECTED error line (`${info}: ${name}: ${message}`) — the
 *  form the live-example renderer reports in. */
export function missingBrowserGlobal(entry: string): string | null {
  const match = COLLECTED_ERROR.exec(entry);
  if (match === null || match[1] !== "ReferenceError") return null;
  const name = REFERENCE_ERROR.exec(match[2]!)?.[1];
  return name !== undefined && BROWSER_ONLY_GLOBALS.has(name) ? name : null;
}

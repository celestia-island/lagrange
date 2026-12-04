// SSR injection of the TSX examples (SPEC §3.2): replace each TSX stage's
// no-JS content — the anchor `<!--lg-live-tsx:<tsxKey>-->` AND the fallback
// copy the engine puts after it — with the example's server-rendered HTML.
//
// Split out of `scripts/ssr-docs.ts` — which only runs as a built bundle —
// so the anchor handling, the strict / lenient split and the per-demo error
// wording have an executing gate.
//
// What a reader gets out of it:
//   - no JS: the example's first paint is real markup (the Rust snapshot's
//     twin for the TSX side), styled by the entry sheet;
//   - with JS: the same markup until the stage scrolls into view, when the
//     client mounts the live app over it (docsMain.ts) through the SAME
//     host factory, so the swap changes nothing visually.
//
// EXTENT OF A REPLACEMENT ("整段替换", SPEC §2.2): the stage is
// `<div class="lg-live-stage" … data-live-tsx="KEY"><!--anchor-->FALLBACK</div>`
// and a successful render must leave NO trace of the fallback — swapping
// the comment alone would print "needs JavaScript" right beside a working
// example. Everything from the anchor up to the stage's own closing tag is
// therefore replaced; the stage element itself (the engine's) stays.
//
// THREE OUTCOMES OF A RENDER, NOT TWO. Strict and lenient split the
// FAILURES; a third outcome is neither: an example that needs a browser —
// a dialog that opens on mount, anything measuring or animating — cannot
// be server-rendered, and that is not a defect. Its stage keeps the no-JS
// fallback in BOTH modes and the client mounts it in the browser (the
// documented no-JS contract). Only the failures strict was written for
// still fail it: see `missingBrowserGlobal` (src/docsShell/browserOnly.ts) for
// the line drawn between "the build-time host has no `window`" and "this
// example is broken".
import type { Component } from "vue";
import { renderToString } from "vue/server-renderer";
import { createDemoHost } from "../../src/docsShell/demoHost.ts";
import { missingBrowserGlobal } from "../../src/docsShell/browserOnly.ts";
import type { Manifest } from "../../src/docsShell/template";
import { tsxKey } from "./live-hash";

export type DemoLoader = () => Promise<{ default: Component }>;
export type DemoLoaders = Readonly<Record<string, DemoLoader>>;

/** The anchor the engine leaves in a TSX stage for this lane to fill. */
export function liveDemoAnchor(key: string): string {
  return `<!--lg-live-tsx:${key}-->`;
}

const ANCHOR = /<!--lg-live-tsx:([0-9a-f]{16})-->/g;

/** Every anchor key in a body, in document order, without repeats. */
export function liveDemoAnchors(html: string): string[] {
  const keys: string[] = [];
  for (const match of html.matchAll(ANCHOR)) {
    if (!keys.includes(match[1]!)) keys.push(match[1]!);
  }
  return keys;
}

/** A strict-mode failure. The message always names the three coordinates a
 *  missing example is debugged by: `lang/path/tsxKey`. The `kind` routes the
 *  advice: only a MISSING key wants the docs-tree comparison — an unbounded
 *  stage or a render failure names its own defect, and pointing that at
 *  `LAGRANGE_DOCS_SRC` sends the operator rebuilding the wrong thing
 *  (R9, 2026-12-03). */
export type LiveDemoErrorKind = "missing" | "load" | "unbounded" | "render";

export class LiveDemoSsrError extends Error {
  constructor(
    readonly lang: string,
    readonly path: string,
    readonly tsxKey: string,
    readonly kind: LiveDemoErrorKind,
    detail: string,
  ) {
    super(`ssr-docs: live example ${tsxKey} on ${lang}/${path} ${detail}`);
    this.name = "LiveDemoSsrError";
  }
}

/** The docs-tree comparison for a missing key: names whether the manifest's
 *  own sources hash to the missing key (registry built elsewhere) or not
 *  (the two scanners read different bytes). Lives here so the advice gate
 *  below has an executable unit gate of its own (R10, 2026-12-03: the gate
 *  had no test its mutation could fail). */
export function explainMissingDemo(key: string, manifest: Manifest): string {
  const sources = Object.entries(manifest.demos ?? {}).filter(([, demo]) => demo.tsx !== null);
  for (const [rustKey, demo] of sources) {
    const source = demo.tsx;
    if (source !== null && tsxKey(source) === key) {
      return (
        `the manifest carries this example's source (rustKey ${rustKey}) and it hashes to the same key, `
        + "so the registry was built from a different docs tree — rebuild with LAGRANGE_DOCS_SRC pointing at THIS site's docs"
      );
    }
  }
  return sources.length === 0
    ? "the manifest carries no example sources to compare against (examples without a Rust twin are not listed there)"
    : "no example source in the manifest hashes to this key — the engine and build:demos read different bytes for this fence";
}

/**
 * The advice a strict `LiveDemoSsrError` should carry BEYOND its own
 * message. Only a missing key wants the docs-tree comparison; a load
 * failure wants it too (the manifest hash either indicts the registry's
 * tree or clears it); an unbounded stage and a render failure name their
 * own defect (R10, 2026-12-03: the first cut stripped the advice from load
 * failures, and nothing anywhere tested this gate — a whole-branch
 * mutation passed every other test).
 */
export function explainLiveDemoError(err: LiveDemoSsrError, manifest: Manifest, explainMissing: (key: string, manifest: Manifest) => string): string {
  if (err.kind === "missing" || err.kind === "load") {
    // `ssr-docs: ` prefix kept from the pre-R10 message: operators grep it,
    // and dropping it silently changed the emitted text (found by the
    // wiring pin added in R14', 2026-12-03).
    return `\n  ssr-docs: ${explainMissing(err.tsxKey, manifest)}`;
  }
  return "";
}

/** Replace every occurrence of the anchor — plus the fallback copy that
 *  follows it inside the stage — with `markup`. The stage's closing tag is
 *  kept. Returns null when a stage's end cannot be bounded: a half-swapped
 *  stage (rendered example AND the fallback copy AND the anchor) would make
 *  the client read the leftover anchor as "never rendered" and later
 *  discard real markup (R8, 2026-12-03) — the caller decides strict or
 *  lenient with the context this pure function lacks. */
export function fillLiveStages(html: string, key: string, markup: string): string | null {
  const anchor = liveDemoAnchor(key);
  let out = "";
  let cursor = 0;
  for (;;) {
    const at = html.indexOf(anchor, cursor);
    if (at < 0) {
      out += html.slice(cursor);
      return out;
    }
    out += html.slice(cursor, at) + markup;
    // `from` sits just past the anchor, i.e. INSIDE the stage element.
    const end = stageClose(html, at + anchor.length);
    if (end === null) return null;
    cursor = end;
  }
}

/**
 * Offset of the `</div` that closes the element containing offset `from`
 * (depth 1 = that element), or null when the text runs out first.
 *
 * Counts DIV tags only, skipping comments and quoted attribute values —
 * enough for the engine's stage and the fallback copy inside it, which is
 * plain text or simple markup. Void and self-closing tags never open a
 * level.
 */
function stageClose(html: string, from: number): number | null {
  let i = from;
  let depth = 1;
  while (i < html.length) {
    if (html.startsWith("<!--", i)) {
      const end = html.indexOf("-->", i + 4);
      if (end < 0) return null;
      i = end + 3;
      continue;
    }
    if (html[i] !== "<") {
      const next = html.indexOf("<", i);
      if (next < 0) return null;
      i = next;
      continue;
    }
    if (html.startsWith("</", i)) {
      const end = html.indexOf(">", i);
      if (end < 0) return null;
      if (html.slice(i + 2, end).trim().toLowerCase() === "div") {
        depth -= 1;
        if (depth === 0) return i;
      }
      i = end + 1;
      continue;
    }
    // An opening tag: its name, then its attributes with quoted values
    // skipped, up to the `>`.
    let nameEnd = i + 1;
    while (nameEnd < html.length && !/[\s/>]/.test(html[nameEnd]!)) nameEnd += 1;
    const name = html.slice(i + 1, nameEnd).toLowerCase();
    let k = nameEnd;
    while (k < html.length && html[k] !== ">") {
      const quote = html[k];
      if (quote === '"' || quote === "'") {
        const close = html.indexOf(quote, k + 1);
        if (close < 0) return null;
        k = close + 1;
        continue;
      }
      k += 1;
    }
    if (k >= html.length) return null;
    if (name === "div" && html[k - 1] !== "/") depth += 1;
    i = k + 1;
  }
  return null;
}

export interface InjectLiveDemosOptions {
  /** Page language and language-relative path — error coordinates. */
  lang: string;
  path: string;
  /** The page body as the engine emitted it. */
  html: string;
  /** The `tsxKey`s the manifest lists for this page variant. Anchors are
   *  the ground truth (they are what gets replaced); the list is used to
   *  report drift between the engine's markup and its own manifest. */
  declared?: readonly string[] | undefined;
  /** The registry (`demoLoaders` of `demos.generated.ts`). */
  loaders: DemoLoaders;
  /** `LAGRANGE_DOCS_LENIENT=1`: keep the no-JS fallback and warn instead of
   *  failing. */
  lenient?: boolean;
  /** Receives warnings (drift, lenient degradations). */
  warn?: (line: string) => void;
}

export interface InjectedLiveDemos {
  html: string;
  /** Keys whose markup was rendered into the page. */
  rendered: string[];
  /** Keys left as their no-JS fallback because they FAILED (lenient mode
   *  only — a strict build stops at the first one). */
  kept: string[];
  /** Keys left as their no-JS fallback because they are CLIENT-ONLY (in
   *  both modes), each with the browser globals it touched. Not a warning
   *  per stage: the caller reports each example once. */
  clientOnly: ClientOnlyDemo[];
}

export interface ClientOnlyDemo {
  key: string;
  /** The browser-only globals the example touched, in order of appearance. */
  needs: string[];
}

/** The distinct browser globals a render's errors blame, in order of
 *  appearance — or null as soon as one error is not a missing browser
 *  global (the example is then a failure, not client-only). */
function onlyBrowserGlobals(errors: readonly string[]): string[] | null {
  const names: string[] = [];
  for (const entry of errors) {
    const name = missingBrowserGlobal(entry);
    if (name === null) return null;
    if (!names.includes(name)) names.push(name);
  }
  return names;
}

function describe(err: unknown): string {
  return err instanceof Error ? `${err.name}: ${err.message}` : String(err);
}

/** Replace every anchor of every example with its rendered markup. */
export async function injectLiveDemos(opts: InjectLiveDemosOptions): Promise<InjectedLiveDemos> {
  const { lang, path, loaders } = opts;
  const lenient = opts.lenient === true;
  const warn = opts.warn ?? ((line: string) => console.warn(line));
  const anchored = liveDemoAnchors(opts.html);
  const declared = opts.declared ?? [];
  const where = `${lang}/${path}`;

  // Drift between the engine's markup and its manifest is not this lane's
  // failure to fix — but it is worth a line, because the next thing to
  // break will be traced from here.
  for (const key of declared) {
    if (!anchored.includes(key)) {
      warn(`ssr-docs: ${where}: the manifest lists demo ${key} but the body carries no anchor for it`);
    }
  }
  for (const key of anchored) {
    if (declared.length > 0 && !declared.includes(key)) {
      warn(`ssr-docs: ${where}: the body carries an anchor for demo ${key} that the manifest does not list`);
    }
  }

  let html = opts.html;
  const rendered: string[] = [];
  const kept: string[] = [];
  const clientOnly: ClientOnlyDemo[] = [];
  for (const key of anchored) {
    const loader = loaders[key];
    if (!loader) {
      if (!lenient) {
        throw new LiveDemoSsrError(
          lang,
          path,
          key,
          "missing",
          "is not in the demo registry — `build:demos` scanned a different docs tree "
            + "(set LAGRANGE_DOCS_SRC to the site's docs when running build:docs:all), "
            + "or the fence body differs from what the engine hashed "
            + `(registry holds ${Object.keys(loaders).length} example(s))`,
        );
      }
      kept.push(key);
      warn(`ssr-docs: ${where}: demo ${key} is not in the demo registry — keeping its no-JS fallback`);
      continue;
    }
    // Two different failures meet here, and they must not share an outcome.
    //
    // LOADING the chunk is ENVIRONMENTAL — a deploy window names a bundle
    // that is gone — so it rides the ordinary strict / lenient split: strict
    // fails naming the coordinates, lenient keeps the fallback and warns.
    //
    // A chunk that LOADS but exports nothing usable is an AUTHORING error,
    // and it is refused in BOTH modes. `renderToString` renders such a
    // module as `<!---->` with no error at all, so the render-error path
    // below never sees it; the build-time pre-check usually catches the
    // missing `export default`, but this seam is reached whenever the
    // registry and the manifest come from different docs trees — exactly
    // when that check is silent. An empty stage is not a fallback.
    let demo: unknown;
    try {
      demo = (await loader()).default;
    } catch (err) {
      const detail = `failed to render (${describe(err)})`;
      if (!lenient) throw new LiveDemoSsrError(lang, path, key, "load", detail);
      kept.push(key);
      warn(`ssr-docs: ${where}: demo ${key} failed to load — keeping its no-JS fallback (${detail})`);
      continue;
    }
    if (typeof demo !== "function" && (typeof demo !== "object" || demo === null)) {
      throw new LiveDemoSsrError(
        lang,
        path,
        key,
        "render",
        "has no default-exported Vue component (the fence must `export default` a component)",
      );
    }
    // A render error does NOT reject `renderToString`: the demo host's
    // error handler receives it and the renderer carries on. Collect them
    // here so strict mode can still fail the example.
    const errors: string[] = [];
    let markup: string;
    try {
      // The page locale is installed before each variant is rendered; the
      // host factory states it again so an example never depends on the
      // caller's order.
      const app = await createDemoHost(demo as Component, {
        tsxKey: key,
        lang,
        ssr: true,
        onError: (err, info) => errors.push(`${info}: ${describe(err)}`),
      });
      markup = await renderToString(app);
    } catch (err) {
      errors.push(describe(err));
      markup = "";
    }
    // CLIENT-ONLY comes first: when every error is a missing browser global
    // the example is not broken, so neither mode treats it as a failure —
    // one error of any other kind (a real throw beside the `window` read,
    // an undeclared name outside the list) keeps the example on the
    // strict / lenient split below with the whole detail.
    if (errors.length > 0) {
      const needed = onlyBrowserGlobals(errors);
      if (needed !== null) {
        clientOnly.push({ key, needs: needed });
        continue;
      }
      const detail = errors.join("; ");
      if (!lenient) {
        throw new LiveDemoSsrError(lang, path, key, "render", `failed to render (${detail})`);
      }
      kept.push(key);
      warn(`ssr-docs: ${where}: demo ${key} failed to render — keeping its no-JS fallback (${detail})`);
      continue;
    }
    // The same example can sit on a page more than once: every stage of
    // the key receives the same markup.
    const filled = fillLiveStages(html, key, markup);
    if (filled === null) {
      const detail = "the engine's stage markup is not balanced — the replacement cannot be bounded";
      if (!lenient) throw new LiveDemoSsrError(lang, path, key, "unbounded", detail);
      kept.push(key);
      warn(`ssr-docs: ${where}: demo ${key}: ${detail} — keeping its no-JS fallback`);
      continue;
    }
    html = filled;
    rendered.push(key);
  }
  return { html, rendered, kept, clientOnly };
}

// Rust-snapshot style coverage (SPEC §3.4).
//
// A `hikari rust` fence is rendered at build time into static HTML with the
// component's own class names — the Rust components are the Vue mirror — so
// the page needs the same sheets the Vue component would have imported. A
// component some TSX example uses gets its sheet through that example's
// chunk, but a component that ONLY appears in Rust fences never enters the
// bundle: nothing styles its snapshot. This closes the gap: read the
// identifiers the Rust examples render, open the component sources, and
// import the sheets they declare.
//
// Everything below is pure over injected readers so the matching rules have
// an executing gate; the CLI (`scripts/build-demos.ts`) wires real `fs`.
import { basename, dirname, join, normalize } from "node:path";

/** A component block in a Rust example: `Button { … }`, `Card { … }`. The
 *  SPEC's pattern — a capitalised identifier of two or more characters
 *  directly followed by a brace. `ButtonVariant::Primary` has no brace after
 *  the identifier and does not match; a struct literal in a `let` does (a
 *  false positive costs one "unknown identifier" warning and nothing else). */
const COMPONENT_BLOCK = /([A-Z][A-Za-z0-9]+)\s*\{/g;

/** The identifiers a Rust example renders, first-seen order, de-duplicated. */
export function collectComponentIdentifiers(rustSource: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const match of rustSource.matchAll(COMPONENT_BLOCK)) {
    const id = match[1]!;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/** The relative `import "./….scss"` targets of one component source. */
const SCSS_IMPORT = /^\s*import\s+["'](\.\/[^"']+\.scss)["']\s*;?/gm;

export function componentScssImports(componentSource: string): string[] {
  return [...componentSource.matchAll(SCSS_IMPORT)].map((match) => match[1]!);
}

/** `export { default as HButton } from "./components/HkButton"` → the
 *  barrel's component order. `src/index.ts` re-exports the components in a
 *  fixed sequence; the sheets the TSX lane loads follow it, so the generated
 *  imports follow it too (the cascade between two same-specificity rules
 *  belongs to whichever sheet the barrel loads last). */
export function barrelOrder(barrelSource: string): Map<string, number> {
  const order = new Map<string, number>();
  for (const match of barrelSource.matchAll(/from\s+["']\.\/components\/([A-Za-z0-9_.-]+?)["']/g)) {
    const base = match[1]!.replace(/\.(tsx|ts|jsx|js)$/, "");
    if (!order.has(base)) order.set(base, order.size);
  }
  return order;
}

/** File-name candidates for identifier `X`, in the SPEC's order:
 *  `Hk{X}.tsx` / `H{X}.tsx` / `{X}.tsx` — exact names, no prefix search. */
export function componentFileCandidates(id: string): string[] {
  return [`Hk${id}.tsx`, `H${id}.tsx`, `${id}.tsx`];
}

export interface LiveStylesReader {
  /** The package's `src/components/` directory (absolute). */
  componentsDir: string;
  /** The barrel's component order (see `barrelOrder`). */
  order: ReadonlyMap<string, number>;
  exists(file: string): boolean;
  read(file: string): string;
}

export interface LiveStylesResolution {
  /** Absolute sheet paths, de-duplicated, in barrel order (unlisted
   *  components after the listed ones, by path). */
  scss: string[];
  /** Identifiers with no matching component file — a warning, never a failure. */
  missing: string[];
  /** The component files that were read, in the order they were resolved. */
  files: string[];
}

/** Plain code-unit order — the same order `.sort()` gives a string array:
 *  deterministic on every machine, unlike a locale-aware comparison. */
function byCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Resolve every identifier to its component file and collect the sheets. */
export function resolveLiveStyles(
  identifiers: Iterable<string>,
  reader: LiveStylesReader,
): LiveStylesResolution {
  const found: { path: string; ordinal: number; component: string; declared: number }[] = [];
  const missing: string[] = [];
  const files: string[] = [];
  for (const id of identifiers) {
    const file = componentFileCandidates(id)
      .map((name) => join(reader.componentsDir, name))
      .find((candidate) => reader.exists(candidate));
    if (!file) {
      missing.push(id);
      continue;
    }
    files.push(file);
    const base = basename(file).replace(/\.tsx$/, "");
    const ordinal = reader.order.get(base) ?? Number.MAX_SAFE_INTEGER;
    componentScssImports(reader.read(file)).forEach((relative, declared) => {
      // `declared` keeps a component's own sheets in the order it imports
      // them (path order could put a supplement sheet before its base).
      found.push({ path: normalize(join(dirname(file), relative)), ordinal, component: file, declared });
    });
  }
  // Barrel order across components; declaration order inside one; the
  // component's path only between components the barrel does not list.
  found.sort(
    (a, b) =>
      a.ordinal - b.ordinal ||
      byCodeUnit(a.component, b.component) ||
      a.declared - b.declared,
  );
  const scss: string[] = [];
  const seen = new Set<string>();
  for (const entry of found) {
    if (seen.has(entry.path)) continue;
    seen.add(entry.path);
    scss.push(entry.path);
  }
  return { scss, missing, files };
}

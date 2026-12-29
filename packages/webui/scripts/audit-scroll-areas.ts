// Compile-time audit of scrollable overflow areas — wired AFTER
// `check-ssr-bundle` as the last step of `build:docs:all`.
//
// WHY. Every `overflow: auto|scroll` box the shipped CSS or the landed HTML
// can create is a potential browser-native scrollbar: the exact defect this
// package keeps fixing (2026-11-27 user report "右侧滚动条怎么是原生的…",
// 2026-12-05 code-card report). hikari holds a source-level contract for its
// OWN sheets (nativeScrollbar.contract.test.ts: every scroll box must carry
// `scrollbar-width:none`), but nothing read what THIS package ships and
// lands — the docs scss, the client bundle and the rendered pages. Rules were
// added and re-armed between gates; happy-dom lays nothing out, so a native
// bar is invisible to every other test here.
//
// WHAT. Read a BUILT out directory (the shape the engine's webui lane
// writes, and the one `check-ssr-bundle` produces for its fixture site) and
// report two kinds of finding:
//
//   css    — a rule in `assets/docs/*.css` whose body declares
//            `overflow(-x|-y): auto|scroll`, unless the SAME rule body also
//            carries `scrollbar-width: none`, or the same file gives the
//            selector a `::-webkit-scrollbar { display: none }`, or the
//            selector hits the allowlist below;
//   inline — an element of a landed page whose `style="…overflow…"` makes it
//            a scroll container, unless its own class hits the allowlist.
//            This lane only reports what the artifacts really contain, so a
//            dead CSS rule that matches no real markup still warns from the
//            CSS lane while the pages stay clean.
//
// Out of scope, on purpose: `assets/vendor/*.css` (katex — vendored, not
// this family's skin) and `hidden/clip/visible` boxes (not scroll
// containers). Everything else IS audited — hikari's own sheets included
// (lane `engine` for the sheet site.rs:586-592 writes, `client` for the
// bundle's): this audit observes the landed CSS and trusts no upstream.
// hikari's source contract test does not ship in the install tree, so a
// blanket `.hk-`/`.hi-` exemption would be trust, not observation (R1) —
// exemptions are per-class, each naming the mechanism that manages the
// surface, and every other bare surface lands in the ratchet baseline.
// CSS nesting is not parsed: a rule containing a nested block is reported
// as `unparsed-nesting` (fail-visible accounting) instead of silently
// skipping the nested declarations. This script never edits styles: a
// finding is a WARNING the ratchet already knows (baseline) or a FAILURE
// the author must answer.
//
// RATCHET. `scroll-audit-baseline.json` beside this script holds the stable
// fingerprints of every finding that exists today. A finding outside the
// baseline exits 1 and reds the build; a baseline finding warns per run
// (that warning IS the "this position may render a native scrollbar" nag);
// a baseline entry whose finding disappeared is reported with `ratchet:` so
// someone can run `--tighten`, never so the pass is silent. A missing
// baseline fails the check; `--tighten` seeds it once (and afterwards only
// ever shrinks it: a run with NEW findings refuses to tighten).
//
//   node scripts/audit-scroll-areas.ts                # check (default)
//   node scripts/audit-scroll-areas.ts --out <dir>    # check a real out tree
//   node scripts/audit-scroll-areas.ts --tighten      # seed / shrink baseline
//   node scripts/audit-scroll-areas.ts --selftest     # offline, no build
//
// Exit codes: 0 clean (warnings allowed), 1 a new finding or an unreadable
// baseline, 2 usage or an out directory that cannot be read.
import { existsSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
export const pkgRootOfScrollAudit = resolve(here, "..");
export const BASELINE = join(here, "scroll-audit-baseline.json");
/** The engine's own sheet name (src/site.rs writes exactly this one). */
export const ENGINE_SHEET = "hikari-components.css";
const CLIENT_ASSETS = ["assets", "docs"] as const;
/** The check-ssr-bundle fixture runs, in preference order: the strict run
 *  writes the full site when the registry holds an example; the lenient run
 *  is the fallback that always writes it (empty registry / client-only). */
const SCRATCH_OUTS = [
  ["dist-docs", "selfcheck", "strict"],
  ["dist-docs", "selfcheck", "lenient"],
] as const;

// ── findings ────────────────────────────────────────────────────────────────

export interface ScrollFinding {
  /** Path relative to the out root (advisory — see fingerprintOf). */
  file: string;
  kind: "css" | "inline" | "unparsed-nesting";
  /** The selector segment (css) or `tag.class.class` label (inline). */
  target: string;
  /** Normalized declaration, e.g. `overflow-x: auto`; for
   *  `unparsed-nesting` the nested block's prelude text. */
  declaration: string;
  /** 1-based line in the file (positions survive comment stripping). */
  line: number;
  /** Why this is reported, naming what would have exempted it. */
  reason: string;
}

/** The STABLE half of a finding — what the ratchet compares.
 *
 *  The file path is advisory, not part of the fingerprint, for two artifact
 *  realities a "file + target + declaration" fingerprint cannot survive:
 *  the client stylesheet's name carries a content hash that churns on every
 *  build (`style-D41j9abc.css`), and every landed page re-instantiates the
 *  same components under `<lang>/<path>.html`, so a file-carrying fingerprint
 *  would red the build on every new page or translation. CSS findings keep a
 *  stable LANE tag instead (`client` vs the engine's `hikari-components.css`);
 *  inline findings compare on the element + declaration alone. */
export function fingerprintOf(f: ScrollFinding): string {
  const lane = f.kind === "inline" ? null : basenameIsEngineSheet(f.file) ? "engine" : "client";
  return [f.kind, lane, f.target, f.declaration].filter((part) => part !== null).join(" | ");
}

/** The lane a stylesheet belongs to: the engine's sheet (site.rs writes
 *  exactly this one name) or everything else from the client bundle. The
 *  ONE basename predicate — fingerprinting, baseline entries and the
 *  scanned-lane set all read it, so none can drift from the others. */
export function laneOfSheet(file: string): "engine" | "client" {
  return (file.split("/").pop() ?? file) === ENGINE_SHEET ? "engine" : "client";
}

function basenameIsEngineSheet(file: string): boolean {
  return laneOfSheet(file) === "engine";
}

// ── allowlist ───────────────────────────────────────────────────────────────

/** Why a scroll container may stay native without this audit nagging.
 *
 *  This is NOT an escape hatch for new surfaces: every entry names a design
 *  already pinned by another gate. A surface that fits none of these is a
 *  finding. */
export interface AllowEntry {
  /** `class` — a class token equal to `value`; `prefix` — a class token
   *  starting with `value`; `family` — the selector text contains `value`
   *  (the host and its whole descendant family); `selector` — the exact
   *  normalized selector segment equals `value` (the precision of the old
   *  baseline entries: no ancestor/descendant widening). */
  mode: "class" | "prefix" | "family" | "selector";
  value: string;
  reason: string;
}

export const ALLOWLIST: AllowEntry[] = [
  {
    mode: "family",
    value: ".lagrange-docs-table-scroll",
    reason:
      "runtime upgrade shell: the build wraps every body table in this host and the boot pass hands scrolling to an inner viewport with hikari's ONE overlay scrollbar ([data-overlay]); no-JS keeps the host itself as the native scroller — the documented progressive-enhancement shape (docsShell.scss, tableScrollShell.test.ts)",
  },
  {
    mode: "family",
    value: ".lagrange-docs-code-scroll",
    reason:
      "runtime upgrade shell: mountCodeScrollShells wraps every body code card's pre in this rail host and attaches the family overlay scrollbar; no-JS keeps the pre's native bar (docsShell.scss, codeScrollShell.test.ts)",
  },
  {
    mode: "selector",
    value: ".lagrange-docs-body .lagrange-docs-diagram-scroll",
    reason:
      "runtime upgrade shell host: mountDiagramPreviewScrollShells wraps every body diagram preview (.lg-diagram-preview) in this rail host and attaches the family overlay scrollbar on both axes ([data-overlay]); no-JS keeps the preview's native bars (docsContent.scss, diagramPreviewScrollShell.test.ts). EXACT selector (the compiled host rule, not a family): a descendant rule like .lagrange-docs-body .lagrange-docs-diagram-scroll .katex is a separate surface and stays reported",
  },
  {
    mode: "selector",
    value: ".lagrange-docs-body .lagrange-docs-live-scroll",
    reason:
      "runtime upgrade shell host: mountLiveStageScrollShells wraps every body live stage (.lg-live-stage) in this rail host and attaches the family overlay scrollbar on both axes ([data-overlay]); the SSR stage node is never rebuilt, so one boot pass owns it, and no-JS keeps the stage's native bars (docsContent.scss, liveStageScrollShell.test.ts). EXACT selector (the compiled host rule, not a family): a descendant rule like .lagrange-docs-body .lagrange-docs-live-scroll pre is a separate surface and stays reported",
  },
  {
    mode: "selector",
    value: ".lagrange-docs-snippet-scroll>table",
    reason:
      "runtime upgrade shell host's inner scroller: the search reconcile wraps every markdown table inside a search hit snippet in this rail host (.lagrange-docs-snippet-scroll) and attaches the family overlay scrollbar; the table's overflow-x lives under this host because the search surface is client-rendered only (docsShell.scss, searchSnippetScrollShell.test.ts). EXACT selector in the shipped (minified) form .lagrange-docs-snippet-scroll>table — comparison strips combinator whitespace, so the expanded .lagrange-docs-snippet-scroll > table is the same selector; a descendant rule like .lagrange-docs-snippet-scroll table p is a separate surface and stays reported",
  },
  {
    mode: "selector",
    value: ".lagrange-docs-body .lg-diagram-preview",
    reason:
      "the pre-boot native scroller of the diagram preview shell: the renderer emits this class (render.rs) and only the boot pass (or the per-toggle pane reconcile) wraps it in .lagrange-docs-diagram-scroll[data-overlay] — the shell class does not exist before the script runs, so the rule carrying the preview's overflow can never name it. The no-JS page keeps that native scroller (progressive-enhancement shape, pinned by docsContent.scss + diagramPreviewScrollShell.test.ts + diagramCardLayout.test.ts). EXACT selector (the old baseline entry's exact selector, not a family): a rule mentioning .lg-diagram-preview in another chain (a descendant like .lg-diagram-preview p, or the class alone) is a separate surface and stays reported — no family-width exemption. Same shape as the code shell's .hk-code-highlight-code baseline entry, except this sheet is ours — allowlisted here instead of baselined.",
  },
  {
    mode: "selector",
    value: ".lagrange-docs-body .lg-live-stage",
    reason:
      "the pre-boot native scroller of the live stage shell: the renderer emits this class (render.rs) and only the boot pass wraps it in .lagrange-docs-live-scroll[data-overlay]. A no-JS page must still scroll the build-rendered example inside the stage's 70vh box (the card clips it), so the base overflow rule stays and this EXACT-selector entry documents it (the old baseline entry's selector, not a family: a descendant rule like .lg-live-stage pre stays reported) (docsContent.scss, liveStageScrollShell.test.ts + liveCardStyles.test.ts)",
  },
  {
    mode: "family",
    value: ".xterm",
    reason:
      "a THIRD-PARTY sheet: hikari's HkTerminal (packages/vue/src/components/HkTerminal.tsx:16) imports @xterm/xterm/css/xterm.css statically, so every bundle that renders the terminal demo carries `.xterm .xterm-viewport { overflow-y: scroll }` (xterm drives that viewport itself — its own chrome, its own scroll position, no overlay hook). Not a host surface this audit can upgrade and not ours to restyle: the host owns the terminal's OUTER box (`.hk-terminal` is `overflow: hidden` and paints no bar of its own), the inner viewport is xterm's. Pinned by the selftest + vitest twins (MUT:allow-xterm) — if xterm ever ships a managed bar this entry is what --tighten drops.",
  },
  {
    mode: "family",
    value: ".lagrange-docs-search-panel",
    reason:
      "the search modal panel: the modal BODY is the one scroll container and already carries the family's overlay bar, so a rule nested under the panel selector is a deliberate panel-design decision, pinned at source level by docsSearchBox.test.tsx (docsShell.scss search-results comment)",
  },
];

/** Boundary-safe class-token test in a selector: `.foo` must not also
 *  match `.foo-bar`. */
export function selectorHasClass(selector: string, cls: string): boolean {
  let at = selector.indexOf(`.${cls}`);
  while (at >= 0) {
    const after = selector[at + cls.length + 1];
    if (after === undefined || !/[\w-]/.test(after)) return true;
    at = selector.indexOf(`.${cls}`, at + 1);
  }
  return false;
}

/** Does one CSS selector segment hit an allowlist entry? A `family` value
 *  naming a class matches the class TOKEN anywhere in the chain (host,
 *  state, descendants) — boundary-safe, so a lookalike suffix class is NOT
 *  the family; a non-class value (an element selector with `:not()`) is
 *  matched as a substring; a `selector` value must equal the whole
 *  normalized selector segment exactly (no ancestor/descendant widening),
 *  with both sides run through the same combinator-whitespace normalizer so
 *  the expanded SCSS form and the minified shipped form compare equal. */
export function allowlistedSelector(segment: string, allowlist: AllowEntry[] = ALLOWLIST): AllowEntry | null {
  for (const entry of allowlist) {
    if (entry.mode === "class" && selectorHasClass(segment, entry.value)) return entry;
    if (entry.mode === "prefix" && new RegExp(`(^|[\\s,+>~(])\\.${escapeRegExp(entry.value)}`).test(segment)) return entry;
    if (entry.mode === "family" && (entry.value.startsWith(".") ? selectorHasClass(segment, entry.value.slice(1)) : segment.includes(entry.value))) return entry;
    if (entry.mode === "selector" && normalizeSelectorSegment(segment) === normalizeSelectorSegment(entry.value)) return entry;
  }
  return null;
}

/** Does one element's class token hit an allowlist entry? `family` degrades
 *  to equality: an element's own class list cannot express ancestry, and
 *  `selector` entries never match class tokens (they exempt one selector). */
export function allowlistedClass(token: string, allowlist: AllowEntry[] = ALLOWLIST): AllowEntry | null {
  for (const entry of allowlist) {
    if (entry.mode === "class" && token === entry.value) return entry;
    if (entry.mode === "prefix" && token.startsWith(entry.value)) return entry;
    if (entry.mode === "family" && token === entry.value.replace(/^\./, "")) return entry;
  }
  return null;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// ── CSS text → findings ─────────────────────────────────────────────────────

/** Comment text blanked, newlines kept: identical byte offsets and line
 *  numbers afterwards, so findings point at the real line. Same two shapes
 *  as liveCardStyles.test.ts's strip (block comments; `//` line comments
 *  with the `https://` guard). */
export function stripCssComments(css: string): string {
  return css
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
    .replace(/(^|[^:])\/\/[^\n]*/g, (m, keep: string) => keep + " ".repeat(m.length - keep.length));
}

export interface CssDecl {
  /** The declaration text, trimmed (`prop: value`). */
  text: string;
  /** Absolute index of the declaration's first byte in the same text the
   *  rule indexes refer to (pre-strip positions are preserved). */
  index: number;
}

export interface CssRule {
  /** The rule's selector text, whitespace-normalized. */
  selector: string;
  /** The rule's own depth-0 declarations. */
  decls: CssDecl[];
  /** Preludes of blocks nested INSIDE this rule (a rule-in-rule, or an
   *  at-rule-in-rule). Non-empty = the audit did not parse this rule's
   *  body and says so (`unparsed-nesting`) instead of silently skipping
   *  the nested declarations. Flat CSS never trips this; the repo's
   *  sheets are flat. */
  nested: string[];
  /** Index of the rule's `{` in the text. */
  open: number;
}

type ParseFrame = { kind: "at"; prelude: string } | { kind: "rule"; rule: CssRule } | { kind: "skipped" };

/** Every style rule at any brace depth (at-rule blocks descended, not
 *  reported as rules). Strings are skipped so `content: "{"` cannot
 *  desync the brace count. A block opened inside a RULE marks that rule
 *  `nested` — fail-visible, never parsed: the whole nested subtree is
 *  covered by the parent's `unparsed-nesting` accounting and none of it
 *  is judged as its own rules (a garbage or real prelude can never be
 *  absorbed by the allowlist). */
export function parseCssRules(text: string): CssRule[] {
  const rules: CssRule[] = [];
  const stack: ParseFrame[] = [];
  let preludeStart = 0;
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"' || ch === "'") {
      i = skipString(text, i);
      continue;
    }
    if (ch === "{") {
      const prelude = text.slice(preludeStart, i).replace(/\s+/g, " ").trim();
      const parent = stack[stack.length - 1];
      if (parent !== undefined && parent.kind === "rule") {
        // Any block inside a rule (nested rule or at-rule) is unparsed
        // nesting; the parent rule's body is reported, not scanned.
        parent.rule.nested.push(prelude.length > 0 ? prelude : "(anonymous block)");
        stack.push({ kind: "skipped" });
        preludeStart = i + 1;
        i += 1;
        continue;
      }
      if (parent !== undefined && parent.kind === "skipped") {
        stack.push({ kind: "skipped" });
        preludeStart = i + 1;
        i += 1;
        continue;
      }
      if (prelude.startsWith("@")) {
        stack.push({ kind: "at", prelude });
      } else {
        const rule: CssRule = { selector: prelude, decls: [], nested: [], open: i };
        rules.push(rule);
        stack.push({ kind: "rule", rule });
      }
      preludeStart = i + 1;
      i += 1;
      continue;
    }
    if (ch === "}") {
      stack.pop();
      preludeStart = i + 1;
      i += 1;
      continue;
    }
    if (ch === ";") {
      // A declaration terminator — including one right before a nested
      // block, whose prelude must be the nested selector alone, never
      // "outer declaration text; nested selector".
      preludeStart = i + 1;
    }
    i += 1;
  }
  for (const rule of rules) rule.decls = depthZeroDecls(text, rule.open + 1);
  return rules;
}

/** From `from` (just past a rule's `{`) to the rule's matching `}`: the
 *  `;`-separated segments at depth 0. Nested blocks are skipped. Each
 *  declaration's index skips its leading whitespace, so the line number
 *  points at the declaration, not at the preceding comment's tail. */
function depthZeroDecls(text: string, from: number): CssDecl[] {
  const decls: CssDecl[] = [];
  const push = (raw: string, start: number): void => {
    const trimmed = raw.trim();
    if (trimmed.length === 0) return;
    decls.push({ text: trimmed, index: start + (raw.length - raw.trimStart().length) });
  };
  let depth = 0;
  let start = from;
  let i = from;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"' || ch === "'") {
      i = skipString(text, i);
      continue;
    }
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      if (depth === 0) break;
      depth -= 1;
    } else if (ch === ";" && depth === 0) {
      push(text.slice(start, i), start);
      start = i + 1;
    }
    i += 1;
  }
  push(text.slice(start, i), start);
  return decls;
}

/** Index just past a quoted string's closing quote (escapes honored). */
function skipString(text: string, open: number): number {
  const quote = text[open];
  let i = open + 1;
  while (i < text.length) {
    if (text[i] === "\\") {
      i += 2;
      continue;
    }
    if (text[i] === quote) return i + 1;
    i += 1;
  }
  return i;
}

/** Split a selector list on top-level commas (not inside :not()/[attr]). */
export function selectorSegments(selector: string): string[] {
  const segments: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < selector.length; i += 1) {
    const ch = selector[i];
    if (ch === "(" || ch === "[") depth += 1;
    else if (ch === ")" || ch === "]") depth -= 1;
    else if (ch === "," && depth === 0) {
      segments.push(selector.slice(start, i));
      start = i + 1;
    }
  }
  segments.push(selector.slice(start));
  return segments.map(normalizeSelectorSegment).filter((s) => s.length > 0);
}

/** Canonical selector text for comparison: whitespace collapsed and trimmed,
 *  and the combinators `>`, `+`, `~` written without surrounding spaces — the
 *  minifier drops those spaces, so `.a > .b` (SCSS output) and `.a>.b` (Vite
 *  build) are the SAME selector and must compare equal. Quotes are copied
 *  literally so an attribute value's spaces/combinators are never rewritten. */
export function normalizeSelectorSegment(segment: string): string {
  let out = "";
  let quote: string | null = null;
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]!;
    if (quote !== null) {
      out += ch;
      if (ch === "\\" && i + 1 < segment.length) {
        out += segment[i + 1]!;
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      continue;
    }
    if (/\s/.test(ch)) {
      let j = i + 1;
      while (j < segment.length && /\s/.test(segment[j]!)) j += 1;
      const prev = out[out.length - 1];
      const next = segment[j];
      if (prev !== undefined && next !== undefined && !/[>+~]/.test(prev) && !/[>+~]/.test(next)) out += " ";
      i = j - 1;
      continue;
    }
    out += ch;
  }
  return out.trim();
}

const AXIS_SCROLL_RE = /^overflow(?:-x|-y)?$/i;
/** `overlay` is the legacy spelling of a scroll container (Chromium kept it
 *  scrolling until removed); audit it with `auto`/`scroll`. */
const SCROLL_VALUES = new Set(["auto", "scroll", "overlay"]);

/** `prop value` from one declaration text, or null. Value lowercased,
 *  whitespace-collapsed, `!important` dropped. */
function parseDecl(decl: string): { prop: string; value: string } | null {
  const colon = decl.indexOf(":");
  if (colon <= 0) return null;
  const prop = decl.slice(0, colon).trim();
  const value = decl
    .slice(colon + 1)
    .replace(/!important/i, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  return { prop, value };
}

/** Which axes a value scrolls: `overflow: a` sets both, `overflow: a b`
 *  sets x then y. */
export function scrollingAxes(prop: string, value: string): { x: boolean; y: boolean } {
  const parts = value.split(/\s+/);
  const at = (idx: number): boolean => SCROLL_VALUES.has(parts[idx] ?? parts[0] ?? "");
  if (/-x$/i.test(prop)) return { x: at(0), y: false };
  if (/-y$/i.test(prop)) return { x: false, y: at(0) };
  return parts.length >= 2 ? { x: at(0), y: at(1) } : { x: at(0), y: at(0) };
}

const BARE_WEBKIT_RE = /::-webkit-scrollbar(?![\w-])/;

/** True when the selector is ONE compound (no top-level descendant/child
 *  combinator); `:not(...)`/`[attr]` internals don't count. */
function isSingleCompound(selector: string): boolean {
  let depth = 0;
  for (let i = 0; i < selector.length; i += 1) {
    const ch = selector[i];
    if (ch === "(" || ch === "[") depth += 1;
    else if (ch === ")" || ch === "]") depth -= 1;
    else if (depth === 0 && (ch === ">" || ch === "+" || ch === "~" || /\s/.test(ch))) return false;
  }
  return depth === 0;
}

/** Selectors whose webkit scrollbar a rule in this set hides. Narrowed in
 *  R3: a hide rule exempts ONLY when its base is a single compound and
 *  equals the overflow rule's segment exactly. Overflow does NOT inherit —
 *  a descendant (`.y .x`) or differently-scoped compound (`.wrap .x`)
 *  renders its OWN scrollbar and needs its OWN hide declaration, so
 *  ancestor and compound forms stay reported. */
function webkitHiddenSelectors(rules: CssRule[]): Set<string> {
  const hidden = new Set<string>();
  for (const rule of rules) {
    const displayNone = rule.decls.some((decl) => {
      const parsed = parseDecl(decl.text);
      return parsed !== null && parsed.prop.toLowerCase() === "display" && parsed.value === "none";
    });
    if (!displayNone) continue;
    for (const segment of selectorSegments(rule.selector)) {
      if (!BARE_WEBKIT_RE.test(segment)) continue;
      const base = segment.replace(BARE_WEBKIT_RE, "").replace(/\s+/g, " ").trim();
      if (base.length > 0 && isSingleCompound(base)) hidden.add(base);
    }
  }
  return hidden;
}

export function cssScrollFindings(text: string, file: string, allowlist: AllowEntry[] = ALLOWLIST): ScrollFinding[] {
  const stripped = stripCssComments(text);
  const rules = parseCssRules(stripped);
  const webkitNone = webkitHiddenSelectors(rules);
  const findings: ScrollFinding[] = [];
  const reported = new Set<string>();
  for (const rule of rules) {
    if (rule.nested.length > 0) {
      // Fail-visible accounting: the nested block's declarations were NOT
      // audited (a scrollbar-width sitting only in the nested block, or an
      // overflow only there, can be neither exempted nor reported).
      findings.push({
        file,
        kind: "unparsed-nesting",
        target: rule.selector,
        declaration: `unparsed nested block(s): ${rule.nested.join(" ; ")}`,
        line: lineOf(stripped, rule.open),
        reason: "this rule carries CSS nesting, which this audit does not parse — its nested declarations are unaudited; flatten the rule or account for it in the baseline (fail-visible instead of a silent skip)",
      });
      continue;
    }
    const managedHere = rule.decls.some((decl) => {
      const parsed = parseDecl(decl.text);
      return parsed !== null && parsed.prop.toLowerCase() === "scrollbar-width" && parsed.value === "none";
    });
    for (const decl of rule.decls) {
      const parsed = parseDecl(decl.text);
      if (parsed === null || !AXIS_SCROLL_RE.test(parsed.prop)) continue;
      const axes = scrollingAxes(parsed.prop, parsed.value);
      if (!axes.x && !axes.y) continue;
      for (const segment of selectorSegments(rule.selector)) {
        if (managedHere || webkitNone.has(segment) || allowlistedSelector(segment, allowlist) !== null) continue;
        const declaration = `${parsed.prop.toLowerCase()}: ${parsed.value}`;
        // The same selector+declaration can repeat (base rule + media
        // query); the ratchet sees one fingerprint, so report it once.
        const dedupe = `${segment} :: ${declaration}`;
        if (reported.has(dedupe)) continue;
        reported.add(dedupe);
        findings.push({
          file,
          kind: "css",
          target: segment,
          declaration,
          line: lineOf(stripped, decl.index),
          reason: "no scrollbar-width:none in the rule body, no ::-webkit-scrollbar{display:none} for this selector, and not allowlisted — may render a browser-native scrollbar",
        });
      }
    }
  }
  return findings;
}

function lineOf(text: string, at: number): number {
  let line = 1;
  for (let i = 0; i < at && i < text.length; i += 1) {
    if (text[i] === "\n") line += 1;
  }
  return line;
}

// ── HTML text → findings ────────────────────────────────────────────────────

const TAG_RE = /<([a-zA-Z][a-zA-Z0-9-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/g;
const STYLE_ATTR_RE = (quote: string): RegExp => new RegExp(`\\bstyle\\s*=\\s*${quote}([^${quote}]*)${quote}`, "i");
const CLASS_ATTR_RE = (quote: string): RegExp => new RegExp(`\\bclass\\s*=\\s*${quote}([^${quote}]*)${quote}`, "i");

/** One finding per DISTINCT element + declaration, returning THIS call's
 *  new findings only: the same shell element repeats on every page and the
 *  ratchet compares fingerprints without the file (see fingerprintOf), so
 *  `seen` carries the run-wide deduplication state across a whole run —
 *  the caller grows by exactly each page's new findings instead of
 *  re-collecting every earlier page's, and the first sighting's file and
 *  line stay the example. */
export function htmlScrollFindings(html: string, file: string, allowlist: AllowEntry[] = ALLOWLIST, seen: Map<string, ScrollFinding> = new Map()): ScrollFinding[] {
  const fresh: ScrollFinding[] = [];
  for (const match of html.matchAll(TAG_RE)) {
    const tag = match[1]!.toLowerCase();
    const attrs = match[2] ?? "";
    const style = (attrs.match(STYLE_ATTR_RE('"')) ?? attrs.match(STYLE_ATTR_RE("'")) ?? [])[1] ?? "";
    const cls = (attrs.match(CLASS_ATTR_RE('"')) ?? attrs.match(CLASS_ATTR_RE("'")) ?? [])[1] ?? "";
    if (style.length === 0) continue;
    const classTokens = cls.split(/\s+/).filter((t) => t.length > 0);
    for (const decl of style.split(";")) {
      const parsed = parseDecl(decl);
      if (parsed === null || !AXIS_SCROLL_RE.test(parsed.prop)) continue;
      const axes = scrollingAxes(parsed.prop, parsed.value);
      if (!axes.x && !axes.y) continue;
      const label = [tag, ...[...classTokens].sort()].join(".");
      const declaration = `${parsed.prop.toLowerCase()}: ${parsed.value}`;
      const fingerprint = `inline | ${label} | ${declaration}`;
      if (seen.has(fingerprint)) continue;
      const allow = classTokens.map((t) => allowlistedClass(t, allowlist)).find((hit) => hit !== null) ?? null;
      if (allow !== null) continue;
      const finding: ScrollFinding = {
        file,
        kind: "inline",
        target: label,
        declaration,
        line: lineOf(html, match.index ?? 0),
        reason: `inline style makes this element a scroll container; its classes (${classTokens.join(", ") || "none"}) hit no allowlist entry — may render a browser-native scrollbar`,
      };
      seen.set(fingerprint, finding);
      fresh.push(finding);
    }
  }
  return fresh;
}

// ── ratchet ─────────────────────────────────────────────────────────────────

export interface BaselineEntry {
  kind: "css" | "inline" | "unparsed-nesting";
  /** css and unparsed-nesting findings: `client` or `engine`; inline
   *  findings omit it. */
  lane?: "client" | "engine";
  target: string;
  declaration: string;
  /** Why this bare surface is accepted for now (an accepted native bar,
   *  its reachability, the wave that will fix it). Advisory — never part
   *  of the fingerprint. --tighten carries a curated reason over to the
   *  rewritten file when the entry persists. */
  reason?: string;
}

export interface BaselineFile {
  $comment?: string | string[];
  entries: BaselineEntry[];
}

export function entryFingerprint(e: BaselineEntry): string {
  return [e.kind, e.lane ?? null, e.target, e.declaration].filter((part) => part !== null).join(" | ");
}

export function findingToEntry(f: ScrollFinding): BaselineEntry {
  return f.kind === "inline"
    ? { kind: "inline", target: f.target, declaration: f.declaration }
    : { kind: f.kind, lane: basenameIsEngineSheet(f.file) ? "engine" : "client", target: f.target, declaration: f.declaration };
}

export interface Ratchet {
  /** Findings with no baseline entry — each reds the build. */
  added: ScrollFinding[];
  /** Findings the baseline already holds — warned, never fatal. */
  persistent: ScrollFinding[];
  /** Baseline entries whose finding disappeared from a lane this run
   *  scanned — reported with `ratchet:`, cleared by --tighten. */
  closed: BaselineEntry[];
  /** Baseline entries whose lane this run did NOT scan (e.g. the engine
   *  sheet is absent from a fixture-only out directory). Neither closed
   *  nor tightened away: the run cannot judge them. */
  unjudged: BaselineEntry[];
}

/** `presentLanes` = the lanes this run actually scanned (CSS sheets read).
 *  A lane-holding entry can only be judged closed when its lane was
 *  scanned; otherwise it is `unjudged` — reporting it closed would let a
 *  fixture-only run retire real engine-lane accounting. */
/** Whether this run can judge a baseline entry at all. `presentLanes`
 *  undefined = the legacy judge-everything path (pure-function tests);
 *  otherwise an inline entry needs the pages lane scanned and a
 *  lane-carrying entry needs its own lane scanned. ONE predicate for both
 *  the closed decision and the tighten carry decision — an HTML-only run
 *  and a CSS-only run stay symmetric. */
function entryJudged(entry: BaselineEntry, presentLanes?: ReadonlySet<string>): boolean {
  if (presentLanes === undefined) return true;
  if (entry.kind === "inline") return presentLanes.has("pages");
  return entry.lane !== undefined && presentLanes.has(entry.lane);
}

export function compareFindings(current: ScrollFinding[], baseline: BaselineFile, presentLanes?: ReadonlySet<string>): Ratchet {
  const held = new Map<string, BaselineEntry>();
  for (const entry of baseline.entries) held.set(entryFingerprint(entry), entry);
  const added: ScrollFinding[] = [];
  const persistent: ScrollFinding[] = [];
  const seen = new Set<string>();
  for (const finding of current) {
    const fp = fingerprintOf(finding);
    seen.add(fp);
    if (held.has(fp)) persistent.push(finding);
    else added.push(finding);
  }
  const closed: BaselineEntry[] = [];
  const unjudged: BaselineEntry[] = [];
  for (const entry of baseline.entries) {
    if (seen.has(entryFingerprint(entry))) continue;
    (entryJudged(entry, presentLanes) ? closed : unjudged).push(entry);
  }
  return { added, persistent, closed, unjudged };
}

/** Read + shape-check the baseline. A missing or malformed file never
 *  becomes an empty pass (`problem` names it). */
export function readBaseline(path: string = BASELINE): { baseline?: BaselineFile; problem?: string } {
  if (!existsSync(path)) {
    return { problem: `no baseline at ${relative(pkgRootOfScrollAudit, path)} — review the findings, then seed it once with --tighten` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    return { problem: `baseline is not valid JSON: ${(err as Error).message}` };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return { problem: "baseline must be a JSON object" };
  const obj = parsed as Record<string, unknown>;
  if (!Array.isArray(obj.entries)) return { problem: 'baseline needs an "entries" array' };
  const entries: BaselineEntry[] = [];
  for (const raw of obj.entries) {
    if (raw === null || typeof raw !== "object") return { problem: "every baseline entry must be an object" };
    const e = raw as Record<string, unknown>;
    const kindOk = e.kind === "css" || e.kind === "inline" || e.kind === "unparsed-nesting";
    if (!kindOk || typeof e.target !== "string" || typeof e.declaration !== "string") {
      return { problem: `baseline entry needs kind "css"|"inline"|"unparsed-nesting", target and declaration strings: ${JSON.stringify(raw)}` };
    }
    if (e.kind === "inline" && e.lane !== undefined) return { problem: `inline baseline entry must not carry a lane: ${JSON.stringify(raw)}` };
    if (e.kind !== "inline" && e.lane !== "client" && e.lane !== "engine") {
      return { problem: `${e.kind} baseline entry needs lane "client"|"engine": ${JSON.stringify(raw)}` };
    }
    if (e.reason !== undefined && typeof e.reason !== "string") return { problem: `baseline entry reason must be a string: ${JSON.stringify(raw)}` };
    entries.push(e as unknown as BaselineEntry);
  }
  const comment = obj.$comment;
  return { baseline: { $comment: typeof comment === "string" || Array.isArray(comment) ? comment : undefined, entries } };
}

export function baselineJson(baseline: BaselineFile): string {
  const sorted = [...baseline.entries].sort((a, b) => entryFingerprint(a).localeCompare(entryFingerprint(b)));
  return `${JSON.stringify({ $comment: baseline.$comment ?? [], entries: sorted }, null, 2)}\n`;
}

/** Baseline entries for the current findings, carrying each persistent
 *  entry's curated `reason` over from the baseline being rewritten (the
 *  audit's generic finding reason is only the fallback for new entries).
 *  Entries this run could not judge (their lane was not scanned) are
 *  carried over verbatim — a fixture-only run must not retire
 *  engine-lane accounting. Same predicate as the closed decision. */
export function tightenedEntries(current: ScrollFinding[], previous: BaselineFile | undefined, presentLanes?: ReadonlySet<string>): BaselineEntry[] {
  const curated = new Map<string, string>();
  for (const entry of previous?.entries ?? []) {
    if (typeof entry.reason === "string" && entry.reason.length > 0) curated.set(entryFingerprint(entry), entry.reason);
  }
  const seen = new Set(current.map(fingerprintOf));
  const kept = (previous?.entries ?? []).filter((entry) => !seen.has(entryFingerprint(entry)) && !entryJudged(entry, presentLanes));
  const fresh = current.map((finding) => {
    const entry = findingToEntry(finding);
    const reason = curated.get(entryFingerprint(entry));
    return reason !== undefined ? { ...entry, reason } : entry;
  });
  return [...kept, ...fresh];
}

// ── IO shell ────────────────────────────────────────────────────────────────

export interface AuditReport {
  cssFiles: string[];
  pages: string[];
  findings: ScrollFinding[];
  ratchet: Ratchet | null;
  /** The lanes this run actually scanned (CSS sheets read). */
  lanes: Set<string>;
  /** Present when the run cannot judge at all (unreadable out directory). */
  fatal: string[];
}

/** All `*.css` under `<out>/assets/docs/` (the flattened asset layout
 *  ssr-docs writes; vendor css lives under assets/vendor and is out of
 *  scope), plus every `*.html` page in the tree. Symlinks are not
 *  followed — same rule as the bundle scan. */
export function collectArtifacts(out: string): { cssFiles: string[]; pages: string[]; problem?: string } {
  const assets = join(out, ...CLIENT_ASSETS);
  if (!existsSync(assets)) return { cssFiles: [], pages: [], problem: `no ${join(...CLIENT_ASSETS)}/ under the out directory` };
  const cssFiles = readdirSync(assets).filter((name) => name.endsWith(".css")).sort().map((name) => join(assets, name));
  const pages: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const file = join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (entry.isFile() && entry.name.endsWith(".html")) pages.push(file);
    }
  };
  walk(out);
  pages.sort();
  return { cssFiles, pages };
}

export function auditOutDir(out: string, baseline: BaselineFile): AuditReport & { lanes: Set<string> } {
  const { cssFiles, pages, problem } = collectArtifacts(out);
  if (problem !== undefined) return { cssFiles: [], pages: [], findings: [], ratchet: null, fatal: [`${out}: ${problem}`], lanes: new Set() };
  const findings: ScrollFinding[] = [];
  const inlineSeen = new Map<string, ScrollFinding>();
  const lanes = new Set<string>();
  for (const file of cssFiles) {
    lanes.add(laneOfSheet(file));
    for (const finding of cssScrollFindings(readFileSync(file, "utf8"), rel(file, out))) findings.push(finding);
  }
  if (pages.length > 0) lanes.add("pages");
  for (const file of pages) {
    for (const finding of htmlScrollFindings(readFileSync(file, "utf8"), rel(file, out), ALLOWLIST, inlineSeen)) findings.push(finding);
  }
  return { cssFiles, pages, findings, ratchet: compareFindings(findings, baseline, lanes), fatal: [], lanes };
}

function rel(file: string, root: string): string {
  return relative(root, file).split("\\").join("/");
}

/** The out directory this gate audits when none is passed: the fixture site
 *  check-ssr-bundle just built (strict first, lenient when the strict run
 *  was the negative control). Requires landed pages under `en/` — a tree
 *  without pages would silently audit nothing. */
export function defaultScratchOut(pkgRoot: string = pkgRootOfScrollAudit): { out?: string; problem?: string } {
  for (const parts of SCRATCH_OUTS) {
    const candidate = join(pkgRoot, ...parts);
    const en = join(candidate, "en");
    if (existsSync(en) && readdirSync(en).some((name) => name.endsWith(".html"))) return { out: candidate };
  }
  return { problem: "no check-ssr-bundle fixture output to audit — run `build:docs:all` first, or pass --out <dir>" };
}

export const BASELINE_COMMENT = [
  "Ratchet baseline of the scroll-overflow audit (scripts/audit-scroll-areas.ts).",
  "Every entry is a scroll container (overflow: auto|scroll|overlay) the shipped",
  "CSS or landed HTML creates WITHOUT a hikari-managed scrollbar in the same",
  "rule and WITHOUT an allowlist reason — a bare surface accepted for now, each",
  "with its own `reason` (reach, why accepted, the wave that will fix it).",
  "Reasons name files and rules (line numbers are optional hints: lines",
  "drift, names are findable).",
  "",
  "Semantics:",
  "  - a finding OUTSIDE this file reds `build:docs:all` (new native-bar risk);",
  "  - an entry still present warns on every build, quoting its reason (the",
  "    compile-time nag);",
  "  - an entry whose finding disappeared from a lane this run SCANNED is",
  "    reported with `ratchet:` — review it, then run",
  "    `node scripts/audit-scroll-areas.ts --tighten --accept-closed` to",
  "    rewrite this file; --tighten refuses when findings would be ADDED,",
  "    and refuses to retire disappeared entries until --accept-closed",
  "    names that decision (retirement is never silent); unjudged entries",
  "    (a lane this run did NOT scan) never emit the `ratchet:` line —",
  "    they need a real --out run of that lane to be judged at all;",
  "  - entries this run could not judge (their lane was not scanned: the",
  "    engine sheet is absent from a fixture-only out directory, or a",
  "    stylesheet-only run scanned no pages) are neither closed nor tightened",
  "    away — they are carried verbatim until a run scans that lane;",
  "  - fingerprints carry a lane (client/engine) + selector/element +",
  "    declaration — never a content-hashed filename or a page path (both",
  "    churn; see fingerprintOf in the script);",
  "  - curated `reason` fields survive --tighten (carried over by fingerprint);",
  "  - CSS nesting inside a rule is not parsed: the outer rule lands as an",
  "    `unparsed-nesting` accounting entry covering the whole nested subtree,",
  "    and nested selectors are never judged as their own rules (so no",
  "    prelude, garbage or real, can be absorbed by the allowlist);",
  "  - the artifact walk skips symlinks (same rule as the bundle scan): a",
  "    linked-out stylesheet or page is not this build's to judge.",
  "",
  "Exemption policy (R1/R3): no blanket .hk-/.hi- prefixes — the install tree",
  "ships no scrollbar contract to trust, so this audit observes the landed CSS.",
  "Allowlist entries cover exactly these named groups: the lagrange runtime",
  "upgrade shell family entries (the table/code shells whose boot pass re-writes",
  "the host in place), the shell-host exact-selector entries (the compiled",
  "diagram-preview / live-stage host rules — documented host selectors with no",
  "overflow rule today — and the search-snippet shell's inner table scroller;",
  "one exact selector each, compared after combinator-whitespace normalization,",
  "never descendants), the pre-boot scroller exact-selector entries of the two",
  "SSR shells (whose base rules must name the viewport class because the shell",
  "class does not exist before the script runs), xterm's own viewport (a",
  "third-party sheet whose terminal drives its own scrollbar), and the search",
  "panel (the modal body is the one scroll container and already carries the",
  "overlay bar); a ::-webkit-scrollbar hide rule exempts only its own",
  "single-compound selector (overflow does not inherit — a descendant renders",
  "its own bar and needs its own hide). Every other bare surface (hikari's own",
  "sheets included) is accounted here and converges via --tighten.",
  "",
  "Coverage boundary of the seeded baseline: taken from this package's own",
  "build (the check-ssr-bundle fixture site: full client CSS + shell HTML).",
  "The `css | engine` entries name the engine-written sheet (generated in",
  "theme.rs, written out by site.rs beside the other webui assets) and can",
  "only be JUDGED by a real engine `--out` run; a fixture run carries them",
  "unjudged.",
].join("\n");

export interface AuditOptions {
  out?: string;
  tighten?: boolean;
  /** Confirm dropping closed baseline entries on --tighten. Without it a
   *  tighten that would retire judged-but-vanished entries refuses (exit 1)
   *  and prints them — the retirement of real accounting is never silent. */
  acceptClosed?: boolean;
  selftest?: boolean;
  /** Baseline path override — the seam the tests use to exercise missing /
   *  refused-widen ratchet behavior without touching the real file. */
  baselinePath?: string;
  log?: (line: string) => void;
  warn?: (line: string) => void;
}

export function runScrollAudit(opts: AuditOptions = {}): number {
  const log = opts.log ?? ((line: string) => console.log(line));
  const warn = opts.warn ?? ((line: string) => console.warn(line));
  if (opts.selftest) return selftest(log, warn);
  const baselinePath = opts.baselinePath ?? BASELINE;

  const picked = opts.out !== undefined ? { out: opts.out } : defaultScratchOut();
  if (picked.out === undefined) {
    log(`audit-scroll-areas: ${picked.problem}`);
    return 2;
  }
  if (!existsSync(picked.out)) {
    log(`audit-scroll-areas: out directory does not exist: ${picked.out}`);
    return 2;
  }
  const { baseline, problem } = readBaseline(baselinePath);
  if (baseline === undefined && opts.tighten !== true) {
    log(`audit-scroll-areas: ${problem}`);
    return 1;
  }

  const report = auditOutDir(picked.out, baseline ?? { entries: [] });
  if (report.fatal.length > 0) {
    for (const line of report.fatal) log(`audit-scroll-areas: ${line}`);
    return 2;
  }

  log(`audit-scroll-areas: ${report.cssFiles.length} stylesheet(s), ${report.pages.length} page(s) under ${rel(picked.out, pkgRootOfScrollAudit) || "."}`);
  const unjudged = report.ratchet?.unjudged ?? [];
  if (unjudged.length > 0) {
    log(`  · ${unjudged.length} baseline entr(y/ies) in lanes this run did not scan (scanned: ${[...report.lanes].join(", ") || "none"}) — carried, not judged`);
  }
  for (const entry of report.ratchet?.closed ?? []) {
    log(`  ratchet: ${entryFingerprint(entry)} no longer occurs — review it, then run --tighten --accept-closed to drop it from the baseline`);
  }
  const heldReasons = new Map<string, string>();
  for (const entry of (baseline ?? { entries: [] }).entries) {
    if (typeof entry.reason === "string" && entry.reason.length > 0) heldReasons.set(entryFingerprint(entry), entry.reason);
  }
  for (const finding of report.ratchet?.persistent ?? []) {
    const why = heldReasons.get(fingerprintOf(finding));
    warn(`  ⚠ ${fingerprintOf(finding)}  (${finding.file}:${finding.line}) — known bare scroll surface (baseline); may render a browser-native scrollbar${why !== undefined ? ` — ${why}` : ""}`);
  }
  // Seeding is the one case where "everything is new" may pass: with no
  // baseline there is nothing to shrink yet, so --tighten writes the first
  // one from the current findings. Afterwards tightening stays shrink-only
  // (the added block below refuses before the write is reached).
  if ((report.ratchet?.added.length ?? 0) > 0 && !(opts.tighten && baseline === undefined)) {
    for (const finding of report.ratchet?.added ?? []) {
      log(`  ✗ NEW ${fingerprintOf(finding)}  (${finding.file}:${finding.line})`);
      log(`      ${finding.reason}`);
    }
    log(
      `audit-scroll-areas: ${report.ratchet?.added.length} new scroll-area finding(s) — give it the family shell or hikari's scrollbar (scrollbar-width:none / ::-webkit-scrollbar{display:none}), or allowlist it in the script with a reason if it is a deliberate no-JS surface`,
    );
    return 1;
  }
  if (opts.tighten) {
    const closed = report.ratchet?.closed ?? [];
    // Retirement of real accounting is never silent: a tighten that would
    // drop judged-but-vanished entries refuses until --accept-closed names
    // the decision (the baseline's own $comment promises this review step).
    if (closed.length > 0 && opts.acceptClosed !== true) {
      for (const entry of closed) {
        log(`  retired: ${entryFingerprint(entry)} — run again with --accept-closed to drop it`);
      }
      log(`audit-scroll-areas: ${closed.length} baseline entr(y/ies) no longer occur; rerun with --accept-closed to confirm the drop`);
      return 1;
    }
    const entries = tightenedEntries(report.findings, baseline ?? undefined, report.lanes);
    writeFileSync(baselinePath, baselineJson({ $comment: BASELINE_COMMENT, entries }), "utf8");
    log(`audit-scroll-areas: baseline ${baseline === undefined ? "seeded" : "rewritten"} — ${report.findings.length} finding(s), ${closed.length} closed entr(y/ies) dropped, ${entries.length - report.findings.length} unscanned-lane entr(y/ies) carried`);
    return 0;
  }
  log(`audit-scroll-areas: OK (${report.ratchet?.persistent.length ?? 0} baseline surface(s) nagged, nothing new)`);
  return 0;
}

// ── selftest ────────────────────────────────────────────────────────────────

/** Offline self-check of the pure core: synthetic CSS/HTML through the same
 *  functions the audit and the vitest gate use, including the two mutation
 *  anchors (comment stripping, ratchet additions). Exit 0 = all hold. */
export function selftest(log: (line: string) => void, warn: (line: string) => void = log): number {
  void warn;
  const failures: string[] = [];
  const ok = (label: string, holds: boolean): void => {
    if (!holds) failures.push(label);
  };

  // 1. comment stripping: a commented-out overflow is NOT a finding; the
  //    real rule after the comments IS; `https://` in a value survives.
  const commented = [
    "/* overflow: auto */",
    ".a { position: relative; }",
    "/* .dead { overflow: auto; } */",
    ".live { // overflow: scroll",
    "  overflow: auto;",
    "}",
    ".u { background: url(https://example.com/a.png); overflow-y: scroll; }",
  ].join("\n");
  const f1 = cssScrollFindings(commented, "x.css");
  ok("selftest: commented-out overflow not reported", !f1.some((f) => f.target === ".dead"));
  ok("selftest: live rule after comments reported", f1.some((f) => f.target === ".live" && f.declaration === "overflow: auto"));
  ok("selftest: url(https://) value not eaten by // strip", f1.some((f) => f.target === ".u" && f.declaration === "overflow-y: scroll"));
  ok("selftest: line numbers survive stripping", f1.find((f) => f.target === ".live")?.line === 5);

  // 2. managed fingerprints exempt within the same body / same file.
  const managed = [
    ".kept { overflow: auto; scrollbar-width: none; }",
    ".kept::after { content: ''; }",
    ".w { overflow-x: auto; }",
    ".w::-webkit-scrollbar { display: none; }",
    ".w::-webkit-scrollbar-thumb { display: block; }",
  ].join("\n");
  const f2 = cssScrollFindings(managed, "x.css");
  ok("selftest: scrollbar-width:none body exempt", !f2.some((f) => f.target === ".kept"));
  ok("selftest: webkit display:none selector exempt", !f2.some((f) => f.target === ".w"));
  const thumbOnly = ".t { overflow: auto; }\n.t::-webkit-scrollbar-thumb { display: none; }";
  ok("selftest: webkit-thumb-only NOT exempt", cssScrollFindings(thumbOnly, "x.css").length === 1);

  // 3. allowlist hits (family, prefix) and near-misses that must NOT hit.
  const allow = cssScrollFindings(
    [
      ".lagrange-docs-table-scroll { overflow-x: auto; }",
      ".lagrange-docs-table-scroll .lagrange-docs-table-viewport { overflow: auto; }",
      ".hk-something { overflow: scroll; }",
      ".hi-own { overflow: auto; scrollbar-width: none; }",
      ".lagrange-docs-search-panel .lagrange-docs-search-list { overflow-y: auto; }",
      ".lagrange-docs-table-scroll-impersonator { overflow: auto; }",
      ".bare { overflow: auto; }",
    ].join("\n"),
    "x.css",
  );
  ok(
    "selftest: table-scroll family exempt",
    !allow.some((f) => f.target === ".lagrange-docs-table-scroll" || f.target === ".lagrange-docs-table-scroll .lagrange-docs-table-viewport"),
  );
  ok("selftest: no blanket .hk- prefix — bare hikari class IS reported", allow.some((f) => f.target === ".hk-something"));
  ok("selftest: search-panel-nested exempt", !allow.some((f) => f.target.startsWith(".lagrange-docs-search-panel")));
  ok("selftest: lookalike suffix still reported", allow.some((f) => f.target === ".lagrange-docs-table-scroll-impersonator"));
  ok("selftest: bare selector reported", allow.some((f) => f.target === ".bare"));

  // 3b. The scroll-shell wave's three shell hosts (diagram preview / live
  //     stage / search snippet) and the two exact pre-boot scroller
  //     selectors: the boot shells wrap those elements, so a rule whose
  //     selector IS the shell host / pre-boot viewport itself is the
  //     documented shape. Deleting any entry reds the first check; a lookalike
  //     suffix must stay reported, and every entry is an EXACT selector —
  //     descendant rules naming the shell/pre-boot classes, with or without
  //     the body prefix (`.lg-diagram-preview p`,
  //     `.lagrange-docs-body .lagrange-docs-diagram-scroll .katex`), stay
  //     reported, never silently exempted (no family-width widening; relaxing
  //     `===` to `startsWith` reds the body-prefixed negatives). The selector
  //     comparison normalizes combinator whitespace: the expanded SCSS form
  //     `.a > table` and the minified shipped form `.a>table` are the same
  //     selector (both fixtures below are exempt; without normalization the
  //     unspaced one reports).
  const shells = cssScrollFindings(
    [
      ".lagrange-docs-body .lagrange-docs-diagram-scroll { overflow: auto; }",
      ".lagrange-docs-body .lagrange-docs-live-scroll { overflow: auto; }",
      ".lagrange-docs-snippet-scroll > table { overflow-x: auto; }",
      ".lagrange-docs-snippet-scroll>table { overflow-x: auto; }",
      ".lagrange-docs-body .lg-diagram-preview { overflow: auto; }",
      ".lagrange-docs-body .lg-live-stage { overflow: auto; }",
      ".lagrange-docs-snippet-scroll-impersonator { overflow-x: auto; }",
      ".lg-live-stage-impersonator { overflow: auto; }",
      ".lg-diagram-preview-impersonator { overflow: auto; }",
      ".lagrange-docs-body .lagrange-docs-diagram-scroll .katex { overflow: auto; }",
      ".lagrange-docs-diagram-scroll .katex { overflow: auto; }",
      ".lagrange-docs-body .lagrange-docs-live-scroll .lg-live-demo { overflow: auto; }",
      ".lagrange-docs-snippet-scroll table p { overflow: auto; }",
      ".lg-diagram-preview p { overflow: auto; }",
      ".lg-live-stage pre { overflow: auto; }",
      ".lagrange-docs-body .lg-diagram-preview p { overflow: auto; }",
      ".lagrange-docs-body .lg-live-stage pre { overflow: auto; }",
    ].join("\n"),
    "shells.css",
  );
  const exemptTargets = [
    ".lagrange-docs-body .lagrange-docs-diagram-scroll",
    ".lagrange-docs-body .lagrange-docs-live-scroll",
    ".lagrange-docs-snippet-scroll>table",
    ".lagrange-docs-body .lg-diagram-preview",
    ".lagrange-docs-body .lg-live-stage",
  ];
  ok(
    "selftest: scroll-shell hosts exempt (the exact host selectors AND the exact pre-boot selectors)",
    !shells.some((f) => exemptTargets.includes(f.target)),
  );
  const reportedShellTargets = [
    ".lagrange-docs-snippet-scroll-impersonator",
    ".lg-live-stage-impersonator",
    ".lg-diagram-preview-impersonator",
    ".lagrange-docs-body .lagrange-docs-diagram-scroll .katex",
    ".lagrange-docs-diagram-scroll .katex",
    ".lagrange-docs-body .lagrange-docs-live-scroll .lg-live-demo",
    ".lagrange-docs-snippet-scroll table p",
    ".lg-diagram-preview p",
    ".lg-live-stage pre",
    ".lagrange-docs-body .lg-diagram-preview p",
    ".lagrange-docs-body .lg-live-stage pre",
  ];
  ok(
    "selftest: scroll-shell lookalikes AND shell-host/pre-boot descendants still reported (exactly the eleven)",
    shells.length === reportedShellTargets.length &&
      reportedShellTargets.every((target) => shells.some((f) => f.target === target)),
  );

  // 4. at-rule nesting and two-value overflow.
  const nested = "@media (max-width: 600px) { .m { overflow: hidden auto; } }\n.m2 { overflow: auto hidden; }\n.m3 { overflow: hidden clip; }";
  const f4 = cssScrollFindings(nested, "x.css");
  ok("selftest: rule inside @media reported", f4.some((f) => f.target === ".m" && f.declaration === "overflow: hidden auto"));
  ok("selftest: second axis scrolls too", f4.some((f) => f.target === ".m2"));
  ok("selftest: hidden/clip is no finding", !f4.some((f) => f.target === ".m3"));

  // 4b. MUT4 anchor — per-axis detection probe. Synthetic input carrying
  //     every detection shape, each asserted to hit EXACTLY one finding:
  //     if a mutation drops any axis spelling (overflow / overflow-x /
  //     overflow-y), the scroll keyword, or the inline lane, this anchor
  //     goes red on a bare `--selftest` run — no fixture, no build.
  const probe = ".p-all { overflow: auto; }\n.p-x { overflow-x: scroll; }\n.p-y { overflow-y: auto; }";
  const f4b = cssScrollFindings(probe, "probe.css");
  ok("selftest: probe overflow: auto hit", f4b.some((f) => f.target === ".p-all" && f.declaration === "overflow: auto"));
  ok("selftest: probe overflow-x hit", f4b.some((f) => f.target === ".p-x" && f.declaration === "overflow-x: scroll"));
  ok("selftest: probe overflow-y hit", f4b.some((f) => f.target === ".p-y" && f.declaration === "overflow-y: auto"));
  ok("selftest: probe hits exactly one finding per shape", f4b.length === 3);
  const inlineProbe = htmlScrollFindings('<div class="probe-inline" style="overflow:scroll">x</div>', "probe.html");
  ok(
    "selftest: probe bare inline style hit",
    inlineProbe.length === 1 && inlineProbe[0]!.target === "div.probe-inline" && inlineProbe[0]!.declaration === "overflow: scroll",
  );

  // 4c. MUT5 anchor — the semantic half the probe above does not see:
  //     scrollingAxes maps a declaration to its axes. A mutation there
  //     (e.g. every prop mapping to both axes, or -x/-y swapped) passed
  //     the probe silently (R1 253b-r1); this truth table pins it.
  ok("selftest: axes overflow:auto hits both", scrollingAxes("overflow", "auto").x && scrollingAxes("overflow", "auto").y);
  ok("selftest: axes overflow-x:auto is x-only", scrollingAxes("overflow-x", "auto").x && !scrollingAxes("overflow-x", "auto").y);
  ok("selftest: axes overflow-y:scroll is y-only", scrollingAxes("overflow-y", "scroll").y && !scrollingAxes("overflow-y", "scroll").x);
  ok("selftest: axes two-value maps x then y", (() => {
    const a = scrollingAxes("overflow", "hidden auto");
    return !a.x && a.y;
  })());
  ok("selftest: axes non-scrolling value is no axis", (() => {
    const a = scrollingAxes("overflow", "hidden");
    return !a.x && !a.y;
  })());
  ok("selftest: overlay value counts as scrolling", scrollingAxes("overflow", "overlay").x && scrollingAxes("overflow", "overlay").y);
  ok("selftest: overlay declaration is a finding", cssScrollFindings(".o { overflow: overlay; }", "x.css").length === 1);

  // 4d. CSS nesting is fail-visible, never silently skipped: the outer
  //     rule lands as unparsed-nesting and neither its own nor the
  //     nested declarations are judged (a scrollbar-width that only sits
  //     in the nested block cannot launder an outer overflow).
  const nestedRule = ".outer { overflow: auto; .inner { overflow: hidden; } }";
  const f4d = cssScrollFindings(nestedRule, "x.css");
  ok("selftest: nested rule reported as unparsed-nesting", f4d.length === 1 && f4d[0]!.kind === "unparsed-nesting" && f4d[0]!.target === ".outer");
  const laundered = ".clean { overflow: auto; .ghost { scrollbar-width: none; } }";
  const f4d2 = cssScrollFindings(laundered, "x.css");
  ok("selftest: nested scrollbar-width cannot exempt the outer rule", f4d2.length === 1 && f4d2[0]!.kind === "unparsed-nesting");

  // 4b. The THIRD-PARTY allowlist entry (`.xterm`): xterm drives its own
  // viewport, so its sheet must stay exempt — and the class-token boundary
  // must keep `.xterm-something` / `.my-xterm` REPORTED, or the family match
  // would widen into "any selector containing the letters". MUT:allow-xterm —
  // deleting the entry turns the first assertion red in BOTH the selftest and
  // the vitest twin, which is the whole point: the exemption was correct but
  // unpinned until this pair existed.
  const xtermOwn = cssScrollFindings(".xterm .xterm-viewport { overflow-y: scroll; }", "xterm.css");
  ok("selftest: xterm's own viewport stays exempt (third-party sheet)", xtermOwn.length === 0);
  const xtermLookalikes = cssScrollFindings(
    ".xterm-something { overflow: auto; } .my-xterm { overflow-y: scroll; }",
    "lookalike.css",
  );
  ok(
    "selftest: the xterm exemption is a class token, not a substring",
    xtermLookalikes.length === 2 && xtermLookalikes.every((f) => f.target !== ".xterm"),
  );

  // 5. inline HTML findings + class allowlist + cross-page dedupe.
  const html = [
    '<div class="pane" style="overflow-y:auto">x</div>',
    '<div class="hk-scroll" style="overflow:auto">x</div>',
    "<pre style='overflow:scroll'>x</pre>",
    '<div class="lagrange-docs-table-scroll" style="overflow-x:auto">x</div>',
  ].join("\n");
  const f5 = htmlScrollFindings(html, "en/a.html");
  ok("selftest: inline bare class reported once", f5.filter((f) => f.target === "div.pane").length === 1);
  ok("selftest: no blanket .hk- prefix — inline hikari class IS reported", f5.some((f) => f.target === "div.hk-scroll"));
  ok("selftest: shell class exempt", !f5.some((f) => f.target === "div.lagrange-docs-table-scroll"));
  ok("selftest: classless pre reported", f5.some((f) => f.target === "pre" && f.declaration === "overflow: scroll"));
  const seenA = new Map(f5.map((f) => [fingerprintOf(f), f]));
  const again = htmlScrollFindings(html, "en/b.html", ALLOWLIST, seenA);
  ok("selftest: same element on another page yields no NEW finding", again.length === 0);
  const otherPage = htmlScrollFindings('<div class="other-page-only" style="overflow-x:scroll">x</div>', "en/b.html", ALLOWLIST, seenA);
  ok("selftest: a different element on another page yields exactly that one", otherPage.length === 1 && otherPage[0]!.target === "div.other-page-only");

  // 6. fingerprints are formatting- and case-stable (minified == pretty).
  const pretty = cssScrollFindings(".diag-preview {\n  overflow: auto;\n}", "a.css")[0]!;
  const minified = cssScrollFindings(".diag-preview{overflow:AUTO}", "b.css")[0]!;
  ok("selftest: minified and pretty share the fingerprint", fingerprintOf(pretty) === fingerprintOf(minified));
  const spaced = cssScrollFindings(".diag-preview {\r\n  overflow :  auto ;\r\n}", "c.css")[0]!;
  ok("selftest: whitespace around the declaration changes nothing", fingerprintOf(spaced) === fingerprintOf(pretty));

  // 7. ratchet: added detected, persistent ignored, closed reported; the
  //    vitest mutants target the same two anchors via scrollAudit.test.ts.
  const base: BaselineFile = { entries: [findingToEntry(pretty)] };
  const r7 = compareFindings([pretty], base);
  ok("selftest: baseline finding is persistent", r7.persistent.length === 1 && r7.added.length === 0 && r7.closed.length === 0);
  // A rule from the engine's sheet is a different lane: ADDED.
  const engine = cssScrollFindings(".diag-preview{overflow:auto}", "hikari-components.css")[0]!;
  const r7b = compareFindings([pretty, engine], base);
  ok("selftest: the engine lane's rule is ADDED", r7b.added.length === 1 && r7b.added[0]!.file === "hikari-components.css");
  const r7c = compareFindings([], base);
  ok("selftest: disappearance reported as closed", r7c.closed.length === 1 && r7c.added.length === 0);

  if (failures.length > 0) {
    for (const failure of failures) log(`selftest FAIL: ${failure}`);
    return 1;
  }
  log("audit-scroll-areas selftest: OK (comment strip, managed fingerprints, allowlist, at-rules, inline, fingerprints, ratchet)");
  return 0;
}

// Self-execute only as a script: the test file imports the helpers.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const argv = process.argv.slice(2).filter((a, i, all) => !(i > 0 && all[i - 1] === "--out"));
  const unknown = argv.filter((a) => a !== "--selftest" && a !== "--tighten" && a !== "--accept-closed" && a !== "--out");
  if (unknown.length > 0) {
    console.error(`usage: node scripts/audit-scroll-areas.ts [--out <dir>] [--tighten] [--selftest] (unknown: ${unknown.join(", ")})`);
    process.exit(2);
  }
  const outAt = process.argv.indexOf("--out");
  process.exitCode = runScrollAudit({
    out: outAt >= 0 ? process.argv[outAt + 1] : undefined,
    tighten: process.argv.includes("--tighten"),
    acceptClosed: process.argv.includes("--accept-closed"),
    selftest: process.argv.includes("--selftest"),
  });
}

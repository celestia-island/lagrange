// Fence extraction for the TSX demo registry (`scripts/build-demos.ts`).
//
// WHY THIS FILE EXISTS: a demo's identity is the hash of its fence BODY
// (SPEC §2.1: `tsxKey = sha256("tsx\x1f" + fence body.trim_end())`), and the
// ENGINE (Rust) computes that hash for the manifest while THIS scan computes
// it for the client registry. The two only agree when both read the same
// bytes out of the same markdown — so this is a line-for-line port of the
// engine's BLOCK scanner (`src/markdown/parser.rs`): which lines open a
// fence, what the body lines are inside a list item or a block quote, where
// an unterminated fence ends. A "close enough" regex scanner would hash a
// differently-dedented body for a fence nested in a list and the SSR step
// would then fail on a key the registry never had.
//
// KEEP IN SYNC with `src/markdown/parser.rs` (the block half only — inline
// parsing is irrelevant here). The Rust names sit beside each function so a
// change there is easy to mirror. Only what decides fence extents is ported;
// inline content, headings' text and tables' cells are not inspected.
//
// Line semantics mirrored (all per the Rust source):
//   - `input.split('\n')`, a trailing `\r` stripped per line (CRLF → LF);
//   - a fence opens on a line whose TRIMMED form starts with 3+ backticks or
//     tildes (any indentation — this parser is looser than CommonMark here);
//   - body lines are taken VERBATIM (no indent stripping at block level);
//   - inside a list item every line is first dedented by the item's content
//     column (`strip_indent`), inside a block quote the `>` prefix is peeled;
//   - an unterminated fence runs to the end of its container;
//   - frontmatter never reaches the block scan.
//
// Trim helpers use the Unicode White_Space property: Rust's
// `char::is_whitespace` is that property, while JavaScript's `String.trim`
// additionally strips U+FEFF and spares U+0085 — a fence ending in either
// would hash differently if the built-in were used.

/** One fenced code block, as the engine's block scanner sees it. */
export interface Fence {
  /** Info string of the opening fence, trimmed ("" for a bare fence). */
  info: string;
  /**
   * The body: every content line verbatim, each followed by "\n". NOT
   * trimmed — the live fences hash `trimEnd(code)`, plain fences keep the
   * raw form so a parity check can compare against the engine's `code`.
   */
  code: string;
  /** 1-based file line of the opening fence. */
  line: number;
}

/** A source line plus the 1-based file line it came from. Item re-scans
 *  join and re-split an item's lines; the parallel number is what keeps the
 *  diagnostic locations true. */
type SourceLine = [text: string, fileLine: number];

/** `MAX_LIST_DEPTH` — bounds the item re-scan recursion (pathological input). */
const MAX_LIST_DEPTH = 8;
/** `MAX_CONTAINER_DEPTH` — bounds the quote/div container recursion. */
const MAX_CONTAINER_DEPTH = 16;

const WHITE_SPACE_ONLY = /^\p{White_Space}+$/u;
const LEADING_WHITE_SPACE = /^\p{White_Space}+/u;
const TRAILING_WHITE_SPACE = /\p{White_Space}+$/u;

function trimStartRust(s: string): string {
  return LEADING_WHITE_SPACE.test(s) ? s.replace(LEADING_WHITE_SPACE, "") : s;
}

function trimEndRust(s: string): string {
  return TRAILING_WHITE_SPACE.test(s) ? s.replace(TRAILING_WHITE_SPACE, "") : s;
}

function trimRust(s: string): string {
  return trimStartRust(trimEndRust(s));
}

function isBlank(s: string): boolean {
  return s === "" || WHITE_SPACE_ONLY.test(s);
}

function isAsciiDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

function isAsciiAlphanumeric(code: number): boolean {
  return (
    isAsciiDigit(code) ||
    (code >= 65 && code <= 90) /* A-Z */ ||
    (code >= 97 && code <= 122) /* a-z */
  );
}

/** `leading_fence` — the fence char and its run length, when `s` (already
 *  trimmed) opens with at least three of the same fence character. */
function leadingFence(s: string): [char: string, count: number] | null {
  const c = s.charAt(0);
  if (c !== "`" && c !== "~") return null;
  let n = 0;
  while (s.charAt(n) === c) n += 1;
  return n >= 3 ? [c, n] : null;
}

/** `parse_fenced_code` — the fence starting at `lines[i]`, if any. Body
 *  lines are verbatim; the first line whose trimmed form is a closing fence
 *  of the same character and at least the same length ends it. */
function parseFencedCode(lines: SourceLine[], i: number): { fence: Fence; next: number } | null {
  const [text, fileLine] = lines[i]!;
  const trimmed = trimStartRust(text);
  const open = leadingFence(trimmed);
  if (!open) return null;
  const [fenceChar, n] = open;
  const info = trimRust(trimmed.slice(n));
  let code = "";
  let j = i + 1;
  while (j < lines.length) {
    const [line] = lines[j]!;
    const close = leadingFence(trimStartRust(line));
    if (close && close[0] === fenceChar && close[1] >= n) {
      return { fence: { info, code, line: fileLine }, next: j + 1 };
    }
    code += `${line}\n`;
    j += 1;
  }
  // Unterminated fence — everything to the end of the container.
  return { fence: { info, code, line: fileLine }, next: j };
}

/** `atx_level` — 1–6 `#` followed by a space, a tab, or the line end. */
function atxLevel(t: string): number | null {
  let hashes = 0;
  while (t.charAt(hashes) === "#") hashes += 1;
  if (hashes === 0 || hashes > 6) return null;
  const next = t.charAt(hashes);
  return next === "" || next === " " || next === "\t" ? hashes : null;
}

/** `is_thematic_break` — `---`, `***`, `___` (three or more, spaces allowed). */
function isThematicBreak(line: string): boolean {
  const t = trimRust(line);
  if (t === "") return false;
  const first = t.charAt(0);
  if (first !== "-" && first !== "*" && first !== "_") return false;
  let marks = 0;
  for (const ch of t) {
    if (ch === first) marks += 1;
    else if (ch !== " " && ch !== "\t") return false;
  }
  return marks >= 3;
}

/** `is_html_block_start` — `<tag`, `</tag`, `<!--`, `<!`, `<?`. */
function isHtmlBlockStart(s: string): boolean {
  if (!s.startsWith("<")) return false;
  if (s.startsWith("<!--") || s.startsWith("<!") || s.startsWith("<?")) return true;
  let k = 1;
  if (s.charAt(k) === "/") k += 1;
  return isAsciiAlphanumeric(s.charCodeAt(k));
}

/** `html_line_is_self_contained` — a self-closing tag, or `<x …>…</x>` on
 *  one line. */
function htmlLineIsSelfContained(s: string): boolean {
  if (s.endsWith("/>")) return true;
  if (!s.startsWith("<")) return false;
  const afterOpen = s.slice(1);
  let nameLength = 0;
  while (nameLength < afterOpen.length && isAsciiAlphanumeric(afterOpen.charCodeAt(nameLength))) {
    nameLength += 1;
  }
  if (nameLength === 0) return false;
  const openEnd = afterOpen.indexOf(">");
  if (openEnd < 0) return false;
  return s.slice(openEnd + 1).includes(`</${afterOpen.slice(0, nameLength)}>`);
}

/** `parse_html_block` — one self-contained line, or a run of `<`-prefixed
 *  lines up to a blank line. */
function parseHtmlBlock(lines: SourceLine[], i: number): number | null {
  const trimmed = trimStartRust(lines[i]![0]);
  if (!isHtmlBlockStart(trimmed)) return null;
  if (htmlLineIsSelfContained(trimmed)) return i + 1;
  let j = i + 1;
  while (j < lines.length) {
    const lt = trimStartRust(lines[j]![0]);
    if (lt === "" || !lt.startsWith("<")) break;
    j += 1;
  }
  return j;
}

/** `parse_center_container` — a `<div …>` … `</div>` run whose inner lines
 *  are scanned as blocks. Returns the index of the closing line (the inner
 *  lines are `lines[i + 1 .. end]`). */
function parseCenterContainer(
  lines: SourceLine[],
  i: number,
  containerDepth: number,
): { end: number } | null {
  const trimmed = trimStartRust(lines[i]![0]);
  if (!trimmed.startsWith("<div")) return null;
  // Over the container cap the line falls through to the HTML block.
  if (containerDepth >= MAX_CONTAINER_DEPTH) return null;
  if (!trimmed.includes(">")) return null;
  let depth = 1;
  let j = i + 1;
  while (j < lines.length) {
    const lt = trimRust(lines[j]![0]);
    if (lt.startsWith("<div")) depth += 1;
    else if (lt === "</div>") {
      depth -= 1;
      if (depth === 0) break;
    }
    j += 1;
  }
  return j < lines.length ? { end: j } : null;
}

/** `parse_blockquote` — peel one `>` marker per line (lazy continuation
 *  lines ride along) and hand the inner lines to the block scan. Over the
 *  container cap the quote degrades to a paragraph: no inner scan. */
function parseBlockquote(
  lines: SourceLine[],
  i: number,
  containerDepth: number,
): { inner: SourceLine[]; next: number; degraded: boolean } | null {
  if (!trimStartRust(lines[i]![0]).startsWith(">")) return null;
  const degraded = containerDepth >= MAX_CONTAINER_DEPTH;
  const inner: SourceLine[] = [];
  let j = i;
  while (j < lines.length) {
    const [line, fileLine] = lines[j]!;
    const t = trimStartRust(line);
    if (t.startsWith(">")) {
      let rest = t.slice(1);
      if (degraded) {
        // Adjacent markers strip at once so the text run cannot re-enter.
        while (rest.startsWith(">")) rest = rest.slice(1).startsWith(" ") ? rest.slice(2) : rest.slice(1);
      } else {
        rest = rest.startsWith(" ") ? rest.slice(1) : rest;
      }
      inner.push([rest, fileLine]);
      j += 1;
    } else if (!isBlank(line)) {
      inner.push([line, fileLine]);
      j += 1;
    } else {
      break;
    }
  }
  return { inner, next: j, degraded };
}

/** `is_table_separator` — `|`, `-`, `:`, spaces only, with at least one `-`. */
function isTableSeparator(s: string): boolean {
  return s !== "" && s.includes("-") && /^[|:\- \t]*$/.test(s);
}

/** `parse_table` — a `|` header over a separator row; rows run until a
 *  blank line or a line without a pipe. */
function parseTable(lines: SourceLine[], i: number): number | null {
  if (i + 1 >= lines.length) return null;
  const headerLine = trimRust(lines[i]![0]);
  const separatorLine = trimRust(lines[i + 1]![0]);
  if (!headerLine.includes("|") || !isTableSeparator(separatorLine)) return null;
  let j = i + 2;
  while (j < lines.length) {
    const l = trimRust(lines[j]![0]);
    if (l === "" || !l.includes("|")) break;
    j += 1;
  }
  return j;
}

/** `leading_indent` — leading whitespace in columns (a tab is four). */
function leadingIndent(line: string): number {
  let width = 0;
  for (const ch of line) {
    if (ch === " ") width += 1;
    else if (ch === "\t") width += 4;
    else break;
  }
  return width;
}

/** `strip_indent` — remove up to `width` columns of leading whitespace; a
 *  tab wider than what is left of the budget stays put. */
function stripIndent(line: string, width: number): string {
  let removed = 0;
  let cut = 0;
  while (cut < line.length) {
    if (removed >= width) break;
    const ch = line.charAt(cut);
    if (ch === " ") removed += 1;
    else if (ch === "\t" && removed + 4 <= width) removed += 4;
    else break;
    cut += 1;
  }
  return line.slice(cut);
}

/** `ListMarker` — the marker shape of a line that opens a list item. */
interface ListMarker {
  ordered: boolean;
  indent: number;
  /** Column where the item's own content starts: the dedent width for every
   *  continuation line of the item. */
  contentIndent: number;
  /** Item text after the marker. */
  text: string;
}

/** `list_item_marker` — `- `/`* `/`+ `, or 1–9 digits + `. `. The marker
 *  must be followed by a SPACE (a tab does not open an item here). */
function listItemMarker(line: string): ListMarker | null {
  const indent = leadingIndent(line);
  const t = trimStartRust(line);
  const first = t.charCodeAt(0);
  if (first === 45 /* - */ || first === 42 /* * */ || first === 43 /* + */) {
    if (t.charCodeAt(1) !== 32) return null;
    return { ordered: false, indent, contentIndent: indent + 2, text: t.slice(2) };
  }
  let digitsEnd = 0;
  while (digitsEnd < t.length && isAsciiDigit(t.charCodeAt(digitsEnd))) digitsEnd += 1;
  if (
    digitsEnd >= 1 &&
    digitsEnd <= 9 &&
    t.charCodeAt(digitsEnd) === 46 /* . */ &&
    t.charCodeAt(digitsEnd + 1) === 32
  ) {
    return {
      ordered: true,
      indent,
      contentIndent: indent + digitsEnd + 2,
      text: t.slice(digitsEnd + 2),
    };
  }
  return null;
}

/** `starts_block` — the openers that end a paragraph or a lazy line. */
function startsBlock(line: string): boolean {
  const t = trimStartRust(line);
  return (
    atxLevel(t) !== null ||
    t.startsWith(">") ||
    t.startsWith("```") ||
    t.startsWith("~~~")
  );
}

/** `list_continues` — does `line` belong to the list at `base` after a
 *  blank line? */
function listContinues(line: string, base: number, ordered: boolean): boolean {
  const marker = listItemMarker(line);
  if (marker) return marker.indent === base ? marker.ordered === ordered : marker.indent > base;
  return leadingIndent(line) > base;
}

/** `finish_item` — drop the item's trailing blank lines. */
function finishItem(lines: SourceLine[]): SourceLine[] {
  let end = lines.length;
  while (end > 0 && isBlank(lines[end - 1]![0])) end -= 1;
  return lines.slice(0, end);
}

/** `parse_list` — collect each item's lines (dedented by its content column)
 *  and hand them to the block scan as a fresh document. Returns the items'
 *  line arrays (possibly empty) and the line after the list. */
function parseList(
  lines: SourceLine[],
  i: number,
  listDepth: number,
): { items: SourceLine[][]; next: number } | null {
  const first = listItemMarker(lines[i]![0]);
  if (!first) return null;
  const ordered = first.ordered;
  const base = first.indent;
  const raw: { contentIndent: number; lines: SourceLine[] }[] = [];
  let j = i;
  while (j < lines.length) {
    const [line, fileLine] = lines[j]!;
    if (isBlank(line)) {
      // Loose list: a blank line only ends the list when what follows
      // cannot belong to it any more.
      let k = j + 1;
      while (k < lines.length && isBlank(lines[k]![0])) k += 1;
      if (k >= lines.length || !listContinues(lines[k]![0], base, ordered)) break;
      // Keep the break inside the open item so it splits its blocks.
      raw[raw.length - 1]?.lines.push(["", fileLine]);
      j = k;
      continue;
    }
    const marker = listItemMarker(line);
    if (marker) {
      if (marker.indent === base && marker.ordered === ordered) {
        raw.push({ contentIndent: marker.contentIndent, lines: [[marker.text, fileLine]] });
        j += 1;
        continue;
      }
      if (marker.indent > base && raw.length > 0) {
        const item = raw[raw.length - 1]!;
        if (listDepth + 1 < MAX_LIST_DEPTH) {
          item.lines.push([stripIndent(line, item.contentIndent), fileLine]);
        } else {
          // Past the nesting cap: keep the marker literal rather than
          // opening another item re-scan level.
          item.lines.push([trimRust(line), fileLine]);
        }
        j += 1;
        continue;
      }
      // Same column, different kind — a new list block starts here.
      break;
    }
    if (raw.length > 0 && leadingIndent(line) > base) {
      const item = raw[raw.length - 1]!;
      item.lines.push([stripIndent(line, item.contentIndent), fileLine]);
      j += 1;
      continue;
    }
    // Lazy continuation: a wrapped line at the marker column (or left of
    // it) continues the open item's paragraph.
    if (raw.length > 0 && !startsBlock(line)) {
      raw[raw.length - 1]!.lines.push([trimRust(line), fileLine]);
      j += 1;
      continue;
    }
    break;
  }
  if (raw.length === 0) return null;
  return { items: raw.map((item) => finishItem(item.lines)), next: j };
}

/** `parse_paragraph` — lines until a blank line, a block opener or a list
 *  marker. */
function parseParagraph(lines: SourceLine[], i: number): number {
  let j = i;
  while (j < lines.length) {
    const [line] = lines[j]!;
    if (isBlank(line) || startsBlock(line) || listItemMarker(line) !== null) break;
    j += 1;
  }
  return j;
}

/** One pass of the Rust dispatcher for the block at `lines[i]`: recurses
 *  into containers (their fences land in `out`) and returns the index of the
 *  line AFTER the block. */
function dispatchBlock(
  lines: SourceLine[],
  i: number,
  listDepth: number,
  containerDepth: number,
  out: Fence[],
): number {
  const [line] = lines[i]!;
  const fenced = parseFencedCode(lines, i);
  if (fenced) {
    out.push(fenced.fence);
    return fenced.next;
  }
  if (atxLevel(trimStartRust(line)) !== null || isThematicBreak(line)) return i + 1;

  const center = parseCenterContainer(lines, i, containerDepth);
  if (center) {
    scanBlocks(lines.slice(i + 1, center.end), listDepth, containerDepth + 1, out);
    return center.end + 1;
  }
  const html = parseHtmlBlock(lines, i);
  if (html !== null) return html;
  const quote = parseBlockquote(lines, i, containerDepth);
  if (quote) {
    if (!quote.degraded) scanBlocks(quote.inner, listDepth, containerDepth + 1, out);
    return quote.next;
  }
  const table = parseTable(lines, i);
  if (table !== null) return table;
  const list = parseList(lines, i, listDepth);
  if (list) {
    for (const item of list.items) {
      if (item.length === 0) continue;
      // `finish_item` re-scans the item as a fresh document: the list depth
      // carries over, the container depth starts again at zero. At the list
      // depth cap the item is text only — no re-scan.
      if (listDepth < MAX_LIST_DEPTH) scanBlocks(item, listDepth + 1, 0, out);
    }
    return list.next;
  }
  return parseParagraph(lines, i);
}

/** `parse_spanned_lines` — the block loop. Every fence met lands in `out`;
 *  containers recurse exactly where the Rust dispatcher recurses. */
function scanBlocks(
  lines: SourceLine[],
  listDepth: number,
  containerDepth: number,
  out: Fence[],
): void {
  let i = 0;
  while (i < lines.length) {
    const [line] = lines[i]!;
    if (isBlank(line)) {
      i += 1;
      continue;
    }
    // The detector order is the Rust dispatcher's, and it is load-bearing:
    // `- - -` is a thematic break BECAUSE that detector runs before the
    // list's, and a `<div>` that never closes is an HTML block, not a
    // container.
    const next = dispatchBlock(lines, i, listDepth, containerDepth, out);
    // Never wedge the block loop (the Rust progress guard).
    i = Math.max(next, i + 1);
  }
}

/** `split_delim` (src/frontmatter.rs) — the 0-based index of the first body
 *  line, once a leading `---` / `+++` block is peeled. A block with no
 *  closing fence is NOT frontmatter: the whole file is the body. */
export function frontmatterBodyLine(input: string): number {
  const bom = input.startsWith("\uFEFF") ? 1 : 0;
  const text = input.slice(bom);
  const firstNewline = text.indexOf("\n");
  const firstLine = firstNewline < 0 ? text : text.slice(0, firstNewline + 1);
  const bare = firstLine.replace(/[\n\r]+$/, "");
  const closeFence = bare === "---" ? "---" : bare === "+++" ? "+++" : null;
  if (!closeFence) return 0;
  const bodyStart = firstNewline < 0 ? text.length : firstNewline + 1;
  const rest = text.slice(bodyStart);
  // Find the closing fence on its own line.
  const lines = rest.split("\n");
  for (let idx = 0; idx < lines.length; idx += 1) {
    if (lines[idx]!.replace(/[\n\r]+$/, "") === closeFence) {
      // The body starts after the closing fence line; when that line is the
      // last one (no trailing newline) there is no body at all.
      return idx + 2;
    }
  }
  return 0;
}

/** Every fenced code block of one markdown document, in document order.
 *  `line` is the 1-based file line of the opening fence. */
export function scanFences(markdown: string): Fence[] {
  const lines: SourceLine[] = markdown.split("\n").map((raw, index) => [
    raw.endsWith("\r") ? raw.slice(0, -1) : raw,
    index + 1,
  ]);
  const bodyLine = frontmatterBodyLine(markdown);
  if (bodyLine >= lines.length) return [];
  const out: Fence[] = [];
  scanBlocks(lines.slice(bodyLine), 0, 0, out);
  return out;
}

/** The live-fence kinds this scan recognizes, mirroring the info strings the
 *  engine routes (SPEC §1). Matching is EXACT on the trimmed info string: a
 *  variant the engine does not route (`hikari  tsx`, `hikari tsx title=…`)
 *  is a plain code block there, so it must not become a registry entry here
 *  either — it would be type-checked as a demo the site never renders. */
export type LiveFenceKind = "tsx" | "rust";

export function liveFenceKind(info: string): LiveFenceKind | null {
  switch (info) {
    case "hikari tsx":
    case "hikari:tsx":
      return "tsx";
    case "hikari rust":
    case "hikari:rust":
    case "hikari":
      return "rust";
    default:
      return null;
  }
}

/** The source a live fence hashes and compiles: the body, `trim_end()`-ed
 *  (Rust `trim_end`, i.e. Unicode White_Space). */
export function liveFenceSource(code: string): string {
  return trimEndRust(code);
}

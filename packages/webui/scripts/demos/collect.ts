// scripts/demos/collect.ts — docs tree → TSX demo registry inputs.
//
// Pure: the docs walk hands it `{ file, text }` pairs and it returns the
// demos (keyed by `tsxKey`, with every occurrence for diagnostics) and the
// Rust example sources. Hashing lives in `live-hash.ts`, fence extraction in
// `markdown-fences.ts`.
import { liveFenceKind, liveFenceSource, scanFences } from "./markdown-fences.ts";
import { tsxKey } from "./live-hash.ts";

export interface SourceFile {
  /** Docs-tree-relative path with `/` separators (`components/button.md`). */
  file: string;
  text: string;
}

/** Where a demo's fence sits: one entry per occurrence (nine language files
 *  carry the same example byte-for-byte, SPEC §1). */
export interface DemoOccurrence {
  file: string;
  /** 1-based line of the opening fence. */
  line: number;
}

export interface CollectedDemos {
  /** `tsxKey` → source + occurrences, in first-occurrence order. */
  demos: Map<string, { source: string; occurrences: DemoOccurrence[] }>;
  /** Sources of every `hikari rust` fence (the style scan reads them). */
  rust: string[];
}

/** Collect the live fences of a docs tree. Two fences hashing to the same
 *  key are one demo (the registry is site-wide de-duplicated); both
 *  occurrences are kept so a type error can name every file. */
export function collectLiveFences(files: readonly SourceFile[]): CollectedDemos {
  const collected: CollectedDemos = { demos: new Map(), rust: [] };
  for (const { file, text } of files) {
    for (const fence of scanFences(text)) {
      const kind = liveFenceKind(fence.info);
      if (!kind) continue;
      const source = liveFenceSource(fence.code);
      if (kind === "rust") {
        collected.rust.push(source);
        continue;
      }
      const key = tsxKey(source);
      const existing = collected.demos.get(key);
      if (existing) {
        existing.occurrences.push({ file, line: fence.line });
      } else {
        collected.demos.set(key, { source, occurrences: [{ file, line: fence.line }] });
      }
    }
  }
  return collected;
}

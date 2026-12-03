// The engine fence parity freezer (`scripts/demos/freeze-engine-fences.ts`):
// the pure halves have an executing gate here. Running a real `lagrange`
// binary is a maintainer step — `node scripts/demos/freeze-engine-fences.ts
// --lagrange <binary> [--write] [--tsx-seam]` — recorded in a report, not
// in this file.
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  FIXTURES_DIR,
  FROZEN_FILE,
  SEAM_PAGE,
  SEAM_PAGE_CRLF,
  anchorKeys,
  extractCodeBlocks,
  firstDifference,
  fixtureSources,
  nodeTsxKeys,
  parseArgs,
  seamReport,
  writeSite,
  type ManifestLike,
  type SeamPage,
} from "../demos/freeze-engine-fences.ts";
import { rustKey, tsxKey } from "../demos/live-hash.ts";

describe("the frozen fixture set", () => {
  it("rebuilds the CRLF page from its LF twin exactly as the parity test feeds it", () => {
    const sources = fixtureSources();
    expect(Object.keys(sources)).toEqual(["cases.md", "crlf.md", "more.md"]);
    expect(sources["crlf.md"]!.startsWith("\uFEFF---\r\n")).toBe(true);
    // Every line ending is CRLF — no bare LF survives.
    expect(sources["crlf.md"]!.replace(/\r\n/g, "").includes("\n")).toBe(false);
    expect(sources["cases.md"]!.includes("\r")).toBe(false);
  });

  // MUT: M-red-frozen-inputs — the frozen JSON is the ENGINE's output for
  // exactly these bytes. An edited fixture page without a re-freeze would
  // compare the Node scan against the engine's answer to a different file.
  it("was frozen from the fixture bytes that are in the tree", () => {
    const frozen = JSON.parse(readFileSync(FROZEN_FILE, "utf8")) as { _inputs: Record<string, string> };
    for (const [file, text] of Object.entries(fixtureSources())) {
      expect(frozen._inputs[file], file).toBe(createHash("sha256").update(text, "utf8").digest("hex"));
    }
    expect(Object.keys(frozen._inputs).sort()).toEqual(["cases.md", "crlf.md", "more.md"]);
    expect(FIXTURES_DIR.endsWith("__fixtures__")).toBe(true);
  });
});

describe("extractCodeBlocks", () => {
  it("reads the legacy copy button's payload — exact bytes, entities decoded", () => {
    const html =
      '<p>x</p><button aria-label="Copy code" class="hi-code-highlight-copy" data-copy="fn a() {\n    let s = &quot;&lt;&amp;&gt;&quot;;\n}\n" title="Copy code">c</button>'
      + '<button aria-label="Copy code" class="hi-code-highlight-copy" data-copy="second" title="Copy code">c</button>';
    expect(extractCodeBlocks(html)).toEqual(['fn a() {\n    let s = "<&>";\n}\n', "second"]);
  });

  it("reads the family card's highlighted body when there is no payload", () => {
    const html =
      '<div class="hk-code-highlight"><pre class="hk-code-highlight-code"><code class="language-rust">'
      + '<span class="k">fn</span> main() { println!(&quot;a\nb&quot;); }</code></pre></div>'
      + '<pre class="hk-code-highlight-code"><code class="language-rust"><span class="k">fn</span> b() {}</code></pre>';
    expect(extractCodeBlocks(html)).toEqual(['fn main() { println!("a\nb"); }', "fn b() {}"]);
  });

  it("prefers the exact payload when a build carries both", () => {
    const html = '<button data-copy="exact"></button><pre class="hk-code-highlight-code"><code>spanned</code></pre>';
    expect(extractCodeBlocks(html)).toEqual(["exact"]);
  });
});

describe("firstDifference", () => {
  it("is silent on agreement and names the first split otherwise", () => {
    expect(firstDifference(["a", "b"], ["a", "b"])).toBeNull();
    expect(firstDifference(["a"], ["a", "b"])).toBe("1 code block(s) in the build, 2 in the Node scan");
    expect(firstDifference(["a", "x"], ["a", "y"])).toBe(
      'block #2 differs\n      engine: "x"\n      node:   "y"',
    );
  });
});

describe("the seam page", () => {
  it("holds eight distinct examples, and line endings do not change their keys", () => {
    const lf = nodeTsxKeys(SEAM_PAGE);
    expect(lf).toHaveLength(8);
    expect(new Set(lf).size).toBe(8);
    // The CRLF + BOM twin is the SAME document to both scanners.
    expect(nodeTsxKeys(SEAM_PAGE_CRLF)).toEqual(lf);
    // The unterminated fence runs to the end of the file.
    expect(lf.at(-1)).toBe(tsxKey("export default () => <p>never closed</p>"));
  });

  it("lists the anchors of a built page in document order", () => {
    const keys = nodeTsxKeys(SEAM_PAGE);
    const html = `a<!--lg-live-tsx:${keys[0]}-->b<!--lg-live-tsx:${keys[7]}--><!--lg-live-tsx:${keys[0]}-->`;
    expect(anchorKeys(html)).toEqual([keys[0], keys[7], keys[0]]);
    expect(anchorKeys("<code>&lt;!--lg-live-tsx:aaaaaaaaaaaaaaaa--&gt;</code>")).toEqual([]);
  });
});

describe("seamReport", () => {
  const keys = nodeTsxKeys(SEAM_PAGE);
  const anchors = keys.map((key) => `<!--lg-live-tsx:${key}-->`).join("");
  const page = (html: string): SeamPage => ({ markdown: SEAM_PAGE, path: "seam.html", html, label: "seam.md" });
  const good: ManifestLike = { pages: [{ path: "seam.html", langs: { en: { demos: [...keys] } } }] };

  it("agrees when the markup anchors and the manifest list are the Node keys", () => {
    const report = seamReport([page(anchors)], good);
    expect(report).toMatchObject({ ok: true, comparable: true });
    expect(report.lines.join("\n")).toContain("8 example(s); markup anchors MATCH; manifest demos MATCH");
    expect(report.lines.join("\n")).toContain("absent or empty");
  });

  // MUT: M-red-seam-list — the manifest's per-page list is what the SSR
  // step reads; a key it publishes that the Node registry never had fails
  // the build there. The check must see it here first.
  it("disagrees when the manifest list or an anchor is off", () => {
    const listed = seamReport([page(anchors)], {
      pages: [{ path: "seam.html", langs: { en: { demos: [...keys.slice(0, 7), "ffffffffffffffff"] } } }],
    });
    expect(listed).toMatchObject({ ok: false, comparable: true });
    expect(listed.lines.join("\n")).toContain("manifest demos DIFFER");
    const markup = seamReport([page(anchors.replace(keys[3]!, "0000000000000000"))], good);
    expect(markup).toMatchObject({ ok: false, comparable: true });
    expect(markup.lines.join("\n")).toContain("markup anchors DIFFER");
  });

  it("is not comparable against a build that predates the live manifest", () => {
    const report = seamReport([page("<p>no cards</p>")], {});
    expect(report).toMatchObject({ comparable: false });
    expect(report.ok).toBe(true);
  });

  it("re-hashes the manifest's source table against its own keys", () => {
    const rust = 'rsx! { Button { "x" } }';
    const key = rustKey(rust);
    const fine = seamReport([page(anchors)], {
      ...good,
      demos: { [key]: { tsx: "export default () => <p>plain</p>;", rust, rustHtml: "<button />" } },
    });
    expect(fine.ok).toBe(true);
    expect(fine.lines.join("\n")).toContain("1/1 entry re-hash");
    // A source edited after the engine hashed it no longer matches its key.
    const tampered = seamReport([page(anchors)], {
      ...good,
      demos: { [key]: { tsx: "export default () => <p>plain</p>;", rust: `${rust} `, rustHtml: null } },
    });
    expect(tampered.ok).toBe(false);
    expect(tampered.lines.join("\n")).toContain("does not hash to a Node key");
  });
});

describe("writeSite and parseArgs", () => {
  it("lays a docs tree out the way the engine expects (a language directory)", () => {
    const tmp = mkdtempSync(join(tmpdir(), "lagrange-site-"));
    try {
      const src = writeSite(tmp, { "a.md": "# A" });
      expect(readFileSync(join(src, "en", "SUMMARY.md"), "utf8")).toBe("- [a](a.md)\n");
      expect(readFileSync(join(src, "lagrange.toml"), "utf8")).toContain('default = "en"');
      expect(readFileSync(join(src, "en", "a.md"), "utf8")).toBe("# A");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("parses the command line", () => {
    expect(parseArgs(["--lagrange", "/bin/lagrange", "--write", "--out", "/x.json"])).toEqual({
      binary: "/bin/lagrange",
      write: true,
      tsxSeam: false,
      out: "/x.json",
    });
    expect(parseArgs(["--tsx-seam"]).binary).toBeUndefined();
  });
});

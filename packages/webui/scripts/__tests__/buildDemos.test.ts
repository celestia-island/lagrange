// The TSX demo registry build step (`pnpm build:demos`, scripts/build-demos.ts).
//
// Three things are pinned here, each because its failure mode is silent:
//
//   - the identity hashes against SPEC §6's five known-answer vectors (an
//     off-by-one in the prefix or separator and the SSR step looks up keys
//     the registry never had);  [comment-gate-ok: 说明该用例为何存在的历史背景；行为由本文件的断言与变异锚钉住，非独立行为声称]
//   - the fence scan against FROZEN OUTPUT OF THE RUST PARSER
//     (`demos/__fixtures__/engine-fences.json`): the engine names examples
//     by the hash of the body ITS scanner reads, so this port must read the
//     same bytes in a list item, a quote, a CRLF file, an unterminated fence;
//   - the type gate: a demo without `export default` or with a type error
//     must fail the build and be reported as tsxKey + markdown file:line.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { cp, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

import { buildDemos, ensureGenerated, listMarkdown, packageRootOf, type BuildLog } from "../build-demos.ts";
import { collectLiveFences } from "../demos/collect.ts";
import { demoId, rustKey, tsxKey } from "../demos/live-hash.ts";
import {
  frontmatterBodyLine,
  liveFenceKind,
  liveFenceSource,
  scanFences,
} from "../demos/markdown-fences.ts";
import {
  DEMOS_DIR,
  REGISTRY_FILE,
  STYLES_FILE,
  demoModuleSource,
  liveStylesSource,
  registrySource,
  syncDemoFiles,
  syncFile,
} from "../demos/registry.ts";
import {
  barrelOrder,
  collectComponentIdentifiers,
  componentFileCandidates,
  componentScssImports,
  resolveLiveStyles,
} from "../demos/live-styles.ts";
import {
  keyOfDemoFile,
  parseTypecheckOutput,
  resolveVueTscBin,
  runTypecheck,
  type TypecheckRun,
} from "../demos/typecheck.ts";

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = resolve(here, "..", "..");
const fixtures = resolve(here, "..", "demos", "__fixtures__");

/** SPEC §6 — the vectors python's `hashlib` produced. */
const TSX_SOURCE = "export default () => <p>hi</p>;";
const RUST_SOURCE = 'rsx! {\n    Button { variant: ButtonVariant::Primary, "Primary" }\n}';

/** A log that records instead of printing. */
function recorder(): BuildLog & { lines: string[] } {
  const lines: string[] = [];
  return {
    lines,
    info: (line) => lines.push(`info: ${line}`),
    warn: (line) => lines.push(`warn: ${line}`),
    error: (line) => lines.push(`error: ${line}`),
  };
}

/** A type gate that passes (the fake tests do not run a compiler). */
const typecheckOk = (): TypecheckRun => ({ diagnostics: [], raw: "", failed: false });

const tmpDirs: string[] = [];
async function tmp(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "lagrange-build-demos-"));
  tmpDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
});

/** Write a docs tree from `{ relativePath: content }`. */
async function writeTree(root: string, files: Record<string, string>): Promise<string> {
  for (const [name, content] of Object.entries(files)) {
    const file = join(root, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content, "utf8");
  }
  return root;
}

// ── hashes ────────────────────────────────────────────────────────────────

describe("live-demo identity hashes (SPEC §2.1 / §6)", () => {
  it("matches the five known-answer vectors", () => {
    expect(tsxKey(TSX_SOURCE)).toBe("bd2c999f818e038e");
    expect(rustKey(RUST_SOURCE)).toBe("40c87bf3a1fd738a");
    expect(demoId(TSX_SOURCE, RUST_SOURCE)).toBe("3c385dc6dcf16ae2");
    expect(demoId(TSX_SOURCE, null)).toBe("07256a06c2996d42");
    expect(demoId(null, RUST_SOURCE)).toBe("7f096bcfabbb70bb");
  });

  it("treats a missing side as the empty string, and keeps the two sides apart", () => {
    // `demoId(tsxSource, null)` is V2; a null side digests as "".
    expect(demoId(TSX_SOURCE, null)).toBe(demoId(TSX_SOURCE, ""));
    expect(demoId(null, RUST_SOURCE)).toBe(demoId("", RUST_SOURCE));
    // …but the positions are fixed: the same two sources swapped are a
    // different digest (which fence is the TSX one is never ambiguous).  [comment-gate-ok: 说明该用例为何存在的历史背景；行为由本文件的断言与变异锚钉住，非独立行为声称]
    expect(demoId(RUST_SOURCE, TSX_SOURCE)).not.toBe(demoId(TSX_SOURCE, RUST_SOURCE));
  });
});

// ── fence scan ────────────────────────────────────────────────────────────

describe("scanFences — parity with the Rust block scanner", () => {
  const expected = JSON.parse(
    readFileSync(join(fixtures, "engine-fences.json"), "utf8"),
  ) as Record<string, string[]>;

  /** The CRLF fixture as the engine saw it: BOM, every line ending CRLF. */
  function crlfSource(): string {
    return `\uFEFF${readFileSync(join(fixtures, "crlf.lf.md"), "utf8").replace(/\n/g, "\r\n")}`;
  }

  it.each([
    ["cases.md", () => readFileSync(join(fixtures, "cases.md"), "utf8")],
    ["crlf.md", crlfSource],
    ["more.md", () => readFileSync(join(fixtures, "more.md"), "utf8")],
  ])("reproduces every fence body of %s byte for byte", (name, source) => {
    const fences = scanFences(source());
    expect(fences.map((f) => f.code)).toEqual(expected[name]);
  });

  it("names the opening fence's file line", () => {
    // cases.md: the first fence opens on file line 5 (title, blank, text,
    // blank, fence).
    const fences = scanFences(readFileSync(join(fixtures, "cases.md"), "utf8"));
    expect(fences[0]?.line).toBe(5);
    expect(fences[0]?.info).toBe("rust");
  });

  it("keeps leading indentation of a body line at block level (verbatim body)", () => {
    const fences = scanFences("```hikari tsx\n    export default () => <p>hi</p>;\n```\n");
    expect(fences[0]?.code).toBe("    export default () => <p>hi</p>;\n");
    // …and trims only the END for the live source, as the engine does.
    expect(liveFenceSource(fences[0]!.code)).toBe("    export default () => <p>hi</p>;");
  });

  it("drops trailing blank and whitespace-only lines from a live source", () => {
    const source = liveFenceSource("export default () => <p>hi</p>;\n\n\n   \n\t\n");
    expect(source).toBe("export default () => <p>hi</p>;");
  });

  it("normalizes CRLF line endings inside the body", () => {
    const fences = scanFences("```hikari tsx\r\nimport { ref } from \"vue\";\r\nexport default () => <p>hi</p>;\r\n```\r\n");
    expect(fences[0]?.code).toBe('import { ref } from "vue";\nexport default () => <p>hi</p>;\n');
  });

  it("dedents a fence nested in a list item by the item's content column", () => {
    const md = [
      "- item one",
      "",
      "  ```hikari tsx",
      "  export default () => <p>hi</p>;",
      "      indented twice as far",
      "  ```",
      "- item two",
      "",
    ].join("\n");
    const fences = scanFences(md);
    expect(fences).toHaveLength(1);
    expect(fences[0]?.code).toBe("export default () => <p>hi</p>;\n    indented twice as far\n");
    expect(fences[0]?.line).toBe(3);
  });

  it("takes an unterminated fence to the end of its container", () => {
    const fences = scanFences("intro\n\n```hikari tsx\nexport default () => <p>hi</p>;\nnot closed");
    expect(fences).toHaveLength(1);
    expect(fences[0]?.code).toBe("export default () => <p>hi</p>;\nnot closed\n");
  });

  it("skips frontmatter: a fence right after the closing fence is still found", () => {
    const md = "---\ntitle: x\n---\n```hikari tsx\nexport default () => <p>hi</p>;\n```\n";
    expect(frontmatterBodyLine(md)).toBe(3);
    expect(scanFences(md)).toHaveLength(1);
    // An opening fence with no closing one is NOT frontmatter.
    expect(frontmatterBodyLine("---\ntitle: x\n\nbody")).toBe(0);
  });
});

describe("liveFenceKind — the info strings the engine routes", () => {
  it("accepts the canonical and the compat forms", () => {
    expect(liveFenceKind("hikari tsx")).toBe("tsx");
    expect(liveFenceKind("hikari:tsx")).toBe("tsx");
    expect(liveFenceKind("hikari rust")).toBe("rust");
    expect(liveFenceKind("hikari:rust")).toBe("rust");
    expect(liveFenceKind("hikari")).toBe("rust");
  });

  it("matches EXACTLY — a variant the engine does not route is a plain code block", () => {
    for (const info of ["hikari  tsx", "hikari tsx title=x", "hikari TSX", " hikari tsx", "tsx", ""]) {
      expect(liveFenceKind(info), JSON.stringify(info)).toBeNull();
    }
  });
});

// ── collection + generated files ──────────────────────────────────────────

describe("collectLiveFences", () => {
  it("keys demos by tsxKey, keeps every occurrence, and gathers Rust sources", () => {
    const body = "export default () => <p>hi</p>;";
    const collected = collectLiveFences([
      { file: "en/a.md", text: `# A\n\n\`\`\`hikari tsx\n${body}\n\`\`\`\n\n\`\`\`hikari rust\nrsx! { Button { "x" } }\n\`\`\`\n` },
      { file: "zh-Hans/a.md", text: `\`\`\`hikari:tsx\n${body}\n\`\`\`\n` },
      { file: "en/plain.md", text: `\`\`\`rust\nfn main() {}\n\`\`\`\n` },
    ]);
    expect([...collected.demos.keys()]).toEqual([tsxKey(body)]);
    expect(collected.demos.get(tsxKey(body))?.occurrences).toEqual([
      { file: "en/a.md", line: 3 },
      { file: "zh-Hans/a.md", line: 1 },
    ]);
    expect(collected.rust).toEqual(['rsx! { Button { "x" } }']);
  });
});

describe("generated module text", () => {
  it("registry: sorted keys, one lazy import each, stable across runs", () => {
    const a = registrySource(["0123456789abcdef", "bd2c999f818e038e"]);
    expect(a).toBe(registrySource(["bd2c999f818e038e", "0123456789abcdef", "0123456789abcdef"]));
    expect(a).toContain('import type { Component } from "vue";');
    expect(a).toContain('"0123456789abcdef": () => import("./__demos__/0123456789abcdef.tsx"),');
    expect(a.indexOf('"0123456789abcdef"')).toBeLessThan(a.indexOf('"bd2c999f818e038e"'));
  });

  it("registry: the empty form is a valid module with no loaders", () => {
    const empty = registrySource([]);
    expect(empty).toContain("Record<string, () => Promise<{ default: Component }>> = {\n};");
    expect(empty).not.toContain("import(");
  });

  it("styles: de-duplicated, order kept, absolute paths quoted", () => {
    expect(liveStylesSource(["/p/HkButton.scss", "/p/HkTag.scss", "/p/HkButton.scss"])).toBe(
      liveStylesSource(["/p/HkButton.scss", "/p/HkTag.scss"]),
    );
    expect(liveStylesSource(["/p/HkButton.scss"])).toContain('import "/p/HkButton.scss";');
    expect(liveStylesSource([])).not.toContain("\nimport ");
  });

  it("a demo module is the fence body plus the final newline", () => {
    expect(demoModuleSource("export default () => <p>hi</p>;")).toBe("export default () => <p>hi</p>;\n");
    expect(demoModuleSource("")).toBe("");
  });
});

describe("generated file sync", () => {
  it("rewrites only on change and reports it", async () => {
    const dir = await tmp();
    const file = join(dir, "x.ts");
    expect(await syncFile(file, "a")).toBe("written");
    expect(await syncFile(file, "a")).toBe("unchanged");
    expect(await syncFile(file, "b")).toBe("written");
    expect(await readFile(file, "utf8")).toBe("b");
  });

  it("removes stale demo modules and an emptied directory", async () => {
    const dir = join(await tmp(), DEMOS_DIR);
    const first = await syncDemoFiles(dir, new Map([["aaaaaaaaaaaaaaaa", "export default () => 1;\n"]]));
    expect(first.written).toHaveLength(1);
    const again = await syncDemoFiles(dir, new Map([["aaaaaaaaaaaaaaaa", "export default () => 1;\n"]]));
    expect(again).toEqual({ written: [], removed: [] });
    const swapped = await syncDemoFiles(
      dir,
      new Map([["bbbbbbbbbbbbbbbb", "export default () => 2;\n"]]),
    );
    expect(swapped.removed.map((f) => f.split("/").pop())).toEqual(["aaaaaaaaaaaaaaaa.tsx"]);
    expect(existsSync(join(dir, "aaaaaaaaaaaaaaaa.tsx"))).toBe(false);
    const emptied = await syncDemoFiles(dir, new Map());
    expect(emptied.removed).toHaveLength(1);
    expect(existsSync(dir)).toBe(false);
  });
});

// ── Rust-snapshot styles ──────────────────────────────────────────────────

describe("Rust-snapshot style coverage (SPEC §3.4)", () => {
  it("collects component block identifiers once each, in order", () => {
    const source = [
      "rsx! {",
      "    Button { variant: ButtonVariant::Primary, \"Primary\" }",
      "    Card { children: vec![Button { \"again\" }] }",
      "    let props = ButtonProps { size: Size::Big };",
      "    NotComponent::NoBrace",
      "}",
    ].join("\n");
    expect(collectComponentIdentifiers(source)).toEqual(["Button", "Card", "ButtonProps"]);
    // Two or more characters: a lone capital is not a component block.
    expect(collectComponentIdentifiers("rsx! { X { } }")).toEqual([]);
  });

  it("tries the file-name candidates in the SPEC's order", () => {
    expect(componentFileCandidates("Button")).toEqual(["HkButton.tsx", "HButton.tsx", "Button.tsx"]);
  });

  it("reads the relative scss imports of a component source", () => {
    const source = [
      "import { defineComponent } from \"vue\";",
      "import \"./HkButton.scss\";",
      "import HIcon from \"./HkIcon\";",
      "import './HkButton.extra.scss'",
      "import \"@xterm/xterm/css/xterm.css\";",
      "// import \"./commented-out.scss\";",
    ].join("\n");
    expect(componentScssImports(source)).toEqual(["./HkButton.scss", "./HkButton.extra.scss"]);
  });

  it("resolves sheets in barrel order and lists unresolved identifiers", () => {
    const files: Record<string, string> = {
      "/hikari/src/index.ts": 'export { default as HkButton } from "./components/HkButton";\n'
        + 'export { default as HkCard } from "./components/HkCard";\n',
      "/hikari/src/components/HkCard.tsx": 'import "./HkCard.scss";',
      "/hikari/src/components/HkButton.tsx": 'import "./HkButton.scss";\nimport "./HkButton.extra.scss";',
      "/hikari/src/components/HkLegacy.tsx": 'import "./HkLegacy.scss";',
      "/hikari/src/components/HkIcon.tsx": 'import "./HkIcon.scss";',
      // A component that imports another component's sheet: dedupe keeps it once.
      "/hikari/src/components/HTagg.tsx": 'import "./HkTagg.scss";\nimport "./HkIcon.scss";',
    };
    const resolution = resolveLiveStyles(["Card", "Tagg", "Button", "Nope", "Legacy"], {
      componentsDir: "/hikari/src/components",
      order: barrelOrder(files["/hikari/src/index.ts"]!),
      exists: (file) => file in files,
      read: (file) => files[file]!,
    });
    // Button before Card (barrel order), each in its own declaration order;
    // the unlisted components follow by component path (code-unit order:
    // "HTagg" < "HkIcon" < "HkLegacy"). The icon sheet is declared by two
    // components and appears once.
    expect(resolution.scss).toEqual([
      "/hikari/src/components/HkButton.scss",
      "/hikari/src/components/HkButton.extra.scss",
      "/hikari/src/components/HkCard.scss",
      "/hikari/src/components/HkTagg.scss",
      "/hikari/src/components/HkIcon.scss",
      "/hikari/src/components/HkLegacy.scss",
    ]);
    expect(resolution.missing).toEqual(["Nope"]);
    expect(resolution.files.map((f) => f.split("/").pop())).toEqual([
      "HkCard.tsx",
      "HTagg.tsx",
      "HkButton.tsx",
      "HkLegacy.tsx",
    ]);
  });
});

// ── the type gate's output parsing ────────────────────────────────────────

describe("type gate output", () => {
  it("parses --pretty false diagnostics and folds indented continuation lines", () => {
    const out = parseTypecheckOutput([
      "src/docsShell/__demos__/0123456789abcdef.tsx(3,14): error TS2322: Type 'string' is not assignable to type 'number'.",
      "  The expected type comes from property 'x' which is declared here",
      "    on type `Props`.",
      "",
      "src/docsShell/demos.generated.ts(10,29): error TS2345: Argument of type 'X' is not assignable.",
      "Found 2 errors. For more information, see the console output.",
    ].join("\n"));
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({ file: "src/docsShell/__demos__/0123456789abcdef.tsx", line: 3, column: 14, code: "TS2322" });
    expect(out[0]!.message).toBe("Type 'string' is not assignable to type 'number'.\nThe expected type comes from property 'x' which is declared here\non type `Props`.");
    expect(keyOfDemoFile(out[0]!.file)).toBe("0123456789abcdef");
    expect(keyOfDemoFile(out[1]!.file)).toBeNull();
  });

  it("resolves this package's vue-tsc launcher", () => {
    expect(existsSync(resolveVueTscBin(import.meta.url))).toBe(true);
  });
});

// ── the build pass ────────────────────────────────────────────────────────

const GOOD_DEMO = [
  "import { HkButton } from \"@celestia-island/hikari\";",
  "export default () => <HkButton>Click</HkButton>;",
].join("\n");

const BAD_DEMO = [
  "import { HkButton } from \"@celestia-island/hikari\";",
  "const n: number = \"not a number\";",
  "export default () => <HkButton variant=\"nope\">x</HkButton>;",
].join("\n");

describe("buildDemos", () => {
  it("writes the empty registries when LAGRANGE_DOCS_SRC is unset", async () => {
    const root = await tmp();
    const log = recorder();
    expect(await buildDemos({ pkgRoot: root, docsSrc: undefined, log })).toBe(0);
    expect(await readFile(join(root, REGISTRY_FILE), "utf8")).toBe(registrySource([]));
    expect(await readFile(join(root, STYLES_FILE), "utf8")).toBe(liveStylesSource([]));
    expect(log.lines.join("\n")).toContain("LAGRANGE_DOCS_SRC is not set");
  });

  it("fails on a CONFIGURED directory that does not exist", async () => {
    const root = await tmp();
    const log = recorder();
    const code = await buildDemos({ pkgRoot: root, docsSrc: join(root, "nope"), log });
    expect(code).toBe(1);
    expect(log.lines.join("\n")).toContain("is not a directory");
  });

  it("generates modules, the registry and the style sheet from a docs tree", async () => {
    const root = await tmp();
    const docs = await writeTree(await tmp(), {
      "components/button.md": `# Button\n\n\`\`\`hikari rust\nrsx! { Button { "Primary" } }\n\`\`\`\n\n\`\`\`hikari tsx\n${GOOD_DEMO}\n\`\`\`\n`,
      "zh-Hans/components/button.md": `\`\`\`hikari:tsx\n${GOOD_DEMO}\n\`\`\`\n`,
      "guides/intro.md": "# Intro\n",
      "node_modules/pkg/README.md": "```hikari tsx\nexport default () => <p>never</p>;\n```\n",
      ".vite/cache.md": "```hikari tsx\nexport default () => <p>never</p>;\n```\n",
    });
    const hikari = await writeTree(await tmp(), {
      "src/index.ts": 'export { default as HkButton } from "./components/HkButton";\n',
      "src/components/HkButton.tsx": "import \"./HkButton.scss\";\n",
    });
    const log = recorder();
    const key = tsxKey(GOOD_DEMO);
    const code = await buildDemos({
      pkgRoot: root,
      docsSrc: docs,
      hikariRoot: hikari,
      typecheck: () => {
        // The gate runs over what was just generated — the module and the
        // registry must already be on disk when it starts.
        expect(existsSync(join(root, DEMOS_DIR, `${key}.tsx`))).toBe(true);
        expect(existsSync(join(root, REGISTRY_FILE))).toBe(true);
        return typecheckOk();
      },
      log,
    });
    expect(code).toBe(0);
    expect(await readFile(join(root, DEMOS_DIR, `${key}.tsx`), "utf8")).toBe(`${GOOD_DEMO}\n`);
    const registry = await readFile(join(root, REGISTRY_FILE), "utf8");
    expect(registry).toBe(registrySource([key]));
    expect(await readFile(join(root, STYLES_FILE), "utf8")).toContain(
      `import ${JSON.stringify(join(hikari, "src", "components", "HkButton.scss"))};`,
    );
    expect(log.lines.join("\n")).toContain("1 TSX example(s) from 3 markdown file(s)");
  });

  it("is idempotent: a re-run over the same tree rewrites nothing", async () => {
    const root = await tmp();
    const docs = await writeTree(await tmp(), {
      "a.md": `\`\`\`hikari tsx\n${GOOD_DEMO}\n\`\`\`\n`,
    });
    const options = { pkgRoot: root, docsSrc: docs, typecheck: typecheckOk, log: recorder() };
    expect(await buildDemos(options)).toBe(0);
    const files = [join(root, REGISTRY_FILE), join(root, STYLES_FILE), join(root, DEMOS_DIR, `${tsxKey(GOOD_DEMO)}.tsx`)];
    const before = files.map((f) => statSync(f).mtimeMs);
    const log = recorder();
    expect(await buildDemos({ ...options, log })).toBe(0);
    expect(files.map((f) => statSync(f).mtimeMs)).toEqual(before);
    expect(log.lines.join("\n")).toContain("generated files unchanged");
  });

  it("drops the modules of a previous tree", async () => {
    const root = await tmp();
    const first = await writeTree(await tmp(), { "a.md": `\`\`\`hikari tsx\n${GOOD_DEMO}\n\`\`\`\n` });
    const second = await writeTree(await tmp(), {
      "b.md": "```hikari tsx\nimport { HkButton } from \"@celestia-island/hikari\";\nexport default () => <HkButton />;\n```\n",
    });
    const base = { pkgRoot: root, typecheck: typecheckOk, log: recorder() };
    expect(await buildDemos({ ...base, docsSrc: first })).toBe(0);
    expect(await buildDemos({ ...base, docsSrc: second })).toBe(0);
    expect(existsSync(join(root, DEMOS_DIR, `${tsxKey(GOOD_DEMO)}.tsx`))).toBe(false);
    // …and back to unset: the registry empties and the directory goes away.
    expect(await buildDemos({ ...base, docsSrc: undefined })).toBe(0);
    expect(existsSync(join(root, DEMOS_DIR))).toBe(false);
  });

  it("lists the markdown files in byte order, without node_modules or hidden dirs", async () => {
    const root = await writeTree(await tmp(), {
      "b.md": "b",
      "a.md": "a",
      ".hidden/h.md": "h",
      "node_modules/n.md": "n",
      "sub/c.md": "c",
      "sub/d.txt": "not markdown",
    });
    expect((await listMarkdown(root)).map((f) => f.file)).toEqual(["a.md", "b.md", "sub/c.md"]);
  });

  // The gate's contract: red on a demo that is not a component, and the
  // report names the demo and the markdown fence, never a bare stack trace.  [comment-gate-ok: 说明该用例为何存在的历史背景；行为由本文件的断言与变异锚钉住，非独立行为声称]
  it("fails a demo without `export default`, naming tsxKey and the markdown fence", async () => {
    const root = await tmp();
    const docs = await writeTree(await tmp(), {
      "en/bad.md": `# Bad\n\n\`\`\`hikari tsx\nimport { HkButton } from "@celestia-island/hikari";\nconst Tag = HkTag;\n\`\`\`\n`,
      "zh-Hans/bad.md": `\`\`\`hikari tsx\nimport { HkButton } from "@celestia-island/hikari";\nconst Tag = HkTag;\n\`\`\`\n`,
    });
    const log = recorder();
    const seen: string[] = [];
    const code = await buildDemos({
      pkgRoot: root,
      docsSrc: docs,
      typecheck: () => {
        seen.push("gate ran");
        return typecheckOk();
      },
      log,
    });
    expect(code).toBe(1);
    expect(seen).toEqual(["gate ran"]);
    const text = log.lines.join("\n");
    const key = tsxKey('import { HkButton } from "@celestia-island/hikari";\nconst Tag = HkTag;');
    expect(text).toContain(`tsxKey ${key}  en/bad.md:3  the example does not \`export default\``);
    expect(text).toContain(`tsxKey ${key}  zh-Hans/bad.md:1  the example does not \`export default\``);
    expect(text).toContain("type check FAILED — 1 error(s)");
  });

  it("reports each compiler diagnostic against its demo's markdown location", async () => {
    const root = await tmp();
    const docs = await writeTree(await tmp(), { "components/x.md": `\`\`\`hikari tsx\n${BAD_DEMO}\n\`\`\`\n` });
    const key = tsxKey(BAD_DEMO);
    // The registry line of this demo's entry (a loader whose module lacks
    // a default reports there, not in the demo file).
    const entryLine = registrySource([key]).split("\n").findIndex((line) => line.includes(key)) + 1;
    expect(entryLine).toBeGreaterThan(1);
    const log = recorder();
    const code = await buildDemos({
      pkgRoot: root,
      docsSrc: docs,
      typecheck: () => ({
        failed: true,
        raw: "",
        diagnostics: [
          { file: `${DEMOS_DIR}/${key}.tsx`, line: 2, column: 7, code: "TS2322", message: "Type 'string' is not assignable to type 'number'." },
          { file: "src/docsShell/demos.generated.ts", line: entryLine, column: 29, code: "TS2345", message: "no default" },
          { file: "src/other.ts", line: 1, column: 1, code: "TS2304", message: "elsewhere" },
        ],
      }),
      log,
    });
    expect(code).toBe(1);
    const text = log.lines.join("\n");
    expect(text).toContain(`tsxKey ${key}  components/x.md:1  ${DEMOS_DIR}/${key}.tsx(2,7)  TS2322: Type 'string' is not assignable to type 'number'.`);
    expect(text).toContain(`tsxKey ${key}  components/x.md:1  src/docsShell/demos.generated.ts(${entryLine},29)  TS2345: no default`);
    expect(text).toContain(`src/other.ts  (not a demo file)  src/other.ts(1,1)  TS2304: elsewhere`);
    expect(text).toContain("type check FAILED — 3 error(s)");
  });

  it("surfaces a compiler crash that left no parsable diagnostic", async () => {
    const root = await tmp();
    const docs = await writeTree(await tmp(), { "a.md": `\`\`\`hikari tsx\n${GOOD_DEMO}\n\`\`\`\n` });
    const log = recorder();
    const code = await buildDemos({
      pkgRoot: root,
      docsSrc: docs,
      typecheck: () => ({ diagnostics: [], raw: "Error: spawn ENOENT", failed: true }),
      log,
    });
    expect(code).toBe(1);
    expect(log.lines.join("\n")).toContain("vue-tsc failed without a parsable diagnostic");
  });

  it("warns — and does not fail — on a Rust identifier with no component file", async () => {
    const root = await tmp();
    const docs = await writeTree(await tmp(), { "a.md": "```hikari\nrsx! { NoSuchWidget { } }\n```\n" });
    const hikari = await writeTree(await tmp(), { "src/index.ts": "", "src/components/.keep": "" });
    const log = recorder();
    expect(await buildDemos({ pkgRoot: root, docsSrc: docs, hikariRoot: hikari, log })).toBe(0);
    expect(log.lines.join("\n")).toContain('no component file for "NoSuchWidget"');
    expect(await readFile(join(root, STYLES_FILE), "utf8")).toBe(liveStylesSource([]));
  });

  it("--if-missing creates the empty modules once and never overwrites", async () => {
    const root = await tmp();
    const log = recorder();
    expect(await ensureGenerated(root, log)).toBe(0);
    expect(log.lines.join("\n")).toContain("generated the empty demo registry");
    expect(await readFile(join(root, REGISTRY_FILE), "utf8")).toBe(registrySource([]));
    await writeFile(join(root, REGISTRY_FILE), "export const demoLoaders = { filled: true };", "utf8");
    const quiet = recorder();
    expect(await ensureGenerated(root, quiet)).toBe(0);
    expect(quiet.lines).toEqual([]);
    expect(await readFile(join(root, REGISTRY_FILE), "utf8")).toContain("filled: true");
  });
});

// ── where the script writes ───────────────────────────────────────────────

describe("the package root the script resolves", () => {
  // MUT: M-red-cwd — `pnpm test` and `pnpm lint` run `--if-missing` before
  // anything else. A root derived from the working directory would write the
  // generated modules wherever the caller happened to stand (the repo root,
  // another package) and the entry's import would not resolve there.
  it("comes from the module's own location, never the working directory", async () => {
    // A copy of the script tree as a stand-in package, run from an
    // unrelated directory: the modules land under the COPY's root, and the
    // working directory is left untouched.
    const copy = await tmp();
    await cp(resolve(pkgRoot, "scripts"), join(copy, "scripts"), { recursive: true });
    const elsewhere = await tmp();
    const out = spawnSync(process.execPath, [join(copy, "scripts", "build-demos.ts"), "--if-missing"], {
      cwd: elsewhere,
      encoding: "utf8",
    });
    expect(out.status, out.stderr).toBe(0);
    expect(existsSync(join(copy, REGISTRY_FILE))).toBe(true);
    expect(existsSync(join(copy, STYLES_FILE))).toBe(true);
    expect(readdirSync(elsewhere)).toEqual([]);
    // The pure half: a module URL under this package maps to its root.
    expect(packageRootOf(pathToFileURL(join(pkgRoot, "scripts", "build-demos.ts")).href)).toBe(pkgRoot);
  }, 60_000);
});

// ── the REAL gate ─────────────────────────────────────────────────────────

describe("the real vue-tsc gate (negative control)", () => {
  // A fake type gate proves the wiring; only the compiler proves the gate
  // itself bites. This runs the real `vue-tsc` ONCE over a known-bad and a
  // good demo in a throwaway package root (its own tsconfig, `node_modules`
  // linked to this package's install so vue + hikari resolve): the bad
  // demo's diagnostics must come back naming its file, the good one's must
  // not exist. MUT: pointing the gate at the package tsconfig instead of
  // tsconfig.demos.json, or dropping `strict`, leaves the bad demo clean.
  it("goes red on a known-bad demo and stays green on a good one", { timeout: 180_000 }, async () => {
    const root = await tmp();
    const link = join(root, "node_modules");
    symlinkSync(resolve(pkgRoot, "node_modules"), link, "dir");
    writeFileSync(
      join(root, "tsconfig.demos.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "ESNext",
          moduleResolution: "bundler",
          strict: true,
          jsx: "preserve",
          jsxImportSource: "vue",
          noEmit: true,
          skipLibCheck: true,
          allowImportingTsExtensions: true,
          isolatedModules: true,
          types: [],
        },
        include: [`${DEMOS_DIR}/*.tsx`],
      }),
      "utf8",
    );
    const bad = tsxKey(BAD_DEMO);
    const good = tsxKey(GOOD_DEMO);
    const demos = join(root, DEMOS_DIR);
    mkdirSync(demos, { recursive: true });
    writeFileSync(join(demos, `${bad}.tsx`), BAD_DEMO, "utf8");
    writeFileSync(join(demos, `${good}.tsx`), GOOD_DEMO, "utf8");
    try {
      const run = runTypecheck({ pkgRoot: root, vueTscBin: resolveVueTscBin(import.meta.url), config: "tsconfig.demos.json" });
      expect(run.failed).toBe(true);
      const byDemo = (key: string) => run.diagnostics.filter((d) => keyOfDemoFile(d.file) === key);
      const own = byDemo(bad);
      expect(own.length).toBeGreaterThan(0);
      expect(own.map((d) => d.code)).toContain("TS2322");
      expect(own.map((d) => d.message).join("\n")).toContain("Type 'string' is not assignable to type 'number'");
      // The valid example contributes nothing: the gate is not simply red.
      expect(byDemo(good)).toEqual([]);
    } finally {
      // The link goes first, by name: the recursive removal must never walk  [comment-gate-ok: 说明该用例为何存在的历史背景；行为由本文件的断言与变异锚钉住，非独立行为声称]
      // into this package's install.
      try {
        unlinkSync(link);
      } catch {
        // already gone
      }
    }
  });

  it("the package's own tsconfig.demos.json is accepted by the compiler", () => {
    // `tsc --showConfig` fails on an unreadable extends or a bad option.
    const out = spawnSync(process.execPath, [resolveVueTscBin(import.meta.url), "--showConfig", "-p", "tsconfig.demos.json"], {
      cwd: pkgRoot,
      encoding: "utf8",
    });
    expect(out.status, out.stderr).toBe(0);
    const config = JSON.parse(out.stdout) as { compilerOptions: { jsx: string; noEmit: boolean } };
    expect(config.compilerOptions.jsx).toBe("preserve");
    expect(config.compilerOptions.noEmit).toBe(true);
  });
});

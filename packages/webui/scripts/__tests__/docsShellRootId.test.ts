// The mount-root id drift lock: the docs shell's template, the client mount
// and the ENGINE's snapshot guard must all name the SAME root id. The Rust
// const (`DOCS_SHELL_ROOT_ID`, src/live/mod.rs) is the TWIN DEFINITION of the
// template's root `<div id="…">`; this file pins the pair, so a rename on
// either side turns red here instead of a snapshot guard guarding an id the
// shell no longer uses (or a template the engine cannot see).
//
// Grep-style pins (the checkSsrBundle.test.ts pattern): no runtime, no
// fixtures — the contract is the literal itself.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// …/packages/webui/scripts/__tests__ → the package root and the repo root.
const pkgRoot = fileURLToPath(new URL("../..", import.meta.url));
const repoRoot = fileURLToPath(new URL("../../../..", import.meta.url));
const ROOT_ID = "lagrange-docs-root";

const read = (base: string, rel: string): string => readFileSync(join(base, rel), "utf8");

describe("docs shell root id (twin definition)", () => {
  it("template.ts renders the page root with the namespaced id", () => {
    const template = read(pkgRoot, "src/docsShell/template.ts");
    expect(template).toContain(`<div id="${ROOT_ID}">`);
    // The retired bare id never resurfaces in the emitted shell. [comment-gate-ok: negative absence probe over a literal file read; the mutation surface is the template string itself, locked by the positive contains-pin on the line above]
    expect(template).not.toContain('id="app"');
  });

  it("main.ts mounts the client app on the same id", () => {
    const main = read(pkgRoot, "src/main.ts");
    expect(main).toContain(`app.mount("#${ROOT_ID}")`);
  });

  it("the engine's snapshot guard declares the same literal", () => {
    const live = read(repoRoot, "src/live/mod.rs");
    expect(live).toContain(`pub const DOCS_SHELL_ROOT_ID: &str = "${ROOT_ID}";`);
  });

  it("the shell contract holds on every root-id consumer", () => {
    // The height chain (docsShell.scss) styles the root by its id, the
    // hydration entry looks it up, the SSR placeholder swap and the SSR
    // bundle gate assert it — a rename must move ALL of them together.
    const scss = read(pkgRoot, "src/docsShell/docsShell.scss");
    expect(scss).toContain(`#${ROOT_ID} {`);
    const docsMain = read(pkgRoot, "src/docsShell/docsMain.ts");
    expect(docsMain).toContain(`getElementById("${ROOT_ID}")`);
    // The soft-navigation host's own `select` reads the same root (hikari's
    // defaultSelect still reads the retired bare `#app`): the explicit
    // select must keep naming the namespaced root.
    expect(docsMain).toContain(`doc.getElementById("${ROOT_ID}")?.innerHTML`);
    // The search-chrome probe asserts the client hydrated via the root id.
    const searchChrome = read(pkgRoot, "scripts/check-search-chrome.ts");
    expect(searchChrome).toContain(`document.querySelector('#${ROOT_ID}')`);
    const ssrRender = read(pkgRoot, "scripts/ssr-render.ts");
    expect(ssrRender).toContain(`<div id="${ROOT_ID}"></div>`);
    const ssrBundle = read(pkgRoot, "scripts/check-ssr-bundle.ts");
    expect(ssrBundle).toContain(`<div id="${ROOT_ID}">`);
    // And no real-code file still carries the bare `id="app"` — the sweep
    // that ends the #app era.
    for (const rel of [
      "src/docsShell/template.ts",
      "index.html",
      "src/main.ts",
      "src/docsShell/docsMain.ts",
      "scripts/ssr-render.ts",
      "scripts/check-ssr-bundle.ts",
      "src/docsShell/docsShell.scss",
    ]) {
      const text = read(pkgRoot, rel);
      expect(
        text.includes('id="app"') || text.includes("#app {"),
        `${rel} still carries the bare app root id`,
      ).toBe(false);
    }
  });
});

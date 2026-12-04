// The WASM guest stand-in (scripts/wasm-guests.ts): the mapping itself, since
// the bundle check can only see it when a build's graph reaches a guest.
import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { describe, expect, it } from "vitest";

import { STILL_LOADING, WASM_GUEST, wasmGuestsStayLoading } from "../wasm-guests.ts";

/** The specifiers hikari's lazy loaders write, verbatim from its source
 *  (`packages/vue/src`): composables/useHighlight.ts, utils/qr/qrEncoder.ts,
 *  mermaid/wasmEngine.ts, scene3d/wasmFleetSpec.ts. */
const GUESTS = [
  "../wasm/highlight/hikari_wasm_highlight.js",
  "../../wasm/qr/hikari_wasm_qr.js",
  "../wasm/mermaid/hikari_wasm_mermaid.js",
  "../wasm/scene3d/hikari_wasm_scene3d.js",
];

describe("WASM_GUEST", () => {
  // MUT:wasm-guest-regex — narrowing the pattern (a different folder depth,
  // a fixed kind) leaves a real guest unredirected and its WASI host in the
  // bundle; each specifier below must keep matching.
  it.each(GUESTS)("matches the guest specifier hikari writes: %s", (specifier) => {
    expect(WASM_GUEST.test(specifier)).toBe(true);
  });

  it.each([
    "../wasm/highlight/hikari_wasm_highlight.d.ts", // the type module, erased anyway
    "../wasm/highlight/interfaces/wasi-io-error.d.ts",
    "./hikari_wasm_highlight.js", // a guest name outside a wasm/ folder is not a guest
    "../src/components/HkDiffViewer.tsx",
  ])("leaves %s alone", (specifier) => {
    expect(WASM_GUEST.test(specifier)).toBe(false);
  });
});

describe("wasmGuestsStayLoading", () => {
  const plugin = wasmGuestsStayLoading();
  const resolveId = plugin.resolveId as unknown as (source: string) => string | null;
  const apply = plugin.apply as unknown as (options: { mode: string }) => boolean;

  // MUT:wasm-guest-resolve — returning null (or the source untouched) for a
  // guest puts the real module, and its worker-spawning host, back in the
  // bundle.
  it("resolves every guest to the stand-in and everything else to nothing", () => {
    for (const specifier of GUESTS) {
      expect(resolveId(specifier), specifier).toBe(STILL_LOADING);
    }
    expect(resolveId("./DocsPage.tsx")).toBeNull();
    expect(resolveId("vue")).toBeNull();
  });

  // MUT:wasm-guest-apply — widening this to every build would empty the
  // browser's guests too: the console would never highlight, draw or encode.
  it("applies to the docs-ssr build and to nothing else", () => {
    expect(apply({ mode: "docs-ssr" })).toBe(true);
    for (const mode of ["docs-client", "production", "development", "test"]) {
      expect(apply({ mode }), mode).toBe(false);
    }
  });

  it("points at a module that is still loading for good", () => {
    expect(dirname(STILL_LOADING).endsWith("scripts")).toBe(true);
    expect(readFileSync(STILL_LOADING, "utf8")).toContain("await new Promise<never>(() => {});");
  });
});

// Keep hikari's WASM guests out of the SSR bundle (the docs-ssr build).
//
// hikari loads its guests lazily — `import("../wasm/<kind>/hikari_wasm_<kind>.js")`
// — and every consumer renders its "not loaded yet" state first. In the
// browser the load lands a frame later. In Node the same import
// instantiates the guest, whose WASI host (`@bytecodealliance/preview2-shim`)
// answers its first cli/clocks call by spawning a sync worker thread from a
// URL the bundler rewrites to a file it never emits — the render dies with
// MODULE_NOT_FOUND on a worker port's next tick, outside every try/catch
// (hikari's docs, 2026-12-04: the first markdown editor took the whole
// webui lane down, and the site shipped the legacy chrome).
//
// Resolving each guest to the never-settling stand-in
// (scripts/ssr-wasm-still-loading.ts) keeps the build-time render in that
// same "not loaded yet" state for good — no instantiation, no worker, no
// crash — and takes the guests' megabytes out of the bundle.
//
// A `resolveId` hook rather than an alias: the specifiers are relative
// paths inside a dependency, and this hook sees them exactly as written,
// before any resolution. Split out of vite.config.ts so the mapping has a
// unit gate of its own: the bundle check (scripts/check-ssr-bundle.ts) can
// only see the mapping when the bundle's graph actually reaches a guest,
// which a docs tree without WASM examples never does.
import { fileURLToPath } from "node:url";
import type { Plugin } from "vite";

/** hikari's guest modules, by the naming jco gives them: the specifier as
 *  the lazy loaders write it, relative to hikari's `src`
 *  (`../wasm/highlight/hikari_wasm_highlight.js`). Type-only imports are
 *  erased before resolution and never get here. */
export const WASM_GUEST = /[/\\]wasm[/\\][\w-]+[/\\]hikari_wasm_[\w-]+\.js$/;

/** The stand-in every guest resolves to, under this script's own directory. */
export const STILL_LOADING: string = fileURLToPath(new URL("./ssr-wasm-still-loading.ts", import.meta.url));

/**
 * The plugin. It applies to the docs-ssr build only — decided here, in
 * `apply`, so the browser bundles (docs-client, the console SPA) are
 * untouched by construction rather than by a conditional at the call site.
 */
export function wasmGuestsStayLoading(): Plugin {
  return {
    name: "lagrange:wasm-guests-stay-loading",
    enforce: "pre",
    apply: ({ mode }) => mode === "docs-ssr",
    resolveId(source) {
      return WASM_GUEST.test(source) ? STILL_LOADING : null;
    },
  };
}

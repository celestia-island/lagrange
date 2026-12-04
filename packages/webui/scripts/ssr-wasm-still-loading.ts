// Build-time stand-in for hikari's WASM guest components in the SSR bundle.
//
// hikari loads its guests lazily — `import("../wasm/<kind>/hikari_wasm_<kind>.js")`
// — and renders in each loader's own "plain text until loaded" state until
// the import settles. In the browser that is a frame. In Node the same
// import instantiates the guest, whose WASI host (`@bytecodealliance/preview2-shim`)
// answers its first cli/clocks call by spawning a sync worker thread from a
// URL the bundler rewrites to a file it never emits — so the render dies
// with MODULE_NOT_FOUND on a worker port's next tick, outside every
// try/catch (hikari's docs, 2026-12-04: the first markdown editor took the
// whole webui lane down, and the site shipped the legacy chrome).
//
// In the docs-ssr bundle the guests therefore resolve to THIS module, whose
// top-level await never settles: every loader stays in exactly the state the
// no-JS contract already describes, nothing is instantiated, and the client
// loads the real guest when the example mounts. A pending promise is not a
// handle — it cannot keep the process alive.
//
// Wired by `wasmGuestsStayLoading` in vite.config.ts (docs-ssr mode only);
// pinned by check-ssr-bundle ("the bundle carries no WASM guest").
export {};
await new Promise<never>(() => {});

// The demo host — the ONE factory that turns an example module into a Vue
// app, used by both halves of a live example card: the build-time render
// (`scripts/ssr-docs.ts` → `renderToString`) and the client mount
// (`docsMain.ts`, when the example scrolls into view).
//
// WHY ONE FACTORY: the client REPLACES the server-rendered example with a
// live app (SPEC §3.3). That swap is invisible only if both lanes assemble
// the app the same way — same root wrapper, same locale, same providers —
// so the first client paint equals the HTML the reader already saw. Two
// call sites that each rolled their own `createApp` would drift the first
// time one of them grew a provider.
//
// WHAT "THE SAME LEVEL AS THE DOCS SHELL" MEANS HERE. The docs page's
// app-level assembly (docsMain.ts `pageSetup`, ssr-docs.ts's page loop) is
// deliberately thin — nothing rides on `app.use` or `app.provide`:
//
//   - i18n: `installDocsLocale(lang)` merges the lagrange tables and sets
//     hikari's module-level locale. A component reads it through
//     `useI18n()`, with no component injection involved — so this factory
//     makes the same call for the page language and the example's strings
//     come out in that language on the server AND on the client.
//   - theme: `initTheme()` writes a document-level style block from
//     module-level stores (client only). Every app on the page — the shell
//     and each example — paints through the same `--color-*` variables; a
//     build-time render has no theme runtime and needs none (the deployed
//     theme sheet owns the variables).
//   - toasts, dialogs, drawers: hikari's toast store is module state and the
//     overlay roots are document nodes the runtime creates on demand. An
//     example that raises a toast or opens a dialog therefore lands on the
//     page's own surfaces.
//
// All of that holds because the example modules are chunks of the ENTRY's
// build graph (`demos.generated.ts` is statically imported by docsMain.ts):
// one Vue, one hikari, one set of module singletons. This factory is where
// that assumption is stated and exercised.
import { createApp, createSSRApp, defineComponent, h, type App, type Component } from "vue";
import { installDocsLocale } from "./i18n";

/** The class of the root element a mounted example renders into — the hook
 *  the stage's padding keys off, on the server and on the client alike. */
export const DEMO_ROOT_CLASS = "lg-live-demo";

export interface DemoHostOptions {
  /** The example's `tsxKey` — names the app in error output. */
  tsxKey: string;
  /** Language of the page the example sits on: the locale its strings use. */
  lang: string;
  /** `true` for the build-time render (`renderToString`), `false` for the
   *  client mount. */
  ssr: boolean;
  /** Receives a render / setup / event error of THIS example. Defaults to
   *  a console error named by the key. */
  onError?: (err: unknown, info: string) => void;
}

/** Build the app for one example. Resolves once the page locale is
 *  installed, so a caller can `renderToString(app)` or `app.mount(el)`
 *  right after awaiting. */
export async function createDemoHost(demo: Component, opts: DemoHostOptions): Promise<App> {
  await installDocsLocale(opts.lang);
  const tsxKey = opts.tsxKey;
  const Host = defineComponent({
    name: "LagrangeDemoHost",
    setup() {
      return () => h("div", { class: DEMO_ROOT_CLASS, "data-demo": tsxKey }, [h(demo)]);
    },
  });
  const app = opts.ssr ? createSSRApp(Host) : createApp(Host);
  // An example is a separate app: its errors cannot reach the shell's tree.
  // Name them, or a reader's console shows an anonymous stack the docs
  // author could not trace back to a fence. Vue calls its handler with
  // `(err, instance, info)`; the instance is not this factory's to expose.
  const report = opts.onError;
  app.config.errorHandler = (err, _instance, info) => {
    if (report) {
      report(err, info);
      return;
    }
    console.error(`docs demo ${tsxKey}: ${info}`, err);
  };
  return app;
}

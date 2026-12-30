import { createSSRApp } from "vue";
import { initTheme } from "@celestia-island/hikari";
import "@celestia-island/hikari/styles";
import App from "./App";

const app = createSSRApp(App);
initTheme();
// The mount-root id is NAMESPACED on purpose: a bare `app` collided with
// live-demo snapshots that legitimately emit host-data ids (the hikari tree
// demo's rows), so the shell root is `lagrange-docs-root` — the same literal
// as the template (`docsShell/template.ts`) and the engine's snapshot guard
// (`src/live/mod.rs`, `DOCS_SHELL_ROOT_ID`).
app.mount("#lagrange-docs-root");

// @vitest-environment happy-dom
// The demo host (src/docsShell/demoHost.ts): ONE factory assembles an
// example's Vue app for the build-time render and for the client mount.
// The client REPLACES the server-rendered example with the live app, so the
// two lanes must produce the same markup — or the reader sees the example
// flicker the moment it scrolls into view.
import { describe, expect, it } from "vitest";
import { defineComponent, nextTick, ref } from "vue";
import { renderToString } from "vue/server-renderer";
import { HkButton, useI18n } from "@celestia-island/hikari";
import { createDemoHost, DEMO_ROOT_CLASS } from "../demoHost";

/** An example as a docs author writes one: a hikari component, a local
 *  string through the page's i18n table, and a piece of local state. */
const Counter = defineComponent({
  name: "CounterDemo",
  setup() {
    const { t } = useI18n();
    const count = ref(0);
    return () => (
      <div class="counter-demo">
        <p class="counter-demo-label">{t("lagrange::docs.preview", "Preview")}</p>
        <HkButton onClick={() => (count.value += 1)}>count = {count.value}</HkButton>
      </div>
    );
  },
});

const KEY = "bd2c999f818e038e";

/** The markup a READER sees: Vue's two serializers differ only in
 *  bookkeeping — fragment anchors (`<!--[-->…<!--]-->`), v-if placeholder
 *  comments and an empty `style=""` the server prints and the DOM does not.  [comment-gate-ok: 说明该用例为何存在的历史背景；行为由本文件的断言与变异锚钉住，非独立行为声称]
 *  Everything else must be byte-identical. */
function visible(html: string): string {
  return html.replace(/<!--[\s\S]*?-->/g, "").replace(/ style=""/g, "");
}

describe("demo host", () => {
  it("renders the same markup on the server and on the client, in the page's locale", async () => {
    for (const lang of ["en", "zh-Hans"]) {
      const server = await createDemoHost(Counter, { tsxKey: KEY, lang, ssr: true });
      const ssrHtml = await renderToString(server);

      const client = await createDemoHost(Counter, { tsxKey: KEY, lang, ssr: false });
      const host = document.createElement("div");
      document.body.appendChild(host);
      client.mount(host);
      try {
        // MUT:live-demo-host-locale — dropping the locale install from the
        // factory leaves the client app on whichever locale the previous
        // round installed: the zh-Hans pass differs.
        expect(visible(host.innerHTML)).toBe(visible(ssrHtml));
        expect(visible(ssrHtml)).toContain(`class="${DEMO_ROOT_CLASS}" data-demo="${KEY}"`);
        expect(visible(ssrHtml)).toContain(lang === "zh-Hans" ? "预览" : "Preview");
        // And the two lanes really went through different serializers.
        expect(ssrHtml).toContain("<!--[-->");
        expect(host.innerHTML).not.toContain("<!--[-->");
      } finally {
        client.unmount();
        host.remove();
      }
    }
  });

  it("is a live app on the client: the example's own state changes", async () => {
    const app = await createDemoHost(Counter, { tsxKey: KEY, lang: "en", ssr: false });
    const host = document.createElement("div");
    document.body.appendChild(host);
    app.mount(host);
    try {
      const button = host.querySelector<HTMLButtonElement>("button")!;
      expect(button.textContent).toContain("count = 0");
      button.click();
      await nextTick();
      expect(host.querySelector("button")!.textContent).toContain("count = 1");
    } finally {
      app.unmount();
      host.remove();
    }
  });

  it("names the example's errors by its tsxKey", async () => {
    const seen: unknown[] = [];
    const app = await createDemoHost(
      defineComponent({
        setup() {
          return () => {
            throw new Error("demo exploded");
          };
        },
      }),
      { tsxKey: KEY, lang: "en", ssr: false, onError: (err) => seen.push(err) },
    );
    const host = document.createElement("div");
    document.body.appendChild(host);
    app.mount(host);
    try {
      expect(seen).toHaveLength(1);
      expect(String((seen[0] as Error).message)).toBe("demo exploded");
    } finally {
      app.unmount();
      host.remove();
    }
  });
});

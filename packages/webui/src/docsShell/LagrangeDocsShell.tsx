// The docs-site shell — the SAME hikari chrome the family's admin
// consoles wear (HkFaceShell + HkAdminHeader + HkSidebar/HkMenu), tuned
// for a static, account-free documentation site:
//
//   - header left wing: the site logo in HkAdminHeader's brand slot
//     (`brandSrc`, the zero-account branded face — no avatar, no
//     dropdown), followed by the page title;
//   - header right wing: the search, then the top-right language
//     button (a direct button, per the 2026-11-22 user direction — NOT
//     the legacy bottom-left selector) and the theme button, which opens
//     a chest-anatomy settings window without the section rail: an
//     HkAdaptiveDialog whose only content is HkThemePanelContent. The
//     search is an inline field on desktop and one icon button + bottom
//     sheet on mobile, so the end wing never overflows a phone (the
//     language button was cut off at the viewport edge, 2026-11-24);
//   - sidebar: the language's SUMMARY tree on HkMenu (variant=sidebar),
//     with the shell's rail collapse (expanded ↔ icon rail + hover
//     peek) persisted under lagrange's own storage namespace — the
//     library never persists it itself;
//   - footer: none. A static, account-free docs site has nothing to
//     report — no connection to show, no status to light — and on a
//     phone the band cost a sixth of the viewport (2026-11-24 user
//     direction: no indicator bottom-left, nothing bottom on demand).
//     The build stamp lives in each page's own content where it belongs.
//
// In-site navigation is soft: sidebar rows and locale picks ride the
// family soft-navigation context (hikari runtime) — the page swaps in
// place under the pipeline's fallback ladder; only redirect stubs and
// boot recovery touch location directly.
import { computed, defineComponent, Fragment, onMounted, ref, type PropType } from "vue";
import {
  HkAdaptiveDialog,
  HkAdminHeader,
  HkFaceShell,
  HkIconButton,
  HkLocalePickerPopup,
  HkMenu,
  HkSidebar,
  HkThemePanelContent,
  HkToast,
  provideMenuGroupState,
  useI18n,
  useChromeActionSize,
  useToast,
  type HkMenuItem,
} from "@celestia-island/hikari";
import { Languages, Moon } from "lucide-vue-next";
import type { DocsNavNode, DocsPageData } from "./types";
import { DocsSearchBox } from "./DocsSearchBox";
import DpiSliderBlock from "./DpiSliderBlock";
// The family soft-navigation entry (hikari) — the sidebar's go() and the
// locale picker ride the same pipeline as an intercepted click instead of
// `window.location.assign`.
import { navigateTo } from "@celestia-island/hikari/runtime";
import { docIconGlyph, docIconDotSolid, docIconDotHollow } from "./DocIcon";
import "./docsShell.scss";

const RAIL_STORAGE_KEY = "lagrange.docs.sidebar";

interface FaceShellHeaderSlot {
  compact: boolean;
  onOpenDrawer: () => void;
}

interface FaceShellSidebarSlot {
  collapsed: boolean;
  onNavigate: () => void;
  peeking?: boolean;
  inDrawer?: boolean;
}

/** SUMMARY tree → HkMenu items: sections become collapsible groups,
 * leaves become rows keyed by their language-relative href.
 *
 * Glyphs: a page's frontmatter `icon` (lucide name or URL) wins; without
 * one the dot language applies — SOLID dot for group rows, HOLLOW dot for
 * page rows — so the collapsed rail reads as a real table of contents
 * instead of a wall of label initials.
 *
 * Dots are MARKS: `iconNoScale` opts them out of the density flip's size
 * tween (hikari #1532) — a dot ballooning between densities reads as a
 * glitch, not motion. A page's own lucide/URL icon keeps the tween (an
 * illustration growing between densities is intentional motion). */
export function navToMenuItems(nav: DocsNavNode[]): HkMenuItem[] {
  return nav.map((node, i) => {
    const isGroup = node.children?.length;
    const icon = node.icon
      ? docIconGlyph(node.icon)
      : isGroup
        ? docIconDotSolid()
        : docIconDotHollow();
    return {
      key: node.href || `section:${i}:${node.title}`,
      label: node.title,
      icon,
      iconNoScale: !node.icon,
      // A page this language has not translated links to the default
      // language's copy. The reader should know before they click that the
      // page — and the whole shell — will switch language on them: the href
      // is root-absolute, so `go()` hands it to a full navigation.
      flag: node.fallback ? fallbackFlag(node.href) : undefined,
      children: node.children?.length ? navToMenuItems(node.children) : undefined,
    };
  });
}

/** The language code a fallback entry leads to, as the row's flag: the
 *  first path segment of its root-absolute href (`/en/guides/x.html` →
 *  `EN`). Upper-cased and clamped so a malformed href shows a short mark
 *  instead of a long one that squeezes the label. */
export function fallbackFlag(href: string): string {
  const segment = href.split("/").filter((part) => part !== "")[0] ?? "";
  const code = /^[a-zA-Z]{2,3}(-[a-zA-Z]{2,4})?$/.test(segment) ? segment : "";
  return code.toUpperCase().slice(0, 5);
}

/**
 * Language-picker options: every site language, mapped to this page's
 * copy when it exists and to that language's root otherwise (the root
 * is itself a negotiation stub, so the pick always lands somewhere real
 * — never a dead URL). Exported so the fallback has an executing test;
 * every page in today's docs tree happens to exist in all languages, so
 * the fallback branch is otherwise unreachable (PR #119 round 4, M14).
 */
export function buildLocaleOptions(
  langs: { code: string; label: string }[],
  locales: { code: string; url: string }[],
  base: string,
): { code: string; label: string; url: string }[] {
  const byCode = new Map(locales.map((l) => [l.code, l.url]));
  return langs.map((l) => ({
    code: l.code,
    label: l.label,
    url: byCode.get(l.code) ?? `${base}/${l.code}/`.replace(/\/{2,}/g, "/"),
  }));
}

export const LagrangeDocsShell = defineComponent({
  name: "LagrangeDocsShell",
  props: {
    page: { type: Object as PropType<DocsPageData>, required: true },
  },
  setup(props) {
    // The nav GROUP FOLD store lives at this setup, above HkFaceShell's
    // rail swap (the swap remounts each density fresh; the fold must
    // outlive it) — the same one-call contract chest's AdminLayout has.
    provideMenuGroupState();
    const { t } = useI18n();
    const chromeSize = useChromeActionSize();
    // The header's action size is viewport-derived, and the server has no
    // viewport — so SSR renders the desktop size. Binding the live value on
    // the FIRST client pass therefore mismatches, and Vue resolves an
    // attribute mismatch by KEEPING the server's value: the language and
    // theme buttons stayed 32px on a phone (correct 28px only after a
    // resize), while the search trigger — rendered after mount — showed
    // the true 28. One row, two sizes, at rest (round 15 of #124).
    // First pass = the server's value; after mount the whole row flips
    // together on a normal reactive update, and hydration stays clean.
    const mounted = ref(false);
    onMounted(() => {
      mounted.value = true;
    });
    const headerActionSize = computed<28 | 32>(() => (mounted.value ? chromeSize.value : 32));

    const page = computed(() => props.page);
    const site = computed(() => props.page.site);

    // ── sidebar rail persistence (lagrange's own namespace) ───────────
    const railStyle = ref<"expanded" | "rail">("expanded");
    if (typeof window !== "undefined") {
      const saved = window.localStorage.getItem(RAIL_STORAGE_KEY);
      if (saved === "rail" || saved === "expanded") railStyle.value = saved;
    }
    function onRailStyleChange(v: "expanded" | "rail") {
      railStyle.value = v;
      try {
        window.localStorage.setItem(RAIL_STORAGE_KEY, v);
      } catch {
        // Private-browsing storage refusal is not worth breaking nav over.
      }
    }

    // ── sidebar navigation: real page loads ───────────────────────────
    const menuItems = computed(() => navToMenuItems(page.value.nav));
    const activeKey = computed(() => page.value.path);
    function go(href: string) {
      // External, anchor and root-absolute hrefs ride the SUMMARY
      // verbatim (the same passthrough set absolute_href allows) — only
      // page paths get the language prefix.
      if (/^(https?:|mailto:|tel:|#|\/)/.test(href)) {
        window.location.assign(href);
        return;
      }
      const base = site.value.base;
      // Soft navigation (phase two): the client-side router fetches and
      // swaps in place; on any fetch/parse failure IT falls back to a full
      // navigation itself, so this call site stays a one-liner.
      void navigateTo(`${base}/${page.value.lang}/${href}`.replace(/\/{2,}/g, "/"));
    }
    function onSelect(key: string) {
      // Section headers carry synthetic keys; only leaf rows navigate.
      if (key.startsWith("section:")) return;
      go(key);
    }

    // ── top-right language button ─────────────────────────────────────
    const localeOpen = ref(false);
    const langButtonRef = ref<HTMLElement | null>(null);
    /** Languages this page exists in, plus the rest of the site's
     * languages routed to their index (a language with no translation
     * of THIS page still gets a reachable pick, never a dead one). */
    const localeOptions = computed(() =>
      buildLocaleOptions(site.value.langs, page.value.locales, site.value.base),
    );
    function onLocaleSelect(code: string) {
      const hit = localeOptions.value.find((l) => l.code === code);
      // Soft navigation: same shell, different locale tree — renderPage
      // re-installs the locale for the target language.
      if (hit) void navigateTo(hit.url);
      localeOpen.value = false;
    }

    // ── theme button → rail-less settings dialog (theme only) ────────
    const themeOpen = ref(false);
    // The sun-clock editor's applied toast (chest wiring): the panel's
    // `solarEditor` entry (hover ⋯ / right-click on the auto option)
    // opens hikari's built-in editor; `solar-applied` confirms it landed.
    const toast = useToast();

    return () => (
      <Fragment>
        <HkFaceShell
        sidebarCollapsible
        sidebarWidth="248px"
        sidebarRailStyle={railStyle.value}
        onUpdate:sidebarRailStyle={(v: string) => onRailStyleChange(v === "rail" ? "rail" : "expanded")}
        navTitle={t("lagrange::docs.navTitle", "Contents")}
        contentMode="document"
      >
        {{
          header: ({ compact, onOpenDrawer }: FaceShellHeaderSlot) => (
            <HkAdminHeader
              compact={compact}
              // Below the shell breakpoint the drawer is the ONLY nav surface,
              // and the branded face carries no avatar trigger to open it, so
              // the hamburger is the sole entry point (the docs plan rule).
              showHamburger={compact}
              onHamburger={() => onOpenDrawer()}
              avatarAction="menu"
              title={page.value.title}
              brandSrc={site.value.logo ?? undefined}
              brandAlt={site.value.title}
              actions={[
                <DocsSearchBox
                  key="search"
                  lang={page.value.lang}
                  site={site.value}
                  size={headerActionSize.value}
                />,
              ]}
              v-slots={{
                "theme-toggle": () => (
                  <span class="lagrange-docs-header-end">
                    <span ref={langButtonRef as any}>
                      <HkIconButton
                        size={headerActionSize.value}
                        variant="ghost"
                        aria-label={t("lagrange::docs.language", "Language")}
                        {...{ title: t("lagrange::docs.language", "Language") }}
                        onClick={() => {
                          localeOpen.value = !localeOpen.value;
                        }}
                      >
                        {{ icon: () => <Languages size={16} /> }}
                      </HkIconButton>
                    </span>
                    <HkIconButton
                      size={headerActionSize.value}
                      variant="ghost"
                      aria-label={t("lagrange::docs.theme", "Theme")}
                      {...{ title: t("lagrange::docs.theme", "Theme") }}
                      onClick={() => {
                        themeOpen.value = true;
                      }}
                    >
                      {{ icon: () => <Moon size={16} /> }}
                    </HkIconButton>
                    <HkLocalePickerPopup
                      open={localeOpen.value}
                      onUpdate:open={(v: boolean) => {
                        localeOpen.value = v;
                      }}
                      triggerRef={langButtonRef.value}
                      locales={localeOptions.value.map((l) => ({
                        code: l.code,
                        label: l.label,
                      }))}
                      currentLocale={page.value.lang}
                      t={(k: string) => t(k)}
                      onSelect={onLocaleSelect}
                    />
                    {/* The chest settings window's anatomy minus the
                     * section rail: one dialog, one pane, theme only —
                     * with the SAME batteries the chest host wires:
                     * the sun-clock entry on the auto option
                     * (`solarEditor`, hover ⋯ + right-click → the
                     * built-in HkSolarLocationEditor, 2026-11-25 user
                     * direction "直接可以引用的") and the DPI block in
                     * the mode-extra strip (copied from chest's
                     * DpiSliderBlock). The slots ride v-slots — the JSX
                     * plugin compiles a non-identifier children object
                     * into the DEFAULT slot without the runtime isSlot
                     * dispatch, so a children-position slots bag makes
                     * `slots["mode-extra"]` silently miss (the chest
                     * lesson, DesktopSettingsDialog v-slots note). */}
                    <HkAdaptiveDialog
                      modelValue={themeOpen.value}
                      title={t("lagrange::docs.theme", "Theme")}
                      onUpdate:modelValue={(v: boolean) => {
                        themeOpen.value = v;
                      }}
                    >
                      <HkThemePanelContent
                        solarEditor
                        onSolar-applied={() => {
                          toast.success(t("lagrange::docs.themeSaved", "Theme settings saved"));
                        }}
                        v-slots={{
                          "mode-extra": () => (
                            <div class="lagrange-docs-mode-extra">
                              <DpiSliderBlock />
                            </div>
                          ),
                        }}
                      />
                    </HkAdaptiveDialog>
                  </span>
                ),
              }}
            />
          ),
          sidebar: ({ collapsed, inDrawer }: FaceShellSidebarSlot) => (
            <HkSidebar width={inDrawer ? "100%" : "248px"} collapsed={collapsed}>
              {{
                default: () => (
                  <HkMenu
                    variant="sidebar"
                    open={true}
                    items={menuItems.value}
                    activeKey={activeKey.value}
                    // "all" keeps the table-of-contents default every site
                    // had; "auto" (a 200+-row component index) opens only
                    // the chain of groups holding the active row, and the
                    // reader's own folds stick.
                    defaultExpandGroups={site.value.sidebarExpand !== "auto"}
                    collapsed={collapsed}
                    title={t("lagrange::docs.navTitle", "Contents")}
                    onSelect={onSelect}
                  />
                ),
              }}
            </HkSidebar>
          ),
          content: () => (
            <article class="lagrange-docs-content">
              {/* renderMode html: the build's pre-rendered body (the
               * no-JS baseline keeps every lagrange build-time feature);
               * markdown mode is the hikari/tairitsu renderer lane and
               * arrives with its upstream SSR seed. */}
              {/* `hk-selectable`: hikari's selection policy denies a drag
               * selection at the root and whitelists content back in. The
               * body IS content — without the hook a reader could neither
               * select a code sample nor copy it from the context menu
               * (docs.celestia.world, 2026-11-27). */}
              <div class="lagrange-docs-body hk-selectable" innerHTML={page.value.html} />
            </article>
          ),
        }}
        </HkFaceShell>
        {/* The family toast stack. Without a mounted `<HkToast>` every
         * push — the solar-applied confirmation above, and (since
         * hikari 0.55.514) every copy button's success/failure toast —
         * was a blind write into the store: this host is what renders
         * it (chest's AppShell wires the same pair). It teleports to
         * the family overlay root, so its position in this tree is
         * irrelevant to where it paints. */}
        <HkToast />
      </Fragment>
    );
  },
});

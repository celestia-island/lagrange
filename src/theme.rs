//! The docs shell's component stylesheet — `--hi-*` tokens bridged onto
//! hikari's own, plus the sheets for the component classes lagrange's
//! rendered body HTML carries. The SCSS lives in the webui package
//! (`packages/webui/src/docsShell/*.scss`, vite-packed); what this module
//! adds is the token bridge and the sheet assembly.

/// CSS for the component markup lagrange's body HTML carries (Tag, Spinner,
/// the segmented tabs and the IconButton — hikari's; the code-highlight card
/// and the link — lagrange's own). tairitsu SSR does not
/// auto-inject component styles, so without this every `hi-*` class rendered
/// unstyled — most visibly code blocks collapsing into a header plus bare
/// line numbers. `register_available` covers the built-in groups; the four
/// hikari sheets the body needs are registered explicitly rather than
/// pulling the whole registry, and so are lagrange's own two: the
/// code-highlight card and the link, carried locally since hikari 0.6.6
/// retired both (`code_highlight`, `link`). Output is sorted by component
/// name so builds are reproducible.
/// The COMPONENT sheets the webui lane actually emits markup for.
///
/// Narrower than the library's `register_available()` set on purpose:
/// that one also pulls the card / drawer / modal / table sheets (a full
/// console's page chrome), which the docs shell neither emits nor needs —
/// 270KB of dead rules. The classes below are the ones the renderer's
/// body HTML carries (tags, links, code-highlight scaffolding).
fn webui_component_css() -> String {
    use hikari_components::styled::StyleRegistry;
    use hikari_components::StyledComponent as _;

    let mut registry = StyleRegistry::default();
    // Lagrange's own sheets, under the registry names the retired hikari
    // components used — the bundle keeps its shape and its sorted order.
    crate::link::LinkComponent::register(&mut registry);
    crate::code_highlight::CodeHighlightComponent::register(&mut registry);
    // The diagram cards' copy control carries the family's ghost IconButton
    // classes (`hk-icon-button*`) — its sheet must ship or the button is an
    // unstyled default box again.
    hikari_components::basic::icon_button::IconButtonComponent::register(&mut registry);
    // SSR preview placeholders use the same centered Spinner as the Vue board.
    hikari_components::feedback::spinner::SpinnerComponent::register(&mut registry);
    // The pane switch is the family's segmented control (the Rust SSR form of
    // HkTabs) — without its sheet the pill renders as bare buttons.
    hikari_components::navigation::segmented_tabs::SegmentedTabsComponent::register(&mut registry);
    // `.hk-tag` chips (inline code spans, frontmatter tags).
    hikari_components::display::tag::TagComponent::register(&mut registry);

    let all = registry.get_all();
    let mut names: Vec<&'static str> = all.keys().copied().collect();
    names.sort_unstable();
    let css = names.iter().map(|n| all[n]).collect::<Vec<_>>().join("\n");
    // No `hi-` alias pass: the renderer emits the LIBRARY's own classes now
    // (code blocks and the diagram card are real component calls), so an alias
    // would only duplicate rules nothing matches.
    css
}

/// The bridge the **hikari webui lane** needs, and only that.
///
/// A whole-page stylesheet's `:root`, `body` and `.content` rules fight
/// a real hikari shell when both are loaded (PR #119 round 6, measured in
/// Chrome: the shell sized to content and light mode went illegible) — so
/// this is the component half alone: `--hi-*` mapped onto **hikari's own**
/// tokens (so `hi-*` markup follows the live theme instead of a second
/// palette) plus the sheets for the classes lagrange's renderer emits.
pub fn build_webui_css() -> String {
    format!("{WEBUI_HIKARI_VARS}\n{}", webui_component_css())
}

/// `--hi-*` → hikari `--color-*` (triplets). No page-global rules.
const WEBUI_HIKARI_VARS: &str = r#":root {
--hi-radius-sm: var(--radius-sm, 4px); --hi-radius-md: var(--radius-md, 8px);
--hi-radius-lg: var(--radius-lg, 12px); --hi-radius-full: 9999px;
--hi-blur-sm: 8px; --hi-blur-md: 16px;
--hi-ease-out-expo: cubic-bezier(.16, 1, .3, 1);
--hi-z-modal: 1000; --hi-z-toast: 9999; --hi-z-tooltip: 10000;
--hi-scroll-size: 8px; --hi-scroll-thumb: 4px;
--hi-color-primary: rgb(var(--color-primary));
--hi-color-primary-glow: rgb(var(--color-primary) / 35%);
--hi-color-bg-container: rgb(var(--color-surface));
--hi-color-bg-elevated: rgb(var(--color-surface));
--hi-color-border: rgb(var(--color-border) / 40%);
--hi-surface: rgb(var(--color-surface));
--hi-border: rgb(var(--color-border) / 40%);
--hi-color-text-primary: rgb(var(--color-text));
--hi-color-text-secondary: rgb(var(--color-muted));
--hi-color-text-tertiary: rgb(var(--color-muted));
--hi-color-info: rgb(var(--color-primary));
--hi-color-success: rgb(var(--color-success));
--hi-color-warning: rgb(var(--color-warning));
--hi-color-danger: rgb(var(--color-error));
}
.hi-scroll-container { overflow: auto; scrollbar-width: none; }
"#;

#[cfg(test)]
mod tests {
    use super::*;

    /// Both sheets carry the COMPONENTS' own rules. The `hi-` alias bridge is
    /// gone with the hand-written markup it existed for: the renderer emits
    /// the library's classes (real component calls), so an alias would only
    /// duplicate rules nothing matches.
    ///
    /// MUT: unregistering CodeHighlight, Link or IconButton in the builder
    /// leaves that component unstyled — the assertions below never pass then.
    #[test]
    fn sheets_carry_the_component_rules_they_render() {
        let css = build_webui_css();
        {
            for needle in [
                ".hk-code-highlight-code",
                ".hk-code-highlight-content",
                ".hk-code-highlight-copy",
                ".hk-link",
                ".hk-icon-button-ghost",
                ".hk-spinner-centered",
                ".hk-tabs-list",
            ] {
                assert!(
                    css.contains(needle),
                    "sheet is missing {needle} (a component is unregistered)"
                );
            }
            assert!(
                !css.contains(".hi-code-highlight-content {"),
                "sheet still emits the retired hi- alias"
            );
        }
    }

    /// The shell's sheet is the COMPONENT half only — a whole-page
    /// stylesheet's global rules must never ride along (round 6's S1).
    #[test]
    fn webui_sheet_is_component_scoped_only() {
        let css = build_webui_css();
        assert!(css.starts_with(":root"), "the token bridge leads");
        assert!(
            css.contains("--hi-color-primary: rgb(var(--color-primary))"),
            "the bridge maps onto hikari's tokens"
        );
        assert!(
            css.contains(".hk-code-highlight-code"),
            "the component rule is present"
        );
        assert!(!css.contains(".lg-topbar"), "no whole-page chrome rules");
        assert!(!css.contains("body {"), "no page-global rules");
        assert!(
            !css.contains(".content {"),
            "no whole-page content column rules"
        );
    }

    /// MUT:smooth-nav-transitions — both lanes must carry the
    /// cross-document View Transitions opt-in (the smooth in-site
    /// navigation: Chromium 126+/Safari 18.2+ keep the old page alive while
    /// the new one renders and cross-fade, killing the white flash) and the
    /// reduced-motion opt-out (the default cross-fade is still motion).
    /// The shell's stylesheet is vite-packed from
    /// packages/webui/src/docsShell/docsShell.scss — this leg reads that
    /// source file (a presence pin; the browser behavior itself is verified
    /// live on the deployed sites).
    #[test]
    fn the_shell_sheet_carries_the_view_transition_opt_in() {
        let scss = std::fs::read_to_string(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/packages/webui/src/docsShell/docsShell.scss"
        ))
        .expect("webui shell stylesheet missing from the tree");
        assert!(
            scss.contains("@view-transition") && scss.contains("navigation: auto"),
            "webui shell stylesheet lost the @view-transition opt-in"
        );
        assert!(
            scss.contains("::view-transition-group(*)"),
            "webui shell stylesheet lost the reduced-motion opt-out"
        );
    }
}

//! Lagrange's own code-highlight card: the chrome around a block of source
//! — the header label, the copy control, the line-number gutter and the
//! `pre`/`code` body.
//!
//! Highlighting is not the card's job: `render` hands lagrange's syntect
//! markup over through `code_html` and the card injects it, so the token
//! spans survive. A plain-text `code` is the fallback.
//!
//! # Why this is local
//!
//! The card used to be hikari's `production::code_highlight`, and
//! its sheet came from hikari's registry. hikari #1859 (`d023dc3a`, released
//! in 0.6.6) retired it on the ground that nothing called it — true inside
//! hikari, false here: `render` renders every fenced block, every diagram
//! card's source pane and every live demo's source pane through it. hikari
//! had not released between the removal and 0.6.6, so lagrange kept
//! compiling 0.6.5 and only failed once the registry moved. The owner's
//! ruling (2026-12-13): lagrange carries the card, hikari keeps the
//! retirement.
//!
//! This is that card at its last upstream revision, cut down to the props
//! lagrange passes. The wire is the old one class for class and byte for
//! byte, and `CodeHighlightComponent::styles` is the old sheet rule for
//! rule, so no page's markup or paint moves under the handover.
//!
//! # The copy control
//!
//! The old card's own click handler was wasm-only (wasm-bindgen plus
//! hikari's toast store), and lagrange only ever server-renders the card:
//! SSR emits no event handlers, so on every lagrange page the button was
//! already inert and the docs shell's delegated handler did the copying.
//! That handler (`installCodeCopy` in `packages/webui/src/docsShell/docsMain.ts`)
//! keys on this markup — `.hk-code-highlight-actions .hk-icon-button` inside
//! `.hk-code-highlight`, payload `pre code` — and runs the copy through
//! hikari's `useClipboardWithToast`, so the "copied" / failure toast is the
//! family's own. This card therefore binds nothing: it renders the control
//! that handler binds to. Its accessible name is the no-JS fallback
//! (`hikari.code.copy` — hikari's catalog never carried the key, so the
//! English fallback is what the old card rendered too) and the shell
//! re-labels it from the page locale.

use hikari_components::basic::{IconButton, IconButtonProps, IconButtonSize, IconButtonVariant};
use hikari_components::prelude::MdiIcon;
use hikari_components::styled::StyledComponent;
use hikari_i18n::t;
use tairitsu_vdom::{el, txt, VElement, VNode};

/// The card's root class. The trailing space is the old component's own
/// wire: hikari's `ClassesBuilder` joined the component class and the
/// (always empty, here) host class slot with a space, so every page lagrange
/// ever built carries `class="hk-code-highlight "`. Kept byte for byte so
/// the handover changes no deployed markup; the same selectors match.
const CONTAINER_CLASS: &str = "hk-code-highlight ";

/// The `data-palette` value. The old card's default palette (TokyoNight)
/// selects the syntax-color variables the sheet defines; lagrange never
/// chose another, so the attribute is pinned to what it always rendered.
const DATA_PALETTE: &str = "tokyonight";

/// What lagrange passes to the card. The field names are the old component's,
/// so the call sites in `render` are unchanged apart from their `use` line.
#[derive(Debug, Clone)]
pub struct CodeHighlightProps {
    /// Language token: the header's label unless `label` is set, and the
    /// `language-<lang>` class a highlighter keys off.
    pub language: String,
    /// Custom header label replacing the raw language token.
    pub label: Option<String>,
    /// The plain source — what the gutter counts lines from, and the body
    /// when no `code_html` is given.
    pub code: String,
    /// Already-highlighted markup, which wins over `code`. Trusted content
    /// only: it is injected as HTML.
    pub code_html: Option<String>,
    /// Render the card's own header (label and copy control). An embedded
    /// pane turns it off — the outer card owns the only header.
    pub show_header: bool,
    /// Standalone cards keep their border/radius/shadow; an embedded pane
    /// passes `false` so the outer card owns the only frame.
    pub framed: bool,
    /// Render the copy control. It is header-scoped: nothing without
    /// `show_header`.
    pub copyable: bool,
    /// The copy control's face: the family's `IconButton` instead of the
    /// text button.
    pub copy_as_icon: bool,
    /// Icon size for the `copy_as_icon` face.
    pub copy_icon_size: IconButtonSize,
}

impl Default for CodeHighlightProps {
    fn default() -> Self {
        Self {
            language: String::new(),
            label: None,
            code: String::new(),
            code_html: None,
            show_header: true,
            framed: true,
            copyable: true,
            copy_as_icon: false,
            copy_icon_size: IconButtonSize::S28,
        }
    }
}

/// Render the card. The name stays the old component's (non-snake-case) so
/// the call sites read as they did.
#[allow(non_snake_case)]
pub fn CodeHighlight(props: CodeHighlightProps) -> VNode {
    let line_count = props.code.lines().count();
    let language_class = format!("language-{}", props.language);
    // `label` wins over the raw language token.
    let label_text = props.label.unwrap_or_else(|| props.language.clone());
    let framed_attr = if props.framed { "true" } else { "false" };

    // The copy control's face is CONSTANT (the write result is the shell's
    // toast — see the module note), and the control is the family's
    // IconButton or a text button, exactly as the old card rendered it.
    let copy_control: Option<VNode> = if !props.copyable {
        None
    } else if props.copy_as_icon {
        let label = t("hikari.code.copy", "Copy");
        Some(IconButton(IconButtonProps {
            icon: Some(MdiIcon::ContentCopy),
            variant: IconButtonVariant::Ghost,
            size: props.copy_icon_size,
            aria_label: Some(label.clone()),
            title: Some(label),
            ..Default::default()
        }))
    } else {
        let label = t("hikari.code.copy", "Copy");
        Some(VNode::Element(Box::new(
            el("button")
                .class("hk-code-highlight-copy")
                .child(txt(&label))
                .attr("aria-label", label.clone())
                .attr("title", label),
        )))
    };

    let header = props.show_header.then(|| {
        let mut actions = el("div").class("hk-code-highlight-actions");
        if let Some(control) = copy_control {
            actions = actions.child(control);
        }
        VNode::Element(Box::new(
            el("div")
                .class("hk-code-highlight-header")
                .child(VNode::Element(Box::new(
                    el("div")
                        .class("hk-code-highlight-language hk-code-highlight-label")
                        .child(txt(&label_text)),
                )))
                .child(VNode::Element(Box::new(actions))),
        ))
    });

    // The gutter counts the plain source, one row per line.
    let gutter = el("div").class("hk-code-highlight-line-numbers").children(
        (1..=line_count)
            .map(|i| {
                VNode::Element(Box::new(
                    el("div")
                        .class("hk-code-highlight-line-number")
                        .child(txt(&i.to_string())),
                ))
            })
            .collect(),
    );

    // Pre-highlighted markup wins: the host's spans are kept, not lost to a
    // plain-text path.
    let body = match props.code_html {
        Some(html) => VNode::Element(Box::new(VElement::new("span").dangerous_inner_html(html))),
        None => txt(&props.code),
    };

    let mut container = el("div")
        .class(CONTAINER_CLASS)
        .attr("data-palette", DATA_PALETTE)
        .attr("data-framed", framed_attr);
    if let Some(header) = header {
        container = container.child(header);
    }
    VNode::Element(Box::new(
        container.child(VNode::Element(Box::new(
            el("div")
                .class("hk-code-highlight-content")
                .child(VNode::Element(Box::new(gutter)))
                .child(VNode::Element(Box::new(
                    el("pre")
                        .class("hk-code-highlight-code")
                        .child(VNode::Element(Box::new(
                            el("code").class(language_class).child(body),
                        ))),
                ))),
        ))),
    ))
}

/// The card's stylesheet for the docs shell's component registry.
pub struct CodeHighlightComponent;

impl StyledComponent for CodeHighlightComponent {
    /// The old component's sheet, rule for rule: pure CSS over `var(--…)`
    /// tokens — the chrome, the six syntax palettes' variables, and the
    /// token → variable mapping lagrange's syntect classes (`comment`,
    /// `keyword`, `string`, …) are colored through. No compiler, no
    /// partials: the bytes are the old literal's, indentation included.
    fn styles() -> &'static str {
        STYLES
    }

    fn name() -> &'static str {
        "code-highlight"
    }
}

const STYLES: &str = r#"
.hk-code-highlight {
    background-color: var(--hi-color-bg-container, #ffffff);
    border: 1px solid var(--hi-color-border, #e2e8f0);
    border-radius: var(--radius-md, 8px);
    overflow: hidden;
    box-shadow: 0 2px 8px rgba(0, 0, 0, 0.1);
}

.hk-code-highlight[data-framed="false"] {
    border: 0;
    border-radius: 0;
    box-shadow: none;
}

.hk-code-highlight-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 0.75rem 1rem;
    background-color: var(--hi-color-bg-elevated, #f6f8fa);
    border-bottom: 1px solid var(--hi-color-border, #e2e8f0);
}

.hk-code-highlight-language {
    font-size: 0.75rem;
    font-weight: 600;
    color: var(--hi-color-primary, #3b82f6);
    text-transform: uppercase;
    letter-spacing: 0.05em;
}

.hk-code-highlight-copy {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 0.375rem;
    padding: 0.375rem 0.75rem;
    font-size: 0.75rem;
    background-color: transparent;
    border: 1px solid var(--hi-color-border, #e2e8f0);
    border-radius: var(--radius-sm, 4px);
    color: var(--hi-color-text-secondary, #64748b);
    cursor: pointer;
    transition: all 0.2s ease;
}

.hk-code-highlight-copy svg {
    display: block;
}

.hk-code-highlight-copy:hover {
    background-color: var(--hi-color-primary, #3b82f6);
    color: var(--hi-color-text-on-solid, #ffffff);
    border-color: var(--hi-color-primary, #3b82f6);
    box-shadow: 0 0 8px var(--hi-color-primary-glow, rgba(127, 127, 127, 0.35));
}

/* Icon-only copy buttons (host-composed face extensions; the component's
   own button is a text button and never swaps its face on copy). */
.hk-code-highlight-copy-icon {
    display: inline-flex;
}

/* Header slots (2026-11-28): the RIGHT cluster holds host actions plus this
   card's own copy control, in that order — so the card's control sits
   closest to the corner, the family's header-action convention. The LEFT
   cluster takes a host label plus any extra marks. */
.hk-code-highlight-actions {
    display: inline-flex;
    align-items: center;
    gap: 0.5rem;
    flex-shrink: 0;
}

.hk-code-highlight-label {
    display: inline-flex;
    align-items: center;
    gap: 0.5rem;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.hk-code-highlight-content {
    display: flex;
    background-color: var(--hi-color-bg-container, #ffffff);
}

.hk-code-highlight-line-numbers {
    flex-shrink: 0;
    padding: 1rem 0.5rem;
    background-color: var(--hi-color-bg-elevated, #f6f8fa);
    border-right: 1px solid var(--hi-color-border, #e2e8f0);
    text-align: right;
    user-select: none;
}

.hk-code-highlight-line-number {
    font-family: ui-monospace, 'SF Mono', Menlo, Consolas, 'DejaVu Sans Mono', 'Liberation Mono', 'PingFang SC', 'Microsoft YaHei', 'Noto Sans CJK SC', monospace;
    font-size: 0.875rem;
    line-height: 1.6;
    color: var(--hi-color-text-tertiary, #94a3b8);
}

/* margin: 0 — the UA `pre { margin-block: 1em }` otherwise pushes the code
   column half a line below the line-number gutter in the flex row.
   font metrics must also be pinned here, not only on `code`: the pre's own
   strut (inherited family/size/line-height, e.g. body sans at 1.65) both
   stretches every line box and shifts its baseline, drifting code away
   from the gutter numbers. */
.hk-code-highlight-code {
    flex: 1;
    margin: 0;
    padding: 1rem;
    overflow-x: auto;
    background-color: transparent;
    border: none;
    font-family: ui-monospace, 'SF Mono', Menlo, Consolas, 'DejaVu Sans Mono', 'Liberation Mono', 'PingFang SC', 'Microsoft YaHei', 'Noto Sans CJK SC', monospace;
    font-size: 0.875rem;
    line-height: 1.6;
}

.hk-code-highlight-code code {
    font-family: ui-monospace, 'SF Mono', Menlo, Consolas, 'DejaVu Sans Mono', 'Liberation Mono', 'PingFang SC', 'Microsoft YaHei', 'Noto Sans CJK SC', monospace;
    font-size: 0.875rem;
    line-height: 1.6;
    color: var(--hi-color-text-primary, #1f2328);
}

/* Syntax highlighting — palette-driven CSS variables.
   Each palette (TokyoNight, Catppuccin, Gruvbox, Nord, OneDark, GitHub Light)
   defines its own set of --code-syntax-* variables via [data-palette="..."].
   Users can override any variable or add custom palettes in their site CSS. */

/* Default palette: TokyoNight (applies when no data-palette is set) */
:root {
--code-syntax-comment:#565f89;--code-syntax-string:#9ece6a;--code-syntax-keyword:#bb9af7;
--code-syntax-function:#7aa2f7;--code-syntax-type:#2ac3de;--code-syntax-constant:#ff9e64;
--code-syntax-operator:#89ddff;--code-syntax-punctuation:#c0caf5;--code-syntax-tag:#f7768e;
--code-syntax-attribute:#bb9af7;--code-syntax-number:#ff9e64;--code-syntax-regexp:#b4f9f8;
}

/* Palette definitions */
[data-palette="tokyonight"]{
--code-syntax-comment:#565f89;--code-syntax-string:#9ece6a;--code-syntax-keyword:#bb9af7;
--code-syntax-function:#7aa2f7;--code-syntax-type:#2ac3de;--code-syntax-constant:#ff9e64;
--code-syntax-operator:#89ddff;--code-syntax-punctuation:#c0caf5;--code-syntax-tag:#f7768e;
--code-syntax-attribute:#bb9af7;--code-syntax-number:#ff9e64;--code-syntax-regexp:#b4f9f8;
}
[data-palette="catppuccin"]{
--code-syntax-comment:#6c7086;--code-syntax-string:#a6e3a1;--code-syntax-keyword:#cba6f7;
--code-syntax-function:#89b4fa;--code-syntax-type:#89dceb;--code-syntax-constant:#fab387;
--code-syntax-operator:#94e2d5;--code-syntax-punctuation:#cdd6f4;--code-syntax-tag:#f38ba8;
--code-syntax-attribute:#cba6f7;--code-syntax-number:#fab387;--code-syntax-regexp:#f5c2e7;
}
[data-palette="gruvbox"]{
--code-syntax-comment:#928374;--code-syntax-string:#b8bb26;--code-syntax-keyword:#d3869b;
--code-syntax-function:#fabd2f;--code-syntax-type:#83a598;--code-syntax-constant:#fe8019;
--code-syntax-operator:#8ec07c;--code-syntax-punctuation:#ebdbb2;--code-syntax-tag:#fb4934;
--code-syntax-attribute:#d3869b;--code-syntax-number:#d3869b;--code-syntax-regexp:#fe8019;
}
[data-palette="nord"]{
--code-syntax-comment:#616e88;--code-syntax-string:#a3be8c;--code-syntax-keyword:#81a1c1;
--code-syntax-function:#88c0d0;--code-syntax-type:#8fbcbb;--code-syntax-constant:#d08770;
--code-syntax-operator:#81a1c1;--code-syntax-punctuation:#e5e9f0;--code-syntax-tag:#bf616a;
--code-syntax-attribute:#b48ead;--code-syntax-number:#b48ead;--code-syntax-regexp:#ebcb8b;
}
[data-palette="onedark"]{
--code-syntax-comment:#7f848e;--code-syntax-string:#98c379;--code-syntax-keyword:#c678dd;
--code-syntax-function:#61afef;--code-syntax-type:#56b6c2;--code-syntax-constant:#d19a66;
--code-syntax-operator:#56b6c2;--code-syntax-punctuation:#abb2bf;--code-syntax-tag:#e06c75;
--code-syntax-attribute:#d19a66;--code-syntax-number:#d19a66;--code-syntax-regexp:#98c379;
}
[data-palette="github-light"]{
--code-syntax-comment:#6a737d;--code-syntax-string:#032f62;--code-syntax-keyword:#d73a49;
--code-syntax-function:#6f42c1;--code-syntax-type:#22863a;--code-syntax-constant:#005cc5;
--code-syntax-operator:#d73a49;--code-syntax-punctuation:#24292e;--code-syntax-tag:#22863a;
--code-syntax-attribute:#6f42c1;--code-syntax-number:#005cc5;--code-syntax-regexp:#032f62;
}

/* Syntax token → CSS variable mapping.
   Works with both Prism.js (.token-*) and syntect (.comment, .keyword, etc.)
   token class names. */
.token-comment, .token-prolog, .token-doctype, .token-cdata,
.comment {
    color: var(--code-syntax-comment);
    font-style: italic;
}

.token-punctuation, .punctuation {
    color: var(--code-syntax-punctuation);
}

.token-property, .token-tag, .token.boolean, .token.number,
.token.constant, .token.symbol,
.tag, .number, .numeric, .constant {
    color: var(--code-syntax-constant);
}

.token-selector, .token.attr-name, .token.string, .token.char,
.token.builtin, .token.inserted,
.string {
    color: var(--code-syntax-string);
}

.token-operator, .token-entity, .token.url,
.language-css .token.string, .style .token.string,
.operator {
    color: var(--code-syntax-operator);
}

.token-atrule, .token.attr-value, .token.keyword,
.keyword, .storage, .annotation {
    color: var(--code-syntax-keyword);
}

.token-function, .token.class-name,
.function {
    color: var(--code-syntax-function);
}

.token-regex, .token.important, .token.variable,
.entity, .type {
    color: var(--code-syntax-type);
}

.token-attribute-name, .attribute-name, .property {
    color: var(--code-syntax-attribute);
}

.token-deleted {
    color: var(--code-syntax-tag);
}

.support, .meta, .variable {
    color: var(--code-syntax-function);
}

.label {
    color: var(--code-syntax-constant);
}
"#;

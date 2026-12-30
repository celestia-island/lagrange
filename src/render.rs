//! HTML rendering: convert the markdown AST into hikari component VNodes.
//!
//! The majority of the hikari component library is exercised here — each
//! markdown AST node maps to one or more hikari components, producing
//! consistent styled output across the entire documentation site.

use crate::code_highlight::{CodeHighlight, CodeHighlightProps};
use crate::highlight;
use crate::link::{Link, LinkProps};
use hikari_components::basic::{IconButton, IconButtonProps, IconButtonSize, IconButtonVariant};
use hikari_components::display::{Tag, TagProps, TagVariant};
use hikari_components::feedback::{Spinner, SpinnerProps, SpinnerSize};
use hikari_components::layout::divider::{DividerOrientation, DividerVariant};
use hikari_components::layout::{Divider, DividerProps};
use hikari_components::navigation::{SegmentedTabOption, SegmentedTabs, SegmentedTabsProps};
use tairitsu_vdom::{el, txt, VNode};

use crate::live::{self, LiveHtml, LiveLang};
use crate::markdown::{Block, DiagramKind, Inline, SpannedBlock};

// ── public API ────────────────────────────────────────────────────────────

/// Render bare blocks with no compiled live demos behind them: a Rust card
/// says its preview is unavailable, a TSX card carries its no-JS fallback.
/// The test / direct-library-use entry; the site build goes through
/// [`render_to_html_with_live`].
pub fn render_to_html(blocks: &[Block]) -> String {
    let live_html = LiveHtml::new();
    let mut heading_ids = lagrange_content::AnchorAllocator::for_page();
    render_seq(
        blocks.iter().map(|block| (block, None)),
        &live_html,
        &mut heading_ids,
    )
    .render_to_html()
}

/// Render a page's blocks with the snapshots [`live::compile`] produced, keyed
/// by Rust fence body.
pub fn render_to_html_with_live(blocks: &[SpannedBlock], live_html: &LiveHtml) -> String {
    // Render blocks directly — NO hikari layout wrapping. The document body
    // is a plain content flow; lagrange's own .content CSS controls width,
    // margins, and padding. Hikari layout components (Container/Grid/Row/Col/
    // Card) impose grid-column and max-width constraints that squeeze the
    // content into a narrow column — they're for app UI, not documentation.
    let mut heading_ids = lagrange_content::AnchorAllocator::for_page();
    render_spanned(blocks, live_html, &mut heading_ids).render_to_html()
}

// ── block rendering ───────────────────────────────────────────────────────

/// Render one list of sibling blocks, each with the line it starts on when the
/// parser kept it.
///
/// This is where two adjacent hikari fences become one demo card. The walk
/// runs the same pairing cursor the manifest does ([`live::collect_demos`]),
/// so a card in the body and an entry in `docs-manifest.json` cannot disagree
/// about what a demo is or which TSX bodies a page uses.
///
/// It is also where two adjacent PLAIN fences — one ```tsx, one ```rust,
/// nothing between them but blank lines — become one code card
/// ([`render_code_pair_card`]). The adjacency rule is the live pairing's:
/// consecutive siblings; a blank line makes no block, a paragraph does.
fn render_seq<'a>(
    blocks: impl Iterator<Item = (&'a Block, Option<usize>)>,
    live_html: &LiveHtml,
    heading_ids: &mut lagrange_content::AnchorAllocator,
) -> VNode {
    let blocks: Vec<_> = blocks.collect();
    let mut out: Vec<VNode> = Vec::new();
    let mut pairing = live::Pairing::default();
    let mut index = 0;
    while index < blocks.len() {
        let (block, line) = blocks[index];
        if let Some(fence) = live::fence_of(block, line) {
            if let Some(done) = pairing.feed(fence) {
                out.push(render_live_card(done, live_html));
            }
            index += 1;
            continue;
        }
        // Anything that is not a fence ends the run of adjacent fences.
        if let Some(done) = pairing.flush() {
            out.push(render_live_card(done, live_html));
        }
        // A plain fence whose NEXT sibling is the other language renders as
        // ONE code card; a lone fence (or a same-language neighbour) keeps
        // today's plain card. A one-step lookahead is the whole cursor: the
        // pair is the two consecutive siblings, so tsx+rust+tsx merges the
        // first two and leaves the third lone — the live pairing's shape.
        if let Some(lang) = pairable_lang(block) {
            if let Some((next_block, _)) = blocks.get(index + 1) {
                if pairable_lang(next_block).is_some_and(|next| next != lang) {
                    let (
                        Block::CodeBlock { code: first, .. },
                        Block::CodeBlock { code: second, .. },
                    ) = (block, next_block)
                    else {
                        unreachable!("a pairable block is a plain code block");
                    };
                    let (tsx, rust) = match lang {
                        // Panes come in a fixed order — TSX first — whatever
                        // order the fences were written in, so both spellings
                        // of one pair are one DOM (the live card's rule).
                        LiveLang::Tsx => (first.as_str(), second.as_str()),
                        LiveLang::Rust => (second.as_str(), first.as_str()),
                    };
                    out.push(render_code_pair_card(tsx, rust));
                    index += 2;
                    continue;
                }
            }
        }
        out.push(render_block(block, live_html, heading_ids));
        index += 1;
    }
    if let Some(done) = pairing.flush() {
        out.push(render_live_card(done, live_html));
    }
    VNode::Fragment(out)
}

/// The plain fence languages a code-pair card accepts: exactly ```tsx and
/// ```rust. A ````hikari```` fence is a live component (never a plain code
/// block here), and any other language ends the run like any other block.
fn pairable_lang(block: &Block) -> Option<LiveLang> {
    match block {
        Block::CodeBlock {
            lang: Some(lang), ..
        } => match lang.as_str() {
            "tsx" => Some(LiveLang::Tsx),
            "rust" => Some(LiveLang::Rust),
            _ => None,
        },
        _ => None,
    }
}

/// [`render_seq`] over parser output (every block with its file line).
fn render_spanned(
    blocks: &[SpannedBlock],
    live_html: &LiveHtml,
    heading_ids: &mut lagrange_content::AnchorAllocator,
) -> VNode {
    render_seq(
        blocks
            .iter()
            .map(|sb| (&sb.block, Some(sb.span.start_line))),
        live_html,
        heading_ids,
    )
}

fn render_block(
    b: &Block,
    live_html: &LiveHtml,
    heading_ids: &mut lagrange_content::AnchorAllocator,
) -> VNode {
    match b {
        Block::Heading { level, text } => {
            // Use plain heading tags (h1-h6) — hikari Typography renders
            // Body/Caption as <span> which breaks block layout. The `id` is
            // the anchor a `#fragment` link resolves to: `slugify_anchor`
            // of the heading's plain text, deduplicated per document
            // (`-2`, `-3`, …) so two same-text headings never share one.
            let id = heading_ids.next(&crate::markdown::inline_plain_text(text));
            VNode::Element(Box::new(
                el(&format!("h{level}"))
                    .attr("id", id)
                    .children(render_inlines(text)),
            ))
        }
        Block::Paragraph(inlines) => el_node("p", render_inlines(inlines)),
        Block::CodeBlock { lang, code } => {
            // Through lagrange's own code-highlight card (the hikari one it
            // replaced, wire for wire): lagrange keeps its syntect spans via
            // `code_html`.
            let lang_class = format!("language-{}", lang.as_deref().unwrap_or(""));
            el_pre_code(&lang_class, code)
        }
        // Reached only when a caller hands this function a lone fence: the
        // sibling walk in `render_seq` pairs adjacent fences before they get
        // here, and a card is never assembled twice.
        Block::LiveComponent { .. } => {
            let fence = live::fence_of(b, None).expect("a live component is a hikari fence");
            render_live_card(live::Demo::single(fence), live_html)
        }
        Block::Diagram { kind, source } => render_diagram_block(*kind, source),
        Block::List {
            ordered,
            start,
            items,
        } => {
            let tag = if *ordered { "ol" } else { "ul" };
            // Numbering comes from the list element itself: `<li>` carries the
            // item's content and any nested blocks, and the browser's own
            // `<ol>`/`<ul>` markers paint 1., 2., … (or bullets). Emitting a
            // hikari `Badge` with the index *on top of that* double-numbered
            // every ordered list on every doc site ("1. 1"), and its
            // block-level `hk-badge-wrapper` broke the item's line.
            let lis: Vec<VNode> = items
                .iter()
                .map(|item| {
                    let mut children = vec![VNode::Fragment(render_inlines(&item.inlines))];
                    if !item.children.is_empty() {
                        // Children go through the live-aware walk so a
                        // ```` ```hikari ```` fence nested under an item still
                        // gets its compiled preview, and two of them still
                        // pair into one card.
                        children.push(render_seq(
                            item.children.iter().map(|child| (child, None)),
                            live_html,
                            heading_ids,
                        ));
                    }
                    el_node("li", children)
                })
                .collect();
            let mut list = el(tag);
            if *ordered && *start != 1 {
                list = list.attr("start", start.to_string());
            }
            VNode::Element(Box::new(list.children(lis)))
        }
        Block::Blockquote(inner) => {
            // Don't use hikari Alert — it escapes inner HTML as description text.
            // Use plain <blockquote> with inner content rendered normally.
            el_node(
                "blockquote",
                vec![render_spanned(inner, live_html, heading_ids)],
            )
        }
        Block::Table { headers, rows } => {
            let ths: Vec<VNode> = headers
                .iter()
                .map(|h| el_node("th", render_inlines(h)))
                .collect();
            let thead = VNode::Element(Box::new(
                el("thead").child(VNode::Element(Box::new(el("tr").children(ths)))),
            ));
            let mut trs = Vec::new();
            for row in rows {
                let tds: Vec<VNode> = row
                    .iter()
                    .map(|c| el_node("td", render_inlines(c)))
                    .collect();
                trs.push(VNode::Element(Box::new(el("tr").children(tds))));
            }
            let tbody = VNode::Element(Box::new(el("tbody").children(trs)));
            // A wide table must never widen the PAGE: the scroll host clips
            // it (overflow-x) and carries the edge-glow bands the boot pass
            // mounts, so the table scrolls in place while the page stays put.
            // `min-width: max-content` (docsShell.scss) keeps cells from
            // collapsing to unreadable columns on phones.
            el_node(
                "div",
                vec![VNode::Element(Box::new(
                    el("div")
                        .attr("class", "lagrange-docs-table-scroll")
                        .child(VNode::Element(Box::new(
                            el("table").children(vec![thead, tbody]),
                        ))),
                ))],
            )
        }
        Block::ThematicBreak => Divider(DividerProps {
            orientation: DividerOrientation::Horizontal,
            variant: DividerVariant::Solid,
            ..Default::default()
        }),
        Block::Center(inner) => VNode::Element(Box::new(
            el("div")
                .attr("style", "text-align:center")
                .children(vec![render_spanned(inner, live_html, heading_ids)]),
        )),
        Block::Div { attrs, children } => {
            let style = extract_style_attr(attrs);
            let mut d = el("div");
            if let Some(s) = style {
                d = d.attr("style", &s);
            }
            VNode::Element(Box::new(d.children(vec![render_spanned(
                children,
                live_html,
                heading_ids,
            )])))
        }
        Block::Html(raw) => VNode::Element(Box::new(el("div").dangerous_inner_html(raw))),
    }
}

/// Extract `style="..."` from a div attribute string like `style="display:grid;..." class="foo"`.
fn extract_style_attr(attrs: &str) -> Option<String> {
    let needle = "style=\"";
    let start = attrs.find(needle)?;
    let rest = &attrs[start + needle.len()..];
    let end = rest.find('"')?;
    Some(rest[..end].to_string())
}

// ── inline rendering ──────────────────────────────────────────────────────

fn render_inlines(inlines: &[Inline]) -> Vec<VNode> {
    inlines.iter().map(render_inline).collect()
}

fn render_inline(i: &Inline) -> VNode {
    match i {
        Inline::Text(s) => txt(s),
        Inline::Strong(inner) => el_node("strong", render_inlines(inner)),
        Inline::Emphasis(inner) => el_node("em", render_inlines(inner)),
        Inline::Code(s) => Tag(TagProps {
            variant: TagVariant::Default,
            closable: false,
            on_close: None,
            class: "hi-tag-code".to_string(),
            style: String::new(),
            children: txt(s),
        }),
        Inline::Link { text, url } => Link(LinkProps {
            href: rewrite_link(url),
            children: VNode::Fragment(render_inlines(text)),
        }),
        Inline::Image { alt, url } => match split_image_theme_fragment(url) {
            // Theme-conditional variant: a bare `<img>` rather than the image
            // wrapper (`el_image`). The wrapper is a container the scheme CSS
            // cannot hide, so the variant class lives on the `<img>` itself.
            (src, Some(scheme)) => VNode::Element(Box::new(
                el("img")
                    .attr("src", src)
                    .attr("alt", alt)
                    .attr("class", scheme.class()),
            )),
            (_, None) => el_image(url, alt),
        },
        Inline::InlineHtml(raw) => VNode::Element(Box::new(el("span").dangerous_inner_html(raw))),
    }
}

// ── theme-conditional images ─────────────────────────────────────────────

/// Colour scheme a theme-conditional image is restricted to.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ImageScheme {
    Light,
    Dark,
}

impl ImageScheme {
    /// The class `docsContent.scss` hides in the opposite scheme.
    fn class(self) -> &'static str {
        match self {
            ImageScheme::Light => "lg-img-only-light",
            ImageScheme::Dark => "lg-img-only-dark",
        }
    }
}

/// Split a theme fragment off an image URL.
///
/// A documentation image that must differ between colour schemes carries the
/// fragment conventions of the surrounding markdown ecosystem, so the same
/// file renders correctly here AND on GitHub (whose own renderer understands
/// the `gh-*` spelling) or on an mkdocs-material host (`#only-*`):
///
/// ```markdown
/// ![Dashboard in light mode](dashboard.webp#gh-light-mode-only)
/// ![Dashboard in dark mode](dashboard.dark.webp#gh-dark-mode-only)
/// ```
///
/// The fragment is stripped from the emitted `src` — left on, the browser
/// would request the file with a bogus fragment appended — and the rendered
/// `<img>` carries the matching `.lg-img-only-*` class, which the body
/// stylesheet (`docsContent.scss`) hides under the opposite
/// `prefers-color-scheme`. A markdown image without the tag keeps the plain
/// hikari `Image` and shows in both
/// schemes, so existing documentation is unaffected.
fn split_image_theme_fragment(url: &str) -> (&str, Option<ImageScheme>) {
    const SUFFIXES: [(&str, ImageScheme); 4] = [
        // GitHub's spelling.
        ("#gh-light-mode-only", ImageScheme::Light),
        ("#gh-dark-mode-only", ImageScheme::Dark),
        // mkdocs-material aliases.
        ("#only-light", ImageScheme::Light),
        ("#only-dark", ImageScheme::Dark),
    ];
    for (suffix, scheme) in SUFFIXES {
        if let Some(stripped) = url.strip_suffix(suffix) {
            return (stripped, Some(scheme));
        }
    }
    (url, None)
}

// ── demo card chrome (shared by the live and the diagram cards) ───────────

/// The copy control of a demo card: the family's IconButton (ghost, 32px,
/// ContentCopy) — the size the page chrome's own top-right actions render on
/// desktop (`useChromeActionSize`), which is the control this button sits next
/// to in the reader's eye; at 28px it read as a different, tighter control
/// beside the 36px pill (measured on the docs sites, 2026-11-29: pill 36.1 /
/// header buttons 32 / this 28).
///
/// The component's own clipboard handler is wasm-only and this lane is SSR,
/// so the button is inert in the static HTML; the page's delegated handler
/// copies the card's raw source. No `data-copy` payload: `IconButtonProps` has
/// no pass-through attribute, and the source lives in the card itself.
fn copy_button() -> VNode {
    IconButton(IconButtonProps {
        icon: Some(hikari_components::prelude::MdiIcon::ContentCopy),
        variant: IconButtonVariant::Ghost,
        size: IconButtonSize::S32,
        // ENGLISH on purpose — see `render_diagram_block`. Both lanes
        // re-label the `.hk-icon-button` inside a card's actions on the client.
        aria_label: Some("Copy code".to_string()),
        title: Some("Copy code".to_string()),
        ..Default::default()
    })
}

/// The Preview | Source switch of a demo card: the family's segmented control
/// (the Rust SSR form of Vue `HkTabs variant="segmented"` — same sheet, same
/// pre-measurement DOM, no second hand-written pill for the boot pass to swap
/// away). Each trigger carries its `data-pane` hook: the webui hydration
/// re-parents the panes and keys off it.
fn pane_switch() -> VNode {
    SegmentedTabs(SegmentedTabsProps {
        items: vec![
            SegmentedTabOption {
                key: "preview".to_string(),
                label: "Preview".to_string(),
                attrs: vec![("data-pane".to_string(), "preview".to_string())],
                ..Default::default()
            },
            SegmentedTabOption {
                key: "source".to_string(),
                label: "Source".to_string(),
                attrs: vec![("data-pane".to_string(), "source".to_string())],
                ..Default::default()
            },
        ],
        active_key: "preview".to_string(),
        aria_label: "Preview / Source".to_string(),
        ..Default::default()
    })
}

/// The TSX | Rust language switch of a card that carries both implementations
/// — the live demo card's header pill and the paired code card's. The same
/// hikari segmented control the Preview/Source switch is; each trigger
/// carries its `data-lang` hook, which the webui hydration re-parents and
/// keys off. The language names are never translated.
fn language_tabs(active: LiveLang) -> VNode {
    SegmentedTabs(SegmentedTabsProps {
        items: vec![
            SegmentedTabOption {
                key: "tsx".to_string(),
                label: LiveLang::Tsx.label().to_string(),
                attrs: vec![("data-lang".to_string(), "tsx".to_string())],
                ..Default::default()
            },
            SegmentedTabOption {
                key: "rust".to_string(),
                label: LiveLang::Rust.label().to_string(),
                attrs: vec![("data-lang".to_string(), "rust".to_string())],
                ..Default::default()
            },
        ],
        active_key: active.as_str().to_string(),
        aria_label: "Example language".to_string(),
        ..Default::default()
    })
}

// ── live demo cards ───────────────────────────────────────────────────────

/// What a TSX stage holds before the docs shell mounts the component.
const LIVE_TSX_FALLBACK: &str = "This example is rendered in the browser and needs JavaScript.";
/// What a Rust stage holds when its snapshot could not be compiled (and the
/// build was not strict about it).
const LIVE_UNAVAILABLE: &str = "Live preview unavailable for this example.";

/// Inline `style` that hides a pane. Hidden panes are hidden INLINE — a
/// stylesheet rule could be overridden, and a reader without JavaScript must
/// see exactly one preview.
const HIDDEN: &str = "display:none";

/// Render one demo card — the preview ↔ source toggle of the diagram card,
/// with a second segmented control to switch between the two implementations
/// when the example has both.
///
/// ```html
/// <div class="lg-live" data-live="…" data-live-langs="tsx rust"
///      data-live-active="tsx" data-view="preview">
///   <div class="lg-live-header">…language… <div class="lg-live-actions">…</div></div>
///   <div class="lg-live-preview" data-pane="preview">
///     <div class="lg-live-stage" data-lang-group="tsx" data-live-tsx="…">
///       <!--lg-live-tsx:…--><no-JS fallback></div>
///     <div class="lg-live-stage" data-lang-group="rust" style="display:none">…snapshot…</div>
///   </div>
///   <div class="lg-live-source" data-pane="source" style="display:none">…</div>
///   <pre class="lg-live-raw" data-lang-group="…" style="display:none">…</pre>
/// </div>
/// ```
///
/// The card's state IS its attributes: `data-live-active` names the language
/// on show, `data-view` the pane. Every pane's inline `style` agrees with them
/// as shipped, so the page is correct before any script runs, and the webui
/// shell only has to keep them in step.
///
/// `<!--lg-live-tsx:<key>-->` is the anchor the docs shell's SSR step
/// replaces with the rendered component; `pre.lg-live-raw` carries each
/// body verbatim for the copy control (text nodes are escaped at
/// serialization, so a script reads the exact source back via `textContent`).
///
/// The captions (`Preview` / `Source` / `Copy code`) and the two notes are
/// ENGLISH on purpose: the build has no locale and they are the no-JS
/// fallback. The shell re-labels the chrome on the client from its i18n
/// table (see `render_diagram_block`); the language names `TSX` / `Rust` are
/// never translated.
fn render_live_card(demo: live::Demo, live_html: &LiveHtml) -> VNode {
    let active = demo.active();
    let tsx_key = demo.tsx.map(|fence| live::tsx_key(fence.text));
    // Panes come in a fixed order — TSX first — whatever order the fences
    // were written in, so the two spellings of one demo are one DOM.
    let stages: Vec<VNode> = [
        demo.tsx
            .map(|fence| live_tsx_stage(fence.text, tsx_key.as_deref(), active)),
        demo.rust
            .map(|fence| live_rust_stage(fence.text, live_html, active)),
    ]
    .into_iter()
    .flatten()
    .collect();
    let sources: Vec<VNode> = [demo.tsx, demo.rust]
        .into_iter()
        .flatten()
        .map(|fence| live_source_pane(fence.lang, fence.text))
        .collect();
    let raw: Vec<VNode> = [demo.tsx, demo.rust]
        .into_iter()
        .flatten()
        .map(|fence| live_raw_pane(fence.lang, fence.text))
        .collect();

    // Left of the header: the language switch when the example has both
    // implementations, a plain caption when it has one.
    let language = match (demo.tsx, demo.rust) {
        (Some(_), Some(_)) => language_tabs(active),
        _ => VNode::Element(Box::new(
            el("span")
                .attr("class", "lg-live-lang")
                .child(txt(active.label())),
        )),
    };

    VNode::Element(Box::new(
        el("div")
            .attr("class", "lg-live")
            .attr("data-live", demo.demo_id())
            .attr("data-live-langs", demo.langs())
            .attr("data-live-active", active.as_str())
            .attr("data-view", "preview")
            .children(vec![
                VNode::Element(Box::new(
                    el("div").attr("class", "lg-live-header").children(vec![
                        language,
                        VNode::Element(Box::new(
                            el("div")
                                .attr("class", "lg-live-actions")
                                .children(vec![pane_switch(), copy_button()]),
                        )),
                    ]),
                )),
                VNode::Element(Box::new(
                    el("div")
                        .attr("class", "lg-live-preview")
                        .attr("data-pane", "preview")
                        .children(stages),
                )),
                // The source view is one toggle away: its panes all ship
                // hidden, and a language switch inside it is the runtime's
                // to show.
                VNode::Element(Box::new(
                    el("div")
                        .attr("class", "lg-live-source")
                        .attr("data-pane", "source")
                        .attr("style", HIDDEN)
                        .children(sources),
                )),
                VNode::Fragment(raw),
            ]),
    ))
}

/// The TSX stage: the injection anchor, the no-JS fallback, and — on it alone
/// — the `data-live-tsx` hook the docs shell mounts the component by.
fn live_tsx_stage(source: &str, tsx_key: Option<&str>, active: LiveLang) -> VNode {
    let key = tsx_key
        .map(str::to_string)
        .unwrap_or_else(|| live::tsx_key(source));
    let mut stage = el("div")
        .attr("class", "lg-live-stage")
        .attr("data-lang-group", LiveLang::Tsx.as_str())
        .attr("data-live-tsx", &key);
    if active != LiveLang::Tsx {
        stage = stage.attr("style", HIDDEN);
    }
    // Both strings are lagrange's own constants: nothing here needs escaping.
    VNode::Element(Box::new(stage.dangerous_inner_html(format!(
        "<!--lg-live-tsx:{key}--><div class=\"lg-live-fallback\">{LIVE_TSX_FALLBACK}</div>"
    ))))
}

/// The Rust stage: the build-time snapshot, or the note that there is none.
fn live_rust_stage(source: &str, live_html: &LiveHtml, active: LiveLang) -> VNode {
    let mut stage = el("div")
        .attr("class", "lg-live-stage")
        .attr("data-lang-group", LiveLang::Rust.as_str());
    if active != LiveLang::Rust {
        stage = stage.attr("style", HIDDEN);
    }
    // Both branches are trusted HTML: the snapshot is lagrange's own
    // program's output, the note is lagrange's own constant.
    let inner = match live_html.get(source) {
        Some(snapshot) => snapshot.clone(),
        None => format!("<div class=\"lg-live-unavailable\">{LIVE_UNAVAILABLE}</div>"),
    };
    VNode::Element(Box::new(stage.dangerous_inner_html(inner)))
}

/// One SOURCE pane: the card's unframed code body with lagrange's syntect
/// markup handed over via `code_html`. The card around it owns the only
/// header, so the pane carries no chrome of its own.
fn live_source_pane(lang: LiveLang, source: &str) -> VNode {
    VNode::Element(Box::new(
        el("div")
            .attr("class", "lg-live-src")
            .attr("data-lang-group", lang.as_str())
            .attr("style", HIDDEN)
            .child(CodeHighlight(CodeHighlightProps {
                language: lang.as_str().to_string(),
                code: source.to_string(),
                code_html: Some(highlight::highlight(source, lang.as_str())),
                show_header: false,
                framed: false,
                copyable: false,
                ..Default::default()
            })),
    ))
}

/// The verbatim body a script copies — never shown.
fn live_raw_pane(lang: LiveLang, source: &str) -> VNode {
    VNode::Element(Box::new(
        el("pre")
            .attr("class", "lg-live-raw")
            .attr("data-lang-group", lang.as_str())
            .attr("style", HIDDEN)
            .child(txt(&pre_text(source))),
    ))
}

// ── paired plain code cards (```tsx + ```rust) ────────────────────────────

/// Render ONE code card from two adjacent plain fences — a ```tsx and a
/// ```rust (either order; see `render_seq` and `pairable_lang`). Ordinary
/// code fences of the two implementations sit side by side in the docs
/// source (a ```hikari fence is the live demo card and never pairs); as
/// two separate cards they read as two unrelated snippets, and the reader
/// gets no signal they are two faces of one example.
///
/// ```html
/// <div class="lg-code" data-code-active="tsx" data-code-langs="tsx rust">
///   <div class="lg-code-header">…TSX/Rust switch… <div class="lg-code-actions">…copy…</div></div>
///   <div class="lg-code-pane" data-lang-group="tsx">…CodeHighlight…</div>
///   <div class="lg-code-pane" data-lang-group="rust" style="display:none">…</div>
/// </div>
/// ```
///
/// The card's state IS its attributes again: `data-code-active` names the
/// language on show, each pane carries `data-lang-group`, and the inactive
/// pane ships hidden INLINE (a stylesheet rule could be overridden; the
/// no-JS page shows TSX — the same tradeoff the live card makes). The webui
/// shell upgrades the pill and keeps attributes and inline visibility in
/// step (`packages/webui/src/docsShell/codePair.ts`). The copy control
/// copies the ACTIVE pane's code body: the delegated handler reads it from
/// the active `[data-lang-group]` pane's `pre code` (text nodes are escaped
/// at serialization, so `textContent` is the exact source).
fn render_code_pair_card(tsx: &str, rust: &str) -> VNode {
    // The card ships TSX active, whatever order the fences were written in:
    // the no-JS baseline must be one fixed pane, like the live card's.
    let active = LiveLang::Tsx;
    VNode::Element(Box::new(
        el("div")
            .attr("class", "lg-code")
            .attr("data-code-active", active.as_str())
            .attr("data-code-langs", "tsx rust")
            .children(vec![
                VNode::Element(Box::new(
                    el("div").attr("class", "lg-code-header").children(vec![
                        language_tabs(active),
                        VNode::Element(Box::new(
                            el("div")
                                .attr("class", "lg-code-actions")
                                .child(copy_button()),
                        )),
                    ]),
                )),
                code_pair_pane(LiveLang::Tsx, tsx, true),
                code_pair_pane(LiveLang::Rust, rust, false),
            ]),
    ))
}

/// One pane of a [`render_code_pair_card`]: the unframed code body (the
/// outer card owns the only header, frame and copy control — the pane
/// carries no chrome of its own, exactly like a live card's source pane).
fn code_pair_pane(lang: LiveLang, source: &str, active: bool) -> VNode {
    let mut pane = el("div")
        .attr("class", "lg-code-pane")
        .attr("data-lang-group", lang.as_str());
    if !active {
        pane = pane.attr("style", HIDDEN);
    }
    VNode::Element(Box::new(pane.child(CodeHighlight(CodeHighlightProps {
        language: lang.as_str().to_string(),
        code: source.to_string(),
        code_html: Some(highlight::highlight(source, lang.as_str())),
        show_header: false,
        framed: false,
        copyable: false,
        ..Default::default()
    }))))
}

/// A `<pre>` body that survives the HTML parser byte for byte: the parser
/// drops ONE newline right after the start tag, so a source that begins with
/// one needs a sacrificial newline to keep its own.
fn pre_text(source: &str) -> String {
    if source.starts_with('\n') {
        format!("\n{source}")
    } else {
        source.to_string()
    }
}

// ── diagram block rendering (mermaid / math) ──────────────────────────────

/// Render a mermaid/math fence as a demo card: header with badge, segmented
/// preview/source toggle and copy button; a preview pane the client-side
/// hydration (hikari's own mermaid engine; KaTeX from the vendor pair)
/// renders into; and the
/// syntax-highlighted source one toggle away. The raw source travels in a
/// hidden <pre> — text nodes are escaped at serialization, so JS reads the
/// exact source back via textContent.
///
/// The toggle captions (`Preview`/`Source`) and the copy button's
/// `aria-label`/`title` (`Copy code`) are hard-coded ENGLISH on purpose: the
/// build has no locale at this point and they are the no-JS fallback. The
/// shell re-labels them on the client from its i18n table
/// (`localizeStaticChrome` in packages/webui/src/docsShell/docsMain.ts, keys
/// `lagrange::docs.preview|source|copyCode`). Adding a language here instead
/// would fork the wording in two places.
fn render_diagram_block(kind: DiagramKind, source: &str) -> VNode {
    let lang = kind.source_lang();
    let highlighted = highlight::highlight(source, lang);

    let copy_btn = copy_button();
    let toggle = pane_switch();

    VNode::Element(Box::new(
        el("div")
            .attr("class", "lg-diagram")
            .attr("data-diagram-kind", kind.attr())
            .children(vec![
                VNode::Element(Box::new(
                    el("div").attr("class", "lg-diagram-header").children(vec![
                        VNode::Element(Box::new(
                            el("span").attr("class", "lg-diagram-lang").child(txt(lang)),
                        )),
                        VNode::Element(Box::new(
                            el("div")
                                .attr("class", "lg-diagram-actions")
                                .children(vec![toggle, copy_btn]),
                        )),
                    ]),
                )),
                VNode::Element(Box::new(
                    el("div")
                        .attr("class", "lg-diagram-preview")
                        .attr("data-pane", "preview")
                        .children(vec![
                            VNode::Element(Box::new({
                                let mut canvas = el("div").attr("class", "lg-diagram-canvas");
                                // Only a NON-EMPTY mermaid fence gets a loading
                                // placeholder. An empty fence has nothing to
                                // render (the client's `mountPreview` returns
                                // early, so a placeholder there would spin
                                // forever), and a math card is KaTeX display
                                // output whose own runtime clears the canvas —
                                // a 160px stage would only flash.
                                // The parser already `trim_end`s a fence body,
                                // so `trim()` here is a guard for callers that
                                // build the VNode directly rather than through
                                // the parser.
                                // MUT:diagram-loading-scope — dropping either
                                // the kind or the emptiness half never passes
                                // the renderer pins.
                                if kind == DiagramKind::Mermaid && !source.trim().is_empty() {
                                    canvas = canvas.child(VNode::Element(Box::new(
                                        el("div")
                                            .attr("class", "lg-diagram-loading")
                                            .attr("role", "status")
                                            // A live region with no name
                                            // announces nothing. The name is
                                            // ENGLISH on purpose and is NOT
                                            // localised client-side: this host
                                            // only exists before the bundle
                                            // runs, and a no-JS page has no
                                            // locale to pick. The real loading
                                            // state (after hydration) is
                                            // hikari's own, which names itself.
                                            .attr("aria-label", "Loading diagram")
                                            .child(Spinner(SpinnerProps {
                                                size: SpinnerSize::Lg,
                                                center: true,
                                                min_height: Some("160px".to_string()),
                                                ..Default::default()
                                            })),
                                    )));
                                }
                                canvas
                            })),
                            VNode::Element(Box::new(
                                el("pre")
                                    .attr("class", "lg-diagram-raw")
                                    .attr("style", "display:none")
                                    .child(txt(source)),
                            )),
                        ]),
                )),
                VNode::Element(Box::new(
                    el("div")
                        .attr("class", "lg-diagram-source")
                        .attr("data-pane", "source")
                        .attr("style", "display:none")
                        .child(CodeHighlight(CodeHighlightProps {
                            language: lang.to_string(),
                            code: source.to_string(),
                            code_html: Some(highlighted),
                            // The outer diagram card already owns the language
                            // label, pane switch and copy IconButton. The
                            // embedded code body must not repeat that chrome.
                            show_header: false,
                            framed: false,
                            copyable: false,
                            ..Default::default()
                        })),
                )),
            ]),
    ))
}

// ── helpers ────────────────────────────────────────────────────────────────

fn el_node(tag: &str, children: Vec<VNode>) -> VNode {
    VNode::Element(Box::new(el(tag).children(children)))
}

/// A content image: the wire the retired hikari `Image` component rendered
/// for lagrange's call — the `hk-image-container` wrapper and the covered
/// `img` — byte for byte, so the docs body's markup does not move under
/// hikari 0.6.6's retirement (the generic `Image` is gone upstream; only
/// `Logo` remains). The trailing space in the image's class list is the old
/// `ClassesBuilder` wire, kept for the same reason. No sheet ever rode with
/// these classes on the webui lane (hikari shipped none for them, so
/// lagrange's registry never held one): `docsContent.scss`'s `img` rule
/// paints the picture, as before.
///
/// MUT:image-wire — dropping the wrapper or either class never passes the
/// link-and-image pin in the tests below.
fn el_image(src: &str, alt: &str) -> VNode {
    VNode::Element(Box::new(
        el("div")
            .class("hk-image-container")
            .style("position:relative;display:inline-block")
            .child(VNode::Element(Box::new(
                el("img")
                    .attr("src", src)
                    .attr("alt", alt)
                    // A plain attribute, not the element's style slot: the
                    // old rsx shorthand put it there, and the serializer
                    // writes attributes before class — the wire stays byte
                    // for byte.
                    .attr("style", "object-fit:cover")
                    .class("hk-image "),
            ))),
    ))
}

/// Render a code block through lagrange's own code-highlight card.
///
/// The card owns the CHROME — header label, gutter, copy control — while
/// lagrange keeps the thing it is actually better at: server-side syntect
/// highlighting. `code_html` is what makes that split possible (a plain-text
/// card would throw every token span away), and it is why this renderer no
/// longer hand-writes the markup: the classes below are the card's, so a
/// styling change in the card reaches this page instead of drifting from it.
/// MUT: dropping `code_html` never passes the fence pin — every syntect span
/// disappears; emitting the old hand-written classes never passes either.
fn el_pre_code(lang_class: &str, code: &str) -> VNode {
    let lang = lang_class.trim_start_matches("language-");
    let display_lang = if lang.is_empty() { "text" } else { lang };
    CodeHighlight(CodeHighlightProps {
        language: lang.to_string(),
        code: code.to_string(),
        code_html: Some(highlight::highlight(code, lang)),
        label: Some(display_lang.to_string()),
        copyable: true,
        // The ICON form (user report 2026-12-05: the docs code cards showed a
        // bare "Copy" text chip in the corner while every other copy control
        // on the page — the diagram/live cards' — is the family ghost icon
        // button). The card's icon face carries no text, so nothing on it is
        // left untranslated; the shell's boot pass re-labels `title` /
        // `aria-label` from the page locale (`localizeStaticChrome`).
        copy_as_icon: true,
        // The 32px face: this card's header band is the same shape as the
        // diagram cards' headers, whose copy controls render at 32px (the
        // page-chrome size, lagrange #199 rationale) — at the component's
        // 28px default the two adjacent cards' corner controls read 4px
        // apart (the residual of #247). The knob came with hikari 0.6.5 and
        // the local card kept it.
        copy_icon_size: IconButtonSize::S32,
        ..Default::default()
    })
}

fn rewrite_link(url: &str) -> String {
    if url.starts_with("http://")
        || url.starts_with("https://")
        || url.starts_with("mailto:")
        || url.starts_with('#')
    {
        return url.to_string();
    }
    let (path, fragment) = match url.split_once('#') {
        Some((p, f)) => (p, Some(f)),
        None => (url, None),
    };
    if path.is_empty() {
        return url.to_string();
    }
    let stripped = path.strip_prefix("./").unwrap_or(path);
    let rewritten = if std::path::Path::new(stripped)
        .file_name()
        .map(|f| f == "README.md" || f == "readme.md")
        .unwrap_or(false)
    {
        let dir = std::path::Path::new(stripped)
            .parent()
            .map(|p| p.to_path_buf());
        match dir {
            Some(d) if !d.as_os_str().is_empty() => format!("{}/index.html", d.display()),
            _ => "index.html".to_string(),
        }
    } else {
        stripped
            .strip_suffix(".md")
            .map(|p| format!("{p}.html"))
            .unwrap_or_else(|| stripped.to_string())
    };
    match fragment {
        Some(f) => format!("{rewritten}#{f}"),
        None => rewritten,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::markdown::parse;

    /// The fence goes through the library's card, keeping lagrange's own
    /// syntect spans: the card owns the chrome, lagrange the highlighting.
    ///
    /// MUT: dropping `code_html` from the call loses every span; emitting the
    /// old hand-written `hi-code-highlight*` markup instead never passes the
    /// class assertions.
    #[test]
    fn code_fence_renders_through_the_card_with_its_spans_kept() {
        let html = render_to_html(&parse("```rust\nfn main() {}\n```\n"));
        // The card's chrome…
        for needle in [
            "hk-code-highlight",
            "hk-code-highlight-header",
            "hk-code-highlight-line-numbers",
        ] {
            assert!(html.contains(needle), "missing {needle}: {html}");
        }
        // …lagrange's syntect spans (the class-based theme emits
        // `<span class="source rust">…` and token classes)…
        assert!(
            html.contains("<span class=\"source rust\""),
            "highlight spans dropped: {html}"
        );
        assert!(
            html.contains("storage type function rust"),
            "token classes dropped: {html}"
        );
        // …and none of the old hand-written classes.
        assert!(
            !html.contains("hi-code-highlight"),
            "hand-written markup resurfaced: {html}"
        );
        // The label slot carries the language, not the raw token.
        assert!(html.contains(">rust<"), "language label missing: {html}");
        // The card's own wire, whole: the SSR emitter sorts attributes, so a
        // start tag is deterministic. These are the bytes the retired hikari
        // card emitted (trailing space in the class list included — see
        // `code_highlight::CONTAINER_CLASS`); the local card keeps them.
        for tag in [
            "<div data-framed=\"true\" data-palette=\"tokyonight\" class=\"hk-code-highlight \">",
            "<div class=\"hk-code-highlight-header\"><div class=\"hk-code-highlight-language hk-code-highlight-label\">rust</div>",
            "<div class=\"hk-code-highlight-content\"><div class=\"hk-code-highlight-line-numbers\">",
            "<pre class=\"hk-code-highlight-code\"><code class=\"language-rust\">",
        ] {
            assert!(html.contains(tag), "card wire changed, missing {tag}: {html}");
        }
    }

    /// The fenced card's copy control IS the family icon button — the same
    /// face the diagram/live cards' copy controls wear — NOT the text chip.
    /// The text face reads as untranslated chrome on a localized page (user
    /// report 2026-12-05: a bare "Copy" in the corner of every code card);
    /// the icon face carries no words, and the shell's boot pass re-labels
    /// `title`/`aria-label` from the page locale.
    ///
    /// MUT:fence-copy-is-icon-button — flipping `copy_as_icon` back off
    /// resurrects the text button (`.hk-code-highlight-copy`) and drops the
    /// icon-button classes, turning every assertion here red.
    #[test]
    fn the_fence_copy_control_is_the_family_icon_button() {
        let html = render_to_html(&parse("```toml\nrustls = 1\n```\n"));
        // The family ghost IconButton at the 32px face (the diagram cards'
        // page-chrome size — the two adjacent cards' corner controls must
        // read as one family; hikari 0.6.5's copy_icon_size knob).
        assert!(
            html.contains("hk-icon-button-32") && html.contains("hk-icon-button-ghost"),
            "icon copy button missing: {html}"
        );
        assert!(
            !html.contains("hk-icon-button-28"),
            "compact 28px form must not resurface: {html}"
        );
        // The button sits in the actions cluster the webui's delegated copy
        // handler binds to (`installCodeCopy` in docsMain.ts, selector
        // `.hk-code-highlight-actions .hk-icon-button`), so the CONTAINER is
        // part of the wire: a card whose button lost that parent still passes
        // every sheet needle and silently loses copy on the client.
        // MUT:copy-container-wire - dropping `hk-code-highlight-actions`
        // from the card's actions div fails here.
        assert!(
            html.contains("<div class=\"hk-code-highlight-actions\"><button"),
            "copy control left the actions cluster the webui binds to: {html}"
        );
        // Its glyph is the family ContentCopy icon. The pin is the glyph's
        // own name, not its path bytes: hikari 0.6.6's IconButton draws
        // lucide glyphs (0.6.5 drew the MDI path this used to pin), and the
        // glyph's identity outlives either pack.
        assert!(
            html.contains("lucide-content-copy"),
            "ContentCopy glyph missing: {html}"
        );
        // The English no-JS fallback label rides title/aria-label (the shell
        // re-labels both on the client); the FACE carries no text node.
        assert!(
            html.contains("aria-label=\"Copy\"") && html.contains("title=\"Copy\""),
            "fallback labels missing: {html}"
        );
        // The old text chip never comes back.
        assert!(
            !html.contains("hk-code-highlight-copy"),
            "text copy button resurfaced: {html}"
        );
    }

    // ── paired plain code cards (```tsx + ```rust) ──────────────────────

    /// Two adjacent plain fences — one ```tsx, one ```rust — render as ONE
    /// code card: the language switch, the copy control, and the two panes
    /// with TSX active (the no-JS baseline) and Rust hidden inline.
    ///
    /// MUT:code-pair-shape — dropping the merge, the data-code attributes or
    /// either pane's data-lang-group turns its line red.
    #[test]
    fn adjacent_plain_tsx_and_rust_fences_render_as_one_card() {
        let html = render_to_html(&parse(
            "```tsx\nconst a = 1;\n```\n\n```rust\nlet b = 2;\n```\n",
        ));
        // One card, state on its attributes.
        assert_eq!(html.matches("class=\"lg-code\"").count(), 1, "{html}");
        assert!(
            html.contains(
                "<div class=\"lg-code\" data-code-active=\"tsx\" data-code-langs=\"tsx rust\">"
            ),
            "root: {html}"
        );
        // Header: the language control on the left (the live card's pill),
        // the copy control in the actions cluster the webui binds to.
        assert!(
            html.contains("<div class=\"lg-code-header\"><div data-tauri-drag-region=\"false\" data-variant=\"segmented\" class=\"hk-tabs\">"),
            "header must open with the language control: {html}"
        );
        assert!(html.contains("<div class=\"lg-code-actions\">"), "{html}");
        assert!(
            html.contains("lg-code-actions\"><button") && html.contains("aria-label=\"Copy code\""),
            "copy control missing: {html}"
        );
        let triggers = radio_triggers(&html);
        assert_eq!(
            triggers.len(),
            2,
            "one control of two options: {triggers:?}"
        );
        let tsx = triggers
            .iter()
            .find(|t| t.contains("data-lang=\"tsx\""))
            .unwrap();
        let rust = triggers
            .iter()
            .find(|t| t.contains("data-lang=\"rust\""))
            .unwrap();
        assert!(tsx.contains("aria-checked=\"true\""), "{tsx}");
        assert!(rust.contains("aria-checked=\"false\""), "{rust}");
        assert!(
            html.contains(">TSX</button>") && html.contains(">Rust</button>"),
            "{html}"
        );
        // Panes: TSX first and visible, Rust second and hidden INLINE — the
        // no-JS reader sees exactly one pane, the same tradeoff the live
        // card makes.
        assert!(
            html.contains("<div class=\"lg-code-pane\" data-lang-group=\"tsx\">"),
            "tsx pane: {html}"
        );
        assert!(
            html.contains(
                "<div class=\"lg-code-pane\" data-lang-group=\"rust\" style=\"display:none\">"
            ),
            "rust pane: {html}"
        );
        // Panes are unframed code bodies with their syntect spans kept, and
        // no chrome of their own (the card owns the only header).
        assert_eq!(html.matches("data-framed=\"false\"").count(), 2, "{html}");
        assert_eq!(
            html.matches("hk-code-highlight-header").count(),
            0,
            "{html}"
        );
        assert!(html.contains("<code class=\"language-tsx\">"), "{html}");
        assert!(html.contains("<code class=\"language-rust\">"), "{html}");
        assert!(
            html.contains("source rust"),
            "rust highlighting dropped: {html}"
        );
    }

    /// A paragraph between the two fences ends the run: two separate plain
    /// cards, exactly as before the pairing existed. MUT:code-pair-adjacency.
    #[test]
    fn a_paragraph_between_plain_fences_keeps_two_cards() {
        let html = render_to_html(&parse(
            "```tsx\nconst a = 1;\n```\n\nbetween\n\n```rust\nlet b = 2;\n```\n",
        ));
        assert!(!html.contains("lg-code"), "{html}");
        assert_eq!(
            html.matches("hk-code-highlight-header").count(),
            2,
            "{html}"
        );
        // Several blank lines are still adjacency (a blank line makes no
        // block — the live pairing's rule): one card.
        let html = render_to_html(&parse(
            "```tsx\nconst a = 1;\n```\n\n\n\n```rust\nlet b = 2;\n```\n",
        ));
        assert_eq!(html.matches("class=\"lg-code\"").count(), 1, "{html}");
    }

    /// A near-miss language does not pair: a plain ```ts fence beside a
    /// ```tsx (or ```rust) keeps two plain cards — pairing accepts exactly
    /// tsx and rust. MUT:code-pair-near-miss-language.
    #[test]
    fn a_near_miss_language_never_pairs() {
        for src in [
            "```ts\nconst a = 1;\n```\n\n```tsx\nconst c = 3;\n```\n",
            "```tsx\nconst a = 1;\n```\n\n```ts\nconst c = 3;\n```\n",
            "```ts\nconst c = 3;\n```\n\n```rust\nlet b = 2;\n```\n",
        ] {
            let html = render_to_html(&parse(src));
            assert!(!html.contains("lg-code"), "src={src:?}: {html}");
            assert_eq!(
                html.matches("hk-code-highlight-header").count(),
                2,
                "src={src:?}: two plain cards"
            );
        }
    }

    /// A third fence cannot join a complete card: tsx+rust+tsx is ONE pair
    /// card plus ONE lone tsx card (the live pairing's shape).
    /// MUT:code-pair-triple.
    #[test]
    fn a_third_fence_leaves_the_pair_and_stands_alone() {
        let html = render_to_html(&parse(
            "```tsx\nconst a = 1;\n```\n\n```rust\nlet b = 2;\n```\n\n```tsx\nconst c = 3;\n```\n",
        ));
        assert_eq!(html.matches("class=\"lg-code\"").count(), 1, "{html}");
        assert_eq!(
            html.matches("hk-code-highlight-header").count(),
            1,
            "{html}"
        );
        assert!(
            html.contains(">tsx<"),
            "the lone card's language label: {html}"
        );
        // The third fence's body is on the page as the lone card's highlighted
        // code (token spans split the text, so the pin is the code class
        // count: the pair's tsx pane + the lone card).
        assert_eq!(
            html.matches("<code class=\"language-tsx\">").count(),
            2,
            "{html}"
        );
    }

    /// Either order pairs, and the card always ships TSX active (the fixed
    /// no-JS pane). MUT:code-pair-order.
    #[test]
    fn rust_first_pairs_with_tsx_still_shipped_active() {
        let html = render_to_html(&parse(
            "```rust\nlet b = 2;\n```\n\n```tsx\nconst a = 1;\n```\n",
        ));
        assert_eq!(html.matches("class=\"lg-code\"").count(), 1, "{html}");
        assert!(
            html.contains("<div class=\"lg-code-pane\" data-lang-group=\"tsx\">"),
            "tsx pane first and visible: {html}"
        );
        assert!(
            html.contains(
                "<div class=\"lg-code-pane\" data-lang-group=\"rust\" style=\"display:none\">"
            ),
            "rust pane hidden: {html}"
        );
        // Pane ORDER is fixed (TSX first), not the fence order: the tsx pane
        // tag appears before the rust pane tag in the emitted markup.
        let tsx_at = html.find("data-lang-group=\"tsx\"").unwrap();
        let rust_at = html.find("data-lang-group=\"rust\"").unwrap();
        assert!(tsx_at < rust_at, "{html}");
        // MUT:code-pair-rust-first-content — the CONTENT follows each pane's
        // language, not the fence order: the fence bodies swap panes together
        // with their languages (the other half of "both spellings are one
        // DOM"; the DOM-order pin above is the first half). Syntect splits
        // the body into token spans, so the pins compare TAG-STRIPPED text.
        fn strip_tags(chunk: &str) -> String {
            let mut out = String::new();
            let mut in_tag = false;
            for ch in chunk.chars() {
                match ch {
                    '<' => in_tag = true,
                    '>' => in_tag = false,
                    c if !in_tag => out.push(c),
                    _ => {}
                }
            }
            out
        }
        let tsx_body = strip_tags(&html[tsx_at..rust_at]);
        assert!(
            tsx_body.contains("const a = 1;"),
            "tsx pane body: {tsx_body:?}"
        );
        assert!(
            !tsx_body.contains("let b"),
            "tsx pane must not carry the rust body"
        );
        let rust_body = strip_tags(&html[rust_at..]);
        assert!(
            rust_body.contains("let b = 2;"),
            "rust pane body: {rust_body:?}"
        );
        assert!(
            !rust_body.contains("const a"),
            "rust pane must not carry the tsx body"
        );
    }

    /// Regression: a lone ```tsx / ```rust fence (or two of the same
    /// language, or either beside any other language) renders exactly the
    /// plain card it always did — no pair markup anywhere.
    /// MUT:code-pair-lone-fence-unchanged.
    #[test]
    fn lone_or_same_language_fences_keep_the_plain_card() {
        for src in [
            "```tsx\nconst a = 1;\n```\n",
            "```rust\nlet b = 2;\n```\n",
            "```tsx\nconst a = 1;\n```\n\n```tsx\nconst c = 3;\n```\n",
            "```rust\nlet b = 2;\n```\n\n```rust\nlet d = 4;\n```\n",
            "```tsx\nconst a = 1;\n```\n\n```bash\necho hi\n```\n",
        ] {
            let html = render_to_html(&parse(src));
            assert!(!html.contains("lg-code"), "src={src:?}: {html}");
            assert!(!html.contains("data-code-active"), "src={src:?}: {html}");
            assert!(
                html.contains("hk-code-highlight-header"),
                "src={src:?}: the plain card chrome must survive: {html}"
            );
        }
        // Two same-language fences stay two cards.
        let html = render_to_html(&parse(
            "```tsx\nconst a = 1;\n```\n\n```tsx\nconst c = 3;\n```\n",
        ));
        assert_eq!(
            html.matches("hk-code-highlight-header").count(),
            2,
            "{html}"
        );
    }

    /// The pairing never swallows a hikari fence: a ```hikari tsx fence is a
    /// live component, and beside a plain ```rust fence both keep their own
    /// rendering (a live demo card, and a plain code card).
    /// MUT:code-pair-live-fence-untouched.
    #[test]
    fn a_hikari_fence_never_pairs_with_a_plain_one() {
        let html = render_to_html(&parse(
            "```hikari tsx\nexport default () => <p/>;\n```\n\n```rust\nlet b = 2;\n```\n",
        ));
        assert!(!html.contains("lg-code"), "{html}");
        assert!(html.contains("lg-live"), "the live card: {html}");
        assert!(
            html.contains("hk-code-highlight-header"),
            "the plain card: {html}"
        );
    }

    /// A markdown link and a content image are the two other surfaces hikari
    /// 0.6.6 retired (`Link`, the generic `Image`); lagrange carries their
    /// wire locally (`link`, `el_image`). Class for class, exactly the
    /// markup the old components rendered for the props lagrange passes —
    /// the start tags are pinned whole because the SSR emitter sorts
    /// attributes, so a tag is deterministic.
    ///
    /// MUT:local-link-image-wire — dropping `hk-link`, the image wrapper or
    /// either image class turns its line red.
    #[test]
    fn links_and_images_keep_the_retired_components_wire() {
        let html = render_to_html(&parse("[text](x.html) ![alt text](i.png)\n"));
        assert!(
            html.contains(r#"<a href="x.html" class="hk-link">text</a>"#),
            "link wire changed: {html}"
        );
        assert!(
            html.contains(
                r#"<div class="hk-image-container" style="position:relative;display:inline-block"><img alt="alt text" src="i.png" style="object-fit:cover" class="hk-image "></div>"#
            ),
            "image wire changed: {html}"
        );
    }

    /// The pane switch IS the family's segmented control, NOT a hand-written
    /// pill: the SSR wire carries HkTabs' segmented radiogroup (the shape the
    /// boot pass swaps for the live control — same sheet, no visual swap) and
    /// the retired `.lg-diagram-toggle*` markup never comes back. This is the
    /// renderer-side oracle; the webui fixture only CARRIES this shape.
    ///
    /// MUT:ssr-pill-is-family-control — reverting to the hand-written pill
    /// (or dropping the SegmentedTabs call) turns every assertion red.
    #[test]
    fn the_pane_switch_is_the_family_segmented_control() {
        let html = render_to_html(&parse("```mermaid\nflowchart TD\n  A --> B\n```\n"));
        // The family control's shape… Presence pins, never sequence (the SSR
        // emitter sorts attributes).
        assert!(
            html.contains("class=\"hk-tabs\"")
                && html.matches("data-variant=\"segmented\"").count() == 2,
            "root: {html}"
        );
        assert!(
            html.matches("role=\"radiogroup\"").count() == 1,
            "radiogroup: {html}"
        );
        assert!(
            html.contains(r#"class="hk-tabs-indicator""#),
            "indicator: {html}"
        );
        assert!(html.contains(r#"role="radio""#), "radio triggers: {html}");
        // …per-TRIGGER grouping: the checked+active state must sit on the
        // PREVIEW trigger specifically (a pill that ships with Source
        // selected is the regression this oracle exists to catch), with the
        // roving tabindex on the other one.
        // The card also carries the copy IconButton and data-pane'd pane
        // wrappers; the pill triggers are the buttons WITH role="radio".
        let triggers: Vec<&str> = html
            .split("<button")
            .skip(1)
            .filter(|t| t.contains("role=\"radio\""))
            .collect();
        assert_eq!(triggers.len(), 2, "trigger count: {html}");
        let preview = triggers
            .iter()
            .find(|t| t.contains("data-pane=\"preview\""))
            .unwrap_or_else(|| panic!("preview trigger missing: {html}"));
        let source = triggers
            .iter()
            .find(|t| t.contains("data-pane=\"source\""))
            .unwrap_or_else(|| panic!("source trigger missing: {html}"));
        assert!(
            preview.contains("aria-checked=\"true\"") && preview.contains("data-active=\"true\""),
            "preview must be the selected trigger: {html}"
        );
        assert!(
            !preview.contains("tabindex=\"-1\""),
            "the selected trigger joins the tab sequence: {html}"
        );
        assert!(
            source.contains("aria-checked=\"false\"") && source.contains("tabindex=\"-1\""),
            "source must be unchecked + arrow-reachable: {html}"
        );
        // …and NO trace of the retired hand-written pill.
        assert!(!html.contains("lg-diagram-toggle"), "retired pill: {html}");
    }

    /// The diagram card's copy control IS the family IconButton (ghost, 32px,
    /// ContentCopy) — not a hand-styled button and not the old
    /// `hi-code-highlight-copy` scaffold (which had no sheet on the webui lane
    /// and rendered as a bordered box with both glyphs visible).
    ///
    /// MUT: reverting to the hand-written button (or dropping the component)
    /// loses the family classes and brings the scaffold class back — both
    /// assertions red.
    #[test]
    fn diagram_card_copy_button_is_the_family_icon_button() {
        let html = render_to_html(&parse("```mermaid\nflowchart TD\n  A --> B\n```\n"));
        assert!(
            html.contains("hk-icon-button-ghost"),
            "family ghost IconButton missing: {html}"
        );
        // The hook for the delegated handler is the COMPONENT's own classes
        // scoped by the card (`IconButtonProps` has no class pass-through —
        // the pre-#199 `lg-diagram-copy` hook class cannot ride it). The
        // size is the page chrome's desktop action size (32) — the control
        // this button reads against; MUT:diagram-copy-size — reverting to
        // S28 turns this pin red (28px read as a tighter control beside
        // the 36px pill and the 32px header actions).
        assert!(
            html.contains("hk-icon-button-32") && html.contains("hk-icon-button-ghost"),
            "family size/variant classes missing: {html}"
        );
        // No payload attribute: the handler copies the card's raw source.
        assert!(
            !html.contains("data-copy"),
            "payload attribute resurfaced: {html}"
        );
        assert!(
            !html.contains("hi-code-highlight-copy"),
            "scaffold copy button resurfaced: {html}"
        );
    }

    /// The source pane is only the library's highlighted code body. Its outer
    /// diagram card owns the sole header, so the old nested MERMAID + Copy row
    /// can never come back through a default component invocation.
    ///
    /// MUT:diagram-source-chrome — dropping show_header/framed/copyable from
    /// the call catches the duplicate header, frame flag and copy button.
    #[test]
    fn diagram_source_has_one_outer_header_and_an_unframed_code_body() {
        let html = render_to_html(&parse("```mermaid\nflowchart TD\n  A --> B\n```\n"));
        assert_eq!(
            html.matches("lg-diagram-header").count(),
            1,
            "outer header: {html}"
        );
        // Scoped to the SOURCE pane's slice: the page never carries a
        // `hk-code-highlight-header` anywhere, so an unscoped contains()
        // is vacuously true. The header only enters the tree when
        // show_header flips on (the embedded CodeHighlight keeps its whole
        // right cluster, copy control included, behind that flag) — which
        // is exactly the regression this slice catches.
        let source_at = html
            .find("lg-diagram-source")
            .expect("the source pane must exist: {html}");
        let source_tail = &html[source_at..];
        assert!(
            !source_tail.contains("hk-code-highlight-header"),
            "nested header: {html}"
        );
        assert!(
            !source_tail.contains("hk-code-highlight-copy"),
            "nested copy: {html}"
        );
        assert!(
            html.contains("data-framed=\"false\""),
            "flush code body: {html}"
        );
        assert!(
            html.contains("hk-code-highlight-code"),
            "code body missing: {html}"
        );
        assert!(
            html.contains("source mermaid"),
            "highlight spans missing: {html}"
        );
        assert!(
            html.contains("lg-diagram-loading"),
            "SSR loading host missing: {html}"
        );
        assert!(
            html.contains("hk-spinner-centered"),
            "SSR Spinner missing: {html}"
        );
        // The live region needs a NAME, or assistive tech announces an unnamed
        // status (upstream's own loading host carries one).
        assert!(
            html.contains("aria-label=\"Loading diagram\""),
            "loading status has no accessible name: {html}"
        );
    }

    /// Only a NON-EMPTY mermaid fence gets the loading placeholder. An empty
    /// fence has nothing to render — the client's `mountPreview` returns early
    /// before it clears the canvas, so a placeholder there would spin for ever.
    /// A math card is KaTeX display output whose runtime clears the canvas
    /// itself, so a 160px stage would only flash before the formula.
    ///
    /// MUT:diagram-loading-scope — dropping the kind or the emptiness half
    /// turns one of these two cases red.
    #[test]
    fn the_loading_placeholder_only_covers_a_non_empty_mermaid_fence() {
        let empty = render_to_html(&parse("```mermaid\n\n```\n"));
        assert!(
            !empty.contains("lg-diagram-loading"),
            "empty mermaid must not spin: {empty}"
        );
        let blank = render_to_html(&parse("```mermaid\n   \n```\n"));
        assert!(
            !blank.contains("lg-diagram-loading"),
            "whitespace mermaid must not spin: {blank}"
        );
        let math = render_to_html(&parse("```math\nx^2 + y^2\n```\n"));
        assert!(
            !math.contains("lg-diagram-loading"),
            "math cards keep their own runtime, not a diagram stage: {math}"
        );
        // …and the real mermaid case still has it (the test above pins that).
        let real = render_to_html(&parse("```mermaid\nflowchart TD\n  A --> B\n```\n"));
        assert!(
            real.contains("lg-diagram-loading"),
            "a real mermaid fence keeps the placeholder: {real}"
        );
    }

    // ── live demo cards ──────────────────────────────────────────────────

    /// The SPEC §6 vectors, verbatim — every ID below is a known answer.
    const TSX: &str = "export default () => <p>hi</p>;";
    const RUST: &str = "rsx! {\n    Button { variant: ButtonVariant::Primary, \"Primary\" }\n}";

    /// The snapshots map with one entry: `RUST` → `snapshot`.
    fn snapshots(snapshot: Option<&str>) -> LiveHtml {
        snapshot
            .map(|html| (RUST.to_string(), html.to_string()))
            .into_iter()
            .collect()
    }

    /// Render `markdown` with that one snapshot behind it.
    fn live_page(markdown: &str, snapshot: Option<&str>) -> String {
        let blocks = parse(markdown);
        let mut heading_ids = lagrange_content::AnchorAllocator::for_page();
        render_seq(
            blocks.iter().map(|block| (block, None)),
            &snapshots(snapshot),
            &mut heading_ids,
        )
        .render_to_html()
    }

    /// The start tags of the card's segmented-control triggers.
    fn radio_triggers(html: &str) -> Vec<&str> {
        html.split("<button")
            .skip(1)
            .filter(|rest| rest.starts_with(|c: char| c.is_whitespace()))
            .map(|rest| &rest[..rest.find('>').unwrap()])
            .filter(|tag| tag.contains("role=\"radio\""))
            .collect()
    }

    /// The paired card: TSX first, then Rust.
    fn paired() -> String {
        live_page(
            &format!("```hikari tsx\n{TSX}\n```\n\n```hikari rust\n{RUST}\n```\n"),
            Some("<button>Primary</button>"),
        )
    }

    /// The card's whole markup, as the SPEC §2.2 structure pins it. Presence
    /// and exact start tags — the SSR emitter sorts attributes, so a start tag
    /// is deterministic, but the ORDER of siblings is asserted separately.
    ///
    /// MUT:live-card-shape — dropping any attribute, class or anchor from
    /// `render_live_card` turns its needle red; emitting the retired
    /// `.lg-live-block` markup turns the last assertions red.
    #[test]
    fn a_paired_demo_is_one_card_in_the_spec_shape() {
        let html = paired();
        // ONE card for the two fences, carrying the SPEC's demo ID (V1).
        assert_eq!(html.matches("<div class=\"lg-live\"").count(), 1, "{html}");
        assert_eq!(
            live::demo_id(Some(TSX), Some(RUST)),
            "3c385dc6dcf16ae2",
            "the card ID must be the SPEC vector"
        );
        assert!(
            html.contains(
                "<div class=\"lg-live\" data-live=\"3c385dc6dcf16ae2\" data-live-active=\"tsx\" data-live-langs=\"tsx rust\" data-view=\"preview\">"
            ),
            "root: {html}"
        );

        // Header: the language switch (data-lang triggers) on the left, the
        // view switch (data-pane) and the family copy IconButton on the right.
        assert!(
            html.contains("<div class=\"lg-live-header\"><div data-tauri-drag-region=\"false\" data-variant=\"segmented\" class=\"hk-tabs\">"),
            "header must open with the language control: {html}"
        );
        assert!(html.contains("<div class=\"lg-live-actions\">"), "{html}");
        let triggers = radio_triggers(&html);
        assert_eq!(
            triggers.len(),
            4,
            "two controls of two options: {triggers:?}"
        );
        let trigger = |needle: &str| {
            triggers
                .iter()
                .find(|tag| tag.contains(needle))
                .unwrap_or_else(|| panic!("no trigger with {needle:?}: {triggers:?}"))
        };
        // TSX is the active language: checked, tabbable, data-active.
        let tsx = trigger("data-lang=\"tsx\"");
        assert!(
            tsx.contains("aria-checked=\"true\"") && tsx.contains("data-active=\"true\""),
            "{tsx}"
        );
        assert!(!tsx.contains("tabindex=\"-1\""), "{tsx}");
        // Rust is one click away, arrow-reachable like the family control.
        let rust = trigger("data-lang=\"rust\"");
        assert!(
            rust.contains("aria-checked=\"false\"") && rust.contains("tabindex=\"-1\""),
            "{rust}"
        );
        assert!(!rust.contains("data-active"), "{rust}");
        // The view opens on Preview.
        let preview = trigger("data-pane=\"preview\"");
        assert!(preview.contains("aria-checked=\"true\""), "{preview}");
        let source = trigger("data-pane=\"source\"");
        assert!(
            source.contains("aria-checked=\"false\"") && source.contains("tabindex=\"-1\""),
            "{source}"
        );
        // Language names are literal and never translated.
        assert!(
            html.contains(">TSX</button>") && html.contains(">Rust</button>"),
            "{html}"
        );
        // The copy control is the family IconButton (ghost, 32px).
        for needle in [
            "hk-icon-button-ghost",
            "hk-icon-button-32",
            "aria-label=\"Copy code\"",
        ] {
            assert!(html.contains(needle), "missing {needle}: {html}");
        }
        assert!(html.contains("lg-live-actions\"><div data-tauri-drag-region=\"false\" data-variant=\"segmented\" class=\"hk-tabs\">"), "{html}");

        // Preview: the TSX stage carries the injection anchor the docs
        // shell's SSR step replaces (SPEC §2.1 key, V1) and its no-JS
        // fallback; the Rust stage carries the snapshot and is hidden inline.
        let key = live::tsx_key(TSX);
        assert_eq!(
            key, "bd2c999f818e038e",
            "the tsx key must be the SPEC vector"
        );
        assert!(
            html.contains(&format!(
                "<div class=\"lg-live-preview\" data-pane=\"preview\"><div class=\"lg-live-stage\" data-lang-group=\"tsx\" data-live-tsx=\"{key}\"><!--lg-live-tsx:{key}--><div class=\"lg-live-fallback\">"
            )),
            "tsx stage: {html}"
        );
        // The active stage has NO inline style: it is what a reader without
        // JavaScript sees.
        assert!(
            html.contains("</div></div><div class=\"lg-live-stage\" data-lang-group=\"rust\" style=\"display:none\"><button>Primary</button></div></div>"),
            "rust stage: {html}"
        );
        // The snapshot is HTML, not escaped text.
        assert!(!html.contains("&lt;button&gt;"), "{html}");

        // Source view: hidden as a whole, each pane hidden too, and each an
        // unframed code body.
        assert!(
            html.contains("<div class=\"lg-live-source\" data-pane=\"source\" style=\"display:none\"><div class=\"lg-live-src\" data-lang-group=\"tsx\" style=\"display:none\">"),
            "source pane: {html}"
        );
        assert!(
            html.contains(
                "<div class=\"lg-live-src\" data-lang-group=\"rust\" style=\"display:none\">"
            ),
            "{html}"
        );
        assert!(html.contains("data-framed=\"false\""), "{html}");
        assert!(
            html.contains("source rust"),
            "rust highlighting dropped: {html}"
        );
        assert_eq!(
            html.matches("lg-live-header").count(),
            1,
            "one header: {html}"
        );

        // Raw bodies: verbatim, escaped, never shown.
        assert!(
            html.contains("<pre class=\"lg-live-raw\" data-lang-group=\"tsx\" style=\"display:none\">export default () =&gt; &lt;p&gt;hi&lt;/p&gt;;</pre>"),
            "tsx raw: {html}"
        );
        // A multi-line body keeps its newlines and indentation.
        assert!(
            html.contains(&format!(
                "<pre class=\"lg-live-raw\" data-lang-group=\"rust\" style=\"display:none\">{RUST}</pre>"
            )),
            "rust raw: {html}"
        );

        // The retired card — the iframe that showed TSX source as if it were
        // HTML, the hand-written tabs — never comes back.
        for retired in [
            "lg-live-block",
            "<iframe",
            "/static/demo/",
            "lg-live-tab",
            "data-lg-source",
        ] {
            assert!(!html.contains(retired), "{retired} resurfaced: {html}");
        }
    }

    /// The order of the fences is the author's business: either way it is the
    /// same card, byte for byte.
    #[test]
    fn the_fence_order_does_not_change_the_card() {
        let rust_first = live_page(
            &format!("```hikari rust\n{RUST}\n```\n\n```hikari tsx\n{TSX}\n```\n"),
            Some("<button>Primary</button>"),
        );
        assert_eq!(paired(), rust_first);
    }

    /// A lone fence is a card of one language: a caption instead of a switch,
    /// and — for Rust with no TSX twin — no injection anchor at all.
    #[test]
    fn a_lone_rust_fence_is_a_single_language_card() {
        for info in ["hikari", "hikari rust", "hikari:rust"] {
            let html = live_page(
                &format!("```{info}\n{RUST}\n```\n"),
                Some("<button>x</button>"),
            );
            let id = live::demo_id(None, Some(RUST));
            assert_eq!(id, "7f096bcfabbb70bb", "SPEC vector V3");
            assert!(
                html.contains(&format!(
                    "<div class=\"lg-live\" data-live=\"{id}\" data-live-active=\"rust\" data-live-langs=\"rust\" data-view=\"preview\">"
                )),
                "{info}: {html}"
            );
            assert!(
                html.contains("<span class=\"lg-live-lang\">Rust</span>"),
                "{info}: {html}"
            );
            assert!(
                !html.contains("data-lang="),
                "{info}: a lone fence has no switch: {html}"
            );
            assert!(
                !html.contains("data-live-tsx") && !html.contains("<!--lg-live-tsx:"),
                "{info}: {html}"
            );
            // The one stage is on show, with its snapshot.
            assert!(
                html.contains("<div class=\"lg-live-stage\" data-lang-group=\"rust\"><button>x</button></div>"),
                "{info}: {html}"
            );
            assert!(!html.contains("lg-live-unavailable"), "{info}: {html}");
            assert_eq!(html.matches("lg-live-raw").count(), 1, "{info}: {html}");
        }
    }

    #[test]
    fn a_lone_tsx_fence_opens_on_its_fallback() {
        let html = live_page(&format!("```hikari tsx\n{TSX}\n```\n"), None);
        assert!(
            html.contains("<div class=\"lg-live\" data-live=\"07256a06c2996d42\" data-live-active=\"tsx\" data-live-langs=\"tsx\" data-view=\"preview\">"),
            "{html}"
        );
        assert!(
            html.contains("<span class=\"lg-live-lang\">TSX</span>"),
            "{html}"
        );
        // No Rust stage — so nothing to call unavailable.
        assert!(!html.contains("data-lang-group=\"rust\""), "{html}");
        assert!(!html.contains("lg-live-unavailable"), "{html}");
        assert!(
            html.contains("<!--lg-live-tsx:bd2c999f818e038e-->"),
            "{html}"
        );
    }

    /// A snapshot and the "unavailable" note are mutually exclusive: exactly
    /// one of them is in the stage.
    #[test]
    fn a_missing_snapshot_shows_the_note_and_a_present_one_does_not() {
        let missing = live_page("```hikari rust\nR\n```\n", None);
        assert!(
            missing.contains("<div class=\"lg-live-stage\" data-lang-group=\"rust\"><div class=\"lg-live-unavailable\">Live preview unavailable for this example.</div></div>"),
            "{missing}"
        );
        // A different body than the one that has a snapshot is unavailable too.
        let other = live_page(
            "```hikari rust\nrsx! { Other {} }\n```\n",
            Some("<button>x</button>"),
        );
        assert!(other.contains("lg-live-unavailable"), "{other}");
        assert_eq!(paired().matches("lg-live-unavailable").count(), 0);
    }

    /// Anything but blank lines between two fences keeps them two cards.
    #[test]
    fn a_paragraph_between_the_fences_makes_two_cards() {
        let html = live_page(
            &format!("```hikari tsx\n{TSX}\n```\n\nbetween\n\n```hikari rust\n{RUST}\n```\n"),
            Some("<button>x</button>"),
        );
        assert_eq!(html.matches("<div class=\"lg-live\"").count(), 2, "{html}");
        let split = html.find("<p>between</p>").unwrap();
        let (tsx_card, rust_card) = (&html[..split], &html[split..]);
        assert!(
            tsx_card.contains("data-live-langs=\"tsx\"")
                && tsx_card.contains("data-live=\"07256a06c2996d42\""),
            "{tsx_card}"
        );
        assert!(
            rust_card.contains("data-live-langs=\"rust\"")
                && rust_card.contains("data-live=\"7f096bcfabbb70bb\""),
            "{rust_card}"
        );
        // The paragraph is still between them, each card closed.
        assert!(
            html.contains("</div><p>between</p><div class=\"lg-live\""),
            "{html}"
        );
    }

    /// A fence nested in a container gets its snapshot too — the first card
    /// renderer only looked at top-level blocks, so a quoted or listed demo
    /// always said "unavailable".
    #[test]
    fn fences_inside_containers_get_their_snapshots() {
        let quote = live_page(
            &format!("> ```hikari rust\n> {RUST}\n> ```\n"),
            Some("<button>x</button>"),
        );
        assert!(
            quote.contains("<blockquote><div class=\"lg-live\""),
            "{quote}"
        );
        assert!(
            quote.contains("<button>x</button>") && !quote.contains("lg-live-unavailable"),
            "{quote}"
        );
        let indented = |body: &str| {
            body.lines()
                .map(|line| format!("  {line}\n"))
                .collect::<String>()
        };
        let list = live_page(
            &format!(
                "- demo:\n\n  ```hikari tsx\n{}  ```\n\n  ```hikari rust\n{}  ```\n",
                indented(TSX),
                indented(RUST)
            ),
            Some("<button>x</button>"),
        );
        assert!(
            list.contains("<li>demo:<div class=\"lg-live\" data-live=\"3c385dc6dcf16ae2\""),
            "{list}"
        );
        assert!(list.contains("<button>x</button>"), "{list}");
    }

    /// A body that begins with a newline keeps it: the HTML parser drops ONE
    /// newline after a `<pre>` start tag, so the pane ships a sacrificial one.
    #[test]
    fn a_raw_body_survives_the_pre_newline_rule() {
        let html = live_page("```hikari rust\n\n    rsx! { p {} }\n```\n", None);
        assert!(
            html.contains("style=\"display:none\">\n\n    rsx! { p {} }</pre>"),
            "{html}"
        );
        // …and one that does not, gets none.
        assert!(
            paired().contains("style=\"display:none\">rsx! {\n    Button"),
            "{}",
            paired()
        );
    }

    /// Both source panes are really highlighted: Rust and TSX both carry
    /// syntect token classes, so the Source view is not escaped plain text.
    #[test]
    fn both_source_panes_are_highlighted() {
        let html = paired();
        assert!(html.contains("<span class=\"source rust\""), "{html}");
        // TSX has no grammar of its own in syntect's default set; it is
        // highlighted as JavaScript (see `highlight::highlight`).
        assert!(
            html.contains("<span class=\"source js\""),
            "tsx is not highlighted: {html}"
        );
        assert!(html.contains("storage type function arrow js"), "{html}");
    }

    #[test]
    fn ordered_list_numbers_once_via_the_list_element() {
        let html = render_to_html(&parse("1. one\n2. two\n"));
        // The browser paints 1./2. from <ol>; a per-item badge on top of that
        // was the "1. 1" double numbering on every doc site.
        assert!(
            html.contains("<ol><li>one</li>"),
            "unexpected markup: {html}"
        );
        assert!(!html.contains("hk-badge"), "badge still rendered: {html}");
        assert_eq!(html.matches("<ol>").count(), 1, "one list expected: {html}");
    }

    #[test]
    fn ordered_list_start_number_reaches_the_list_element() {
        let html = render_to_html(&parse("3. three\n4. four\n"));
        assert!(
            html.contains("<ol start=\"3\">"),
            "start number lost: {html}"
        );
        assert!(html.contains("<li>three</li>"), "{html}");
    }

    #[test]
    fn nested_list_renders_inside_the_parent_item() {
        let html = render_to_html(&parse("1. parent\n   - child\n2. second\n"));
        assert!(
            html.contains("<li>parent<ul><li>child</li></ul></li>"),
            "nesting lost: {html}"
        );
    }

    #[test]
    fn unordered_list_keeps_plain_items() {
        let html = render_to_html(&parse("- a\n- b\n"));
        assert_eq!(html, "<ul><li>a</li><li>b</li></ul>");
    }

    #[test]
    fn theme_fragment_github_spelling() {
        assert_eq!(
            split_image_theme_fragment("shot.webp#gh-light-mode-only"),
            ("shot.webp", Some(ImageScheme::Light))
        );
        assert_eq!(
            split_image_theme_fragment("shot.webp#gh-dark-mode-only"),
            ("shot.webp", Some(ImageScheme::Dark))
        );
    }

    #[test]
    fn theme_fragment_mkdocs_aliases() {
        assert_eq!(
            split_image_theme_fragment("../a/b.webp#only-light"),
            ("../a/b.webp", Some(ImageScheme::Light))
        );
        assert_eq!(
            split_image_theme_fragment("../a/b.webp#only-dark"),
            ("../a/b.webp", Some(ImageScheme::Dark))
        );
    }

    #[test]
    fn theme_fragment_untagged_passthrough() {
        assert_eq!(split_image_theme_fragment("shot.webp"), ("shot.webp", None));
        // A fragment that is not a scheme marker stays part of the URL.
        assert_eq!(
            split_image_theme_fragment("sprite.svg#icon"),
            ("sprite.svg#icon", None)
        );
        // The marker only counts at the very end of the URL.
        assert_eq!(
            split_image_theme_fragment("a.webp#only-dark/b.webp"),
            ("a.webp#only-dark/b.webp", None)
        );
    }

    #[test]
    fn theme_tagged_image_renders_variant_class_and_strips_fragment() {
        let blocks = parse("![Shot](../shots/dashboard.webp#gh-light-mode-only)");
        let html = render_to_html(&blocks);
        assert!(
            html.contains("class=\"lg-img-only-light\""),
            "variant class missing in: {html}"
        );
        assert!(
            html.contains("src=\"../shots/dashboard.webp\""),
            "fragment not stripped from src in: {html}"
        );
        assert!(
            !html.contains("gh-light-mode-only"),
            "URL fragment leaked into the output: {html}"
        );
    }

    #[test]
    fn untagged_image_keeps_default_render() {
        let blocks = parse("![Shot](../shots/dashboard.webp)");
        let html = render_to_html(&blocks);
        assert!(
            !html.contains("lg-img-only-"),
            "unexpected variant class: {html}"
        );
        assert!(
            html.contains("src=\"../shots/dashboard.webp\""),
            "image src missing in: {html}"
        );
    }

    // ── heading anchors ──────────────────────────────────────────────────

    /// MUT:heading-id-omitted — every heading carries an `id` so a
    /// `#fragment` link has something to resolve to; before this the site
    /// emitted bare `<h{level}>` and no in-page link ever jumped.
    #[test]
    fn headings_carry_a_slug_id() {
        let html = render_to_html(&parse(
            "# Getting Started\n\n## What's new?\n\n### already-Existing\n",
        ));
        assert!(html.contains("<h1 id=\"getting-started\">"), "{html}");
        assert!(html.contains("<h2 id=\"whats-new\">"), "{html}");
        assert!(html.contains("<h3 id=\"already-existing\">"), "{html}");
    }

    /// MUT:heading-id-cjk — the slug keeps letters beyond ASCII (the
    /// `slugify_anchor` contract), so localized headings get a usable id.
    #[test]
    fn heading_ids_keep_non_ascii_letters() {
        let html = render_to_html(&parse(
            "## 错误\n\n## Authentifizierung\n\n## Install & Setup\n",
        ));
        assert!(html.contains("<h2 id=\"错误\">"), "{html}");
        assert!(html.contains("<h2 id=\"authentifizierung\">"), "{html}");
        assert!(html.contains("<h2 id=\"install-setup\">"), "{html}");
    }

    /// MUT:heading-id-dedup — two same-text headings never share an id: the
    /// first keeps the bare slug, the second gets `-2` (the convention
    /// `slugify_anchor` documents).
    #[test]
    fn repeated_headings_get_a_numeric_suffix() {
        let html = render_to_html(&parse("## Overview\n\n## Overview\n\n## Overview\n"));
        assert!(html.contains("<h2 id=\"overview\">"), "{html}");
        assert!(html.contains("<h2 id=\"overview-2\">"), "{html}");
        assert!(html.contains("<h2 id=\"overview-3\">"), "{html}");
    }

    /// MUT:heading-id-nested-scope — a heading inside a blockquote, a list
    /// item, a `<div align="center">` or a `<div>` block shares the document's
    /// dedup set with the top-level headings, so a repeat across the
    /// nesting boundary is still disambiguated.
    #[test]
    fn nested_headings_share_the_document_dedup_set() {
        // Real container syntax (this parser has no `:::` fence): a
        // blockquote, a list item, `<div align="center">` (the Center arm)
        // and a plain `<div>` (the Div arm) — each nested heading takes its
        // slot from the SAME allocator as the top-level ones.
        let html = render_to_html(&parse(
            "## Notes\n\n> ## Notes\n\n- item\n\n  ## Notes\n\n<div align=\"center\">\n\n## Notes\n\n</div>\n\n<div>\n\n## Notes\n\n</div>\n",
        ));
        for id in ["notes", "notes-2", "notes-3", "notes-4", "notes-5"] {
            assert!(
                html.contains(&format!("<h2 id=\"{id}\">")),
                "missing id {id}: {html}"
            );
        }
        // The Center arm really ran: the text-align wrapper is emitted.
        assert!(html.contains("text-align:center"), "{html}");
    }

    /// MUT:heading-id-inline-text — the slug comes from the heading's plain
    /// text (emphasis, code and links flattened), the way a reader sees it.
    #[test]
    fn heading_id_uses_the_flattened_inline_text() {
        let html = render_to_html(&parse("## The `rpc` **wire** and [links](#x)\n"));
        assert!(
            html.contains("<h2 id=\"the-rpc-wire-and-links\">"),
            "{html}"
        );
    }

    /// MUT:heading-id-empty — a heading whose text slugs to nothing falls back
    /// to `section` (the knowledge layer's rule, now shared), never to an
    /// empty or bare-`-2` id; a second such heading takes `section-2`.
    #[test]
    fn heading_with_no_slug_text_falls_back_to_section() {
        let html = render_to_html(&parse("## !!!\n\ntext\n\n## ???\n"));
        assert!(html.contains("<h2 id=\"section\">"), "{html}");
        assert!(html.contains("<h2 id=\"section-2\">"), "{html}");
        assert!(html.contains("text"), "{html}");
    }

    /// MUT:heading-id-shell-reserved — a heading must never take an id the
    /// docs shell owns: `lagrange-docs-root` is the shell root (looked up by
    /// id) and `#lagrange-page-data` is the hydration payload; `## Lagrange
    /// docs root` gets `lagrange-docs-root-2`. The retired bare `app`
    /// reservation is gone with the namespaced root id — the engine no longer
    /// claims a word live-demo snapshots legitimately emit.
    #[test]
    fn heading_ids_never_shadow_the_docs_shell() {
        let html = render_to_html(&parse(
            "## App\n\n## Lagrange docs root\n\n## Lagrange page data\n",
        ));
        // `app` is NOT reserved any more: the shell root moved to
        // `lagrange-docs-root`, so the heading takes the bare slug.
        assert!(html.contains("<h2 id=\"app\">"), "{html}");
        assert!(html.contains("<h2 id=\"lagrange-docs-root-2\">"), "{html}");
        assert!(html.contains("<h2 id=\"lagrange-page-data-2\">"), "{html}");
        assert!(!html.contains("<h2 id=\"lagrange-docs-root\">"), "{html}");
    }

    /// MUT:heading-id-literal-suffix — a literal heading whose slug equals
    /// an earlier generated suffix still gets its own id; a per-base
    /// counter would hand out `overview-2` twice.
    #[test]
    fn a_literal_heading_never_collides_with_a_generated_suffix() {
        let html = render_to_html(&parse(
            "## Overview\n\n## Overview\n\n## Overview-2\n\n## Note\n\n## Note-2\n",
        ));
        assert!(html.contains("<h2 id=\"overview\">"), "{html}");
        assert!(html.contains("<h2 id=\"overview-2\">"), "{html}");
        assert!(html.contains("<h2 id=\"overview-2-2\">"), "{html}");
        assert!(html.contains("<h2 id=\"note\">"), "{html}");
        assert!(html.contains("<h2 id=\"note-2\">"), "{html}");
        assert_eq!(html.matches("id=\"overview-2\"").count(), 1, "{html}");
        assert_eq!(html.matches("id=\"note-2\"").count(), 1, "{html}");
    }

    /// MUT:heading-id-raw-html-skipped — inline HTML is markup, not heading
    /// text: it never reaches the slug (the shared flattener drops it), so
    /// the id is the text a reader sees and a `#a-b` link written from the
    /// visible heading resolves.
    #[test]
    fn heading_id_ignores_raw_inline_html() {
        let html = render_to_html(&parse("## A <br/> B\n"));
        assert!(html.contains("<h2 id=\"a-b\">"), "{html}");
    }
}

//! Diagram fences (```mermaid / ```math) — the needs collection that gates
//! the KaTeX vendor assets, and the diagram KINDS the renderer maps to body
//! cards.
//!
//! Mermaid diagrams render through hikari's own first-party engine at
//! hydration (`@celestia-island/hikari/mermaid`) — no vendored mermaid
//! runtime ships from this side. KaTeX display math keeps the vendored
//! runtime: the shell template injects the `<link>`/`<script defer>` pair
//! on pages whose manifest carries `math`, and [`write_vendor_assets`]
//! writes the files under `assets/vendor/` when any page needs them.

use crate::markdown::{Block, DiagramKind, SpannedBlock};

/// Which diagram runtimes a set of parsed pages requires.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct DiagramNeeds {
    pub math: bool,
}

impl DiagramNeeds {
    pub fn any(self) -> bool {
        self.math
    }

    /// Union of two flag sets — used to fold every language variant of a
    /// page (and every page of the build) into one set of flags.
    pub fn merge(&mut self, other: DiagramNeeds) {
        self.math |= other.math;
    }
}

/// Scan parsed blocks (recursing into containers) for diagram fences.
pub fn collect_needs(blocks: &[SpannedBlock]) -> DiagramNeeds {
    let mut needs = DiagramNeeds::default();
    collect_needs_inner(blocks, &mut needs);
    needs
}

fn collect_needs_inner(blocks: &[SpannedBlock], out: &mut DiagramNeeds) {
    for sb in blocks {
        match &sb.block {
            Block::Diagram { kind, .. } => match kind {
                DiagramKind::Math => out.math = true,
                DiagramKind::Mermaid => {} // hikari-side engine; no vendor asset
            },
            Block::Blockquote(inner) => collect_needs_inner(inner, out),
            Block::Center(inner) => collect_needs_inner(inner, out),
            Block::Div { children, .. } => collect_needs_inner(children, out),
            _ => {}
        }
    }
}

/// Vendored runtime files written to `<out>/assets/vendor/` when any page in
/// the build needs them (see VENDORED.md in this directory for provenance).
/// Bytes for fonts; the CSS references `fonts/*.woff2` relative to itself,
/// so the directory layout must stay `katex.min.css` + `fonts/`.
pub const VENDOR_ASSETS: &[(&str, &[u8])] = &[
    ("katex.min.js", include_bytes!("vendor/katex.min.js")),
    ("katex.min.css", include_bytes!("vendor/katex.min.css")),
    (
        "fonts/KaTeX_AMS-Regular.woff2",
        include_bytes!("vendor/fonts/KaTeX_AMS-Regular.woff2"),
    ),
    (
        "fonts/KaTeX_Caligraphic-Bold.woff2",
        include_bytes!("vendor/fonts/KaTeX_Caligraphic-Bold.woff2"),
    ),
    (
        "fonts/KaTeX_Caligraphic-Regular.woff2",
        include_bytes!("vendor/fonts/KaTeX_Caligraphic-Regular.woff2"),
    ),
    (
        "fonts/KaTeX_Fraktur-Bold.woff2",
        include_bytes!("vendor/fonts/KaTeX_Fraktur-Bold.woff2"),
    ),
    (
        "fonts/KaTeX_Fraktur-Regular.woff2",
        include_bytes!("vendor/fonts/KaTeX_Fraktur-Regular.woff2"),
    ),
    (
        "fonts/KaTeX_Main-Bold.woff2",
        include_bytes!("vendor/fonts/KaTeX_Main-Bold.woff2"),
    ),
    (
        "fonts/KaTeX_Main-BoldItalic.woff2",
        include_bytes!("vendor/fonts/KaTeX_Main-BoldItalic.woff2"),
    ),
    (
        "fonts/KaTeX_Main-Italic.woff2",
        include_bytes!("vendor/fonts/KaTeX_Main-Italic.woff2"),
    ),
    (
        "fonts/KaTeX_Main-Regular.woff2",
        include_bytes!("vendor/fonts/KaTeX_Main-Regular.woff2"),
    ),
    (
        "fonts/KaTeX_Math-BoldItalic.woff2",
        include_bytes!("vendor/fonts/KaTeX_Math-BoldItalic.woff2"),
    ),
    (
        "fonts/KaTeX_Math-Italic.woff2",
        include_bytes!("vendor/fonts/KaTeX_Math-Italic.woff2"),
    ),
    (
        "fonts/KaTeX_SansSerif-Bold.woff2",
        include_bytes!("vendor/fonts/KaTeX_SansSerif-Bold.woff2"),
    ),
    (
        "fonts/KaTeX_SansSerif-Italic.woff2",
        include_bytes!("vendor/fonts/KaTeX_SansSerif-Italic.woff2"),
    ),
    (
        "fonts/KaTeX_SansSerif-Regular.woff2",
        include_bytes!("vendor/fonts/KaTeX_SansSerif-Regular.woff2"),
    ),
    (
        "fonts/KaTeX_Script-Regular.woff2",
        include_bytes!("vendor/fonts/KaTeX_Script-Regular.woff2"),
    ),
    (
        "fonts/KaTeX_Size1-Regular.woff2",
        include_bytes!("vendor/fonts/KaTeX_Size1-Regular.woff2"),
    ),
    (
        "fonts/KaTeX_Size2-Regular.woff2",
        include_bytes!("vendor/fonts/KaTeX_Size2-Regular.woff2"),
    ),
    (
        "fonts/KaTeX_Size3-Regular.woff2",
        include_bytes!("vendor/fonts/KaTeX_Size3-Regular.woff2"),
    ),
    (
        "fonts/KaTeX_Size4-Regular.woff2",
        include_bytes!("vendor/fonts/KaTeX_Size4-Regular.woff2"),
    ),
    (
        "fonts/KaTeX_Typewriter-Regular.woff2",
        include_bytes!("vendor/fonts/KaTeX_Typewriter-Regular.woff2"),
    ),
];

/// Emit the vendored runtime files under `<out>/assets/vendor/`.
pub fn write_vendor_assets(out: &std::path::Path) -> std::io::Result<()> {
    let dir = out.join("assets").join("vendor");
    for (name, bytes) in VENDOR_ASSETS {
        let path = dir.join(name);
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::write(&path, bytes)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::markdown::parse_doc;

    #[test]
    fn mermaid_fence_is_a_diagram_not_a_code_block() {
        let blocks = parse_doc("```mermaid\ngraph TD;\n  A-->B;\n```\n");
        assert_eq!(blocks.len(), 1);
        assert_eq!(
            blocks[0].block,
            Block::Diagram {
                kind: DiagramKind::Mermaid,
                source: "graph TD;\n  A-->B;".to_string(),
            }
        );
        let needs = collect_needs(&blocks);
        assert!(!needs.math, "mermaid needs no vendor asset");
    }

    #[test]
    fn math_aliases_all_route_to_katex() {
        for info in ["math", "latex", "katex"] {
            let src = format!("```{info}\nE = mc^2\n```\n");
            let blocks = parse_doc(&src);
            assert!(
                matches!(
                    &blocks[0].block,
                    Block::Diagram {
                        kind: DiagramKind::Math,
                        source,
                    } if source == "E = mc^2"
                ),
                "fence '{info}' did not produce a math diagram: {:?}",
                blocks[0].block
            );
        }
    }

    #[test]
    fn nested_diagrams_are_found_and_flags_merge() {
        let blocks = parse_doc("> ```math\n> x^2\n>\n\n<div class=\"note\">\n\n```mermaid\ngraph LR;A-->B\n```\n\n</div>\n");
        let needs = collect_needs(&blocks);
        assert!(needs.math, "needs: {needs:?}");
        let mut page = DiagramNeeds::default();
        page.merge(needs);
        page.merge(DiagramNeeds::default());
        assert!(page.any());
    }
}

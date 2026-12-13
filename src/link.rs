//! Lagrange's own text link — the anchor every markdown link renders through.
//!
//! # Why this is local
//!
//! It used to be hikari's `basic::link`, component and sheet both.
//! hikari #1859 (`d023dc3a`, released in 0.6.6) retired it as caller-free —
//! true inside hikari, false here: `render` renders every markdown link
//! through it, and the docs shell's component registry carried the
//! component's stylesheet. Without the sheet every link on every page would
//! have become a bare unstyled anchor, so markup and sheet both came along,
//! byte for byte.

use hikari_components::styled::StyledComponent;
use tairitsu_vdom::{el, VNode};

/// What lagrange passes to the link. The old component's other fields
/// (`target`, `class`, `style`) lagrange never passed, and their attributes
/// were only emitted when set — the wire never carried them.
pub struct LinkProps {
    /// Destination (`href`).
    pub href: String,
    /// The link text — the paragraph's inline nodes.
    pub children: VNode,
}

/// Render the anchor: `a.hk-link` with the href and nothing else. The name
/// stays the old component's (non-snake-case); the call site reads as it
/// did, minus the struct-update rest it no longer needs.
#[allow(non_snake_case)]
pub fn Link(props: LinkProps) -> VNode {
    VNode::Element(Box::new(
        el("a")
            .attr("href", props.href)
            .class("hk-link")
            .child(props.children),
    ))
}

/// The link's stylesheet for the docs shell's component registry.
pub struct LinkComponent;

impl StyledComponent for LinkComponent {
    /// The old component's sheet as hikari 0.6.5's registry emitted it — the
    /// compiled `link.scss`, rule for rule. The leading keyframes are the
    /// theme mixins the sheet pulled in; they rode along in the old
    /// registration too.
    fn styles() -> &'static str {
        STYLES
    }

    fn name() -> &'static str {
        "link"
    }
}

const STYLES: &str = r#"@charset "UTF-8";
/* Apple-style stack + CJK UI tail — keep in sync with packages/vue/src/theme/fontContext.ts */
@keyframes pulse {
  0%, 100% {
    opacity: 1;
  }
  50% {
    opacity: 0.7;
  }
}
@keyframes ambient-move {
  0%, 100% {
    transform: translate(0, 0) scale(1);
  }
  25% {
    transform: translate(5%, 5%) scale(1.05);
  }
  50% {
    transform: translate(0, 10%) scale(1.1);
  }
  75% {
    transform: translate(-5%, 5%) scale(1.05);
  }
}
@keyframes pulse-glow-animation {
  0%, 100% {
    opacity: 0;
    transform: translate(-50%, -50%) scale(0.8);
  }
  50% {
    opacity: 0.3;
    transform: translate(-50%, -50%) scale(1.2);
  }
}
@keyframes expand-horizontal {
  from {
    opacity: 0;
    transform: scaleX(0);
    transform-origin: center;
  }
  to {
    opacity: 1;
    transform: scaleX(1);
    transform-origin: center;
  }
}
@keyframes collapse-vertical {
  from {
    opacity: 0;
    transform: scaleY(0);
    transform-origin: center;
  }
  to {
    opacity: 1;
    transform: scaleY(1);
    transform-origin: center;
  }
}
@keyframes slide-in-left {
  from {
    opacity: 0;
    transform: translateX(-20px);
  }
  to {
    opacity: 1;
    transform: translateX(0);
  }
}
@keyframes slide-in-right {
  from {
    opacity: 0;
    transform: translateX(20px);
  }
  to {
    opacity: 1;
    transform: translateX(0);
  }
}
@keyframes slide-in-top {
  from {
    opacity: 0;
    transform: translateY(-20px);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
}
@keyframes slide-in-bottom {
  from {
    opacity: 0;
    transform: translateY(20px);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
}
@keyframes fade-in-scale {
  from {
    opacity: 0;
    transform: scale(0.9);
  }
  to {
    opacity: 1;
    transform: scale(1);
  }
}
@keyframes fade-out-scale {
  from {
    opacity: 1;
    transform: scale(1);
  }
  to {
    opacity: 0;
    transform: scale(0.9);
  }
}
@keyframes blur-in {
  from {
    opacity: 0;
    filter: blur(10px);
  }
  to {
    opacity: 1;
    filter: blur(0);
  }
}
@keyframes bounce-in {
  0% {
    opacity: 0;
    transform: scale(0.3);
  }
  50% {
    transform: scale(1.05);
  }
  70% {
    transform: scale(0.9);
  }
  100% {
    opacity: 1;
    transform: scale(1);
  }
}
.hk-link {
  display: inline-flex;
  align-items: center;
  gap: 0.25rem;
  color: var(--hi-color-primary, var(--hi-primary, #FFB3A7));
  text-decoration: none;
  cursor: pointer;
  font-weight: 500;
  transition: color 150ms cubic-bezier(0.4, 0, 0.2, 1), background-color 150ms cubic-bezier(0.4, 0, 0.2, 1), transform 150ms cubic-bezier(0.4, 0, 0.2, 1);
  position: relative;
}
.hk-link:hover {
  color: var(--hi-button-primary-hover, rgba(255, 192, 203, 0.85));
  text-decoration: underline;
  text-underline-offset: 3px;
  text-decoration-thickness: 1px;
}
.hk-link:focus-visible {
  outline: 2px solid var(--hi-color-primary, var(--hi-primary));
  outline-offset: 2px;
  border-radius: var(--radius-xs, 2px);
}
.hk-link:active {
  color: var(--hi-button-primary-dark, #FF9AA9);
  transform: scale(0.97);
}
.hk-link:visited {
  color: var(--hi-secondary, #519A73);
}
.hk-link.is-disabled, .hk-link[aria-disabled=true], .hk-link:disabled {
  color: var(--hi-text-disabled, rgba(80, 97, 109, 0.35));
  cursor: not-allowed;
  text-decoration: none;
  pointer-events: none;
}

.hk-link-xs {
  font-size: 0.75rem;
}

.hk-link-sm {
  font-size: 0.875rem;
}

.hk-link-md {
  font-size: 1rem;
}

.hk-link-lg {
  font-size: 1.125rem;
}

.hk-link-default {
  color: var(--hi-color-primary, var(--hi-primary, #FFB3A7));
}
.hk-link-default:hover {
  color: var(--hi-button-primary-hover, rgba(255, 192, 203, 0.85));
}
.hk-link-default:active {
  color: var(--hi-button-primary-dark, #FF9AA9);
}

.hk-link-secondary {
  color: var(--hi-secondary, #519A73);
}
.hk-link-secondary:hover {
  color: var(--hi-button-secondary-hover, rgba(81, 154, 115, 0.8));
}
.hk-link-secondary:active {
  color: var(--hi-button-secondary-dark, #3D7657);
}

.hk-link-danger {
  color: var(--hi-danger-fg, #a62937);
}
.hk-link-danger:hover {
  color: var(--hi-danger-fg, #a62937);
  filter: brightness(1.12);
}
.hk-link-danger:active {
  color: var(--hi-danger-fg, #a62937);
  filter: brightness(0.92);
}

.hk-link-icon {
  gap: 0.375rem;
}
.hk-link-icon svg,
.hk-link-icon .hk-icon {
  width: 1em;
  height: 1em;
  flex-shrink: 0;
  transition: transform 150ms cubic-bezier(0.4, 0, 0.2, 1);
}
.hk-link-icon:hover svg, .hk-link-icon:hover .hk-icon {
  transform: translateX(2px);
}

.hk-link-underlined {
  text-decoration: underline;
  text-underline-offset: 3px;
}
.hk-link-underlined:hover {
  text-decoration-thickness: 2px;
}

.hk-link-ghost {
  color: var(--hi-text-primary, #262626);
}
.hk-link-ghost:hover {
  color: var(--hi-color-primary, var(--hi-primary, #FFB3A7));
  text-decoration: underline;
  text-underline-offset: 3px;
}

.hk-link-external::after {
  content: "";
  display: inline-block;
  width: 14px;
  height: 14px;
  margin-left: 4px;
  background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='currentColor' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6'/%3E%3Cpolyline points='15 3 21 3 21 9'/%3E%3Cline x1='10' y1='14' x2='21' y2='3'/%3E%3C/svg%3E");
  background-repeat: no-repeat;
  background-position: center;
  background-size: contain;
  opacity: 0.5;
  transition: opacity 150ms cubic-bezier(0.4, 0, 0.2, 1);
}

.hk-link-external:hover::after {
  opacity: 1;
}

@media (prefers-reduced-motion: reduce) {
  .hk-link {
    transition: none;
  }
  .hk-link:active {
    transform: none;
  }
  .hk-link-icon:hover svg,
.hk-link-icon:hover .hk-icon {
    transform: none;
  }
}
"#;

//! Markdown parsing facilities (pest-based).

pub mod ast;
mod parser;

pub use ast::{walk_block_headings, walk_headings};
pub use ast::{Block, DiagramKind, Inline, ListItem, SourceSpan, SpanFields, SpannedBlock};
pub(crate) use parser::inline_plain_text;
pub use parser::{parse, parse_doc};

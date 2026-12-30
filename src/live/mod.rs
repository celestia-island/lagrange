//! Build-time live demos — the ```` ```hikari tsx ```` / ```` ```hikari rust ````
//! fences.
//!
//! A hikari fence is ONE implementation of ONE example. Two adjacent fences
//! (nothing but blank lines between them) are one demo card: a TSX module the
//! docs shell mounts in the browser, and a Rust `rsx!` tree lagrange compiles
//! and executes at build time for a static snapshot. Which language comes
//! first does not matter, and a lone fence is a card of one language.
//!
//! This module owns what every consumer has to agree on:
//!
//! - the demo's IDENTITY — [`tsx_key`], [`rust_key`] and [`demo_id`] are
//!   content hashes the Node side recomputes with `node:crypto`, so the byte
//!   they hash is pinned (`<kind>\x1f` + the `trim_end()`ed fence body);
//! - the PAIRING — [`Pairing`] merges adjacent fences and [`collect_demos`]
//!   flattens a page into cards in document order; the renderer and the
//!   manifest walk the same cursor, so a card on the page and an entry in
//!   `docs-manifest.json` can never disagree about what a demo is;
//! - the COMPILE PIPELINE — [`compile`] writes one temporary workspace with a
//!   `[[bin]]` per unique Rust body, builds it in a single pass, executes
//!   each binary for its HTML and — when the whole-workspace build fails —
//!   rebuilds one binary at a time so only the examples that really fail end
//!   up without a preview. The toolchain calls live in [`compiler`] behind a
//!   trait, so the pipeline's own tests run against a fake.
//! - the SNAPSHOT GUARDS — after an example runs, its HTML is scanned:
//!   an id equal to the docs shell's mount root ([`DOCS_SHELL_ROOT_ID`])
//!   is a demo failure (fatal under strict mode; otherwise the card loses
//!   its preview), and one id emitted by two different snapshots on one
//!   page is a warning.
//!
//! Strict mode (`LAGRANGE_LIVE_STRICT=1`) turns any failed example into a
//! failed build that names the fence; without it a failure is a warning and
//! the card says its preview is unavailable.

pub mod compiler;

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};

use anyhow::Result;
use sha2::{Digest, Sha256};
use tracing::{info, warn};

pub use self::compiler::{BuildError, DemoCompiler, LiveSettings};
use crate::markdown::{Block, SpannedBlock};

// ── identity ──────────────────────────────────────────────────────────────

/// Which implementation a hikari fence carries.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LiveLang {
    Tsx,
    Rust,
}

impl LiveLang {
    /// The label the parser records on the fence and the value every
    /// `data-lang-group` / `data-live-active` attribute carries.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Tsx => "tsx",
            Self::Rust => "rust",
        }
    }

    /// The card's language caption. Never translated.
    pub fn label(self) -> &'static str {
        match self {
            Self::Tsx => "TSX",
            Self::Rust => "Rust",
        }
    }

    /// The language of a fence's recorded label. Only `tsx` is TSX: the bare
    /// ```` ```hikari ```` form carries none, and an unknown colon label has
    /// always read as Rust — both still do.
    pub fn of_fence(lang: Option<&str>) -> Self {
        match lang {
            Some("tsx") => Self::Tsx,
            _ => Self::Rust,
        }
    }
}

/// First 16 hex characters of the SHA-256 of the concatenated parts.
fn hex16(parts: &[&str]) -> String {
    let mut hasher = Sha256::new();
    for part in parts {
        hasher.update(part.as_bytes());
    }
    let digest = hasher.finalize();
    let mut out = String::with_capacity(16);
    for byte in &digest[..8] {
        use std::fmt::Write as _;
        let _ = write!(out, "{byte:02x}");
    }
    out
}

/// Identity of a TSX body: `sha256("tsx\x1f" + source)[..16]`.
pub fn tsx_key(source: &str) -> String {
    hex16(&["tsx\x1f", source])
}

/// Identity of a Rust body: `sha256("rust\x1f" + source)[..16]`.
pub fn rust_key(source: &str) -> String {
    hex16(&["rust\x1f", source])
}

/// Identity of a demo card: `sha256("demo\x1f" + tsx + "\x1e" + rust)[..16]`,
/// where a missing implementation hashes as the empty string. Only the two
/// bodies take part, so the card keeps its ID whichever fence is written
/// first.
pub fn demo_id(tsx: Option<&str>, rust: Option<&str>) -> String {
    hex16(&["demo\x1f", tsx.unwrap_or(""), "\x1e", rust.unwrap_or("")])
}

/// What [`compile`] hands the renderer: snapshot HTML by the Rust fence body
/// it was built from.
pub type LiveHtml = HashMap<String, String>;

/// The first line of a fence body, for failure reports.
fn first_line(source: &str) -> String {
    source.lines().next().unwrap_or("").trim().to_string()
}

// ── fences and cards ──────────────────────────────────────────────────────

/// One located hikari fence body.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Fence<'a> {
    pub lang: LiveLang,
    /// The fence body, `trim_end()`ed and otherwise verbatim — the exact text
    /// the keys hash and the compiler receives.
    pub text: &'a str,
    /// 1-based line of the opening fence in its markdown file, when the
    /// parser kept it (a fence nested in a list item is re-scanned without
    /// file coordinates and carries none).
    pub line: Option<usize>,
}

/// One demo card: up to one fence per language.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Demo<'a> {
    pub tsx: Option<Fence<'a>>,
    pub rust: Option<Fence<'a>>,
}

impl<'a> Demo<'a> {
    pub fn single(fence: Fence<'a>) -> Self {
        match fence.lang {
            LiveLang::Tsx => Self {
                tsx: Some(fence),
                rust: None,
            },
            LiveLang::Rust => Self {
                tsx: None,
                rust: Some(fence),
            },
        }
    }

    /// [`tsx_key`] of the TSX body, when the card has one.
    pub fn tsx_key(&self) -> Option<String> {
        self.tsx.map(|fence| tsx_key(fence.text))
    }

    /// [`rust_key`] of the Rust body, when the card has one.
    pub fn rust_key(&self) -> Option<String> {
        self.rust.map(|fence| rust_key(fence.text))
    }

    /// [`demo_id`] of the card.
    pub fn demo_id(&self) -> String {
        demo_id(
            self.tsx.map(|fence| fence.text),
            self.rust.map(|fence| fence.text),
        )
    }

    /// `data-live-langs`: `"tsx"`, `"rust"`, or `"tsx rust"` in that order —
    /// never the order the fences happen to be written in.
    pub fn langs(&self) -> &'static str {
        match (self.tsx, self.rust) {
            (Some(_), Some(_)) => "tsx rust",
            (Some(_), None) => "tsx",
            (None, _) => "rust",
        }
    }

    /// The language the card opens on: TSX when there is one, else Rust.
    pub fn active(&self) -> LiveLang {
        if self.tsx.is_some() {
            LiveLang::Tsx
        } else {
            LiveLang::Rust
        }
    }
}

/// The hikari fence `block` is, if it is one. `line` is the block's start line.
pub fn fence_of(block: &Block, line: Option<usize>) -> Option<Fence<'_>> {
    match block {
        Block::LiveComponent { source, lang } => Some(Fence {
            lang: LiveLang::of_fence(lang.as_deref()),
            text: source.as_str(),
            line,
        }),
        _ => None,
    }
}

/// Pairing cursor over one list of sibling blocks.
///
/// Feeding a fence either grows the open card (the other language) or
/// completes it and returns the finished card. Anything that is not a fence
/// ends the run: the caller flushes before emitting it, which is what keeps
/// two fences with a paragraph between them as two cards.
#[derive(Debug, Default)]
pub struct Pairing<'a> {
    open: Option<Demo<'a>>,
}

impl<'a> Pairing<'a> {
    /// Absorb `fence` into the open card and return `None`, or close the open
    /// card, open a new one on `fence` and return the closed card.
    pub fn feed(&mut self, fence: Fence<'a>) -> Option<Demo<'a>> {
        let absorbed = match self.open.as_mut() {
            Some(open) => match fence.lang {
                LiveLang::Tsx if open.tsx.is_none() => {
                    open.tsx = Some(fence);
                    true
                }
                LiveLang::Rust if open.rust.is_none() => {
                    open.rust = Some(fence);
                    true
                }
                _ => false,
            },
            None => false,
        };
        if absorbed {
            return None;
        }
        let closed = self.flush();
        self.open = Some(Demo::single(fence));
        closed
    }

    /// Hand back the open card, if any.
    pub fn flush(&mut self) -> Option<Demo<'a>> {
        self.open.take()
    }
}

/// Walk one list of sibling blocks (each with its start line, when known) and
/// the containers below them, pushing every card in document order.
fn collect_seq<'a>(
    blocks: impl Iterator<Item = (&'a Block, Option<usize>)>,
    out: &mut Vec<Demo<'a>>,
) {
    let mut pairing = Pairing::default();
    for (block, line) in blocks {
        if let Some(fence) = fence_of(block, line) {
            if let Some(done) = pairing.feed(fence) {
                out.push(done);
            }
            continue;
        }
        out.extend(pairing.flush());
        collect_children(block, out);
    }
    out.extend(pairing.flush());
}

/// Recurse into the block's containers. Each container — a blockquote, a div,
/// ONE list item — is its own sibling list, so a fence pairs only with a fence
/// written beside it.
fn collect_children<'a>(block: &'a Block, out: &mut Vec<Demo<'a>>) {
    match block {
        Block::Blockquote(inner) | Block::Center(inner) => {
            collect_seq(
                inner.iter().map(|sb| (&sb.block, Some(sb.span.start_line))),
                out,
            );
        }
        Block::Div { children, .. } => {
            collect_seq(
                children
                    .iter()
                    .map(|sb| (&sb.block, Some(sb.span.start_line))),
                out,
            );
        }
        Block::List { items, .. } => {
            for item in items {
                collect_seq(item.children.iter().map(|child| (child, None)), out);
            }
        }
        _ => {}
    }
}

/// Every demo card of a page, in document order (a card repeated on the page
/// appears as many times as it is written).
pub fn collect_demos(blocks: &[SpannedBlock]) -> Vec<Demo<'_>> {
    let mut out = Vec::new();
    collect_seq(
        blocks
            .iter()
            .map(|sb| (&sb.block, Some(sb.span.start_line))),
        &mut out,
    );
    out
}

// ── compile inputs and outcomes ────────────────────────────────────────────

/// Where a Rust fence is written: its markdown file and the 1-based line of
/// the opening fence. The same example is repeated in every language variant
/// of a page, so one body usually has several of these.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub struct DemoLocation {
    /// Path of the markdown file as the build read it.
    pub file: PathBuf,
    pub line: Option<usize>,
}

impl DemoLocation {
    /// `path:line` for a report, the path relative to `cwd` when it is inside
    /// it. A fence without a known line names the file only.
    fn display(&self, cwd: &Path) -> String {
        let path = self
            .file
            .strip_prefix(cwd)
            .unwrap_or(&self.file)
            .display()
            .to_string();
        match self.line {
            Some(line) => format!("{path}:{line}"),
            None => path,
        }
    }
}

/// One unique Rust body to compile, with everywhere it is written.
#[derive(Debug, Clone)]
pub struct RustExample {
    /// The fence body, verbatim — the text the generated program wraps.
    pub source: String,
    pub locations: Vec<DemoLocation>,
}

/// Fold demos into the unique Rust bodies the compiler receives: sorted by
/// body, each with the locations that use it, in walk order.
pub fn rust_examples(
    located: impl IntoIterator<Item = (DemoLocation, String)>,
) -> Vec<RustExample> {
    let mut by_source: BTreeMap<String, Vec<DemoLocation>> = BTreeMap::new();
    for (location, source) in located {
        by_source.entry(source).or_default().push(location);
    }
    by_source
        .into_iter()
        .map(|(source, locations)| RustExample { source, locations })
        .collect()
}

/// The binary name of a Rust body inside the generated workspace.
pub fn bin_name(source: &str) -> String {
    format!("demo-{}", rust_key(source))
}

/// Why one example has no snapshot.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DemoFailure {
    /// The example's ID ([`rust_key`] of its body).
    pub key: String,
    /// The fence body's first line.
    pub first_line: String,
    pub locations: Vec<DemoLocation>,
    /// `setup`, `compile`, `run`, or `snapshot` (the snapshot guard).
    pub stage: &'static str,
    /// The compiler's / program's own words (already trimmed to a tail).
    pub detail: String,
}

/// What the build learned about every Rust example.
#[derive(Debug, Default)]
pub struct LiveOutcome {
    /// Rust body → snapshot HTML, for the examples that compiled and ran.
    pub html: HashMap<String, String>,
    pub failures: Vec<DemoFailure>,
}

impl LiveOutcome {
    fn all_failed(examples: &[RustExample], stage: &'static str, detail: String) -> Self {
        Self {
            html: HashMap::new(),
            failures: examples
                .iter()
                .map(|example| DemoFailure {
                    key: rust_key(&example.source),
                    first_line: first_line(&example.source),
                    locations: example.locations.clone(),
                    stage,
                    detail: detail.clone(),
                })
                .collect(),
        }
    }
}

/// The failure record of one example that stopped at `stage`.
fn failure_of(example: &RustExample, stage: &'static str, detail: String) -> DemoFailure {
    DemoFailure {
        key: rust_key(&example.source),
        first_line: first_line(&example.source),
        locations: example.locations.clone(),
        stage,
        detail,
    }
}

impl DemoFailure {
    /// `path:line — <first line>`, the one-line form every report starts its
    /// entries with.
    fn headline(&self, cwd: &Path) -> String {
        let where_ = if self.locations.is_empty() {
            "(location unknown)".to_string()
        } else {
            self.locations
                .iter()
                .map(|location| location.display(cwd))
                .collect::<Vec<_>>()
                .join(", ")
        };
        format!("{where_} — {}", self.first_line)
    }
}

/// The failures as a report, paths relative to `cwd`: every example's
/// location and first line, then the error. Examples that share an error
/// (nine translations of one broken fence, or a dependency that does not
/// build at all) are listed under ONE copy of it instead of nine.
pub fn failure_report(failures: &[DemoFailure], cwd: &Path) -> String {
    let mut out = String::new();
    let mut index = 0;
    while index < failures.len() {
        let head = &failures[index];
        let same_until = failures[index..]
            .iter()
            .take_while(|f| f.stage == head.stage && f.detail == head.detail)
            .count();
        for failure in &failures[index..index + same_until] {
            out.push_str("  • ");
            out.push_str(&failure.headline(cwd));
            out.push('\n');
        }
        out.push_str(&format!(
            "    [{}] {}\n",
            head.stage,
            head.detail.trim_end()
        ));
        index += same_until;
    }
    out
}

// ── snapshot guards ───────────────────────────────────────────────────────

/// The docs shell's mount-root id: `packages/webui/src/docsShell/template.ts`
/// renders the page root as `<div id="lagrange-docs-root">` — the TWIN
/// DEFINITION, kept in step by the webui lane's `docsShellRootId.test.ts`,
/// which pins this string against that template; change both or neither.
///
/// A snapshot carrying it would hand the browser a demo element inside the
/// id the shell mounts by — the bare-`app` collision that stretched the
/// hikari tree demo's rows to viewport height (2026-12). The shell renamed
/// itself out of the demo ids' way; this guard keeps a future example from
/// following it back.
pub const DOCS_SHELL_ROOT_ID: &str = "lagrange-docs-root";

/// Where an element tag ends: the first `>` outside any quoted attribute
/// value, so a `>` inside a value never truncates the tag.
fn tag_end(html: &str) -> Option<usize> {
    let mut quote: Option<char> = None;
    for (index, ch) in html.char_indices() {
        match quote {
            Some(open) => {
                if ch == open {
                    quote = None;
                }
            }
            None => match ch {
                '"' | '\'' => quote = Some(ch),
                '>' => return Some(index),
                _ => {}
            },
        }
    }
    None
}

/// Every `id` attribute value of an ELEMENT TAG in a snapshot's HTML, in
/// order. A tag-aware scan on purpose: snapshots are lagrange's own program
/// output (component markup, quoted attribute values), and only a real
/// attribute counts — a name that merely ENDS in `id` (`data-testid`,
/// `data-id`), the text `id="…"` inside a text node or a comment, and
/// closing or declaration tags (`</…>`, `<!…>`) are not ids of anything.
/// An attribute NAME starts after whitespace (so a suffix can never read as
/// `id`); both quote forms are read, and an unquoted value (never emitted by
/// the snapshots) is read up to the next whitespace.
fn snapshot_ids(html: &str) -> Vec<&str> {
    let mut out = Vec::new();
    let mut rest = html;
    while let Some(lt) = rest.find('<') {
        let after_lt = &rest[lt + 1..];
        if let Some(comment) = after_lt.strip_prefix("!--") {
            match comment.find("-->") {
                Some(end) => {
                    rest = &comment[end + 3..];
                    continue;
                }
                None => break,
            }
        }
        // An element tag starts with an ASCII letter; a closing tag (`/`) or
        // a declaration (`!`) carries no attributes.
        if !after_lt.starts_with(|c: char| c.is_ascii_alphabetic()) {
            let Some(end) = tag_end(after_lt) else { break };
            rest = &after_lt[end + 1..];
            continue;
        }
        let Some(gt) = tag_end(after_lt) else { break };
        let tag = &after_lt[..gt];
        rest = &after_lt[gt + 1..];
        // The tag's name is the first word; attributes follow it.
        let Some(sp) = tag.find(|c: char| c.is_ascii_whitespace()) else {
            continue;
        };
        let mut body = &tag[sp..];
        loop {
            body = body.trim_start_matches(|c: char| c.is_ascii_whitespace() || c == '/');
            if body.is_empty() {
                break;
            }
            let name_len = body
                .find(|c: char| c.is_ascii_whitespace() || c == '=')
                .unwrap_or(body.len());
            let name = &body[..name_len];
            body = body[name_len..].trim_start_matches(|c: char| c.is_ascii_whitespace());
            let Some(after_eq) = body.strip_prefix('=') else {
                continue;
            };
            let after_eq = after_eq.trim_start_matches(|c: char| c.is_ascii_whitespace());
            match after_eq.chars().next() {
                Some(quote @ ('"' | '\'')) => {
                    let value_body = &after_eq[1..];
                    match value_body.find(quote) {
                        Some(end) => {
                            if name.eq_ignore_ascii_case("id") {
                                out.push(&value_body[..end]);
                            }
                            body = &value_body[end + 1..];
                        }
                        None => break,
                    }
                }
                _ => {
                    let end = after_eq
                        .find(|c: char| c.is_ascii_whitespace())
                        .unwrap_or(after_eq.len());
                    if name.eq_ignore_ascii_case("id") {
                        out.push(&after_eq[..end]);
                    }
                    body = &after_eq[end..];
                }
            }
        }
    }
    out
}

/// The failure for a snapshot that emits the shell root id: the example
/// compiled and ran, but its markup would reach the browser carrying the id
/// the docs shell mounts by. Reported like any other demo failure — the
/// report names the fence via [`DemoLocation`] — and fatal under strict
/// mode; without it the snapshot is withheld and the card says its preview
/// is unavailable.
fn reserved_root_failure(example: &RustExample, html: &str) -> Option<DemoFailure> {
    snapshot_ids(html)
        .contains(&DOCS_SHELL_ROOT_ID)
        .then(|| DemoFailure {
            key: rust_key(&example.source),
            first_line: first_line(&example.source),
            locations: example.locations.clone(),
            stage: "snapshot",
            detail: format!(
                "the snapshot emits the docs shell's reserved root id \
                 \"{DOCS_SHELL_ROOT_ID}\" — the shell mounts its root by that id \
                 (twin definition: packages/webui/src/docsShell/template.ts), so \
                 the example must namespace its own element ids; the snapshot \
                 is withheld"
            ),
        })
}

/// The duplicate-id reports: one per (page, id) that TWO DIFFERENT demo
/// snapshots emit on the same markdown page — two tree demos with the same
/// default `id_prefix`, say, whose row ids would collide in
/// `aria-activedescendant` and fragment links. A warning, always: the page
/// still renders. One body written twice on a page is ONE example (the
/// fold in [`rust_examples`]) and not a collision; the shell root id is the
/// reserved check's business and skipped here so one offending snapshot is
/// not reported twice.
fn duplicate_id_reports(examples: &[RustExample], html: &LiveHtml) -> Vec<String> {
    let mut by_page: BTreeMap<(PathBuf, String), Vec<String>> = BTreeMap::new();
    for example in examples.iter() {
        let Some(snapshot) = html.get(&example.source) else {
            continue;
        };
        let mut ids = snapshot_ids(snapshot);
        ids.sort_unstable();
        ids.dedup();
        for id in ids {
            if id == DOCS_SHELL_ROOT_ID {
                continue;
            }
            for location in &example.locations {
                let entry = by_page
                    .entry((location.file.clone(), id.to_string()))
                    .or_default();
                if !entry.iter().any(|source| source == &example.source) {
                    entry.push(example.source.clone());
                }
            }
        }
    }
    let mut out = Vec::new();
    for ((file, id), sources) in by_page {
        if sources.len() < 2 {
            continue;
        }
        let index_of = |source: &str| {
            examples
                .iter()
                .position(|example| example.source == source)
                .expect("a recorded source is one of the examples")
        };
        let demos = sources
            .iter()
            .map(|source| {
                let example = &examples[index_of(source)];
                let where_ = example
                    .locations
                    .iter()
                    .find(|location| location.file == file)
                    .map(|location| match location.line {
                        Some(line) => format!("{}:{line}", file.display()),
                        None => file.display().to_string(),
                    })
                    .unwrap_or_else(|| file.display().to_string());
                format!("{where_} — {}", first_line(&example.source))
            })
            .collect::<Vec<_>>()
            .join("; ");
        out.push(format!(
            "two demo snapshots on one page emit the same id \"{id}\" \
             ({}) — aria-activedescendant and fragment links cannot tell \
             them apart: {demos}",
            file.display()
        ));
    }
    out
}

// ── the pipeline ──────────────────────────────────────────────────────────

/// Compile and execute every Rust example.
///
/// One workspace, one build, one run per binary. When the build fails as a
/// whole, each binary is rebuilt alone so the failure lands on the examples
/// that caused it and nothing else. In strict mode any failure — or an
/// example workspace that cannot be set up at all — is an `Err` whose message
/// names each fence; otherwise it is a warning and the card renders without a
/// preview. `LAGRANGE_SKIP_LIVE` is the caller's switch: it never reaches this
/// function.
pub fn compile(examples: &[RustExample], settings: &LiveSettings) -> Result<LiveOutcome> {
    compile_with(examples, settings, |workspace| {
        Box::new(compiler::CargoCompiler::new(workspace, settings))
    })
}

/// [`compile`] with the toolchain supplied by the caller — the real one is
/// cargo; the tests hand in a fake so strict mode and the failure reports are
/// exercised without compiling anything.
pub(crate) fn compile_with(
    examples: &[RustExample],
    settings: &LiveSettings,
    toolchain: impl for<'w> FnOnce(&'w compiler::Workspace) -> Box<dyn DemoCompiler + 'w>,
) -> Result<LiveOutcome> {
    if examples.is_empty() {
        return Ok(LiveOutcome::default());
    }
    let deps = match compiler::dependency_table(&settings.deps) {
        Ok(deps) => deps,
        Err(err) => return setup_failure(examples, settings, err),
    };
    let workspace = match compiler::Workspace::write(examples, &deps, settings.cache_dir.as_deref())
    {
        Ok(workspace) => workspace,
        Err(err) => return setup_failure(examples, settings, err),
    };
    let outcome = run_pipeline(examples, toolchain(&workspace).as_ref());

    if outcome.failures.is_empty() {
        info!("compiled {} live demo example(s)", outcome.html.len(),);
        return Ok(outcome);
    }
    let failed = outcome.failures.len();
    let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    let report = failure_report(&outcome.failures, &cwd);
    if settings.strict {
        anyhow::bail!(
            "{failed} live demo example(s) failed — fix them, or unset \
             LAGRANGE_LIVE_STRICT to publish without their previews:\n{report}"
        );
    }
    warn!(
        "{failed} of {} live demo example(s) have no preview (strict mode is off):\n{report}",
        examples.len()
    );
    Ok(outcome)
}

/// An example workspace that could not be set up: every example fails for the
/// same reason, which is a configuration error rather than anyone's fence.
fn setup_failure(
    examples: &[RustExample],
    settings: &LiveSettings,
    reason: String,
) -> Result<LiveOutcome> {
    if settings.strict {
        anyhow::bail!("the live demo workspace cannot be built: {reason}");
    }
    warn!(
        "live demos: the example workspace cannot be built — every Rust preview is \
         unavailable: {reason}"
    );
    Ok(LiveOutcome::all_failed(examples, "setup", reason))
}

/// Run the build → (isolation) → execute sequence against a toolchain.
fn run_pipeline(examples: &[RustExample], toolchain: &dyn DemoCompiler) -> LiveOutcome {
    let mut outcome = LiveOutcome::default();
    let bins: Vec<String> = examples.iter().map(|e| bin_name(&e.source)).collect();
    let names: Vec<&str> = bins.iter().map(String::as_str).collect();

    // Whole workspace in one pass — the shared dependencies compile once.
    let built = toolchain.build(&names);
    let executables: BTreeMap<String, std::path::PathBuf> = match built {
        Ok(executables) => executables,
        Err(compiler::BuildError::Unavailable(reason)) => {
            // No toolchain to retry with: the whole set is unavailable.
            return LiveOutcome::all_failed(examples, "build", reason);
        }
        Err(compiler::BuildError::Failed(_)) => {
            // Isolation: one binary at a time, so only the examples that
            // really fail lose their preview. A failure is recorded HERE,
            // once — the run loop below only looks at what was built.
            let mut isolated = BTreeMap::new();
            for (example, name) in examples.iter().zip(&bins) {
                match toolchain.build_one(name) {
                    Ok(executable) => {
                        isolated.insert(name.clone(), executable);
                    }
                    Err(err) => {
                        outcome
                            .failures
                            .push(failure_of(example, "compile", err.to_string()))
                    }
                }
            }
            isolated
        }
    };

    for (example, name) in examples.iter().zip(&bins) {
        if outcome
            .failures
            .iter()
            .any(|failure| failure.key == rust_key(&example.source))
        {
            continue;
        }
        let Some(executable) = executables.get(name) else {
            // Built as a whole yet no binary came out of it: report rather
            // than silently drop the preview.
            outcome.failures.push(failure_of(
                example,
                "compile",
                "the compiler reported success but produced no binary".to_string(),
            ));
            continue;
        };
        match toolchain.run(executable) {
            Ok(html) => {
                // The snapshot guard runs before the page ever sees the
                // HTML: a snapshot carrying the shell's mount-root id is a
                // failure like a failed run (the report names the fence),
                // and the card keeps its "preview unavailable" note.
                if let Some(failure) = reserved_root_failure(example, &html) {
                    outcome.failures.push(failure);
                } else {
                    outcome.html.insert(example.source.clone(), html);
                }
            }
            Err(detail) => outcome.failures.push(failure_of(example, "run", detail)),
        }
    }
    for report in duplicate_id_reports(examples, &outcome.html) {
        warn!("{report}");
    }
    outcome
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::markdown::parse_doc;

    // ── identity vectors (SPEC §6) ──────────────────────────────────────

    const TSX: &str = "export default () => <p>hi</p>;";
    const RUST: &str = "rsx! {\n    Button { variant: ButtonVariant::Primary, \"Primary\" }\n}";

    #[test]
    fn spec_vectors_tsx_rust_and_demo_keys() {
        assert_eq!(tsx_key(TSX), "bd2c999f818e038e");
        assert_eq!(rust_key(RUST), "40c87bf3a1fd738a");
        assert_eq!(demo_id(Some(TSX), Some(RUST)), "3c385dc6dcf16ae2");
    }

    #[test]
    fn spec_vectors_single_language_cards() {
        assert_eq!(demo_id(Some(TSX), None), "07256a06c2996d42");
        assert_eq!(demo_id(None, Some(RUST)), "7f096bcfabbb70bb");
    }

    /// The demo ID does not depend on which fence is written first, and it
    /// differs between the paired card and either lone fence.
    #[test]
    fn demo_id_is_order_free_and_separates_the_lone_cards() {
        let paired = demo_id(Some(TSX), Some(RUST));
        assert_eq!(paired, demo_id(Some(TSX), Some(RUST)));
        assert_ne!(paired, demo_id(Some(TSX), None));
        assert_ne!(paired, demo_id(None, Some(RUST)));
        // The separators keep neighbouring bodies apart: ("ab","c") and
        // ("a","bc") are different demos.
        assert_ne!(
            demo_id(Some("ab"), Some("c")),
            demo_id(Some("a"), Some("bc"))
        );
    }

    /// A key is a function of the body's exact bytes: every whitespace change
    /// is a different demo, so a stale snapshot can never be served for an
    /// edited example — and bytes means bytes, not graphemes (a
    /// decomposed accent is a different body than its composed form).
    #[test]
    fn keys_follow_the_body_byte_for_byte() {
        assert_ne!(tsx_key("a"), tsx_key("a\n"));
        assert_ne!(rust_key("rsx! { a {} }"), rust_key("rsx! {  a {} }"));
        assert_ne!(tsx_key("é"), tsx_key("e\u{301}"));
        for key in [tsx_key(TSX), rust_key(RUST), demo_id(None, None)] {
            assert_eq!(key.len(), 16, "{key}");
            assert!(key
                .bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()));
        }
    }

    // ── pairing ─────────────────────────────────────────────────────────

    fn some(text: &str) -> Option<String> {
        Some(text.to_string())
    }

    /// The `(tsx, rust)` bodies of every card `src` parses to.
    fn demos(src: &str) -> Vec<(Option<String>, Option<String>)> {
        let blocks = parse_doc(src);
        collect_demos(&blocks)
            .into_iter()
            .map(|d| {
                (
                    d.tsx.map(|f| f.text.to_string()),
                    d.rust.map(|f| f.text.to_string()),
                )
            })
            .collect()
    }

    /// The four spellings of each language all make a card.
    #[test]
    fn every_fence_spelling_makes_a_card() {
        for info in ["hikari tsx", "hikari:tsx"] {
            assert_eq!(
                demos(&format!("```{info}\nT\n```\n")),
                vec![(some("T"), None)],
                "{info}"
            );
        }
        for info in ["hikari rust", "hikari:rust", "hikari"] {
            assert_eq!(
                demos(&format!("```{info}\nR\n```\n")),
                vec![(None, some("R"))],
                "{info}"
            );
        }
    }

    #[test]
    fn adjacent_fences_pair_in_either_order() {
        let tsx_first = "```hikari tsx\nT\n```\n\n```hikari rust\nR\n```\n";
        let rust_first = "```hikari rust\nR\n```\n\n```hikari tsx\nT\n```\n";
        assert_eq!(demos(tsx_first), vec![(some("T"), some("R"))]);
        assert_eq!(demos(rust_first), vec![(some("T"), some("R"))]);
        // …and the two orders are the SAME card, by ID.
        let (a, b) = (parse_doc(tsx_first), parse_doc(rust_first));
        let [a] = collect_demos(&a)[..] else {
            unreachable!()
        };
        let [b] = collect_demos(&b)[..] else {
            unreachable!()
        };
        assert_eq!(a.demo_id(), b.demo_id());
        assert_eq!(a.langs(), "tsx rust");
        assert_eq!(b.langs(), "tsx rust");
        // Several blank lines are still "only blank lines between them".
        assert_eq!(
            demos("```hikari rust\nR\n```\n\n\n\n```hikari tsx\nT\n```\n"),
            vec![(some("T"), some("R"))]
        );
    }

    #[test]
    fn a_paragraph_between_two_fences_keeps_them_apart() {
        let apart = vec![(some("T"), None), (None, some("R"))];
        assert_eq!(
            demos("```hikari tsx\nT\n```\n\nbetween\n\n```hikari rust\nR\n```\n"),
            apart
        );
        // Any other block breaks the run — a heading, a rule, a plain fence.
        for divider in ["## Next", "---", "```rust\nfn f() {}\n```"] {
            let src = format!("```hikari tsx\nT\n```\n\n{divider}\n\n```hikari rust\nR\n```\n");
            assert_eq!(demos(&src), apart, "{divider:?}");
        }
    }

    #[test]
    fn two_fences_of_one_language_are_two_cards() {
        // The second TSX fence cannot join (the card already has a TSX pane)
        // and pairs with what follows it instead.
        assert_eq!(
            demos("```hikari tsx\nT1\n```\n\n```hikari tsx\nT2\n```\n\n```hikari rust\nR\n```\n"),
            vec![(some("T1"), None), (some("T2"), some("R"))]
        );
    }

    #[test]
    fn fences_pair_only_with_siblings() {
        // A fence at the top and one inside a quote are not adjacent…
        assert_eq!(
            demos("```hikari tsx\nT\n```\n\n> ```hikari rust\n> R\n> ```\n"),
            vec![(some("T"), None), (None, some("R"))]
        );
        // …but two fences inside the same quote are.
        assert_eq!(
            demos("> ```hikari rust\n> R\n> ```\n>\n> ```hikari tsx\n> T\n> ```\n"),
            vec![(some("T"), some("R"))]
        );
        // Separate list items are separate lists; one item's children pair.
        assert_eq!(
            demos("- a\n\n  ```hikari tsx\n  T\n  ```\n\n- b\n\n  ```hikari rust\n  R\n  ```\n"),
            vec![(some("T"), None), (None, some("R"))]
        );
        assert_eq!(
            demos("- a\n\n  ```hikari tsx\n  T\n  ```\n\n  ```hikari rust\n  R\n  ```\n"),
            vec![(some("T"), some("R"))]
        );
    }

    #[test]
    fn a_fence_reports_the_line_it_was_written_on() {
        let src = "---\ntitle: t\n---\n\n# H\n\n```hikari tsx\nT\n```\n\n```hikari rust\nR\n```\n";
        let blocks = parse_doc(src);
        let [demo] = collect_demos(&blocks)[..] else {
            unreachable!()
        };
        // Frontmatter compensated: the fences open on file lines 7 and 11.
        assert_eq!(demo.tsx.unwrap().line, Some(7));
        assert_eq!(demo.rust.unwrap().line, Some(11));
    }

    // ── the pipeline, against a fake toolchain ──────────────────────────

    /// A toolchain that decides by bin name suffix instead of compiling.
    ///
    /// `plan(name)` returns what happens to one binary: `Ok(None)` builds
    /// without running (the fake run then prints the bin name), `Ok(Some(html))`
    /// builds and prints `html`, `Err` fails to build. `build` fails as a
    /// whole when `whole_fails` is set.
    #[derive(Default)]
    struct Fake {
        whole_fails: bool,
        unavailable: bool,
        broken: Vec<String>,
        run_fail: Vec<String>,
        builds: std::cell::Cell<usize>,
        /// Per-example snapshot overrides, keyed by bin-name SUFFIX (the
        /// bin name ends with the source's rust key): an entry replaces the
        /// default `<p>{bin}</p>` output, so the snapshot guards can be
        /// exercised without a real compile.
        snapshots: BTreeMap<String, String>,
    }

    impl DemoCompiler for Fake {
        fn build(
            &self,
            bins: &[&str],
        ) -> std::result::Result<BTreeMap<String, std::path::PathBuf>, compiler::BuildError>
        {
            self.builds.set(self.builds.get() + 1);
            if self.unavailable {
                return Err(compiler::BuildError::Unavailable("no cargo".to_string()));
            }
            if self.whole_fails {
                return Err(compiler::BuildError::Failed(
                    "whole workspace failed".to_string(),
                ));
            }
            Ok(bins
                .iter()
                .map(|bin| {
                    (
                        (*bin).to_string(),
                        std::path::PathBuf::from(format!("/bin/{bin}")),
                    )
                })
                .collect())
        }

        fn build_one(
            &self,
            bin: &str,
        ) -> std::result::Result<std::path::PathBuf, compiler::BuildError> {
            if self.broken.iter().any(|b| bin.ends_with(b)) {
                return Err(compiler::BuildError::Failed(format!(
                    "error: could not compile `{bin}`"
                )));
            }
            Ok(std::path::PathBuf::from(format!("/bin/{bin}")))
        }

        fn run(&self, exe: &std::path::Path) -> std::result::Result<String, String> {
            let name = exe.file_name().unwrap().to_string_lossy().to_string();
            if self.run_fail.iter().any(|b| name.ends_with(b)) {
                return Err(format!("thread 'main' panicked at {name}"));
            }
            if let Some((_, html)) = self
                .snapshots
                .iter()
                .find(|(bin, _)| name.ends_with(bin.as_str()))
            {
                return Ok(html.clone());
            }
            Ok(format!("<p>{name}</p>"))
        }
    }

    fn example(source: &str, file: &str, line: usize) -> RustExample {
        RustExample {
            source: source.to_string(),
            locations: vec![DemoLocation {
                file: file.into(),
                line: Some(line),
            }],
        }
    }

    fn settings(strict: bool) -> LiveSettings {
        LiveSettings::for_tests(strict)
    }

    /// `compile` over the fake toolchain: everything but the toolchain itself
    /// is real here — the workspace is written, the scratch is cleaned up.
    fn compile_over(examples: &[RustExample], strict: bool, fake: Fake) -> Result<LiveOutcome> {
        let settings = settings(strict);
        compile_with(examples, &settings, move |_| Box::new(fake))
    }

    /// The pipeline half alone — no workspace is written, so these tests run
    /// the real orchestration over the fake in microseconds.
    fn pipeline(examples: &[RustExample], fake: &Fake) -> LiveOutcome {
        run_pipeline(examples, fake)
    }

    #[test]
    fn pipeline_snapshots_every_example_when_the_workspace_builds() {
        let examples = [example("a", "en/a.md", 3), example("b", "en/b.md", 9)];
        let fake = Fake {
            whole_fails: false,
            unavailable: false,
            broken: vec![],
            run_fail: vec![],
            builds: Default::default(),
            snapshots: BTreeMap::new(),
        };
        let out = pipeline(&examples, &fake);
        assert_eq!(out.failures, Vec::new());
        assert_eq!(out.html.len(), 2);
        // The snapshot is keyed by the body, which is what the renderer holds.
        assert!(out.html["a"].contains(&bin_name("a")));
        // One build for the whole set, no isolation pass.
        assert_eq!(fake.builds.get(), 1);
    }

    /// SPEC §1.2 isolation: when the whole workspace fails to build, each
    /// binary is retried alone and only the genuinely broken example loses
    /// its preview.
    #[test]
    fn isolation_keeps_the_good_examples_when_the_workspace_build_fails() {
        let examples = [
            example("good-1", "en/one.md", 3),
            example("bad", "en/two.md", 8),
            example("good-2", "en/three.md", 40),
        ];
        let fake = Fake {
            whole_fails: true,
            unavailable: false,
            broken: vec![bin_name("bad")],
            run_fail: vec![],
            builds: Default::default(),
            snapshots: BTreeMap::new(),
        };
        let out = pipeline(&examples, &fake);
        let mut snapshotted: Vec<&str> = out.html.keys().map(String::as_str).collect();
        snapshotted.sort();
        assert_eq!(snapshotted, ["good-1", "good-2"]);
        assert_eq!(out.failures.len(), 1, "{:?}", out.failures);
        let failure = &out.failures[0];
        assert_eq!(failure.key, rust_key("bad"));
        assert_eq!(failure.stage, "compile");
        assert_eq!(failure.first_line, "bad");
        assert_eq!(failure.locations, examples[1].locations);
        assert!(
            failure.detail.contains("could not compile"),
            "{}",
            failure.detail
        );
    }

    #[test]
    fn a_program_that_exits_badly_is_a_run_failure_not_a_compile_one() {
        let examples = [example("fine", "en/a.md", 1), example("boom", "en/b.md", 2)];
        let fake = Fake {
            whole_fails: false,
            unavailable: false,
            broken: vec![],
            run_fail: vec![bin_name("boom")],
            builds: Default::default(),
            snapshots: BTreeMap::new(),
        };
        let out = pipeline(&examples, &fake);
        assert_eq!(out.html.len(), 1);
        assert_eq!(out.failures[0].stage, "run");
        assert!(out.failures[0].detail.contains("panicked"));
    }

    /// No toolchain at all (a WASI host, a machine without cargo): nothing
    /// can be retried, so the whole set is unavailable with that one reason.
    #[test]
    fn a_missing_toolchain_fails_everything_without_retrying() {
        let examples = [example("a", "en/a.md", 1), example("b", "en/b.md", 2)];
        let fake = Fake {
            whole_fails: false,
            unavailable: true,
            broken: vec![],
            run_fail: vec![],
            builds: Default::default(),
            snapshots: BTreeMap::new(),
        };
        let out = pipeline(&examples, &fake);
        assert!(out.html.is_empty());
        assert_eq!(out.failures.len(), 2);
        assert!(out.failures.iter().all(|f| f.detail == "no cargo"));
        // The report does not print the same reason twice.
        let report = failure_report(&out.failures, Path::new("/"));
        assert_eq!(report.matches("no cargo").count(), 1, "{report}");
    }

    // ── strict mode ─────────────────────────────────────────────────────

    fn whole_fails(broken: &str) -> Fake {
        Fake {
            whole_fails: true,
            unavailable: false,
            broken: vec![bin_name(broken)],
            run_fail: vec![],
            builds: Default::default(),
            snapshots: BTreeMap::new(),
        }
    }

    fn fine() -> Fake {
        Fake {
            whole_fails: false,
            unavailable: false,
            broken: vec![],
            run_fail: vec![],
            builds: Default::default(),
            snapshots: BTreeMap::new(),
        }
    }

    /// SPEC §1.2 strict mode: one failed example fails the whole build, and
    /// the error names the fence (file:line), its first line and the
    /// compiler's own words.
    #[test]
    fn strict_mode_fails_the_build_on_one_broken_example() {
        let examples = [
            example("rsx! { Good {} }", "docs/en/good.md", 3),
            example("rsx! { Broken {} }", "docs/en/broken.md", 12),
        ];
        let err = compile_over(&examples, true, whole_fails("rsx! { Broken {} }"))
            .expect_err("strict mode must fail");
        let message = format!("{err:#}");
        for needle in [
            "1 live demo example(s) failed",
            "docs/en/broken.md:12 — rsx! { Broken {} }",
            "[compile]",
            "could not compile",
            "LAGRANGE_LIVE_STRICT",
        ] {
            assert!(
                message.contains(needle),
                "missing {needle:?} in:\n{message}"
            );
        }
        // The example that built is not dragged into the report.
        assert!(!message.contains("good.md"), "{message}");
    }

    /// Without strict mode the same build succeeds: the failure is a warning
    /// and the outcome says which example has no preview.
    #[test]
    fn without_strict_mode_a_broken_example_only_loses_its_preview() {
        let examples = [
            example("rsx! { Good {} }", "docs/en/good.md", 3),
            example("rsx! { Broken {} }", "docs/en/broken.md", 12),
        ];
        let outcome = compile_over(&examples, false, whole_fails("rsx! { Broken {} }"))
            .expect("non-strict never fails the build");
        assert_eq!(outcome.html.len(), 1);
        assert_eq!(outcome.failures.len(), 1);
        assert_eq!(outcome.failures[0].locations[0].line, Some(12));
    }

    #[test]
    fn strict_mode_passes_when_every_example_builds() {
        let examples = [example("rsx! { a {} }", "en/a.md", 1)];
        let outcome = compile_over(&examples, true, fine()).expect("all good");
        assert!(outcome.failures.is_empty());
        assert_eq!(outcome.html.len(), 1);
    }

    /// No toolchain at all: strict fails with that ONE reason, non-strict
    /// marks everything unavailable with it.
    fn unavailable() -> Fake {
        Fake {
            unavailable: true,
            whole_fails: false,
            broken: vec![],
            run_fail: vec![],
            builds: Default::default(),
            snapshots: BTreeMap::new(),
        }
    }

    #[test]
    fn a_missing_toolchain_is_fatal_only_under_strict_mode() {
        let examples = [
            example("rsx! { a {} }", "en/a.md", 1),
            example("rsx! { b {} }", "en/b.md", 2),
        ];
        let err = compile_over(&examples, true, unavailable())
            .expect_err("no toolchain fails a strict build");
        assert!(format!("{err:#}").contains("no cargo"), "{err:#}");
        let outcome = compile_over(&examples, false, unavailable())
            .expect("non-strict never fails the build");
        assert!(outcome.html.is_empty());
        assert_eq!(outcome.failures.len(), 2);
    }

    /// A dependencies file that cannot be read is a configuration error, not
    /// anybody's fence: strict fails with the file named, non-strict warns
    /// and leaves every preview unavailable.
    #[test]
    fn a_broken_dependencies_file_is_loud_in_both_modes() {
        let examples = [example("rsx! { a {} }", "en/a.md", 1)];
        let missing = tempfile::tempdir()
            .unwrap()
            .path()
            .join("no-such-deps.toml");
        let with = |strict: bool| LiveSettings {
            deps: compiler::LiveDeps::File(missing.clone()),
            ..LiveSettings::for_tests(strict)
        };
        let err = compile_with_settings(&examples, with(true)).expect_err("strict fails");
        let message = format!("{err:#}");
        assert!(
            message.contains("no-such-deps.toml") && message.contains("cannot be built"),
            "{message}"
        );
        let outcome = compile_with_settings(&examples, with(false)).expect("non-strict passes");
        assert!(outcome.html.is_empty());
        assert_eq!(outcome.failures.len(), 1);
        assert_eq!(outcome.failures[0].stage, "setup");
        assert!(outcome.failures[0].detail.contains("no-such-deps.toml"));
    }

    /// [`compile_with`] over explicit settings (the deps file lives outside
    /// `LiveSettings::for_tests`).
    fn compile_with_settings(
        examples: &[RustExample],
        settings: LiveSettings,
    ) -> Result<LiveOutcome> {
        compile_with(examples, &settings, |_| Box::new(fine()))
    }

    /// An empty set needs no toolchain and no workspace at all — not even a
    /// working one.
    #[test]
    fn no_examples_means_nothing_to_compile() {
        let outcome = compile_over(&[], true, unavailable()).expect("nothing to do");
        assert!(outcome.html.is_empty() && outcome.failures.is_empty());
    }

    // ── snapshot guards ─────────────────────────────────────────────────

    fn root_id_snapshot() -> Fake {
        Fake {
            snapshots: BTreeMap::from([(
                bin_name("rsx! { Tree {} }"),
                "<ul><li id=\"lagrange-docs-root\">row</li></ul>".to_string(),
            )]),
            ..Default::default()
        }
    }

    /// A snapshot that emits the docs shell's mount-root id is a demo
    /// failure: the preview is withheld, the failure names the fence via
    /// its DemoLocation, and strict mode fails the build. This is the
    /// build-time half of the `#app`-collision fix (the shell renamed its
    /// root to `lagrange-docs-root`; this guard keeps an example from
    /// following it back).
    /// MUT:snapshot-reserved-root-id.
    #[test]
    fn a_snapshot_carrying_the_shell_root_id_is_a_failure() {
        let examples = [example("rsx! { Tree {} }", "docs/en/tree.md", 9)];
        let out = pipeline(&examples, &root_id_snapshot());
        assert!(
            out.html.is_empty(),
            "the snapshot must be withheld: {:?}",
            out.html.keys().collect::<Vec<_>>()
        );
        assert_eq!(out.failures.len(), 1, "{:?}", out.failures);
        let failure = &out.failures[0];
        assert_eq!(failure.stage, "snapshot");
        assert_eq!(failure.key, rust_key("rsx! { Tree {} }"));
        assert_eq!(failure.locations, examples[0].locations);
        assert!(
            failure.detail.contains("lagrange-docs-root"),
            "{}",
            failure.detail
        );
        // Strict mode: the build fails, naming file:line, the stage and
        // the reserved id.
        let err = compile_over(&examples, true, root_id_snapshot())
            .expect_err("a reserved-root snapshot must fail a strict build");
        let message = format!("{err:#}");
        for needle in [
            "1 live demo example(s) failed",
            "docs/en/tree.md:9 — rsx! { Tree {} }",
            "[snapshot]",
            "lagrange-docs-root",
        ] {
            assert!(
                message.contains(needle),
                "missing {needle:?} in:\n{message}"
            );
        }
        // Non-strict: warn-only, the outcome carries the failure, the card
        // renders without its preview.
        let outcome = compile_over(&examples, false, root_id_snapshot())
            .expect("non-strict never fails the build");
        assert!(outcome.html.is_empty());
        assert_eq!(outcome.failures.len(), 1);
    }

    /// Ids the shell gave up reserving (`app`) and ordinary host-data ids
    /// (tree rows) pass through: the guard is the ONE reserved id, not a
    /// general id policy — the hikari demo's right to emit `id="app"` is
    /// what the root rename restored.
    /// MUT:snapshot-other-ids-pass.
    #[test]
    fn a_snapshot_with_other_ids_passes_the_guard() {
        let examples = [example("rsx! { Tree {} }", "docs/en/tree.md", 3)];
        let fake = Fake {
            snapshots: BTreeMap::from([(
                bin_name("rsx! { Tree {} }"),
                "<ul id=\"app\"><li id=\"tree-row-1\">r</li></ul>".to_string(),
            )]),
            ..Default::default()
        };
        let out = pipeline(&examples, &fake);
        assert!(out.failures.is_empty(), "{:?}", out.failures);
        assert!(out.html.contains_key("rsx! { Tree {} }"));
    }

    /// Two DIFFERENT demo snapshots on the SAME page emitting one id: one
    /// report naming both demos (file:line and first line). Different
    /// pages, one demo written twice on a page, and the shell root id
    /// (check (1)'s business) are not duplicate reports.
    /// MUT:snapshot-duplicate-ids.
    #[test]
    fn duplicate_ids_on_one_page_report_both_demos() {
        let examples = [
            example("rsx! { A {} }", "docs/en/page.md", 3),
            example("rsx! { B {} }", "docs/en/page.md", 20),
        ];
        let mut html = LiveHtml::default();
        html.insert(
            "rsx! { A {} }".to_string(),
            "<div id=\"row-1\">a</div>".to_string(),
        );
        html.insert(
            "rsx! { B {} }".to_string(),
            "<div id=\"row-1\">b</div>".to_string(),
        );
        let reports = duplicate_id_reports(&examples, &html);
        assert_eq!(reports.len(), 1, "{reports:?}");
        for needle in [
            "row-1",
            "docs/en/page.md:3 — rsx! { A {} }",
            "docs/en/page.md:20 — rsx! { B {} }",
        ] {
            assert!(
                reports[0].contains(needle),
                "missing {needle:?}: {}",
                reports[0]
            );
        }

        // Different pages: the ids never meet, no report.
        let apart = [
            example("rsx! { A {} }", "docs/en/a.md", 3),
            example("rsx! { B {} }", "docs/en/b.md", 4),
        ];
        assert!(duplicate_id_reports(&apart, &html).is_empty());

        // One body written twice on one page is ONE example (the fold),
        // not a collision with itself.
        let twice = [
            example("rsx! { A {} }", "docs/en/a.md", 3),
            example("rsx! { A {} }", "docs/en/a.md", 30),
        ];
        assert!(duplicate_id_reports(&twice, &html).is_empty());

        // The shell root id is the reserved check's; the duplicate scan
        // skips it so one offending snapshot is not reported twice.
        let mut reserved = LiveHtml::default();
        for source in ["rsx! { A {} }", "rsx! { B {} }"] {
            reserved.insert(
                source.to_string(),
                format!("<div id=\"{DOCS_SHELL_ROOT_ID}\">x</div>"),
            );
        }
        assert!(duplicate_id_reports(&examples, &reserved).is_empty());
    }

    /// The id scanner: double- and single-quoted attributes on element tags,
    /// several ids in one snapshot, and NOTHING else — a name ending in id
    /// (`data-testid`, `data-id`), the string `id="…"` in a text node or a
    /// comment, and closing/declaration tags are not ids.
    /// MUT:snapshot-ids-attributes — a substring scan would read the suffix
    /// attributes and the text node.
    #[test]
    fn snapshot_ids_reads_both_quote_forms_and_only_attributes() {
        assert_eq!(
            snapshot_ids("<li id=\"a\" class=\"x\"><span id='b'>t</span></li>"),
            vec!["a", "b"]
        );
        assert!(
            snapshot_ids("<button data-testid=\"save\" data-id=\"row-1\">x</button>").is_empty()
        );
        assert!(snapshot_ids("<p>the id=\"lagrange-docs-root\" text</p>").is_empty());
        assert!(snapshot_ids("<!-- <div id=\"lagrange-docs-root\">-->").is_empty());
        assert_eq!(
            snapshot_ids("<div title=\"id='fake'\"><b id=\"real\"></b></div>"),
            vec!["real"]
        );
        assert!(
            snapshot_ids("<div data-expr=\"a > b\"><i id=\"after-gt\"></i></div>")
                .contains(&"after-gt")
        );
        assert!(snapshot_ids("</div><!doctype html>").is_empty());
        // HTML attribute names are ASCII-case-insensitive: ID= is an id.
        assert_eq!(snapshot_ids(r#"<div ID="up">x</div>"#), vec!["up"]);
        assert!(snapshot_ids("<p></p>").is_empty());
        // The '>' inside a QUOTED value must not truncate the tag: an id
        // after such a value in the SAME tag is still found.
        // MUT:snapshot-ids-quoted-gt.
        assert_eq!(
            snapshot_ids("<div data-expr=\"a > b\" id=\"late\"></div>"),
            vec!["late"]
        );
    }

    // ── reporting ───────────────────────────────────────────────────────

    fn failure(
        key: &str,
        first: &str,
        file: &str,
        line: usize,
        stage: &'static str,
        detail: &str,
    ) -> DemoFailure {
        DemoFailure {
            key: key.to_string(),
            first_line: first.to_string(),
            locations: vec![DemoLocation {
                file: file.into(),
                line: Some(line),
            }],
            stage,
            detail: detail.to_string(),
        }
    }

    /// SPEC §1.2: the strict error carries the fence's file and line, the
    /// body's first line and the tail of the compiler's stderr.
    #[test]
    fn the_report_names_the_fence_its_first_line_and_the_error() {
        let failures = [failure(
            "k",
            "rsx! { Button { \"x\" } }",
            "docs/en/b.md",
            12,
            "compile",
            "error[E0433]: failed to resolve\n --> src/demo-k.rs:6:13",
        )];
        let report = failure_report(&failures, Path::new("/"));
        for needle in [
            "docs/en/b.md:12",
            "rsx! { Button { \"x\" } }",
            "[compile]",
            "error[E0433]: failed to resolve",
        ] {
            assert!(report.contains(needle), "missing {needle:?} in:\n{report}");
        }
    }

    /// One broken fence repeated in nine languages, or a dependency that
    /// does not build: every location is listed, the error is printed once.
    #[test]
    fn the_report_groups_examples_that_share_an_error() {
        let failures = [
            failure("a", "A", "en/a.md", 3, "compile", "same error"),
            failure("a", "A", "ja/a.md", 5, "compile", "same error"),
            failure("b", "B", "en/b.md", 9, "compile", "other error"),
            failure("c", "C", "en/c.md", 1, "run", "other error"),
        ];
        let report = failure_report(&failures, Path::new("/"));
        assert_eq!(report.matches("same error").count(), 1, "{report}");
        // Locations are per example, on their own bullet each.
        assert!(
            report.contains("en/a.md:3 — A\n") && report.contains("ja/a.md:5 — A\n"),
            "{report}"
        );
        // The same text at a different stage is a different failure.
        assert_eq!(report.matches("other error").count(), 2, "{report}");
        assert!(report.contains("[run] other error"), "{report}");
    }

    /// A fence inside the working directory is reported by its relative path;
    /// one outside keeps the path the build read. A fence with no known line
    /// (nested in a list item) names its file alone.
    #[test]
    fn locations_are_reported_relative_to_the_working_directory() {
        let cwd = Path::new("/srv/site/docs");
        let inside = DemoLocation {
            file: cwd.join("en/a.md"),
            line: Some(4),
        };
        let outside = DemoLocation {
            file: Path::new("/other/tree/x.md").to_path_buf(),
            line: None,
        };
        let report = failure_report(
            &[DemoFailure {
                key: "k".into(),
                first_line: "f".into(),
                locations: vec![inside, outside],
                stage: "compile",
                detail: "d".into(),
            }],
            cwd,
        );
        assert!(
            report.contains("  • en/a.md:4, /other/tree/x.md — f\n"),
            "{report}"
        );
        // Only a whole path COMPONENT is stripped: a directory that merely
        // shares the prefix (`/srv/site/docs-extra`) is not inside it.
        let sibling = DemoLocation {
            file: Path::new("/srv/site/docs-extra/en/a.md").to_path_buf(),
            line: Some(1),
        };
        let report = failure_report(
            &[DemoFailure {
                locations: vec![sibling],
                ..failure("k", "f", "x", 1, "compile", "d")
            }],
            cwd,
        );
        assert!(
            report.contains("/srv/site/docs-extra/en/a.md:1"),
            "{report}"
        );
    }
}

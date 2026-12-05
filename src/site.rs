//! Static site builder: walks a docs tree (one directory per language),
//! renders every markdown page in every language, and writes a single HTML
//! file per page path with all language variants embedded. A small inline
//! JavaScript layer picks the active language from:
//!
//!   1. `?lang=` query parameter (shareable)
//!   2. `localStorage` key `lagrange-lang` (persistent)
//!   3. `navigator.language` (browser preference)
//!   4. the configured default (usually `"en"`)
//!
//! The output is flat — no per-language subdirectories in the URL.

use anyhow::{Context, Result};
use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
    time::Instant,
};

use tracing::{info, warn};

use crate::{
    comments::{self, MountInput},
    config::CommentsConfig,
    frontmatter::{self, FrontMatter},
    knowledge, markdown, render, theme,
};

/// Options for [`build`].
#[derive(Debug, Clone)]
pub struct BuildOptions {
    pub src: PathBuf,
    pub out: PathBuf,
    pub site_url: Option<String>,
    pub default_lang: Option<String>,
}

/// Contents of a single page in one language.
pub struct LangPage {
    pub title: String,
    pub body: String,
    pub sidebar_html: String,
    /// Parsed frontmatter (empty when the document had none). The title above
    /// is already resolved from `frontmatter.title` if present, falling back to
    /// the first heading — so callers do not need to re-derive it.
    pub frontmatter: FrontMatter,
    /// Pre-rendered comment mount-point HTML for this page (empty when comments
    /// are inactive or opted out). Appended verbatim after the article body.
    pub comments_mount: String,
    /// Diagram runtimes this language variant needs (mermaid/KaTeX). All
    /// language variants ship in one HTML file, so page assembly unions
    /// these flags before deciding which vendor tags to inject. Build-time
    /// only — never serialized into lg-data.
    pub diagrams: crate::diagram::DiagramNeeds,
    /// `tsxKey` of every TSX demo the body mounts, deduplicated in order of
    /// appearance — the docs shell's SSR step resolves each to its component.
    pub demos: Vec<String>,
}

/// A markdown file as the build read it: the source and its parsed blocks.
/// Parsed once per build and shared by the live-demo collection and the page
/// loop.
struct ParsedDoc {
    source: String,
    blocks: Vec<markdown::SpannedBlock>,
}

/// All language variants of one logical page.
pub struct MultiPage {
    pub pages: BTreeMap<String, LangPage>,
    pub page_path: String, // e.g. "index.html", "guides/quickstart.html"
}

/// A node in the sidebar navigation tree.
#[derive(Debug, Clone)]
struct NavNode {
    title: String,
    href: String,
    /// A `#` / `##` heading's `{icon=…}` suffix: a lucide name or a URL.
    /// Page entries carry none here — their icon is the page's frontmatter.
    icon: Option<String>,
    children: Vec<NavNode>,
}

/// One missing-translation report entry: a logical document and the
/// configured languages it has no translation for.
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct MissingTranslation {
    pub document_id: String,
    pub missing: Vec<String>,
}

/// One broken internal page reference: `href` as written in the source, the
/// page-path target it normalizes to, and where it was found.
///
/// Scope: only references that point at PAGES (`.md` sources or `.html`
/// paths). Asset references (images, downloads) and external URLs are not
/// checked — the build never emits them as pages, so there is nothing to
/// compare against.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, serde::Serialize, serde::Deserialize)]
pub struct BrokenLink {
    pub lang: String,
    /// Page path of the referencing page, or `SUMMARY` for nav entries.
    pub page: String,
    /// The raw href as written in the markdown/SUMMARY source.
    pub href: String,
    /// The normalized page-path target that does not exist.
    pub target: String,
}

/// Build outcome record, persisted as `build_status.json` in the output
/// directory on every build (success AND failure). The dev-server `status`
/// surface reads this file — it is the single source of "what did the last
/// build do", never an in-memory claim.
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct BuildStatus {
    /// RFC 3339 local timestamp of the build start.
    pub built_at: String,
    pub duration_ms: u64,
    pub ok: bool,
    /// Full anyhow error chain, present only when `ok` is false.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub pages: usize,
    pub documents: usize,
    pub chunks: usize,
    pub langs: Vec<String>,
    pub missing_translations: Vec<MissingTranslation>,
    pub broken_links: Vec<BrokenLink>,
    /// Which chrome lane produced the emitted pages (round 9 of PR #119:
    /// the webui lane's fallback used to be unobservable — `ok:true`
    /// shipped while every page silently kept the legacy chrome).
    /// `webui` = the hikari component tree; `legacy` = the Rust fallback;
    /// `unknown` = the build failed (see below).
    /// Defaulted so records written before the field existed still parse
    /// (the MCP surface reads this file as the build's source of truth).
    /// `unknown` = the build failed: the output directory is not a site
    /// (a failed webui lane leaves some pages in one chrome and the rest
    /// in the other). Read `ok` before reading `lane`.
    #[serde(default = "default_lane")]
    pub lane: String,
}

fn default_lane() -> String {
    "legacy".to_string()
}

/// Build the whole site. A lane that did not produce the site fails the
/// build under `LAGRANGE_WEBUI_STRICT` ([`crate::webui_lane::lane_verdict`]).
pub fn build(opts: &BuildOptions) -> Result<()> {
    build_with_webui_policy(opts, crate::webui_lane::strict_requested())
}

/// [`build`] with the webui lane's policy as a parameter, so the strict
/// posture is testable without a process-wide environment variable.
fn build_with_webui_policy(opts: &BuildOptions, webui_strict: bool) -> Result<()> {
    let t0 = Instant::now();
    let config = crate::config::Config::load(&opts.src);

    let mut available: Vec<String> = Vec::new();
    for entry in fs::read_dir(&opts.src).with_context(|| format!("read {}", opts.src.display()))? {
        let entry = entry?;
        if entry.file_type()?.is_dir() {
            if let Some(name) = entry.file_name().to_str() {
                available.push(name.to_string());
            }
        }
    }
    if available.is_empty() {
        anyhow::bail!("no language directories under {}", opts.src.display());
    }

    let langs = config.ordered_langs(&available);
    let default_lang = opts
        .default_lang
        .clone()
        .unwrap_or_else(|| config.languages.default.clone());
    info!(
        "building {} languages ({})  default={}",
        langs.len(),
        langs.join(", "),
        default_lang
    );

    // Clear output.
    if opts.out.exists() {
        fs::remove_dir_all(&opts.out).context("clean output dir")?;
    }
    fs::create_dir_all(&opts.out).context("create output dir")?;

    let mut css = theme::build_css(&config.theme);
    if let Some(ref w) = config.layout.content_width {
        css.push_str(&format!(
            ".lg-header-inner{{max-width:{w}}}.lg-hero .content{{max-width:{w}}}\
             .content{{padding-left:max(1.5rem,calc((100% - {w}) / 2));\
                     padding-right:max(1.5rem,calc((100% - {w}) / 2))}}"
        ));
    }
    if let Some(ref p) = config.layout.content_padding {
        css.push_str(&format!(
            ".content,.lg-hero .content{{padding-left:{p};padding-right:{p}}}"
        ));
    }

    // Live demos. Every markdown file is parsed exactly once, here; the page
    // loop below takes the AST from this cache. From those ASTs the unique
    // Rust bodies are collected — each with every file and line it is
    // written at, for the failure reports — and compiled for their
    // snapshots. A body that does not compile leaves the card with a
    // "preview unavailable" note, or fails the build under strict mode.
    let live_settings = crate::live::LiveSettings::from_env();
    let mut parsed: BTreeMap<PathBuf, ParsedDoc> = BTreeMap::new();
    let mut rust_locations: Vec<(crate::live::DemoLocation, String)> = Vec::new();
    // rustKey → (TSX body, Rust body): the manifest's site-wide demo table.
    let mut rust_demos: BTreeMap<String, (Option<String>, String)> = BTreeMap::new();
    for lang in &langs {
        let lang_dir = opts.src.join(lang);
        for md_path in walk_md(&lang_dir)? {
            if md_path.file_name().is_some_and(|f| f == "SUMMARY.md") {
                continue;
            }
            let source = read_md_or_follow(&md_path)
                .with_context(|| format!("read {}", md_path.display()))?;
            let blocks = markdown::parse_doc(&source);
            for demo in crate::live::collect_demos(&blocks) {
                let Some(rust) = demo.rust else { continue };
                rust_locations.push((
                    crate::live::DemoLocation {
                        file: md_path.clone(),
                        line: rust.line,
                    },
                    rust.text.to_string(),
                ));
                // The first card a body appears in decides its TSX twin: a
                // Rust body repeated with a different TSX body is one entry.
                rust_demos
                    .entry(crate::live::rust_key(rust.text))
                    .or_insert_with(|| {
                        (
                            demo.tsx.map(|fence| fence.text.to_string()),
                            rust.text.to_string(),
                        )
                    });
            }
            parsed.insert(md_path, ParsedDoc { source, blocks });
        }
    }
    let rust_examples = crate::live::rust_examples(rust_locations);
    let live_html: crate::live::LiveHtml =
        if rust_examples.is_empty() || std::env::var("LAGRANGE_SKIP_LIVE").is_ok() {
            crate::live::LiveHtml::new()
        } else {
            info!("compiling {} live demo example(s)…", rust_examples.len());
            crate::live::compile(&rust_examples, &live_settings)?.html
        };
    let demos: BTreeMap<String, crate::webui_lane::ManifestDemo> = rust_demos
        .into_iter()
        .map(|(key, (tsx, rust))| {
            let rust_html = live_html.get(&rust).cloned();
            (
                key,
                crate::webui_lane::ManifestDemo {
                    tsx,
                    rust,
                    rust_html,
                },
            )
        })
        .collect();

    let base = site_base(&opts.site_url);
    // ── 1. For each language, parse its SUMMARY and render every markdown
    //      page into a LangPage. Collect them into per-page-path MultiPages.
    let mut multi: BTreeMap<String, MultiPage> = BTreeMap::new();
    // Page path → sidebar icon (frontmatter `icon`), keyed by the page's
    // OUTPUT path (the same shape the manifest nav's hrefs use), so the nav
    // builder can look icons up without re-deriving paths.
    // Page path → sidebar icon (frontmatter `icon`), keyed by the page's
    // OUTPUT path (the same shape the manifest nav's hrefs use) — PER
    // LANGUAGE, because translations may declare different icons.
    let mut page_icons: BTreeMap<String, BTreeMap<String, String>> = BTreeMap::new();
    // Per-language SUMMARY trees for the webui lane's manifest (converted
    // to manifest navs after the page walk — see webui_navs).
    let mut webui_nav_trees: BTreeMap<String, Vec<NavNode>> = BTreeMap::new();
    // Knowledge collection: one entry per (document, language) translation,
    // folded into knowledge.json after the page loop.
    let mut collected: Vec<knowledge::CollectedDoc> = Vec::new();
    // Internal page references for the broken-link report, collected while
    // walking the tree and verified against the emitted page set after.
    let mut link_refs: Vec<LinkRef> = Vec::new();
    // Site-wide union of diagram-runtime needs — one vendor asset emission
    // for the whole build when any page in any language has a diagram fence.
    let mut site_diagram_needs = crate::diagram::DiagramNeeds::default();

    for lang in &langs {
        let t_lang = Instant::now();
        // Set the i18n context for this language so hikari components
        // render with the correct UI strings (copy/cancel/etc.).
        let hi_lang =
            hikari_i18n::Language::from_code(lang).unwrap_or(hikari_i18n::Language::English);
        hikari_i18n::provide_i18n(hi_lang, Default::default());
        let lang_dir = opts.src.join(lang);
        // Parse the per-language SUMMARY.md. When it is missing (common for
        // non-English languages that haven't been fully translated yet),
        // fall back to the default language's SUMMARY so the sidebar is
        // still populated — the page URLs are language-agnostic (flat site),
        // so links work regardless of which language's nav we use.
        let summary_path = lang_dir.join("SUMMARY.md");
        let nav = parse_summary(&summary_path).unwrap_or_default();
        // Nav refs feed the broken-link report (collected from THIS
        // language's own SUMMARY, before any fallback — fallback navs were
        // already collected while processing their own language).
        for href in collect_nav_hrefs(&nav) {
            link_refs.push(LinkRef {
                lang: lang.clone(),
                page: "SUMMARY".to_string(),
                page_dir: String::new(),
                href,
            });
        }
        let nav = if nav.is_empty() && lang != &default_lang {
            let fallback = opts.src.join(&default_lang).join("SUMMARY.md");
            let fallback_nav = parse_summary(&fallback).unwrap_or_default();
            if !fallback_nav.is_empty() {
                warn!(
                    "  {lang} has no SUMMARY.md — sidebar titles fall back to                      {default_lang}; add docs/{lang}/SUMMARY.md to localize the nav"
                );
            }
            fallback_nav
        } else {
            nav
        };
        // The webui lane's sidebar tree: the SAME POST-FALLBACK nav the
        // legacy sidebar renders (a language without its own SUMMARY.md
        // inherits the default language's tree — exporting before this
        // point gave it an empty sidebar; round 8 of PR #119). The
        // manifest conversion happens after the page walk: nav icons come
        // from each page's frontmatter, which the page walk collects.
        webui_nav_trees.insert(lang.clone(), nav.clone());

        for md_path in walk_md(&lang_dir)? {
            if md_path.file_name().is_some_and(|f| f == "SUMMARY.md") {
                continue;
            }
            let rel = md_path.strip_prefix(&lang_dir).unwrap_or(&md_path);
            // The AST comes from the cache the live-demo collection filled;
            // frontmatter was never part of it (the grammar does not see
            // it), while blocks carry full-file source spans with the
            // frontmatter offset compensated — which knowledge.json and the
            // search index reference.
            let Some(ParsedDoc { source, blocks }) = parsed.remove(&md_path) else {
                anyhow::bail!(
                    "{} was parsed at the start of the build and is gone",
                    md_path.display()
                );
            };
            let (_fm_kind, fm, _body_src) = frontmatter::strip(&source);
            // Render with the snapshots of the demos that compiled.
            let body_raw = render::render_to_html_with_live(&blocks, &live_html);
            // The TSX bodies this page mounts, for the docs shell's build.
            let page_demos = page_tsx_keys(&blocks);
            // Title: explicit frontmatter wins, else the first LEVEL-1
            // heading (an `<h1 align="center">…</h1>` lands in an HTML
            // block, so the first markdown heading may be an unrelated h2),
            // else the site title for THE language landing — the page that
            // folds to the bare `index.html`, i.e. README/index at the
            // language root (`page_path_of` is the one shared fold rule; a
            // subdirectory's guides/index.md — or guides/README.md — folds
            // to guides/index.html and stays a section index). This
            // presupposes `rel` is language-relative, as the only caller
            // guarantees by stripping the language directory — else the
            // fallback would silently stop firing. — else the crate name.
            let is_landing = page_path_of(rel.to_string_lossy().as_ref()) == "index.html";
            let title = fm
                .title
                .clone()
                .or_else(|| first_heading(&blocks))
                .or_else(|| {
                    if is_landing {
                        config.site.title.clone()
                    } else {
                        None
                    }
                })
                .unwrap_or_else(|| "Lagrange".to_string());

            // Compute output page path (README/index → index.html).
            let mut out_rel = rel.with_extension("html");
            if out_rel
                .file_name()
                .is_some_and(|f| f == "README.html" || f == "index.html")
            {
                out_rel = out_rel.with_file_name("index.html");
            }
            let page_path = out_rel.to_string_lossy().replace('\\', "/");

            // Body link refs feed the broken-link report; they are resolved
            // against THIS page's directory (that is how the browser will
            // resolve them in the flat output).
            let page_dir = match page_path.rsplit_once('/') {
                Some((dir, _)) => dir.to_string(),
                None => String::new(),
            };
            for href in collect_inline_link_urls(&blocks) {
                link_refs.push(LinkRef {
                    lang: lang.clone(),
                    page: page_path.clone(),
                    page_dir: page_dir.clone(),
                    href,
                });
            }

            // Render sidebar for THIS language — hikari's own sidebar
            // grammar (.hk-sidebar-section / .hk-sidebar-item / .hk-sidebar-leaf),
            // styled by the shipped component SCSS. Collapse is attribute-
            // driven (aria-expanded + data-expanded), toggled in lagrange_js,
            // so the static HTML stays fully functional without a framework.
            let sidebar_html = if nav.is_empty() {
                String::new()
            } else {
                fn render_nav(nodes: &[NavNode], chevron: &str, base: &str) -> String {
                    if nodes.is_empty() {
                        return String::new();
                    }
                    let mut html = String::new();
                    for node in nodes {
                        let has_kids = !node.children.is_empty();
                        let is_section = node.href.is_empty();

                        let title = html_escape_text(&node.title);
                        // A `#` / `##` heading's `{icon=…}`, when it is
                        // something this lane can draw.
                        let icon = nav_group_icon(node.icon.as_deref());
                        if has_kids {
                            let (wrapper, header, children) = if is_section {
                                (
                                    "hk-sidebar-section",
                                    "hk-sidebar-section-header",
                                    "hk-sidebar-section-children",
                                )
                            } else {
                                (
                                    "hk-sidebar-item",
                                    "hk-sidebar-item-header",
                                    "hk-sidebar-item-children",
                                )
                            };
                            let arrow = if is_section {
                                "hk-sidebar-section-arrow"
                            } else {
                                "hk-sidebar-item-arrow"
                            };
                            let head_inner = if is_section {
                                format!(
                                    "<div class=\"hk-sidebar-section-title-group\"><span class=\"hk-sidebar-section-title-primary\">{icon}{title}</span></div>"
                                )
                            } else {
                                // A parent entry is BOTH a link and a collapse
                                // toggle: the link rides the content, a click
                                // outside it toggles the children (lagrange_js).
                                format!(
                                    "<div class=\"hk-sidebar-item-content\"><a href=\"{}\">{title}</a></div>",
                                    absolute_href(&node.href, base)
                                )
                            };
                            html.push_str(&format!(
                                "<div class=\"{wrapper}\">\
                                 <div class=\"{header}\" aria-expanded=\"true\">{head_inner}\
                                 <div class=\"{arrow}\">{chevron}</div></div>\
                                 <div class=\"{children}\" data-expanded=\"true\">"
                            ));
                            html.push_str(&render_nav(&node.children, chevron, base));
                            html.push_str("</div></div>");
                        } else if is_section {
                            html.push_str(&format!(
                                "<div class=\"hk-sidebar-section-title\"><span>{icon}{title}</span></div>"
                            ));
                        } else {
                            html.push_str(&format!(
                                "<div class=\"hk-sidebar-leaf\"><div class=\"hk-sidebar-leaf-content\"><a href=\"{}\">{title}</a></div></div>",
                                absolute_href(&node.href, base)
                            ));
                        }
                    }
                    html
                }
                let chevron = crate::icons::icon_svg("chevron-down", 14);
                render_nav(&nav, &chevron, &base)
            };

            // Rewrite asset paths (logo from README `docs/logo.webp`).
            let body = rewrite_asset_paths(&body_raw, &page_path);

            // Compute the comment mount point for this page. `canonical` is the
            // frontmatter value, falling back to nothing (the component will
            // use `window.location.href`).
            let comments_mount =
                build_comments_mount(&config.comments, &fm, &page_path, fm.canonical.as_deref());

            // Collect the knowledge view of this translation. `rel` is the
            // language-relative source path — the document-id derivation
            // strips the language, so translations of one document share id.
            let tree_path = rel.to_string_lossy().replace('\\', "/");
            collected.push(knowledge::collect_from_blocks(knowledge::DocInput {
                lang,
                tree_path: &tree_path,
                page_path: &page_path,
                title: &title,
                source: &source,
                fm_id: fm.id.as_deref(),
                tags: &fm.tags,
                blocks: &blocks,
            }));

            // Sidebar icon (webui lane): frontmatter `icon` names a lucide
            // icon (`book-open`) or any URL (`/img/x.svg`, `https://…`).
            // Passed through verbatim — the shell decides how to render it.
            if let Some(icon) = fm.raw.get("icon").and_then(|v| v.as_str()) {
                page_icons
                    .entry(lang.clone())
                    .or_default()
                    .insert(page_path.clone(), icon.to_string());
            }
            let entry = multi.entry(page_path.clone()).or_insert_with(|| MultiPage {
                pages: BTreeMap::new(),
                page_path: page_path.clone(),
            });
            let diagrams = crate::diagram::collect_needs(&blocks);
            site_diagram_needs.merge(diagrams);
            entry.pages.insert(
                lang.clone(),
                LangPage {
                    title,
                    body,
                    sidebar_html,
                    frontmatter: fm,
                    comments_mount,
                    diagrams,
                    demos: page_demos,
                },
            );
        }
        info!(
            "  {lang} — {} pages in {:.1}s",
            multi
                .values()
                .filter(|m| m.pages.contains_key(lang))
                .count(),
            t_lang.elapsed().as_secs_f64()
        );
    }

    // ── 2. Write one HTML file per MultiPage.
    let lang_order: Vec<&str> = langs.iter().map(|s| s.as_str()).collect();
    let mut page_count = 0;
    for mp in multi.values() {
        write_multi_page(
            &opts.out,
            mp,
            &default_lang,
            &lang_order,
            &css,
            &base,
            &config.site.title,
            &config.site.favicon,
            &config.site.title_template,
            &config.site.menu,
        )?;
        page_count += 1;
    }

    // 2a. Redirects (`[[redirects]]`): the legacy lane serves each `from`
    //     with a jump page; the manifest carries the normalized pairs for
    //     the webui lane. A `from` that is a real page loses to the page.
    let redirects = write_redirects(&opts.out, &config.redirects, &multi, &base)?;

    // 2a+. Manifest navs: now that page icons are collected, convert the
    //      per-language SUMMARY trees. Each language is converted against
    //      its own pages and the default language's: an entry with no page
    //      in this language falls back to the default language's page.
    let empty_icons: BTreeMap<String, String> = BTreeMap::new();
    let default_icons = page_icons.get(&default_lang).unwrap_or(&empty_icons);
    let pages_by_lang: BTreeMap<&str, Vec<&str>> = langs
        .iter()
        .map(|lang| {
            let paths = multi
                .values()
                .filter(|mp| mp.pages.contains_key(lang))
                .map(|mp| mp.page_path.as_str())
                .collect();
            (lang.as_str(), paths)
        })
        .collect();
    let default_pages = pages_by_lang
        .get(default_lang.as_str())
        .cloned()
        .unwrap_or_default();
    let webui_navs: BTreeMap<String, Vec<crate::webui_lane::ManifestNavNode>> = webui_nav_trees
        .into_iter()
        .map(|(lang, nav)| {
            let ctx = NavContext {
                icons: page_icons.get(&lang).unwrap_or(&empty_icons),
                default_icons,
                pages: pages_by_lang
                    .get(lang.as_str())
                    .map(Vec::as_slice)
                    .unwrap_or(&[]),
                default_pages: default_pages.as_slice(),
                default_lang: &default_lang,
                base: &base,
            };
            (lang.clone(), to_manifest_nav(&nav, &ctx))
        })
        .collect();

    // 2b. Vendored diagram runtimes (mermaid.js / KaTeX + fonts) — one
    //     emission for the whole build, only when some page in some
    //     language actually uses a ```mermaid / ```math fence.
    if site_diagram_needs.any() {
        crate::diagram::write_vendor_assets(&opts.out)?;
    }

    // ── 3. Copy assets.
    copy_root_assets(&opts.src, &opts.out)?;

    // 3b. Copy the crate-shipped comment runtime (`assets/`) into
    //     `_site/assets/` whenever the build references a custom-element mount
    //     point. Skipped for the pure-static / public-embed modes so nothing
    //     extra is shipped.
    if needs_comment_runtime(&config.comments) {
        copy_crate_assets(&opts.out)?;
    }

    // ── 4. Write knowledge.json (static site + future MCP read the same
    //      file) and build the chunk-level search index from the collected
    //      knowledge.
    let source_commit = knowledge::source_commit_of(&opts.src);
    let kb = knowledge::assemble(
        &collected,
        &opts.src.to_string_lossy(),
        &langs,
        &default_lang,
        source_commit,
    );
    knowledge::write_json(&opts.out, &kb)?;
    let search_docs = build_search_docs(&collected);
    crate::search::write_index(&opts.out, &search_docs, &base)?;

    // ── 4a. The hikari webui lane: manifest + Node SSR renderer. Emits
    //        per-language pages through the real hikari component tree
    //        and turns the flat legacy pages into redirect stubs. When
    //        the webui build or Node is absent this keeps the legacy
    //        chrome as the site's surface (warned inside webui_lane).
    let logo_url = config
        .site
        .logo
        .as_deref()
        .map(ToOwned::to_owned)
        .or_else(|| auto_detect_asset(&opts.src, LOGO_CANDIDATES))
        .map(|path| root_asset_url(&path, &base));
    let favicon_url = config
        .site
        .favicon
        .as_deref()
        .map(ToOwned::to_owned)
        .or_else(|| auto_detect_asset(&opts.src, FAVICON_CANDIDATES))
        .map(|path| root_asset_url(&path, &base));
    let manifest_inputs = crate::webui_lane::ManifestInputs {
        site: crate::webui_lane::ManifestSite {
            title: config
                .site
                .title
                .clone()
                .unwrap_or_else(|| "Lagrange".to_string()),
            description: config.site.description.clone().unwrap_or_default(),
            logo: logo_url,
            base: base.clone(),
            default_lang: default_lang.clone(),
            langs: langs
                .iter()
                .map(|l| crate::webui_lane::ManifestLang {
                    code: l.clone(),
                    label: crate::webui_lane::native_language_label(l),
                })
                .collect(),
            build_stamp: format!(
                "{} · {}",
                env!("CARGO_PKG_VERSION"),
                timestamp_now().split('T').next().unwrap_or("")
            ),
            favicon: favicon_url,
            sidebar_expand: config.layout.sidebar_policy().to_string(),
        },
        pages: multi
            .values()
            .map(|mp| crate::webui_lane::ManifestPage {
                path: mp.page_path.clone(),
                langs: mp
                    .pages
                    .iter()
                    .map(|(l, p)| {
                        (
                            l.clone(),
                            crate::webui_lane::ManifestPageLang {
                                title: p.title.clone(),
                                html: format!("{}\n{}", p.body, p.comments_mount),
                                math: p.diagrams.math,
                                demos: p.demos.clone(),
                            },
                        )
                    })
                    .collect(),
            })
            .collect(),
        demos,
        navs: webui_navs,
        redirects,
    };
    // The hikari webui lane's pages need the `hi-*` COMPONENT styles (code
    // highlight, tags) but never the legacy whole-page sheet — see
    // theme::build_webui_css for why loading that sheet breaks the shell.
    let webui_css_dir = opts.out.join("assets").join("docs");
    fs::create_dir_all(&webui_css_dir).context("create assets/docs")?;
    fs::write(
        webui_css_dir.join("hikari-components.css"),
        crate::theme::build_webui_css(),
    )
    .context("write assets/docs/hikari-components.css")?;

    crate::webui_lane::emit_manifest(&opts.out, &manifest_inputs)?;
    let webui_lane_ran = crate::webui_lane::run(&opts.out)?;
    // A site that declared the hikari shell its surface (`LAGRANGE_WEBUI_STRICT`)
    // fails here instead of shipping the legacy chrome under `ok:true`.
    crate::webui_lane::lane_verdict(webui_lane_ran, webui_strict)?;

    // ── 4b. Diagnostics + build record. Missing translations come from the
    //        assembled knowledge (doc → translations vs configured langs);
    //        broken links verify every collected reference against the page
    //        set emitted in step 2.
    let missing_translations: Vec<MissingTranslation> = kb
        .documents
        .iter()
        .filter_map(|doc| {
            let missing: Vec<String> = langs
                .iter()
                .filter(|l| !doc.translations.contains_key(*l))
                .cloned()
                .collect();
            if missing.is_empty() {
                None
            } else {
                Some(MissingTranslation {
                    document_id: doc.document_id.clone(),
                    missing,
                })
            }
        })
        .collect();
    let page_set: std::collections::BTreeSet<&str> = multi.keys().map(|s| s.as_str()).collect();
    let mut broken_links: Vec<BrokenLink> = Vec::new();
    for r in &link_refs {
        if let Some(target) = normalize_page_ref(&r.href, &r.page_dir) {
            if !page_set.contains(target.as_str()) {
                broken_links.push(BrokenLink {
                    lang: r.lang.clone(),
                    page: r.page.clone(),
                    href: r.href.clone(),
                    target,
                });
            }
        }
    }
    broken_links.sort();
    let status = BuildStatus {
        built_at: timestamp_now(),
        duration_ms: t0.elapsed().as_millis() as u64,
        ok: true,
        error: None,
        pages: page_count,
        documents: kb.documents.len(),
        chunks: kb.chunks.len(),
        langs: langs.clone(),
        missing_translations,
        broken_links: broken_links.clone(),
        lane: if webui_lane_ran {
            "webui".to_string()
        } else {
            "legacy".to_string()
        },
    };
    write_build_status(&opts.out, &status)?;
    if !status.broken_links.is_empty() {
        warn!(
            "broken links: {} (see build_status.json)",
            status.broken_links.len()
        );
    }

    // 4b. BBS projection: when enabled, emit a boards index per language that
    //     groups pages by their frontmatter `category`. Pure static — the board
    //     listing is just another generated HTML page linking to the articles.
    if config.bbs.enabled {
        write_boards_index(&opts.out, &multi, &langs, &css, &config.bbs.boards_path)?;
    }

    // ── 5. Emit a CNAME file when a custom domain is configured, so static
    //      hosts (GitHub Pages / Cloudflare Pages / Vercel) pick it up without
    //      a separate pipeline step.
    if let Some(domain) = &config.site.cname {
        let cname_path = opts.out.join("CNAME");
        fs::write(&cname_path, format!("{domain}\n"))
            .with_context(|| format!("write {}", cname_path.display()))?;
        info!("wrote CNAME for {domain}");
    }

    info!(
        "wrote {} pages in {:.1}s total",
        page_count,
        t0.elapsed().as_secs_f64()
    );

    Ok(())
}

// ── helpers ───────────────────────────────────────────────────────────────

/// An internal reference found while walking the tree, pending verification
/// against the emitted page set. `page_dir` is the referencing page's
/// directory ("" at the root) — the base the browser resolves relative
/// hrefs against.
struct LinkRef {
    lang: String,
    page: String,
    page_dir: String,
    href: String,
}

/// Collect `[text](url)` link URLs from parsed blocks (recursing through
/// containers and inline nests). Image URLs are skipped: they reference
/// assets, not pages.
fn collect_inline_link_urls(blocks: &[markdown::SpannedBlock]) -> Vec<String> {
    let mut out = Vec::new();
    for sb in blocks {
        collect_block_link_urls(std::slice::from_ref(&sb.block), &mut out);
    }
    out
}

/// Push the link URLs of one inline run, recursing into nested spans.
fn link_urls_in_inlines(inlines: &[markdown::Inline], out: &mut Vec<String>) {
    for i in inlines {
        match i {
            markdown::Inline::Link { text, url } => {
                out.push(url.clone());
                link_urls_in_inlines(text, out);
            }
            markdown::Inline::Strong(inner) | markdown::Inline::Emphasis(inner) => {
                link_urls_in_inlines(inner, out);
            }
            _ => {}
        }
    }
}

/// Push the link URLs of bare blocks — list item children carry `Block`s
/// rather than `SpannedBlock`s, so the walk needs a span-free entry.
fn collect_block_link_urls(blocks: &[markdown::Block], out: &mut Vec<String>) {
    for block in blocks {
        match block {
            markdown::Block::Paragraph(inlines) => link_urls_in_inlines(inlines, out),
            markdown::Block::Heading { text, .. } => link_urls_in_inlines(text, out),
            markdown::Block::List { items, .. } => {
                for item in items {
                    link_urls_in_inlines(&item.inlines, out);
                    collect_block_link_urls(&item.children, out);
                }
            }
            markdown::Block::Table { headers, rows } => {
                for cell in headers {
                    link_urls_in_inlines(cell, out);
                }
                for row in rows {
                    for cell in row {
                        link_urls_in_inlines(cell, out);
                    }
                }
            }
            markdown::Block::Blockquote(inner) | markdown::Block::Center(inner) => {
                out.extend(collect_inline_link_urls(inner));
            }
            markdown::Block::Div { children, .. } => {
                out.extend(collect_inline_link_urls(children));
            }
            _ => {}
        }
    }
}

/// Collect hrefs from a parsed SUMMARY nav tree (recursively; section nodes
/// carry no href).
fn collect_nav_hrefs(nodes: &[NavNode]) -> Vec<String> {
    let mut out = Vec::new();
    for n in nodes {
        if !n.href.is_empty() {
            out.push(n.href.clone());
        }
        out.extend(collect_nav_hrefs(&n.children));
    }
    out
}

/// Normalize an internal reference to a flat-site page path, resolved
/// against the referencing page's directory — the same resolution the
/// browser performs on the emitted href.
///
/// Returns `None` for references outside the check's scope: external URLs,
/// `mailto:`/`data:`, pure fragments (`#anchor`), protocol-relative URLs,
/// and non-page targets (anything not `.md` or `.html`). Only page-shaped
/// refs are verifiable against the emitted page set; checking anything else
/// would report assets as broken.
fn normalize_page_ref(href: &str, page_dir: &str) -> Option<String> {
    let href = href.trim();
    if href.is_empty() {
        return None;
    }
    let lower = href.to_ascii_lowercase();
    if lower.starts_with("http://")
        || lower.starts_with("https://")
        || lower.starts_with("mailto:")
        || lower.starts_with("data:")
        || href.starts_with("//")
    {
        return None;
    }
    let path = match href.split_once('#') {
        Some((p, _)) => p,
        None => href,
    };
    if path.is_empty() {
        return None; // pure in-page fragment
    }
    let path_lower = path.to_ascii_lowercase();
    if !path_lower.ends_with(".md") && !path_lower.ends_with(".html") {
        return None; // asset or unknown extension — not a page ref
    }
    let absolute = path.starts_with('/');
    let mut parts: Vec<&str> = Vec::new();
    let base_iter: Vec<&str> = if absolute {
        Vec::new()
    } else {
        page_dir.split('/').filter(|s| !s.is_empty()).collect()
    };
    for seg in base_iter
        .into_iter()
        .chain(path.trim_start_matches('/').split('/'))
    {
        match seg {
            "" | "." => {}
            ".." => {
                parts.pop(); // lexical clamp at the root, like the browser
            }
            s => parts.push(s),
        }
    }
    let joined = parts.join("/");
    // Apply the emitter's page-shape rules via the one folding helper
    // (`.md`/`.html` → `.html`, README/index leaf → parent index).
    let normalized = page_path_of(&joined);
    if normalized.is_empty() {
        Some("index.html".to_string())
    } else {
        Some(normalized)
    }
}

/// Map a language-relative markdown path to its flat-site page path:
/// `.md` (or an already-`.html` ref) → `.html`, with a README/index leaf
/// folding into its parent directory's `index.html` (the root folds to
/// `index.html`). This is the single folding rule; the page loop, the
/// broken-link check and the MCP URL builder all go through it.
pub(crate) fn page_path_of(rel: &str) -> String {
    let p = rel.replace('\\', "/");
    let stem = p
        .strip_suffix(".md")
        .or_else(|| p.strip_suffix(".html"))
        .unwrap_or(&p);
    let lower = stem.to_ascii_lowercase();
    if stem.is_empty()
        || lower == "readme"
        || lower == "index"
        || lower.ends_with("/readme")
        || lower.ends_with("/index")
    {
        match stem.rsplit_once('/') {
            Some((parent, _)) if !parent.is_empty() => format!("{parent}/index.html"),
            _ => "index.html".to_string(),
        }
    } else {
        format!("{stem}.html")
    }
}

/// RFC 3339 local timestamp for build records.
///
/// Replicates the previous `chrono` spelling exactly: `Z` at a zero offset,
/// `±HH:MM` otherwise (`to_rfc3339_opts(Secs, use_z = true)`).
fn timestamp_now() -> String {
    let now = jiff::ZonedDateTime::now();
    if now.offset() == jiff::tz::Offset::UTC {
        now.strftime("%Y-%m-%dT%H:%M:%SZ").to_string()
    } else {
        now.strftime("%Y-%m-%dT%H:%M:%S%:z").to_string()
    }
}

/// Write `build_status.json` into the output directory.
pub fn write_build_status(out: &Path, status: &BuildStatus) -> Result<()> {
    let path = out.join("build_status.json");
    let json =
        serde_json::to_string_pretty(status).with_context(|| "serialize build_status.json")?;
    fs::write(&path, json).with_context(|| format!("write {}", path.display()))
}

/// Build, and persist the build record on BOTH outcomes.
///
/// [`build`] itself writes the success record (it owns the counts and
/// diagnostics); this wrapper catches the failure path — the output dir has
/// already been cleared at that point, so without the wrapper a failed
/// rebuild would leave NO record and `docs.status` would keep reporting the
/// last successful build forever.
pub fn build_with_status(opts: &BuildOptions) -> Result<()> {
    let started = Instant::now();
    match build(opts) {
        Ok(()) => Ok(()),
        Err(e) => {
            let status = BuildStatus {
                built_at: timestamp_now(),
                duration_ms: started.elapsed().as_millis() as u64,
                ok: false,
                error: Some(format!("{e:?}")),
                pages: 0,
                documents: 0,
                chunks: 0,
                langs: Vec::new(),
                missing_translations: Vec::new(),
                broken_links: Vec::new(),
                // Never a claim about the pages: a failed build's output
                // is a mixture, or nothing at all.
                lane: "unknown".to_string(),
            };
            // The build may have bailed before even creating the output
            // dir (e.g. "no language directories"); the record must land
            // regardless — create the dir on demand.
            let _ = fs::create_dir_all(&opts.out);
            if let Err(write_err) = write_build_status(&opts.out, &status) {
                warn!("cannot persist failed-build record: {write_err:#}");
            }
            Err(e)
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn write_multi_page(
    out: &Path,
    mp: &MultiPage,
    default_lang: &str,
    lang_order: &[&str],
    css: &str,
    site_base: &str,
    site_title: &Option<String>,
    favicon: &Option<String>,
    title_template: &str,
    menu: &[crate::config::MenuEntry],
) -> Result<()> {
    // Pick the default language's content for the visible HTML (SEO + no-JS).
    let default = mp
        .pages
        .get(default_lang)
        .or_else(|| mp.pages.values().next())
        .ok_or_else(|| anyhow::anyhow!("no language content for {}", mp.page_path))?;

    // Serialise all language data to JSON.
    let json_data = serde_json::to_string(&mp.pages)?;

    let out_path = out.join(&mp.page_path);
    if let Some(parent) = out_path.parent() {
        fs::create_dir_all(parent)?;
    }

    let has_hero = default.frontmatter.hero.unwrap_or(false);

    let page_title = default.title.clone();
    let display_title = title_template.replace("{title}", &page_title);

    let mut html = String::new();
    html.push_str("<!doctype html>\n<html lang=\"");
    html.push_str(default_lang);
    html.push_str("\" data-langs=\"");
    html.push_str(&lang_order.join(","));
    html.push_str("\">\n<head>\n<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">\n<title>");
    html.push_str(&html_escape_text(&display_title));
    html.push_str("</title>\n");
    html.push_str(&speculation_rules_script());
    if let Some(f) = favicon {
        html.push_str(&format!("<link rel=\"icon\" href=\"{f}\">\n"));
    }
    html.push_str("<style>\n");
    html.push_str(css);
    let magnify = crate::icons::icon_svg("magnify", 16);

    // Top-bar menu entries ([site.menu] rows) — the header's center nav.
    let mut menu_html = String::new();
    for entry in menu {
        menu_html.push_str(&format!(
            "<a class=\"lg-topnav-link\" href=\"{}\">{}</a>",
            html_escape_text(&rewrite_nav_link(&entry.href)),
            html_escape_text(&entry.label)
        ));
    }
    let menu_nav = if menu_html.is_empty() {
        String::new()
    } else {
        format!("<nav class=\"hk-header-nav lg-topnav\" aria-label=\"Site\">{menu_html}</nav>")
    };

    // The top bar — hikari header grammar: brand left, menu center, page
    // tools right; the mobile nav toggle rides the left edge (wired by
    // lagrange_js, hidden by CSS on desktop widths).
    let topbar = |right: &str| {
        let brand = html_escape_text(site_title.as_deref().unwrap_or(&page_title));
        let home = if site_base.is_empty() {
            "/".to_string()
        } else {
            site_base.to_string()
        };
        format!(
            "<div class=\"lg-topbar\">\
             <header class=\"hk-header hk-header-md\">\
             <div class=\"hk-header-left\">\
             <button type=\"button\" class=\"lg-nav-toggle\" aria-label=\"Navigation\" aria-expanded=\"false\">{}</button>\
             <a href=\"{home}\" class=\"lg-brand\" title=\"{brand}\">{brand}</a>\
             </div>\
             {menu_nav}\
             <div class=\"hk-header-right\">{right}</div>\
             </header>\
             </div>",
            crate::icons::icon_svg("menu", 20),
        )
    };

    if has_hero {
        // Landing pages: top bar with the language switcher, no sidebar.
        html.push_str("\n</style>\n</head>\n<body class=\"lg-hero\">\n");
        html.push_str(&topbar("<div id=\"lg-sw\"></div>"));
        html.push_str("<main class=\"content\" id=\"lg-body\">\n");
    } else {
        // Docs pages: top bar carries the search; the sidebar keeps the nav
        // tree and the bottom-left language dropdown.
        let search_html = format!(
            "<div class=\"lg-search-box\">\
             <span class=\"lg-search-icon\">{magnify}</span>\
             <input type=\"text\" placeholder=\"Search…\" id=\"lg-search-input\" autocomplete=\"off\" spellcheck=\"false\">\
             <button type=\"button\" id=\"lg-search-clear\" aria-label=\"Clear search\" title=\"Clear search\">{}</button>\
             <div id=\"lg-search-results\" class=\"hi-scroll-container\"></div>\
             </div>",
            crate::icons::icon_svg("close", 12),
        );
        html.push_str("\n</style>\n</head>\n<body>\n");
        html.push_str(&topbar(&search_html));
        html.push_str(
            "<div class=\"layout\">\n\
             <aside class=\"sidebar\">\n\
             <nav id=\"lg-sidebar\" class=\"hk-sidebar hi-scroll-container\">\n",
        );
        html.push_str(&default.sidebar_html);
        html.push_str(
            "\n</nav>\n\
             <div class=\"lg-lang-footer\"><div id=\"lg-sw\"></div></div>\n\
             </aside>\n\
             <main class=\"content hi-scroll-container\" id=\"lg-body\">\n",
        );
    }
    html.push_str(&default.body);
    html.push_str("\n</main>\n");

    html.push_str(&default.comments_mount);

    if !has_hero {
        html.push_str("</div>\n");
    }

    // Embedded language data.
    html.push_str("<script type=\"application/json\" id=\"lg-data\">");
    html.push_str(&json_data);
    html.push_str("</script>\n");

    // Client-side language logic + live block tab toggling.
    // Diagram vendor tags go FIRST: the deferred mermaid/KaTeX scripts and
    // the diagram.js bootstrap must exist before any init pass runs, and the
    // flags are the union across every language variant of this page (all
    // variants ship in this one HTML file).
    let mut diagram_needs = crate::diagram::DiagramNeeds::default();
    for p in mp.pages.values() {
        diagram_needs.merge(p.diagrams);
    }
    html.push_str(&crate::diagram::vendor_tags(diagram_needs));
    // The search index lives at the site root, not next to the page: give
    // the runtime the "../../" prefix for this page's depth so a page in a
    // subdirectory fetches the real index (root-hosted or under a
    // --site-url path prefix — the prefix is never involved).
    let site_root = "../".repeat(mp.page_path.matches('/').count());
    html.push_str(&lagrange_js(&site_root));
    html.push_str(&live_block_js());
    html.push_str("</body>\n</html>\n");

    fs::write(&out_path, html).with_context(|| format!("write {}", out_path.display()))?;
    Ok(())
}

// ── inline JavaScript ─────────────────────────────────────────────────────

/// The page-side modules the legacy lane always ships (scrollbar, modal,
/// clipboard) plus the live demo card's toggles.
fn live_block_js() -> String {
    // Embed shared JS modules (vanilla, no framework):
    // - scrollbar.js: hikari overlay scrollbar port
    // - modal.js: stack-based popup manager
    // - clipboard.js: tairitsu ClipboardOps::copy_to_clipboard binding
    let scrollbar_js = include_str!("comments/scrollbar.js");
    let modal_js = include_str!("comments/modal.js");
    let clipboard_js = include_str!("comments/clipboard.js");

    // Icons for JS-generated DOM come from the lgUI icon registry injected
    // by lagrange_js() — fed from the same mdi_path table as the build-time
    // rendered icons, so nothing here hard-codes SVG path data.
    let prefix = format!(
        "<script>{scrollbar_js}</script>\n<script>{modal_js}</script>\n<script>{clipboard_js}</script>\n"
    );
    let suffix = r##"<script>
(function(){
  /* ── live demo cards (.lg-live) ──
     A card's state IS two attributes: data-live-active (tsx | rust) and
     data-view (preview | source). apply() derives every pane's visibility
     and both segmented controls' checked state from them, so the shipped
     HTML — whose inline styles already agree with the attributes — needs no
     init pass, and neither does a body the language switcher swaps in.
     Delegated, so the toggles keep working across that swap. */
  function apply(card){
   var lang=card.getAttribute('data-live-active');
   var view=card.getAttribute('data-view');
   var panes=card.querySelectorAll('[data-lang-group]');
   for(var i=0;i<panes.length;i++){
    var p=panes[i],on=p.getAttribute('data-lang-group')===lang;
    /* the raw bodies feed the copy control only — never shown */
    if(p.classList.contains('lg-live-stage'))on=on&&view!=='source';
    else if(p.classList.contains('lg-live-src'))on=on&&view==='source';
    else on=false;
    p.style.display=on?'':'none';
   }
   var ts=card.querySelectorAll('.hk-tabs-trigger');
   for(var j=0;j<ts.length;j++){
    var t=ts[j];
    var sel=t.hasAttribute('data-lang')?t.getAttribute('data-lang')===lang:t.getAttribute('data-pane')===view;
    t.setAttribute('aria-checked',sel?'true':'false');
    if(sel){t.setAttribute('data-active','true');t.removeAttribute('tabindex')}
    else{t.removeAttribute('data-active');t.setAttribute('tabindex','-1')}
   }
  }
  function pick(t){
   var card=t.closest('.lg-live');if(!card)return;
   if(t.hasAttribute('data-lang'))card.setAttribute('data-live-active',t.getAttribute('data-lang'));
   else if(t.hasAttribute('data-pane'))card.setAttribute('data-view',t.getAttribute('data-pane'));
   else return;
   apply(card);
  }
  document.addEventListener('click',function(e){
   var t=e.target&&e.target.closest?e.target.closest('.lg-live .hk-tabs-trigger'):null;
   if(t)pick(t);
  });
  /* The segmented control is a radiogroup with a roving tabindex: only the
     selected option is a tab stop, so arrow keys are how a keyboard reaches
     the other one. */
  document.addEventListener('keydown',function(e){
   var k=e.key;
   if(k!=='ArrowLeft'&&k!=='ArrowRight'&&k!=='ArrowUp'&&k!=='ArrowDown')return;
   var t=e.target&&e.target.closest?e.target.closest('.lg-live .hk-tabs-trigger'):null;
   if(!t)return;
   var group=t.parentNode.querySelectorAll('.hk-tabs-trigger');
   if(group.length<2)return;
   e.preventDefault();
   var i=Array.prototype.indexOf.call(group,t);
   var step=(k==='ArrowLeft'||k==='ArrowUp')?-1:1;
   var next=group[(i+step+group.length)%group.length];
   next.focus();
   pick(next);
  });
})();
</script>"##;
    prefix + suffix
}

fn lagrange_js(site_root: &str) -> String {
    let ui_js = include_str!("comments/ui.js");
    // Feed the lgUI icon registry from the same mdi_path table that
    // build-time icon_svg() renders from — one source of truth for icons
    // on both the Rust and the JS side.
    let icons = crate::icons::icons_js_object(crate::icons::ALL_ICONS);
    let translate = crate::icons::icon_svg("translate", 16);
    let chevron = format!("<path d=\"{}\"/>", crate::icons::mdi_path("chevron-down"));
    let boot = LAGRANGE_JS_TEMPLATE
        .replace("@TRANSLATE_ICON@", &translate)
        .replace("@CHEVRON_ICON_PATH@", &chevron)
        .replace("@SITE_ROOT@", site_root);
    format!("<script>window.lgUI=window.lgUI||{{}};lgUI.icons={icons};</script>\n<script>{ui_js}</script>\n{boot}")
}

/// Speculation Rules injected into every generated page (both lanes): same
/// origin only (`href_matches: "/*"` never matches a cross-origin href), at
/// `moderate` eagerness — the browser starts prefetching on pointer hover
/// (~50ms dwell) and prerenders the target document, so an in-site link
/// click lands on an already-rendered page instead of the white gap a bare
/// MPA navigation paints between unload and first paint (measured on the
/// deployed docs sites: TTFB ~370ms, FCP ~560ms per navigation). Firefox
/// honors the prefetch half (137+) and ignores prerender; Safari ignores
/// the rules entirely but smooths the navigation itself via cross-document
/// View Transitions (see the `@view-transition` block in the stylesheet).
/// Kept in lockstep with the webui lane's template
/// (`packages/webui/src/docsShell/template.ts`) — both embed this exact
/// JSON, and each lane's tests pin its own copy.
pub(crate) const SPECULATION_RULES_JSON: &str = r#"{"prefetch":[{"source":"document","where":{"href_matches":"/*"},"eagerness":"moderate"}],"prerender":[{"source":"document","where":{"href_matches":"/*"},"eagerness":"moderate"}]}"#;

/// The `<script type="speculationrules">` element as injected into a page
/// head. A dedicated formatter so both the legacy page template and the
/// boards index stay byte-identical.
pub(crate) fn speculation_rules_script() -> String {
    format!("<script type=\"speculationrules\">{SPECULATION_RULES_JSON}</script>\n")
}

const LAGRANGE_JS_TEMPLATE: &str = r##"<script>
(function(){
 var D=JSON.parse(document.getElementById('lg-data').textContent);
 var LR='@SITE_ROOT@';
 var N={"ar":"العربية","en":"English","es":"Español","fr":"Français","ja":"日本語","ko":"한국어","ru":"Русский","zh-Hans":"简体中文","zh-Hant":"繁體中文"};
 var DL='en',CUR='en';
 var BL={'zh':'zh-Hans','zh-CN':'zh-Hans','zh-Hans':'zh-Hans','zh-TW':'zh-Hant','zh-Hant':'zh-Hant','zh-HK':'zh-Hant'};
 function gL(){var q=new URLSearchParams(location.search).get('lang');if(q&&D[q])return q;var s=localStorage['lagrange-lang'];if(s&&D[s])return s;var bl=navigator.language||'';if(BL[bl])return BL[bl];var sh=bl.split('-')[0];if(BL[sh])return BL[sh];return D[sh]?sh:DL}
 function sL(l){if(!D[l])l=DL;CUR=l;localStorage['lagrange-lang']=l;var u=new URL(location);u.searchParams.set('lang',l);history.replaceState(null,'',u);rL(l)}
 function rL(l){
  var p=D[l]||D[DL];if(!p)return;
  document.documentElement.lang=l;document.title=p.title;
  document.getElementById('lg-body').innerHTML=p.body;
  var sb=document.getElementById('lg-sidebar');if(sb){sb.innerHTML=p.sidebar_html;var cp=location.pathname.replace(/\/+$/,'')||'/index.html';var links=sb.querySelectorAll('a');for(var i=0;i<links.length;i++){var h=links[i].getAttribute('href');if(h===cp||h+'/index.html'===cp||cp+'/index.html'===h)links[i].classList.add('active')}}
  var cl=document.getElementById('lg-lang-cur');if(cl)cl.textContent=N[l]||l;
  var os=document.querySelectorAll('.lg-lang-opt');for(var i=0;i<os.length;i++)os[i].classList.toggle('selected',os[i].dataset.lang===l);
  /* chrome i18n — re-apply UI strings after every render (body is swapped) */
  var si=document.getElementById('lg-search-input');if(si)si.placeholder=lgUI.t('search');
  var sc=document.getElementById('lg-search-clear');if(sc){sc.title=lgUI.t('clearSearch');sc.setAttribute('aria-label',lgUI.t('clearSearch'))}
  var cp=document.querySelectorAll('.hk-code-highlight-copy,.hi-code-highlight-copy,.lg-diagram-actions .hk-icon-button,.lg-live-actions .hk-icon-button');for(var i=0;i<cp.length;i++){cp[i].title=lgUI.t('copyCode');cp[i].setAttribute('aria-label',lgUI.t('copyCode'))}
   /* live demo cards: the Preview | Source captions (TSX / Rust are not translated) */
   var lt=document.querySelectorAll('.lg-live .hk-tabs-trigger[data-pane]');for(var i=0;i<lt.length;i++)lt[i].textContent=lgUI.t(lt[i].getAttribute('data-pane'));
  var nt=document.querySelector('.lg-nav-toggle');if(nt){nt.title=lgUI.t('nav');nt.setAttribute('aria-label',lgUI.t('nav'))}
  /* diagrams — render mermaid/KaTeX previews in the freshly swapped body */
  if(window.lgDiagram)window.lgDiagram.init();
 }
 lgUI.i18n={cur:function(){return CUR},set:sL,detect:gL};
 /* ── mobile nav drawer ── */
 var mq=window.matchMedia('(max-width: 768px)');
 var navBtn=document.querySelector('.lg-nav-toggle');
 var scrim=document.createElement('div');scrim.className='lg-nav-scrim';scrim.setAttribute('aria-hidden','true');
 function navApply(o){document.body.classList.toggle('lg-nav-open',o);navBtn.setAttribute('aria-expanded',o?'true':'false')}
 function navClose(){navApply(false)}
 navBtn.onclick=function(){navApply(!document.body.classList.contains('lg-nav-open'))};
 scrim.onclick=navClose;
 document.addEventListener('keydown',function(e){if(e.key==='Escape')navClose()});
 var sbl=document.getElementById('lg-sidebar');
 if(sbl){sbl.addEventListener('click',function(e){var a=e.target.closest('a');if(a&&mq.matches)navClose()})}
 if(mq.addEventListener)mq.addEventListener('change',function(){if(!mq.matches)navClose()});
 function navTitle(){navBtn.title=lgUI.t('nav');navBtn.setAttribute('aria-label',lgUI.t('nav'))}
 navTitle();
 document.body.appendChild(scrim);
 /* ── language dropdown — hikari select grammar ── */
 var sw=document.getElementById('lg-sw');sw.className='lg-lang-select';
 sw.innerHTML='<button type="button" class="hk-select-trigger hk-select-sm lg-lang-trigger">@TRANSLATE_ICON@<span class="hk-select-value" id="lg-lang-cur"></span><span class="hk-select-arrow lg-lang-arrow"><svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor">@CHEVRON_ICON_PATH@</svg></span></button><div class="lg-lang-panel hk-select-dropdown hi-scroll-container"></div>';
 var trigger=sw.querySelector('.lg-lang-trigger');
 var panel=sw.querySelector('.lg-lang-panel');
 var ls=document.documentElement.dataset.langs?document.documentElement.dataset.langs.split(','):Object.keys(D).sort();
 for(var i=0;i<ls.length;i++){var l=ls[i];var o=document.createElement('a');o.href='?lang='+l;o.className='lg-lang-opt';o.dataset.lang=l;o.textContent=N[l]||l;o.onclick=function(e){e.preventDefault();sL(this.dataset.lang);pv.close()};panel.appendChild(o)}
 var pv=lgUI.popover(sw,panel,{title:'language'});
 trigger.onclick=function(){pv.toggle()};

 /* ── search (sharded inverted index) — on lgUI timers/network/popover ── */
 var si=document.getElementById('lg-search-input'),sr=document.getElementById('lg-search-results'),sc=document.getElementById('lg-search-clear');
 var sp=si?lgUI.popover(si.closest('.lg-search-box'),sr,{title:'search'}):null;
 function he(s){return s.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;')}
 function isCJK(c){return(c>='\u4e00'&&c<='\u9fff')||(c>='\u3400'&&c<='\u4dbf')||(c>='\u3040'&&c<='\u30ff')||(c>='\uac00'&&c<='\ud7af')||(c>='\uf900'&&c<='\ufaff')}
 function tokenize(q){var t=[];var cs=q.split('');var i=0;while(i<cs.length){var c=cs[i];if(c.charCodeAt(0)<128&&c.match(/[a-z0-9]/i)){var w='';while(i<cs.length&&cs[i].match(/[a-z0-9]/i))w+=cs[i++].toLowerCase();if(w.length>=2)t.push(w)}else if(isCJK(c)){if(i+1<cs.length&&isCJK(cs[i+1]))t.push(c+cs[i+1]);i++}else{i++}}return t}
 function doSearch(q){
  if(!q||q.length<2){sr.innerHTML='';sp.close();return}
  lgUI.loadJSON(LR+'search_meta.json',function(meta){
   if(!meta||!meta.shards)meta={docs:[],shards:[]};
   var tokens=tokenize(q);if(!tokens.length){sr.innerHTML='';sp.close();return}
   var L=CUR;var needed={};for(var i=0;i<tokens.length;i++){var c=tokens[i].charCodeAt(0)%16;needed[meta.shards[c]]=true}
   var names=Object.keys(needed);if(!names.length){sr.innerHTML='';sp.close();return}
   var loaded=0;var all={};
   function check(){
    loaded++;if(loaded<names.length)return;
    var sets=[];var hits={};
    for(var i=0;i<tokens.length;i++){
     var s={};for(var j=0;j<names.length;j++){var idx=all[names[j]]||{};var ps=idx[tokens[i]]||[];for(var k=0;k<ps.length;k++){var p=ps[k];s[p[0]]=true;(hits[p[0]]=hits[p[0]]||{})[p[1]]=true}}
     sets.push(s)
    }
    var ids=sets[0];for(var i=1;i<sets.length;i++){var n={};for(var k in ids)if(sets[i][k])n[k]=true;ids=n}
    var result=[];
    for(var k in ids){var d=meta.docs[k];if(d&&d.lang===L){
     var view={url:d.url,title:d.title,snippet:d.snippet};
     var hc=hits[k];
     if(hc&&d.chunks){for(var ck in hc){if(d.chunks[ck]){view.snippet=(d.chunks[ck].text||d.chunks[ck].snippet||'').slice(0,160);break}}}
     result.push(view)}}
    result=result.slice(0,10);
    if(!result.length){sr.innerHTML='<div class="lg-no">'+he(lgUI.t('noResults'))+'</div>';sp.open();return}
    var h='';
    for(var i=0;i<result.length;i++){var r=result[i];h+='<a href="'+he(r.url)+'?lang='+L+'" class="lg-hit"><b>'+he(r.title)+'</b>';if(r.snippet)h+='<span>'+r.snippet.replace(/</g,'&lt;')+'</span>';h+='</a>'}
    sr.innerHTML=h;sp.open()
   }
   for(var i=0;i<names.length;i++){(function(n){lgUI.loadJSON(LR+n,function(idx){all[n]=idx;check()})})(names[i])}
  })
 }
 if(si){
  si.oninput=lgUI.debounce(function(){if(sc)sc.classList.toggle('show',!!si.value);doSearch(si.value)},200);
  if(sc)sc.onclick=function(){si.value='';sc.classList.remove('show');sp.close();si.focus()};
 }

 /* ── hikari sidebar collapse — delegated so section toggles survive the
    language switch (rL replaces the sidebar innerHTML). The hikari SCSS
    hides children on [data-expanded="false"]; the header click flips the
    attributes and the arrow class. A click on a link inside the header
    navigates instead. ── */
 document.addEventListener('click',function(e){
  var h=e.target&&e.target.closest?e.target.closest('.hk-sidebar-section-header,.hk-sidebar-item-header'):null;
  if(!h)return;
  if(e.target.closest('a'))return;
  var ex=h.getAttribute('aria-expanded')==='true';
  h.setAttribute('aria-expanded',ex?'false':'true');
  var ch=h.parentElement.querySelector('.hk-sidebar-section-children,.hk-sidebar-item-children');
  if(ch){ch.setAttribute('data-expanded',ex?'false':'true');ch.setAttribute('aria-hidden',ex?'true':'false')}
  var ar=h.querySelector('.hk-sidebar-section-arrow,.hk-sidebar-item-arrow');
  if(ar)ar.classList.toggle('rotated',!ex);
 });

 /* The body a live demo card copies: the ACTIVE language's raw source —
    the card's state is its data-live-active attribute. */
 function activeLiveRaw(card){
  var lang=card.getAttribute('data-live-active');
  var raws=card.querySelectorAll('.lg-live-raw');
  for(var i=0;i<raws.length;i++)if(raws[i].getAttribute('data-lang-group')===lang)return raws[i].textContent;
  return '';
 }
 /* ── code copy — delegated so buttons keep working after rL body swaps ── */
 document.addEventListener('click',function(e){
  if(!e.target||!e.target.closest)return;
  /* The diagram card's control is the family IconButton rendered by the
     library card: no `data-copy` (its props do not pass attributes through),
     so its payload is the card's own hidden raw source. The fenced blocks'
     card button has no payload either — their code sits in the card. */
  var lv=e.target.closest('.lg-live .lg-live-actions .hk-icon-button');
  var dia=lv?null:e.target.closest('.lg-diagram .lg-diagram-actions .hk-icon-button');
  var btn=dia||lv;
  var payload='';
  if(lv){
   payload=activeLiveRaw(lv.closest('.lg-live'));
  }else if(dia){
   var raw=dia.closest('.lg-diagram').querySelector('.lg-diagram-raw');
   payload=raw?raw.textContent:'';
  }else{
   /* Two fenced-card shapes exist across renderer generations: the current
      library CodeHighlight card (`.hk-code-highlight-copy`, no payload — its
      code is the `pre code` beside it, same contract the webui lane's shell
      handler reads) and the older scaffold (`.hi-code-highlight-copy`
      carrying a `data-copy` attribute). Reading both keeps one runtime
      honest across every site still on this lane. */
   btn=e.target.closest('.hk-code-highlight-copy,.hi-code-highlight-copy[data-copy]');
   if(!btn)return;
   var codeCard=btn.closest('.hk-code-highlight');
   var codeEl=codeCard?codeCard.querySelector('pre code'):null;
   payload=codeEl?codeEl.textContent:(btn.getAttribute('data-copy')||'');
  }
  /* The copied face follows the REAL write result. window.lagrangeCopy
     resolves to whether the clipboard verifiably received the text (see
     src/comments/clipboard.ts): a refused write paints nothing. With no
     channel at all (the comments runtime never loaded) there is no copy —
     and no success lie either; the old code added `copied` unconditionally,
     which is how a dead click still showed success. */
  var paint=function(ok){btn.classList.toggle('copied',ok);if(ok)setTimeout(function(){btn.classList.remove('copied')},1500)};
  if(window.lagrangeCopy)window.lagrangeCopy(payload).then(paint,function(){paint(false)});
 });

 /* ── init ── */
 sL(gL());
})();
</script>"##;

// ── JSON serialisation for LangPage ───────────────────────────────────────

impl serde::Serialize for LangPage {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        use serde::ser::SerializeStruct;
        // Three "live" fields (consumed by the client language switcher) plus a
        // `meta` bag carrying frontmatter-derived fields the front-end may want
        // (title is duplicated here intentionally so a language switch does not
        // lose the explicit frontmatter title). The comment mount is NOT
        // serialised — it is static HTML, identical across languages.
        let mut st = s.serialize_struct("LangPage", 4)?;
        st.serialize_field("title", &self.title)?;
        st.serialize_field("body", &self.body)?;
        st.serialize_field("sidebar_html", &self.sidebar_html)?;
        st.serialize_field("meta", &PageMeta::from(&self.frontmatter))?;
        st.end()
    }
}

/// The subset of frontmatter surfaced to the client (for the language switcher
/// and any future progressive enhancement). Kept small and optional.
#[derive(serde::Serialize)]
struct PageMeta {
    #[serde(skip_serializing_if = "Option::is_none")]
    date: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    category: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    tags: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    hero: Option<bool>,
}

impl From<&FrontMatter> for PageMeta {
    fn from(fm: &FrontMatter) -> Self {
        Self {
            date: fm.date.clone(),
            category: fm.category.clone(),
            tags: fm.tags.clone(),
            description: fm.description.clone(),
            hero: fm.hero,
        }
    }
}

// ── single page (legacy, kept for potential direct use) ───────────────────

/// The site's base PATH from `--site-url` ("" at the domain root).
///
/// `--site-url https://wowsp.langyo.xyz/docs` deploys the flat output under
/// `/docs/` on that host; every root-relative link lagrange emits must carry
/// this prefix or it escapes the deployment (404 into the hosting SPA's
/// fallback). Only the URL's path participates — scheme and host never do.
pub(crate) fn site_base(site_url: &Option<String>) -> String {
    let url = site_url.as_deref().unwrap_or("");
    let rest = url
        .strip_prefix("https://")
        .or_else(|| url.strip_prefix("http://"))
        .unwrap_or(url);
    let path = rest.split_once('/').map(|(_, p)| p).unwrap_or("");
    let path = path.trim_end_matches('/');
    if path.is_empty() {
        String::new()
    } else {
        format!("/{path}")
    }
}

/// Turn a SUMMARY href into a flat site path (no language prefix), joined
/// onto the site's base path. Language switching is handled via
/// `?lang=xx` query params.
///
/// The base is the PATH portion of `--site-url` ("" when the site is
/// deployed at the domain root). Root-relative output would escape that
/// prefix on hosts serving the site under a sub-path — the wowsp docs live
/// at `wowsp.langyo.xyz/docs/` and every `/guides/…` link 404'd into the
/// website's SPA fallback (user report, 2026-11-05) — so the base rides
/// along on every emitted link.
fn absolute_href(href: &str, base: &str) -> String {
    if href.starts_with("http://")
        || href.starts_with("https://")
        || href.starts_with("mailto:")
        || href.starts_with('/')
        || href.starts_with('#')
    {
        return href.to_string();
    }
    let p = href.trim_start_matches("./");
    let p = if let Some(stripped) = p.strip_suffix(".md") {
        format!("{stripped}.html")
    } else {
        p.to_string()
    };
    let p = if p == "README.html" {
        "index.html".to_string()
    } else {
        p
    };
    if base.is_empty() {
        format!("/{p}")
    } else {
        format!("{base}/{p}")
    }
}

fn rewrite_asset_paths(html: &str, page_path: &str) -> String {
    let depth = page_path.matches('/').count();
    let up = "../".repeat(depth);
    if up.is_empty() {
        return html.to_string();
    }
    html.replace("src=\"docs/", &format!("src=\"{up}"))
        .replace("href=\"docs/", &format!("href=\"{up}"))
}

/// Project collected knowledge into the search layer's input: one
/// translation with its chunks (source span text rides along so snippets
/// come straight from the markdown file).
fn build_search_docs(collected: &[knowledge::CollectedDoc]) -> Vec<crate::search::SearchDoc> {
    collected
        .iter()
        .map(|d| crate::search::SearchDoc {
            lang: d.lang.clone(),
            title: d.title.clone(),
            page_path: d.page_path.clone(),
            document_id: d.document_id.clone(),
            revision: d.revision.clone(),
            chunks: d
                .chunks
                .iter()
                .map(|c| crate::search::SearchChunk {
                    heading_path: c.heading_path.clone(),
                    anchor: c.anchor.clone(),
                    source_text: c.source_text.clone(),
                })
                .collect(),
        })
        .collect()
}

// ── markdown helpers ──────────────────────────────────────────────────────

/// Build the per-page comment mount-point HTML. Thin wrapper around
/// [`comments::mount_html`] that assembles the [`MountInput`] from the site
/// config and the page's frontmatter.
fn build_comments_mount(
    config: &CommentsConfig,
    fm: &FrontMatter,
    page_path: &str,
    canonical: Option<&str>,
) -> String {
    let input = MountInput {
        config,
        frontmatter: fm,
        page_path,
        canonical,
    };
    comments::mount_html(&input)
}

/// The `tsxKey`s of a page's TSX demos: deduplicated, in order of
/// appearance. The same walk the renderer runs, so a key is listed exactly
/// when the body carries a `[data-live-tsx]` stage for it.
fn page_tsx_keys(blocks: &[markdown::SpannedBlock]) -> Vec<String> {
    let mut keys: Vec<String> = Vec::new();
    for key in crate::live::collect_demos(blocks)
        .iter()
        .filter_map(crate::live::Demo::tsx_key)
    {
        if !keys.contains(&key) {
            keys.push(key);
        }
    }
    keys
}

/// The first LEVEL-1 markdown heading, or `None`. A heading of any other
/// level is not a page title: the devtools landing keeps its h1 inside a
/// centered HTML block, and taking any level would name the page after the
/// first h2 below it (the "Quick start" landing-title bug). Mirrors the
/// `level: 1` filter the knowledge.json collector already applies.
fn first_heading(blocks: &[markdown::SpannedBlock]) -> Option<String> {
    for b in blocks {
        if let markdown::Block::Heading { level: 1, text } = &b.block {
            return Some(collect_text(text));
        }
    }
    None
}

fn collect_text(inlines: &[markdown::Inline]) -> String {
    use markdown::Inline;
    inlines
        .iter()
        .map(|i| match i {
            Inline::Text(s) => s.clone(),
            Inline::Code(s) => s.clone(),
            Inline::Strong(inner) | Inline::Emphasis(inner) => collect_text(inner),
            Inline::Link { text, .. } => collect_text(text),
            Inline::Image { alt, .. } => alt.clone(),
            Inline::InlineHtml(_) => String::new(),
        })
        .collect()
}

// ── file-system walkers ───────────────────────────────────────────────────

fn parse_summary(path: &Path) -> Result<Vec<NavNode>> {
    let source = match fs::read_to_string(path) {
        Ok(s) => s,
        Err(_) => return Ok(Vec::new()),
    };
    let mut roots: Vec<NavNode> = Vec::new();
    let mut current_section: Option<NavNode> = None;
    let mut section_depth = 0;

    for line in source.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed == "---" {
            continue;
        }
        // # Section header — start a new section group
        if trimmed.starts_with('#') && !trimmed.starts_with("##") {
            if let Some(section) = current_section.take() {
                roots.push(section);
            }
            let (title, icon) = split_summary_heading(trimmed);
            current_section = Some(NavNode {
                title,
                href: String::new(),
                icon,
                children: Vec::new(),
            });
            section_depth = 0;
            continue;
        }
        // ## Sub-section within a section
        if trimmed.starts_with("##") {
            let (title, icon) = split_summary_heading(trimmed);
            let sub = NavNode {
                title,
                href: String::new(),
                icon,
                children: Vec::new(),
            };
            if let Some(ref mut sec) = current_section {
                sec.children.push(sub);
                section_depth = 1;
            }
            continue;
        }
        // Parse - [Title](url) or * [Title](url)
        let body = trimmed
            .trim_start_matches('-')
            .trim_start_matches('*')
            .trim_start();
        let Some(open) = body.find('[') else { continue };
        let Some(rel_close) = body[open..].find(']') else {
            continue;
        };
        let close = open + rel_close;
        let title = &body[open + 1..close];
        let rest = &body[close + 1..];
        let Some(lp) = rest.find('(') else { continue };
        let Some(rp_rel) = rest[lp..].find(')') else {
            continue;
        };
        let rp = lp + rp_rel;
        let url = &rest[lp + 1..rp];

        let node = NavNode {
            title: title.to_string(),
            href: rewrite_nav_link(url),
            icon: None,
            children: Vec::new(),
        };

        // For top-level items (no current section), add to roots
        if let Some(section) = current_section.as_mut() {
            if section_depth > 0 {
                // Place under the last ## sub-section
                if let Some(sub) = section.children.last_mut() {
                    sub.children.push(node);
                } else {
                    section.children.push(node);
                }
            } else {
                section.children.push(node);
            }
        } else {
            roots.push(node);
        }
    }
    if let Some(section) = current_section.take() {
        roots.push(section);
    }
    Ok(roots)
}

/// Split a SUMMARY heading line into its title and its group icon.
///
/// `## Buttons & actions {icon=pointer}` is the title `Buttons & actions`
/// with the lucide icon `pointer`; a URL in the braces is an image instead.
/// The suffix counts only at the very end of the heading, so a title that
/// merely contains braces keeps them. An empty value (`{icon=}`) strips the
/// suffix and declares no icon.
fn split_summary_heading(line: &str) -> (String, Option<String>) {
    let text = line.trim_start_matches('#').trim();
    let (head, value) = match text.rfind("{icon=") {
        Some(open) => match text[open + "{icon=".len()..].strip_suffix('}') {
            Some(value) => (&text[..open], Some(value.trim())),
            None => (text, None),
        },
        None => (text, None),
    };
    let title = head.trim().to_string();
    // An explicit "no icon" on a group beats inheriting a default.
    let icon = match value {
        Some(value) if !value.is_empty() => Some(value.to_string()),
        _ => None,
    };
    (title, icon)
}

fn rewrite_nav_link(url: &str) -> String {
    if url.starts_with("http") || url.starts_with('#') {
        return url.to_string();
    }
    // Split off fragment.
    let (path, fragment) = match url.split_once('#') {
        Some((p, f)) => (p, Some(f)),
        None => (url, None),
    };
    if path.is_empty() {
        return url.to_string();
    }
    let stripped = path.strip_prefix("./").unwrap_or(path);
    let p = std::path::Path::new(stripped);
    let is_readme = p
        .file_name()
        .is_some_and(|f| f == "README.md" || f == "readme.md");
    let rewritten = if is_readme {
        match p.parent() {
            Some(d) if !d.as_os_str().is_empty() => format!("{}/index.html", d.display()),
            _ => "index.html".to_string(),
        }
    } else {
        stripped
            .strip_suffix(".md")
            .map(|x| format!("{x}.html"))
            .unwrap_or_else(|| stripped.to_string())
    };
    match fragment {
        Some(f) => format!("{rewritten}#{f}"),
        None => rewritten,
    }
}

/// What converting one language's SUMMARY tree needs to know about the site.
struct NavContext<'a> {
    /// This language's page icons, by page path.
    icons: &'a BTreeMap<String, String>,
    /// The default language's — a translation that declares no `icon`
    /// inherits the default language's for the same page.
    default_icons: &'a BTreeMap<String, String>,
    /// Page paths this language has a translation of.
    pages: &'a [&'a str],
    /// Page paths the default language has.
    default_pages: &'a [&'a str],
    default_lang: &'a str,
    /// The site's base path (`""` at the domain root).
    base: &'a str,
}

/// The flat page path a SUMMARY link resolves to, or `None` when the link
/// does not point at a page of this site (an external URL, a bare fragment, an
/// asset, or a root-absolute path written against the deployed host).
///
/// A directory link (`guide/`, written without an extension) lands on that
/// directory's `index.html`.
fn nav_page_path(href: &str) -> Option<String> {
    let lower = href.to_ascii_lowercase();
    if lower.starts_with("http://")
        || lower.starts_with("https://")
        || href.starts_with("//")
        || lower.starts_with("mailto:")
    {
        return None;
    }
    let bare = href.split('#').next().unwrap_or("");
    if bare.is_empty() || bare.starts_with('/') {
        return None;
    }
    let lower = bare.to_ascii_lowercase();
    let lookup = if lower.ends_with(".html") || lower.ends_with(".md") {
        bare.to_string()
    } else if lower.contains('.') {
        // An asset, or any file the build never emits as a page.
        return None;
    } else {
        format!("{}/index.html", bare.trim_end_matches('/'))
    };
    Some(page_path_of(&lookup))
}

/// SUMMARY tree → the webui lane's manifest nav (lang-relative hrefs —
/// the shell prefixes the language segment itself).
///
/// Two things are resolved here rather than in the shell, because only the
/// build knows them:
///
/// - **icons** — a heading's `{icon=…}` wins; a page entry takes its page's
///   frontmatter `icon`, this language's or, when the translation declares
///   none, the default language's;
/// - **fallback** — an entry whose page has no translation in this language
///   but has one in the default language links to that page with a
///   root-absolute URL (`/en/guides/x.html`), which the shell loads as a
///   whole page, and says so with `fallback: true`. Without it the entry
///   would be a 404 under the per-language URL scheme.
fn to_manifest_nav(
    nodes: &[NavNode],
    ctx: &NavContext<'_>,
) -> Vec<crate::webui_lane::ManifestNavNode> {
    nodes
        .iter()
        .map(|n| {
            let href = rewrite_nav_link(&n.href);
            let page = nav_page_path(&href);
            let fallback = page
                .as_deref()
                .filter(|path| !ctx.pages.contains(path) && ctx.default_pages.contains(path));
            let href = match fallback {
                Some(path) => {
                    let fragment = href
                        .rsplit_once('#')
                        .map(|(_, fragment)| format!("#{fragment}"))
                        .unwrap_or_default();
                    format!(
                        "{base}/{lang}/{path}{fragment}",
                        base = ctx.base,
                        lang = ctx.default_lang,
                        path = path,
                        fragment = fragment
                    )
                }
                None => href,
            };
            let icon = n.icon.clone().or_else(|| {
                page.as_deref().and_then(|path| {
                    ctx.icons
                        .get(path)
                        .or_else(|| ctx.default_icons.get(path))
                        .cloned()
                })
            });
            crate::webui_lane::ManifestNavNode {
                title: n.title.clone(),
                href,
                icon,
                fallback: fallback.is_some(),
                children: to_manifest_nav(&n.children, ctx),
            }
        })
        .collect()
}

/// A group heading's icon for the LEGACY sidebar. The split is the webui
/// lane's own (`DocIcon`): a URL is an image; anything else is a lucide
/// name, which needs the shell's icon set and has no glyph on this lane.
fn nav_group_icon(icon: Option<&str>) -> String {
    match icon {
        Some(value)
            if value.starts_with("//") || value.starts_with('/') || value.contains("://") =>
        {
            format!(
                "<img class=\"lg-nav-icon\" src=\"{}\" alt=\"\" width=\"16\" height=\"16\">",
                html_escape_text(value)
            )
        }
        _ => String::new(),
    }
}

fn walk_md(dir: &Path) -> Result<Vec<PathBuf>> {
    let mut out = Vec::new();
    walk_md_inner(dir, &mut out)?;
    out.sort();
    Ok(out)
}

/// Read a markdown file, following relative-path symlinks.
///
/// On Windows with `core.symlinks = false`, git stores a symlink as a
/// regular file whose content is the symlink target path (e.g.
/// `../../README.md`). This function detects that pattern — a file whose
/// entire content looks like a relative path pointing to another `.md`
/// file — and transparently follows it, reading the real target instead.
///
/// Real symlink targets (on Unix or Windows with symlinks enabled) are
/// resolved by the OS and work without this logic; this is a fallback
/// for the broken-symlink-as-text-file case.
pub(crate) fn read_md_or_follow(path: &Path) -> Result<String> {
    let raw = fs::read_to_string(path)?;

    // Heuristic: the file is a broken symlink if its trimmed content is a
    // single line that looks like a relative path to a .md file.
    let trimmed = raw.trim();
    if trimmed.lines().count() <= 1
        && (trimmed.starts_with("../") || trimmed.starts_with("./"))
        && trimmed.ends_with(".md")
    {
        // Resolve relative to the symlink file's directory.
        let dir = path.parent().unwrap_or(Path::new("."));
        let target = dir.join(trimmed);
        if target.is_file() {
            tracing::debug!(
                "following path-symlink: {} → {}",
                path.display(),
                target.display()
            );
            return fs::read_to_string(&target)
                .with_context(|| format!("read symlink target {}", target.display()));
        }
    }

    Ok(raw)
}

fn walk_md_inner(dir: &Path, out: &mut Vec<PathBuf>) -> Result<()> {
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let path = entry.path();
        if path.is_dir() {
            walk_md_inner(&path, out)?;
        } else if path.extension().and_then(|e| e.to_str()) == Some("md") {
            out.push(path);
        }
    }
    Ok(())
}

// ── redirects ────────────────────────────────────────────────────────────

/// Serve `[[redirects]]` on the legacy lane and return the pairs for the
/// manifest.
///
/// Every `from` gets a jump page — meta refresh plus a canonical link, and a
/// plain link for a reader whose browser ignores the refresh. A `from` that is
/// a real page is NOT written: the page wins, and the collision is said aloud
/// (it is almost always a redirect left in place after the page came back).
///
/// Returns the table for the manifest — which is why it is called BEFORE the
/// manifest is written: a table refused here fails the build outright, so a
/// half-checked table never reaches the webui lane either.
fn write_redirects(
    out: &Path,
    redirects: &[crate::config::RedirectConfig],
    pages: &BTreeMap<String, MultiPage>,
    base: &str,
) -> Result<Vec<crate::webui_lane::ManifestRedirect>> {
    let mut manifest = Vec::new();
    // Resolve every entry FIRST and refuse the whole table before writing a
    // single jump page: a redirect that leads nowhere, or back into itself,
    // is a misconfiguration whose only symptom is a reader looping or landing
    // on a 404 — and neither shows up in the broken-link report (a redirect's
    // `to` names a page that does not exist, which is exactly what that
    // report cannot see). Unlike a `from` that collides with a real page (a
    // legitimate leftover, warned and skipped), nothing here is recoverable
    // by serving the rest.
    let mut active: Vec<(String, String, String)> = Vec::new();
    // The `to` AS WRITTEN, per active entry. Chain resolution walks these:
    // the normalized `to` in `active` is fragment-stripped, and a chain
    // resolved through stripped values would silently drop the terminal
    // step's anchor (a deep link `b → guides/home.html#install` landed the
    // reader on `home` without it after the chain fix — R6, 2026-12-03).
    let mut raw_tos: std::collections::BTreeMap<String, String> = std::collections::BTreeMap::new();
    for redirect in redirects {
        if redirect.from.contains(['#', '?', '\\']) {
            // A `from` with a fragment or query is not a filename: the
            // normalized path would keep the mark and write a file no URL
            // can reach (`real.html#sec.html`), while the webui lane rejects
            // the same value outright. Say why and skip, mirroring that.
            warn!(
                "[[redirects]] `from` {:?} carries a fragment/query/backslash — skipped",
                redirect.from
            );
            continue;
        }
        let from = normalize_redirect_path(&redirect.from);
        if from.is_empty() {
            warn!("[[redirects]] has an empty `from` — skipped");
            continue;
        }
        if pages.contains_key(&from) {
            warn!(
                "[[redirects]] `{}` is a real page — the page is served and the redirect is skipped",
                from
            );
            continue;
        }
        let (to, target) = normalize_redirect_target(&redirect.to, base);
        raw_tos.insert(from.clone(), redirect.to.clone());
        active.push((from, to, target));
    }
    validate_redirects(&active, pages)?;
    // Resolve chains to their TERMINAL page before anything is written. A
    // `to` that names another redirect's `from` used to travel as-is: the
    // legacy reader then hopped twice (fine), but the webui lane negotiates
    // a stub over the TARGET page's languages — and an intermediate `to` is
    // not a page, so negotiation could not resolve it and wrote every
    // language, 404ing the locales the terminal does not exist in. One hop
    // to the terminal is better for the reader too. Cycles were refused
    // above, so the walk terminates.
    let mut resolved: Vec<(String, String, String)> = Vec::with_capacity(active.len());
    for (from, to, target) in active {
        let mut terminal_to = to;
        let mut terminal_target = target;
        // A fragment written on ANY step belongs to that step's destination;
        // the terminal step's fragment wins (the reader lands there).
        while let Some(raw) = raw_tos.get(&terminal_to).cloned() {
            let (next_to, next_target) = normalize_redirect_target(&raw, base);
            terminal_to = next_to;
            terminal_target = next_target;
        }
        resolved.push((from, terminal_to, terminal_target));
    }
    for (from, to, target) in resolved {
        let page = out.join(&from);
        if let Some(parent) = page.parent() {
            fs::create_dir_all(parent).with_context(|| format!("create {}", parent.display()))?;
        }
        fs::write(&page, redirect_page(&target))
            .with_context(|| format!("write redirect {}", page.display()))?;
        manifest.push(crate::webui_lane::ManifestRedirect { from, to });
    }
    Ok(manifest)
}

/// Refuse `[[redirects]]` tables a reader could get lost in. An entry is
/// DANGLING when its target is neither a real page, nor another redirect's
/// `from`, nor an absolute URL; the table is CYCLIC when following `to` links
/// from some `from` returns to a node already on the path (a two-way pair and
/// a self-redirect are the same defect at different lengths). A chain that
/// ends on a real page, however long, is fine — a page moved twice is normal.
fn validate_redirects(
    active: &[(String, String, String)],
    pages: &BTreeMap<String, MultiPage>,
) -> Result<()> {
    use std::collections::BTreeMap as Map;
    let starts: Map<&str, &str> = active
        .iter()
        .map(|(from, to, _)| (from.as_str(), to.as_str()))
        .collect();
    // Case-fold before the scheme check: `HTTPS://X` in a hand-written toml
    // is the same URL as its lowercase spelling, and treating it as a site
    // path would manufacture a garbage page name (the webui lane's stub
    // writer is case-insensitive on this exact check, so the lanes must
    // agree — R8, 2026-12-03).
    let is_external = |to: &str| {
        let lower = to.to_ascii_lowercase();
        lower.starts_with("https://") || lower.starts_with("http://") || lower.starts_with("//")
    };
    // `to` values carry fragments and `.md` spellings; compare them as
    // pages. `None` = off-site (nothing to check, nothing to walk);
    // `Some("")` = names no page — the empty-target refusal's business.
    // THE one resolution the refusal and the cycle walk share: a mutation
    // that folds the empty case into either skip turns the empty-target
    // cases red, with no second predicate to forget.
    let resolve_to = |to: &str| -> Option<String> {
        if is_external(to) {
            return None;
        }
        let bare = to.split('#').next().unwrap_or("");
        Some(normalize_redirect_path(bare))
    };
    let mut problems = Vec::new();
    for (from, to, _) in active {
        let Some(target) = resolve_to(to) else {
            continue;
        };
        // An empty destination — `""`, a bare fragment, `"./"`, blank —
        // normalizes to no page at all, and `absolute_href` would silently
        // send the reader to the SITE ROOT. That is not the "external, skip"
        // case: it is a misconfiguration the docs promise to refuse, named
        // like the rest.
        //
        // MUT:redirect-empty-target — folding this refusal into either skip
        // (`None` above, or the `continue` below) turns exactly the
        // empty-target cases red: the resolution is the one shared predicate.
        if target.is_empty() {
            problems.push(format!("`{from}` redirects to an empty target"));
            continue;
        }
        if !pages.contains_key(&target) && !starts.contains_key(target.as_str()) {
            problems.push(format!(
                "`{from}` redirects to `{to}`, which is neither a page nor a redirect"
            ));
        }
    }
    for (from, _, _) in active {
        let from = from.as_str();
        let mut seen: Vec<String> = vec![from.to_string()];
        let mut cursor = from.to_string();
        // The walk is bounded by the table itself: a chain that visits every
        // entry once and still has a next hop has necessarily come back
        // around. Bounding here (and not only on the `seen` test below) keeps
        // the loop finite by construction, whatever the detection says.
        while let Some(next) = starts.get(cursor.as_str()).and_then(|to| resolve_to(to)) {
            if seen.len() > active.len() || seen.contains(&next) {
                problems.push(format!(
                    "`{from}` redirects in a circle: {} → `{}`",
                    seen.join(" → "),
                    next
                ));
                break;
            }
            seen.push(next.clone());
            cursor = next;
        }
    }
    if problems.is_empty() {
        return Ok(());
    }
    problems.sort();
    problems.dedup();
    anyhow::bail!(
        "[[redirects]] in lagrange.toml is not walkable:\n  {}",
        problems.join("\n  ")
    )
}

/// The page path a redirect end names: `./a/b.md`, `/a/b.html` and `a/b`
/// all read as the flat-site page they resolve to.
fn normalize_redirect_path(path: &str) -> String {
    let path = path.trim().trim_start_matches('/');
    let path = path.strip_prefix("./").unwrap_or(path);
    if path.is_empty() {
        // Nothing named — never the site's index.
        return String::new();
    }
    // Dot segments name nothing on a flat site: `"../"` would otherwise fold
    // through `page_path_of` into a real-looking filename whose URL the
    // browser resolves back to the site root — the silent send-to-root the
    // empty-target refusal exists for, by a neighbouring spelling. The
    // webui's redirectPath rejects the same segments, so the lanes agree.
    if path
        .split('/')
        .any(|segment| segment == ".." || segment == ".")
    {
        return String::new();
    }
    let lower = path.to_ascii_lowercase();
    if lower.ends_with(".md") || lower.ends_with(".html") {
        normalize_page_ref(path, "").unwrap_or_else(|| page_path_of(path))
    } else {
        page_path_of(path)
    }
}

/// Where a redirect leads: `to` as a language-relative page path when it is
/// one (for the manifest), and the URL the legacy jump page sends a reader
/// to. An absolute URL passes through untouched.
fn normalize_redirect_target(to: &str, base: &str) -> (String, String) {
    let to = to.trim();
    // Case-fold, like the validator: an upper-spelled scheme is still an
    // off-site URL, and the original case travels verbatim.
    let lower = to.to_ascii_lowercase();
    if lower.starts_with("https://") || lower.starts_with("http://") || lower.starts_with("//") {
        return (to.to_string(), to.to_string());
    }
    let (path, fragment) = match to.split_once('#') {
        Some((path, fragment)) => (path, Some(fragment)),
        None => (to, None),
    };
    let page = normalize_redirect_path(path);
    let mut target = absolute_href(&page, base);
    if let Some(fragment) = fragment {
        target.push('#');
        target.push_str(fragment);
    }
    (page, target)
}

/// The legacy lane's jump page for a moved URL.
fn redirect_page(target: &str) -> String {
    let target = html_escape_text(target);
    format!(
        "<!doctype html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n\
         <meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">\n\
         <title>Page moved</title>\n\
         <link rel=\"canonical\" href=\"{target}\">\n\
         <meta http-equiv=\"refresh\" content=\"0; url={target}\">\n\
         </head>\n<body>\n<p>This page has moved to <a href=\"{target}\">{target}</a>.</p>\n\
         </body>\n</html>\n"
    )
}

// ── assets ────────────────────────────────────────────────────────────────

/// Favicon auto-detection: when `[site] favicon` is not configured, the
/// first of these src-root files becomes the site icon (a root asset is
/// copied to the output root wholesale, so detection is enough — no extra
/// copy step).
const FAVICON_CANDIDATES: &[&str] = &["favicon.svg", "favicon.png", "favicon.ico", "favicon.webp"];
/// Same auto-detection for the brand logo (the admin header's brand slot).
const LOGO_CANDIDATES: &[&str] = &["logo.svg", "logo.webp", "logo.png"];

/// The first candidate that exists as a file under `src`, else `None`.
fn auto_detect_asset(src: &Path, candidates: &[&str]) -> Option<String> {
    candidates
        .iter()
        .find(|c| src.join(c).is_file())
        .map(|c| (*c).to_string())
}

/// A src-root asset name → its root-absolute served URL.
fn root_asset_url(path: &str, base: &str) -> String {
    let name = std::path::Path::new(path)
        .file_name()
        .map(|f| f.to_string_lossy().to_string())
        .unwrap_or_else(|| path.to_string());
    if base.is_empty() {
        format!("/{name}")
    } else {
        format!("{base}/{name}")
    }
}

fn copy_root_assets(src: &Path, out: &Path) -> Result<()> {
    for entry in fs::read_dir(src)? {
        let entry = entry?;
        let path = entry.path();
        if path.is_file() && path.extension().and_then(|e| e.to_str()) != Some("md") {
            fs::copy(&path, out.join(entry.file_name()))?;
        }
    }
    let license_src = src.parent().map(|root| root.join("LICENSE"));
    if let Some(ref license) = license_src {
        if license.is_file() && !out.join("LICENSE").exists() {
            fs::copy(license, out.join("LICENSE"))?;
        }
    }
    Ok(())
}

/// True when the configured comment mode needs the lagrange comment runtime
/// (the `<lagrange-comments>` custom element + its JS/CSS). The third-party
/// embeds (`disqus`/`giscus`/`github-issue`) ship their own scripts, so they
/// do not need our runtime; `none` obviously needs nothing.
fn needs_comment_runtime(config: &CommentsConfig) -> bool {
    use crate::config::CommentMode;
    // Every mode except None renders the <lagrange-comments> component and
    // thus needs the embedded runtime JS/CSS.
    config.is_active() && matches!(config.mode, CommentMode::Proxied | CommentMode::StaticJson)
}

/// Write the browser-side comment runtime (`lagrange-comments.js` + CSS) into
/// `<out>/assets/`.
///
/// The runtime lives in `src/comments/runtime.{js,css}` and is embedded into
/// the binary at compile time via `include_str!`, so this works for a prebuilt
/// binary installed from crates.io — no source tree or exe-sibling filesystem
/// lookup needed.
fn copy_crate_assets(out: &Path) -> Result<()> {
    let dest = out.join("assets");
    fs::create_dir_all(&dest)?;
    for (name, bytes) in EMBEDDED_ASSETS {
        fs::write(dest.join(name), bytes)?;
    }
    info!(
        "embedded {} browser runtime asset(s) → {}",
        EMBEDDED_ASSETS.len(),
        dest.display()
    );
    Ok(())
}

/// The browser-side assets embedded at compile time straight from
/// `src/comments/`. Listing them here keeps the set explicit; adding a new
/// asset means dropping the file in `src/comments/` and adding one entry.
const EMBEDDED_ASSETS: &[(&str, &str)] = &[
    ("lagrange-comments.js", include_str!("comments/runtime.js")),
    (
        "lagrange-comments.css",
        include_str!("comments/runtime.css"),
    ),
];

/// Emit a per-language boards index page when `[bbs] enabled = true`.
///
/// For each language, group every page that carries a `category` frontmatter
/// by that category, and write `<out>/<boards_path>/index.html` listing the
/// boards with their post counts and links. Pages without a category are
/// omitted (they don't belong to a board). This is a pure-static projection —
/// no new data model, just a generated listing over the same pages.
fn write_boards_index(
    out: &Path,
    multi: &BTreeMap<String, MultiPage>,
    langs: &[String],
    css: &str,
    boards_path: &str,
) -> Result<()> {
    for lang in langs {
        // Collect (category, title, url) for every page in this language that
        // has a category.
        let mut boards: BTreeMap<String, Vec<(String, String)>> = BTreeMap::new();
        for mp in multi.values() {
            let Some(page) = mp.pages.get(lang) else {
                continue;
            };
            let Some(cat) = &page.frontmatter.category else {
                continue;
            };
            let title = page.title.clone();
            let url = format!("/{}", mp.page_path);
            boards.entry(cat.clone()).or_default().push((title, url));
        }
        if boards.is_empty() {
            continue;
        }

        let dir = out.join(lang).join(boards_path);
        fs::create_dir_all(&dir).with_context(|| format!("create {}", dir.display()))?;

        let mut body = String::new();
        body.push_str("<h1>Boards</h1>\n");
        // Sort each board's posts, then render alphabetically by board name.
        for posts in boards.values_mut() {
            posts.sort();
        }
        for (cat, posts) in boards.iter() {
            body.push_str(&format!("<h2>{}</h2>\n<ul>\n", html_escape_text(cat)));
            for (title, url) in posts {
                body.push_str(&format!(
                    "  <li><a href=\"{}\">{}</a></li>\n",
                    url,
                    html_escape_text(title)
                ));
            }
            body.push_str("</ul>\n");
        }

        let html = format!(
            "<!doctype html>\n<html lang=\"{lang}\">\n<head>\n<meta charset=\"utf-8\">\n\
             <meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">\n\
             <title>Boards</title>\n{}\n<style>\n{css}\n</style>\n</head>\n<body>\n\
             <div class=\"layout\"><main class=\"content\">\n{body}\n</main></div>\n\
             </body>\n</html>\n",
            speculation_rules_script()
        );
        let path = dir.join("index.html");
        fs::write(&path, html).with_context(|| format!("write {}", path.display()))?;
        info!("wrote boards index for {lang} ({} board(s))", boards.len());
    }
    Ok(())
}

// ── utils ─────────────────────────────────────────────────────────────────

fn html_escape_text(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for ch in s.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            _ => out.push(ch),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The legacy lane's inline search reads the per-chunk PREVIEW field. It
    /// used to read `chunks[ck].snippet`, which the preview rename removed —
    /// every hit then silently fell back to the document-level fragment (the
    /// search still "worked", it just showed the wrong text). The field name
    /// lives inside a `const` string, so nothing else can catch a rename.
    #[test]
    fn legacy_search_reads_the_chunk_preview_field() {
        // Assert the WHOLE accessor: the `snippet` half alone is trivially
        // true (it is the fallback substring), so only the expression pins
        // that read order — preview first, old field second.
        assert!(
            LAGRANGE_JS_TEMPLATE.contains("d.chunks[ck].text||d.chunks[ck].snippet"),
            "the legacy search must read the per-chunk preview (`text`) with the old field as fallback"
        );
    }

    /// Round 8 of PR #119 (S2): a language without its own SUMMARY.md
    /// inherits the default language's tree in the legacy sidebar. The
    /// manifest must export the SAME post-fallback tree — exporting
    /// before the fallback left that language with an empty sidebar.
    #[test]
    fn manifest_nav_inherits_the_default_language_summary() {
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("src");
        let out = dir.path().join("out");
        // en has a SUMMARY; ja has pages but no SUMMARY.md.
        std::fs::create_dir_all(src.join("en")).unwrap();
        std::fs::create_dir_all(src.join("ja")).unwrap();
        std::fs::write(
            src.join("en").join("SUMMARY.md"),
            "# Summary\n\n- [Quick Start](./quickstart.md)\n- [Architecture](./architecture.md)\n",
        )
        .unwrap();
        for lang in ["en", "ja"] {
            std::fs::write(
                src.join(lang).join("quickstart.md"),
                "# Quick start\n\nbody\n",
            )
            .unwrap();
            std::fs::write(
                src.join(lang).join("architecture.md"),
                "# Architecture\n\nbody\n",
            )
            .unwrap();
        }
        std::fs::write(
            src.join("lagrange.toml"),
            "[site]\ntitle = \"T\"\n[languages]\ndefault = \"en\"\norder = [\"en\", \"ja\"]\n",
        )
        .unwrap();

        build(&BuildOptions {
            src: src.clone(),
            out: out.clone(),
            site_url: None,
            default_lang: Some("en".to_string()),
        })
        .expect("build");

        let raw = std::fs::read_to_string(out.join("docs-manifest.json")).expect("manifest");
        let json: serde_json::Value = serde_json::from_str(&raw).unwrap();
        let ja_nav = json["navs"]["ja"].as_array().expect("ja nav");
        let ja_leaves = ja_nav[0]["children"].as_array().expect("ja leaves");
        assert_eq!(
            ja_leaves.len(),
            2,
            "ja inherits en's two-entry SUMMARY instead of an empty sidebar: {raw}"
        );
        assert_eq!(ja_leaves[0]["title"], "Quick Start");
        assert_eq!(ja_leaves[0]["href"], "quickstart.html");
        // Both languages export the same post-fallback tree.
        assert_eq!(json["navs"]["en"], json["navs"]["ja"]);
    }

    /// The title fallback used to take the first heading of ANY level, so a
    /// README whose h1 lives inside a centered HTML block (the fleet's
    /// landing house style) fell through to its first markdown heading —
    /// an unrelated h2. Only a level-1 markdown heading may name a page;
    /// an `<h1 align="center">…</h1>` parses as [`markdown::Block::Html`]
    /// and must not leak the h2 into the title either.
    #[test]
    fn first_heading_accepts_only_a_level_1_markdown_heading() {
        let h2_only = markdown::parse_doc("## Quick start\n\nbody\n");
        assert_eq!(
            first_heading(&h2_only),
            None,
            "an h2 is not a page title — the old any-level fallback picked it"
        );
        let h1_first = markdown::parse_doc("# Real title\n\n## Sub\n\nbody\n");
        assert_eq!(first_heading(&h1_first), Some("Real title".to_string()));
    }

    /// The devtools language landing (`en/README.md` → `index.html`) opens
    /// with `<h1 align="center">Celestia Devtools</h1>` inside an HTML block
    /// and carries no frontmatter title, so the first markdown heading in
    /// the file is its own `## Quick start` h2 — the landing's manifest
    /// title used to become "Quick start" and the docs shell rendered
    /// `<title>Quick start · Celestia Devtools</title>`
    /// (dev.docs.celestia.world/en/, 2026-12-05). An index page IS the site
    /// entry: with no frontmatter title and no markdown h1 it must take the
    /// site title, while deep pages keep their own titles.
    #[test]
    fn html_embedded_h1_landing_gets_the_site_title_not_the_first_summary_child() {
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("src");
        let out = dir.path().join("out");
        std::fs::create_dir_all(src.join("en").join("getting-started")).unwrap();
        std::fs::write(
            src.join("lagrange.toml"),
            "[site]\ntitle = \"My Site\"\n[languages]\ndefault = \"en\"\norder = [\"en\"]\n",
        )
        .unwrap();
        std::fs::write(
            src.join("en").join("SUMMARY.md"),
            "# Summary\n\n[Home](./README.md)\n\n# Getting started\n\n\
             - [Quick start](./getting-started/quick-start.md)\n",
        )
        .unwrap();
        // The landing's exact shape: centered HTML h1, no markdown h1, and
        // an h2 further down — plus a SUMMARY whose first section child is
        // also called "Quick start", so a nav-derived title would fail here
        // too.
        std::fs::write(
            src.join("en").join("README.md"),
            "<p align=\"center\"><img src=\"logo.webp\" alt=\"logo\" width=\"120\" /></p>\n\n\
             <h1 align=\"center\">My Site</h1>\n\n\
             intro\n\n\
             ## Quick start\n\n\
             body\n",
        )
        .unwrap();
        std::fs::write(
            src.join("en")
                .join("getting-started")
                .join("quick-start.md"),
            "# Quick start\n\nbody\n",
        )
        .unwrap();
        // A h1-less SUBDIRECTORY section index: `guides/index.md` folds to
        // `guides/index.html`, which is a section entry — not the site
        // entry — so the site-title fallback must not reach it.
        std::fs::create_dir_all(src.join("en").join("guides")).unwrap();
        std::fs::write(
            src.join("en").join("guides").join("index.md"),
            "## Notes\n\nbody\n",
        )
        .unwrap();

        build(&BuildOptions {
            src: src.clone(),
            out: out.clone(),
            site_url: None,
            default_lang: Some("en".to_string()),
        })
        .expect("build");

        let raw = std::fs::read_to_string(out.join("docs-manifest.json")).expect("manifest");
        let json: serde_json::Value = serde_json::from_str(&raw).unwrap();
        let pages = json["pages"].as_array().expect("pages");
        let page_title = |path: &str| -> String {
            pages
                .iter()
                .find(|p| p["path"] == path)
                .map(|p| p["langs"]["en"]["title"].as_str().unwrap().to_string())
                .unwrap_or_else(|| panic!("no manifest page {path}: {raw}"))
        };
        assert_eq!(
            page_title("index.html"),
            "My Site",
            "the landing takes the site title, never its stray h2 or the first SUMMARY child: {raw}"
        );
        assert_eq!(
            page_title("getting-started/quick-start.html"),
            "Quick start",
            "deep pages keep their own titles: {raw}"
        );
        // The intent boundary the landing fallback must never cross: a
        // title-less page that is NOT the language root keeps the crate
        // name — never the site title (this fails under an
        // `is_landing := true`-everywhere mutation).
        assert_eq!(
            page_title("guides/index.html"),
            "Lagrange",
            "a h1-less subdirectory section index is not the site entry: {raw}"
        );
    }

    /// The process cwd is shared by every test in this binary: two tests
    /// that move it at once restore each other into directories the other
    /// has already deleted. Every cwd-moving helper below holds this lock
    /// for its whole move.
    static CWD_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    /// Build from a cwd where no webui bundle can be found — `./packages/webui`
    /// cannot resolve from an empty temp dir and no override is set, so the
    /// lane is skipped even when this checkout has a built bundle on disk.
    /// Assertions about the LEGACY chrome (its flat pages, its jump pages)
    /// are only valid through this: with a bundle present the lane rewrites
    /// those pages, and such a test goes red on every machine that has
    /// built one.
    fn build_on_the_legacy_chrome(options: &BuildOptions) -> Result<()> {
        let _cwd_guard = CWD_LOCK
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let nowhere = tempfile::tempdir().unwrap();
        let cwd = std::env::current_dir().unwrap();
        std::env::set_current_dir(nowhere.path()).unwrap();
        let result = build(options);
        // Back to where the process was — unless a test that panicked
        // earlier left it in a directory that no longer exists, in which
        // case there is nothing to restore to and the next mover goes next.
        if cwd.is_dir() {
            std::env::set_current_dir(cwd).unwrap();
        }
        result
    }

    /// A one-page site with no webui bundle anywhere — the true fallback
    /// posture. Returns the output directory and the build result.
    fn build_without_a_webui(strict: bool) -> (tempfile::TempDir, std::path::PathBuf, Result<()>) {
        let _cwd_guard = CWD_LOCK
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("src");
        let out = dir.path().join("out");
        std::fs::create_dir_all(src.join("en")).unwrap();
        std::fs::write(src.join("en").join("index.md"), "# Home\n\nbody\n").unwrap();
        std::fs::write(
            src.join("lagrange.toml"),
            "[site]\ntitle = \"T\"\n[languages]\ndefault = \"en\"\norder = [\"en\"]\n",
        )
        .unwrap();
        let cwd = std::env::current_dir().unwrap();
        std::env::set_current_dir(&dir).unwrap();
        let result = build_with_webui_policy(
            &BuildOptions {
                src: src.clone(),
                out: out.clone(),
                site_url: None,
                default_lang: Some("en".to_string()),
            },
            strict,
        );
        // Back to where the process was — unless a test that panicked
        // earlier left it in a directory that no longer exists, in which
        // case there is nothing to restore to and the next mover goes next.
        if cwd.is_dir() {
            std::env::set_current_dir(cwd).unwrap();
        }
        (dir, out, result)
    }

    /// Round 9 (S2): the emitted lane must be OBSERVABLE — `run()`'s
    /// result feeds BuildStatus so a silent fallback can't ship as
    /// `ok:true` with stale chrome. This fixture has no webui build, so
    /// the legacy value is pinned here; the integration test (the repo's
    /// own docs build, which DOES have dist-docs in this worktree) pins
    /// the webui value end to end.
    #[test]
    fn build_status_records_the_legacy_lane_when_the_webui_is_absent() {
        let (_dir, out, result) = build_without_a_webui(false);
        result.expect("build");

        let raw = std::fs::read_to_string(out.join("build_status.json")).expect("status");
        let json: serde_json::Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(
            json["lane"], "legacy",
            "without a webui build the status must say so: {raw}"
        );
    }

    // MUT:strict-lane-wiring — `lane_verdict` alone passes if the call site
    // in `build` is dropped, so the posture is driven through the builder
    // itself: the same site that builds on the legacy chrome by default
    // must FAIL when the caller requires the lane. (The failure RECORD is
    // the CLI wrapper's job: `failed_build_persists_a_failure_record`.)
    #[test]
    fn a_strict_build_without_the_webui_lane_fails_instead_of_shipping_the_legacy_chrome() {
        let (_dir, _out, result) = build_without_a_webui(true);
        let err = result.expect_err("a required lane that did not run must fail the build");
        let message = format!("{err:#}");
        assert!(
            message.contains("LAGRANGE_WEBUI_STRICT=1")
                && message.contains("legacy chrome would ship"),
            "the operator is told what was about to ship and which switch refused it: {message}"
        );
    }

    /// MUT:smooth-nav-rules — every generated page head carries the
    /// browser's prefetch/prerender contract, so an in-site link click
    /// lands on an already-rendered page instead of painting the MPA white
    /// gap. Both halves are required: prefetch (Firefox 137+) and prerender
    /// (Chromium's instant landing), same-origin scoped, moderate eagerness.
    #[test]
    fn build_injects_speculation_rules_into_every_page_head() {
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("src");
        let out = dir.path().join("out");
        std::fs::create_dir_all(src.join("en")).unwrap();
        std::fs::write(src.join("en").join("index.md"), "# Home\n\nbody\n").unwrap();
        std::fs::write(
            src.join("en").join("quickstart.md"),
            "# Quick start\n\nbody\n",
        )
        .unwrap();
        std::fs::write(
            src.join("lagrange.toml"),
            "[site]\ntitle = \"T\"\n[languages]\ndefault = \"en\"\norder = [\"en\"]\n",
        )
        .unwrap();

        build_on_the_legacy_chrome(&BuildOptions {
            src: src.clone(),
            out: out.clone(),
            site_url: None,
            default_lang: Some("en".to_string()),
        })
        .expect("build");

        let html = std::fs::read_to_string(out.join("quickstart.html"))
            .unwrap_or_else(|e| panic!("page missing: {e}"));
        let rules_at = html
            .find("<script type=\"speculationrules\">")
            .unwrap_or_else(|| panic!("speculation rules missing from the page head: {html}"));
        let head_end = html.find("</head>").expect("head end");
        assert!(rules_at < head_end, "rules must sit inside <head>");

        let json_start = html[rules_at..].find('>').unwrap() + rules_at + 1;
        let json_end = html[json_start..].find("</script>").unwrap() + json_start;
        let rules: serde_json::Value =
            serde_json::from_str(&html[json_start..json_end]).expect("rules JSON");
        for half in ["prefetch", "prerender"] {
            let rule = rules[half]
                .as_array()
                .and_then(|a| a.first())
                .unwrap_or_else(|| panic!("the {half} half is required: {rules}"));
            assert_eq!(rule["eagerness"], "moderate", "{rules}");
            assert_eq!(rule["where"]["href_matches"], "/*", "{rules}");
        }
    }

    /// The boards index (and any future page template) shares the same
    /// formatter — pin its exact shape so a drift between the two legacy
    /// templates cannot happen silently.
    #[test]
    fn speculation_rules_formatter_matches_the_constant() {
        let script = speculation_rules_script();
        assert!(script.starts_with("<script type=\"speculationrules\">"));
        assert!(script.ends_with("</script>\n"));
        assert!(script.contains(SPECULATION_RULES_JSON));
    }

    /// MUT:smooth-nav-rules-boards — the boards index is its own legacy
    /// template with its own head; dropping the injection there must go
    /// red (the formatter pin above only covers the formatter, not this
    /// call site — the R2 mutation round proved exactly that survives).
    #[test]
    fn boards_index_carries_the_speculation_rules() {
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("src");
        let out = dir.path().join("out");
        std::fs::create_dir_all(src.join("en").join("guides")).unwrap();
        std::fs::write(
            src.join("en").join("guides").join("auth.md"),
            "---\ncategory: guides\n---\n\n# Auth\n\nbody\n",
        )
        .unwrap();
        std::fs::write(
            src.join("lagrange.toml"),
            "[site]\ntitle = \"T\"\n[languages]\ndefault = \"en\"\norder = [\"en\"]\n\n[bbs]\nenabled = true\n",
        )
        .unwrap();

        let config = crate::config::Config::load(&src);
        build_on_the_legacy_chrome(&BuildOptions {
            src: src.clone(),
            out: out.clone(),
            site_url: None,
            default_lang: Some("en".to_string()),
        })
        .expect("build");

        let boards_index = out
            .join("en")
            .join(&config.bbs.boards_path)
            .join("index.html");
        let html = std::fs::read_to_string(&boards_index)
            .unwrap_or_else(|e| panic!("boards index missing: {e}"));
        assert!(
            html.contains("<script type=\"speculationrules\">"),
            "boards index lost the speculation rules"
        );
        assert!(html.contains(SPECULATION_RULES_JSON));
    }

    /// Round 8 (S3/M36/M37): the lane's component sheet is a build
    /// artifact nothing else references — without this pin, dropping the
    /// write or the `--hi-*` bridge left every gate green while the
    /// emitted pages linked a 404 stylesheet.
    #[test]
    fn build_emits_the_hikari_component_sheet_for_the_webui_lane() {
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("src");
        let out = dir.path().join("out");
        std::fs::create_dir_all(src.join("en")).unwrap();
        std::fs::write(
            src.join("en").join("index.md"),
            "# Home\n\n```rust\nfn main() {}\n```\n",
        )
        .unwrap();
        std::fs::write(
            src.join("lagrange.toml"),
            "[site]\ntitle = \"T\"\n[languages]\ndefault = \"en\"\norder = [\"en\"]\n",
        )
        .unwrap();

        build_on_the_legacy_chrome(&BuildOptions {
            src,
            out: out.clone(),
            site_url: None,
            default_lang: Some("en".to_string()),
        })
        .expect("build");

        let css_path = out
            .join("assets")
            .join("docs")
            .join("hikari-components.css");
        let css = std::fs::read_to_string(&css_path)
            .unwrap_or_else(|e| panic!("component sheet missing at {}: {e}", css_path.display()));
        assert!(!css.is_empty(), "component sheet is empty");
        assert!(
            css.starts_with(":root"),
            "the --hi-* bridge must lead the sheet: {}",
            &css[..css.len().min(80)]
        );
        assert!(
            css.contains("--hi-color-primary: rgb(var(--color-primary))"),
            "the bridge must map onto hikari's own token, not the legacy palette"
        );
        // The COMPONENTS' own rules, not a `hi-` alias: the renderer emits the
        // library classes, so an alias would duplicate rules nothing matches.
        // MUT: unregistering CodeHighlight/IconButton in the webui builder
        // never passes this assertion.
        for needle in [".hk-code-highlight-code", ".hk-icon-button-ghost"] {
            assert!(
                css.contains(needle),
                "the component sheet must carry {needle} (components are unstyled without it)"
            );
        }
        // Anchored, not substring: descendant selectors may legitimately
        // contain the substring `body {` inside a rule block — what is
        // forbidden is a RULE whose selector list starts at body/html.
        let forbidden = css.lines().any(|l| {
            let s = l.trim_start();
            (s.starts_with("body") || s.starts_with("html") || s.starts_with(":root { --hi"))
                    && (s.contains('{') || s.ends_with('{'))
                    && !s.starts_with(":root { --hi") // the token bridge IS :root-scoped
                    && s != ":root {"
        });
        assert!(
            !forbidden,
            "the component sheet must never carry page-global rules"
        );
        assert!(
            !css.contains(".content {"),
            "no legacy content column rules"
        );
    }

    #[test]
    fn rewrite_nav_readme_to_index() {
        assert_eq!(rewrite_nav_link("./README.md"), "index.html");
        assert_eq!(rewrite_nav_link("./en/README.md"), "en/index.html");
    }

    #[test]
    fn rewrite_nav_fragment_preserved() {
        assert_eq!(rewrite_nav_link("./a.md#sec"), "a.html#sec");
    }

    #[test]
    fn absolute_href_passthrough() {
        assert_eq!(absolute_href("https://x.com", ""), "https://x.com");
        assert_eq!(absolute_href("#anchor", ""), "#anchor");
        assert_eq!(absolute_href("/abs/path", ""), "/abs/path");
    }

    #[test]
    fn absolute_href_flat_paths() {
        assert_eq!(
            absolute_href("./guides/quickstart.md", ""),
            "/guides/quickstart.html"
        );
        assert_eq!(absolute_href("./README.md", ""), "/index.html");
        assert_eq!(
            absolute_href("guides/architecture.md", ""),
            "/guides/architecture.html"
        );
    }

    #[test]
    fn search_index_resolves_from_the_site_root() {
        // Sub-directory pages must ask the site root for the search index;
        // the page-relative 'search_meta.json' fetch silently 404'd (or hit
        // the hosting SPA's fallback) on every non-root page.
        let root_js = lagrange_js("../");
        assert!(root_js.contains("var LR='../';"), "root prefix missing");
        assert!(
            root_js.contains("lgUI.loadJSON(LR+'search_meta.json'"),
            "index fetch must use the root prefix"
        );
        assert!(
            root_js.contains("lgUI.loadJSON(LR+n,"),
            "shard fetches must use the root prefix"
        );
        // A page at the site root keeps an empty prefix.
        assert!(lagrange_js("").contains("var LR='';"));
    }

    // ── page-shape folding (the one rule every URL builder shares) ──────

    #[test]
    fn page_path_folds_readme_index_and_keeps_subdirs() {
        assert_eq!(
            page_path_of("guides/quickstart.md"),
            "guides/quickstart.html"
        );
        assert_eq!(page_path_of("README.md"), "index.html");
        assert_eq!(page_path_of("guides/README.md"), "guides/index.html");
        assert_eq!(page_path_of("guides/index.md"), "guides/index.html");
        assert_eq!(page_path_of("index.md"), "index.html");
        // Already-html refs fold the same way (broken-link normalization
        // feeds them through this helper).
        assert_eq!(page_path_of("guides/README.html"), "guides/index.html");
        assert_eq!(page_path_of("a\\b.md"), "a/b.html", "backslashes fold");
    }

    // ── internal-link normalization (broken-link check scope) ───────────

    #[test]
    fn page_ref_normalization_matches_browser_resolution() {
        // Page-relative, same dir.
        assert_eq!(
            normalize_page_ref("other.md", "guides"),
            Some("guides/other.html".to_string())
        );
        // Explicit ./ and ../ resolution relative to the page dir.
        assert_eq!(
            normalize_page_ref("./sibling.md", "guides"),
            Some("guides/sibling.html".to_string())
        );
        assert_eq!(
            normalize_page_ref("../up.md", "guides"),
            Some("up.html".to_string())
        );
        // Absolute site paths ignore the page dir.
        assert_eq!(
            normalize_page_ref("/guides/x.md", "other/deep"),
            Some("guides/x.html".to_string())
        );
        // Fragments are stripped; pure fragments are not page refs.
        assert_eq!(
            normalize_page_ref("other.md#section", "guides"),
            Some("guides/other.html".to_string())
        );
        assert_eq!(normalize_page_ref("#anchor", "guides"), None);
        // README folding applies to links too.
        assert_eq!(
            normalize_page_ref("./README.md", "guides"),
            Some("guides/index.html".to_string())
        );
    }

    #[test]
    fn page_ref_normalization_skips_non_page_targets() {
        for href in [
            "https://example.com/x.md",
            "http://example.com/y.html",
            "mailto:a@b.c",
            "data:text/plain,no",
            "//cdn.example.com/z.md",
            "assets/logo.png",
            "files/manual.pdf",
            "",
        ] {
            assert_eq!(
                normalize_page_ref(href, "guides"),
                None,
                "{href} must be outside the broken-link check scope"
            );
        }
    }

    // ── code-copy runtime (the copied face follows the REAL write) ──────

    /// MUT:code-copy-real-result — the inline runtime must never paint the
    /// copied face unconditionally. The old shape ran
    /// `window.lagrangeCopy(payload); btn.classList.add('copied')` — a dead
    /// channel or a refused write still showed success, which is exactly the
    /// "toast says copied, clipboard has nothing" defect this wave fixes.
    #[test]
    fn code_copy_runtime_paints_only_the_real_write_result() {
        let js = lagrange_js("");
        // The copied face is a TOGGLE driven by the resolved write result,
        // never an unconditional add.
        assert!(
            js.contains("paint=function(ok){btn.classList.toggle('copied',ok)"),
            "copied face must follow the write result: {js}"
        );
        assert!(
            !js.contains("window.lagrangeCopy(payload);btn.classList.add('copied')"),
            "unconditional success paint resurfaced"
        );
        // A refused write (the promise rejects) paints the failure — and a
        // missing channel paints nothing at all (no copy, no lie).
        assert!(
            js.contains("window.lagrangeCopy(payload).then(paint,function(){paint(false)})"),
            "rejected writes must paint the failure"
        );
    }

    /// MUT:code-copy-both-card-shapes — the delegated handler must reach the
    /// CURRENT library CodeHighlight card (`.hk-code-highlight-copy`, whose
    /// source is the card's own `pre code`) alongside the older scaffold's
    /// payload attribute, or fenced blocks on this lane copy nothing.
    #[test]
    fn code_copy_runtime_reads_both_fenced_card_shapes() {
        let js = lagrange_js("");
        assert!(
            js.contains(".hk-code-highlight-copy,.hi-code-highlight-copy[data-copy]"),
            "current fenced-card copy button missing from the delegated selector"
        );
        assert!(
            js.contains("codeCard.querySelector('pre code')"),
            "current fenced-card source read missing"
        );
        // The localize pass re-labels both shapes too.
        assert!(
            js.contains("'.hk-code-highlight-copy,.hi-code-highlight-copy,.lg-diagram-actions .hk-icon-button,.lg-live-actions .hk-icon-button'"),
            "copy-code re-label misses the current fenced card"
        );
    }

    #[test]
    fn page_ref_dotdot_clamps_at_the_site_root() {
        // A page at the root linking up beyond the site root clamps to the
        // root (what the browser does with /..), never escapes the namespace.
        assert_eq!(
            normalize_page_ref("../../escape.md", ""),
            Some("escape.html".to_string())
        );
    }

    // ── live demo manifest ──────────────────────────────────────────────

    fn write(path: &Path, contents: &str) {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).unwrap();
        }
        std::fs::write(path, contents).unwrap();
    }

    fn fixture(config: &str) -> (tempfile::TempDir, BuildOptions) {
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("docs");
        write(&src.join("lagrange.toml"), config);
        std::fs::create_dir_all(src.join("en")).unwrap();
        let options = BuildOptions {
            src: src.clone(),
            out: dir.path().join("out"),
            site_url: None,
            default_lang: None,
        };
        (dir, options)
    }

    fn manifest(out: &Path) -> serde_json::Value {
        let raw = std::fs::read_to_string(out.join("docs-manifest.json")).expect("manifest");
        serde_json::from_str(&raw).expect("manifest JSON")
    }

    /// A page lists the `tsxKey` of every TSX demo its body mounts — the
    /// SPEC §2.1 hash, deduplicated, in order of appearance — and a demo with
    /// no Rust body stays out of the site-wide table.
    #[test]
    fn manifest_lists_a_pages_tsx_demos_in_order() {
        let (_dir, options) =
            fixture("[site]\ntitle = \"T\"\n[languages]\ndefault = \"en\"\norder = [\"en\"]\n");
        let a = "bd2c999f818e038e"; // tsxKey("export default () => <p>hi</p>;")
        let second = crate::live::tsx_key("export default () => <p>two</p>;");
        write(
            &options.src.join("en/demos.md"),
            "# Demos\n\n```hikari tsx\nexport default () => <p>hi</p>;\n```\n\ntext\n\n```hikari tsx\nexport default () => <p>two</p>;\n```\n\n```hikari:tsx\nexport default () => <p>hi</p>;\n```\n",
        );
        build_on_the_legacy_chrome(&options).expect("build");

        let json = manifest(&options.out);
        let page = &json["pages"][0]["langs"]["en"];
        assert_eq!(
            page["demos"],
            serde_json::json!([a, second]),
            "deduplicated, first-seen order, every spelling: {page}"
        );
        // A card's anchor names the same key the list does.
        let html = page["html"].as_str().unwrap();
        assert_eq!(
            html.matches(&format!("<!--lg-live-tsx:{a}-->")).count(),
            2,
            "{html}"
        );
        assert_eq!(
            html.matches(&format!("data-live-tsx=\"{a}\"")).count(),
            2,
            "{html}"
        );
        assert_eq!(
            html.matches(&format!("<!--lg-live-tsx:{second}-->"))
                .count(),
            1,
            "{html}"
        );
        // The legacy page carries the same cards.
        let legacy = std::fs::read_to_string(options.out.join("demos.html")).unwrap();
        assert!(
            legacy.contains(&format!("<!--lg-live-tsx:{a}-->")),
            "{legacy}"
        );
        // No Rust body anywhere: nothing to compile, the table is empty.
        assert_eq!(json["demos"], serde_json::json!({}), "{}", json["demos"]);
        assert!(
            !options.out.join("live-blocks").exists(),
            "no scratch in the site output"
        );
    }

    // ── SUMMARY group icons and fallback nav items ──────────────────────

    #[test]
    fn summary_headings_split_their_icon_suffix() {
        assert_eq!(
            split_summary_heading("## Buttons & actions {icon=pointer}"),
            ("Buttons & actions".to_string(), Some("pointer".to_string()))
        );
        assert_eq!(
            split_summary_heading("# Layer 1 {icon=https://example.com/a.png}"),
            (
                "Layer 1".to_string(),
                Some("https://example.com/a.png".to_string())
            )
        );
        assert_eq!(
            split_summary_heading("### Deep {icon= spaced-name  }"),
            ("Deep".to_string(), Some("spaced-name".to_string()))
        );
        // No suffix: the title is the whole heading.
        assert_eq!(
            split_summary_heading("## Plain"),
            ("Plain".to_string(), None)
        );
        // An empty value strips the suffix and declares no icon.
        assert_eq!(
            split_summary_heading("## None {icon=}"),
            ("None".to_string(), None)
        );
        // Braces that do not END the heading are title text.
        assert_eq!(
            split_summary_heading("## The {icon=} escape"),
            ("The {icon=} escape".to_string(), None)
        );
    }

    #[test]
    fn nav_page_path_resolves_page_links_only() {
        assert_eq!(nav_page_path("a.html"), Some("a.html".to_string()));
        assert_eq!(nav_page_path("a.html#sec"), Some("a.html".to_string()));
        assert_eq!(
            nav_page_path("guide/"),
            Some("guide/index.html".to_string())
        );
        assert_eq!(nav_page_path("guide"), Some("guide/index.html".to_string()));
        assert_eq!(nav_page_path("README.html"), Some("index.html".to_string()));
        for not_a_page in [
            "https://x.com/a.html",
            "//cdn/x.html",
            "mailto:a@b.c",
            "#frag",
            "/root-absolute.html",
            "file.pdf",
        ] {
            assert_eq!(nav_page_path(not_a_page), None, "{not_a_page}");
        }
    }

    /// A group heading's `{icon=…}` reaches the manifest and the legacy
    /// sidebar; a translation without a page falls back to the default
    /// language's page and is not a broken link; a translation without an
    /// `icon` inherits the default language's.
    #[test]
    fn nav_icons_and_fallbacks_reach_the_manifest() {
        let (_dir, mut options) = fixture(
            "[site]\ntitle = \"T\"\n[languages]\ndefault = \"en\"\norder = [\"en\", \"ja\"]\n",
        );
        write(
            &options.src.join("en/SUMMARY.md"),
            "# Guides {icon=book-open}\n- [Only English](./only-en.md)\n- [Shared](./both.md)\n## Advanced {icon=https://example.com/a.png}\n- [Shared Too](./both.md#top)\n",
        );
        write(
            &options.src.join("ja/SUMMARY.md"),
            "# ガイド {icon=book-open}\n- [英語のみ](./only-en.md)\n- [共通](./both.md)\n",
        );
        write(
            &options.src.join("en/only-en.md"),
            "---\ntitle: Only English\nicon: star\n---\nbody\n",
        );
        write(
            &options.src.join("en/both.md"),
            "---\ntitle: Both\nicon: layers\n---\nbody\n",
        );
        // The translation declares no `icon`.
        write(
            &options.src.join("ja/both.md"),
            "---\ntitle: 共通\n---\n本文\n",
        );
        options.site_url = Some("https://x.example/docs".to_string());
        build_on_the_legacy_chrome(&options).expect("build");

        let json = manifest(&options.out);
        let en = &json["navs"]["en"][0];
        assert_eq!(en["title"], "Guides");
        assert_eq!(
            en["icon"], "book-open",
            "a heading icon is the group's: {en}"
        );
        assert!(en.get("fallback").is_none(), "{en}");
        let only_en = &en["children"][0];
        assert_eq!(
            only_en["icon"], "star",
            "a page's icon is its frontmatter's"
        );
        assert_eq!(only_en["href"], "only-en.html");
        assert!(only_en.get("fallback").is_none(), "{only_en}");
        let advanced = &en["children"][2];
        assert_eq!(advanced["icon"], "https://example.com/a.png", "{advanced}");
        assert_eq!(advanced["children"][0]["href"], "both.html#top");
        assert_eq!(
            advanced["children"][0]["icon"], "layers",
            "an anchored link takes its page's icon"
        );

        let ja = &json["navs"]["ja"][0];
        assert_eq!(ja["title"], "ガイド", "the icon suffix is stripped: {ja}");
        assert_eq!(ja["icon"], "book-open");
        // No page in Japanese, one in the default language: a root-absolute
        // link to it, with the site base, and the flag.
        let fallback = &ja["children"][0];
        assert_eq!(fallback["href"], "/docs/en/only-en.html", "{fallback}");
        assert_eq!(fallback["fallback"], true, "{fallback}");
        assert_eq!(fallback["icon"], "star", "the default language page's icon");
        // A translated page keeps its language-relative href, and inherits
        // the default language's icon when its frontmatter has none.
        let shared = &ja["children"][1];
        assert_eq!(shared["href"], "both.html", "{shared}");
        assert!(shared.get("fallback").is_none(), "{shared}");
        assert_eq!(shared["icon"], "layers", "{shared}");

        // The fallback entry is NOT a broken link.
        let status: BuildStatus = serde_json::from_str(
            &std::fs::read_to_string(options.out.join("build_status.json")).unwrap(),
        )
        .unwrap();
        assert!(status.broken_links.is_empty(), "{:?}", status.broken_links);

        // The legacy sidebar: the group icon that is a URL renders; a lucide
        // name has no glyph on this lane; the suffix never leaks into a title.
        let legacy = std::fs::read_to_string(options.out.join("both.html")).unwrap();
        let nav =
            &legacy[legacy.find("id=\"lg-sidebar\"").unwrap()..legacy.find("</nav>").unwrap()];
        assert!(
            nav.contains("<img class=\"lg-nav-icon\" src=\"https://example.com/a.png\" alt=\"\" width=\"16\" height=\"16\">Advanced"),
            "{nav}"
        );
        assert!(
            nav.contains("hk-sidebar-section-title-primary\">Guides</span>"),
            "{nav}"
        );
        assert!(!nav.contains("{icon="), "{nav}");
        // A translated sidebar travels in the page's language data.
        let start = legacy
            .find("<script type=\"application/json\" id=\"lg-data\">")
            .unwrap()
            + "<script type=\"application/json\" id=\"lg-data\">".len();
        let end = start + legacy[start..].find("</script>").unwrap();
        let data: serde_json::Value = serde_json::from_str(&legacy[start..end]).unwrap();
        let ja_sidebar = data["ja"]["sidebar_html"].as_str().unwrap();
        assert!(
            ja_sidebar.contains("hk-sidebar-section-title-primary\">ガイド</span>"),
            "{ja_sidebar}"
        );
        assert!(!ja_sidebar.contains("{icon="), "{ja_sidebar}");
    }

    /// Without the key the sidebar policy is `all`; `auto` is passed through.
    #[test]
    fn the_sidebar_expand_policy_reaches_the_manifest() {
        let (_dir, options) =
            fixture("[site]\ntitle = \"T\"\n[languages]\ndefault = \"en\"\norder = [\"en\"]\n");
        write(&options.src.join("en/index.md"), "# Home\nbody\n");
        build_on_the_legacy_chrome(&options).expect("build");
        assert_eq!(manifest(&options.out)["site"]["sidebarExpand"], "all");

        let (dir, options) = fixture("[site]\ntitle = \"T\"\n[languages]\ndefault = \"en\"\norder = [\"en\"]\n[layout]\nsidebar_expand = \"auto\"\n");
        write(&options.src.join("en/index.md"), "# Home\nbody\n");
        build_on_the_legacy_chrome(&options).expect("build");
        assert_eq!(manifest(&options.out)["site"]["sidebarExpand"], "auto");
        drop(dir);
    }

    // ── redirects ────────────────────────────────────────────────────────

    /// A redirect table a reader could get lost in is refused BEFORE any jump
    /// page is written — the broken-link report cannot see it (the target
    /// never existed), so the build is the only place to say it.
    ///
    /// MUT:redirect-walk — disabling either half of `validate_redirects`
    /// (the dangling check or the walk) turns exactly its own case red.
    #[test]
    fn a_dangling_or_circular_redirect_table_fails_the_build() {
        let cases: [(&str, &str); 10] = [
            ("self", "[[redirects]]\nfrom = \"z.html\"\nto = \"z.html\"\n"),
            (
                "two-way",
                "[[redirects]]\nfrom = \"x.html\"\nto = \"y.html\"\n\n[[redirects]]\nfrom = \"y.html\"\nto = \"x.md\"\n",
            ),
            (
                "three-step",
                "[[redirects]]\nfrom = \"a.html\"\nto = \"b.html\"\n\n[[redirects]]\nfrom = \"b.html\"\nto = \"c.html\"\n\n[[redirects]]\nfrom = \"c.html\"\nto = \"a.html\"\n",
            ),
            ("dangling", "[[redirects]]\nfrom = \"gone.html\"\nto = \"nowhere.html\"\n"),
            ("empty target", "[[redirects]]\nfrom = \"e.html\"\nto = \"\"\n"),
            ("fragment only", "[[redirects]]\nfrom = \"f.html\"\nto = \"#sec\"\n"),
            ("dot-slash only", "[[redirects]]\nfrom = \"d.html\"\nto = \"./\"\n"),
            ("blank target", "[[redirects]]\nfrom = \"b2.html\"\nto = \"   \"\n"),
            ("dot-dot target", "[[redirects]]\nfrom = \"up.html\"\nto = \"../\"\n"),
            ("dot-dot deep", "[[redirects]]\nfrom = \"up2.html\"\nto = \"a/../../x.html\"\n"),
        ];
        for (name, table) in cases {
            let (_dir, options) = fixture(&format!(
                "[site]\ntitle = \"T\"\n[languages]\ndefault = \"en\"\norder = [\"en\"]\n{table}"
            ));
            write(&options.src.join("en/real.md"), "# R\nbody\n");
            let err = build_on_the_legacy_chrome(&options)
                .expect_err("a lost reader must fail the build")
                .to_string();
            assert!(err.contains("[[redirects]]"), "{name}: {err}");
            // Refused as a whole: not one jump page of the table reaches the
            // output, so a reader never meets half a broken chain.
            for stem in [
                "z", "x", "y", "a", "b", "c", "gone", "e", "f", "d", "b2", "up", "up2",
            ] {
                assert!(
                    !options.out.join(format!("{stem}.html")).exists(),
                    "{name}: `{stem}.html` was written for a refused table"
                );
            }
        }
    }

    /// The walk follows a chain to its end and only complains when it comes
    /// back: a page moved twice, and a redirect that lands on another
    /// redirect's `from`, are both legitimate.
    #[test]
    fn a_redirect_chain_that_ends_on_a_real_page_builds() {
        let (_dir, options) = fixture("[site]\ntitle = \"T\"\n[languages]\ndefault = \"en\"\norder = [\"en\"]\n[[redirects]]\nfrom = \"v1.html\"\nto = \"v2.html#install\"\n\n[[redirects]]\nfrom = \"v2.html\"\nto = \"guides/home.html#install\"\n\n[[redirects]]\nfrom = \"off.html\"\nto = \"https://elsewhere.example/x\"\n");
        write(&options.src.join("en/guides/home.md"), "# H\nbody\n");
        build_on_the_legacy_chrome(&options).expect("a walkable chain builds");
        for stem in ["v1", "v2", "off"] {
            assert!(
                options.out.join(format!("{stem}.html")).exists(),
                "`{stem}.html` should have been written"
            );
        }
        // Chains resolve to the TERMINAL page: the reader hops once, and the
        // manifest's `to` is a page the webui lane can negotiate languages
        // over — an intermediate `to` is not a page, so per-language stubs
        // for it were silent 404s in every locale the terminal lacks.
        //
        // MUT:redirect-chain-terminal — following zero steps (emitting the
        // intermediate `to`) turns both halves red.
        let manifest = manifest(&options.out);
        assert_eq!(
            manifest["redirects"],
            serde_json::json!([
                {"from": "v1.html", "to": "guides/home.html"},
                {"from": "v2.html", "to": "guides/home.html"},
                {"from": "off.html", "to": "https://elsewhere.example/x"},
            ]),
            "{}",
            manifest["redirects"]
        );
        let v1 = std::fs::read_to_string(options.out.join("v1.html")).expect("v1 jump page");
        assert!(
            v1.contains("url=/guides/home.html#install"),
            // MUT:redirect-chain-fragment — resolving through the stripped
            // normalized values loses the terminal step's anchor: the deep
            // link lands on the page top instead of `#install` (R6, S2).
            "one hop to the terminal, anchor intact: {v1}"
        );
    }

    /// A `from` with a fragment or query is not a filename: the normalized
    /// path would keep the mark and write a file no URL can reach, and the
    /// manifest would export a corrupt key. Skipped with a warning, the way
    /// the webui lane rejects the same value.
    ///
    /// MUT:redirect-from-fragment — folding the skip into the normalize call
    /// writes the unreachable file and turns both halves red.
    #[test]
    fn a_from_carrying_a_fragment_is_skipped_not_written() {
        let (_dir, options) = fixture("[site]\ntitle = \"T\"\n[languages]\ndefault = \"en\"\norder = [\"en\"]\n[[redirects]]\nfrom = \"real.html#sec\"\nto = \"guides/b.html\"\n");
        write(&options.src.join("en/guides/b.md"), "# B\nbody\n");
        build_on_the_legacy_chrome(&options).expect("build");

        let json = manifest(&options.out);
        let froms: Vec<&str> = json["redirects"]
            .as_array()
            .expect("redirects in the manifest")
            .iter()
            .map(|entry| entry["from"].as_str().expect("from"))
            .collect();
        assert!(
            !froms.iter().any(|f| f.contains('#')),
            "a fragment-bearing `from` must not reach the manifest: {froms:?}"
        );
        assert!(
            !options.out.join("real.html#sec.html").exists(),
            "no unreachable filename on disk"
        );
    }

    #[test]
    fn redirects_write_jump_pages_and_reach_the_manifest() {
        let (_dir, mut options) = fixture("[site]\ntitle = \"T\"\n[languages]\ndefault = \"en\"\norder = [\"en\"]\n[[redirects]]\nfrom = \"old/a.html\"\nto = \"guides/b.html\"\n\n[[redirects]]\nfrom = \"legacy/c.md\"\nto = \"guides/b.html#sec\"\n\n[[redirects]]\nfrom = \"cdn.html\"\nto = \"//cdn.example.org/x\"\n\n[[redirects]]\nfrom = \"upper.html\"\nto = \"HTTPS://Elsewhere.Example/Y\"\n");
        write(&options.src.join("en/guides/b.md"), "# B\nbody\n");
        options.site_url = Some("https://x.example/docs".to_string());
        build_on_the_legacy_chrome(&options).expect("build");

        let jump = std::fs::read_to_string(options.out.join("old/a.html")).expect("jump page");
        assert!(
            jump.contains("<meta http-equiv=\"refresh\" content=\"0; url=/docs/guides/b.html\">"),
            "{jump}"
        );
        assert!(
            jump.contains("<link rel=\"canonical\" href=\"/docs/guides/b.html\">"),
            "{jump}"
        );
        assert!(jump.contains("<a href=\"/docs/guides/b.html\">"), "{jump}");
        // A `.md` `from` folds like a page; a fragment on `to` survives.
        // MUT:redirect-protocol-relative — the engine declares `//host/x`
        // external (`normalize_redirect_target`); a pin here keeps that
        // branch from silently folding into the dangling check (R8 MUT-c).
        let cdn = std::fs::read_to_string(options.out.join("cdn.html")).expect("cdn jump page");
        assert!(cdn.contains("url=//cdn.example.org/x"), "{cdn}");
        // MUT:redirect-uppercase-scheme — a case-folded external check is
        // the twin of the webui stub writer's case-insensitive one; without
        // it an upper-spelled URL became a garbage page name.
        let upper =
            std::fs::read_to_string(options.out.join("upper.html")).expect("upper jump page");
        assert!(upper.contains("url=HTTPS://Elsewhere.Example/Y"), "{upper}");

        let anchored =
            std::fs::read_to_string(options.out.join("legacy/c.html")).expect("jump page");
        assert!(
            anchored.contains("url=/docs/guides/b.html#sec"),
            "{anchored}"
        );

        let json = manifest(&options.out);
        assert_eq!(
            json["redirects"],
            serde_json::json!([
                {"from": "old/a.html", "to": "guides/b.html"},
                {"from": "legacy/c.html", "to": "guides/b.html"},
                {"from": "cdn.html", "to": "//cdn.example.org/x"},
                {"from": "upper.html", "to": "HTTPS://Elsewhere.Example/Y"},
            ]),
            "{}",
            json["redirects"]
        );
    }

    /// A `from` that is a real page loses: the page is served, the redirect
    /// is dropped from the manifest, and the build says so.
    #[test]
    fn a_redirect_that_shadows_a_real_page_is_dropped() {
        let (_dir, options) = fixture("[site]\ntitle = \"T\"\n[languages]\ndefault = \"en\"\norder = [\"en\"]\n[[redirects]]\nfrom = \"guides/b.html\"\nto = \"other.html\"\n[[redirects]]\nfrom = \"gone.html\"\nto = \"guides/b.html\"\n");
        write(
            &options.src.join("en/guides/b.md"),
            "---\ntitle: The real page\n---\nreal body\n",
        );
        build_on_the_legacy_chrome(&options).expect("build");
        let page = std::fs::read_to_string(options.out.join("guides/b.html")).unwrap();
        assert!(
            page.contains("real body") && !page.contains("Page moved"),
            "{page}"
        );
        let json = manifest(&options.out);
        assert_eq!(
            json["redirects"],
            serde_json::json!([{"from": "gone.html", "to": "guides/b.html"}]),
            "{}",
            json["redirects"]
        );
    }

    #[test]
    fn redirect_paths_normalize_like_pages() {
        assert_eq!(normalize_redirect_path("./a/b.md"), "a/b.html");
        assert_eq!(normalize_redirect_path("/a/b.html"), "a/b.html");
        assert_eq!(normalize_redirect_path("README.md"), "index.html");
        assert_eq!(normalize_redirect_path("  "), "");
        assert_eq!(
            normalize_redirect_target("b.html#x", "/base"),
            ("b.html".to_string(), "/base/b.html#x".to_string())
        );
        assert_eq!(
            normalize_redirect_target("https://x.com/moved", "/base").1,
            "https://x.com/moved"
        );
    }

    // ── the legacy lane's runtime for the new card ──────────────────────

    /// The copy handler reaches the live card's button and copies the ACTIVE
    /// language's body; the re-label pass reaches it too.
    ///
    /// MUT:live-copy-active-lang — dropping the live branch leaves the copy
    /// inert and turns these red.
    #[test]
    fn the_legacy_copy_handler_copies_the_active_live_language() {
        let js = lagrange_js("");
        assert!(
            js.contains("var lv=e.target.closest('.lg-live .lg-live-actions .hk-icon-button');"),
            "{js}"
        );
        assert!(
            js.contains("payload=activeLiveRaw(lv.closest('.lg-live'));"),
            "{js}"
        );
        assert!(
            js.contains(
                "if(raws[i].getAttribute('data-lang-group')===lang)return raws[i].textContent;"
            ),
            "{js}"
        );
        // The diagram card keeps its own payload.
        assert!(js.contains("var dia=lv?null:e.target.closest('.lg-diagram .lg-diagram-actions .hk-icon-button');"), "{js}");
        // Re-labelling: the copy button and the view captions.
        assert!(js.contains(".lg-live-actions .hk-icon-button'"), "{js}");
        assert!(
            js.contains(
                "var lt=document.querySelectorAll('.lg-live .hk-tabs-trigger[data-pane]');"
            ),
            "{js}"
        );
    }

    /// The card's runtime derives every pane from the card's two state
    /// attributes, and nothing of the retired tab markup survives.
    #[test]
    fn the_legacy_live_runtime_follows_the_card_state() {
        let js = live_block_js();
        for needle in [
            ".lg-live .hk-tabs-trigger",
            "card.setAttribute('data-live-active'",
            "card.setAttribute('data-view'",
            "card.getAttribute('data-live-active')",
            "card.getAttribute('data-view')",
            "p.classList.contains('lg-live-stage')",
            "p.classList.contains('lg-live-src')",
            "t.hasAttribute('data-lang')",
        ] {
            assert!(js.contains(needle), "runtime missing {needle:?}");
        }
        for retired in [
            ".lg-live-block",
            "lg-live-tab",
            "lg-live-langs",
            "data-lg-source",
            "data-tab",
        ] {
            assert!(
                !js.contains(retired),
                "{retired} resurfaced in the legacy runtime"
            );
        }
        // Still shipped on every page: the shared modules the copy control needs.
        assert!(js.contains(include_str!("comments/clipboard.js")), "{js}");
    }

    // ── build record round trip ─────────────────────────────────────────

    #[test]
    fn build_status_round_trips_through_json() {
        let status = BuildStatus {
            built_at: "2026-11-21T00:00:00+08:00".to_string(),
            duration_ms: 1234,
            ok: true,
            error: None,
            pages: 3,
            documents: 2,
            chunks: 7,
            langs: vec!["en".to_string()],
            missing_translations: vec![MissingTranslation {
                document_id: "index".to_string(),
                missing: vec!["zh-Hans".to_string()],
            }],
            broken_links: vec![BrokenLink {
                lang: "en".to_string(),
                page: "SUMMARY".to_string(),
                href: "guides/missing.md".to_string(),
                target: "guides/missing.html".to_string(),
            }],
            lane: "webui".to_string(),
        };
        let json = serde_json::to_string(&status).unwrap();
        let back: BuildStatus = serde_json::from_str(&json).unwrap();
        assert_eq!(back, status);
        // The failure shape keeps its error chain.
        let failed = BuildStatus {
            ok: false,
            error: Some("outer\n\nCaused by:\n  inner".to_string()),
            ..status
        };
        let back: BuildStatus =
            serde_json::from_str(&serde_json::to_string(&failed).unwrap()).unwrap();
        assert_eq!(back.error.as_deref(), Some("outer\n\nCaused by:\n  inner"));
    }

    /// The build-level wiring, not just the helpers: a tree with one broken
    /// internal link and one missing translation must report both in
    /// build_status.json, and a clean tree must report neither.
    #[test]
    fn build_records_broken_links_and_missing_translations() {
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("docs");
        std::fs::create_dir_all(src.join("en/guides")).unwrap();
        std::fs::create_dir_all(src.join("zh-Hans/guides")).unwrap();
        std::fs::write(
            src.join("en/guides/a.md"),
            "# A\n\nSee [the missing one](missing.md) and [the good one](b.md).\n",
        )
        .unwrap();
        std::fs::write(src.join("en/guides/b.md"), "# B\n\nFine.\n").unwrap();
        // zh-Hans has b only → a is untranslated; en/SUMMARY links to a
        // broken target.
        std::fs::write(src.join("zh-Hans/guides/b.md"), "# B\n\n好。\n").unwrap();
        std::fs::write(
            src.join("en/SUMMARY.md"),
            "- [A](guides/a.md)\n- [Nowhere](guides/nope.md)\n",
        )
        .unwrap();
        let out = dir.path().join("dist");
        build_on_the_legacy_chrome(&BuildOptions {
            src: src.clone(),
            out: out.clone(),
            site_url: None,
            default_lang: None,
        })
        .unwrap();

        let raw = std::fs::read_to_string(out.join("build_status.json")).unwrap();
        let status: BuildStatus = serde_json::from_str(&raw).unwrap();
        assert!(status.ok);
        // Broken: the body link guides/missing.md and the SUMMARY link
        // guides/nope.md. The good link must NOT appear.
        let targets: Vec<&str> = status
            .broken_links
            .iter()
            .map(|b| b.target.as_str())
            .collect();
        assert!(
            targets.contains(&"guides/missing.html"),
            "targets: {targets:?}"
        );
        assert!(
            targets.contains(&"guides/nope.html"),
            "targets: {targets:?}"
        );
        assert!(!targets.contains(&"guides/b.html"), "targets: {targets:?}");
        assert_eq!(status.broken_links.len(), 2, "targets: {targets:?}");
        // Missing translations: document `guides/a` lacks zh-Hans.
        assert!(status
            .missing_translations
            .iter()
            .any(|m| { m.document_id == "guides/a" && m.missing == vec!["zh-Hans".to_string()] }));
        // Counts are real.
        assert_eq!(status.documents, 2);
        assert!(status.chunks >= 2);
    }

    /// A failed build must still leave a record (the out dir is cleared at
    /// build start, so the wrapper has to write the failure itself).
    #[test]
    fn failed_build_persists_a_failure_record() {
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("docs");
        std::fs::create_dir_all(&src).unwrap(); // no language dirs at all
        let out = dir.path().join("dist");
        let opts = BuildOptions {
            src: src.clone(),
            out: out.clone(),
            site_url: None,
            default_lang: None,
        };
        let err = build_with_status(&opts).unwrap_err();
        assert!(err.to_string().contains("language"));
        let raw = std::fs::read_to_string(out.join("build_status.json"))
            .expect("failure record must exist");
        let status: BuildStatus = serde_json::from_str(&raw).unwrap();
        assert!(!status.ok);
        assert!(status.error.as_deref().unwrap().contains("language"));
        // A failed build makes no claim about which chrome its output is.
        assert_eq!(status.lane, "unknown");
    }
}

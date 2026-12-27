//! Static site builder: walks a docs tree (one directory per language),
//! renders every markdown page in every language, and hands the page
//! bodies to the hikari shell renderer ([`crate::webui_lane`]), which
//! writes one file per (language, page path) — the URL is per-language,
//! never a `?lang=` query — plus language-negotiation stubs on the flat
//! paths and the hydration bundle under `assets/docs/`.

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
    knowledge, markdown, render,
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
    /// Parsed frontmatter (empty when the document had none). The title above
    /// is already resolved from `frontmatter.title` if present, falling back to
    /// the first heading — so callers do not need to re-derive it.
    pub frontmatter: FrontMatter,
    /// Pre-rendered comment mount-point HTML for this page (empty when comments
    /// are inactive or opted out). Appended verbatim after the article body.
    pub comments_mount: String,
    /// Vendor-runtime needs for this language variant (KaTeX). All
    /// language variants ship in one manifest, so page assembly unions
    /// these flags before deciding whether the vendor assets are written.
    /// The math flag is serialized into the manifest for the shell.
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
}

/// Build the whole site: every page is rendered through the hikari shell
/// ([`crate::webui_lane`]). There is no fallback chrome — the webui bundle
/// (`pnpm --dir packages/webui build:docs:all`) is a build input, like the
/// docs tree itself; when it is missing the build fails naming it.
pub fn build(opts: &BuildOptions) -> Result<()> {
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
        // shell sidebar renders (a language without its own SUMMARY.md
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

    // 2a. Redirects (`[[redirects]]`): resolve and validate the table;
    //     the manifest carries the normalized pairs and the webui lane
    //     writes the language-negotiated stubs. A `from` that is a real
    //     page loses to the page.
    let redirects = write_redirects(&config.redirects, &multi, &base)?;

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

    // 2b. Vendored KaTeX runtime (JS/CSS + fonts) — one emission for the
    //     whole build, only when some page in some language uses a ```math
    //     fence (mermaid renders through hikari's own engine).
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

    // ── 4a. The hikari shell lane: manifest + Node SSR renderer. Emits
    //        per-language pages through the real hikari component tree,
    //        turns the flat page paths into language-negotiated redirect
    //        stubs, and ships the hydration bundle. A missing bundle or
    //        Node fails the build (the renderer is a build input).
    let logo_url = config
        .site
        .logo
        .as_deref()
        .map(ToOwned::to_owned)
        .or_else(|| auto_detect_asset(&opts.src, LOGO_CANDIDATES))
        .map(|path| root_asset_url(&path, &base));
    // Favicon resolution: explicit config → an auto-detected src-root
    // favicon file → the site LOGO. The brand image is the natural site
    // icon, and a site that already configures (or is detected to have) a
    // logo should never ship an empty browser tab just because it named no
    // `favicon` — the family docs sites all fall through this arm once
    // their `[site] logo` points at the hub's logo copy. WebP favicons
    // render in the Chromium/Firefox family; Safari ignores the link and
    // keeps its default — no harm, no fallback sheet needed.
    let favicon_url = config
        .site
        .favicon
        .as_deref()
        .map(ToOwned::to_owned)
        .or_else(|| auto_detect_asset(&opts.src, FAVICON_CANDIDATES))
        .map(|path| root_asset_url(&path, &base))
        .or_else(|| logo_url.clone());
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
    // highlight, tags) and never a whole-page sheet — see
    // theme::build_webui_css for why loading that sheet breaks the shell.
    let webui_css_dir = opts.out.join("assets").join("docs");
    fs::create_dir_all(&webui_css_dir).context("create assets/docs")?;
    fs::write(
        webui_css_dir.join("hikari-components.css"),
        crate::theme::build_webui_css(),
    )
    .context("write assets/docs/hikari-components.css")?;

    crate::webui_lane::emit_manifest(&opts.out, &manifest_inputs)?;
    crate::webui_lane::run(&opts.out)?;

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
            // `page_set` is flat (the emitter dropped the language directory),
            // so a href that crossed into another language's directory must be
            // looked up without that leading segment.
            // Exact match first; a href that crossed into another language's
            // directory resolves to `<lang>/…`, the very segment the emitter
            // dropped, so fall back to the language-stripped form. Exact-first
            // keeps a genuine top-level directory whose name equals a language
            // code (rare, but legal) reachable.
            if !page_set.contains(target.as_str())
                && !page_set.contains(strip_lang_prefix(&target, &langs))
            {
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
        pages: multi.values().map(|mp| mp.pages.len()).sum(),
        documents: kb.documents.len(),
        chunks: kb.chunks.len(),
        langs: langs.clone(),
        missing_translations,
        broken_links: broken_links.clone(),
    };
    write_build_status(&opts.out, &status)?;
    if !status.broken_links.is_empty() {
        warn!(
            "broken links: {} (see build_status.json)",
            status.broken_links.len()
        );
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
        multi.values().map(|mp| mp.pages.len()).sum::<usize>(),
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

/// Drop a leading language segment from a flat page path.
///
/// The emitter strips the language directory from every source path
/// (`docs/<lang>/guides/x.md` -> `guides/x.html`), so `page_set` is
/// language-free. A cross-language href such as `../zh-Hans/index.md`,
/// resolved lexically from a page at the root, yields `zh-Hans/index.html`
/// — the very segment the emitter dropped, and a lookup that can only miss.
/// Without this, every cross-language link in a multi-language site reads
/// as broken (tairitsu: 36 of its 36 remaining findings).
fn strip_lang_prefix<'a>(path: &'a str, langs: &[String]) -> &'a str {
    path.split_once('/')
        .filter(|(head, _)| langs.iter().any(|l| l == head))
        .map(|(_, tail)| tail)
        .unwrap_or(path)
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

/// Resolve `[[redirects]]` and return the pairs for the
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
    // reader then hopped twice (fine), but the webui lane negotiates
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
        // The stub for `from` is written by the renderer (language-negotiated
        // over the terminal page). The manifest's `to` carries the terminal
        // page's FRAGMENT — a deep link `v1.html#install` must land on the
        // anchor, not the page top (the pre-shell jump page did the same);
        // the negotiation path itself is anchor-free and the renderer
        // re-attaches the fragment to every language URL.
        let to = match (
            terminal_fragment(&target),
            to.contains("://") || to.starts_with("//"),
        ) {
            (Some(frag), false) => format!("{to}#{frag}"),
            _ => to,
        };
        manifest.push(crate::webui_lane::ManifestRedirect { from, to });
    }
    Ok(manifest)
}

/// The `#fragment` of a resolved redirect target, if any (the fragment
/// is the author's deep link; the path half is what negotiation folds).
fn terminal_fragment(target: &str) -> Option<&str> {
    target
        .split_once('#')
        .map(|(_, frag)| frag)
        .filter(|frag| !frag.is_empty())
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
/// one (for the manifest), and the target as written (an absolute URL
/// passes through untouched; its fragment is the reader's deep link).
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

/// A src-root asset reference → its served URL. A local file name becomes
/// root-absolute under the site base; an absolute http(s) URL (any case —
/// the same case-fold rule the site's own absolute-HREF lanes live under,
/// `HTTPS://X` in a hand-written toml is the same URL) and a
/// protocol-relative `//host/x` pass through untouched — the family keeps
/// ONE copy of every brand asset on the hub site (celestia-island.github.io
/// `res/logos/<slug>.webp`, served at `celestia.world/logos/…`) and repos
/// reference it cross-origin, so mangling a configured URL into
/// `{base}/<file name>` would 404 the icon on every page.
fn root_asset_url(path: &str, base: &str) -> String {
    let scheme_form = path.to_ascii_lowercase();
    if scheme_form.starts_with("http://")
        || scheme_form.starts_with("https://")
        || scheme_form.starts_with("//")
    {
        return path.to_string();
    }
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

#[cfg(test)]
pub(crate) mod tests {
    /// A FAKE hikari-shell renderer for unit tests: a Node script that
    /// reads the real manifest contract and writes one stub page per
    /// (page, language), the way the real `ssr-docs.js` does. Hermetic —
    /// no pnpm build, no dist-docs — so `cargo test --lib` stays runnable
    /// on a fresh checkout while every `build()` call still exercises the
    /// full Rust → manifest → renderer → pages path.
    /// MUT:fake-renderer-pages — a script that writes nothing, or omits a
    /// page or a language, turns the build() tests below red.
    /// Wire the FAKE renderer into the process env and run `build`, under
    /// the shared test lock. The crate-test builder for every module whose
    /// fixture needs a built site (mcp::tests included).
    /// MUT:fake-renderer-pages applies here too.
    pub(crate) fn build_with_fake_renderer(
        options: &BuildOptions,
    ) -> (tempfile::TempDir, Result<(), anyhow::Error>) {
        // No lock, no env cleanup: the CALLER (mcp::tests::fixture) keeps the
        // env pointing here for later rebuilds (`ops::trigger` runs the build
        // again after the fixture returns). The fixture's script is
        // manifest-driven and byte-identical across callers, so a concurrent
        // fixture overwriting the env is harmless — every dir works for
        // every manifest.
        ensure_process_renderer();
        let fixture = fake_renderer_dir();
        std::env::set_var("LAGRANGE_WEBUI_DIR", fixture.path());
        let result = build(options);
        (fixture, result)
    }

    /// The env-mutation lock for every test that touches
    /// `LAGRANGE_WEBUI_DIR` (or needs the env to name a LIVE renderer):
    /// the no-renderer posture tests set the var to a dead path BY DESIGN,
    /// and a concurrent trigger-style rebuild reading that window must not
    /// happen - so build-running tests (mcp::tests included) hold this too.
    pub(crate) fn test_env_lock() -> std::sync::MutexGuard<'static, ()> {
        TEST_LOCK
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// The PROCESS-LIFETIME fake renderer: initialized once, its env var
    /// set and never unset. `ops::trigger`-style rebuilds read the env at
    /// arbitrary later moments, so the var must always name a live dir —
    /// per-test set/restore cycles (or removals) are what made the suite
    /// order-dependent (the flake the R2 round caught).
    pub(crate) fn ensure_process_renderer() -> &'static std::path::Path {
        static DIR: std::sync::OnceLock<std::path::PathBuf> = std::sync::OnceLock::new();
        let path = DIR.get_or_init(|| {
            let dir = fake_renderer_dir();
            let path = dir.path().to_path_buf();
            std::mem::forget(dir); // process-lifetime: the env must stay valid
            std::env::set_var("LAGRANGE_WEBUI_DIR", &path);
            path
        });
        path.as_path()
    }

    /// A fresh fixture dir carrying the fake renderer at the layout
    /// `find_webui_dir` expects (`dist-docs/ssr/ssr-docs.js`). The caller
    /// holds the TempDir for as long as the env points at it.
    pub(crate) fn fake_renderer_dir() -> tempfile::TempDir {
        let fixture = tempfile::tempdir().unwrap();
        let ssr = fixture.path().join("dist-docs").join("ssr");
        std::fs::create_dir_all(&ssr).unwrap();
        std::fs::write(ssr.join("ssr-docs.js"), fake_renderer_script()).unwrap();
        fixture
    }

    pub(crate) fn fake_renderer_script() -> &'static str {
        r#"const fs = require("node:fs"), path = require("node:path");
const args = process.argv.slice(2);
const get = (n) => args[args.indexOf("--" + n) + 1];
const manifest = JSON.parse(fs.readFileSync(get("manifest"), "utf8"));
const out = get("out");
let written = 0;
for (const page of manifest.pages) {
  for (const [lang, v] of Object.entries(page.langs)) {
    const file = path.join(out, lang, page.path);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      `<!doctype html><html lang="${lang}"><title>${v.title}</title><body>${v.html}</body></html>`,
    );
    written += 1;
  }
}
fs.mkdirSync(path.join(out, "assets", "docs"), { recursive: true });
fs.writeFileSync(path.join(out, "assets", "docs", "docsMain-test.js"), "// fake hydration bundle");
console.error(`fake renderer: wrote ${written} pages`);
process.exit(0);
"#
    }

    /// The env (LAGRANGE_WEBUI_DIR) is process-global: two tests setting it
    /// at once would race. Every build() test below holds this lock.
    static TEST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    /// MUT:lane-mandatory-build — softening `webui_lane::run`'s
    /// missing-renderer bail into warn-and-continue lets a NO-PAGE site
    /// ship under `ok:true` (the exact defect hikari.docs shipped on
    /// 2026-12-04). This is the end-to-end posture pin: the build fails,
    /// and the failure record names the missing renderer and the remedy.
    #[test]
    fn a_build_without_a_renderer_fails_and_persists_the_record() {
        let _guard = test_env_lock();
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("src");
        let out = dir.path().join("dist");
        std::fs::create_dir_all(src.join("en")).unwrap();
        std::fs::write(src.join("en/index.md"), "# Home\n\nbody\n").unwrap();
        std::fs::write(
            src.join("lagrange.toml"),
            "[site]\ntitle = \"T\"\n[languages]\ndefault = \"en\"\norder = [\"en\"]\n",
        )
        .unwrap();
        // Run from an empty cwd so the package-relative `./packages/webui`
        // probe cannot find a real checkout, with the override pointing at
        // a directory that has no renderer.
        let process_cwd = std::env::current_dir().unwrap();
        let empty = tempfile::tempdir().unwrap();
        std::env::set_current_dir(&empty).unwrap();
        let nowhere = tempfile::tempdir().unwrap();
        // RESTORE, not remove — the process renderer must stay the fallback
        // for every later rebuild in this process.
        ensure_process_renderer();
        let prev = std::env::var("LAGRANGE_WEBUI_DIR").ok();
        std::env::set_var("LAGRANGE_WEBUI_DIR", nowhere.path().join("nowhere"));
        let result = build_with_status(&BuildOptions {
            src: src.clone(),
            out: out.clone(),
            site_url: None,
            default_lang: None,
        });
        match prev {
            Some(v) => std::env::set_var("LAGRANGE_WEBUI_DIR", v),
            None => std::env::remove_var("LAGRANGE_WEBUI_DIR"),
        }
        std::env::set_current_dir(process_cwd).unwrap();

        let err = result.expect_err("a build with no renderer must fail");
        let message = format!("{err:#}");
        assert!(
            message.contains("the hikari shell renderer is missing"),
            "the failure names the missing renderer: {message}"
        );
        // The failure record: ok:false with the same story, persisted where
        // the MCP surface reads it.
        let raw = std::fs::read_to_string(out.join("build_status.json")).expect("failure record");
        let status: BuildStatus = serde_json::from_str(&raw).unwrap();
        assert!(!status.ok, "{raw}");
        assert!(
            status
                .error
                .as_deref()
                .unwrap()
                .contains("renderer is missing"),
            "{raw}"
        );
    }

    /// Run `build` with the FAKE renderer wired in, and assert it succeeded.
    fn build_with_test_webui(
        options: &BuildOptions,
    ) -> (tempfile::TempDir, Result<(), anyhow::Error>) {
        let _guard = test_env_lock();
        ensure_process_renderer();
        let fixture = fake_renderer_dir();
        // RESTORE, not remove: the process renderer (or another caller's
        // live fixture) stays the fallback for later rebuilds — removing
        // the var here is what made the suite order-dependent.
        let prev = std::env::var("LAGRANGE_WEBUI_DIR").ok();
        std::env::set_var("LAGRANGE_WEBUI_DIR", fixture.path());
        let result = build(options);
        match prev {
            Some(v) => std::env::set_var("LAGRANGE_WEBUI_DIR", v),
            None => std::env::remove_var("LAGRANGE_WEBUI_DIR"),
        }
        // The fixture dir must outlive the result's consumer — it is bound
        // by the caller, not dropped here.
        (fixture, result)
    }

    use super::*;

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

        build_with_test_webui(&BuildOptions {
            src: src.clone(),
            out: out.clone(),
            site_url: None,
            default_lang: Some("en".to_string()),
        })
        .1
        .expect("build ok");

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

        build_with_test_webui(&BuildOptions {
            src: src.clone(),
            out: out.clone(),
            site_url: None,
            default_lang: Some("en".to_string()),
        })
        .1
        .expect("build ok");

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
    /// Build from a cwd where no webui bundle can be found — `./packages/webui`
    /// cannot resolve from an empty temp dir and no override is set, so the
    /// lane is skipped even when this checkout has a built bundle on disk.
    /// Assertions about the LEGACY chrome (its flat pages, its jump pages)
    /// are only valid through this: with a bundle present the lane rewrites
    /// those pages, and such a test goes red on every machine that has
    /// built one.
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

        build_with_test_webui(&BuildOptions {
            src,
            out: out.clone(),
            site_url: None,
            default_lang: Some("en".to_string()),
        })
        .1
        .expect("build ok");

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
            "the bridge must map onto hikari's own token, not a second palette"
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
            "no whole-page content column rules"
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
    fn strip_lang_prefix_drops_only_a_leading_language() {
        let langs: Vec<String> = ["en", "zh-Hans", "ja"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        // a cross-language href after lexical resolution
        assert_eq!(
            strip_lang_prefix("zh-Hans/index.html", &langs),
            "index.html"
        );
        assert_eq!(
            strip_lang_prefix("en/guides/x.html", &langs),
            "guides/x.html"
        );
        // a page that merely STARTS with a language code is not stripped
        assert_eq!(
            strip_lang_prefix("english/index.html", &langs),
            "english/index.html"
        );
        // no language prefix: untouched, at any depth
        assert_eq!(strip_lang_prefix("guides/x.html", &langs), "guides/x.html");
        assert_eq!(strip_lang_prefix("index.html", &langs), "index.html");
        // the language must be the FIRST segment
        assert_eq!(
            strip_lang_prefix("guides/en/x.html", &langs),
            "guides/en/x.html"
        );
    }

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
        build_with_test_webui(&options).1.expect("build ok");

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

    /// A group heading's `{icon=…}` reaches the manifest; a translation
    /// without a page falls back to the default language's page and is not
    /// a broken link; a translation without an `icon` inherits the default
    /// language's.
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
        build_with_test_webui(&options).1.expect("build ok");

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
    }

    /// Without the key the sidebar policy is `all`; `auto` is passed through.
    #[test]
    fn the_sidebar_expand_policy_reaches_the_manifest() {
        let (_dir, options) =
            fixture("[site]\ntitle = \"T\"\n[languages]\ndefault = \"en\"\norder = [\"en\"]\n");
        write(&options.src.join("en/index.md"), "# Home\nbody\n");
        build_with_test_webui(&options).1.expect("build ok");
        assert_eq!(manifest(&options.out)["site"]["sidebarExpand"], "all");

        let (dir, options) = fixture("[site]\ntitle = \"T\"\n[languages]\ndefault = \"en\"\norder = [\"en\"]\n[layout]\nsidebar_expand = \"auto\"\n");
        write(&options.src.join("en/index.md"), "# Home\nbody\n");
        build_with_test_webui(&options).1.expect("build ok");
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
            let err = build_with_test_webui(&options)
                .1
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
        build_with_test_webui(&options)
            .1
            .expect("a walkable chain builds");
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
                {"from": "v1.html", "to": "guides/home.html#install"},
                {"from": "v2.html", "to": "guides/home.html#install"},
                {"from": "off.html", "to": "https://elsewhere.example/x"},
            ]),
            "{}",
            manifest["redirects"]
        );
        // MUT:redirect-chain-fragment — resolving through the stripped
        // normalized values loses the terminal step's anchor: the deep link
        // lands on the page top instead of `#install` (R6, S2).
        let v1_to = manifest["redirects"]
            .as_array()
            .unwrap()
            .iter()
            .find(|e| e["from"] == "v1.html")
            .expect("v1 in the redirects table")["to"]
            .as_str()
            .unwrap();
        assert_eq!(
            v1_to, "guides/home.html#install",
            "one hop to the terminal, anchor intact"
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
        build_with_test_webui(&options).1.expect("build ok");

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
    fn a_redirect_that_shadows_a_real_page_is_dropped() {
        let (_dir, options) = fixture("[site]\ntitle = \"T\"\n[languages]\ndefault = \"en\"\norder = [\"en\"]\n[[redirects]]\nfrom = \"guides/b.html\"\nto = \"other.html\"\n[[redirects]]\nfrom = \"gone.html\"\nto = \"guides/b.html\"\n");
        write(
            &options.src.join("en/guides/b.md"),
            "---\ntitle: The real page\n---\nreal body\n",
        );
        build_with_test_webui(&options).1.expect("build ok");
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

    /// MUT:drop-lang-strip-wiring — the helper's unit test cannot see the
    /// checker: a mutation that keeps the helper but discards its result at the
    /// `page_set` lookup leaves every other test green. This build-level test
    /// pins the wiring through a cross-language href.
    #[test]
    fn cross_language_links_resolve_against_the_flat_output() {
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("docs");
        std::fs::create_dir_all(src.join("en/guides")).unwrap();
        std::fs::create_dir_all(src.join("zh-Hans/guides")).unwrap();
        std::fs::write(src.join("en/guides/b.md"), "# B\n\nFine.\n").unwrap();
        // A genuine content directory whose name equals a language code: the
        // flat page is `en/foo.html`, and EXACT-first must keep it reachable
        // (an unconditional strip would report it broken).
        std::fs::create_dir_all(src.join("en/en")).unwrap();
        std::fs::write(
            src.join("en/en/foo.md"),
            "# Foo\n\n[EN b](../guides/b.md)\n",
        )
        .unwrap();
        // A cross-language href that exists in the other language, and one that
        // exists nowhere: only the second may be reported.
        std::fs::write(
            src.join("zh-Hans/guides/b.md"),
            "# B\n\n好。见 [EN b](../../en/guides/b.md) 与 [EN gone](../../en/guides/nowhere.md)。\n",
        )
        .unwrap();
        std::fs::write(
            src.join("en/SUMMARY.md"),
            "- [B](guides/b.md)\n- [Foo](en/foo.md)\n",
        )
        .unwrap();
        std::fs::write(src.join("zh-Hans/SUMMARY.md"), "- [B](guides/b.md)\n").unwrap();
        let out = dir.path().join("dist");
        build_with_test_webui(&BuildOptions {
            src: src.clone(),
            out: out.clone(),
            site_url: None,
            default_lang: None,
        })
        .1
        .expect("build ok");
        // Premise: the flat page the cross-language href points at IS emitted
        // (the test renderer writes no html, so read the manifest, the thing the
        // real renderer turns into pages).
        let manifest = std::fs::read_to_string(out.join("docs-manifest.json")).unwrap();
        let manifest: serde_json::Value = serde_json::from_str(&manifest).unwrap();
        let paths: Vec<&str> = manifest["pages"]
            .as_array()
            .unwrap()
            .iter()
            .map(|p| p["path"].as_str().unwrap())
            .collect();
        assert!(
            paths.contains(&"guides/b.html") && paths.contains(&"en/foo.html"),
            "premise: the flat page is emitted; got {paths:?}"
        );
        let raw = std::fs::read_to_string(out.join("build_status.json")).unwrap();
        let status: BuildStatus = serde_json::from_str(&raw).unwrap();
        let targets: Vec<&str> = status
            .broken_links
            .iter()
            .map(|l| l.target.as_str())
            .collect();
        assert_eq!(
            targets,
            vec!["en/guides/nowhere.html"],
            "the existing cross-language page is fine; only the missing one is broken"
        );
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
        build_with_test_webui(&BuildOptions {
            src: src.clone(),
            out: out.clone(),
            site_url: None,
            default_lang: None,
        })
        .1
        .expect("build ok");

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
    }

    // ── site icon resolution (favicon chain + remote asset URLs) ────────

    #[test]
    fn root_asset_url_passes_absolute_urls_through_verbatim() {
        // The family keeps one copy of every brand asset on the hub site;
        // a configured URL must never be stripped to its file name and
        // re-joined under the site base (that 404s on every page).
        assert_eq!(
            root_asset_url("https://celestia.world/logos/kirino.webp", ""),
            "https://celestia.world/logos/kirino.webp"
        );
        assert_eq!(
            root_asset_url("https://celestia.world/logos/kirino.webp", "/devtools"),
            "https://celestia.world/logos/kirino.webp",
            "the base must not be joined onto an absolute URL either"
        );
        assert_eq!(
            root_asset_url("http://cdn.example.org/x/y.png", ""),
            "http://cdn.example.org/x/y.png"
        );
        // Hand-written tomls do not agree on protocol case, and the
        // site's own absolute-HREF lanes case-fold before the scheme
        // check (site.rs, the R8 note) — this helper is not the one
        // exception.
        assert_eq!(
            root_asset_url("HTTPS://celestia.world/logos/kirino.webp", ""),
            "HTTPS://celestia.world/logos/kirino.webp",
            "an upper-case scheme is the same URL and passes through"
        );
        // Protocol-relative form: the engine already declares it external
        // for redirects; an icon or logo configured this way is off-site
        // just the same.
        assert_eq!(
            root_asset_url("//celestia.world/logos/kirino.webp", "/devtools"),
            "//celestia.world/logos/kirino.webp"
        );
    }

    #[test]
    fn root_asset_url_still_folds_local_paths_under_the_base() {
        assert_eq!(root_asset_url("logo.webp", ""), "/logo.webp");
        assert_eq!(
            root_asset_url("logo.webp", "/devtools"),
            "/devtools/logo.webp"
        );
        assert_eq!(
            root_asset_url("./nested/dir/logo.webp", "/site"),
            "/site/logo.webp",
            "directory prefixes are stripped; only the file name is served"
        );
    }

    /// One-page build fixture carrying the given `[site]` TOML lines, so
    /// each icon-resolution test reads `site.favicon` straight out of the
    /// emitted manifest.
    fn build_manifest_site_icon(site_lines: &str) -> serde_json::Value {
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("src");
        let out = dir.path().join("out");
        std::fs::create_dir_all(src.join("en")).unwrap();
        std::fs::write(
            src.join("lagrange.toml"),
            format!("[site]\ntitle = \"S\"\n{site_lines}\n[languages]\ndefault = \"en\"\norder = [\"en\"]\n"),
        )
        .unwrap();
        std::fs::write(
            src.join("en").join("SUMMARY.md"),
            "# Summary\n\n[Home](./README.md)\n",
        )
        .unwrap();
        std::fs::write(src.join("en").join("README.md"), "# Home\n\nbody\n").unwrap();
        let (_fixture, result) = build_with_test_webui(&BuildOptions {
            src,
            out: out.clone(),
            site_url: None,
            default_lang: Some("en".to_string()),
        });
        result.expect("build ok");
        let raw = std::fs::read_to_string(out.join("docs-manifest.json")).expect("manifest");
        let json: serde_json::Value = serde_json::from_str(&raw).unwrap();
        json["site"].clone()
    }

    #[test]
    fn favicon_falls_back_to_the_configured_logo_url() {
        let site = build_manifest_site_icon("logo = \"https://celestia.world/logos/kirino.webp\"");
        assert_eq!(
            site["favicon"].as_str().unwrap(),
            "https://celestia.world/logos/kirino.webp",
            "a site that names only a logo must not ship an empty tab: {site}"
        );
        assert_eq!(
            site["logo"].as_str().unwrap(),
            "https://celestia.world/logos/kirino.webp"
        );
    }

    #[test]
    fn favicon_falls_back_to_an_auto_detected_local_logo() {
        // (Write into a fresh dir: the helper consumes its own tempdir, so
        // this test inlines the fixture to plant a logo FILE for detection.)
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("src");
        let out = dir.path().join("out");
        std::fs::create_dir_all(src.join("en")).unwrap();
        std::fs::write(
            src.join("lagrange.toml"),
            "[site]\ntitle = \"S\"\n[languages]\ndefault = \"en\"\norder = [\"en\"]\n",
        )
        .unwrap();
        std::fs::write(
            src.join("en").join("SUMMARY.md"),
            "# Summary\n\n[Home](./README.md)\n",
        )
        .unwrap();
        std::fs::write(src.join("en").join("README.md"), "# Home\n\nbody\n").unwrap();
        std::fs::write(src.join("logo.webp"), b"fake").unwrap();
        let (_fixture, result) = build_with_test_webui(&BuildOptions {
            src,
            out: out.clone(),
            site_url: None,
            default_lang: Some("en".to_string()),
        });
        result.expect("build ok");
        let raw = std::fs::read_to_string(out.join("docs-manifest.json")).expect("manifest");
        let json: serde_json::Value = serde_json::from_str(&raw).unwrap();
        let site = json["site"].clone();
        assert_eq!(site["logo"].as_str().unwrap(), "/logo.webp", "{site}");
        assert_eq!(
            site["favicon"].as_str().unwrap(),
            "/logo.webp",
            "the detected logo doubles as the icon: {site}"
        );
    }

    #[test]
    fn explicit_favicon_outranks_the_logo_fallback() {
        let site = build_manifest_site_icon(
            "logo = \"https://celestia.world/logos/kirino.webp\"\nfavicon = \"/favicon.svg\"",
        );
        assert_eq!(
            site["favicon"].as_str().unwrap(),
            "/favicon.svg",
            "an explicit favicon must never be overridden by the logo: {site}"
        );
    }

    #[test]
    fn site_without_any_icon_asset_keeps_a_null_favicon() {
        let site = build_manifest_site_icon("");
        assert!(
            site["favicon"].is_null(),
            "no config, no detected file, no logo → no link at all: {site}"
        );
        assert!(site["logo"].is_null(), "{site}");
    }

    // MUT:favicon-detection-order — reordering the chain to
    // `config → logo → auto-detect` leaves every other icon test green
    // (this fixture is the only one that plants BOTH candidates), so
    // this test is the sole pin on "a detected favicon outranks the
    // logo fallback".
    #[test]
    fn auto_detected_favicon_outranks_the_detected_logo() {
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("src");
        let out = dir.path().join("out");
        std::fs::create_dir_all(src.join("en")).unwrap();
        std::fs::write(
            src.join("lagrange.toml"),
            "[site]\ntitle = \"S\"\n[languages]\ndefault = \"en\"\norder = [\"en\"]\n",
        )
        .unwrap();
        std::fs::write(
            src.join("en").join("SUMMARY.md"),
            "# Summary\n\n[Home](./README.md)\n",
        )
        .unwrap();
        std::fs::write(src.join("en").join("README.md"), "# Home\n\nbody\n").unwrap();
        std::fs::write(src.join("favicon.png"), b"fake").unwrap();
        std::fs::write(src.join("logo.webp"), b"fake").unwrap();
        let (_fixture, result) = build_with_test_webui(&BuildOptions {
            src,
            out: out.clone(),
            site_url: None,
            default_lang: Some("en".to_string()),
        });
        result.expect("build ok");
        let raw = std::fs::read_to_string(out.join("docs-manifest.json")).expect("manifest");
        let json: serde_json::Value = serde_json::from_str(&raw).unwrap();
        let site = &json["site"];
        assert_eq!(site["favicon"].as_str().unwrap(), "/favicon.png", "{site}");
        assert_eq!(site["logo"].as_str().unwrap(), "/logo.webp", "{site}");
    }
}

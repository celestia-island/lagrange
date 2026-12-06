//! The hikari webui lane — the docs site's ONLY rendering surface.
//!
//! `site::build` walks the docs tree, renders every page's body HTML, and
//! hands the result to this module over a contract:
//!
//! 1. [`emit_manifest`] writes `docs-manifest.json` — site meta, the
//!    per-language SUMMARY navs, and every page variant's pre-rendered
//!    body HTML;
//! 2. [`run`] spawns the webui's Node SSR renderer over that manifest,
//!    which writes the per-language pages (`<lang>/<path>.html`), turns
//!    the flat page paths into language-negotiated redirect stubs, and
//!    copies the hydration bundle into `<out>/assets/docs/`.
//!
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use anyhow::{Context, Result};
use serde::Serialize;
use tracing::{info, warn};

/// Native display names for the language codes the workspace's doc
/// sites ship. Unknown codes fall back to the code itself (the picker
/// still works; the label is just less pretty).
pub fn native_language_label(code: &str) -> String {
    match code {
        "en" => "English",
        "zh-Hans" => "简体中文",
        "zh-Hant" => "繁體中文",
        "ja" => "日本語",
        "ko" => "한국어",
        "fr" => "Français",
        "es" => "Español",
        "ru" => "Русский",
        "ar" => "العربية",
        "de" => "Deutsch",
        "pt" => "Português",
        _ => return code.to_string(),
    }
    .to_string()
}

/// One sidebar nav node in the manifest (the SUMMARY tree of one
/// language, hrefs language-relative — the shell prefixes the language).
#[derive(Serialize)]
pub struct ManifestNavNode {
    pub title: String,
    pub href: String,
    /// Sidebar glyph: a lucide icon name (`book-open`) or any URL. `None`
    /// renders the shell's fallback (hollow dot for pages, caret with the
    /// group dot for sections).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    /// `true` ONLY when the page this item points at has no translation in
    /// this language and `href` leads to the default language's page
    /// instead — a root-absolute URL the shell loads as a whole page. Omitted
    /// on every ordinary item.
    #[serde(skip_serializing_if = "is_false")]
    pub fallback: bool,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub children: Vec<ManifestNavNode>,
}

fn is_false(value: &bool) -> bool {
    !*value
}

/// One language variant of a page.
#[derive(Serialize)]
pub struct ManifestPageLang {
    pub title: String,
    /// Pre-rendered body HTML (frontmatter stripped, features intact —
    /// live demos, KaTeX spans, theme-conditional images).
    pub html: String,
    /// Whether this variant needs the KaTeX vendor runtime (mermaid is
    /// hikari-side in this lane).
    pub math: bool,
    /// `tsxKey` of every TSX demo the body mounts, deduplicated in order of
    /// appearance. Always an array (empty when the page has none), so the
    /// shell never has to tell "absent" from "none".
    pub demos: Vec<String>,
}

/// One live demo of the site-wide table, keyed by the Rust body's key.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ManifestDemo {
    /// The TSX twin's body, when the card has one.
    pub tsx: Option<String>,
    /// The Rust body, verbatim.
    pub rust: String,
    /// The snapshot the example was compiled and executed to, or `null` when
    /// it did not build (and the build was not strict about it).
    pub rust_html: Option<String>,
}

/// A page path that moved: `from` is served by a language-negotiated redirect
/// to `to`. Both are language-relative page paths, as written in
/// `[[redirects]]` and normalized by the build.
#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
pub struct ManifestRedirect {
    pub from: String,
    pub to: String,
}

#[derive(Serialize)]
pub struct ManifestPage {
    /// Language-relative page path (`guides/architecture.html`).
    pub path: String,
    pub langs: BTreeMap<String, ManifestPageLang>,
}

/// The manifest is the Rust→TS contract `scripts/ssr-docs.ts` parses:
/// field names are camelCase (`defaultLang`, `buildStamp`) — the TS side
/// declares the same shape, and the serialization test pins the casing
/// (a snake_case regression silently breaks the language stubs and the
/// footer stamp; review round 2 of PR #119).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ManifestSite {
    pub title: String,
    pub description: String,
    /// Root-relative logo URL or null (`[site] logo`).
    pub logo: Option<String>,
    /// Site-url path prefix ("" at a domain root).
    pub base: String,
    pub default_lang: String,
    pub langs: Vec<ManifestLang>,
    pub build_stamp: String,
    /// Root-relative favicon URL or null.
    pub favicon: Option<String>,
    /// How the sidebar opens by default: `"all"` (every group expanded — the
    /// long-standing behavior) or `"auto"` (only the chain of groups holding
    /// the current page). Always serialized, so the shell reads one shape.
    pub sidebar_expand: String,
}

#[derive(Serialize)]
pub struct ManifestLang {
    pub code: String,
    pub label: String,
}

/// Inputs gathered by the site builder for one build.
pub struct ManifestInputs {
    pub site: ManifestSite,
    pub pages: Vec<ManifestPage>,
    /// Site-wide live demos, keyed by the Rust body's key. A demo with no
    /// Rust body is not in it — its TSX body is identified by the page's
    /// `demos` list alone.
    pub demos: BTreeMap<String, ManifestDemo>,
    pub navs: BTreeMap<String, Vec<ManifestNavNode>>,
    pub redirects: Vec<ManifestRedirect>,
}

#[derive(Serialize)]
struct ManifestJson<'a> {
    site: &'a ManifestSite,
    pages: &'a [ManifestPage],
    demos: &'a BTreeMap<String, ManifestDemo>,
    navs: &'a BTreeMap<String, Vec<ManifestNavNode>>,
    redirects: &'a [ManifestRedirect],
}

/// Write `docs-manifest.json` into the output root.
pub fn emit_manifest(out: &Path, inputs: &ManifestInputs) -> Result<()> {
    let json = serde_json::to_string(&ManifestJson {
        site: &inputs.site,
        pages: &inputs.pages,
        demos: &inputs.demos,
        navs: &inputs.navs,
        redirects: &inputs.redirects,
    })?;
    fs::write(out.join("docs-manifest.json"), json)
        .with_context(|| format!("write {}", out.join("docs-manifest.json").display()))?;
    info!("  webui lane: manifest with {} pages", inputs.pages.len());
    Ok(())
}

/// Locate the webui's built docs renderer: `LAGRANGE_WEBUI_DIR` overrides,
/// then `./packages/webui` (the repo-root cwd of the closed-loop build).
fn find_webui_dir() -> Option<PathBuf> {
    if let Ok(dir) = std::env::var("LAGRANGE_WEBUI_DIR") {
        let p = PathBuf::from(&dir);
        if p.join("dist-docs/ssr/ssr-docs.js").is_file() {
            return Some(p);
        }
        warn!("LAGRANGE_WEBUI_DIR={dir} has no dist-docs/ssr/ssr-docs.js — ignoring");
    }
    let p = PathBuf::from("packages/webui");
    if p.join("dist-docs/ssr/ssr-docs.js").is_file() {
        return Some(p);
    }
    None
}

/// Run the Node SSR renderer over the emitted manifest. The renderer IS
/// the site: a missing bundle, a missing Node, or a non-zero exit is a
/// build failure naming what was about to happen (no pages, or partial
/// pages — never a site) and the remedy. `docs-manifest.json` stays in the
/// output for diagnosis either way.
pub fn run(out: &Path) -> Result<()> {
    let Some(webui_dir) = find_webui_dir() else {
        anyhow::bail!(
            "the hikari shell renderer is missing: no packages/webui/dist-docs \
             build was found (and LAGRANGE_WEBUI_DIR, if set, does not point at \
             one). The renderer is a build input, like the docs tree: build it \
             with `pnpm --dir packages/webui build:docs:all`, then build again. \
             Nothing was published — a site without its renderer is not a site."
        );
    };
    let node = std::env::var("LAGRANGE_NODE_BIN").unwrap_or_else(|_| "node".to_string());
    let script = webui_dir.join("dist-docs/ssr/ssr-docs.js");
    let client = webui_dir.join("dist-docs/client");
    let manifest = out.join("docs-manifest.json");
    let status = Command::new(&node)
        .arg(&script)
        .arg("--manifest")
        .arg(&manifest)
        .arg("--out")
        .arg(out)
        .arg("--client-dir")
        .arg(&client)
        .status()
        .with_context(|| format!("spawn {node} {}", script.display()))?;
    if !status.success() {
        anyhow::bail!(
            "the hikari shell renderer exited with {status}: the per-language \
             pages may be incomplete, which is not a site. Its own error is \
             above; fix the renderer or the example it names, then build again."
        );
    }
    info!("webui lane: hikari shell pages rendered");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    /// MUT:lane-mandatory — softening `run`'s missing-renderer bail into a
    /// warn-and-continue turns this red (and nothing else in the tree: the
    /// build() tests all run WITH the fake renderer wired, so they cannot
    /// see this branch).
    #[test]
    fn a_missing_renderer_is_a_named_build_failure() {
        // Run from an empty cwd: the package-relative `./packages/webui`
        // probe must not accidentally find a real checkout. The env+cwd
        // dance is serialized with the site tests (same lock).
        let _env_guard = crate::site::tests::test_env_lock();
        let cwd = std::env::current_dir().unwrap();
        let empty = tempfile::tempdir().unwrap();
        std::env::set_current_dir(&empty).unwrap();
        let dir = tempfile::tempdir().unwrap();
        let prev = std::env::var("LAGRANGE_WEBUI_DIR").ok();
        std::env::set_var("LAGRANGE_WEBUI_DIR", dir.path().join("nowhere"));
        let result = run(&dir.path().join("out"));
        match prev {
            Some(v) => std::env::set_var("LAGRANGE_WEBUI_DIR", v),
            None => std::env::remove_var("LAGRANGE_WEBUI_DIR"),
        }
        std::env::set_current_dir(cwd).unwrap();
        let err = result.expect_err("a missing renderer must fail the build");
        let message = format!("{err:#}");
        assert!(
            message.contains("the hikari shell renderer is missing")
                && message.contains("build:docs:all"),
            "the operator is told what is missing and the remedy: {message}"
        );
        // The manifest diagnostic stays in the output for post-mortem even
        // though nothing was published.
        let probe = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let _ = probe; // manifest written by emit_manifest, not run(); nothing to assert here
    }

    /// The site meta every test builds on.
    fn site() -> ManifestSite {
        ManifestSite {
            title: "Lagrange".into(),
            description: "d".into(),
            logo: Some("/logo.webp".into()),
            base: "".into(),
            default_lang: "en".into(),
            langs: vec![ManifestLang {
                code: "en".into(),
                label: "English".into(),
            }],
            build_stamp: "0.2.12".into(),
            favicon: None,
            sidebar_expand: "all".into(),
        }
    }

    #[test]
    fn native_labels_cover_the_workspace_doc_languages() {
        assert_eq!(native_language_label("zh-Hans"), "简体中文");
        assert_eq!(native_language_label("en"), "English");
        // Unknown codes degrade to the code, not to a panic or English.
        assert_eq!(native_language_label("xx-Pseudo"), "xx-Pseudo");
    }

    fn serialize(inputs: &ManifestInputs) -> String {
        serde_json::to_string(&ManifestJson {
            site: &inputs.site,
            pages: &inputs.pages,
            demos: &inputs.demos,
            navs: &inputs.navs,
            redirects: &inputs.redirects,
        })
        .unwrap()
    }

    #[test]
    fn manifest_serializes_the_page_contract_the_renderer_parses() {
        let inputs = ManifestInputs {
            site: site(),
            pages: vec![ManifestPage {
                path: "guides/architecture.html".into(),
                langs: BTreeMap::from([(
                    "en".to_string(),
                    ManifestPageLang {
                        title: "Architecture".into(),
                        html: "<p>x</p>".into(),
                        math: false,
                        demos: Vec::new(),
                    },
                )]),
            }],
            demos: BTreeMap::new(),
            navs: BTreeMap::from([(
                "en".to_string(),
                vec![ManifestNavNode {
                    title: "Guides".into(),
                    href: String::new(),
                    icon: None,
                    fallback: false,
                    children: vec![ManifestNavNode {
                        title: "Architecture".into(),
                        href: "guides/architecture.html".into(),
                        icon: None,
                        fallback: false,
                        children: Vec::new(),
                    }],
                }],
            )]),
            redirects: Vec::new(),
        };
        let json = serialize(&inputs);
        for needle in [
            "\"logo\":\"/logo.webp\"",
            "\"path\":\"guides/architecture.html\"",
            "\"html\":\"<p>x</p>\"",
            "\"href\":\"guides/architecture.html\"",
            "\"label\":\"English\"",
            // camelCase contract pins (PR #119 round 2): a snake_case
            // regression makes the TS side read undefined for BOTH
            // fields — wrong redirect language + empty footer stamp.
            "\"defaultLang\":\"en\"",
            "\"buildStamp\":\"0.2.12\"",
        ] {
            assert!(json.contains(needle), "manifest missing {needle}: {json}");
        }
        assert!(!json.contains("default_lang"), "snake_case leaked: {json}");
        assert!(!json.contains("build_stamp"), "snake_case leaked: {json}");

        // The site icon rides the same camelCase contract; None
        // serializes as null — the TS seam test (manifestSeam.test.ts)
        // pins the URL form from its side, so a rename or a
        // null-vs-absent drift cannot blank every page's tab icon while
        // both gates stay green.
        assert!(
            json.contains("\"favicon\":null"),
            "missing null favicon: {json}"
        );
        let mut icon_site = site();
        icon_site.favicon = Some("https://celestia.world/logos/lagrange.webp".into());
        let icon_json = serialize(&ManifestInputs {
            site: icon_site,
            ..inputs
        });
        assert!(
            icon_json.contains("\"favicon\":\"https://celestia.world/logos/lagrange.webp\""),
            "manifest missing the favicon URL: {icon_json}"
        );
        // Empty section hrefs must serialize (the shell keys groups off
        // them), and math flags must be present explicitly.
        assert!(json.contains("\"math\":false"), "{json}");
        // An ordinary nav item carries NO fallback key at all, and a page
        // without demos still says so with an empty list.
        assert!(!json.contains("fallback"), "{json}");
        assert!(json.contains("\"demos\":[]"), "{json}");
        // The new top-level tables exist even when empty.
        assert!(json.contains("\"demos\":{}"), "{json}");
        assert!(json.contains("\"redirects\":[]"), "{json}");
    }

    /// An input set with nothing in it but the site meta.
    fn empty_inputs() -> ManifestInputs {
        ManifestInputs {
            site: site(),
            pages: Vec::new(),
            demos: BTreeMap::new(),
            navs: BTreeMap::new(),
            redirects: Vec::new(),
        }
    }

    /// The live-demo contract (SPEC §2.3): the page lists its TSX keys, the
    /// site-wide table is keyed by the Rust key and camelCases its snapshot.
    #[test]
    fn manifest_carries_the_live_demo_contract() {
        let mut inputs = empty_inputs();
        inputs.pages = vec![ManifestPage {
            path: "components/button.html".into(),
            langs: BTreeMap::from([(
                "en".to_string(),
                ManifestPageLang {
                    title: "Button".into(),
                    html: "<p>x</p>".into(),
                    math: false,
                    demos: vec!["bd2c999f818e038e".into()],
                },
            )]),
        }];
        inputs.demos = BTreeMap::from([
            (
                "40c87bf3a1fd738a".to_string(),
                ManifestDemo {
                    tsx: Some("export default () => <p>hi</p>;".into()),
                    rust: "rsx! { Button { \"x\" } }".into(),
                    rust_html: Some("<button>x</button>".into()),
                },
            ),
            (
                "7f096bcfabbb70bb".to_string(),
                ManifestDemo {
                    tsx: None,
                    rust: "rsx! { Card {} }".into(),
                    // A demo that did not compile is in the table with a
                    // null snapshot — absent would read as "no such demo".
                    rust_html: None,
                },
            ),
        ]);
        let json = serialize(&inputs);
        assert!(
            json.contains("\"demos\":[\"bd2c999f818e038e\"]"),
            "page demos: {json}"
        );
        for needle in [
            "\"demos\":{",
            "\"40c87bf3a1fd738a\":{\"tsx\":\"export default () => <p>hi</p>;\",\"rust\":\"rsx! { Button { \\\"x\\\" } }\",\"rustHtml\":\"<button>x</button>\"}",
            "\"7f096bcfabbb70bb\":{\"tsx\":null,\"rust\":\"rsx! { Card {} }\",\"rustHtml\":null}",
        ] {
            assert!(json.contains(needle), "demo table missing {needle}: {json}");
        }
        assert!(!json.contains("rust_html"), "snake_case leaked: {json}");
        // The top-level keys in the order the SPEC lists them.
        let positions: Vec<usize> = [
            "\"site\":",
            "\"pages\":",
            "\"demos\":{",
            "\"navs\":",
            "\"redirects\":",
        ]
        .iter()
        .map(|key| json.find(key).unwrap())
        .collect();
        assert!(positions.windows(2).all(|pair| pair[0] < pair[1]), "{json}");
    }

    /// SPEC §2.4: a nav item whose page is missing in this language points at
    /// the default language with a root-absolute URL and says so.
    #[test]
    fn a_nav_item_that_falls_back_to_the_default_language_says_so() {
        let mut inputs = empty_inputs();
        inputs.navs.insert(
            "ja".to_string(),
            vec![ManifestNavNode {
                title: "Architecture".into(),
                href: "/en/guides/architecture.html".into(),
                icon: Some("book-open".into()),
                fallback: true,
                children: Vec::new(),
            }],
        );
        let json = serialize(&inputs);
        assert!(
            json.contains(
                "{\"title\":\"Architecture\",\"href\":\"/en/guides/architecture.html\",\"icon\":\"book-open\",\"fallback\":true}"
            ),
            "{json}"
        );
    }

    /// The sidebar expand policy is a camelCase site field and is serialized
    /// in BOTH states — the default is `"all"`, never "absent".
    #[test]
    fn the_sidebar_expand_policy_is_always_serialized() {
        let mut inputs = empty_inputs();
        for policy in ["all", "auto"] {
            inputs.site.sidebar_expand = policy.to_string();
            let json = serialize(&inputs);
            assert!(
                json.contains(&format!("\"sidebarExpand\":\"{policy}\"")),
                "{json}"
            );
        }
        assert!(
            !serialize(&inputs).contains("sidebar_expand"),
            "snake_case leaked"
        );
    }

    #[test]
    fn redirects_serialize_as_from_to_pairs() {
        let mut inputs = empty_inputs();
        inputs.redirects = vec![ManifestRedirect {
            from: "components/layer1/button.html".into(),
            to: "components/button.html".into(),
        }];
        let json = serialize(&inputs);
        assert!(
            json.contains(
                "\"redirects\":[{\"from\":\"components/layer1/button.html\",\"to\":\"components/button.html\"}]"
            ),
            "{json}"
        );
    }
}

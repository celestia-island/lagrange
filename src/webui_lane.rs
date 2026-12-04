//! The hikari webui lane — the docs site's second rendering surface.
//!
//! The legacy lane (`site::write_multi_page`) emits hand-built HTML with
//! hikari-copied class names. This lane renders the SAME pages through
//! the real hikari component tree (`packages/webui`'s DocsShell):
//!
//! 1. `build` walks the docs tree as always and writes the legacy lane
//!    (the no-toolchain fallback);
//! 2. [`emit_manifest`] writes `docs-manifest.json` — site meta, the
//!    per-language SUMMARY navs, and every page variant's pre-rendered
//!    body HTML;
//! 3. [`run`] spawns the webui's Node SSR renderer over that manifest,
//!    which writes the per-language pages (`<lang>/<path>.html`), turns
//!    the flat legacy pages into language-negotiated redirect stubs, and
//!    copies the hydration bundle into `<out>/assets/docs/`.
//!
//! When the webui build or Node is unavailable the build stays on the
//! legacy lane with a LOUD warning — the lane is opt-in per environment,
//! never a hard failure of `lagrange build`. A site whose surface IS the
//! hikari shell opts into the failure with `LAGRANGE_WEBUI_STRICT`
//! ([`lane_verdict`]): for it, the legacy chrome is the wrong site.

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

/// Run the Node SSR renderer over the emitted manifest. Returns true when
/// the hikari lane's pages landed; false (with a loud warning) keeps the
/// legacy lane as the site's surface — unless [`lane_verdict`] is told the
/// caller needs the lane.
pub fn run(out: &Path) -> Result<bool> {
    let Some(webui_dir) = find_webui_dir() else {
        warn!(
            "webui lane SKIPPED: no packages/webui/dist-docs build found — \
             the site keeps the legacy chrome (build it with \
             `pnpm --dir packages/webui build:docs:all`)"
        );
        return Ok(false);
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
        warn!(
            "webui lane FAILED ({}): the per-language pages may be incomplete \
             and flat pages keep the legacy chrome",
            status
        );
        return Ok(false);
    }
    info!("webui lane: hikari shell pages rendered");
    Ok(true)
}

/// `LAGRANGE_WEBUI_STRICT`: the build fails unless the webui lane produced
/// the site. Read once per build where the lane's result is judged.
pub fn strict_requested() -> bool {
    crate::live::compiler::flag_is_on("LAGRANGE_WEBUI_STRICT")
}

/// The build's verdict on a lane that did NOT produce the site.
///
/// The default is the documented posture: `lagrange build` never fails
/// because the webui is absent — an environment with no Node keeps the
/// legacy chrome, and the warning above the status says so. That posture
/// is wrong for a site whose surface IS the hikari shell, i.e. every family
/// docs deploy: there a skipped or failed lane means the legacy chrome ships
/// under a green build. Hikari's docs did exactly that (2026-12-04): one
/// live example the SSR renderer could not render failed the lane, the
/// build reported `ok:true`, and the whole site went out in the old chrome.
/// Under `strict` that is a build failure naming the switch, so the
/// operator reads the lane's own warning instead of a deployment.
pub fn lane_verdict(lane_ran: bool, strict: bool) -> Result<()> {
    if lane_ran || !strict {
        return Ok(());
    }
    anyhow::bail!(
        "the webui lane did not produce the site, so the legacy chrome would ship as the \
         hikari shell — LAGRANGE_WEBUI_STRICT=1 makes that a build failure. The reason is \
         the `webui lane SKIPPED` or `webui lane FAILED` warning above: build the renderer \
         (`pnpm --dir packages/webui build:docs:all`) or fix the example it names, then \
         build again. Whatever is already in the output directory is not a site — a failed \
         renderer leaves some pages in the hikari shell and the rest in the legacy chrome; \
         do not deploy it"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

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

    // MUT:lane-verdict — the strict switch is the only thing between a
    // failed lane and a green build that ships the wrong chrome. Each of
    // the three outcomes below must stay distinct.
    #[test]
    fn a_lane_that_ran_needs_no_verdict_and_an_unneeded_lane_is_forgiven() {
        assert!(lane_verdict(true, true).is_ok());
        assert!(lane_verdict(true, false).is_ok());
        assert!(lane_verdict(false, false).is_ok());
    }

    #[test]
    fn a_missing_lane_fails_a_build_that_requires_it_naming_the_switch() {
        let err = lane_verdict(false, true).expect_err("strict must fail the build");
        let message = format!("{err:#}");
        for needle in [
            "the webui lane did not produce the site",
            "legacy chrome would ship",
            "LAGRANGE_WEBUI_STRICT=1",
            "build:docs:all",
            "is not a site",
        ] {
            assert!(message.contains(needle), "missing {needle:?} in: {message}");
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
